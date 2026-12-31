import { recordOutsideInvitation } from "@/lib/activity/outside";
import { and, desc, eq, isNotNull, isNull, or } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { isMissingColumnError, isMissingTableError } from "@/lib/database-errors";
import { calendarEventOverrides, calendarEvents, calendarInviteTombstones, calendarOccurrenceResponses, davCalendarObjects, domains, mailboxAliases, mailboxes, sendAsAddresses, users } from "@/db/schema";
import { newId } from "@/lib/ids";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { inviteAttendeeAddresses, inviteRepeat, parseInvite, type ParsedInvite } from "./invite";
import { expandEvent, legacyRepeatFor, parseRrule, repeatMatchesRule } from "./rrule";
import { isIcsAddress } from "./ics";
import { getEmailAddress } from "@/lib/email/address";
import type { CalendarRepeat } from "./types";
import { findInviteAttachment, MAX_INVITE_BYTES } from "./invite-attachment";
import { readEventOrganizer, updateStoredBodyPartstat } from "./invite-body";
import type { SQL } from "drizzle-orm";
import { addExcludedOccurrence, chooseRecipientZone, inboundNeedsRecipientZone, inviteSenderMatches, isKnownCalendarRelay, mergeExcludedOccurrences, normalizeInviteSender, planInboundInvite, replyMayAnswer, senderMayChangeInviteEvent } from "./invite-rules";
import { calendarEventColumns, calendarSchemaReady, buildParticipantsJson, inviteEventId, occurrenceResponseId } from "./uid";
import { insertCalendarEvent, updateCalendarEvent } from "./write-service";

export { findInviteAttachment, inviteEventId, occurrenceResponseId };

export type EventOverrideInput = { occurrenceMs: number; startsAt: Date; endsAt: Date };

/** Overrides of one series, by (eventId, occurrenceMs): a moved occurrence, or an RDATE extra one. */
export async function listEventOverrides(db: AppDatabase, eventId: string) {
	return db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, eventId));
}

/** Insert an override, or refresh the times of the one already stored for that occurrence; bumps the parent's updated_at. */
export async function upsertEventOverride(db: AppDatabase, eventId: string, override: EventOverrideInput): Promise<void> {
	const now = new Date();
	const where = and(eq(calendarEventOverrides.eventId, eventId), eq(calendarEventOverrides.occurrenceMs, override.occurrenceMs));
	const [existing] = await db.select({ id: calendarEventOverrides.id }).from(calendarEventOverrides).where(where).limit(1);
	if (existing) await db.update(calendarEventOverrides).set({ startsAt: override.startsAt, endsAt: override.endsAt, updatedAt: now }).where(where);
	else await db.insert(calendarEventOverrides).values({ id: newId("ovr"), eventId, occurrenceMs: override.occurrenceMs, startsAt: override.startsAt, endsAt: override.endsAt, createdAt: now, updatedAt: now });
	// The parent row and the change log move with any occurrence edit (the migration trigger logs it too).
	await db.update(calendarEvents).set({ updatedAt: now }).where(eq(calendarEvents.id, eventId));
}

/** Drop the override stored for one occurrence, if any; bumps the parent's updated_at. */
export async function deleteEventOverride(db: AppDatabase, eventId: string, occurrenceMs: number): Promise<void> {
	const now = new Date();
	await db.delete(calendarEventOverrides).where(and(eq(calendarEventOverrides.eventId, eventId), eq(calendarEventOverrides.occurrenceMs, occurrenceMs)));
	await db.update(calendarEvents).set({ updatedAt: now }).where(eq(calendarEvents.id, eventId));
}

/** Latest RSVPs on occurrences of one event the user sent, for the invitation card. */
export async function listOccurrenceResponses(db: AppDatabase, eventId: string) {
	const rows = await db.select().from(calendarOccurrenceResponses).where(eq(calendarOccurrenceResponses.eventId, eventId));
	return rows.filter((row) => row.occurrenceMs > 0);
}

/**
 * Extra RDATE instants become overrides, so they survive like exclusions do: only missing ones are added, stored
 * overrides are never removed even when a later revision drops the RDATE.
 */
async function mergeRdateOverrides(db: AppDatabase, eventId: string, invite: ParsedInvite): Promise<void> {
	if (!invite.rdateDates.length) return;
	const duration = invite.endsAt.getTime() - invite.startsAt.getTime();
	const known = new Set((await listEventOverrides(db, eventId)).map((override) => override.occurrenceMs));
	for (const date of invite.rdateDates) {
		const ms = date.getTime();
		if (known.has(ms)) continue;
		known.add(ms);
		await upsertEventOverride(db, eventId, { occurrenceMs: ms, startsAt: date, endsAt: new Date(ms + duration) });
	}
}

/**
 * Calendar columns written from an invitation. `timeZone` is the zone the event's clock time belongs to (the invitation's
 * own zone, else the recipient's); `existingExcluded` keeps occurrences already excluded when the series is refreshed.
 */
export function inviteEventValues(invite: ParsedInvite, timeZone: string | null, existingExcluded?: string | null) {
	const repeat = inviteRepeatFields(invite, timeZone);
	return {
		title: invite.title, description: invite.description, location: invite.location,
		// Flat address list only (organizer plus attendees); guest statuses stay on the message card.
		attendees: JSON.stringify(inviteAttendeeAddresses(invite)),
		...repeat,
		excludedOccurrences: mergeExcludedOccurrences(existingExcluded, invite.excludedDates), timeZone,
		inviteSequence: invite.sequence,
		startsAt: invite.startsAt, endsAt: invite.endsAt, updatedAt: new Date(),
	};
}

/**
 * The repeat columns for an invitation's rule. A rule the legacy columns express exactly (legacyRepeatFor compares the
 * occurrences) uses them; a rule the parser reads but they cannot hold (every 2 weeks, the 2nd Tuesday, yearly) is kept as
 * a custom repeat, so a refresh neither drops it nor clears one; a rule the parser rejects keeps inviteRepeat's mapping,
 * which downgrades what it cannot store.
 */
function inviteRepeatFields(invite: ParsedInvite, timeZone: string | null) {
	const zone = timeZone ?? undefined;
	const native = inviteRepeat(invite.rrule, invite.startsAt, timeZone);
	const columns = (repeat: { repeat: string; repeatDays: number[]; repeatAnchorDay: number | null; repeatUntil: Date | null; repeatInterval?: number | null; repeatWeekday?: number | null; repeatWeek?: number | null }) => ({
		repeat: repeat.repeat as Exclude<CalendarRepeat, "custom">, rrule: null, repeatDays: JSON.stringify(repeat.repeatDays), repeatAnchorDay: repeat.repeatAnchorDay, repeatUntil: repeat.repeatUntil,
		repeatInterval: repeat.repeatInterval ?? 1, repeatWeekday: repeat.repeatWeekday ?? null, repeatWeek: repeat.repeatWeek ?? null,
	});
	if (!invite.rrule || !parseRrule(invite.rrule, zone)) return columns(native);
	const legacy = legacyRepeatFor(invite.rrule, invite.startsAt, zone);
	if (legacy) return columns(legacy);
	// The mapper stores intervals, yearly and nth-weekday rules itself; keep that only when it reproduces the rule exactly.
	if (native.repeat !== "none" && repeatMatchesRule(invite.rrule, native as Parameters<typeof repeatMatchesRule>[1], invite.startsAt, zone)) return columns(native);
	return { repeat: "custom" as const, rrule: invite.rrule.replace(/^RRULE:/i, ""), repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null };
}

/**
 * True when `senderAddress` is the sender whose invitation created `existing`. Both the automatic inbound path and the
 * Accept/Decline endpoint use it, so neither lets a later message from someone else rewrite or remove the event.
 * The sender is stored on the row, so deleting the original email does not orphan the event. A row without a stored
 * sender fails closed.
 */
export function sameInviteSender(existing: { inviteSender?: string | null }, senderAddress: string): boolean {
	return inviteSenderMatches(existing, senderAddress);
}

/**
 * The one source of the recipient's zone for invitation times, used by both the inbound path and the invitation
 * route: the account's saved zone, else the zone of their most recently updated calendar event that has one, else null.
 */
export async function recipientInviteTimeZone(db: AppDatabase, userId: string): Promise<string | null> {
	const [user] = await db.select({ timeZone: users.timeZone }).from(users).where(eq(users.id, userId)).limit(1);
	const saved = chooseRecipientZone(user?.timeZone, null);
	if (saved) return saved;
	const [latest] = await db.select({ timeZone: calendarEvents.timeZone }).from(calendarEvents)
		// Only events the user made count: an invitation row carries the sender's zone, which a sender could use to steer how
		// the next all-day or floating invitation is read.
		.where(and(eq(calendarEvents.userId, userId), isNotNull(calendarEvents.timeZone), isNull(calendarEvents.inviteMessageId), isNull(calendarEvents.responseStatus)))
		.orderBy(desc(calendarEvents.updatedAt)).limit(1);
	return chooseRecipientZone(null, latest?.timeZone);
}

type Db = AppDatabase;
export type CalendarEventRow = typeof calendarEvents.$inferSelect;
export type StoredEvent = { event: CalendarEventRow; body: string | null; legacyUidMatch?: boolean };

function attendeeList(value: string | null | undefined): string[] {
	try {
		const parsed: unknown = JSON.parse(value ?? "[]");
		if (!Array.isArray(parsed)) return [];
		return parsed.map((entry) => (typeof entry === "string" ? normalizeInviteSender(entry) : "")).filter((entry): entry is string => !!entry);
	} catch {
		return [];
	}
}

/** The user's login address, mailbox addresses and aliases, lower case. */
export async function listOwnAddresses(db: Db, userId: string): Promise<Set<string>> {
	const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
	const boxes = await db.select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes)
		.innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.userId, userId)).limit(500);
	const aliases = await db.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname }).from(mailboxAliases)
		.innerJoin(mailboxes, eq(mailboxes.id, mailboxAliases.mailboxId))
		.innerJoin(domains, eq(domains.id, mailboxAliases.domainId))
		.where(eq(mailboxes.userId, userId)).limit(500);
	let sendAs: { address: string }[] = [];
	try {
		sendAs = await db.select({ address: sendAsAddresses.address }).from(sendAsAddresses)
			.where(and(eq(sendAsAddresses.userId, userId), eq(sendAsAddresses.status, "verified"))).limit(500);
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return new Set([
		user?.email,
		...boxes.map((row) => `${row.localPart}@${row.hostname}`),
		...aliases.map((row) => `${row.localPart}@${row.hostname}`),
		...sendAs.map((row) => row.address),
	].filter((address): address is string => !!address).map((address) => address.trim().toLowerCase()));
}


/**
 * The calendar row for an iCalendar UID: a CalDAV resource's stored UID, the legacy `<id>@mailflare` of a web event,
 * or the deterministic row an earlier invitation mail created. Matching every stored form keeps a later mail from
 * making a second event for the same UID.
 */
export async function findEventByUid(db: Db, userId: string, uid: string): Promise<StoredEvent | null> {
	const ready = await calendarSchemaReady(db);
	const byEvent = async (condition: SQL): Promise<StoredEvent | null> => {
		const [row] = await db.select({ event: calendarEventColumns(ready), body: davCalendarObjects.body })
			.from(calendarEvents)
			.leftJoin(davCalendarObjects, and(eq(davCalendarObjects.id, calendarEvents.id), eq(davCalendarObjects.userId, calendarEvents.userId)))
			.where(and(eq(calendarEvents.userId, userId), condition))
			.limit(1);
		return row ? { event: row.event as CalendarEventRow, body: row.body ?? null } : null;
	};
	// Reads prefer the uid column, then the stored DAV object uid, then legacy invitation/form ids.
	if (ready) {
		const stored = await byEvent(eq(calendarEvents.uid, uid));
		if (stored) return stored;
	}
	try {
		const [dav] = await db.select({ event: calendarEventColumns(ready), body: davCalendarObjects.body })
			.from(davCalendarObjects)
			.innerJoin(calendarEvents, eq(calendarEvents.id, davCalendarObjects.id))
			.where(and(eq(davCalendarObjects.userId, userId), eq(davCalendarObjects.uid, uid), eq(calendarEvents.userId, userId)))
			.limit(1);
		if (dav) return { event: dav.event as CalendarEventRow, body: dav.body ?? null };
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
	}
	const nativeId = uid.endsWith("@mailflare") ? uid.slice(0, -"@mailflare".length) : null;
	if (nativeId) {
		const native = await byEvent(eq(calendarEvents.id, nativeId));
		if (native) return { ...native, legacyUidMatch: true };
	}
	const inviteId = await inviteEventId(userId, uid);
	if (inviteId !== nativeId) {
		const invited = await byEvent(eq(calendarEvents.id, inviteId));
		if (invited) return invited;
	}
	return null;
}

/** Who organized a stored event, and whether that organizer is the user. */
export function storedOrganizer(event: CalendarEventRow, body: string | null, ownAddresses: Set<string>): { organizer: string | null; organizerIsUser: boolean } {
	// New rows keep the organizer as a column; old rows and DAV bodies fall back to the parsed/body value.
	const fromColumn = event.organizer ? normalizeInviteSender(event.organizer) : null;
	if (fromColumn) return { organizer: fromColumn, organizerIsUser: ownAddresses.has(fromColumn) };
	const fromBody = readEventOrganizer(body);
	if (fromBody) return { organizer: fromBody, organizerIsUser: ownAddresses.has(fromBody) };
	const attendees = attendeeList(event.attendees);
	// An invitation mail row keeps the flat list organizer-first; its organizer is the first entry.
	if (event.inviteMessageId || event.responseStatus) {
		const first = attendees[0] && isIcsAddress(attendees[0]) ? attendees[0] : null;
		return { organizer: first, organizerIsUser: !!first && ownAddresses.has(first) };
	}
	if (event.id.startsWith("ics_")) return { organizer: null, organizerIsUser: false };
	const sender = event.inviteSender ? normalizeInviteSender(event.inviteSender) : null;
	if (sender && ownAddresses.has(sender)) return { organizer: sender, organizerIsUser: true };
	return { organizer: null, organizerIsUser: true };
}

export function inviteGuestAddresses(invite: ParsedInvite): string[] {
	const organizer = normalizeInviteSender(invite.organizer ?? "");
	const seen = new Set<string>();
	const guests: string[] = [];
	for (const attendee of invite.attendees) {
		const address = normalizeInviteSender(attendee.email);
		if (!address || address === organizer || seen.has(address) || !isIcsAddress(address)) continue;
		seen.add(address);
		guests.push(address);
	}
	return guests;
}

const REPLY_STATUS: Record<string, string> = { ACCEPTED: "accepted", TENTATIVE: "tentative", DECLINED: "declined" };

/** The matching participant's answer fields for the new-schema participants JSON, keeping every other field. */
function participantsAfterReply(existing: CalendarEventRow, responses: Record<string, string>, guest: string, status: string, sequence: number, when: Date, updateStatus = true): string | null {
	const json = buildParticipantsJson({ organizer: existing.organizer, attendees: existing.attendees, attendeeResponses: responses, existing: existing.participants });
	if (!json) return existing.participants;
	try {
		const map = JSON.parse(json) as Record<string, Record<string, unknown>>;
		const wanted = normalizeInviteSender(guest);
		let matched = false;
		for (const participant of Object.values(map)) {
			const address = normalizeInviteSender(String(participant.email ?? participant.calendarAddress ?? ""));
			if (!address || address !== wanted) continue;
			if (updateStatus) participant.participationStatus = status;
			participant.scheduleSequence = sequence;
			participant.scheduleUpdated = when.toISOString().replace(/\.\d{3}Z$/, "Z");
			matched = true;
		}
		if (matched) return JSON.stringify(map);
	} catch { /* fall back to the rebuilt map */ }
	return json;
}

/**
 * A guest's answer to an invitation this user sent. It is recorded only when the sender is a guest on that
 * event (or a known calendar relay whose DMARC passed and whose event the user organizes), so a stranger who
 * learns the UID cannot mark someone else as accepted. A REPLY must carry exactly one ATTENDEE. Answers are
 * compared by DTSTAMP, stored in the response row's update time, so an older answer arriving late changes
 * nothing. For a CalDAV resource a whole-series answer updates the master row and body, and an occurrence
 * answer writes an override row with its attendeeResponses so the merge keeps that answer per occurrence.
 */
async function applyInviteReply(env: CloudflareEnv, userId: string, senderAddress: string, invite: ParsedInvite, dmarcPassed: boolean): Promise<void> {
	const db = getDb(env);
	// One REPLY answers for one guest only; a file listing several must not mark all of them.
	if (invite.attendees.length !== 1) return;
	const found = await findEventByUid(db, userId, invite.uid);
	if (!found) return;
	const schemaReady = await calendarSchemaReady(env);
	const ownAddresses = await listOwnAddresses(db, userId);
	const actor = storedOrganizer(found.event, found.body, ownAddresses);
	// A legacy `<id>@mailflare` reply only matches an owned event; another sender's invitation row is not ours to answer.
	if (found.legacyUidMatch && !actor.organizerIsUser) return;
	const organizer = normalizeInviteSender(actor.organizer ?? "");
	const guests = attendeeList(found.event.attendees).filter((address) => !organizer || address !== organizer);
	const answers = invite.attendees
		.map((attendee) => ({ email: normalizeInviteSender(attendee.email), status: REPLY_STATUS[attendee.status] ?? null }))
		.filter((answer): answer is { email: string; status: string } => !!answer.email && !!answer.status && replyMayAnswer({
			sender: senderAddress, dmarcPassed, organizerIsUser: actor.organizerIsUser, guests, attendee: answer.email,
		}));
	if (!answers.length) return;
	// The change log and ETag watch the row's second-precision update time; a reply in the same second as the
	// previous write still has to move it, so never reuse or go below the stored time.
	const now = new Date(Math.max(Date.now(), found.event.updatedAt.getTime() + 1000));
	const isDavResource = found.body !== null || found.event.davObjectId === found.event.id;
	// A future DTSTAMP (wrong clock or a crafted file) must not lock out later answers: clamp it to server time.
	const replyTime = invite.dtstamp && invite.dtstamp.getTime() < now.getTime() ? invite.dtstamp : now;
	const olderThanStored = (storedUpdatedAt: Date) => replyTime.getTime() < storedUpdatedAt.getTime();
	if (invite.recurrenceId) {
		const occurrenceMs = invite.recurrenceId.getTime();
		let overrideRow: CalendarEventRow | undefined;
		if (isDavResource) {
			[overrideRow] = await db.select(calendarEventColumns(schemaReady)).from(calendarEvents)
				.where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.davObjectId, found.event.id), eq(calendarEvents.recurrenceId, new Date(occurrenceMs))))
				.limit(1) as unknown as CalendarEventRow[];
			if (!overrideRow) {
				// Only an occurrence the series really has (or an existing override row) may get a row or a body edit.
				const starts = expandEvent(found.event, new Date(occurrenceMs), new Date(occurrenceMs + 1), 1).starts;
				if (!starts.some((date) => date.getTime() === occurrenceMs)) return;
			}
		}
		let changed = false;
		let overrideResponses: Record<string, string> = {};
		try { overrideResponses = JSON.parse((overrideRow ? overrideRow.attendeeResponses : found.event.attendeeResponses) || "{}") as Record<string, string>; } catch { /* start fresh */ }
		let overrideChanged = false;
		let repliedParticipant: string | null = null;
		for (const answer of answers) {
			const rid = await occurrenceResponseId(found.event.id, occurrenceMs, answer.email);
			const [stored] = await db.select({ status: calendarOccurrenceResponses.status, updatedAt: calendarOccurrenceResponses.updatedAt })
				.from(calendarOccurrenceResponses).where(eq(calendarOccurrenceResponses.id, rid)).limit(1);
			if (stored && olderThanStored(stored.updatedAt)) continue;
			if (stored) {
				if (stored.status !== answer.status) {
					await db.update(calendarOccurrenceResponses).set({ status: answer.status, updatedAt: replyTime }).where(eq(calendarOccurrenceResponses.id, rid));
					changed = true;
				} else if (stored.updatedAt.getTime() !== replyTime.getTime()) {
					await db.update(calendarOccurrenceResponses).set({ updatedAt: replyTime }).where(eq(calendarOccurrenceResponses.id, rid));
				}
			} else {
				await db.insert(calendarOccurrenceResponses).values({ id: rid, eventId: found.event.id, occurrenceMs, guest: answer.email, status: answer.status, updatedAt: replyTime });
				changed = true;
			}
			if (isDavResource && overrideResponses[answer.email] !== answer.status) {
				overrideResponses[answer.email] = answer.status;
				overrideChanged = true;
			}
			repliedParticipant = answer.email;
		}
		if (isDavResource && overrideChanged) {
			const responseJson = JSON.stringify(overrideResponses);
			const duration = Math.max(0, found.event.endsAt.getTime() - found.event.startsAt.getTime());
			if (overrideRow) {
				await updateCalendarEvent(db, { id: overrideRow.id, userId }, { attendeeResponses: responseJson }, { schemaReady, existing: overrideRow, now });
			} else {
				await insertCalendarEvent(db, userId, {
					id: newId("evt"), userId, mailboxId: found.event.mailboxId,
					title: found.event.title, description: found.event.description, location: found.event.location,
					attendees: found.event.attendees, attendeeResponses: responseJson, color: found.event.color,
					repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null,
					repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: "[]",
					timeZone: found.event.timeZone,
					startsAt: new Date(occurrenceMs), endsAt: new Date(occurrenceMs + duration), allDay: found.event.allDay,
					eventSequence: 0, inviteSequence: found.event.inviteSequence, inviteMessageId: found.event.inviteMessageId,
					inviteSender: found.event.inviteSender, responseStatus: found.event.responseStatus,
					davObjectId: found.event.id, recurrenceId: new Date(occurrenceMs), createdAt: now, updatedAt: now,
				}, { schemaReady, checkUid: false, now });
			}
			changed = true;
		}
		if (!changed) return;
		let existingResponses: Record<string, string> = {};
		try { existingResponses = JSON.parse(found.event.attendeeResponses || "{}") as Record<string, string>; } catch { existingResponses = {}; }
		const participants = repliedParticipant ? participantsAfterReply(found.event, existingResponses, repliedParticipant, answers.find((answer) => answer.email === repliedParticipant)?.status ?? "accepted", invite.sequence, replyTime, false) : undefined;
		await updateCalendarEvent(db, { id: found.event.id, userId }, { updatedAt: now, ...(participants ? { participants } : {}) }, { schemaReady, existing: found.event, now, syncLegacy: false });
		return;
	}
	let responses: Record<string, string> = {};
	try { responses = JSON.parse(found.event.attendeeResponses || "{}") as Record<string, string>; } catch { /* start fresh */ }
	let changed = false;
	let body = found.body;
	for (const answer of answers) {
		// The whole-series answer uses occurrence_ms 0 as its private ordering row; the calendar page shows only real occurrences.
		const rid = await occurrenceResponseId(found.event.id, 0, answer.email);
		const [stored] = await db.select({ status: calendarOccurrenceResponses.status, updatedAt: calendarOccurrenceResponses.updatedAt })
			.from(calendarOccurrenceResponses).where(eq(calendarOccurrenceResponses.id, rid)).limit(1);
		if (stored && olderThanStored(stored.updatedAt)) continue;
		if (stored) {
			if (stored.status !== answer.status) {
				await db.update(calendarOccurrenceResponses).set({ status: answer.status, updatedAt: replyTime }).where(eq(calendarOccurrenceResponses.id, rid));
			} else if (stored.updatedAt.getTime() !== replyTime.getTime()) {
				await db.update(calendarOccurrenceResponses).set({ updatedAt: replyTime }).where(eq(calendarOccurrenceResponses.id, rid));
			}
		} else {
			await db.insert(calendarOccurrenceResponses).values({ id: rid, eventId: found.event.id, occurrenceMs: 0, guest: answer.email, status: answer.status, updatedAt: replyTime });
		}
		if (responses[answer.email] !== answer.status) {
			responses[answer.email] = answer.status;
			changed = true;
		}
		if (body !== null) {
			const next = updateStoredBodyPartstat(body, { guest: answer.email, status: answer.status, timeZone: found.event.timeZone });
			if (next && next !== body) {
				body = next;
				changed = true;
			}
		}
	}
	if (!changed) return;
	if (body !== null && body !== found.body) {
		await db.update(davCalendarObjects).set({ body, size: new TextEncoder().encode(body).byteLength, updatedAt: now })
			.where(and(eq(davCalendarObjects.id, found.event.id), eq(davCalendarObjects.userId, userId)));
	}
	const replied = answers[answers.length - 1];
	const participants = replied ? participantsAfterReply(found.event, responses, replied.email, replied.status, invite.sequence, replyTime) : undefined;
	await updateCalendarEvent(db, { id: found.event.id, userId }, { attendeeResponses: JSON.stringify(responses), updatedAt: now, ...(participants ? { participants } : {}) }, { schemaReady, existing: found.event, now });
}

/**
 * Called when mail arrives. A new invitation becomes a pending event on the recipient's calendar,
 * an updated one refreshes the same event (and asks again if the time moved), a cancellation removes it.
 * Existing events are found by UID across web events, CalDAV resources and earlier invitation rows, and a
 * message may change one only under the sender rule. It must never make delivery fail, so every error is
 * logged and swallowed.
 */
export async function registerInboundInvite(env: CloudflareEnv, input: { userId: string; mailboxId: string; messageId: string; senderAddress: string; attachments: AttachmentContent[]; dmarc?: "pass" | "fail"; dmarcPassed?: boolean }): Promise<void> {
	try {
		const attachment = findInviteAttachment(input.attachments);
		if (!attachment?.content || attachment.content.byteLength > MAX_INVITE_BYTES) return;
		const db = getDb(env);
		const schemaReady = await calendarSchemaReady(env);
		const recipientZone = await recipientInviteTimeZone(db, input.userId);
		const inviteText = new TextDecoder().decode(attachment.content);
		const invite = parseInvite(inviteText, { timeZone: recipientZone ?? "UTC" });
		if (!invite) return;
		// A file without METHOD defaults to PUBLISH; treat that as a REQUEST so plain provider invites auto-add.
		// The stored method keeps PUBLISH, so the card and the message GET/POST behavior are unchanged.
		const effectiveMethod = invite.method === "PUBLISH" && invite.methodAbsent ? "REQUEST" : invite.method;
		if (effectiveMethod !== "REQUEST" && effectiveMethod !== "CANCEL" && effectiveMethod !== "REPLY") return;
		// All-day or floating times read without knowing the recipient's zone would land at the wrong time (and a refresh
		// would look like a move), so such an invitation waits for the user to answer it from the message instead.
		if (!recipientZone && inboundNeedsRecipientZone(invite)) return;
		const userZone = recipientZone ?? "UTC";
		const dmarc = input.dmarc ?? (input.dmarcPassed === true ? "pass" : undefined);
		// An explicit DMARC failure never changes a calendar event, even with spam protection off. A known
		// calendar relay always needs a pass; a direct sender without a result keeps the old behaviour.
		if (dmarc === "fail") return;
		if (isKnownCalendarRelay(input.senderAddress) && dmarc !== "pass") return;
		const dmarcPassed = dmarc === "pass";
		if (invite.method === "REPLY") {
			await applyInviteReply(env, input.userId, input.senderAddress, invite, dmarcPassed);
			return;
		}
		// A METHOD-less file is easy to spoof, so it auto-adds only when the ORGANIZER proves the sender:
		// a valid calendar address on the sender's own address or domain.
		if (invite.methodAbsent && invite.method === "PUBLISH") {
			const organizerAddress = getEmailAddress(invite.organizer ?? "").trim().toLowerCase();
			const senderAddress = getEmailAddress(input.senderAddress).trim().toLowerCase();
			const domainOf = (address: string) => address.slice(address.indexOf("@") + 1);
			if (!organizerAddress || !isIcsAddress(organizerAddress) || !senderAddress || (organizerAddress !== senderAddress && domainOf(organizerAddress) !== domainOf(senderAddress))) return;
		}
		const found = await findEventByUid(db, input.userId, invite.uid);
		const sender = normalizeInviteSender(input.senderAddress);
		if (found) {
			const ownAddresses = await listOwnAddresses(db, input.userId);
			const actor = storedOrganizer(found.event, found.body, ownAddresses);
			if (!senderMayChangeInviteEvent({
				sender: input.senderAddress,
				messageOrganizer: invite.organizer,
				dmarcPassed,
				inviteSender: found.event.inviteSender,
				organizer: actor.organizer,
				organizerIsUser: actor.organizerIsUser,
				ownAddresses: [...ownAddresses],
			})) return;
		}
		const existing = found?.event ?? null;
		const id = existing?.id ?? await inviteEventId(input.userId, invite.uid);
		// Same sequence with an older or equal DTSTAMP is a duplicate delivery: no write, no updated bump, no mail.
		if (existing && existing.inviteSequence != null && invite.sequence === existing.inviteSequence && schemaReady && existing.inviteDtstamp && invite.dtstamp && invite.dtstamp.getTime() <= existing.inviteDtstamp.getTime()) return;
		const tombstoneId = await inviteEventId(input.userId, invite.uid);
		// An unknown CANCEL from one sender must not block a real invitation from another sender.
		const unknownCancelTombstoneId = await inviteEventId(input.userId, `unknown-cancel\0${invite.uid}\0${sender}`);
		const where = and(eq(calendarEvents.id, id), eq(calendarEvents.userId, input.userId));
		// A remembered cancellation wins over a late or re-sent revision: only a newer revision from the same
		// sender clears it and proceeds. Anything else is ignored, and an ignored plan never clears it.
		const plan = planInboundInvite({ method: effectiveMethod, recurrenceId: invite.recurrenceId, sequence: invite.sequence }, existing);
		const [deletionTombstone] = await db.select().from(calendarInviteTombstones).where(eq(calendarInviteTombstones.id, tombstoneId)).limit(1);
		const [unknownCancelTombstone] = deletionTombstone
			? [undefined]
			: await db.select().from(calendarInviteTombstones).where(eq(calendarInviteTombstones.id, unknownCancelTombstoneId)).limit(1);
		const tombstone = deletionTombstone ?? unknownCancelTombstone;
		const tombstoneKey = deletionTombstone ? tombstoneId : unknownCancelTombstoneId;
		// A whole-series CANCEL can arrive before its REQUEST; remember it under this sender so the late REQUEST
		// from the real sender still creates the event, while the same sender's older revision stays ignored.
		if (!tombstone && effectiveMethod === "CANCEL" && !invite.recurrenceId && !existing) {
			await db.insert(calendarInviteTombstones).values({ id: unknownCancelTombstoneId, userId: input.userId, inviteSequence: invite.sequence, inviteSender: sender, cancelledAt: new Date() });
			return;
		}
		if (tombstone) {
			if (invite.sequence <= tombstone.inviteSequence) return;
			if (sender !== normalizeInviteSender(tombstone.inviteSender)) return;
			if (plan.action === "ignore") {
				// Still a remembered cancellation, just a newer one: keep it and record the newer sequence/sender.
				await db.update(calendarInviteTombstones).set({ inviteSequence: invite.sequence, inviteSender: sender, cancelledAt: new Date() }).where(eq(calendarInviteTombstones.id, tombstoneKey));
				return;
			}
			// Only the paths that actually write clear the tombstone; delete/exclude keep it via their own handling below.
			if (plan.action === "insert" || plan.action === "update" || plan.action === "upsert-override") await db.delete(calendarInviteTombstones).where(eq(calendarInviteTombstones.id, tombstoneKey));
		}
		if (plan.action === "ignore") return;
		const isDavResource = !!found && (found.body !== null || found.event.davObjectId === found.event.id);
		if (plan.action === "delete") {
			// The cancellation is remembered, so a late REQUEST for the same UID arriving later (or a
			// re-invitation with an older SEQUENCE) does not recreate the event.
			if (isDavResource) await db.delete(calendarEvents).where(and(eq(calendarEvents.userId, input.userId), or(eq(calendarEvents.id, id), eq(calendarEvents.davObjectId, id))));
			else await db.delete(calendarEvents).where(where);
			const [remembered] = await db.select({ id: calendarInviteTombstones.id }).from(calendarInviteTombstones).where(eq(calendarInviteTombstones.id, tombstoneId)).limit(1);
			if (remembered) await db.update(calendarInviteTombstones).set({ inviteSequence: invite.sequence, inviteSender: sender, cancelledAt: new Date() }).where(eq(calendarInviteTombstones.id, tombstoneId));
			else await db.insert(calendarInviteTombstones).values({ id: tombstoneId, userId: input.userId, inviteSequence: invite.sequence, inviteSender: sender, cancelledAt: new Date() });
			return;
		}
		const inviteOrganizer = invite.organizer ?? existing?.organizer ?? null;
		const inviteParticipants = (row: CalendarEventRow | null) => buildParticipantsJson({
			organizer: inviteOrganizer,
			organizerName: invite.organizerName,
			attendees: invite.attendees.map((attendee) => attendee.email),
			attendeeResponses: row?.attendeeResponses ?? null,
			existing: row?.participants ?? null,
		});
		if (plan.action === "exclude") {
			if (!existing) return;
			await db.update(calendarEvents).set({ excludedOccurrences: addExcludedOccurrence(existing.excludedOccurrences, plan.occurrence), inviteSender: existing.inviteSender || sender, updatedAt: new Date() }).where(where);
			if (isDavResource) await db.delete(calendarEvents).where(and(eq(calendarEvents.userId, input.userId), eq(calendarEvents.davObjectId, id), eq(calendarEvents.recurrenceId, plan.occurrence)));
			return;
		}
		if (plan.action === "upsert-override") {
			if (!existing) return;
			const now = new Date();
			if (isDavResource) {
				const [override] = await db.select(calendarEventColumns(schemaReady)).from(calendarEvents)
					.where(and(eq(calendarEvents.userId, input.userId), eq(calendarEvents.davObjectId, id), eq(calendarEvents.recurrenceId, plan.occurrence)))
					.limit(1) as unknown as CalendarEventRow[];
				if (!override) {
					const occurrenceMs = plan.occurrence.getTime();
					const starts = expandEvent(existing, new Date(occurrenceMs), new Date(occurrenceMs + 1), 1).starts;
					if (!starts.some((date) => date.getTime() === occurrenceMs)) return;
				}
				const attendees = JSON.stringify(inviteGuestAddresses(invite));
				const overrideFields = {
					title: invite.title, description: invite.description, location: invite.location, attendees,
					startsAt: invite.startsAt, endsAt: invite.endsAt, allDay: invite.allDay,
					timeZone: invite.timeZone ?? override?.timeZone ?? existing.timeZone,
					inviteSequence: invite.sequence, inviteMessageId: input.messageId,
					inviteSender: override?.inviteSender || existing.inviteSender || sender,
					uid: null, organizer: inviteOrganizer, participants: inviteParticipants(override ?? existing), inviteDtstamp: invite.dtstamp ?? null,
				};
				if (override) {
					await updateCalendarEvent(db, { id: override.id, userId: input.userId }, overrideFields, { schemaReady, existing: override, now });
				} else {
					await insertCalendarEvent(db, input.userId, {
						id: newId("evt"), userId: input.userId, mailboxId: existing.mailboxId,
						color: existing.color, repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null,
						repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: "[]",
						eventSequence: 0, responseStatus: existing.responseStatus,
						davObjectId: id, recurrenceId: plan.occurrence, createdAt: now, updatedAt: now, ...overrideFields,
					}, { schemaReady, checkUid: false, now });
				}
			} else {
				await upsertEventOverride(db, id, { occurrenceMs: plan.occurrence.getTime(), startsAt: invite.startsAt, endsAt: invite.endsAt });
			}
			await updateCalendarEvent(db, { id, userId: input.userId }, {
				inviteSequence: invite.sequence, inviteMessageId: input.messageId, inviteSender: existing.inviteSender || sender,
				uid: existing.uid ?? invite.uid, organizer: inviteOrganizer, participants: inviteParticipants(existing), inviteDtstamp: invite.dtstamp ?? null, updatedAt: now,
			}, { schemaReady, existing, now, syncLegacy: false });
			return;
		}
		const values = { ...inviteEventValues(invite, invite.timeZone ?? (isDavResource ? existing?.timeZone ?? userZone : userZone), existing?.excludedOccurrences), inviteSender: existing?.inviteSender || sender };
		if (plan.action === "insert" || !existing) {
			// The reminder is written once on insert; the event editor stays the only later overwriter.
			await insertCalendarEvent(db, input.userId, {
				id, userId: input.userId, mailboxId: input.mailboxId, color: "#2563eb", responseStatus: "needs-action", inviteMessageId: input.messageId,
				...values, ...(invite.alarmMinutes != null ? { reminderMinutes: invite.alarmMinutes } : {}),
				uid: invite.uid, organizer: inviteOrganizer, participants: inviteParticipants(null), inviteDtstamp: invite.dtstamp ?? null,
			}, { schemaReady, rawBody: { body: inviteText, uid: invite.uid, name: `${id}.ics` } });
			await mergeRdateOverrides(db, id, invite);
			await recordOutsideInvitation(env, "received", [sender], { eventId: id, targetUserId: input.userId, mailboxId: input.mailboxId });
			return;
		}
		const moved = existing.startsAt.getTime() !== invite.startsAt.getTime() || existing.endsAt.getTime() !== invite.endsAt.getTime();
		const updateValues = {
			...values,
			...(isDavResource ? { attendees: JSON.stringify(inviteGuestAddresses(invite)) } : {}),
			inviteMessageId: input.messageId,
			responseStatus: moved ? "needs-action" : existing.responseStatus,
			// Fill in a reminder only when the row has none; never overwrite the user's own setting.
			...(existing.reminderMinutes == null && invite.alarmMinutes != null ? { reminderMinutes: invite.alarmMinutes } : {}),
			uid: existing.uid ?? invite.uid, organizer: inviteOrganizer, participants: inviteParticipants(existing), inviteDtstamp: invite.dtstamp ?? null,
		};
		await updateCalendarEvent(db, { id, userId: input.userId }, updateValues, {
			schemaReady, existing,
			rawBody: isDavResource ? null : { body: inviteText, uid: invite.uid, name: `${id}.ics` },
		});
		// A refreshed series keeps its per-occurrence edits; new RDATEs join them, dropped ones stay.
		if (!isDavResource) await mergeRdateOverrides(db, id, invite);
	} catch (error) {
		console.error(`Invitation registration failed for ${input.messageId}`, error);
	}
}
