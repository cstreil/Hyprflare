import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { calendarEvents } from "@/db/schema";
import {
	buildParticipantsJson,
	calendarEventColumns,
	calendarEventUid,
	calendarEventsWriteTable,
	calendarRowsHash,
	calendarSchemaReady,
	defaultCalendarUid,
	findCalendarUidConflict,
	legacyFromParticipantsJson,
	syncCalendarObjectUid,
	upsertCalendarObject,
	type CalendarEventRow,
} from "./uid";

/**
 * One shared writer for calendar event rows: native web/agent/booking writes, CalDAV, imports and inbound
 * invitations all go through these helpers, so uid derivation/duplicates, the JSCalendar columns, raw stored
 * bodies and updated_at stay consistent. Every write runs unharmed against the pre-migration schema: new
 * columns are stripped when the probe reports the calendar migration is not applied yet.
 */

const NEW_KEYS = ["uid", "organizer", "privacy", "eventStatus", "participants", "alerts", "freeBusyStatus", "inviteDtstamp", "isDraft", "useDefaultAlerts", "extra"] as const;
const NEW_KEY_SET = new Set<string>(NEW_KEYS);

export type CalendarEventValues = Record<string, unknown> & { id: string; userId: string };
export type CalendarEventPatch = Record<string, unknown>;
export type CalendarRawBody = { body: string; uid?: string | null; name?: string | null; rowsHash?: string | null };
export type CalendarWriteOptions = { schemaReady?: boolean; rawBody?: CalendarRawBody | null; checkUid?: boolean; existing?: CalendarEventRow | null; now?: Date; rawOverrides?: Partial<CalendarEventRow>[]; syncLegacy?: boolean };

/** Thrown when a master row already has the uid (JMAP answers alreadyExists, CalDAV 403 no-uid-conflict). */
export class CalendarUidConflictError extends Error {
	constructor(readonly existingId: string, readonly existingName: string | null = null) {
		super(`A calendar event with this uid already exists: ${existingId}`);
		this.name = "CalendarUidConflictError";
	}
}

export function isOverrideRow(row: { id: string; davObjectId?: string | null; recurrenceId?: Date | null }): boolean {
	return row.recurrenceId != null || (row.davObjectId != null && row.davObjectId !== row.id);
}

/** Drops the JMAP columns when the migration is not present, so insert/update statements stay valid on the old schema. */
export function stripNewCalendarColumns<T extends Record<string, unknown>>(values: T): T {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(values)) if (!NEW_KEY_SET.has(key)) result[key] = value;
	return result as T;
}

/** DAV batch helper: keep the new columns only when the calendar migration is applied. */
export function withCalendarSchemaColumns<T extends Record<string, unknown>>(values: T, ready: boolean): T {
	return ready ? values : stripNewCalendarColumns(values);
}

function participantPatch(values: Record<string, unknown>, existing: CalendarEventRow | null | undefined, ready: boolean, syncLegacy: boolean): Record<string, unknown> {
	if (!ready) return values;
	const result = { ...values };
	if (syncLegacy && result.participants !== undefined && !("attendees" in result) && !("attendeeResponses" in result)) {
		const legacy = legacyFromParticipantsJson(typeof result.participants === "string" ? result.participants : null);
		if (legacy) {
			result.attendees = legacy.attendees;
			result.attendeeResponses = legacy.attendeeResponses;
		} else if (result.participants === null) {
			result.attendees = "[]";
			result.attendeeResponses = null;
		}
	}
	if (result.participants === undefined && ("attendees" in result || "attendeeResponses" in result || "organizer" in result)) {
		const organizer = "organizer" in result ? result.organizer as string | null | undefined : existing?.organizer;
		const attendees = "attendees" in result ? result.attendees as string | readonly string[] | undefined : existing?.attendees;
		const attendeeResponses = "attendeeResponses" in result ? result.attendeeResponses as string | null | undefined : existing?.attendeeResponses;
		const derived = buildParticipantsJson({ organizer, attendees, attendeeResponses, existing: existing?.participants ?? null });
		if (derived || result.participants === null) result.participants = derived;
	}
	return result;
}

/**
 * Inserts one event row and, when given, stores its original iCalendar text + UID in dav_calendar_objects (even
 * before the migration, which is how the uid backfill recovers legacy invitations/imports). Master rows get a
 * uid (explicit, raw-body, or `<id>@mailflare`); override rows keep uid NULL so the per-user unique index works.
 */
export async function insertCalendarEvent(db: AppDatabase, userId: string, input: CalendarEventValues, options: CalendarWriteOptions = {}): Promise<Record<string, unknown>> {
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	const now = options.now ?? new Date();
	const id = String(input.id);
	let values: Record<string, unknown> = { createdAt: now, updatedAt: now, ...input, id, userId };
	if (ready) {
		const override = isOverrideRow({ id, davObjectId: values.davObjectId as string | null | undefined, recurrenceId: values.recurrenceId as Date | null | undefined });
		let uid: string | null = null;
		if (override) {
			values.uid = null;
		} else {
			uid = typeof values.uid === "string" && values.uid ? values.uid : options.rawBody?.uid?.trim() || defaultCalendarUid(id);
			if (options.checkUid !== false) {
				const conflict = await findCalendarUidConflict(db, userId, uid, null, { ready });
				if (conflict) throw new CalendarUidConflictError(conflict.id, conflict.name);
			}
			values.uid = uid;
		}
		values = participantPatch(values, null, true, true);
	} else {
		values = stripNewCalendarColumns(values);
	}
	await db.insert(calendarEventsWriteTable(ready)).values(values as typeof calendarEvents.$inferInsert);
	if (options.rawBody) {
		const storedUid = ready && typeof values.uid === "string" && values.uid ? values.uid : options.rawBody.uid?.trim() || defaultCalendarUid(id);
		const rowsHash = options.rawBody.rowsHash ?? await calendarRowsHash(values as Partial<CalendarEventRow>, options.rawOverrides ?? []);
		await upsertCalendarObject(db, { id, userId, uid: storedUid, body: options.rawBody.body, name: options.rawBody.name ?? null, rowsHash, now });
	}
	return values;
}

/**
 * Updates one event row by id+userId: bumps updated_at by default, keeps participants/attendees in sync, checks
 * uid duplicates on masters, keeps dav_calendar_objects.uid/body in step. On the old schema only legacy columns
 * are written (an update that only names new columns becomes a no-op).
 */
export async function updateCalendarEvent(db: AppDatabase, where: { id: string; userId: string }, input: CalendarEventPatch, options: CalendarWriteOptions = {}): Promise<Record<string, unknown>> {
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	const now = options.now ?? new Date();
	const existing = options.existing ?? (ready
		? (await db.select(calendarEventColumns(true)).from(calendarEvents).where(and(eq(calendarEvents.id, where.id), eq(calendarEvents.userId, where.userId))).limit(1))[0] as CalendarEventRow | undefined
		: undefined);
	let values: Record<string, unknown> = { ...input };
	if (ready) {
		const override = existing ? isOverrideRow(existing) : isOverrideRow({ id: where.id, davObjectId: values.davObjectId as string | null | undefined, recurrenceId: values.recurrenceId as Date | null | undefined });
		if (override) delete values.uid;
		else if (values.uid === undefined && existing && !existing.uid) values.uid = options.rawBody?.uid?.trim() || defaultCalendarUid(where.id);
		if (!override && typeof values.uid === "string" && values.uid && values.uid !== existing?.uid && options.checkUid !== false) {
			const conflict = await findCalendarUidConflict(db, where.userId, values.uid, where.id, { ready });
			if (conflict) throw new CalendarUidConflictError(conflict.id, conflict.name);
		}
		values = participantPatch(values, existing, true, options.syncLegacy !== false);
		if (!("updatedAt" in values)) values.updatedAt = now;
	} else {
		values = stripNewCalendarColumns(values);
		if (Object.keys(values).length && !("updatedAt" in values)) values.updatedAt = now;
	}
	if (Object.keys(values).length) {
		await db.update(calendarEvents).set(values as Partial<typeof calendarEvents.$inferInsert>).where(and(eq(calendarEvents.id, where.id), eq(calendarEvents.userId, where.userId)));
	}
	if (options.rawBody) {
		const storedUid = options.rawBody.uid?.trim() || (typeof values.uid === "string" && values.uid) || (existing ? calendarEventUid(existing) : defaultCalendarUid(where.id));
		const rowsHash = options.rawBody.rowsHash ?? await calendarRowsHash({ ...(existing ?? {}), ...values } as Partial<CalendarEventRow>, options.rawOverrides ?? []);
		await upsertCalendarObject(db, { id: where.id, userId: where.userId, uid: storedUid, body: options.rawBody.body, name: options.rawBody.name ?? null, rowsHash, now });
	} else if (ready && typeof values.uid === "string" && values.uid) {
		await syncCalendarObjectUid(db, where.userId, where.id, values.uid);
	}
	return values;
}

/** Deletes an event row (triggers log destroyed; cascades remove the stored body/overrides). */
export async function deleteCalendarEvent(db: AppDatabase, userId: string, id: string): Promise<void> {
	await db.delete(calendarEvents).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId)));
}

/** Reads one event in the schema the database actually has. */
export async function findCalendarEvent(db: AppDatabase, userId: string, id: string, options: { schemaReady?: boolean } = {}): Promise<CalendarEventRow | null> {
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	const [row] = await db.select(calendarEventColumns(ready)).from(calendarEvents).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId))).limit(1);
	return (row as CalendarEventRow | undefined) ?? null;
}
