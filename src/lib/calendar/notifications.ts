import { and, desc, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { calendarEventNotifications, users } from "@/db/schema";
import { getEmailAddress, parseEmailAddressParts } from "@/lib/email/address";
import { newId } from "@/lib/ids";
import { normalizeTimeZone, zonedDateFields } from "@/lib/time/utils";
import { calendarSchemaReady, type CalendarEventRow } from "./uid";
import { calendarJmapIdForStored } from "./calendars";
import { legacyRrule, parseRrule, type Rrule } from "./rrule";

/**
 * CalendarEventNotification writer (JMAP Calendars section 7): one row per change the user did not
 * make (inbound iTIP REQUEST/CANCEL, guest REPLY). The statements are returned so the caller adds
 * them to the same batch as the event change; before the migration nothing is written and nothing
 * fails. Rows are capped at 200 per user and pruned after 30 days, each with an indexed query and
 * at most a few id-chunk deletes.
 */

export type CalendarNotificationActor = { name: string | null; email: string | null; calendarAddress: string | null };
export type CalendarNotificationEventRow = Partial<CalendarEventRow> & { id: string };
export type CalendarNotificationOccurrence = { at: Date | number | string; patch: Record<string, unknown> };
export type CalendarNotificationInput = {
	userId: string;
	type: "created" | "updated" | "destroyed";
	calendarEventId: string;
	before: CalendarNotificationEventRow | null;
	after: CalendarNotificationEventRow | null;
	changedBy: CalendarNotificationActor;
	/** True when the event is organized by the user (sequence comes from event_sequence, else invite_sequence). */
	isOrigin?: boolean;
	occurrences?: CalendarNotificationOccurrence[];
	patch?: Record<string, unknown> | null;
	now?: Date;
};

export const NOTIFICATION_RETENTION_DAYS = 30;
export const NOTIFICATION_LIMIT = 200;
const DAY_MS = 86_400_000;
const WEEKDAYS = ["su", "mo", "tu", "we", "th", "fr", "sa"] as const;
const PER_USER_PROPERTIES = new Set(["alerts", "useDefaultAlerts", "color", "freeBusyStatus", "keywords"]);

function toDate(value: unknown): Date | null {
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value < 1e12 ? value * 1000 : value);
	if (typeof value === "string" && value.trim()) {
		const parsed = new Date(value);
		return Number.isFinite(parsed.getTime()) ? parsed : null;
	}
	return null;
}

function utcText(value: unknown): string {
	const date = toDate(value) ?? new Date(0);
	return new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function localized(value: Date, zone: string): { date: string; time: string } {
	const fields = zonedDateFields(value, zone);
	const pad = (part: number) => String(part).padStart(2, "0");
	return {
		date: `${String(fields.getUTCFullYear()).padStart(4, "0")}-${pad(fields.getUTCMonth() + 1)}-${pad(fields.getUTCDate())}`,
		time: `${pad(fields.getUTCHours())}:${pad(fields.getUTCMinutes())}:${pad(fields.getUTCSeconds())}`,
	};
}

function localKey(value: Date, zone: string | null | undefined): string {
	const parts = localized(value, normalizeTimeZone(zone ?? null));
	return `${parts.date}T${parts.time}`;
}

/** LocalDateTime recurrence-override key of an occurrence in the event's zone. */
export function notificationOccurrenceKey(at: Date | number | string, timeZone: string | null | undefined): string {
	const date = toDate(at) ?? new Date(0);
	return localKey(date, timeZone);
}

function durationText(start: Date, end: Date, zone: string, allDay: boolean): string {
	if (allDay) {
		const startDay = localized(start, zone).date;
		const endDay = localized(end, zone).date;
		const days = Math.max(1, Math.round((Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / DAY_MS));
		return `P${days}D`;
	}
	const ms = Math.max(0, end.getTime() - start.getTime());
	const total = Math.floor(ms / 1000);
	const days = Math.floor(total / 86400);
	const hours = Math.floor((total % 86400) / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	let out = "P";
	if (days) out += `${days}D`;
	if (hours || minutes || seconds) {
		out += "T";
		if (hours) out += `${hours}H`;
		if (minutes) out += `${minutes}M`;
		if (seconds) out += `${seconds}S`;
	}
	return out === "P" ? "PT0S" : out;
}

function ensureUri(address: string): string {
	const trimmed = address.trim();
	return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) ? trimmed : `mailto:${trimmed}`;
}

function ruleToJscalendar(rule: Rrule, zone: string): Record<string, unknown> {
	const result: Record<string, unknown> = { "@type": "RecurrenceRule", frequency: rule.freq.toLowerCase() };
	if (rule.interval > 1) result.interval = rule.interval;
	if (rule.count !== null) result.count = rule.count;
	if (rule.untilMs !== null) result.until = localKey(new Date(rule.untilMs), zone);
	else if (rule.untilDay !== null) result.until = `${new Date(rule.untilDay * DAY_MS).toISOString().slice(0, 10)}T00:00:00`;
	if (rule.byDay.length) result.byDay = rule.byDay.map((item) => ({ "@type": "NDay", day: WEEKDAYS[item.day] ?? "mo", ...(item.ordinal ? { nthOfPeriod: item.ordinal } : {}) }));
	if (rule.byMonthDay.length) result.byMonthDay = rule.byMonthDay;
	if (rule.byMonth.length) result.byMonth = rule.byMonth.map(String);
	if (rule.bySetPos.length) result.bySetPosition = rule.bySetPos;
	if (rule.wkst !== 1) result.firstDayOfWeek = WEEKDAYS[rule.wkst] ?? "mo";
	return result;
}

function recurrenceRuleOf(row: CalendarNotificationEventRow, zone: string): Record<string, unknown> | null {
	const repeat = row.repeat ?? "none";
	if (repeat === "none") return null;
	if (repeat === "custom") {
		if (!row.rrule) return null;
		const parsed = parseRrule(row.rrule, row.timeZone ?? null);
		return parsed ? ruleToJscalendar(parsed, zone) : { "@type": "RecurrenceRule", frequency: "daily", rrule: row.rrule };
	}
	let days: number[] = [];
	try {
		const parsed: unknown = JSON.parse(row.repeatDays ?? "[]");
		if (Array.isArray(parsed)) days = parsed.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6);
	} catch { /* no days */ }
	const legacy = { repeat: repeat as Parameters<typeof legacyRrule>[0]["repeat"], repeatDays: days, repeatAnchorDay: row.repeatAnchorDay ?? null, repeatUntil: toDate(row.repeatUntil), repeatInterval: row.repeatInterval ?? 1, repeatWeekday: row.repeatWeekday ?? null, repeatWeek: row.repeatWeek ?? null };
	const rule = legacyRrule(legacy, toDate(row.startsAt) ?? new Date(0), row.timeZone ?? null);
	return rule ? ruleToJscalendar(rule, zone) : null;
}

function participantsOf(row: CalendarNotificationEventRow): Record<string, unknown> | null {
	if (row.participants) {
		try {
			const parsed: unknown = JSON.parse(row.participants);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch { /* fall through */ }
	}
	return null;
}

function buildEventView(row: CalendarNotificationEventRow, context: { userId: string; accountZone: string; isOrigin: boolean; occurrences?: CalendarNotificationOccurrence[] }): Record<string, unknown> {
	const zone = normalizeTimeZone(row.timeZone ?? context.accountZone);
	const allDay = Boolean(row.allDay);
	const startsAt = toDate(row.startsAt) ?? new Date(0);
	const endsAt = toDate(row.endsAt) ?? startsAt;
	const startParts = localized(startsAt, zone);
	const allDayStart = `${startParts.date}T00:00:00`;
	const event: Record<string, unknown> = {
		"@type": "Event",
		version: "2.0",
		id: row.id,
		uid: row.uid || `${row.id}@mailflare`,
		created: utcText(row.createdAt),
		updated: utcText(row.updatedAt),
		sequence: context.isOrigin ? row.eventSequence ?? 0 : row.inviteSequence ?? row.eventSequence ?? 0,
		calendarIds: { [calendarJmapIdForStored(context.userId, row.calendarId)]: true },
		isOrigin: context.isOrigin,
		isDraft: Boolean(row.isDraft),
		title: row.title ?? "",
		start: allDay ? allDayStart : `${startParts.date}T${startParts.time}`,
		duration: durationText(startsAt, endsAt, zone, allDay),
		showWithoutTime: allDay,
		status: row.eventStatus && ["confirmed", "tentative", "cancelled"].includes(row.eventStatus)
			? row.eventStatus
			: row.responseStatus === "cancelled" ? "cancelled" : row.responseStatus === "tentative" ? "tentative" : "confirmed",
		privacy: row.privacy && ["public", "private", "secret"].includes(row.privacy) ? row.privacy : "public",
	};
	if (!allDay && row.timeZone) event.timeZone = normalizeTimeZone(row.timeZone) === "UTC" ? "Etc/UTC" : normalizeTimeZone(row.timeZone);
	if (row.description) {
		event.description = row.description;
		event.descriptionContentType = "text/plain";
	}
	if (row.organizer) event.organizerCalendarAddress = ensureUri(row.organizer);
	const participants = participantsOf(row);
	if (participants && Object.keys(participants).length) event.participants = participants;
	const rule = recurrenceRuleOf(row, zone);
	if (rule) event.recurrenceRule = rule;
	if (row.location) {
		event.locations = { l1: { "@type": "Location", name: row.location } };
		event.mainLocationId = "l1";
	}
	if (row.recurrenceId) {
		const recurrenceAt = toDate(row.recurrenceId);
		if (recurrenceAt) {
			event.recurrenceId = localKey(recurrenceAt, zone);
			if (!allDay) event.recurrenceIdTimeZone = event.timeZone ?? "Etc/UTC";
		}
	}
	const overrides: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(row.excludedOccurrences ?? "[]");
		if (Array.isArray(parsed)) {
			for (const value of parsed) {
				const at = typeof value === "number" && Number.isFinite(value) ? value : null;
				if (at !== null) overrides[notificationOccurrenceKey(at, zone)] = { excluded: true };
			}
		}
	} catch { /* no exclusions */ }
	for (const occurrence of context.occurrences ?? []) {
		const at = toDate(occurrence.at);
		if (!at) continue;
		const key = notificationOccurrenceKey(at, zone);
		const existing = overrides[key];
		overrides[key] = existing && typeof existing === "object" && !Array.isArray(existing)
			? { ...(existing as Record<string, unknown>), ...occurrence.patch }
			: { ...occurrence.patch };
	}
	if (Object.keys(overrides).length) event.recurrenceOverrides = overrides;
	if (row.extra) {
		try {
			const parsed: unknown = JSON.parse(row.extra);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
					if (key === "inviteStatus" || PER_USER_PROPERTIES.has(key) || key === "endTimeZone" || Object.hasOwn(event, key) || value === undefined) continue;
					event[key] = value;
				}
			}
		} catch { /* ignore malformed extra */ }
	}
	return event;
}

function escapePointer(segment: string): string {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function diffValues(prefix: string, left: unknown, right: unknown, patch: Record<string, unknown>): void {
	if (left && right && typeof left === "object" && !Array.isArray(left) && typeof right === "object" && !Array.isArray(right)) {
		const leftMap = left as Record<string, unknown>;
		const rightMap = right as Record<string, unknown>;
		const keys = new Set([...Object.keys(leftMap), ...Object.keys(rightMap)]);
		for (const key of keys) {
			const path = prefix ? `${prefix}/${escapePointer(key)}` : escapePointer(key);
			if (!Object.hasOwn(rightMap, key)) patch[path] = null;
			else if (!Object.hasOwn(leftMap, key)) patch[path] = rightMap[key];
			else diffValues(path, leftMap[key], rightMap[key], patch);
		}
		return;
	}
	if (JSON.stringify(left ?? null) !== JSON.stringify(right ?? null)) patch[prefix] = right ?? null;
}

function buildEventPatch(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	for (const key of keys) {
		if (key === "updated" || key === "created") continue;
		if (!Object.hasOwn(after, key)) patch[key] = null;
		else if (!Object.hasOwn(before, key)) patch[key] = after[key];
		else diffValues(key, before[key], after[key], patch);
	}
	if (!Object.keys(patch).length) patch.updated = after.updated;
	return patch;
}

function isRelayAddress(address: string): boolean {
	const lower = address.trim().toLowerCase();
	const at = lower.lastIndexOf("@");
	if (at < 0) return false;
	const domain = lower.slice(at + 1);
	return domain === "imip.me.com" || domain.endsWith(".imip.me.com");
}

/** ChangedBy from a mail message: the organizer/guest name and the From/EMAIL address, never an imip.me.com relay. */
export function notificationActorFromMail(fromAddress: string | null | undefined, options: { name?: string | null; email?: string | null } = {}): CalendarNotificationActor {
	const parts = parseEmailAddressParts(fromAddress ?? "");
	const rawEmail = (options.email ?? getEmailAddress(fromAddress ?? "") ?? parts.address ?? "").trim().toLowerCase();
	const email = rawEmail && !isRelayAddress(rawEmail) ? rawEmail : null;
	const name = (options.name ?? parts.name ?? "").trim() || null;
	return { name, email, calendarAddress: email ? `mailto:${email}` : null };
}

/** Sanitises a caller-built actor so relay addresses never reach the database or JMAP. */
export function sanitizeNotificationActor(actor: CalendarNotificationActor): CalendarNotificationActor {
	const strip = (value: string | null | undefined): string | null => {
		if (!value) return null;
		const trimmed = value.trim();
		const email = trimmed.replace(/^mailto:/i, "");
		return isRelayAddress(email) ? null : trimmed;
	};
	return { name: actor.name?.trim() || null, email: strip(actor.email), calendarAddress: strip(actor.calendarAddress) };
}

/** Finds the participant key matching an e-mail/calendar address in a stored participants JSON map. */
export function notificationParticipantKey(participants: string | Record<string, unknown> | null | undefined, email: string): string | null {
	let map: unknown = participants;
	if (typeof participants === "string") {
		try { map = JSON.parse(participants); } catch { return null; }
	}
	if (!map || typeof map !== "object" || Array.isArray(map)) return null;
	const wanted = email.trim().toLowerCase();
	for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const participant = value as Record<string, unknown>;
		const address = String(participant.email ?? participant.calendarAddress ?? "").replace(/^mailto:/i, "").trim().toLowerCase();
		if (address === wanted) return key;
	}
	return null;
}

/** The occurrence override patch for a received single-occurrence REQUEST compared with the stored master row. */
export function notificationInviteOccurrencePatch(before: CalendarNotificationEventRow, invite: { startsAt: Date; endsAt: Date; title: string; description: string; location: string; allDay: boolean; timeZone: string | null }): Record<string, unknown> {
	const zone = normalizeTimeZone(invite.timeZone ?? before.timeZone ?? null);
	const patch: Record<string, unknown> = {};
	const beforeStart = toDate(before.startsAt);
	const beforeEnd = toDate(before.endsAt);
	if (!beforeStart || beforeStart.getTime() !== invite.startsAt.getTime() || Boolean(before.allDay) !== invite.allDay) patch.start = localKey(invite.startsAt, zone);
	if (!beforeStart || !beforeEnd || durationText(beforeStart, beforeEnd, zone, Boolean(before.allDay)) !== durationText(invite.startsAt, invite.endsAt, zone, invite.allDay)) {
		patch.duration = durationText(invite.startsAt, invite.endsAt, zone, invite.allDay);
	}
	if (invite.title !== (before.title ?? "")) patch.title = invite.title;
	if (invite.description !== (before.description ?? "")) patch.description = invite.description;
	if (invite.location !== (before.location ?? "")) patch.locations = invite.location ? { l1: { "@type": "Location", name: invite.location } } : {};
	return patch;
}

/**
 * Plans the notification insert statements plus the cap/retention prunes for the caller's batch.
 * Before the calendar migration is applied it returns an empty list and writes nothing.
 */
export async function planCalendarEventNotifications(
	db: AppDatabase,
	inputs: CalendarNotificationInput[],
	options: { schemaReady?: boolean; now?: Date } = {},
): Promise<unknown[]> {
	if (!inputs.length) return [];
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	if (!ready) return [];
	const now = options.now ?? new Date();
	const accountZones = new Map<string, string>();
	for (const userId of new Set(inputs.map((input) => input.userId))) {
		const [user] = await db.select({ timeZone: users.timeZone }).from(users).where(eq(users.id, userId)).limit(1);
		accountZones.set(userId, normalizeTimeZone(user?.timeZone ?? null));
	}
	const rows = inputs.map((input) => {
		const accountZone = accountZones.get(input.userId) ?? "UTC";
		const isOrigin = input.isOrigin ?? !((input.after ?? input.before)?.organizer);
		const before = input.before ? buildEventView(input.before, { userId: input.userId, accountZone, isOrigin, occurrences: undefined }) : null;
		const after = input.after ? buildEventView(input.after, { userId: input.userId, accountZone, isOrigin, occurrences: input.occurrences }) : null;
		let patch: Record<string, unknown> | null = null;
		if (input.type === "updated") {
			patch = input.patch ?? (before && after ? buildEventPatch(before, after) : null);
		}
		const actor = sanitizeNotificationActor(input.changedBy);
		const event = input.after ?? input.before;
		return {
			id: newId("ntf"),
			userId: input.userId,
			createdAt: input.now ?? now,
			changedByName: actor.name,
			changedByEmail: actor.email,
			changedByCalendarAddress: actor.calendarAddress,
			comment: null,
			type: input.type,
			calendarEventId: input.calendarEventId,
			isDraft: Boolean(event?.isDraft),
			eventBefore: before ? JSON.stringify(before) : null,
			eventAfter: after ? JSON.stringify(after) : null,
			eventPatch: patch ? JSON.stringify(patch) : null,
		};
	});
	const statements: unknown[] = [];
	const perInsert = 6;
	for (let offset = 0; offset < rows.length; offset += perInsert) {
		statements.push(db.insert(calendarEventNotifications).values(rows.slice(offset, offset + perInsert)));
	}
	// Cap 200 per user and prune older than 30 days: one indexed select, then only the deletes that are needed.
	const cutoff = now.getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS;
	for (const userId of new Set(rows.map((row) => row.userId))) {
		const added = rows.filter((row) => row.userId === userId).length;
		const existing = await db
			.select({ id: calendarEventNotifications.id, createdAt: calendarEventNotifications.createdAt })
			.from(calendarEventNotifications)
			.where(eq(calendarEventNotifications.userId, userId))
			.orderBy(desc(calendarEventNotifications.createdAt), desc(calendarEventNotifications.id))
			.limit(500);
		const keep = Math.max(0, NOTIFICATION_LIMIT - added);
		const removeIds = existing.filter((row, index) => index >= keep || (toDate(row.createdAt)?.getTime() ?? 0) < cutoff).map((row) => row.id);
		for (let offset = 0; offset < removeIds.length; offset += 80) {
			statements.push(db.delete(calendarEventNotifications).where(and(eq(calendarEventNotifications.userId, userId), inArray(calendarEventNotifications.id, removeIds.slice(offset, offset + 80)))));
		}
	}
	return statements;
}
