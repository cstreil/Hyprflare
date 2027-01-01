import { and, eq, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import {
	calendarEventOverrides,
	calendarEvents,
	calendarInviteOccurrenceMessages,
	calendarOccurrenceResponses,
	davCalendarObjects,
	users,
} from "@/db/schema";
import { isMissingTableError } from "@/lib/database-errors";
import { dateFromZonedFields, normalizeTimeZone, zonedDateFields } from "@/lib/time/utils";
import { readComponent } from "../dav/content-lines";
import { parseExcludedOccurrences } from "./recurrence";
import { occurrenceResponseId } from "./uid";

export type CalendarTimeZoneChangeInput = {
	userId: string;
	oldTimeZone: string | null | undefined;
	newTimeZone: string;
	now?: Date;
};

export type CalendarTimeZoneChangePlan = {
	oldTimeZone: string;
	newTimeZone: string;
	statements: unknown[];
	movedMasterIds: string[];
};

type SqlValue = string | number | Date | null;

/** Moves an instant between zones keeping the same wall-clock fields (floating and all-day events). */
export function reanchorInstant(value: Date | number, oldZone: string, newZone: string): Date {
	const date = value instanceof Date ? value : new Date(value);
	if (normalizeTimeZone(oldZone) === normalizeTimeZone(newZone)) return date;
	const fields = zonedDateFields(date, oldZone);
	const wall = new Date(Date.UTC(
		fields.getUTCFullYear(), fields.getUTCMonth(), fields.getUTCDate(),
		fields.getUTCHours(), fields.getUTCMinutes(), fields.getUTCSeconds(), fields.getUTCMilliseconds(),
	));
	return dateFromZonedFields(wall, newZone);
}

/** True when the stored master VEVENT has a floating DTSTART (no TZID, no Z, not a DATE), false for zoned, null when unknown. */
export function masterDtstartFloating(body: string | null | undefined): boolean | null {
	if (!body) return null;
	const calendar = readComponent(body, "VCALENDAR");
	if (!calendar) return null;
	const events = calendar.children.filter((child) => child.name === "VEVENT");
	const master = events.find((event) => !event.props.some((prop) => prop.name === "RECURRENCE-ID")) ?? events[0];
	const start = master?.props.find((prop) => prop.name === "DTSTART");
	if (!start) return null;
	const value = start.value.trim();
	if ((start.params.VALUE ?? "").toUpperCase() === "DATE" || /^\d{8}$/.test(value)) return null;
	if (start.params.TZID?.trim()) return false;
	return !value.endsWith("Z");
}

const safeLiteral = (value: string): boolean => !value.includes("\\") && !/[\u0000-\u001f]/.test(value);

function sqlLiteral(value: SqlValue | undefined): SQL {
	if (value === null || value === undefined) return sql.raw("null");
	if (value instanceof Date) return sql.raw(String(Math.floor(value.getTime() / 1000)));
	if (typeof value === "number") return sql.raw(String(Math.trunc(value)));
	return sql.raw(`'${value.replace(/'/g, "''")}'`);
}

function rowLiteralsSafe(id: string, values: Record<string, SqlValue>): boolean {
	if (!safeLiteral(id)) return false;
	for (const value of Object.values(values)) {
		if (typeof value === "string" && !safeLiteral(value)) return false;
		if (value instanceof Date && !Number.isFinite(value.getTime())) return false;
		if (typeof value === "number" && !Number.isFinite(value)) return false;
	}
	return true;
}

type UpdateRow = { id: string; values: Record<string, SqlValue> };

/** Raw values of a timestamp/number/string column as the database stores them (timestamps: epoch seconds). */
function rawValue(value: SqlValue | undefined): SqlValue {
	if (value instanceof Date) return Math.floor(value.getTime() / 1000);
	return value ?? null;
}

function caseExpression(idColumn: SQL, rows: UpdateRow[], key: string, fallback: SQL): SQL {
	const branches = rows
		.filter((row) => Object.hasOwn(row.values, key))
		.map((row) => sql`when ${sqlLiteral(row.id)} then ${sqlLiteral(rawValue(row.values[key]))}`);
	return sql`case ${idColumn} ${sql.join(branches, sql` `)} else ${fallback} end`;
}

type ColumnMap = Record<string, SQL>;

/** Builds one or more grouped `CASE id WHEN ... THEN ...` updates with all values inline (no bound-parameter cap). */
function groupedUpdateStatements(
	db: AppDatabase,
	table: Parameters<AppDatabase["update"]>[0],
	idColumn: SQL,
	columns: ColumnMap,
	uniform: Record<string, SqlValue>,
	rows: UpdateRow[],
): unknown[] {
	const statements: unknown[] = [];
	const safeRows: UpdateRow[] = [];
	const fallbackRows: UpdateRow[] = [];
	for (const row of rows) {
		const allValues = { ...row.values, ...uniform };
		if (rowLiteralsSafe(row.id, allValues)) safeRows.push(row);
		else fallbackRows.push(row);
	}
	const score = (row: UpdateRow) => {
		let length = 20 + row.id.length;
		for (const [key, value] of Object.entries({ ...row.values, ...uniform })) {
			if (key === "updatedAt" && Object.hasOwn(uniform, key)) continue;
			if (!Object.hasOwn(row.values, key)) continue;
			length += 16 + String(rawValue(value) ?? "").length;
		}
		return length;
	};
	let index = 0;
	while (index < safeRows.length) {
		const chunk: UpdateRow[] = [];
		let size = 0;
		while (index < safeRows.length && chunk.length < 500) {
			const next = safeRows[index];
			const add = score(next);
			if (chunk.length && size + add > 55_000) break;
			chunk.push(next);
			size += add;
			index += 1;
		}
		const set: Record<string, SQL> = {};
		for (const [key, value] of Object.entries(uniform)) set[key] = sqlLiteral(rawValue(value));
		for (const [key, column] of Object.entries(columns)) {
			if (Object.hasOwn(uniform, key)) continue;
			const changing = chunk.filter((row) => Object.hasOwn(row.values, key));
			if (!changing.length) continue;
			const distinct = new Set(changing.map((row) => String(rawValue(row.values[key]))));
			if (distinct.size === 1 && changing.length === chunk.length) {
				set[key] = sqlLiteral(rawValue(changing[0].values[key]));
				continue;
			}
			set[key] = caseExpression(idColumn, chunk, key, sql`${column}`);
		}
		const ids = sql.join(chunk.map((row) => sqlLiteral(row.id)), sql`, `);
		statements.push(db.update(table as never).set(set as never).where(sql`${idColumn} in (${ids})`));
	}
	for (const row of fallbackRows) {
		const set: Record<string, SqlValue> = { ...row.values, ...uniform };
		statements.push(db.update(table as never).set(set as never).where(eq(idColumn as never, row.id)));
	}
	return statements;
}

type MasterRow = {
	id: string;
	startsAt: Date;
	endsAt: Date;
	timeZone: string | null;
	allDay: boolean | null;
	repeat: string;
	repeatUntil: Date | null;
	excludedOccurrences: string;
	lastRemindedStart: Date | null;
	body: string | null;
};

/**
 * Plans one account time-zone change as grouped statements for a single batch: legacy series freeze, floating
 * and all-day rows (recurring and single, with their occurrence overrides/responses/messages and DAV override
 * rows) move to the new zone keeping their wall time/date, and users.time_zone is updated. Row values are
 * emitted as inline SQL literals in CASE updates (chunks by SQL length), so 5,000 rows stay far below D1's
 * statement and 100-bound-parameter limits.
 */
export async function planCalendarTimeZoneChange(db: AppDatabase, input: CalendarTimeZoneChangeInput): Promise<CalendarTimeZoneChangePlan> {
	const now = input.now instanceof Date ? new Date(Math.floor(input.now.getTime() / 1000) * 1000) : new Date(Math.floor(Date.now() / 1000) * 1000);
	const oldTimeZone = normalizeTimeZone(input.oldTimeZone);
	const newTimeZone = normalizeTimeZone(input.newTimeZone);
	const statements: unknown[] = [];
	const movedMasterIds: string[] = [];
	const userUpdate = db.update(users).set({ timeZone: newTimeZone }).where(eq(users.id, input.userId));
	if (oldTimeZone === newTimeZone) {
		statements.push(userUpdate);
		return { oldTimeZone, newTimeZone, statements, movedMasterIds };
	}
	let masters: MasterRow[] = [];
	try {
		masters = await db
			.select({
				id: calendarEvents.id,
				startsAt: calendarEvents.startsAt,
				endsAt: calendarEvents.endsAt,
				timeZone: calendarEvents.timeZone,
				allDay: calendarEvents.allDay,
				repeat: calendarEvents.repeat,
				repeatUntil: calendarEvents.repeatUntil,
				excludedOccurrences: calendarEvents.excludedOccurrences,
				lastRemindedStart: calendarEvents.lastRemindedStart,
				body: davCalendarObjects.body,
			})
			.from(calendarEvents)
			.leftJoin(davCalendarObjects, and(eq(davCalendarObjects.id, calendarEvents.id), eq(davCalendarObjects.userId, calendarEvents.userId)))
			.where(and(
				eq(calendarEvents.userId, input.userId),
				or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
				isNull(calendarEvents.recurrenceId),
			));
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
		statements.push(userUpdate);
		return { oldTimeZone, newTimeZone, statements, movedMasterIds };
	}

	// Legacy series without a recorded zone freeze at the previous account zone before the preference changes.
	statements.push(db.update(calendarEvents).set({ timeZone: oldTimeZone, updatedAt: now }).where(and(
		eq(calendarEvents.userId, input.userId),
		isNull(calendarEvents.timeZone),
		ne(calendarEvents.repeat, "none"),
	)));

	const masterColumns: ColumnMap = {
		startsAt: sql`${calendarEvents.startsAt}`,
		endsAt: sql`${calendarEvents.endsAt}`,
		timeZone: sql`${calendarEvents.timeZone}`,
		repeatUntil: sql`${calendarEvents.repeatUntil}`,
		lastRemindedStart: sql`${calendarEvents.lastRemindedStart}`,
		excludedOccurrences: sql`${calendarEvents.excludedOccurrences}`,
	};
	const masterUpdates: UpdateRow[] = [];
	const movedZones = new Map<string, string>();
	for (const row of masters) {
		const bodyFloating = masterDtstartFloating(row.body);
		const allDay = Boolean(row.allDay);
		const legacyFloatingSingle = row.timeZone === null && row.repeat === "none" && !allDay && bodyFloating !== false;
		if (!allDay && bodyFloating !== true && !legacyFloatingSingle) continue;
		// A partially moved row (only possible without a transactional batch) keeps its zone instead of moving twice.
		if (bodyFloating === true && row.timeZone && normalizeTimeZone(row.timeZone) === newTimeZone) continue;
		const oldZone = allDay ? normalizeTimeZone(row.timeZone ?? oldTimeZone) : oldTimeZone;
		const startsAt = reanchorInstant(row.startsAt, oldZone, newTimeZone);
		const endsAt = reanchorInstant(row.endsAt, oldZone, newTimeZone);
		const excluded = parseExcludedOccurrences(row.excludedOccurrences ?? "[]").map((ms) => reanchorInstant(ms, oldZone, newTimeZone).getTime()).sort((a, b) => a - b);
		const excludedJson = JSON.stringify(excluded);
		const repeatUntil = row.repeatUntil ? reanchorInstant(row.repeatUntil, oldZone, newTimeZone) : null;
		const lastRemindedStart = row.lastRemindedStart ? reanchorInstant(row.lastRemindedStart, oldZone, newTimeZone) : null;
		const targetZone = allDay || bodyFloating === true ? newTimeZone : null;
		const values: Record<string, SqlValue> = {};
		if (startsAt.getTime() !== row.startsAt.getTime()) values.startsAt = startsAt;
		if (endsAt.getTime() !== row.endsAt.getTime()) values.endsAt = endsAt;
		if (excludedJson !== (row.excludedOccurrences ?? "[]")) values.excludedOccurrences = excludedJson;
		if ((repeatUntil?.getTime() ?? null) !== (row.repeatUntil?.getTime() ?? null)) values.repeatUntil = repeatUntil;
		if ((lastRemindedStart?.getTime() ?? null) !== (row.lastRemindedStart?.getTime() ?? null)) values.lastRemindedStart = lastRemindedStart;
		if ((row.timeZone ?? null) !== targetZone) values.timeZone = targetZone;
		if (!Object.keys(values).length) continue;
		masterUpdates.push({ id: row.id, values });
		movedMasterIds.push(row.id);
		movedZones.set(row.id, oldZone);
	}
	if (masterUpdates.length) {
		statements.push(...groupedUpdateStatements(db, calendarEvents, sql`${calendarEvents.id}`, masterColumns, { updatedAt: now }, masterUpdates));
	}

	if (movedZones.size) {
		// Occurrence overrides, responses and per-occurrence invitation memory: one read each for the whole user.
		let overrides: Array<{ id: string; eventId: string; occurrenceMs: number; startsAt: Date; endsAt: Date }> = [];
		let responses: Array<{ id: string; eventId: string; occurrenceMs: number; guest: string; status: string; updatedAt: Date }> = [];
		let messages: Array<{ id: string; eventId: string; occurrenceMs: number; inviteSequence: number; inviteDtstamp: Date; updatedAt: Date }> = [];
		let davOverrides: Array<{ id: string; davObjectId: string | null; recurrenceId: Date | null; startsAt: Date; endsAt: Date }> = [];
		try {
			overrides = await db
				.select({
					id: calendarEventOverrides.id,
					eventId: calendarEventOverrides.eventId,
					occurrenceMs: calendarEventOverrides.occurrenceMs,
					startsAt: calendarEventOverrides.startsAt,
					endsAt: calendarEventOverrides.endsAt,
				})
				.from(calendarEventOverrides)
				.innerJoin(calendarEvents, eq(calendarEventOverrides.eventId, calendarEvents.id))
				.where(eq(calendarEvents.userId, input.userId));
			responses = await db
				.select({
					id: calendarOccurrenceResponses.id,
					eventId: calendarOccurrenceResponses.eventId,
					occurrenceMs: calendarOccurrenceResponses.occurrenceMs,
					guest: calendarOccurrenceResponses.guest,
					status: calendarOccurrenceResponses.status,
					updatedAt: calendarOccurrenceResponses.updatedAt,
				})
				.from(calendarOccurrenceResponses)
				.innerJoin(calendarEvents, eq(calendarOccurrenceResponses.eventId, calendarEvents.id))
				.where(eq(calendarEvents.userId, input.userId));
			davOverrides = await db
				.select({
					id: calendarEvents.id,
					davObjectId: calendarEvents.davObjectId,
					recurrenceId: calendarEvents.recurrenceId,
					startsAt: calendarEvents.startsAt,
					endsAt: calendarEvents.endsAt,
				})
				.from(calendarEvents)
				.where(and(
					eq(calendarEvents.userId, input.userId),
					isNotNull(calendarEvents.davObjectId),
					ne(calendarEvents.davObjectId, calendarEvents.id),
					isNotNull(calendarEvents.recurrenceId),
				));
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
		try {
			messages = await db
				.select({
					id: calendarInviteOccurrenceMessages.id,
					eventId: calendarInviteOccurrenceMessages.eventId,
					occurrenceMs: calendarInviteOccurrenceMessages.occurrenceMs,
					inviteSequence: calendarInviteOccurrenceMessages.inviteSequence,
					inviteDtstamp: calendarInviteOccurrenceMessages.inviteDtstamp,
					updatedAt: calendarInviteOccurrenceMessages.updatedAt,
				})
				.from(calendarInviteOccurrenceMessages)
				.innerJoin(calendarEvents, eq(calendarInviteOccurrenceMessages.eventId, calendarEvents.id))
				.where(eq(calendarEvents.userId, input.userId));
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}

		const overrideUpdates: UpdateRow[] = [];
		for (const row of overrides) {
			const oldZone = movedZones.get(row.eventId);
			if (!oldZone) continue;
			const occurrenceMs = reanchorInstant(row.occurrenceMs, oldZone, newTimeZone).getTime();
			const startsAt = reanchorInstant(row.startsAt, oldZone, newTimeZone);
			const endsAt = reanchorInstant(row.endsAt, oldZone, newTimeZone);
			const values: Record<string, SqlValue> = {};
			if (occurrenceMs !== row.occurrenceMs) values.occurrenceMs = occurrenceMs;
			if (startsAt.getTime() !== row.startsAt.getTime()) values.startsAt = startsAt;
			if (endsAt.getTime() !== row.endsAt.getTime()) values.endsAt = endsAt;
			if (Object.keys(values).length) overrideUpdates.push({ id: row.id, values });
		}
		if (overrideUpdates.length) {
			statements.push(...groupedUpdateStatements(db, calendarEventOverrides, sql`${calendarEventOverrides.id}`, {
				occurrenceMs: sql`${calendarEventOverrides.occurrenceMs}`,
				startsAt: sql`${calendarEventOverrides.startsAt}`,
				endsAt: sql`${calendarEventOverrides.endsAt}`,
			}, { updatedAt: now }, overrideUpdates));
		}

		const responseUpdates: UpdateRow[] = [];
		for (const row of responses) {
			if (row.occurrenceMs <= 0) continue;
			const oldZone = movedZones.get(row.eventId);
			if (!oldZone) continue;
			const occurrenceMs = reanchorInstant(row.occurrenceMs, oldZone, newTimeZone).getTime();
			if (occurrenceMs === row.occurrenceMs) continue;
			responseUpdates.push({ id: row.id, values: { id: await occurrenceResponseId(row.eventId, occurrenceMs, row.guest), occurrenceMs } });
		}
		if (responseUpdates.length) {
			statements.push(...groupedUpdateStatements(db, calendarOccurrenceResponses, sql`${calendarOccurrenceResponses.id}`, {
				id: sql`${calendarOccurrenceResponses.id}`,
				occurrenceMs: sql`${calendarOccurrenceResponses.occurrenceMs}`,
			}, { updatedAt: now }, responseUpdates));
		}

		const messageUpdates: UpdateRow[] = [];
		for (const row of messages) {
			const oldZone = movedZones.get(row.eventId);
			if (!oldZone) continue;
			const occurrenceMs = reanchorInstant(row.occurrenceMs, oldZone, newTimeZone).getTime();
			if (occurrenceMs === row.occurrenceMs) continue;
			messageUpdates.push({ id: row.id, values: { id: `${row.eventId}:${occurrenceMs}`, occurrenceMs } });
		}
		if (messageUpdates.length) {
			statements.push(...groupedUpdateStatements(db, calendarInviteOccurrenceMessages, sql`${calendarInviteOccurrenceMessages.id}`, {
				id: sql`${calendarInviteOccurrenceMessages.id}`,
				occurrenceMs: sql`${calendarInviteOccurrenceMessages.occurrenceMs}`,
			}, { updatedAt: now }, messageUpdates));
		}

		const davUpdates: UpdateRow[] = [];
		for (const row of davOverrides) {
			if (!row.davObjectId || !row.recurrenceId) continue;
			const oldZone = movedZones.get(row.davObjectId);
			if (!oldZone) continue;
			const recurrenceId = reanchorInstant(row.recurrenceId, oldZone, newTimeZone);
			const startsAt = reanchorInstant(row.startsAt, oldZone, newTimeZone);
			const endsAt = reanchorInstant(row.endsAt, oldZone, newTimeZone);
			const values: Record<string, SqlValue> = {};
			if (recurrenceId.getTime() !== row.recurrenceId.getTime()) values.recurrenceId = recurrenceId;
			if (startsAt.getTime() !== row.startsAt.getTime()) values.startsAt = startsAt;
			if (endsAt.getTime() !== row.endsAt.getTime()) values.endsAt = endsAt;
			values.timeZone = newTimeZone;
			davUpdates.push({ id: row.id, values });
		}
		if (davUpdates.length) {
			statements.push(...groupedUpdateStatements(db, calendarEvents, sql`${calendarEvents.id}`, {
				recurrenceId: sql`${calendarEvents.recurrenceId}`,
				startsAt: sql`${calendarEvents.startsAt}`,
				endsAt: sql`${calendarEvents.endsAt}`,
				timeZone: sql`${calendarEvents.timeZone}`,
			}, { updatedAt: now }, davUpdates));
		}
	}
	statements.push(userUpdate);
	return { oldTimeZone, newTimeZone, statements, movedMasterIds };
}

/** Applies the plan in one batch (a transaction on D1 and every driver that supports one). */
export async function applyCalendarTimeZoneChange(db: AppDatabase, input: CalendarTimeZoneChangeInput): Promise<CalendarTimeZoneChangePlan> {
	const plan = await planCalendarTimeZoneChange(db, input);
	if (plan.statements.length) await db.batch(plan.statements as never);
	return plan;
}
