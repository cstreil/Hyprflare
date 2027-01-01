import { and, eq, exists, inArray, ne, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { calendarEvents, davCalendarObjects, davSyncState } from "@/db/schema";
import { effectiveCalendarId, storedCalendarIdForWrite } from "./calendars";
import {
	buildParticipantsJson,
	calendarEventColumns,
	calendarEventUid,
	calendarEventsWriteTable,
	calendarMultipleReady,
	calendarRowsHash,
	calendarSchemaReady,
	defaultCalendarUid,
	findCalendarUidConflict,
	legacyFromParticipantsJson,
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
const MULTIPLE_KEYS = ["calendarId", "useCalendarColor"] as const;
const MULTIPLE_KEY_SET = new Set<string>(MULTIPLE_KEYS);

export type CalendarEventValues = Record<string, unknown> & { id: string; userId: string };
export type CalendarEventPatch = Record<string, unknown>;
export type CalendarRawBody = { body: string; uid?: string | null; name?: string | null; rowsHash?: string | null };
export type CalendarWriteOptions = { schemaReady?: boolean; multipleReady?: boolean; rawBody?: CalendarRawBody | null; checkUid?: boolean; existing?: CalendarEventRow | null; now?: Date; rawOverrides?: Partial<CalendarEventRow>[]; syncLegacy?: boolean; /** Conditional update on the sequence read before planning: a concurrent edit loses the batch. */ expectedSequence?: number; /** When given, the write statements are appended here instead of executed so the caller batches them with its own statements. */ batch?: unknown[] };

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

/** Drops calendar_id/use_calendar_color when the multiple-calendar migrations are not both applied. */
export function stripMultipleCalendarColumns<T extends Record<string, unknown>>(values: T): T {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(values)) if (!MULTIPLE_KEY_SET.has(key)) result[key] = value;
	return result as T;
}

/** DAV batch helper: keep only the calendar columns the database actually has. */
export function withCalendarSchemaColumns<T extends Record<string, unknown>>(values: T, ready: boolean, multipleReady = false): T {
	let result = values;
	if (!ready) result = stripNewCalendarColumns(result);
	if (!ready || !multipleReady) result = stripMultipleCalendarColumns(result);
	return result;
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

/** The upsert statement for one stored iCalendar object, for callers that batch it with other writes. */
export function upsertCalendarObjectStatement(db: AppDatabase, input: { id: string; userId: string; uid: string; body: string; name?: string | null; rowsHash?: string | null; size?: number; now?: Date }) {
	const now = input.now ?? new Date();
	const size = input.size ?? new TextEncoder().encode(input.body).byteLength;
	return db.insert(davCalendarObjects).values({
		id: input.id, userId: input.userId, collectionId: `cal:${input.userId}`,
		name: input.name ?? `${input.id}.ics`, uid: input.uid, body: input.body, rowsHash: input.rowsHash ?? null,
		size, createdAt: now, updatedAt: now,
	}).onConflictDoUpdate({
		target: davCalendarObjects.id,
		set: {
			uid: input.uid,
			...(input.name ? { name: input.name } : {}),
			body: input.body,
			rowsHash: input.rowsHash ?? null,
			size,
			updatedAt: now,
		},
	});
}

/**
 * Inserts one event row and, when given, stores its original iCalendar text + UID in dav_calendar_objects (even
 * before the migration, which is how the uid backfill recovers legacy invitations/imports). Master rows get a
 * uid (explicit, raw-body, or `<id>@mailflare`); override rows keep uid NULL so the per-user unique index works.
 */
export async function insertCalendarEvent(db: AppDatabase, userId: string, input: CalendarEventValues, options: CalendarWriteOptions = {}): Promise<Record<string, unknown>> {
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	const multipleReady = ready && (options.multipleReady ?? await calendarMultipleReady(db));
	const now = options.now ?? new Date();
	const id = String(input.id);
	let values: Record<string, unknown> = { createdAt: now, updatedAt: now, ...input, id, userId };
	const override = isOverrideRow({ id, davObjectId: values.davObjectId as string | null | undefined, recurrenceId: values.recurrenceId as Date | null | undefined });
	if (ready) {
		let uid: string | null = null;
		if (override) {
			values.uid = null;
		} else {
			uid = typeof values.uid === "string" && values.uid ? values.uid : options.rawBody?.uid?.trim() || defaultCalendarUid(id);
			if (options.checkUid !== false) {
				const conflict = await findCalendarUidConflict(db, userId, uid, null, { ready, multipleReady });
				if (conflict) throw new CalendarUidConflictError(conflict.id, conflict.name);
			}
			values.uid = uid;
		}
		values = participantPatch(values, null, true, true);
	} else {
		values = stripNewCalendarColumns(values);
	}
	if (multipleReady) {
		if (override) {
			const masterId = typeof values.davObjectId === "string" && values.davObjectId ? values.davObjectId : id;
			const [master] = await db
				.select({ calendarId: calendarEvents.calendarId, useCalendarColor: calendarEvents.useCalendarColor })
				.from(calendarEvents)
				.where(and(eq(calendarEvents.id, masterId), eq(calendarEvents.userId, userId)))
				.limit(1);
			if (master) {
				values.calendarId = await effectiveCalendarId(db, userId, master.calendarId);
				values.useCalendarColor = master.useCalendarColor ?? true;
			} else {
				const requested = values.calendarId as string | null | undefined;
				values.calendarId = typeof requested === "string" || requested === null ? await storedCalendarIdForWrite(db, userId, requested) : await storedCalendarIdForWrite(db, userId, undefined);
				values.useCalendarColor = typeof values.useCalendarColor === "boolean" ? values.useCalendarColor : true;
			}
		} else {
			values.calendarId = await storedCalendarIdForWrite(db, userId, values.calendarId as string | null | undefined);
			values.useCalendarColor = typeof values.useCalendarColor === "boolean" ? values.useCalendarColor : true;
		}
	} else {
		values = stripMultipleCalendarColumns(values);
	}
	const insertStatement = db.insert(calendarEventsWriteTable(ready, multipleReady)).values(values as typeof calendarEvents.$inferInsert);
	let objectStatement: unknown = null;
	if (options.rawBody) {
		const storedUid = ready && typeof values.uid === "string" && values.uid ? values.uid : options.rawBody.uid?.trim() || defaultCalendarUid(id);
		const rowsHash = options.rawBody.rowsHash ?? await calendarRowsHash(values as Partial<CalendarEventRow>, options.rawOverrides ?? []);
		objectStatement = upsertCalendarObjectStatement(db, { id, userId, uid: storedUid, body: options.rawBody.body, name: options.rawBody.name ?? null, rowsHash, now });
	}
	if (options.batch) {
		options.batch.push(insertStatement);
		if (objectStatement) options.batch.push(objectStatement);
		return values;
	}
	await insertStatement;
	if (objectStatement) await objectStatement;
	return values;
}

/**
 * Updates one event row by id+userId: bumps updated_at by default, keeps participants/attendees in sync, checks
 * uid duplicates on masters, keeps dav_calendar_objects.uid/body in step. On the old schema only legacy columns
 * are written (an update that only names new columns becomes a no-op).
 */
export async function updateCalendarEvent(db: AppDatabase, where: { id: string; userId: string }, input: CalendarEventPatch, options: CalendarWriteOptions = {}): Promise<Record<string, unknown>> {
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	const multipleReady = ready && (options.multipleReady ?? await calendarMultipleReady(db));
	const now = options.now ?? new Date();
	const existing = options.existing ?? (ready
		? (await db.select(calendarEventColumns(true, multipleReady)).from(calendarEvents).where(and(eq(calendarEvents.id, where.id), eq(calendarEvents.userId, where.userId))).limit(1))[0] as CalendarEventRow | undefined
		: undefined);
	let values: Record<string, unknown> = { ...input };
	const override = existing ? isOverrideRow(existing) : isOverrideRow({ id: where.id, davObjectId: values.davObjectId as string | null | undefined, recurrenceId: values.recurrenceId as Date | null | undefined });
	if (ready) {
		if (override) delete values.uid;
		// Legacy rows keep uid NULL until the backfill recovers their original UID from the stored object/body/mail.
		else if (existing && !existing.uid) delete values.uid;
		else if (typeof values.uid === "string" && values.uid && values.uid !== existing?.uid && options.checkUid !== false) {
			const conflict = await findCalendarUidConflict(db, where.userId, values.uid, where.id, { ready, multipleReady });
			if (conflict) throw new CalendarUidConflictError(conflict.id, conflict.name);
		}
		values = participantPatch(values, existing, true, options.syncLegacy !== false);
		if (!("updatedAt" in values)) values.updatedAt = now;
	} else {
		values = stripNewCalendarColumns(values);
		if (Object.keys(values).length && !("updatedAt" in values)) values.updatedAt = now;
	}
	if (multipleReady) {
		if (override) {
			delete values.calendarId;
			delete values.useCalendarColor;
		} else {
			if (Object.hasOwn(values, "calendarId")) {
				if (values.calendarId === undefined) delete values.calendarId;
				else values.calendarId = await storedCalendarIdForWrite(db, where.userId, values.calendarId as string | null);
			}
			if (Object.hasOwn(values, "useCalendarColor") && typeof values.useCalendarColor !== "boolean") delete values.useCalendarColor;
		}
	} else {
		values = stripMultipleCalendarColumns(values);
	}
	const updateCondition = options.expectedSequence === undefined
		? and(eq(calendarEvents.id, where.id), eq(calendarEvents.userId, where.userId))
		: and(eq(calendarEvents.id, where.id), eq(calendarEvents.userId, where.userId), eq(calendarEvents.eventSequence, options.expectedSequence));
	const updateStatement = Object.keys(values).length
		? db.update(calendarEvents).set(values as Partial<typeof calendarEvents.$inferInsert>).where(updateCondition)
		: null;
	// Keep the master's override rows on the master's calendar and colour flag.
	let overrideStatement: unknown = null;
	if (multipleReady && (Object.hasOwn(values, "calendarId") || Object.hasOwn(values, "useCalendarColor"))) {
		const patch: Record<string, unknown> = {};
		if (Object.hasOwn(values, "calendarId")) patch.calendarId = values.calendarId;
		if (Object.hasOwn(values, "useCalendarColor")) patch.useCalendarColor = values.useCalendarColor;
		overrideStatement = db.update(calendarEvents).set(patch as Partial<typeof calendarEvents.$inferInsert>).where(and(
			eq(calendarEvents.userId, where.userId),
			eq(calendarEvents.davObjectId, where.id),
			ne(calendarEvents.id, where.id),
		));
	}
	let objectStatement: unknown = null;
	let uidStatement: unknown = null;
	if (options.rawBody) {
		const storedUid = options.rawBody.uid?.trim() || (typeof values.uid === "string" && values.uid) || (existing ? calendarEventUid(existing) : defaultCalendarUid(where.id));
		const rowsHash = options.rawBody.rowsHash ?? await calendarRowsHash({ ...(existing ?? {}), ...values } as Partial<CalendarEventRow>, options.rawOverrides ?? []);
		objectStatement = upsertCalendarObjectStatement(db, { id: where.id, userId: where.userId, uid: storedUid, body: options.rawBody.body, name: options.rawBody.name ?? null, rowsHash, now });
	} else if (ready && typeof values.uid === "string" && values.uid) {
		uidStatement = db.update(davCalendarObjects).set({ uid: values.uid }).where(and(eq(davCalendarObjects.id, where.id), eq(davCalendarObjects.userId, where.userId)));
	}
	if (options.batch) {
		if (updateStatement) options.batch.push(updateStatement);
		if (overrideStatement) options.batch.push(overrideStatement);
		if (objectStatement) options.batch.push(objectStatement);
		if (uidStatement) options.batch.push(uidStatement);
		return values;
	}
	if (updateStatement) await updateStatement;
	if (overrideStatement) await overrideStatement;
	if (objectStatement) await objectStatement;
	if (uidStatement) await uidStatement;
	return values;
}


/**
 * Guard statements that abort the batch when the event's sequence is no longer `expectedSequence` (a concurrent
 * web/JMAP/DAV edit won). The duplicate primary key in `dav_sync_state` rolls back the whole batch, including
 * the planned outbox rows, so no second mail with the same sequence can be committed. Map the error to 409.
 */
export function calendarSequenceGuardStatements(db: AppDatabase, userId: string, id: string, expectedSequence: number): unknown[] {
	const token = crypto.randomUUID();
	const first = `guard:${token}:a`;
	const second = `guard:${token}:b`;
	const there = exists(db.select({ one: sql`1` }).from(calendarEvents).where(and(
		eq(calendarEvents.id, id),
		eq(calendarEvents.userId, userId),
		eq(calendarEvents.eventSequence, expectedSequence),
	)));
	const stale = sql`not (${there})`;
	return [
		db.update(calendarEvents).set({ updatedAt: sql`${calendarEvents.updatedAt}` } as never).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId))),
		db.insert(davSyncState).values([
			{ collectionId: first, epoch: "guard", floor: 0 },
			{ collectionId: sql`case when ${stale} then ${first} else ${second} end` as unknown as string, epoch: "guard", floor: 0 },
		]),
		db.delete(davSyncState).where(inArray(davSyncState.collectionId, [first, second])),
	];
}

/** Runs one write batch on the real database; minimal test double without `batch` runs the statements in order. */
export async function runCalendarBatch(db: AppDatabase, statements: unknown[]): Promise<void> {
	if (!statements.length) return;
	const batch = (db as unknown as { batch?: (items: unknown[]) => Promise<unknown> }).batch;
	if (typeof batch === "function") {
		await batch.call(db, statements as never);
		return;
	}
	for (const statement of statements) await statement;
}

/** Deletes an event row (triggers log destroyed; cascades remove the stored body/overrides). */
export async function deleteCalendarEvent(db: AppDatabase, userId: string, id: string): Promise<void> {
	await db.delete(calendarEvents).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId)));
}

/** Reads one event in the schema the database actually has. */
export async function findCalendarEvent(db: AppDatabase, userId: string, id: string, options: { schemaReady?: boolean; multipleReady?: boolean } = {}): Promise<CalendarEventRow | null> {
	const ready = options.schemaReady ?? await calendarSchemaReady(db);
	const multipleReady = ready && (options.multipleReady ?? await calendarMultipleReady(db));
	const [row] = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId))).limit(1);
	return (row as CalendarEventRow | undefined) ?? null;
}
