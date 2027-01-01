import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { schemaDialect, type DatabaseDialect } from "@/db/dialect";
import { isExternalDatabase } from "@/db/external";
import { kit } from "@/db/schema/kits";
import { calendarEvents, calendarItipOutbox, davCalendarObjects, messageAttachments } from "@/db/schema";
import { isMissingColumnError, isMissingTableError } from "@/lib/database-errors";
import { parseInvite } from "./invite";
import { findInviteAttachment, MAX_INVITE_BYTES } from "./invite-attachment";
import { readEventOrganizer } from "./invite-body";
import { maskICloudSecret } from "./icloud-reply";

/**
 * UID and schema-capability helpers shared by every calendar writer and reader.
 * The new columns/tables may not exist yet during a deploy (migrations run after code), so every
 * selection uses `calendarEventColumns(ready, multipleReady)` and every writer strips calendar columns the
 * database does not have yet.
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

/** The columns that exist once the calendar app's multiple-calendars migration and the core collection triggers ran. */
export const multipleCalendarEventColumns = {
	...fullCalendarEventColumns,
	calendarId: calendarEvents.calendarId,
	useCalendarColor: calendarEvents.useCalendarColor,
};

/** The column map to select for the schema the database actually has. */
export function calendarEventColumns(ready: boolean, multipleReady = false) {
	if (!ready) return legacyCalendarEventColumns;
	return multipleReady ? multipleCalendarEventColumns : fullCalendarEventColumns;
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

/**
 * The table shape after the JMAP calendar migration but before multiple calendars: Drizzle writes every column of
 * the table it is given, so inserts must not name calendar_id/use_calendar_color until both migrations ran.
 */
const jmapCalendarEvents = kit.table("calendar_events", {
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
	uid: kit.text("uid"),
	organizer: kit.text("organizer"),
	privacy: kit.text("privacy"),
	eventStatus: kit.text("event_status"),
	participants: kit.text("participants"),
	alerts: kit.text("alerts"),
	freeBusyStatus: kit.text("free_busy_status"),
	inviteDtstamp: kit.timestamp("invite_dtstamp"),
	isDraft: kit.bool("is_draft").notNull().default(false),
	useDefaultAlerts: kit.bool("use_default_alerts").notNull().default(false),
	extra: kit.text("extra"),
	sentUid: kit.text("sent_uid"),
	createdAt: kit.timestamp("created_at").notNull().$defaultFn(() => new Date()),
	updatedAt: kit.timestamp("updated_at").notNull().$defaultFn(() => new Date()),
}) as unknown as typeof calendarEvents;

/** The table object to INSERT through: the full schema only once both the JMAP and multiple-calendar migrations ran. */
export function calendarEventsWriteTable(ready: boolean, multipleReady = false): typeof calendarEvents {
	if (!ready) return legacyCalendarEvents;
	return multipleReady ? calendarEvents : jmapCalendarEvents;
}

type ReadySource = AppDatabase | { DB?: D1Database } | D1Database;
const readyCache = new WeakMap<object, true>();
const sentUidCache = new WeakMap<object, { ready: boolean; at: number }>();
const SENT_UID_FALSE_TTL_MS = 30_000;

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
// One statement checks the event columns and both tables, so a first request on a fresh binding stays in its budget.
const SCHEMA_READY_PROBE = "SELECT (SELECT id FROM calendar_events WHERE uid IS NULL AND sent_uid IS NULL AND organizer IS NULL AND privacy IS NULL AND event_status IS NULL AND participants IS NULL AND alerts IS NULL AND free_busy_status IS NULL AND invite_dtstamp IS NULL AND is_draft IS NULL AND use_default_alerts IS NULL AND extra IS NULL LIMIT 1) AS event_id, (SELECT id FROM calendar_event_notifications LIMIT 1) AS notification_id, (SELECT id FROM calendar_itip_outbox LIMIT 1) AS outbox_id";
export async function calendarSchemaReady(source: ReadySource): Promise<boolean> {
	const { probe, cacheKey } = resolveProbe(source);
	if (readyCache.has(cacheKey)) return true;
	if (probe.kind === "none") return false;
	try {
		if (probe.kind === "drizzle") await probe.db.all(sql.raw(SCHEMA_READY_PROBE));
		else await probe.database.prepare(SCHEMA_READY_PROBE).first();
		sentUidCache.set(cacheKey, { ready: true, at: Date.now() });
		readyCache.set(cacheKey, true);
		return true;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error)) return false;
		// A partial test double without a query builder has no calendar JMAP schema; callers fall back to legacy columns.
		if (error instanceof TypeError) return false;
		throw error;
	}
}

const multipleReadyCache = new WeakMap<object, true>();

/** One statement per dialect checks the event columns, `calendar_options` and the core collection trigger. */
const MULTIPLE_READY_PROBES: Record<DatabaseDialect, string> = {
	sqlite: "SELECT (SELECT id FROM calendar_events WHERE calendar_id IS NULL AND use_calendar_color IS NULL LIMIT 1) AS event_id, (SELECT collection_id FROM calendar_options LIMIT 1) AS option_id, (SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'dav_changes_collections_ai') AS trigger_text",
	postgres: "SELECT (SELECT id FROM calendar_events WHERE calendar_id IS NULL AND use_calendar_color IS NULL LIMIT 1) AS event_id, (SELECT collection_id FROM calendar_options LIMIT 1) AS option_id, (SELECT prosrc FROM pg_proc WHERE proname = 'mailflare_dav_collection_changed' LIMIT 1) AS trigger_text",
	mysql: "SELECT (SELECT id FROM calendar_events WHERE calendar_id IS NULL AND use_calendar_color IS NULL LIMIT 1) AS event_id, (SELECT collection_id FROM calendar_options LIMIT 1) AS option_id, (SELECT ACTION_STATEMENT FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name = 'dav_changes_collections_ai' LIMIT 1) AS trigger_text",
};

function drizzleDialectName(db: AppDatabase): string {
	if (typeof db !== "object" || db === null || !("dialect" in db)) return "";
	const dialect = db.dialect;
	if (typeof dialect !== "object" || dialect === null || !("constructor" in dialect)) return "";
	const constructor = dialect.constructor;
	return typeof constructor === "function" && typeof constructor.name === "string" ? constructor.name : "";
}

function probeDialect(probe: Probe): DatabaseDialect {
	if (probe.kind === "raw") return isExternalDatabase(probe.database) ? probe.database.config.dialect : "sqlite";
	const name = probe.kind === "drizzle" ? drizzleDialectName(probe.db) : "";
	if (/postgres|pg/i.test(name)) return "postgres";
	if (/mysql|maria/i.test(name)) return "mysql";
	if (/sqlite|d1/i.test(name)) return "sqlite";
	return schemaDialect();
}

async function multipleReadyProbe(probe: Probe, query: string): Promise<boolean> {
	if (probe.kind === "none") return false;
	const rows = probe.kind === "drizzle"
		? await probe.db.all<{ trigger_text?: string | null }>(sql.raw(query))
		: await probe.database.prepare(query).all<{ trigger_text?: string | null }>().then((result) => (Array.isArray(result.results) ? result.results : []));
	const trigger = rows[0]?.trigger_text;
	return typeof trigger === "string" && /\bcalendar\b/i.test(trigger);
}

/**
 * Whether multiple calendars are ready: the calendar app's 0005 migration (the event columns and calendar_options)
 * and the core collection-trigger migration have both run. True is cached per database binding like
 * `calendarSchemaReady`; false is re-checked so applying the migrations while the process runs enables the new paths.
 */
export async function calendarMultipleReady(source: ReadySource): Promise<boolean> {
	const { probe, cacheKey } = resolveProbe(source);
	if (multipleReadyCache.has(cacheKey)) return true;
	if (probe.kind === "none") return false;
	try {
		if (!await multipleReadyProbe(probe, MULTIPLE_READY_PROBES[probeDialect(probe)])) return false;
		multipleReadyCache.set(cacheKey, true);
		return true;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error)) return false;
		if (error instanceof TypeError) return false;
		throw error;
	}
}

/** Both readiness levels in one call. */
export async function calendarSchemaState(source: ReadySource): Promise<{ schemaReady: boolean; multipleReady: boolean }> {
	const schemaReady = await calendarSchemaReady(source);
	return { schemaReady, multipleReady: schemaReady && await calendarMultipleReady(source) };
}

/** Whether calendar_events.sent_uid (migration 0004) exists; false is re-checked after a short delay for live migrations. */
export async function calendarSentUidColumnReady(source: ReadySource): Promise<boolean> {
	const { probe, cacheKey } = resolveProbe(source);
	if (probe.kind === "none") return false;
	const cached = sentUidCache.get(cacheKey);
	if (cached && (cached.ready || Date.now() - cached.at < SENT_UID_FALSE_TTL_MS)) return cached.ready;
	try {
		if (probe.kind === "drizzle") await probe.db.select({ sentUid: calendarEvents.sentUid }).from(calendarEvents).limit(1);
		else await probe.database.prepare("SELECT sent_uid FROM calendar_events LIMIT 1").first();
		sentUidCache.set(cacheKey, { ready: true, at: Date.now() });
		return true;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error) || error instanceof TypeError) {
			sentUidCache.set(cacheKey, { ready: false, at: Date.now() });
			return false;
		}
		throw error;
	}
}

/** The UID persisted on the event row for guests (migration 0004); null on older schemas or before the first mail. */
export async function calendarStoredSentUid(db: AppDatabase, userId: string, eventId: string): Promise<string | null> {
	try {
		const [row] = await db.select({ sentUid: calendarEvents.sentUid }).from(calendarEvents)
			.where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId))).limit(1);
		return typeof row?.sentUid === "string" && row.sentUid.trim() ? row.sentUid.trim() : null;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error) || error instanceof TypeError) return null;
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

/**
 * The UID guests already received for this event (a sent or handed-over outbox row). Later mails keep it even
 * if the stored row UID was later backfilled/changed, so invitation threads never split.
 */
export async function previousCalendarOutboxUid(db: AppDatabase, userId: string, eventId: string): Promise<string | null> {
	try {
		const [row] = await db.select({ uid: calendarItipOutbox.uid }).from(calendarItipOutbox)
			.where(and(
				eq(calendarItipOutbox.userId, userId),
				eq(calendarItipOutbox.eventId, eventId),
				inArray(calendarItipOutbox.status, ["sent", "unknown", "sending"]),
			))
			.orderBy(desc(calendarItipOutbox.updatedAt))
			.limit(1);
		return typeof row?.uid === "string" && row.uid.trim() ? row.uid.trim() : null;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return null;
		throw error;
	}
}

/**
 * Deterministic id for a scheduling outbox row: one per (event, uid, method, recipient, occurrence, sequence)
 * and a hash of the meaningful content. A different answer or state for the same tuple is a different row;
 * planning supersedes the older unfinished one.
 */
export async function calendarOutboxId(input: { eventId: string; uid: string; method: string; recipient: string; recurrenceId?: string | number | Date | null; sequence: number; contentHash?: string | null; revision?: number | null }): Promise<string> {
	const recurrence = input.recurrenceId instanceof Date ? String(input.recurrenceId.getTime()) : input.recurrenceId == null ? "" : String(input.recurrenceId);
	const fields = [input.eventId, input.uid, input.method, input.recipient.toLowerCase(), recurrence, String(input.sequence), input.contentHash ?? ""];
	if (typeof input.revision === "number" && input.revision > 0) fields.push(String(input.revision));
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fields.join("\n")));
	return `obx_${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export type UidConflict = { id: string; name: string; master: CalendarEventRow; viaLegacy: boolean };

/** Who already holds this UID among the user's master rows (including objects/legacy/invitation hashes). */
export async function findCalendarUidConflict(db: AppDatabase, userId: string, uid: string, exceptId: string | null = null, options: { ready?: boolean; multipleReady?: boolean } = {}): Promise<UidConflict | null> {
	const ready = options.ready ?? await calendarSchemaReady(db);
	const multipleReady = ready && (options.multipleReady ?? await calendarMultipleReady(db));
	const columns = calendarEventColumns(ready, multipleReady);
	const withName = async (master: CalendarEventRow, viaLegacy = false): Promise<UidConflict> => {
		const [object] = await db.select({ name: davCalendarObjects.name }).from(davCalendarObjects).where(eq(davCalendarObjects.id, master.id)).limit(1);
		return { id: master.id, name: object?.name ?? `${master.id}.ics`, master, viaLegacy };
	};
	if (ready) {
		const [byEvent] = await db.select(columns).from(calendarEvents).where(and(
			eq(calendarEvents.userId, userId),
			eq(calendarEvents.uid, uid),
			exceptId === null ? undefined : ne(calendarEvents.id, exceptId),
		)).limit(1);
		if (byEvent) return withName(byEvent as CalendarEventRow);
	}
	const [byObject] = await db.select({ event: columns, name: davCalendarObjects.name })
		.from(davCalendarObjects)
		.innerJoin(calendarEvents, eq(calendarEvents.id, davCalendarObjects.id))
		.where(and(eq(davCalendarObjects.userId, userId), eq(davCalendarObjects.uid, uid))).limit(1);
	if (byObject && byObject.event.id !== exceptId) return { id: byObject.event.id, name: byObject.name, master: byObject.event as CalendarEventRow, viaLegacy: false };
	if (uid.endsWith(NATIVE_UID_SUFFIX)) {
		const nativeId = uid.slice(0, -NATIVE_UID_SUFFIX.length);
		if (nativeId && nativeId !== exceptId) {
			const [native] = await db.select(columns).from(calendarEvents)
				.where(and(eq(calendarEvents.id, nativeId), eq(calendarEvents.userId, userId))).limit(1);
			if (native) return withName(native as CalendarEventRow, true);
		}
	}
	const invitedId = await inviteEventId(userId, uid);
	if (invitedId !== exceptId) {
		const [invited] = await db.select(columns).from(calendarEvents)
			.where(and(eq(calendarEvents.id, invitedId), eq(calendarEvents.userId, userId))).limit(1);
		if (invited) return withName(invited as CalendarEventRow, false);
	}
	return null;
}

/** Raw stored object writer shared by invitations, imports and DAV object storage. */
export async function upsertCalendarObject(db: AppDatabase, input: { id: string; userId: string; uid: string; body: string; name?: string | null; rowsHash?: string | null; size?: number; now?: Date }): Promise<void> {
	const now = input.now ?? new Date();
	const size = input.size ?? new TextEncoder().encode(input.body).byteLength;
	// One conflict-safe write: two parallel invitations/backfills racing for the same row must not hit the primary key.
	await db.insert(davCalendarObjects).values({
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

export const CALENDAR_UID_JOB_STATEMENT_BUDGET = 300;
export const CALENDAR_UID_JOB_PAGE_BUDGET = 50;
export type CalendarUidBackfillOptions = { pageSize?: number; now?: Date; userId?: string; queryBudget?: number; maxStatements?: number };
export type CalendarUidBackfillResult = { scanned: number; updated: number; done: boolean };
type BackfillPageResult = CalendarUidBackfillResult & { queries: number };

/** Users whose unbackfilled rows are already gone in this process; only a database that reports "ready" is remembered. */
const ensuredUsers = new WeakMap<object, Set<string>>();
/** Users already attempted for one request/token (Request or tool context), so a request backfills at most once. */
const ensuredThisRequest = new WeakMap<object, Set<string>>();
const BACKFILL_PAGE_ROWS = 20;
const BACKFILL_QUERY_BUDGET = 25;

function backfillLogError(error: unknown): string {
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return maskICloudSecret(text).slice(0, 500);
}

function chunkList<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
	return out;
}

type BackfillPrepared = {
	row: CalendarEventRow;
	uid: string;
	organizer: string | null;
	participants: string | null;
	sentUid: string | null;
	storeBody: string | null;
	changed: boolean;
	nativeId: string | null;
	inviteId: string;
};

/** Events main (before the outbox remembered UIDs) invited guests to: outgoing rows with guests. */
function mainInvitedRow(row: Pick<CalendarEventRow, "responseStatus" | "inviteMessageId" | "isDraft" | "attendees">): boolean {
	if (row.responseStatus || row.inviteMessageId || row.isDraft) return false;
	try {
		const parsed = JSON.parse(row.attendees || "[]") as unknown;
		return Array.isArray(parsed) && parsed.some((entry) => typeof entry === "string" && entry.trim().length > 0);
	} catch {
		return false;
	}
}

/**
 * One page (at most 20 rows) of the UID backfill; every statement counts against `queryBudget` (default 25,
 * clearly below D1's 50 free-plan limit). A failing row is logged and skipped without blocking the others;
 * conflict checks and object writes are batched or conflict-safe. Each touched row goes through the change
 * trigger (updated_at is bumped); override rows stay NULL.
 */
async function backfillCalendarUidsPage(env: CloudflareEnv, options: CalendarUidBackfillOptions = {}): Promise<BackfillPageResult> {
	if (!(await calendarSchemaReady(env))) return { scanned: 0, updated: 0, done: true, queries: 0 };
	const db = getDb(env);
	const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? BACKFILL_PAGE_ROWS), BACKFILL_PAGE_ROWS));
	const queryBudget = Math.max(8, Math.min(Math.floor(options.queryBudget ?? BACKFILL_QUERY_BUDGET), 100));
	const now = options.now ?? new Date();
	let queries = 0;
	const sentReady = await calendarSentUidColumnReady(env);
	const pageColumns = sentReady ? { ...fullCalendarEventColumns, sentUid: calendarEvents.sentUid } : fullCalendarEventColumns;
	// `sent_uid` is backfilled only on legacy rows that existed before the migration: their stored uid is still NULL.
	const rows = (await db.select(pageColumns as never).from(calendarEvents)
		.where(and(
			options.userId ? eq(calendarEvents.userId, options.userId) : undefined,
			isNull(calendarEvents.uid),
			isNull(calendarEvents.recurrenceId),
			or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
		))
		.orderBy(asc(calendarEvents.id))
		.limit(pageSize)) as unknown as CalendarEventRow[];
	queries += 1;
	if (!rows.length) return { scanned: 0, updated: 0, done: true, queries };
	const pageIds = new Set(rows.map((row) => row.id));

	// Stored bodies and UIDs for the page in one query; attachments for invite rows in another.
	const objectById = new Map<string, { uid: string; body: string | null }>();
	for (const part of chunkList(rows.map((row) => row.id), 50)) {
		const objects = await db.select({ id: davCalendarObjects.id, userId: davCalendarObjects.userId, uid: davCalendarObjects.uid, body: davCalendarObjects.body })
			.from(davCalendarObjects).where(inArray(davCalendarObjects.id, part));
		queries += 1;
		for (const object of objects) {
			const row = rows.find((candidate) => candidate.id === object.id);
			if (row && object.userId === row.userId) objectById.set(object.id, { uid: object.uid, body: object.body });
		}
	}
	const attachmentRows = rows.filter((row) => !objectById.get(row.id)?.uid?.trim() && row.id.startsWith("inv_") && row.inviteMessageId);
	const attachmentsByMessage = new Map<string, Array<{ id: string; filename: string; type: string; size: number; r2Key: string }>>();
	if (attachmentRows.length && env.BUCKET) {
		const messageIds = [...new Set(attachmentRows.map((row) => row.inviteMessageId as string))];
		for (const part of chunkList(messageIds, 50)) {
			const attachments = await db.select({ id: messageAttachments.id, messageId: messageAttachments.messageId, filename: messageAttachments.filename, type: messageAttachments.contentType, size: messageAttachments.size, r2Key: messageAttachments.r2Key })
				.from(messageAttachments)
				.where(and(inArray(messageAttachments.messageId, part), isNull(messageAttachments.trashedAt)));
			queries += 1;
			for (const attachment of attachments) {
				const list = attachmentsByMessage.get(attachment.messageId) ?? [];
				list.push(attachment);
				attachmentsByMessage.set(attachment.messageId, list);
			}
		}
	}

	const prepared: BackfillPrepared[] = [];
	for (const row of rows) {
		const object = objectById.get(row.id);
		let uid = row.uid?.trim() || object?.uid?.trim() || null;
		let body = object?.body ?? null;
		let storeBody: string | null = null;
		let invite = body ? parseInvite(body, { timeZone: row.timeZone ?? undefined }) : null;
		if (!uid && row.id.startsWith("inv_") && row.inviteMessageId && attachmentsByMessage.size) {
			try {
				const attachments = attachmentsByMessage.get(row.inviteMessageId) ?? [];
				const candidate = findInviteAttachment(attachments);
				const stored = candidate && candidate.size <= MAX_INVITE_BYTES && env.BUCKET ? await env.BUCKET.get(candidate.r2Key) : null;
				if (stored) {
					const text = new TextDecoder().decode(await stored.arrayBuffer());
					const parsed = parseInvite(text, { timeZone: row.timeZone ?? undefined });
					if (parsed?.uid) {
						uid = parsed.uid;
						body = text;
						invite = parsed;
						storeBody = text;
					}
				}
			} catch (error) {
				console.warn("Calendar UID backfill could not read an invitation attachment", { eventId: row.id, error: backfillLogError(error) });
			}
		}
		if (!uid) uid = defaultCalendarUid(row.id);
		const organizer = row.organizer ?? invite?.organizer ?? readEventOrganizer(body) ?? null;
		const participants = row.participants ?? buildParticipantsJson({
			organizer,
			organizerName: invite?.organizerName ?? null,
			attendees: invite ? invite.attendees.map((attendee) => attendee.email) : row.attendees,
			attendeeResponses: row.attendeeResponses,
		});
		// Main sent native ids (`<id>@mailflare`) for invited legacy rows; guests keep that UID in later mails.
		const sentUid = sentReady && mainInvitedRow(row) ? defaultCalendarUid(row.id) : null;
		prepared.push({
			row, uid, organizer, participants, sentUid, storeBody,
			changed: uid !== row.uid || organizer !== row.organizer || participants !== row.participants || (sentReady && sentUid !== (row.sentUid ?? null)),
			nativeId: uid.endsWith(NATIVE_UID_SUFFIX) ? uid.slice(0, -NATIVE_UID_SUFFIX.length) : null,
			inviteId: await inviteEventId(row.userId, uid),
		});
	}

	// Candidate conflicts are read in this database, then checked per user in memory (no per-row queries).
	const allUids = [...new Set(prepared.map((item) => item.uid))];
	const allLegacyIds = [...new Set(prepared.flatMap((item) => [item.nativeId, item.inviteId].filter((id): id is string => !!id)))];
	const existingUidPairs = new Set<string>();
	const existingObjectUidPairs = new Set<string>();
	const existingLegacyPairs = new Set<string>();
	const pair = (userId: string, key: string) => `${userId}\u0000${key}`;
	const scopeUserIds = options.userId ? [options.userId] : [...new Set(rows.map((row) => row.userId))];
	const eventUserFilter = scopeUserIds.length === 1 ? eq(calendarEvents.userId, scopeUserIds[0]) : inArray(calendarEvents.userId, scopeUserIds);
	const objectUserFilter = scopeUserIds.length === 1 ? eq(davCalendarObjects.userId, scopeUserIds[0]) : inArray(davCalendarObjects.userId, scopeUserIds);
	for (const part of chunkList(allUids, 30)) {
		const found = await db.select({ id: calendarEvents.id, userId: calendarEvents.userId, uid: calendarEvents.uid }).from(calendarEvents)
			.where(and(eventUserFilter, inArray(calendarEvents.uid, part)));
		queries += 1;
		for (const row of found) if (row.uid && !pageIds.has(row.id)) existingUidPairs.add(pair(row.userId, row.uid));
	}
	for (const part of chunkList(allLegacyIds, 60)) {
		const found = await db.select({ id: calendarEvents.id, userId: calendarEvents.userId }).from(calendarEvents)
			.where(and(eventUserFilter, inArray(calendarEvents.id, part)));
		queries += 1;
		for (const row of found) if (!pageIds.has(row.id)) existingLegacyPairs.add(pair(row.userId, row.id));
	}
	for (const part of chunkList(allUids, 30)) {
		const found = await db.select({ id: davCalendarObjects.id, userId: davCalendarObjects.userId, uid: davCalendarObjects.uid }).from(davCalendarObjects)
			.where(and(objectUserFilter, inArray(davCalendarObjects.uid, part)));
		queries += 1;
		for (const row of found) if (!pageIds.has(row.id)) existingObjectUidPairs.add(pair(row.userId, row.uid));
	}
	const usedPairs = new Set<string>();
	const isTaken = (userId: string, uid: string, nativeId: string | null, inviteId: string | null) =>
		usedPairs.has(pair(userId, uid)) || existingUidPairs.has(pair(userId, uid)) || existingObjectUidPairs.has(pair(userId, uid))
		|| (!!nativeId && existingLegacyPairs.has(pair(userId, nativeId))) || (!!inviteId && existingLegacyPairs.has(pair(userId, inviteId)));
	for (const item of prepared) {
		let finalUid = item.uid;
		if (isTaken(item.row.userId, finalUid, item.nativeId, item.inviteId)) {
			let candidate = defaultCalendarUid(item.row.id);
			let suffix = 1;
			while (isTaken(item.row.userId, candidate, null, null)) candidate = `${item.row.id}-${suffix++}@mailflare`;
			finalUid = candidate;
		}
		item.uid = finalUid;
		item.changed = finalUid !== item.row.uid || item.organizer !== item.row.organizer || item.participants !== item.row.participants || (sentReady && item.sentUid !== (item.row.sentUid ?? null));
		usedPairs.add(pair(item.row.userId, finalUid));
	}

	let updated = 0;
	let stopped = false;
	for (const item of prepared) {
		const needed = (item.storeBody !== null ? 1 : 0) + (item.changed ? 1 : 0);
		if (!needed) continue;
		if (queries + needed > queryBudget) {
			stopped = true;
			break;
		}
		try {
			// Store the recovered body first so a failing row update leaves the row retryable and no half-written row.
			if (item.storeBody !== null) {
				queries += 1;
				const rowsHash = await calendarRowsHash({ ...item.row, uid: item.uid, organizer: item.organizer, participants: item.participants });
				await upsertCalendarObject(db, { id: item.row.id, userId: item.row.userId, uid: item.uid, body: item.storeBody, name: objectById.has(item.row.id) ? undefined : `${item.row.id}.ics`, rowsHash, now });
			}
			if (item.changed) {
				queries += 1;
				await db.update(calendarEvents).set({
					uid: item.uid,
					organizer: item.organizer,
					participants: item.participants,
					...(sentReady ? { sentUid: item.sentUid } : {}),
					updatedAt: now,
				})
					.where(and(eq(calendarEvents.id, item.row.id), eq(calendarEvents.userId, item.row.userId)));
			}
			updated += 1;
		} catch (error) {
			console.warn("Calendar UID backfill skipped a row", { eventId: item.row.id, error: backfillLogError(error) });
		}
	}
	return { scanned: rows.length, updated, done: !stopped && rows.length < pageSize, queries };
}

/**
 * Fills legacy calendar rows with a uid. A plain call (the spaced job: no userId/pageSize/queryBudget) loops
 * small pages within a safe statement budget per run so a backlog finishes in about an hour; request hooks pass
 * a page size/query budget and get exactly one small page. A failing row is logged and skipped.
 */
export async function backfillCalendarUids(env: CloudflareEnv, options: CalendarUidBackfillOptions = {}): Promise<CalendarUidBackfillResult> {
	const jobMode = options.maxStatements !== undefined || (options.userId === undefined && options.pageSize === undefined && options.queryBudget === undefined);
	if (!jobMode) {
		const page = await backfillCalendarUidsPage(env, options);
		return { scanned: page.scanned, updated: page.updated, done: page.done };
	}
	const maxStatements = Math.max(8, Math.floor(options.maxStatements ?? CALENDAR_UID_JOB_STATEMENT_BUDGET));
	const pageBudget = options.queryBudget ?? CALENDAR_UID_JOB_PAGE_BUDGET;
	let spent = 3; // the first ready probe costs up to three statements before page counting starts
	let scanned = 0;
	let updated = 0;
	let done = false;
	while (spent < maxStatements && !done) {
		const remaining = maxStatements - spent;
		if (remaining < 8) break;
		const page = await backfillCalendarUidsPage(env, { ...options, maxStatements: undefined, queryBudget: Math.min(pageBudget, remaining) });
		spent += page.queries;
		scanned += page.scanned;
		updated += page.updated;
		done = page.done;
		if (!page.scanned) break;
		if (page.updated === 0) break;
	}
	return { scanned, updated, done };
}

/**
 * First-use hook: at most one page (about 20 rows, counted statement budget under D1's free-plan limit) for one
 * user per request/token. Failures are logged and never break the request; the scheduled job continues the rest.
 * Only this backfill gives old rows a uid.
 */
export async function ensureCalendarUidsForUser(env: CloudflareEnv, userId: string, options: { now?: Date; ready?: boolean; token?: object; pageSize?: number; queryBudget?: number } = {}): Promise<void> {
	if (!userId) return;
	if (options.token) {
		const attempted = ensuredThisRequest.get(options.token) ?? new Set<string>();
		if (attempted.has(userId)) return;
		attempted.add(userId);
		ensuredThisRequest.set(options.token, attempted);
	}
	const key = (env as { DB?: object }).DB ?? env;
	const done = ensuredUsers.get(key);
	if (done?.has(userId)) return;
	try {
		if (options.ready !== true && !(await calendarSchemaReady(env))) return;
		const result = await backfillCalendarUids(env, { userId, now: options.now, pageSize: options.pageSize ?? BACKFILL_PAGE_ROWS, queryBudget: options.queryBudget });
		if (result.done) {
			const set = ensuredUsers.get(key) ?? new Set<string>();
			set.add(userId);
			ensuredUsers.set(key, set);
		}
	} catch (error) {
		console.warn("Calendar UID first-use backfill failed", { userId, error: backfillLogError(error) });
	}
}
