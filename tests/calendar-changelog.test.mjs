import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("calendar-changelog", `
	export { upsertEventOverride, deleteEventOverride, registerInboundInvite, inviteEventId } from "./src/lib/calendar/invite-store.ts";
	export { shiftOverrides } from "./extensions/plugin-app-calendar/src/system/lib/calendar/series-rows.ts";
	export { createBookedCalendarEventsWithUid, cancelBookedCalendarEvents } from "./extensions/plugin-app-calendar/src/system/lib/calendar/booking-service.ts";
	export { importCalendarGroups } from "./extensions/plugin-app-calendar/src/system/lib/calendar/import-store.ts";
	export { runCalendarTool } from "./extensions/plugin-app-calendar/src/tools/calendar-tools.ts";
	export { runCalendarReminders } from "./extensions/plugin-app-calendar/src/system/lib/calendar/reminders.ts";
	export { transferCalendarData } from "./src/lib/accounts/app-cleanup.ts";
	export { areaChangesSince, readAreaState } from "./src/lib/jmap/changes.ts";
	export { runDavChangeRetention } from "./src/lib/dav/changes.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { PATCH as timeZonePatch } from "./src/app/api/settings/time-zone/route.ts";
	export { POST as eventsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/route.ts";
	export { PATCH as eventPatch, DELETE as eventDelete } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export const getEnv = () => globalThis.__changelogEnv;",
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__changelogEnv;",
		"@/lib/auth/cookies": "export const getCurrentUser = async () => globalThis.__changelogUser;",
		"@/lib/auth/origin": "export const hasValidSessionMutationOrigin = () => true;",
		"@mailflare/plugin-sdk/host/lib/calendar/api-auth": `
			export const authorizeCalendarRequest = async () => ({ user: globalThis.__changelogUser, key: null, error: null });
			export const calendarKeyCanSendInvitations = () => true;
			export const calendarAccessError = () => null;
		`,
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/push/server": "export const sendPushContent = async (...args) => { (globalThis.__changelogPushes ??= []).push(args); };",
		"@mailflare/plugin-sdk/host/lib/email/send": "export const sendEmail = async () => { throw new Error('mail was not expected'); };",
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

const ORIGIN = "https://mail.example.test";
const CAL = "/dav/calendars/u1/default/";
const USER_SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'other@example.test', 'h', 'Other', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
`;
const appMigration = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function upgrade(sqlite) {
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) for (const statement of appMigration(name)) sqlite.exec(statement);
}
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const requestIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR");
const replyIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR");

async function newSchemaDb(t, seed = USER_SEED) {
	const created = await newDatabase(t, "");
	upgrade(created.sqlite);
	if (seed) created.sqlite.exec(seed);
	created.env.BUCKET = memoryBucket();
	created.bucket = created.env.BUCKET;
	globalThis.__changelogEnv = created.env;
	globalThis.__changelogUser = { id: "u1", email: "owner@example.test", name: "Owner", role: "user", calendarEnabled: true, timeZone: "Europe/Berlin" };
	globalThis.__changelogPushes = [];
	t.after(() => { delete globalThis.__changelogEnv; delete globalThis.__changelogUser; delete globalThis.__changelogPushes; });
	return created;
}

const changes = (sqlite) => sqlite.prepare("SELECT collection_id AS c, object_key AS k, change_type AS t FROM dav_changes ORDER BY rowid").all();
const clearChanges = (sqlite) => sqlite.exec("DELETE FROM dav_changes");
const state = async (env) => (await app.readAreaState(env, "calendars", "u1")).state;
async function deliverInvite(env, { messageId, sender, text }) {
	const content = new TextEncoder().encode(text).buffer;
	await app.registerInboundInvite(env, { userId: "u1", mailboxId: "mb1", messageId, senderAddress: sender, dmarc: "pass", attachments: [{ filename: "invite.ics", type: "text/calendar", content }] });
}

test("the timezone setting freezes legacy series with updated_at and logs both the event and the calendar collection", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	sqlite.exec(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, repeat, repeat_days, time_zone, created_at, updated_at) VALUES ('legacy', 'u1', 'Daily', 1000, 2000, 'daily', '[]', NULL, 1, 1)`);
	clearChanges(sqlite);
	const before = await state(env);
	const response = await app.timeZonePatch(new Request(`${ORIGIN}/api/settings/time-zone`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ timeZone: "America/New_York" }) }));
	assert.equal(response.status, 200, await response.clone().text());
	const event = sqlite.prepare("SELECT time_zone, updated_at FROM calendar_events WHERE id = 'legacy'").get();
	assert.equal(event.time_zone, "Europe/Berlin");
	assert.ok(event.updated_at > 1, "the frozen legacy series gets a new updated_at");
	assert.equal(sqlite.prepare("SELECT time_zone FROM users WHERE id = 'u1'").get().time_zone, "America/New_York");
	const rows = changes(sqlite);
	assert.ok(rows.some((row) => row.c === "cal:u1" && row.k === "legacy" && row.t === "updated"), "the event is logged");
	assert.ok(rows.some((row) => row.c === "cal:u1" && row.k === "cal:u1" && row.t === "updated"), "the collection is logged");
	const after = await app.readAreaState(env, "calendars", "u1");
	assert.notEqual(after.state, before);
	assert.ok(after.seq > (await app.readAreaState(env, "calendars", "u1")).floor);
});

test("account transfer updates updated_at in pages and moves the change log to the new account", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	sqlite.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 55) INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) SELECT 'tr_' || x, 'u1', 'E' || x, 1000, 2000, 1, 1 FROM n`);
	clearChanges(sqlite);
	await app.transferCalendarData(env, "u1", "u2");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE user_id = 'u2'").get().n, 55);
	assert.equal(sqlite.prepare("SELECT min(updated_at) AS v FROM calendar_events").get().v > 1, true);
	const rows = changes(sqlite);
	assert.equal(rows.filter((row) => row.c === "cal:u1" && row.t === "destroyed").length, 55);
	assert.equal(rows.filter((row) => row.c === "cal:u2" && row.t === "created").length, 55);
});

test("single-occurrence replies bump the master updated_at and log; repeating the same answer is a no-op", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, uid, organizer, created_at, updated_at)
		VALUES ('evt_series', 'u1', 'Series', 1793610000, 1793613600, 'UTC', 'daily', '[]', '["guest@example.com"]', 'series-uid@example.test', 'owner@example.test', 1, 1);
	`);
	clearChanges(sqlite);
	const reply = replyIcs([
		"UID:series-uid@example.test", "DTSTAMP:20200101T000000Z", "RECURRENCE-ID:20261103T090000Z", "DTSTART:20261103T090000Z", "SEQUENCE:0",
		"ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.com",
	]);
	await deliverInvite(env, { messageId: "r1", sender: "guest@example.com", text: reply });
	const response = sqlite.prepare("SELECT * FROM calendar_occurrence_responses").get();
	assert.equal(response.event_id, "evt_series");
	assert.equal(response.occurrence_ms, Date.parse("2026-11-03T09:00:00Z"));
	const master = sqlite.prepare("SELECT updated_at, participants FROM calendar_events WHERE id = 'evt_series'").get();
	assert.ok(master.updated_at > 1);
	const participants = Object.values(JSON.parse(master.participants));
	const guest = participants.find((participant) => participant.email === "guest@example.com");
	assert.equal(guest.scheduleSequence, 0);
	assert.ok(guest.scheduleUpdated);
	const loggedOccurrence = changes(sqlite);
	assert.ok(loggedOccurrence.some((change) => change.c === "cal:u1" && change.k === "evt_series" && change.t === "updated"));
	assert.ok(loggedOccurrence.some((change) => change.c === "cal:u1" && change.k.startsWith("ntf_") && change.t === "created"));
	assert.ok(loggedOccurrence.every((change) => change.c === "cal:u1"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = 'evt_series'").run();
	clearChanges(sqlite);
	await deliverInvite(env, { messageId: "r2", sender: "guest@example.com", text: reply });
	assert.equal(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = 'evt_series'").get().updated_at, 1);
	assert.deepEqual(changes(sqlite), []);
});

test("whole-series replies bump updated_at and log; repeating them is a no-op", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, uid, organizer, created_at, updated_at)
		VALUES ('evt_rsvp', 'u1', 'Series', 1793610000, 1793613600, 'UTC', 'none', '[]', '["guest@example.com"]', 'rsvp-uid@example.test', 'owner@example.test', 1, 1);
	`);
	clearChanges(sqlite);
	const reply = replyIcs([
		"UID:rsvp-uid@example.test", "DTSTAMP:20200101T000000Z", "DTSTART:20261102T090000Z", "SEQUENCE:0",
		"ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=TENTATIVE:mailto:guest@example.com",
	]);
	await deliverInvite(env, { messageId: "w1", sender: "guest@example.com", text: reply });
	const row = sqlite.prepare("SELECT attendee_responses, updated_at, participants FROM calendar_events WHERE id = 'evt_rsvp'").get();
	assert.deepEqual(JSON.parse(row.attendee_responses), { "guest@example.com": "tentative" });
	assert.ok(row.updated_at > 1);
	const guest = Object.values(JSON.parse(row.participants)).find((participant) => participant.email === "guest@example.com");
	assert.equal(guest.scheduleSequence, 0);
	const loggedWholeSeries = changes(sqlite);
	assert.ok(loggedWholeSeries.some((change) => change.c === "cal:u1" && change.k === "evt_rsvp" && change.t === "updated"));
	assert.ok(loggedWholeSeries.some((change) => change.c === "cal:u1" && change.k.startsWith("ntf_") && change.t === "created"));
	assert.ok(loggedWholeSeries.every((change) => change.c === "cal:u1"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = 'evt_rsvp'").run();
	clearChanges(sqlite);
	await deliverInvite(env, { messageId: "w2", sender: "guest@example.com", text: reply });
	assert.equal(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = 'evt_rsvp'").get().updated_at, 1);
	assert.deepEqual(changes(sqlite), []);
});

test("shiftOverrides updates override and master updated_at and logs the change", async (t) => {
	const { sqlite, db } = await newSchemaDb(t);
	sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, uid, dav_object_id, created_at, updated_at)
		VALUES ('dav_m', 'u1', 'Master', 1793610000, 1793613600, 'UTC', 'daily', '[]', 'dav-m@example.test', 'dav_m', 1, 1);
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, uid, dav_object_id, recurrence_id, created_at, updated_at)
		VALUES ('dav_o', 'u1', 'Moved', 1793700000, 1793703600, 'UTC', 'none', '[]', NULL, 'dav_m', 1793696400, 1, 1);
	`);
	clearChanges(sqlite);
	await app.shiftOverrides(db, "u1", "dav_m", (at) => new Date(at.getTime() + 3_600_000));
	const override = sqlite.prepare("SELECT recurrence_id, updated_at FROM calendar_events WHERE id = 'dav_o'").get();
	assert.equal(override.recurrence_id, 1793696400 + 3600);
	assert.ok(override.updated_at > 1);
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = 'dav_m'").get().updated_at > 1);
	const rows = changes(sqlite);
	assert.ok(rows.some((row) => row.c === "cal:u1" && row.k === "dav_m" && row.t === "updated"), "the master resource logs the moved override");
});

test("override helpers bump the master updated_at and the trigger logs the parent", async (t) => {
	const { sqlite, db } = await newSchemaDb(t);
	sqlite.exec(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, uid, created_at, updated_at) VALUES ('ovr_master', 'u1', 'M', 1793610000, 1793613600, 'UTC', 'daily', '[]', 'ovr@example.test', 1, 1)`);
	clearChanges(sqlite);
	await app.upsertEventOverride(db, "ovr_master", { occurrenceMs: 1793696400, startsAt: new Date(1793700000 * 1000), endsAt: new Date(1793703600 * 1000) });
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = 'ovr_master'").get().updated_at > 1);
	assert.ok(changes(sqlite).some((row) => row.c === "cal:u1" && row.k === "ovr_master" && row.t === "updated"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = 'ovr_master'").run();
	clearChanges(sqlite);
	await app.deleteEventOverride(db, "ovr_master", 1793696400);
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = 'ovr_master'").get().updated_at > 1);
	assert.ok(changes(sqlite).some((row) => row.c === "cal:u1" && row.k === "ovr_master" && row.t === "updated"));
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides").get().n, 0);
});

test("booking inserts and cancels write uid/organizer, bump updated_at and log created/destroyed", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const booking = { hostIds: ["u1", "u2"], name: "Intro", location: "", color: "#2563eb", timeZone: "UTC" };
	const start = "2030-01-07T10:00:00.000Z";
	const end = "2030-01-07T11:00:00.000Z";
	clearChanges(sqlite);
	const uid = await app.createBookedCalendarEventsWithUid(env, booking, "Guest", "guest@example.net", start, end);
	assert.ok(typeof uid === "string" && uid.endsWith("@mailflare"));
	const rows = sqlite.prepare("SELECT * FROM calendar_events ORDER BY user_id").all();
	assert.equal(rows.length, 2);
	for (const row of rows) {
		assert.equal(row.uid, uid);
		assert.equal(row.free_busy_status, "busy");
		assert.ok(row.organizer.endsWith("@example.test"));
		assert.ok(row.updated_at > 1);
		assert.ok(row.participants.includes("guest@example.net"));
	}
	const created = changes(sqlite);
	assert.equal(created.length, 2);
	assert.ok(created.every((row) => row.t === "created"));
	clearChanges(sqlite);
	await app.cancelBookedCalendarEvents(env, booking, "Guest", start, end);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0);
	const destroyed = changes(sqlite);
	assert.equal(destroyed.length, 2);
	assert.ok(destroyed.every((row) => row.t === "destroyed"));
});

test("DAV PUT and DELETE bump updated_at and log created/updated/destroyed", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	const key = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(key.prefix, key.hash, key.sha256);
	const basic = `Basic ${Buffer.from(`owner@example.test:${key.fullKey}`).toString("base64")}`;
	const davEnv = { ...env, MAILFLARE_RUNTIME: undefined };
	const put = (body, headers = {}) => app.handleDavRequest(new Request(`${ORIGIN}${CAL}first.ics`, { method: "PUT", body, headers: { Authorization: basic, "Content-Type": "text/calendar", ...headers } }), davEnv);
	const body = (summary) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:dav-log@example.test", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", `SUMMARY:${summary}`, "END:VEVENT", "END:VCALENDAR");
	clearChanges(sqlite);
	const created = await put(body("One"), { "If-None-Match": "*" });
	assert.equal(created.status, 201, await created.text());
	const row = sqlite.prepare("SELECT id, updated_at FROM calendar_events").get();
	assert.ok(row.updated_at > 1);
	assert.deepEqual(changes(sqlite).filter((change) => change.k === row.id && change.t === "created").length, 1);
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(row.id);
	clearChanges(sqlite);
	const get = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}first.ics`, { headers: { Authorization: basic } }), davEnv);
	const etag = get.headers.get("etag");
	const replaced = await put(body("Two"), { "If-Match": etag });
	assert.ok(replaced.status === 204 || replaced.status === 201, await replaced.text());
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(row.id).updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === row.id && change.t === "updated"));
	clearChanges(sqlite);
	const after = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}first.ics`, { headers: { Authorization: basic } }), davEnv);
	const deleted = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}first.ics`, { method: "DELETE", headers: { Authorization: basic, "If-Match": after.headers.get("etag") } }), davEnv);
	assert.equal(deleted.status, 204, await deleted.text());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0);
	assert.ok(changes(sqlite).some((change) => change.k === row.id && change.t === "destroyed"));
});

test("web POST, PATCH and DELETE bump updated_at and log; the shared state moves", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const before = await state(env);
	const created = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Web event", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", repeat: "none" }) }));
	assert.equal(created.status, 200, await created.clone().text());
	const { event } = await created.json();
	const row = sqlite.prepare("SELECT id, uid, updated_at FROM calendar_events WHERE id = ?").get(event.id);
	assert.equal(row.uid, `${event.id}@mailflare`);
	assert.ok(row.updated_at > 1);
	assert.ok((await state(env)) !== before);
	assert.ok(changes(sqlite).some((change) => change.k === event.id && change.t === "created"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(event.id);
	clearChanges(sqlite);
	const updated = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${event.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Changed", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z" }) }), { params: Promise.resolve({ eventId: event.id }) });
	assert.equal(updated.status, 200, await updated.clone().text());
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(event.id).updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === event.id && change.t === "updated"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(event.id);
	clearChanges(sqlite);
	const deleted = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${event.id}`, { method: "DELETE" }), { params: Promise.resolve({ eventId: event.id }) });
	assert.equal(deleted.status, 200, await deleted.clone().text());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE id = ?").get(event.id).n, 0);
	assert.ok(changes(sqlite).some((change) => change.k === event.id && change.t === "destroyed"));
});

test("agent tools create, update and delete bump updated_at and log", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const context = { env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "UTC" }, confirmed: true, origin: "auto" };
	clearChanges(sqlite);
	const created = await app.runCalendarTool(context, "create_event", { title: "Tool event", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z" });
	const id = created.eventId;
	const row = sqlite.prepare("SELECT uid, updated_at FROM calendar_events WHERE id = ?").get(id);
	assert.equal(row.uid, `${id}@mailflare`);
	assert.ok(row.updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === id && change.t === "created"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(id);
	clearChanges(sqlite);
	await app.runCalendarTool(context, "update_events", { updates: [{ eventId: id, title: "Tool changed" }] });
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(id).updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === id && change.t === "updated"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(id);
	clearChanges(sqlite);
	await app.runCalendarTool(context, "delete_events", { eventIds: [id] });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE id = ?").get(id).n, 0);
	assert.ok(changes(sqlite).some((change) => change.k === id && change.t === "destroyed"));
});

test("imports and invitations bump updated_at and log; duplicates do nothing", async (t) => {
	const { env, sqlite, db } = await newSchemaDb(t);
	const group = ["BEGIN:VEVENT", "UID:ch-import@example.test", "DTSTART:20300107T090000Z", "DTEND:20300107T100000Z", "SUMMARY:Imported", "END:VEVENT"].join("\r\n");
	clearChanges(sqlite);
	const input = { userId: "u1", userZone: "UTC", ownAddresses: ["owner@example.test"], color: "#16a34a", reminders: true, skipDeclined: true, groups: [group] };
	const first = await app.importCalendarGroups(db, input);
	assert.deepEqual([first.imported, first.skipped], [1, 0]);
	let row = sqlite.prepare("SELECT id, uid, updated_at FROM calendar_events WHERE uid = 'ch-import@example.test'").get();
	assert.ok(row.updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === row.id && change.t === "created"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(row.id);
	clearChanges(sqlite);
	const again = await app.importCalendarGroups(db, input);
	assert.deepEqual([again.imported, again.skipped], [0, 1]);
	assert.equal(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(row.id).updated_at, 1);
	assert.deepEqual(changes(sqlite), []);
	const request = (seq, stamp, summary) => requestIcs(["UID:ch-invite@example.test", `DTSTAMP:${stamp}`, "DTSTART:20300107T090000Z", "DTEND:20300107T100000Z", `SEQUENCE:${seq}`, `SUMMARY:${summary}`, "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]);
	await deliverInvite(env, { messageId: "i1", sender: "org@example.test", text: request(0, "20261231T100000Z", "First") });
	const inviteId = await app.inviteEventId("u1", "ch-invite@example.test");
	const invited = sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(inviteId);
	assert.ok(invited.updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === inviteId && change.t === "created"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(inviteId);
	clearChanges(sqlite);
	await deliverInvite(env, { messageId: "i2", sender: "org@example.test", text: request(1, "20261231T110000Z", "Second") });
	assert.ok(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(inviteId).updated_at > 1);
	assert.ok(changes(sqlite).some((change) => change.k === inviteId && change.t === "updated"));
	sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(inviteId);
	clearChanges(sqlite);
	await deliverInvite(env, { messageId: "i3", sender: "org@example.test", text: request(1, "20261231T110000Z", "Second") });
	assert.equal(sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(inviteId).updated_at, 1);
	assert.deepEqual(changes(sqlite), []);
});

test("the reminder cron marks last_reminded_start without bumping updated_at or the change log", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const now = new Date("2030-01-07T10:00:00.000Z");
	const startsAt = new Date(now.getTime() + 5 * 60_000);
	const endsAt = new Date(startsAt.getTime() + 3_600_000);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, reminder_minutes, uid, created_at, updated_at) VALUES ('rem', 'u1', 'Reminder', ?, ?, 'UTC', 'none', '[]', 10, 'rem@example.test', 1, 1)").run(Math.floor(startsAt.getTime() / 1000), Math.floor(endsAt.getTime() / 1000));
	clearChanges(sqlite);
	globalThis.__changelogPushes = [];
	await app.runCalendarReminders(env, now);
	assert.equal(globalThis.__changelogPushes.length, 1);
	const row = sqlite.prepare("SELECT last_reminded_start, updated_at FROM calendar_events WHERE id = 'rem'").get();
	assert.equal(row.last_reminded_start, Math.floor(startsAt.getTime() / 1000));
	assert.equal(row.updated_at, 1);
	assert.deepEqual(changes(sqlite), []);
});

test("30-day retention prunes old rows and makes an older state answer cannotCalculateChanges", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const oldState = await state(env);
	sqlite.exec(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES ('prune', 'u1', 'Old', 1000, 2000, 1, 1)`);
	sqlite.exec("UPDATE dav_changes SET created_at = 1 WHERE object_key = 'prune'");
	sqlite.prepare("UPDATE calendar_events SET title = 'New' WHERE id = 'prune'").run();
	const beforeChanges = await app.areaChangesSince(env, "calendars", "u1", oldState, 500, { kind: "object" });
	assert.notEqual(beforeChanges, "cannotCalculateChanges");
	const pruned = await app.runDavChangeRetention(env, new Date());
	assert.ok(pruned >= 1);
	assert.equal(await app.areaChangesSince(env, "calendars", "u1", oldState, 500, { kind: "object" }), "cannotCalculateChanges");
	const fresh = await app.readAreaState(env, "calendars", "u1");
	const result = await app.areaChangesSince(env, "calendars", "u1", fresh.state, 500, { kind: "object" });
	assert.notEqual(result, "cannotCalculateChanges");
});
