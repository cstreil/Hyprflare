import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("calendar-multiple", `
	export { listCalendars, resolveCalendar, getCalendar, getCalendarBySlug, getCalendarByJmapId, getDefaultCalendar, createCalendar, createCalendarStatements, updateCalendar, updateCalendarStatements, setDefaultCalendar, setDefaultCalendarStatements, deleteCalendar, finalDeleteCalendarStatements, moveCalendarEvents, countCalendarEvents, storedCalendarIdForWrite, effectiveCalendarId, calendarMembershipCondition, moveCalendarEventStatements, calendarMoveTombstoneStatement, defaultCalendarIdsForUsers, CalendarNotFoundError } from "./src/lib/calendar/calendars.ts";
	export { calendarSchemaReady, calendarMultipleReady, calendarSchemaState, calendarEventsWriteTable, calendarEventColumns } from "./src/lib/calendar/uid.ts";
	export { calendarEvents, davCollections, davChanges } from "./src/db/schema/index.ts";
	export { and, eq } from "drizzle-orm";
	export { changesSince, ensureSyncState, formatSyncToken } from "./src/lib/dav/changes.ts";
	export { PATCH as eventPatch } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
	export { insertCalendarEvent, updateCalendarEvent, findCalendarEvent } from "./src/lib/calendar/write-service.ts";
	export { importCalendarGroups } from "./extensions/plugin-app-calendar/src/system/lib/calendar/import-store.ts";
	export { createBookedCalendarEvents, createBookedCalendarEventsWithUid, hostBusyChecker, cancelBookedCalendarEvents } from "./extensions/plugin-app-calendar/src/system/lib/calendar/booking-service.ts";
	export { transferCalendarData } from "./src/lib/accounts/app-cleanup.ts";
	export { exportDatabaseRecords, restoreDatabaseRecords, BACKUP_TABLES } from "./src/lib/backups/export.ts";
	export { areaChangesSince, readAreaState } from "./src/lib/jmap/changes.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { splitSeriesRows } from "./extensions/plugin-app-calendar/src/system/lib/calendar/series-rows.ts";
	export { clearJmapAreaCache } from "./src/lib/jmap/area.ts";
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { areaContext, loadJmapAreas } from "./extensions/plugin-app-email/src/jmap/areas.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export const getEnv = () => globalThis.__multipleEnv;",
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__multipleEnv;",
		"@/lib/auth/cookies": "export const getCurrentUser = async () => globalThis.__multipleUser;",
		"@mailflare/plugin-sdk/host/lib/auth/cookies": "export const getCurrentUser = async () => globalThis.__multipleUser;",
		"@/lib/auth/origin": "export const hasValidSessionMutationOrigin = () => true;",
		"@mailflare/plugin-sdk/host/lib/calendar/api-auth": `
			export const authorizeCalendarRequest = async () => ({ user: globalThis.__multipleUser, key: null, error: null });
			export const calendarKeyCanSendInvitations = () => true;
			export const calendarAccessError = () => null;
		`,
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/push/server": "export const sendPushContent = async () => {};",
		"@mailflare/plugin-sdk/host/lib/email/send": "export const sendEmail = async () => ({ id: 'sent' });",
		"@mailflare/plugin-sdk/host/lib/activity/record": "export const recordActivity = async () => {}; export const recordActivities = async () => {}; export const isActivityOn = async () => false; export const recordAccessDenied = async () => {}; export const markForwardDraft = async () => {}; export const recordForwardSent = async () => {}; export const recordEditSession = async () => {};",
		"@/lib/activity/outside": "export const recordOutsideInvitation = async () => {};",
		"@mailflare/plugin-sdk/host/lib/meetings/service": `
			export class MeetingError extends Error { constructor(message, code) { super(message); this.code = code; } }
			export const ensureMeetingLink = async () => { throw new Error("no meetings in this test"); };
			export const findMeetingByRequest = async () => null;
			export const holdMeetingInvites = async () => {};
			export const cancelMeetingForEvent = async () => {};
		`,
	},
});

const MIGRATIONS = ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox", "0005_multiple_calendars"];
const OLD_MIGRATIONS = MIGRATIONS.slice(0, 4);
const pluginStatements = (name, dialect = "sqlite") => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/${dialect}/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function migratePlugin(sqlite, names = MIGRATIONS) {
	for (const name of names) for (const statement of pluginStatements(name)) sqlite.exec(statement);
}
const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'one@example.test', 'h', 'One', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'two@example.test', 'h', 'Two', 'user', 1, 'Europe/Berlin', 1);
	UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default';
`;
const changes = (sqlite) => sqlite.prepare("SELECT collection_id AS c, object_key AS k, change_type AS t FROM dav_changes ORDER BY rowid").all();
const clearChanges = (sqlite) => sqlite.exec("DELETE FROM dav_changes");
const rowOf = (sqlite, id) => sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id);

async function fixture(t, { migrations = MIGRATIONS, seed = SEED, beforeMigrations } = {}) {
	const created = await newDatabase(t, "");
	if (beforeMigrations) beforeMigrations(created.sqlite);
	migratePlugin(created.sqlite, migrations);
	if (seed) created.sqlite.exec(seed);
	created.env.BUCKET = memoryBucket();
	globalThis.__multipleEnv = created.env;
	const [user] = created.sqlite.prepare("SELECT * FROM users WHERE id = 'u1'").all();
	globalThis.__multipleUser = user ? { ...user, calendarEnabled: true, timeZone: user.time_zone } : null;
	t.after(() => { delete globalThis.__multipleEnv; delete globalThis.__multipleUser; });
	return created;
}

function eventInput(id, extra = {}) {
	return { id, userId: "u1", title: id, startsAt: new Date("2030-01-07T10:00:00Z"), endsAt: new Date("2030-01-07T11:00:00Z"), ...extra };
}

test("migration backfill writes no change rows, sets colour flags and new triggers log all operations", async (t) => {
	const colors = ["blue", "BLUE", "#2563EB", "#2563eb", "  #2563eb  ", "#7c3aed", "#16a34a", "red"];
	const created = await fixture(t, {
		migrations: OLD_MIGRATIONS,
		seed: SEED + colors.map((color, i) => `INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, color, created_at, updated_at) VALUES ('c${i}', 'u1', '${color}', 1, 2, '${color.replaceAll("'", "''")}', 1, 1);`).join("\n"),
	});
	const { env, sqlite, db } = created;
	assert.equal(await app.calendarSchemaReady(db), true);
	assert.equal(await app.calendarMultipleReady(db), false, "without migration 0005 multiple calendars are not ready");
	// Also false when the core collection-trigger migration has not run, even with 0005 applied.
	assert.equal((await app.calendarSchemaState(db)).multipleReady, false);
	clearChanges(sqlite);
	for (const statement of pluginStatements("0005_multiple_calendars")) sqlite.exec(statement);
	assert.equal(changes(sqlite).length, 0, "the colour backfill writes no change rows");
	const flags = Object.fromEntries(sqlite.prepare("SELECT id, use_calendar_color FROM calendar_events").all().map((row) => [row.id, row.use_calendar_color]));
	assert.deepEqual(flags, { c0: 1, c1: 1, c2: 1, c3: 1, c4: 1, c5: 0, c6: 0, c7: 0 });
	assert.ok(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'calendar_options'").get());
	const freshDb = app.getDb(env);
	assert.equal(await app.calendarMultipleReady(freshDb), true);

	// Core collection triggers: calendars log under the user's stream, address books unchanged.
	clearChanges(sqlite);
	sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, display_name, created_at, updated_at) VALUES ('cal:u1:work', 'u1', 'calendar', 'Work', 1, 1)").run();
	sqlite.prepare("UPDATE dav_collections SET display_name = 'Job' WHERE id = 'cal:u1:work'").run();
	sqlite.prepare("DELETE FROM dav_collections WHERE id = 'cal:u1:work'").run();
	assert.deepEqual(changes(sqlite), [
		{ c: "cal:u1", k: "cal:u1:work", t: "created" },
		{ c: "cal:u1", k: "cal:u1:work", t: "updated" },
		{ c: "cal:u1", k: "cal:u1:work", t: "destroyed" },
	]);
	clearChanges(sqlite);
	sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, created_at, updated_at) VALUES ('cal:u1', 'u1', 'calendar', 1, 1)").run();
	sqlite.prepare("UPDATE dav_collections SET display_name = 'Base' WHERE id = 'cal:u1'").run();
	sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, created_at, updated_at) VALUES ('card:u1', 'u1', 'addressbook', 1, 1)").run();
	assert.deepEqual(changes(sqlite), [
		{ c: "cal:u1", k: "cal:u1", t: "created" },
		{ c: "cal:u1", k: "cal:u1", t: "updated" },
		{ c: "card:u1", k: "card:u1", t: "created" },
	]);

	// Event update trigger fires for calendar_id and use_calendar_color, not for no-op updates.
	clearChanges(sqlite);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES ('e1', 'u1', 'E', 1, 2, 1, 1)").run();
	assert.deepEqual(changes(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "created" });
	clearChanges(sqlite);
	sqlite.prepare("UPDATE calendar_events SET calendar_id = 'cal:u1:work' WHERE id = 'e1'").run();
	sqlite.prepare("UPDATE calendar_events SET use_calendar_color = 0 WHERE id = 'e1'").run();
	sqlite.prepare("UPDATE calendar_events SET title = 'E' WHERE id = 'e1'").run();
	assert.deepEqual(changes(sqlite), [
		{ c: "cal:u1", k: "e1", t: "updated" },
		{ c: "cal:u1", k: "e1", t: "updated" },
	]);

	// calendar_options triggers log the calendar itself as updated (insert, change, delete; no-op silent).
	clearChanges(sqlite);
	sqlite.prepare("INSERT INTO calendar_options (collection_id, user_id, is_visible, in_availability, is_default) VALUES ('cal:u1:work', 'u1', 1, 1, 0)").run();
	sqlite.prepare("UPDATE calendar_options SET is_visible = 0 WHERE collection_id = 'cal:u1:work'").run();
	sqlite.prepare("UPDATE calendar_options SET is_visible = 0 WHERE collection_id = 'cal:u1:work'").run();
	sqlite.prepare("DELETE FROM calendar_options WHERE collection_id = 'cal:u1:work'").run();
	assert.deepEqual(changes(sqlite), [
		{ c: "cal:u1", k: "cal:u1:work", t: "updated" },
		{ c: "cal:u1", k: "cal:u1:work", t: "updated" },
		{ c: "cal:u1", k: "cal:u1:work", t: "updated" },
	]);

	// Calendar changes lists treat every cal:<userId> and cal:<userId>:… key as a collection row.
	const state = await app.readAreaState(env, "calendars", "u1");
	clearChanges(sqlite);
	sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, created_at, updated_at) VALUES ('cal:u1:list', 'u1', 'calendar', 1, 1)").run();
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES ('e2', 'u1', 'E2', 1, 2, 1, 1)").run();
	const collectionChanges = await app.areaChangesSince(env, "calendars", "u1", state.state, 100, { kind: "collection" });
	assert.deepEqual(collectionChanges.created.sort(), ["cal:u1:list"]);
	const objectChanges = await app.areaChangesSince(env, "calendars", "u1", state.state, 100, { kind: "object" });
	assert.deepEqual(objectChanges.created, ["e2"]);
});

test("readiness needs both the plugin migration and the core collection triggers", async (t) => {
	const { env, sqlite, db } = await fixture(t);
	assert.equal(await app.calendarMultipleReady(db), true);
	// Replace the core collection triggers with the old (single calendar) definitions.
	clearChanges(sqlite);
	const coreMigration = readFileSync(join(root, "drizzle/migrations/0130_calendar_collection_triggers.sql"), "utf8")
		.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
	for (const statement of coreMigration) if (/DROP TRIGGER/i.test(statement)) sqlite.exec(statement);
	sqlite.exec(`CREATE TRIGGER dav_changes_collections_ai AFTER INSERT ON dav_collections BEGIN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (NEW.id, NEW.id, 'created');
	END;`);
	const fresh = app.getDb(env);
	assert.equal(await app.calendarMultipleReady(fresh), false);
	for (const statement of coreMigration) sqlite.exec(statement);
	assert.equal(await app.calendarMultipleReady(app.getDb(env)), true);
});

test("calendar service: list, create, slug rules, name bytes, case-sensitive resolve and foreign ids", async (t) => {
	const { db } = await fixture(t);
	const initial = await app.listCalendars(db, "u1");
	assert.equal(initial.length, 1);
	assert.deepEqual(initial[0], {
		id: "cal:u1", slug: "default", jmapId: "cal-u1", name: "Mailflare", description: null,
		color: "#2563eb", sortOrder: 0, isVisible: true, inAvailability: true, isDefault: true, isBase: true,
	});
	const created = await app.createCalendar(db, "u1", { name: "Work", color: "#FF0000", description: "Team", sortOrder: 3 });
	assert.equal(created.ok, true);
	assert.equal(created.calendar.id, "cal:u1:work");
	assert.equal(created.calendar.color, "#ff0000");
	const second = await app.createCalendar(db, "u1", { name: "Work" });
	assert.equal(second.ok, true);
	assert.equal(second.calendar.slug, "work-2");
	const explicit = await app.createCalendar(db, "u1", { name: "Mixed", slug: "Mixed_Case-1" });
	assert.equal(explicit.calendar.id, "cal:u1:Mixed_Case-1");
	assert.equal((await app.createCalendar(db, "u1", { name: "Case", slug: "WORK" })).error, "slugTaken", "slug variants are refused on every dialect");
	assert.equal((await app.createCalendar(db, "u1", { name: "Reserved", slug: "Default" })).error, "invalidSlug");
	const ambiguous = await app.createCalendar(db, "u1", { name: "Collides with jmap", slug: "cal-work" });
	assert.equal(ambiguous.ok, true);
	assert.equal((await app.getCalendarByJmapId(db, "u1", "cal-work")).calendar.id, "cal:u1:work", "JMAP lookup ignores the slug with the same text");
	assert.equal((await app.getCalendarBySlug(db, "u1", "cal-work")).calendar.id, ambiguous.calendar.id, "slug lookup ignores the JMAP id with the same text");
	assert.equal((await app.getCalendarBySlug(db, "u1", "Work")).ok, false, "exact slug lookup compares case-sensitively");
	assert.equal((await app.getCalendarBySlug(db, "u1", "default")).calendar.id, "cal:u1");
	assert.equal((await app.getCalendarByJmapId(db, "u1", "cal-u1")).calendar.id, "cal:u1");
	assert.equal((await app.getCalendarByJmapId(db, "u1", "cal-u1:Work")).ok, false);
	assert.equal((await app.resolveCalendar(db, "u1", "mixed_case-1")).ok, false, "slugs resolve case-sensitively");
	assert.equal((await app.resolveCalendar(db, "u1", "Mixed_Case-1")).calendar.id, "cal:u1:Mixed_Case-1");
	assert.equal((await app.resolveCalendar(db, "u1", "cal-Mixed_Case-1")).calendar.id, "cal:u1:Mixed_Case-1", "JMAP id resolves");
	assert.equal((await app.resolveCalendar(db, "u1", "cal:u1:Mixed_Case-1")).calendar.id, "cal:u1:Mixed_Case-1", "collection id resolves");
	assert.equal((await app.resolveCalendar(db, "u1", "cal:u2")).ok, false, "another user's collection id");
	assert.equal((await app.resolveCalendar(db, "u1", "cal:u2:other")).ok, false);
	assert.equal((await app.updateCalendar(db, "u1", "cal:u2:work", { name: "Hack" })).error, "notFound");
	assert.equal((await app.createCalendar(db, "u1", { name: "Default", slug: "default" })).error, "invalidSlug");
	assert.equal((await app.createCalendar(db, "u1", { name: "Me", slug: "u1" })).error, "invalidSlug");
	assert.equal((await app.createCalendar(db, "u1", { name: "Bad Slug", slug: "bad slug" })).error, "invalidSlug");
	assert.equal((await app.createCalendar(db, "u1", { name: "a".repeat(256) })).error, "invalidName");
	assert.equal((await app.createCalendar(db, "u1", { name: "é".repeat(128) })).error, "invalidName", "255 UTF-8 octets");
	assert.equal((await app.createCalendar(db, "u1", { name: "Same", slug: "work" })).error, "slugTaken");
	assert.equal((await app.createCalendar(db, "u1", { name: "Bad", color: "notacolor" })).error, "invalidColor");
	const updated = await app.updateCalendar(db, "u1", "cal:u1:work", { name: "Job", color: "#16a34a", description: null, sortOrder: 7, isVisible: false, inAvailability: false });
	assert.equal(updated.ok, true);
	assert.deepEqual([updated.calendar.name, updated.calendar.color, updated.calendar.description, updated.calendar.sortOrder, updated.calendar.isVisible, updated.calendar.inAvailability], ["Job", "#16a34a", null, 7, false, false]);
	assert.equal((await app.updateCalendar(db, "u1", "cal:u1:work", { name: "" })).error, "invalidName");
	assert.equal((await app.updateCalendar(db, "u1", "cal:u1:work", { sortOrder: -1 })).error, "invalidSortOrder");
	// Base metadata update works and a base options row can be written.
	const baseUpdate = await app.updateCalendar(db, "u1", "cal:u1", { name: "My events", isVisible: false });
	assert.equal(baseUpdate.ok, true);
	assert.equal((await app.getCalendar(db, "u1", "cal-u1")).calendar.name, "My events");

	// Limit: 50 calendars per user, base included.
	const limited = await fixture(t);
	for (let i = 0; i < 49; i += 1) limited.sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, display_name, created_at, updated_at) VALUES (?, 'u1', 'calendar', ?, 1, 1)").run(`cal:u1:c${i}`, `C${i}`);
	const over = await app.createCalendar(limited.db, "u1", { name: "Fifty-first" });
	assert.equal(over.error, "limitReached");
	// Parallel creates with one slot left: exactly one wins and the other answers limitReached.
	const parallel = await fixture(t);
	for (let i = 0; i < 48; i += 1) parallel.sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, display_name, created_at, updated_at) VALUES (?, 'u1', 'calendar', ?, 1, 1)").run(`cal:u1:p${i}`, `P${i}`);
	const raced = await Promise.all([
		app.createCalendar(parallel.db, "u1", { name: "One" }),
		app.createCalendar(parallel.db, "u1", { name: "Two" }),
	]);
	assert.equal(raced.filter((result) => result.ok).length, 1);
	assert.equal(raced.filter((result) => !result.ok && result.error === "limitReached").length, 1);
	assert.equal((await app.listCalendars(parallel.db, "u1")).length, 50);
});

test("calendar service: set default logs both rows, move events and delete both modes resume", async (t) => {
	const { env, sqlite, db } = await fixture(t);
	const created = await app.createCalendar(db, "u1", { name: "Work" });
	const workId = created.calendar.id;
	const homeId = (await app.createCalendar(db, "u1", { name: "Home" })).calendar.id;
	assert.equal((await app.getDefaultCalendar(db, "u1")).id, "cal:u1");
	clearChanges(sqlite);
	const set = await app.setDefaultCalendar(db, "u1", workId);
	assert.equal(set.ok, true);
	assert.equal(set.calendar.isDefault, true);
	const optionRows = sqlite.prepare("SELECT collection_id AS id, is_default AS d FROM calendar_options WHERE user_id = 'u1' ORDER BY collection_id").all();
	assert.deepEqual(optionRows, [{ id: "cal:u1", d: 0 }, { id: workId, d: 1 }]);
	const defaultLog = changes(sqlite).filter((row) => row.c === "cal:u1").slice(-2);
	assert.deepEqual(defaultLog.map((row) => [row.k, row.t]).sort(), [["cal:u1", "updated"], [workId, "updated"]], "both the old and new default show up as changed");
	assert.equal((await app.getDefaultCalendar(db, "u1")).id, workId);
	assert.equal((await app.setDefaultCalendar(db, "u1", "cal:u2")).error, "notFound");
	// Two stale default rows are both cleared; parallel default switches leave exactly one default.
	sqlite.prepare("UPDATE calendar_options SET is_default = 1 WHERE collection_id = 'cal:u1'").run();
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_options WHERE user_id = 'u1' AND is_default = 1").get().n, 2);
	assert.equal((await app.setDefaultCalendar(db, "u1", homeId)).ok, true);
	assert.deepEqual(sqlite.prepare("SELECT collection_id FROM calendar_options WHERE user_id = 'u1' AND is_default = 1").all(), [{ collection_id: homeId }]);
	assert.equal((await app.setDefaultCalendar(db, "u1", "cal:u1")).ok, true);
	const racedDefaults = await Promise.all([app.setDefaultCalendar(db, "u1", workId), app.setDefaultCalendar(db, "u1", homeId)]);
	assert.ok(racedDefaults.every((result) => result.ok));
	const trueDefaults = sqlite.prepare("SELECT collection_id FROM calendar_options WHERE user_id = 'u1' AND is_default = 1").all();
	assert.equal(trueDefaults.length, 1, "parallel default switches leave one default");
	assert.equal((await app.setDefaultCalendar(db, "u1", workId)).ok, true);

	// Shared insert semantics: undefined = default (Work), null = base; explicit foreign id is refused.
	const byDefault = await app.insertCalendarEvent(db, "u1", eventInput("d1"));
	assert.equal(byDefault.calendarId, workId);
	assert.equal(byDefault.useCalendarColor, true);
	const baseEvent = await app.insertCalendarEvent(db, "u1", eventInput("b1", { calendarId: null }));
	assert.equal(baseEvent.calendarId, null);
	const chosen = await app.insertCalendarEvent(db, "u1", eventInput("w1", { calendarId: workId, color: "#7c3aed", useCalendarColor: false }));
	assert.equal(chosen.calendarId, workId);
	assert.equal(chosen.useCalendarColor, false);
	await assert.rejects(() => app.insertCalendarEvent(db, "u1", eventInput("x1", { calendarId: "cal:u2:other" })), (error) => error instanceof app.CalendarNotFoundError);
	// Override rows and series forks copy the master.
	const override = await app.insertCalendarEvent(db, "u1", eventInput("w1_o", { davObjectId: "w1", recurrenceId: new Date("2030-01-08T10:00:00Z") }));
	assert.equal(override.calendarId, workId);
	assert.equal(override.useCalendarColor, false);
	const master = await app.findCalendarEvent(db, "u1", "w1");
	await app.splitSeriesRows(db, "u1", master, new Date("2030-01-10T10:00:00Z"), eventInput("w1_fork", { userId: "u1" }), { repeatUntil: new Date("2030-01-10T10:00:00Z") });
	const fork = rowOf(sqlite, "w1_fork");
	assert.deepEqual([fork.calendar_id, fork.use_calendar_color], [workId, 0]);
	assert.equal((await app.countCalendarEvents(db, "u1", workId)).count, 3, "default event, fork and master count, override does not");

	// Move events in chunks, resumable.
	const moveRes = await fixture(t);
	const work2 = (await app.createCalendar(moveRes.db, "u1", { name: "M" })).calendar.id;
	for (const id of ["m1", "m2", "m3"]) await app.insertCalendarEvent(moveRes.db, "u1", eventInput(id, { calendarId: work2 }));
	const firstMove = await app.moveCalendarEvents(moveRes.db, "u1", work2, "cal:u1", { maxEvents: 1, chunkSize: 1 });
	assert.deepEqual(firstMove, { ok: true, done: false, moved: 1 });
	const secondMove = await app.moveCalendarEvents(moveRes.db, "u1", work2, "cal:u1", { maxEvents: 1, chunkSize: 1 });
	assert.deepEqual(secondMove, { ok: true, done: false, moved: 1 });
	const restMove = await app.moveCalendarEvents(moveRes.db, "u1", work2, "cal:u1");
	assert.deepEqual(restMove, { ok: true, done: true, moved: 1 });
	assert.equal(moveRes.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(work2).n, 0);
	assert.equal((await app.moveCalendarEvents(moveRes.db, "u1", work2, "cal:u2")).error, "destinationNotFound");
	assert.equal((await app.moveCalendarEvents(moveRes.db, "u1", work2, work2)).error, "sameCalendar");

	// Delete: delete-events mode in chunks, resumable, calendar row last.
	const delDb = await fixture(t);
	const doomed = (await app.createCalendar(delDb.db, "u1", { name: "Doomed" })).calendar.id;
	await app.updateCalendar(delDb.db, "u1", doomed, { isVisible: false });
	for (const id of ["d1", "d2", "d3"]) await app.insertCalendarEvent(delDb.db, "u1", eventInput(id, { calendarId: doomed }));
	const part = await app.deleteCalendar(delDb.db, "u1", doomed, { mode: "delete-events" }, { maxEvents: 2, chunkSize: 1 });
	assert.deepEqual(part, { ok: true, done: false, deleted: 2, moved: 0, deletedEvents: [{ id: "d1", title: "d1", attendees: "[]" }, { id: "d2", title: "d2", attendees: "[]" }] });
	assert.ok(delDb.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(doomed), "calendar row stays while events remain");
	assert.equal(await app.countCalendarEvents(delDb.db, "u1", doomed).then((r) => r.count), 1);
	const finish = await app.deleteCalendar(delDb.db, "u1", doomed, { mode: "delete-events" });
	assert.deepEqual(finish, { ok: true, done: true, deleted: 1, moved: 0, deletedEvents: [{ id: "d3", title: "d3", attendees: "[]" }] });
	assert.equal(delDb.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(doomed), undefined);
	assert.equal(delDb.sqlite.prepare("SELECT 1 FROM calendar_options WHERE collection_id = ?").get(doomed), undefined);
	assert.equal((await app.resolveCalendar(delDb.db, "u1", doomed)).ok, false);

	// Delete: move-to-calendar mode moves events (including overrides) and keeps the destination.
	const moveDb = await fixture(t);
	const moving = (await app.createCalendar(moveDb.db, "u1", { name: "Moving" })).calendar.id;
	const target = (await app.createCalendar(moveDb.db, "u1", { name: "Target" })).calendar.id;
	await app.insertCalendarEvent(moveDb.db, "u1", eventInput("k1", { calendarId: moving }));
	await app.insertCalendarEvent(moveDb.db, "u1", eventInput("k2", { calendarId: moving }));
	const movedDelete = await app.deleteCalendar(moveDb.db, "u1", moving, { mode: "move", toCalendarId: target });
	assert.deepEqual(movedDelete, { ok: true, done: true, deleted: 0, moved: 2, deletedEvents: [] });
	assert.equal(moveDb.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(target).n, 2);
	assert.equal((await app.deleteCalendar(moveDb.db, "u1", target, { mode: "move", toCalendarId: "cal:u1" })).moved, 2);
	assert.equal(moveDb.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id IS NULL").get().n, 2);
	assert.equal((await app.deleteCalendar(moveDb.db, "u1", "cal:u1", { mode: "delete-events" })).error, "cannotDeleteBase");
	assert.equal((await app.deleteCalendar(moveDb.db, "u1", "cal:missing", { mode: "delete-events" })).error, "notFound");

	// A non-base default calendar cannot be deleted.
	const defaultDb = await fixture(t);
	const defaulted = (await app.createCalendar(defaultDb.db, "u1", { name: "Defaulted" })).calendar.id;
	await app.setDefaultCalendar(defaultDb.db, "u1", defaulted);
	assert.equal((await app.deleteCalendar(defaultDb.db, "u1", defaulted, { mode: "delete-events" })).error, "cannotDeleteDefault");
});

test("old database without migration 0005: every write path still works and ignores calendar fields", async (t) => {
	const { env, sqlite, db } = await fixture(t, { migrations: OLD_MIGRATIONS });
	assert.equal(await app.calendarSchemaReady(db), true);
	assert.equal(await app.calendarMultipleReady(db), false);
	assert.equal(await app.calendarMultipleReady(env), false);
	assert.equal((await app.setDefaultCalendar(db, "u1", "cal:u1")).error, "unavailable");
	// Shared insert ignores the new fields on the old schema.
	await app.insertCalendarEvent(db, "u1", eventInput("old-shared", { calendarId: "cal:u1:missing", useCalendarColor: false }));
	let row = rowOf(sqlite, "old-shared");
	assert.equal(row.title, "old-shared");
	assert.equal("calendar_id" in row, false);
	// Update too.
	const updated = await app.updateCalendarEvent(db, { id: "old-shared", userId: "u1" }, { title: "Updated", calendarId: "cal:u2:other", useCalendarColor: false }, { schemaReady: true });
	assert.equal(updated.title, "Updated");
	assert.equal("calendar_id" in rowOf(sqlite, "old-shared"), false);
	// Import.
	const group = ["BEGIN:VEVENT", "UID:old-import@example.test", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SUMMARY:Old import", "END:VEVENT"].join("\r\n");
	const summary = await app.importCalendarGroups(db, { userId: "u1", userZone: "UTC", ownAddresses: [], color: "#16a34a", reminders: true, skipDeclined: true, calendarId: "cal:u2:other", groups: [group] });
	assert.equal(summary.imported, 1);
	row = sqlite.prepare("SELECT * FROM calendar_events WHERE title = 'Old import'").get();
	assert.equal("calendar_id" in row, false);
	// Booking raw SQL.
	const booking = { hostIds: ["u1"], name: "Intro", location: "", color: "#2563eb", timeZone: "UTC" };
	assert.equal(await app.createBookedCalendarEvents(env, booking, "Guest", "g@example.test", "2030-02-04T10:00:00.000Z", "2030-02-04T11:00:00.000Z"), true);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE title LIKE 'Intro %'").get().n, 1);
	// DAV PUT.
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	const davKey = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k-old', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(davKey.prefix, davKey.hash, davKey.sha256);
	const basic = `Basic ${Buffer.from(`one@example.test:${davKey.fullKey}`).toString("base64")}`;
	const davBody = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:dav-old@example.test", "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SUMMARY:Old DAV", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
	const put = await app.handleDavRequest(new Request("https://mail.example.test/dav/calendars/u1/default/old.ics", { method: "PUT", body: davBody, headers: { Authorization: basic, "Content-Type": "text/calendar" } }), env);
	assert.equal(put.status, 201, await put.text());
	row = sqlite.prepare("SELECT * FROM calendar_events WHERE title = 'Old DAV'").get();
	assert.equal("calendar_id" in row, false);
	// JMAP CalendarEvent/set create.
	app.clearJmapAreaCache?.();
	app.clearApiKeyVerificationCache();
	const jmapKey = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k-jmap-old', 'u1', 'jmap', ?, ?, ?, 'app', '[\"jmap\"]', 1)").run(jmapKey.prefix, jmapKey.hash, jmapKey.sha256);
	const jmapResponse = await app.handleJmapRequest(new Request("https://mail.example.test/jmap/api", {
		method: "POST",
		headers: { Authorization: `Bearer ${jmapKey.fullKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars"],
			methodCalls: [["CalendarEvent/set", { accountId: "u1", create: { c: { calendarIds: { "cal-u1": true }, uid: "jmap-old@example.test", title: "Old JMAP", start: "2030-03-01T10:00:00", duration: "PT1H", timeZone: "Europe/Berlin" } } }, "c1"]],
		}),
	}), env);
	assert.equal(jmapResponse.status, 200, await jmapResponse.clone().text());
	const jmapBody = await jmapResponse.json();
	assert.ok(jmapBody.methodResponses[0][1].created?.c, JSON.stringify(jmapBody));
	row = sqlite.prepare("SELECT * FROM calendar_events WHERE title = 'Old JMAP'").get();
	assert.ok(row);
	assert.equal("calendar_id" in row, false);
});

test("JMAP and DAV on the new schema use the third shape and copy calendar membership into overrides", async (t) => {
	const { env, sqlite, db } = await fixture(t);
	const work = (await app.createCalendar(db, "u1", { name: "Work" })).calendar.id;
	await app.setDefaultCalendar(db, "u1", work);
	const davKey = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k-new', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\",\"jmap\"]', 1)").run(davKey.prefix, davKey.hash, davKey.sha256);
	const basic = `Basic ${Buffer.from(`one@example.test:${davKey.fullKey}`).toString("base64")}`;
	const body = (summary) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:dav-new@example.test", "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "RRULE:FREQ=DAILY;COUNT=2", `SUMMARY:${summary}`, "END:VEVENT", "BEGIN:VEVENT", "UID:dav-new@example.test", "DTSTAMP:20261101T000000Z", "RECURRENCE-ID:20300108T100000Z", "DTSTART:20300108T110000Z", "DTEND:20300108T120000Z", "SUMMARY:Moved", "END:VEVENT", "END:VCALENDAR"].join("\r\n") + "\r\n";
	// Move the existing DAV event to Work first, then PUT again there: overrides must copy the master's calendar.
	const put = async (text, slug = "default") => app.handleDavRequest(new Request(`https://mail.example.test/dav/calendars/u1/${slug}/new.ics`, { method: "PUT", body: text, headers: { Authorization: basic, "Content-Type": "text/calendar" } }), env);
	assert.equal((await put(body("First"))).status, 201);
	const masterId = sqlite.prepare("SELECT id FROM calendar_events WHERE title = 'First'").get().id;
	sqlite.prepare("UPDATE calendar_events SET calendar_id = ? WHERE id = ?").run(work, masterId);
	assert.equal((await put(body("Second"), "work")).status, 204);
	const rows = sqlite.prepare("SELECT id, calendar_id, dav_object_id FROM calendar_events WHERE dav_object_id = ? OR id = ? ORDER BY id").all(masterId, masterId);
	assert.equal(rows.length, 2);
	assert.ok(rows.every((row) => row.calendar_id === work), "master kept its calendar and overrides copied it");
	// A dangling inherited calendar id counts as base on the next DAV PUT.
	const danglingPath = "https://mail.example.test/dav/calendars/u1/default/dangling.ics";
	const danglingBody = body("Dangling").replaceAll("dav-new@example.test", "dav-dangling@example.test");
	const danglingPut = (text) => app.handleDavRequest(new Request(danglingPath, { method: "PUT", body: text, headers: { Authorization: basic, "Content-Type": "text/calendar" } }), env);
	assert.equal((await danglingPut(danglingBody)).status, 201);
	const danglingMaster = sqlite.prepare("SELECT id FROM calendar_events WHERE title = 'Dangling'").get().id;
	sqlite.prepare("UPDATE calendar_events SET calendar_id = 'cal:u1:gone' WHERE id = ?").run(danglingMaster);
	assert.equal((await danglingPut(danglingBody)).status, 204);
	const danglingRows = sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE id = ? OR dav_object_id = ?").all(danglingMaster, danglingMaster);
	assert.equal(danglingRows.length, 2);
	assert.ok(danglingRows.every((row) => row.calendar_id === null), "dangling inherited calendar falls back to base");
	// JMAP create keeps the calendar the client names, even when another one is the default.
	const jmapKey = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k-jmap-new', 'u1', 'jmap', ?, ?, ?, 'app', '[\"jmap\"]', 1)").run(jmapKey.prefix, jmapKey.hash, jmapKey.sha256);
	const response = await app.handleJmapRequest(new Request("https://mail.example.test/jmap/api", {
		method: "POST",
		headers: { Authorization: `Bearer ${jmapKey.fullKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars"], methodCalls: [["CalendarEvent/set", { accountId: "u1", create: { c: { calendarIds: { "cal-u1": true }, uid: "jmap-new@example.test", title: "New JMAP", start: "2030-03-01T10:00:00", duration: "PT1H", timeZone: "Europe/Berlin" } } }, "c1"]] }),
	}), env);
	assert.equal(response.status, 200, await response.clone().text());
	const jmapCreated = await response.json();
	assert.ok(jmapCreated.methodResponses[0][1].created?.c, JSON.stringify(jmapCreated));
	const jmapRow = sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE title = 'New JMAP'").get();
	assert.deepEqual(jmapRow, { calendar_id: null, use_calendar_color: 1 });
});

test("account handover creates distinctly named calendars before events move, copies options without the default, and retries safely", async (t) => {
	const { env, sqlite, db } = await fixture(t);
	const work = (await app.createCalendar(db, "u1", { name: "Work", color: "#16a34a", description: "Team" })).calendar.id;
	const personal = (await app.createCalendar(db, "u1", { name: "Personal" })).calendar.id;
	await app.updateCalendar(db, "u1", work, { isVisible: false, inAvailability: false });
	await app.insertCalendarEvent(db, "u1", eventInput("e-base"));
	await app.insertCalendarEvent(db, "u1", eventInput("e-work", { calendarId: work, useCalendarColor: false }));
	await app.insertCalendarEvent(db, "u1", eventInput("e-work-override", { calendarId: work, davObjectId: "e-work", recurrenceId: new Date("2030-01-08T10:00:00Z") }));
	await app.insertCalendarEvent(db, "u1", eventInput("e-personal", { calendarId: personal }));
	// Both users own a calendar named Work; the receiver's own calendar must stay untouched.
	const ownWork = (await app.createCalendar(db, "u2", { name: "Work", color: "#0000ff" })).calendar.id;
	const ownDefault = (await app.createCalendar(db, "u2", { name: "Mine" })).calendar.id;
	await app.setDefaultCalendar(db, "u2", ownDefault);
	const log = [];
	const raw = env.DB;
	const proxy = new Proxy(raw, {
		get(target, property) {
			if (property === "prepare") return (sql) => { log.push(sql); return target.prepare(sql); };
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const transferEnv = { ...env, DB: proxy };
	await app.transferCalendarData(transferEnv, "u1", "u2");
	const targetCalendars = sqlite.prepare("SELECT id, display_name, color, description FROM dav_collections WHERE user_id = 'u2' AND kind = 'calendar' ORDER BY id").all();
	assert.equal(targetCalendars.length, 4);
	const derivedWork = targetCalendars.find((row) => row.display_name === "Work" && row.id !== ownWork);
	const derivedPersonal = targetCalendars.find((row) => row.display_name === "Personal");
	assert.match(derivedWork.id, /^cal:u2:h-[0-9a-f]{16}$/);
	assert.match(derivedPersonal.id, /^cal:u2:h-[0-9a-f]{16}$/);
	assert.deepEqual([derivedWork.color, derivedWork.description], ["#16a34aff", "Team"]);
	assert.equal(targetCalendars.find((row) => row.id === ownWork).display_name, "Work", "the receiver's own Work calendar keeps its name");
	assert.equal(targetCalendars.find((row) => row.id === ownWork).color, "#0000ffff");
	const targetOptions = sqlite.prepare("SELECT collection_id, is_visible, in_availability, is_default FROM calendar_options WHERE user_id = 'u2' ORDER BY collection_id").all();
	const workOptions = targetOptions.find((row) => row.collection_id === derivedWork.id);
	assert.deepEqual([workOptions.is_visible, workOptions.in_availability, workOptions.is_default], [0, 0, 0]);
	assert.equal(targetOptions.find((row) => row.collection_id === ownDefault).is_default, 1, "the new owner's default stays");
	const events = Object.fromEntries(sqlite.prepare("SELECT id, user_id, calendar_id FROM calendar_events ORDER BY id").all().map((row) => [row.id, row]));
	assert.equal(events["e-base"].user_id, "u2");
	assert.equal(events["e-base"].calendar_id, null, "base events go to the new owner's base calendar");
	assert.equal(events["e-work"].calendar_id, derivedWork.id);
	assert.equal(events["e-work-override"].calendar_id, derivedWork.id);
	assert.equal(events["e-personal"].calendar_id, derivedPersonal.id);
	assert.notEqual(events["e-work"].calendar_id, ownWork, "the sender's Work is not merged into the receiver's Work");
	const firstEventUpdate = log.findIndex((sql) => /update\s+"?calendar_events"?/i.test(sql) || /update\s+`calendar_events`/i.test(sql));
	const calendarInsert = log.findIndex((sql) => /insert\s+into\s+"?dav_collections"?/i.test(sql) || /insert\s+into\s+`dav_collections`/i.test(sql));
	assert.ok(calendarInsert >= 0 && firstEventUpdate > calendarInsert, "calendars are created before any event moves");
	// A retry finds the derived calendars, keeps their metadata and moves events added since.
	sqlite.prepare("UPDATE dav_collections SET display_name = 'Kept on retry' WHERE id = ?").run(derivedWork.id);
	await app.insertCalendarEvent(db, "u1", eventInput("e-work-2", { calendarId: work }));
	const optionsBefore = sqlite.prepare("SELECT count(*) AS n FROM calendar_options WHERE user_id = 'u2'").get().n;
	await app.transferCalendarData(env, "u1", "u2");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE user_id = 'u2' AND kind = 'calendar'").get().n, 4);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_options WHERE user_id = 'u2'").get().n, optionsBefore);
	assert.equal(sqlite.prepare("SELECT display_name FROM dav_collections WHERE id = ?").get(derivedWork.id).display_name, "Kept on retry", "an existing target calendar keeps its metadata");
	assert.equal(sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE id = 'e-work-2'").get().calendar_id, derivedWork.id);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE user_id = 'u2'").get().n, 5);
});

test("backup includes calendar_options and old backups restore the colour flag rule", async (t) => {
	const source = await fixture(t);
	const work = (await app.createCalendar(source.db, "u1", { name: "Work", color: "#16a34a" })).calendar.id;
	await app.updateCalendar(source.db, "u1", work, { isVisible: false, inAvailability: false });
	await app.setDefaultCalendar(source.db, "u1", work);
	await app.insertCalendarEvent(source.db, "u1", eventInput("blue", { color: "#2563EB" }));
	await app.insertCalendarEvent(source.db, "u1", eventInput("own", { color: "#7c3aed", useCalendarColor: false, calendarId: work }));
	const document = JSON.parse(new TextDecoder().decode(await app.exportDatabaseRecords(source.env.DB)));
	assert.equal(document.tables.calendar_options.length, 2);
	assert.ok(document.tables.calendar_events.some((row) => row.calendar_id === work && row.use_calendar_color === 0));
	assert.ok(app.BACKUP_TABLES.indexOf("calendar_options") > app.BACKUP_TABLES.indexOf("dav_collections"), "restores after dav_collections");
	// New backup restores into a fresh migrated database.
	const target = await fixture(t, { seed: "" });
	await app.restoreDatabaseRecords(target.env.DB, new TextEncoder().encode(JSON.stringify(document)).buffer, { bucket: memoryBucket() });
	const restoredOptions = target.sqlite.prepare("SELECT collection_id, is_default FROM calendar_options WHERE user_id = 'u1' ORDER BY collection_id").all();
	assert.deepEqual(restoredOptions, [{ collection_id: "cal:u1", is_default: 0 }, { collection_id: work, is_default: 1 }]);
	const restoredEvents = Object.fromEntries(target.sqlite.prepare("SELECT id, calendar_id, use_calendar_color FROM calendar_events WHERE user_id = 'u1'").all().map((row) => [row.id, row]));
	assert.deepEqual(restoredEvents.own, { id: "own", calendar_id: work, use_calendar_color: 0 });
	// An older backup without the new fields gets the migration's colour rule.
	const oldDocument = structuredClone(document);
	delete oldDocument.tables.calendar_options;
	if (Array.isArray(oldDocument.includedTables)) oldDocument.includedTables = oldDocument.includedTables.filter((table) => table !== "calendar_options");
	for (const row of oldDocument.tables.calendar_events) {
		delete row.use_calendar_color;
		delete row.calendar_id;
	}
	const oldTarget = await fixture(t, { seed: "" });
	await app.restoreDatabaseRecords(oldTarget.env.DB, new TextEncoder().encode(JSON.stringify(oldDocument)).buffer, { bucket: memoryBucket() });
	const oldEvents = Object.fromEntries(oldTarget.sqlite.prepare("SELECT id, color, use_calendar_color, calendar_id FROM calendar_events").all().map((row) => [row.id, row]));
	assert.deepEqual([oldEvents.blue.use_calendar_color, oldEvents.blue.calendar_id], [1, null]);
	assert.deepEqual([oldEvents.own.use_calendar_color, oldEvents.own.calendar_id], [0, null], "a chosen colour keeps its own colour even after restore");
	assert.equal(oldTarget.sqlite.prepare("SELECT count(*) AS n FROM calendar_options").get().n, 0);
});

test("effective calendar membership, copied dangling ids, statement builders, tombstones and delete guards", async (t) => {
	const { env, sqlite, db } = await fixture(t);
	const work = (await app.createCalendar(db, "u1", { name: "Work", slug: "Work" })).calendar.id;
	const calendars = await app.listCalendars(db, "u1");
	const baseCalendar = calendars.find((entry) => entry.isBase);
	const workCalendar = calendars.find((entry) => entry.id === work);
	assert.equal(await app.effectiveCalendarId(db, "u1", work), work);
	assert.equal(await app.effectiveCalendarId(db, "u1", "cal:u1:gone"), null);
	assert.equal(await app.effectiveCalendarId(db, "u1", "cal:u2:work"), null);
	assert.equal(await app.effectiveCalendarId(db, "u1", "cal:u1:work"), null, "case variant is dangling");
	assert.equal(await app.effectiveCalendarId(db, "u1", null), null);

	// Shared insert copies a dangling master id as base; a fork does too.
	await app.insertCalendarEvent(db, "u1", eventInput("dangling-master", { calendarId: work }));
	sqlite.prepare("UPDATE calendar_events SET calendar_id = 'cal:u1:gone' WHERE id = 'dangling-master'").run();
	const override = await app.insertCalendarEvent(db, "u1", eventInput("dangling-override", { davObjectId: "dangling-master", recurrenceId: new Date("2030-01-08T10:00:00Z") }));
	assert.equal(override.calendarId, null);
	const danglingMaster = await app.findCalendarEvent(db, "u1", "dangling-master");
	await app.splitSeriesRows(db, "u1", danglingMaster, new Date("2030-01-10T10:00:00Z"), eventInput("dangling-fork"), { repeatUntil: new Date("2030-01-10T10:00:00Z") });
	assert.equal(rowOf(sqlite, "dangling-fork").calendar_id, null);
	// Moving one occurrence over the API copies the dangling master id as base instead of failing.
	await app.insertCalendarEvent(db, "u1", eventInput("move-master", { calendarId: work, repeat: "daily", repeatDays: "[]" }));
	sqlite.prepare("UPDATE calendar_events SET calendar_id = 'cal:u1:gone' WHERE id = 'move-master'").run();
	const occurrenceMs = new Date("2030-01-08T10:00:00Z").getTime();
	const moveResponse = await app.eventPatch(new Request("https://mail.example.test/api/calendar/events/move-master", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ title: "Moved dangling", startsAt: "2020-01-01T09:00:00.000Z", endsAt: "2020-01-01T09:30:00.000Z", repeat: "daily", timeZone: "UTC", moveOccurrenceToPast: true }),
	}), { params: Promise.resolve({ eventId: `move-master@${occurrenceMs}` }) });
	assert.equal(moveResponse.status, 200, await moveResponse.clone().text());
	const movedRow = sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE title = 'Moved dangling'").get();
	assert.equal(movedRow.calendar_id, null);

	// Membership condition is exact for further calendars while the base calendar covers null and dangling ids.
	await app.insertCalendarEvent(db, "u1", eventInput("mem-base", { calendarId: null }));
	await app.insertCalendarEvent(db, "u1", eventInput("mem-work", { calendarId: work }));
	await app.insertCalendarEvent(db, "u1", eventInput("mem-dangling", { calendarId: null }));
	sqlite.prepare("UPDATE calendar_events SET calendar_id = 'cal:u1:gone' WHERE id = 'mem-dangling'").run();
	await app.insertCalendarEvent(db, "u1", eventInput("mem-case", { calendarId: null }));
	sqlite.prepare("UPDATE calendar_events SET calendar_id = 'cal:u1:work' WHERE id = 'mem-case'").run();
	const idsIn = async (calendar) => (await db
		.select({ id: app.calendarEvents.id })
		.from(app.calendarEvents)
		.where(app.and(app.eq(app.calendarEvents.userId, "u1"), app.calendarMembershipCondition("u1", calendar))))
		.map((row) => row.id)
		.filter((id) => id.startsWith("mem-"))
		.sort();
	assert.deepEqual(await idsIn(baseCalendar), ["mem-base", "mem-case", "mem-dangling"]);
	assert.deepEqual(await idsIn(workCalendar), ["mem-work"]);

	// Statement builders run inside a caller's batch.
	const builtCreate = await app.createCalendarStatements(db, "u1", { name: "Built", slug: "built" });
	assert.equal(builtCreate.ok, true);
	await db.batch(builtCreate.statements);
	assert.equal((await app.getCalendarBySlug(db, "u1", "built")).calendar.id, "cal:u1:built");
	const builtUpdate = await app.updateCalendarStatements(db, "u1", "cal:u1:built", { name: "Built 2", isVisible: false });
	assert.equal(builtUpdate.ok, true);
	await db.batch(builtUpdate.statements);
	assert.equal((await app.getCalendarBySlug(db, "u1", "built")).calendar.name, "Built 2");
	const builtDefault = await app.setDefaultCalendarStatements(db, "u1", "cal:u1:built");
	assert.equal(builtDefault.ok, true);
	await db.batch(builtDefault.statements);
	assert.equal((await app.getDefaultCalendar(db, "u1")).id, "cal:u1:built");
	assert.equal((await app.setDefaultCalendar(db, "u1", "cal:u1")).ok, true);

	// Final delete guards refuse a calendar that is default or still has events.
	await app.insertCalendarEvent(db, "u1", eventInput("guard-event", { calendarId: "cal:u1:built" }));
	const builtCalendar = (await app.getCalendarBySlug(db, "u1", "built")).calendar;
	await db.batch(app.finalDeleteCalendarStatements(db, "u1", builtCalendar));
	assert.ok(sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = 'cal:u1:built'").get(), "calendar with events is kept");
	assert.ok(sqlite.prepare("SELECT 1 FROM calendar_options WHERE collection_id = 'cal:u1:built'").get(), "its options are kept");
	await app.deleteCalendar(db, "u1", "cal:u1:built", { mode: "move", toCalendarId: "cal:u1" });
	assert.equal(sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = 'cal:u1:built'").get(), undefined);
	const defaultGuard = (await app.createCalendar(db, "u1", { name: "DefaultGuard" })).calendar.id;
	await app.setDefaultCalendar(db, "u1", defaultGuard);
	await db.batch(app.finalDeleteCalendarStatements(db, "u1", { id: defaultGuard, isBase: false }));
	assert.ok(sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(defaultGuard), "the default calendar is kept by the final batch");
	await app.setDefaultCalendar(db, "u1", "cal:u1");
	await db.batch(app.finalDeleteCalendarStatements(db, "u1", { id: defaultGuard, isBase: false }));
	assert.equal(sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(defaultGuard), undefined);

	// Single-event move updates master and override rows; the tombstone carries the old name.
	const moveWork = (await app.createCalendar(db, "u1", { name: "MoveWork" })).calendar.id;
	await app.insertCalendarEvent(db, "u1", eventInput("mv-master", { calendarId: moveWork }));
	await app.insertCalendarEvent(db, "u1", eventInput("mv-override", { davObjectId: "mv-master", recurrenceId: new Date("2030-01-08T10:00:00Z") }));
	await db.batch(app.moveCalendarEventStatements(db, "u1", "mv-master", null));
	const movedRows = sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE id = 'mv-master' OR dav_object_id = 'mv-master'").all();
	assert.equal(movedRows.length, 2);
	assert.ok(movedRows.every((row) => row.calendar_id === null));
	const sync = await app.ensureSyncState(env, "cal:u1");
	const token = app.formatSyncToken("https://mail.example.test", "cal:u1", sync.epoch, 0);
	const beforeTombstone = await app.readAreaState(env, "calendars", "u1");
	await db.batch([app.calendarMoveTombstoneStatement(db, "u1", "old.ics")]);
	const stream = await app.changesSince(env, "cal:u1", token);
	const tombstone = stream === "invalid" ? null : stream.changes.find((change) => change.objectKey === "dav~old.ics");
	assert.deepEqual(tombstone, { objectKey: "dav~old.ics", type: "destroyed", name: "old.ics" });
	const objectChanges = await app.areaChangesSince(env, "calendars", "u1", beforeTombstone.state, 100, { kind: "object" });
	assert.ok(objectChanges !== "cannotCalculateChanges" && !objectChanges.destroyed.includes("dav~old.ics") && !objectChanges.created.includes("dav~old.ics"));
});

test("booking uses in_availability in the slot checker and in the atomic conflict count", async (t) => {
	const { env, sqlite, db } = await fixture(t);
	const work = (await app.createCalendar(db, "u1", { name: "Work" })).calendar.id;
	await app.insertCalendarEvent(db, "u1", eventInput("busy-work", { calendarId: work }));
	const start = "2030-01-07T10:30:00.000Z";
	const end = "2030-01-07T11:30:00.000Z";
	const booking = { hostIds: ["u1"], name: "Intro", location: "", color: "#2563eb", timeZone: "UTC" };
	// Available calendar blocks in both places.
	assert.equal((await app.hostBusyChecker(env, ["u1"], new Date(start), new Date(end)))(new Date(start), new Date(end)), true);
	assert.equal(await app.createBookedCalendarEvents(env, booking, "Guest", "g@example.test", start, end), false);
	// Mark Work as excluded from availability: neither place counts it as busy.
	await app.updateCalendar(db, "u1", work, { inAvailability: false });
	assert.equal((await app.hostBusyChecker(env, ["u1"], new Date(start), new Date(end)))(new Date(start), new Date(end)), false);
	const uid = await app.createBookedCalendarEventsWithUid(env, booking, "Guest", "g@example.test", start, end);
	assert.ok(uid);
	const booked = sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE uid = ?").get(uid);
	assert.deepEqual(booked, { calendar_id: null, use_calendar_color: 0 }, "bookings go to the default calendar and keep the booking type's colour");
	// Make Work the default and available again: it blocks overlapping slots and new bookings go there.
	await app.cancelBookedCalendarEvents(env, booking, "Guest", start, end);
	await app.setDefaultCalendar(db, "u1", work);
	await app.updateCalendar(db, "u1", work, { inAvailability: true });
	assert.equal(await app.createBookedCalendarEvents(env, booking, "Guest", "g@example.test", start, end), false);
	const laterStart = "2030-01-07T12:00:00.000Z";
	const laterEnd = "2030-01-07T13:00:00.000Z";
	const laterUid = await app.createBookedCalendarEventsWithUid(env, booking, "Guest", "g@example.test", laterStart, laterEnd);
	assert.ok(laterUid);
	const inDefault = sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE uid = ?").get(laterUid);
	assert.deepEqual(inDefault, { calendar_id: work, use_calendar_color: 0 });
});
