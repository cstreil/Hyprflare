import { and, asc, eq, isNull, ne, or } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { kit } from "@/db/schema/kits";
import { calendarEventNotifications, calendarEvents, calendarItipOutbox, davCalendarObjects, messageAttachments } from "@/db/schema";
import { isMissingColumnError, isMissingTableError } from "@/lib/database-errors";
import { parseInvite } from "./invite";
import { findInviteAttachment, MAX_INVITE_BYTES } from "./invite-attachment";
import { readEventOrganizer } from "./invite-body";

/**
 * UID and schema-capability helpers shared by every calendar writer and reader.
 * The new columns/tables may not exist yet during a deploy (migrations run after code), so every
 * selection uses `calendarEventColumns(ready)` and every writer strips new columns when not ready.
 */

export type CalendarEventRow = typeof calendarEvents.$inferSelect;

export const NATIVE_UID_SUFFIX = "@mailflare";
export const defaultCalendarUid = (id: string) => `${id}${NATIVE_UID_SUFFIX}`;

/** A row's iCalendar UID: the stored uid, else the stored DAV object uid, else the legacy `<id>@mailflare`. */
export function calendarEventUid(row: { id: string; uid?: string | null }, objectUid?: string | null): string {
	return row.uid || objectUid || defaultCalendarUid(row.id);
}

export const legacyCalendarEventColumns = {
	id: calendarEvents.id,
	userId: calendarEvents.userId,
	mailboxId: calendarEvents.mailboxId,
	title: calendarEvents.title,
	description: calendarEvents.description,
	location: calendarEvents.location,
	attendees: calendarEvents.attendees,
	color: calendarEvents.color,
	repeat: calendarEvents.repeat,
	repeatDays: calendarEvents.repeatDays,
	repeatAnchorDay: calendarEvents.repeatAnchorDay,
	repeatUntil: calendarEvents.repeatUntil,
	repeatInterval: calendarEvents.repeatInterval,
	repeatWeekday: calendarEvents.repeatWeekday,
	repeatWeek: calendarEvents.repeatWeek,
	excludedOccurrences: calendarEvents.excludedOccurrences,
	timeZone: calendarEvents.timeZone,
	startsAt: calendarEvents.startsAt,
	endsAt: calendarEvents.endsAt,
	reminderMinutes: calendarEvents.reminderMinutes,
	lastRemindedStart: calendarEvents.lastRemindedStart,
	responseStatus: calendarEvents.responseStatus,
	inviteMessageId: calendarEvents.inviteMessageId,
	inviteSender: calendarEvents.inviteSender,
	inviteSequence: calendarEvents.inviteSequence,
	eventSequence: calendarEvents.eventSequence,
	attendeeResponses: calendarEvents.attendeeResponses,
	rrule: calendarEvents.rrule,
	recurrenceId: calendarEvents.recurrenceId,
	davObjectId: calendarEvents.davObjectId,
	allDay: calendarEvents.allDay,
	createdAt: calendarEvents.createdAt,
	updatedAt: calendarEvents.updatedAt,
};

export const fullCalendarEventColumns = {
	...legacyCalendarEventColumns,
	uid: calendarEvents.uid,
	organizer: calendarEvents.organizer,
	privacy: calendarEvents.privacy,
	eventStatus: calendarEvents.eventStatus,
	participants: calendarEvents.participants,
	alerts: calendarEvents.alerts,
	freeBusyStatus: calendarEvents.freeBusyStatus,
	inviteDtstamp: calendarEvents.inviteDtstamp,
	isDraft: calendarEvents.isDraft,
	useDefaultAlerts: calendarEvents.useDefaultAlerts,
	extra: calendarEvents.extra,
};

/** The column map to select for the schema the database actually has. */
export function calendarEventColumns(ready: boolean) {
	return ready ? fullCalendarEventColumns : legacyCalendarEventColumns;
}

/**
 * The pre-migration table shape, used for inserts while the JMAP columns do not exist yet. Drizzle writes every
 * column of the table it is given into an INSERT, so inserting through the full table fails on the old schema.
 */
const legacyCalendarEvents = kit.table("calendar_events", {
	id: kit.text("id").primaryKey(),
	userId: kit.text("user_id").notNull(),
	mailboxId: kit.text("mailbox_id"),
	title: kit.text("title").notNull(),
	description: kit.text("description").notNull().default(""),
	location: kit.text("location").notNull().default(""),
	attendees: kit.text("attendees").notNull().default("[]"),
	color: kit.text("color").notNull().default("blue"),
	repeat: kit.text("repeat").notNull().default("none"),
	repeatDays: kit.text("repeat_days").notNull().default("[]"),
	repeatAnchorDay: kit.integer("repeat_anchor_day"),
	repeatUntil: kit.timestamp("repeat_until"),
	repeatInterval: kit.integer("repeat_interval").notNull().default(1),
	repeatWeekday: kit.integer("repeat_weekday"),
	repeatWeek: kit.integer("repeat_week"),
	excludedOccurrences: kit.text("excluded_occurrences").notNull().default("[]"),
	timeZone: kit.text("time_zone"),
	startsAt: kit.timestamp("starts_at").notNull(),
	endsAt: kit.timestamp("ends_at").notNull(),
	reminderMinutes: kit.integer("reminder_minutes"),
	lastRemindedStart: kit.timestamp("last_reminded_start"),
	responseStatus: kit.text("response_status"),
	inviteMessageId: kit.text("invite_message_id"),
	inviteSender: kit.text("invite_sender"),
	inviteSequence: kit.integer("invite_sequence"),
	eventSequence: kit.integer("event_sequence").notNull().default(0),
	attendeeResponses: kit.text("attendee_responses"),
	rrule: kit.text("rrule"),
	recurrenceId: kit.timestamp("recurrence_id"),
	davObjectId: kit.text("dav_object_id"),
	allDay: kit.bool("all_day").notNull().default(false),
	createdAt: kit.timestamp("created_at").notNull().$defaultFn(() => new Date()),
	updatedAt: kit.timestamp("updated_at").notNull().$defaultFn(() => new Date()),
}) as unknown as typeof calendarEvents;

/** The table object to INSERT through: the full schema only once the calendar migration is applied. */
export function calendarEventsWriteTable(ready: boolean): typeof calendarEvents {
	return ready ? calendarEvents : legacyCalendarEvents;
}

type ReadySource = AppDatabase | { DB?: D1Database } | D1Database;
const readyCache = new WeakMap<object, true>();

function isDrizzleSource(source: ReadySource): source is AppDatabase {
	return typeof source === "object" && source !== null && "select" in source && typeof source.select === "function";
}

type Probe = { kind: "drizzle"; db: AppDatabase } | { kind: "raw"; database: D1Database } | { kind: "none" };
function resolveProbe(source: ReadySource): { probe: Probe; cacheKey: object } {
	if (isDrizzleSource(source)) return { probe: { kind: "drizzle", db: source }, cacheKey: source };
	if (source && typeof source === "object" && "DB" in source && source.DB && typeof source.DB.prepare === "function") {
		return { probe: { kind: "raw", database: source.DB }, cacheKey: source.DB };
	}
	if (source && typeof source === "object" && "prepare" in source && typeof source.prepare === "function") return { probe: { kind: "raw", database: source }, cacheKey: source };
	return { probe: { kind: "none" }, cacheKey: source && typeof source === "object" ? source : {} };
}

/**
 * Whether the calendar JMAP migration is applied: the uid column (all new columns select together) and the
 * notification/outbox tables exist. True is cached per database binding; false is re-checked so applying the
 * migration while the process is running starts the new paths without a restart.
 */
export async function calendarSchemaReady(source: ReadySource): Promise<boolean> {
	const { probe, cacheKey } = resolveProbe(source);
	if (readyCache.has(cacheKey)) return true;
	if (probe.kind === "none") return false;
	try {
		if (probe.kind === "drizzle") {
			await probe.db.select({ id: calendarEvents.id, uid: calendarEvents.uid, organizer: calendarEvents.organizer, privacy: calendarEvents.privacy, eventStatus: calendarEvents.eventStatus, participants: calendarEvents.participants, alerts: calendarEvents.alerts, freeBusyStatus: calendarEvents.freeBusyStatus, inviteDtstamp: calendarEvents.inviteDtstamp, isDraft: calendarEvents.isDraft, useDefaultAlerts: calendarEvents.useDefaultAlerts, extra: calendarEvents.extra }).from(calendarEvents).limit(1);
			await probe.db.select({ id: calendarEventNotifications.id }).from(calendarEventNotifications).limit(1);
			await probe.db.select({ id: calendarItipOutbox.id }).from(calendarItipOutbox).limit(1);
		} else {
			await probe.database.prepare("SELECT uid, organizer, privacy, event_status, participants, alerts, free_busy_status, invite_dtstamp, is_draft, use_default_alerts, extra FROM calendar_events LIMIT 1").first();
			await probe.database.prepare("SELECT id FROM calendar_event_notifications LIMIT 1").first();
			await probe.database.prepare("SELECT id FROM calendar_itip_outbox LIMIT 1").first();
		}
		readyCache.set(cacheKey, true);
		return true;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error)) return false;
		// A partial test double without a query builder has no calendar JMAP schema; callers fall back to legacy columns.
		if (error instanceof TypeError) return false;
		throw error;
	}
}

/** Invitation rows are keyed by (user, UID), deterministic across re-sends; shared with the inbound path. */
export async function inviteEventId(userId: string, uid: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${userId}\n${uid}`));
	return `inv_${[...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Latest RSVP per guest per occurrence: the same hash scheme as inviteEventId over event, occurrence and guest. */
export async function occurrenceResponseId(eventId: string, occurrenceMs: number, guest: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${eventId}\n${occurrenceMs}\n${guest}`));
	return `ocr_${[...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Deterministic id for a scheduling outbox row: one per (event, uid, method, recipient, occurrence, sequence). */
export async function calendarOutboxId(input: { eventId: string; uid: string; method: string; recipient: string; recurrenceId?: string | number | Date | null; sequence: number }): Promise<string> {
	const recurrence = input.recurrenceId instanceof Date ? String(input.recurrenceId.getTime()) : input.recurrenceId == null ? "" : String(input.recurrenceId);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([input.eventId, input.uid, input.method, input.recipient.toLowerCase(), recurrence, String(input.sequence)].join("\n")));
	return `obx_${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export type UidConflict = { id: string; name: string; master: CalendarEventRow; viaLegacy: boolean };

/** Who already holds this UID among the user's master rows (including objects/legacy/invitation hashes). */
export async function findCalendarUidConflict(db: AppDatabase, userId: string, uid: string, exceptId: string | null = null, options: { ready?: boolean } = {}): Promise<UidConflict | null> {
	const ready = options.ready ?? await calendarSchemaReady(db);
	const withName = async (master: CalendarEventRow, viaLegacy = false): Promise<UidConflict> => {
		const [object] = await db.select({ name: davCalendarObjects.name }).from(davCalendarObjects).where(eq(davCalendarObjects.id, master.id)).limit(1);
		return { id: master.id, name: object?.name ?? `${master.id}.ics`, master, viaLegacy };
	};
	if (ready) {
		const [byEvent] = await db.select(calendarEventColumns(true)).from(calendarEvents).where(and(
			eq(calendarEvents.userId, userId),
			eq(calendarEvents.uid, uid),
			exceptId === null ? undefined : ne(calendarEvents.id, exceptId),
		)).limit(1);
		if (byEvent) return withName(byEvent as CalendarEventRow);
	}
	const [byObject] = await db.select({ event: calendarEventColumns(ready), name: davCalendarObjects.name })
		.from(davCalendarObjects)
		.innerJoin(calendarEvents, eq(calendarEvents.id, davCalendarObjects.id))
		.where(and(eq(davCalendarObjects.userId, userId), eq(davCalendarObjects.uid, uid))).limit(1);
	if (byObject && byObject.event.id !== exceptId) return { id: byObject.event.id, name: byObject.name, master: byObject.event as CalendarEventRow, viaLegacy: false };
	if (uid.endsWith(NATIVE_UID_SUFFIX)) {
		const nativeId = uid.slice(0, -NATIVE_UID_SUFFIX.length);
		if (nativeId && nativeId !== exceptId) {
			const [native] = await db.select(calendarEventColumns(ready)).from(calendarEvents)
				.where(and(eq(calendarEvents.id, nativeId), eq(calendarEvents.userId, userId))).limit(1);
			if (native) return withName(native as CalendarEventRow, true);
		}
	}
	const invitedId = await inviteEventId(userId, uid);
	if (invitedId !== exceptId) {
		const [invited] = await db.select(calendarEventColumns(ready)).from(calendarEvents)
			.where(and(eq(calendarEvents.id, invitedId), eq(calendarEvents.userId, userId))).limit(1);
		if (invited) return withName(invited as CalendarEventRow, false);
	}
	return null;
}

/** Raw stored object writer shared by invitations, imports and DAV object storage. */
export async function upsertCalendarObject(db: AppDatabase, input: { id: string; userId: string; uid: string; body: string; name?: string | null; rowsHash?: string | null; size?: number; now?: Date }): Promise<void> {
	const now = input.now ?? new Date();
	const size = input.size ?? new TextEncoder().encode(input.body).byteLength;
	const [existing] = await db.select({ id: davCalendarObjects.id }).from(davCalendarObjects).where(eq(davCalendarObjects.id, input.id)).limit(1);
	if (existing) {
		await db.update(davCalendarObjects).set({ uid: input.uid, ...(input.name ? { name: input.name } : {}), body: input.body, rowsHash: input.rowsHash ?? null, size, updatedAt: now }).where(eq(davCalendarObjects.id, input.id));
		return;
	}
	await db.insert(davCalendarObjects).values({
		id: input.id, userId: input.userId, collectionId: `cal:${input.userId}`,
		name: input.name ?? `${input.id}.ics`, uid: input.uid, body: input.body, rowsHash: input.rowsHash ?? null,
		size, createdAt: now, updatedAt: now,
	});
}

/** Keep dav_calendar_objects.uid in step when a writer changes calendar_events.uid. */
export async function syncCalendarObjectUid(db: AppDatabase, userId: string, id: string, uid: string): Promise<void> {
	await db.update(davCalendarObjects).set({ uid }).where(and(eq(davCalendarObjects.id, id), eq(davCalendarObjects.userId, userId)));
}

/* ---------- participants JSON helpers (JSCalendar 2.0 participant map) ---------- */

type ParticipantLike = { "@type"?: string; name?: string; email?: string; calendarAddress?: string; role?: string; isOwner?: boolean; participationStatus?: string; expectReply?: boolean; [key: string]: unknown };

function parseStringList(value: string | readonly string[] | null | undefined): string[] {
	if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
	if (typeof value !== "string" || !value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
	} catch {
		return [];
	}
}

function parseResponseMap(value: string | Record<string, string> | null | undefined): Record<string, string> {
	if (value && typeof value === "object") return value;
	if (typeof value !== "string" || !value) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
	} catch {
		return {};
	}
}

const cleanAddress = (value: string | null | undefined) => (value ?? "").trim().replace(/^mailto:/i, "").trim();

function participantStatus(value: string | null | undefined): "needs-action" | "accepted" | "declined" | "tentative" | "delegated" {
	const normalized = (value ?? "").trim().toLowerCase();
	return normalized === "accepted" || normalized === "declined" || normalized === "tentative" || normalized === "delegated" ? normalized : "needs-action";
}

/** Build the JSCalendar participant map from the legacy flat attendee list, replies and organizer. */
export function buildParticipantsJson(input: {
	organizer?: string | null;
	organizerName?: string | null;
	attendees?: string | readonly string[] | null;
	attendeeResponses?: string | Record<string, string> | null;
	existing?: string | null;
}): string | null {
	const organizer = cleanAddress(input.organizer);
	const responses = parseResponseMap(input.attendeeResponses);
	const attendees = [...new Set(parseStringList(input.attendees).map(cleanAddress).filter(Boolean))].filter((address) => address.toLowerCase() !== organizer.toLowerCase());
	if (!organizer && !attendees.length) return null;
	let existing: Record<string, ParticipantLike> = {};
	if (input.existing) {
		try { const parsed: unknown = JSON.parse(input.existing); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, ParticipantLike>; } catch { existing = {}; }
	}
	const used = new Set<string>();
	const keyFor = (address: string): string => {
		const wanted = address.toLowerCase();
		for (const [key, participant] of Object.entries(existing)) {
			const candidate = cleanAddress(participant.calendarAddress ?? participant.email);
			if (!used.has(key) && candidate && candidate.toLowerCase() === wanted) { used.add(key); return key; }
		}
		let index = 1;
		while (used.has(`p${index}`) || Object.hasOwn(existing, `p${index}`)) index++;
		used.add(`p${index}`);
		return `p${index}`;
	};
	const result: Record<string, ParticipantLike> = {};
	if (organizer) {
		const key = keyFor(organizer);
		const old = existing[key] ?? {};
		result[key] = {
			...old,
			"@type": "Participant",
			...(input.organizerName ? { name: input.organizerName } : {}),
			email: organizer,
			calendarAddress: `mailto:${organizer}`,
			role: "chair",
			isOwner: true,
			participationStatus: old.participationStatus ?? "accepted",
			expectReply: false,
		};
	}
	for (const address of attendees) {
		const key = keyFor(address);
		const old = existing[key] ?? {};
		const status = responses[address] ?? responses[address.toLowerCase()] ?? (old.participationStatus as string | undefined);
		result[key] = {
			...old,
			"@type": "Participant",
			email: address,
			calendarAddress: `mailto:${address}`,
			role: old.role && old.role !== "chair" ? old.role : "required",
			isOwner: false,
			participationStatus: participantStatus(status),
			expectReply: old.expectReply ?? true,
		};
	}
	return JSON.stringify(result);
}

/** Derive the legacy attendee list and reply map from a JSCalendar participant map. */
export function legacyFromParticipantsJson(value: string | null | undefined): { attendees: string; attendeeResponses: string | null } | null {
	if (!value) return null;
	let parsed: unknown;
	try { parsed = JSON.parse(value); } catch { return null; }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const attendees: string[] = [];
	const responses: Record<string, string> = {};
	for (const participant of Object.values(parsed as Record<string, ParticipantLike>)) {
		if (!participant || typeof participant !== "object" || participant.isOwner === true) continue;
		const address = cleanAddress(participant.calendarAddress ?? participant.email).toLowerCase();
		if (!address || attendees.includes(address)) continue;
		attendees.push(address);
		const status = participantStatus(participant.participationStatus);
		if (status !== "needs-action") responses[address] = status;
	}
	return { attendees: JSON.stringify(attendees), attendeeResponses: Object.keys(responses).length ? JSON.stringify(responses) : null };
}

/** SHA-256 of the projected row fields a stored body was written for (same projection as dav/calendar-merge.ts). */
export async function calendarRowsHash(master: Partial<CalendarEventRow>, overrides: Partial<CalendarEventRow>[] = []): Promise<string> {
	const seconds = (date: Date | null | undefined) => (date ? Math.floor(date.getTime() / 1000) : null);
	const project = (row: Partial<CalendarEventRow>) => [row.title ?? "", row.description ?? "", row.location ?? "", row.attendees ?? "[]", row.attendeeResponses ?? "", row.repeat ?? "none", row.rrule ?? "", row.repeatDays ?? "[]", row.repeatAnchorDay ?? null, seconds(row.repeatUntil), row.excludedOccurrences ?? "[]", row.timeZone ?? "", seconds(row.startsAt), seconds(row.endsAt), row.allDay ?? false, row.reminderMinutes ?? null, row.responseStatus ?? "", seconds(row.recurrenceId)];
	const ordered = [...overrides].sort((a, b) => (seconds(a.recurrenceId) ?? 0) - (seconds(b.recurrenceId) ?? 0));
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([project(master), ...ordered.map(project)])));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/* ---------- idempotent paged UID backfill ---------- */

export type CalendarUidBackfillOptions = { pageSize?: number; now?: Date };
export type CalendarUidBackfillResult = { scanned: number; updated: number; done: boolean };

async function messageInviteText(env: CloudflareEnv, db: AppDatabase, messageId: string): Promise<string | null> {
	try {
		const rows = await db.select({ r2Key: messageAttachments.r2Key, type: messageAttachments.contentType, filename: messageAttachments.filename, size: messageAttachments.size })
			.from(messageAttachments)
			.where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt)))
			.limit(20);
		const candidate = findInviteAttachment(rows);
		if (!candidate || candidate.size > MAX_INVITE_BYTES || !env.BUCKET) return null;
		const object = await env.BUCKET.get(candidate.r2Key);
		if (!object) return null;
		return new TextDecoder().decode(await object.arrayBuffer());
	} catch {
		// Missing message, attachment table or object store: the row keeps its legacy uid.
		return null;
	}
}

/**
 * Fills calendar_events.uid (and organizer/participants/raw body where recoverable) for rows created before
 * the JMAP calendar migration. Paged and idempotent: every run takes up to `pageSize` rows with uid NULL in
 * id order and leaves them with a uid, so an interrupted run resumes with the next rows and a finished run
 * does nothing. Each touched row goes through the change trigger (updated_at is bumped); override rows stay NULL.
 */
export async function backfillCalendarUids(env: CloudflareEnv, options: CalendarUidBackfillOptions = {}): Promise<CalendarUidBackfillResult> {
	if (!(await calendarSchemaReady(env))) return { scanned: 0, updated: 0, done: true };
	const db = getDb(env);
	const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? 100), 1000));
	const now = options.now ?? new Date();
	const rows = await db.select(fullCalendarEventColumns).from(calendarEvents)
		.where(and(
			isNull(calendarEvents.uid),
			isNull(calendarEvents.recurrenceId),
			or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
		))
		.orderBy(asc(calendarEvents.id))
		.limit(pageSize);
	let updated = 0;
	for (const raw of rows) {
		const row = raw as unknown as CalendarEventRow;
		const [object] = await db.select({ uid: davCalendarObjects.uid, body: davCalendarObjects.body }).from(davCalendarObjects)
			.where(and(eq(davCalendarObjects.id, row.id), eq(davCalendarObjects.userId, row.userId))).limit(1);
		let uid = object?.uid?.trim() || null;
		let body = object?.body ?? null;
		let storeBody: string | null = null;
		let invite = body ? parseInvite(body, { timeZone: row.timeZone ?? undefined }) : null;
		if (!uid && row.id.startsWith("inv_") && row.inviteMessageId) {
			const text = await messageInviteText(env, db, row.inviteMessageId);
			if (text) {
				const parsed = parseInvite(text, { timeZone: row.timeZone ?? undefined });
				if (parsed?.uid) {
					uid = parsed.uid;
					body = text;
					invite = parsed;
					storeBody = text;
				}
			}
		}
		if (!uid) uid = defaultCalendarUid(row.id);
		const conflict = await findCalendarUidConflict(db, row.userId, uid, row.id, { ready: true });
		if (conflict) uid = defaultCalendarUid(row.id);
		const organizer = row.organizer ?? invite?.organizer ?? readEventOrganizer(body) ?? null;
		const participants = row.participants ?? buildParticipantsJson({
			organizer,
			organizerName: invite?.organizerName ?? null,
			attendees: invite ? invite.attendees.map((attendee) => attendee.email) : row.attendees,
			attendeeResponses: row.attendeeResponses,
		});
		const changed = uid !== row.uid || organizer !== row.organizer || participants !== row.participants;
		if (changed || storeBody !== null) {
			if (changed) {
				await db.update(calendarEvents).set({ uid, organizer, participants, updatedAt: now })
					.where(and(eq(calendarEvents.id, row.id), eq(calendarEvents.userId, row.userId)));
			}
			if (storeBody !== null) {
				const rowsHash = await calendarRowsHash({ ...row, uid, organizer, participants });
				await upsertCalendarObject(db, { id: row.id, userId: row.userId, uid, body: storeBody, name: object ? undefined : `${row.id}.ics`, rowsHash, now });
			}
			updated++;
		}
	}
	return { scanned: rows.length, updated, done: rows.length < pageSize };
}
