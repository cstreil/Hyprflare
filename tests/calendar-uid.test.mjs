import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("calendar-uid", `
	export { backfillCalendarUids, calendarSchemaReady, calendarEventUid, buildParticipantsJson, calendarRowsHash, inviteEventId } from "./src/lib/calendar/uid.ts";
	export { insertCalendarEvent, updateCalendarEvent, CalendarUidConflictError } from "./src/lib/calendar/write-service.ts";
	export { registerInboundInvite, findEventByUid } from "./src/lib/calendar/invite-store.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword, generateApiKey } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { rowsHash } from "./extensions/plugin-app-calendar/src/dav/calendar-merge.ts";
	export { importCalendarGroups } from "./extensions/plugin-app-calendar/src/system/lib/calendar/import-store.ts";
	export { GET as feedGet } from "./extensions/plugin-app-calendar/src/routes/calendar/feed/route.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__calendarEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	},
});

const ORIGIN = "https://mail.example.test";
const CAL = "/dav/calendars/u1/default/";
const appMigration = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function upgrade(sqlite) {
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) for (const statement of appMigration(name)) sqlite.exec(statement);
}
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const requestIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR");
const replyIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR");
const USER_SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'other@example.test', 'h', 'Other', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
	UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default';
`;

async function newSchemaDb(t, seed = USER_SEED) {
	const created = await newDatabase(t, "");
	upgrade(created.sqlite);
	if (seed) created.sqlite.exec(seed);
	created.env.BUCKET = memoryBucket();
	globalThis.__calendarEnv = created.env;
	t.after(() => { delete globalThis.__calendarEnv; });
	return { ...created, bucket: created.env.BUCKET };
}

async function deliverInvite(env, { user = "u1", mailbox = "mb1", messageId, sender, text, dmarc = "pass" }) {
	const content = new TextEncoder().encode(text).buffer;
	await app.registerInboundInvite(env, { userId: user, mailboxId: mailbox, messageId, senderAddress: sender, dmarc, attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content }] });
}

test("new inbound invitations store the original uid, raw body and participants on the new schema", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const invite = requestIcs([
		"UID:orig-invite@example.test", "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Review",
		"ORGANIZER;CN=Organizer:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test",
	]);
	await deliverInvite(env, { messageId: "msg-new", sender: "organizer@example.test", text: invite });
	const event = sqlite.prepare("SELECT * FROM calendar_events").get();
	const expectedId = await app.inviteEventId("u1", "orig-invite@example.test");
	assert.equal(event.id, expectedId);
	assert.equal(event.uid, "orig-invite@example.test");
	assert.equal(event.organizer, "organizer@example.test");
	assert.equal(event.invite_dtstamp, Math.floor(Date.parse("2026-12-31T09:00:00Z") / 1000));
	assert.equal(event.invite_message_id, "msg-new");
	const participants = JSON.parse(event.participants);
	assert.ok(Object.values(participants).some((entry) => entry.calendarAddress === "mailto:organizer@example.test" && entry.isOwner === true));
	assert.ok(Object.values(participants).some((entry) => entry.calendarAddress === "mailto:owner@example.test" && entry.participationStatus === "needs-action"));
	const object = sqlite.prepare("SELECT * FROM dav_calendar_objects WHERE id = ?").get(expectedId);
	assert.equal(object.uid, "orig-invite@example.test");
	assert.equal(object.name, `${expectedId}.ics`);
	assert.equal(object.body, invite);
	assert.ok(object.rows_hash);
	const logged = sqlite.prepare("SELECT object_key AS k, change_type AS t FROM dav_changes WHERE collection_id = 'cal:u1'").all();
	assert.deepEqual(logged.filter((row) => !row.k.startsWith("ntf_")), [{ k: expectedId, t: "created" }]);
	assert.ok(logged.some((row) => row.k.startsWith("ntf_") && row.t === "created"));
});

test("pre-migration inbound invitations keep working; the raw body lets the backfill recover the original uid", async (t) => {
	const created = await newDatabase(t, USER_SEED);
	created.env.BUCKET = memoryBucket();
	const invite = requestIcs(["UID:pre-migration@example.test", "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Old", "ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test"]);
	await deliverInvite(created.env, { messageId: "msg-old", sender: "organizer@example.test", text: invite });
	const eventId = await app.inviteEventId("u1", "pre-migration@example.test");
	assert.equal(created.sqlite.prepare("SELECT invite_message_id FROM calendar_events WHERE id = ?").get(eventId).invite_message_id, "msg-old");
	assert.equal(created.sqlite.prepare("SELECT uid FROM dav_calendar_objects WHERE id = ?").get(eventId).uid, "pre-migration@example.test");
	upgrade(created.sqlite);
	const result = await app.backfillCalendarUids(created.env);
	assert.deepEqual([result.scanned, result.updated], [1, 1]);
	const row = created.sqlite.prepare("SELECT uid, organizer, participants FROM calendar_events WHERE id = ?").get(eventId);
	assert.equal(row.uid, "pre-migration@example.test");
	assert.equal(row.organizer, "organizer@example.test");
	assert.ok(row.participants.includes("mailto:owner@example.test"));
});

test("the uid backfill fills every legacy group, pages, skips override rows and is idempotent", async (t) => {
	const inviteText = requestIcs(["UID:legacy-invite@example.test", "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Legacy invite", "ORGANIZER;CN=Org:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]);
	const inviteBytes = new TextEncoder().encode(inviteText);
	const seed = `${USER_SEED}
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, dav_object_id) VALUES ('dav_master', 'u1', 'DAV', 1000, 2000, 1, 1, 'dav_master');
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, dav_object_id, recurrence_id) VALUES ('dav_override', 'u1', 'Override', 1000, 2000, 1, 1, 'dav_master', 1500);
		INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, body, rows_hash, size, created_at, updated_at) VALUES ('dav_master', 'u1', 'cal:u1', 'dav_master.ics', 'orig-dav', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', NULL, 26, 1, 1);
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, attendees) VALUES ('evt_native', 'u1', 'Native', 1000, 2000, 1, 1, '["guest@example.test"]');
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, attendees, invite_message_id, invite_sender, response_status) VALUES ('inv_readable', 'u1', 'Invite', 1000, 2000, 1, 1, '["org@example.test","owner@example.test"]', 'msg-inv', 'org@example.test', 'needs-action');
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, invite_message_id, invite_sender, response_status) VALUES ('inv_unreadable', 'u1', 'No mail', 1000, 2000, 1, 1, 'msg-missing', 'org@example.test', 'needs-action');
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES ('ics_legacy', 'u1', 'Imported', 1000, 2000, 1, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, thread_id, created_at) VALUES ('msg-inv', 'u1', 'mb1', 'inbound', '<inv@example.test>', 'org@example.test', 'owner@example.test', 'Invite', 'received', 1, 'thr', 1);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('att-inv', 'msg-inv', 'invite.ics', 'text/calendar', ${inviteBytes.byteLength}, 'attachment', 'attachments/msg-inv/inv.ics', 1);
	`;
	const { env, sqlite, bucket } = await (async () => {
		const created = await newDatabase(t, seed);
		created.env.BUCKET = memoryBucket();
		await created.env.BUCKET.put("attachments/msg-inv/inv.ics", inviteBytes);
		return { ...created, bucket: created.env.BUCKET };
	})();
	upgrade(sqlite);
	const pages = [];
	for (let index = 0; index < 10; index++) {
		const result = await app.backfillCalendarUids(env, { pageSize: 2, now: new Date("2026-12-31T12:00:00Z") });
		pages.push(result);
		if (result.done) break;
	}
	assert.deepEqual(pages.map((page) => [page.scanned, page.updated, page.done]), [[2, 2, false], [2, 2, false], [1, 1, true]]);
	const rows = Object.fromEntries(sqlite.prepare("SELECT id, uid, organizer, participants, updated_at FROM calendar_events").all().map((row) => [row.id, row]));
	assert.equal(rows.dav_master.uid, "orig-dav");
	assert.equal(rows.dav_override.uid, null);
	assert.equal(rows.evt_native.uid, "evt_native@mailflare");
	assert.equal(rows.inv_readable.uid, "legacy-invite@example.test");
	assert.equal(rows.inv_readable.organizer, "org@example.test");
	assert.ok(rows.inv_readable.participants.includes("mailto:owner@example.test"));
	assert.equal(rows.inv_unreadable.uid, "inv_unreadable@mailflare");
	assert.equal(rows.ics_legacy.uid, "ics_legacy@mailflare");
	for (const id of ["dav_master", "evt_native", "inv_readable", "inv_unreadable", "ics_legacy"]) assert.equal(rows[id].updated_at, Math.floor(Date.parse("2026-12-31T12:00:00Z") / 1000), id);
	assert.equal(rows.dav_override.updated_at, 1);
	const recovered = sqlite.prepare("SELECT uid, body FROM dav_calendar_objects WHERE id = 'inv_readable'").get();
	assert.equal(recovered.uid, "legacy-invite@example.test");
	assert.equal(recovered.body, inviteText);
	const logBefore = sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n;
	const again = await app.backfillCalendarUids(env, { pageSize: 2, now: new Date("2026-12-31T13:00:00Z") });
	assert.deepEqual(again, { scanned: 0, updated: 0, done: true });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n, logBefore, "a finished backfill writes nothing");
});

test("the shared writer checks uid duplicates, keeps override uids null and syncs participants", async (t) => {
	const { sqlite, db } = await newSchemaDb(t);
	assert.equal(await app.calendarSchemaReady(db), true);
	const first = await app.insertCalendarEvent(db, "u1", { id: "evt_a", title: "A", startsAt: new Date(1000), endsAt: new Date(2000), uid: "shared-uid" });
	assert.equal(first.uid, "shared-uid");
	const second = await app.insertCalendarEvent(db, "u2", { id: "evt_b", title: "B", startsAt: new Date(1000), endsAt: new Date(2000), uid: "shared-uid" });
	assert.equal(second.uid, "shared-uid", "the unique uid is per user");
	await assert.rejects(() => app.insertCalendarEvent(db, "u1", { id: "evt_c", title: "C", startsAt: new Date(1000), endsAt: new Date(2000), uid: "shared-uid" }), (error) => error instanceof app.CalendarUidConflictError && error.existingId === "evt_a");
	await assert.rejects(() => app.updateCalendarEvent(db, { id: "evt_c", userId: "u1" }, { uid: "shared-uid" }, { existing: null }), (error) => error instanceof app.CalendarUidConflictError && error.existingId === "evt_a");
	assert.throws(() => sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, uid) VALUES ('evt_d', 'u1', 'D', 1, 2, 1, 1, 'shared-uid')").run(), /UNIQUE/);
	await app.insertCalendarEvent(db, "u1", { id: "evt_override_1", title: "O1", startsAt: new Date(1000), endsAt: new Date(2000), uid: "ignored", davObjectId: "evt_a", recurrenceId: new Date(1000) });
	const override = sqlite.prepare("SELECT uid FROM calendar_events WHERE id = 'evt_override_1'").get();
	assert.equal(override.uid, null);
	await app.insertCalendarEvent(db, "u1", { id: "evt_web", title: "Web", startsAt: new Date(1000), endsAt: new Date(2000), attendees: '["guest@example.test"]' });
	const web = sqlite.prepare("SELECT uid, participants FROM calendar_events WHERE id = 'evt_web'").get();
	assert.equal(web.uid, "evt_web@mailflare");
	assert.ok(JSON.parse(web.participants).p1.calendarAddress === "mailto:guest@example.test");
	await app.updateCalendarEvent(db, { id: "evt_web", userId: "u1" }, { attendees: '["one@example.test","two@example.test"]', attendeeResponses: '{"one@example.test":"accepted"}' }, { existing: null });
	const updated = sqlite.prepare("SELECT attendees, attendee_responses, participants FROM calendar_events WHERE id = 'evt_web'").get();
	assert.deepEqual(JSON.parse(updated.attendees), ["one@example.test", "two@example.test"]);
	const map = Object.values(JSON.parse(updated.participants));
	assert.ok(map.some((entry) => entry.calendarAddress === "mailto:one@example.test" && entry.participationStatus === "accepted"));
	assert.ok(map.some((entry) => entry.calendarAddress === "mailto:two@example.test" && entry.participationStatus === "needs-action"));
	await app.updateCalendarEvent(db, { id: "evt_web", userId: "u1" }, { participants: JSON.stringify({ p1: { "@type": "Participant", calendarAddress: "mailto:three@example.test", email: "three@example.test", participationStatus: "tentative" }, p2: { "@type": "Participant", calendarAddress: "mailto:four@example.test", email: "four@example.test" } }) }, { existing: null });
	const synced = sqlite.prepare("SELECT attendees, attendee_responses FROM calendar_events WHERE id = 'evt_web'").get();
	assert.deepEqual(JSON.parse(synced.attendees), ["three@example.test", "four@example.test"]);
	assert.deepEqual(JSON.parse(synced.attendee_responses), { "three@example.test": "tentative" });
});

test("DAV PUT stores and serves the original uid and refuses a duplicate uid with 403 no-uid-conflict", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	const key = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(key.prefix, key.hash, key.sha256);
	const basic = `Basic ${Buffer.from(`owner@example.test:${key.fullKey}`).toString("base64")}`;
	const davEnv = { ...env, MAILFLARE_RUNTIME: undefined };
	const put = (name, body) => app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { method: "PUT", body, headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" } }), davEnv);
	const body = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:dav-uid-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:First", `ORGANIZER:mailto:owner@example.test`, "ATTENDEE:mailto:guest@example.test", "END:VEVENT", "END:VCALENDAR");
	const created = await put("first.ics", body);
	assert.equal(created.status, 201, await created.text());
	const row = sqlite.prepare("SELECT id, uid, organizer FROM calendar_events").get();
	assert.equal(row.uid, "dav-uid-1");
	assert.equal(row.organizer, "owner@example.test");
	assert.equal(sqlite.prepare("SELECT uid, body FROM dav_calendar_objects WHERE id = ?").get(row.id).uid, "dav-uid-1");
	assert.equal(sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(row.id).body, body);
	const fetched = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}first.ics`, { headers: { Authorization: basic } }), davEnv);
	assert.equal(fetched.status, 200);
	assert.match(await fetched.text(), /\r\nUID:dav-uid-1\r\n/);
	const second = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:dav-uid-1", "DTSTAMP:20261101T010000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Second", "END:VEVENT", "END:VCALENDAR");
	const duplicate = await put("second.ics", second);
	assert.equal(duplicate.status, 403);
	const xml = await duplicate.text();
	assert.match(xml, /no-uid-conflict/);
	assert.match(xml, /\/dav\/calendars\/u1\/default\/first\.ics/);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	const renamed = await put("first.ics", second.replace("SUMMARY:Second", "SUMMARY:Renamed").replace("UID:dav-uid-1", "UID:dav-uid-2"));
	assert.equal(renamed.status, 403, "a resource keeps its UID");
});

test("old replies with <id>@mailflare match owned events only and update the master", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, attendees, starts_at, ends_at, uid, organizer, created_at, updated_at) VALUES
			('evt_owned', 'u1', 'Owned', '["guest@example.com"]', 1000, 2000, 'orig-owned', 'owner@example.test', 1, 1),
			('evt_foreign', 'u1', 'Foreign', '["guest@example.com"]', 1000, 2000, 'orig-foreign', 'boss@example.test', 1, 1);
	`);
	const reply = (uid, partstat = "ACCEPTED") => replyIcs([
		`UID:${uid}`, "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "SEQUENCE:0", "SUMMARY:Planning",
		"ORGANIZER:mailto:owner@example.test", `ATTENDEE;PARTSTAT=${partstat}:mailto:guest@example.com`,
	]);
	await deliverInvite(env, { messageId: "m-owned", sender: "guest@example.com", text: reply("evt_owned@mailflare") });
	const owned = sqlite.prepare("SELECT attendee_responses, updated_at, participants FROM calendar_events WHERE id = 'evt_owned'").get();
	assert.deepEqual(JSON.parse(owned.attendee_responses), { "guest@example.com": "accepted" });
	assert.ok(owned.updated_at > 1);
	assert.ok(JSON.parse(owned.participants).p1 || Object.keys(JSON.parse(owned.participants)).length >= 1);
	assert.match(owned.participants, /"scheduleSequence":0/);
	const logAfterOwned = sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n;
	await deliverInvite(env, { messageId: "m-foreign", sender: "guest@example.com", text: reply("evt_foreign@mailflare") });
	const foreign = sqlite.prepare("SELECT attendee_responses, updated_at FROM calendar_events WHERE id = 'evt_foreign'").get();
	assert.equal(foreign.attendee_responses, null);
	assert.equal(foreign.updated_at, 1);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n, logAfterOwned);
	await deliverInvite(env, { messageId: "m-orig", sender: "guest@example.com", text: reply("orig-owned") });
	assert.deepEqual(JSON.parse(sqlite.prepare("SELECT attendee_responses FROM calendar_events WHERE id = 'evt_owned'").get().attendee_responses), { "guest@example.com": "accepted" });
});

test("mail dedupes by uid: repeated equal-sequence older DTSTAMP is a no-op and a newer revision updates the same row", async (t) => {
	const { env, sqlite } = await newSchemaDb(t);
	const request = (seq, stamp, title) => requestIcs([
		"UID:dedupe@example.test", `DTSTAMP:${stamp}`, "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", `SEQUENCE:${seq}`, `SUMMARY:${title}`,
		"ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test",
	]);
	await deliverInvite(env, { messageId: "d1", sender: "org@example.test", text: request(0, "20261231T100000Z", "One") });
	const created = sqlite.prepare("SELECT id, uid, updated_at FROM calendar_events").get();
	assert.equal(created.uid, "dedupe@example.test");
	const logAfterCreate = sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n;
	await deliverInvite(env, { messageId: "d2", sender: "org@example.test", text: request(0, "20261231T090000Z", "Old duplicate") });
	await deliverInvite(env, { messageId: "d3", sender: "org@example.test", text: request(0, "20261231T100000Z", "Same duplicate") });
	const unchanged = sqlite.prepare("SELECT title, updated_at, invite_sequence FROM calendar_events").get();
	assert.equal(unchanged.title, "One");
	assert.equal(unchanged.updated_at, created.updated_at);
	assert.equal(unchanged.invite_sequence, 0);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n, logAfterCreate);
	await deliverInvite(env, { messageId: "d4", sender: "org@example.test", text: request(0, "20261231T110000Z", "Newer stamp") });
	assert.equal(sqlite.prepare("SELECT title FROM calendar_events").get().title, "Newer stamp");
	await deliverInvite(env, { messageId: "d5", sender: "org@example.test", text: request(1, "20261231T120000Z", "Next sequence") });
	const rows = sqlite.prepare("SELECT id, title, uid, invite_sequence, invite_dtstamp FROM calendar_events").all();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, "Next sequence");
	assert.equal(rows[0].invite_sequence, 1);
	assert.equal(rows[0].uid, "dedupe@example.test");
	assert.equal(rows[0].invite_dtstamp, Math.floor(Date.parse("2026-12-31T12:00:00Z") / 1000));
});

test("imports store original uid, organizer/participants and raw body, and skip a uid already on the calendar", async (t) => {
	const { env, sqlite, db } = await newSchemaDb(t);
	const group = [
		"BEGIN:VEVENT", "UID:import-uid@example.test", "DTSTART:20261104T090000Z", "DTEND:20261104T100000Z", "RRULE:FREQ=DAILY;COUNT=3",
		"SUMMARY:Imported", "DESCRIPTION:Imported body", "ORGANIZER;CN=Boss:mailto:boss@example.test", "ATTENDEE:mailto:guest@example.test",
		"X-CUSTOM:keep me", "END:VEVENT",
		"BEGIN:VEVENT", "UID:import-uid@example.test", "RECURRENCE-ID:20261105T090000Z", "DTSTART:20261105T110000Z", "DTEND:20261105T120000Z", "SUMMARY:Moved", "END:VEVENT",
	].join("\r\n");
	const input = { userId: "u1", userZone: "UTC", ownAddresses: ["owner@example.test"], color: "#16a34a", reminders: true, skipDeclined: true, groups: [group] };
	const first = await app.importCalendarGroups(db, input);
	assert.deepEqual([first.imported, first.skipped, first.failed], [2, 0, 0]);
	const rows = sqlite.prepare("SELECT * FROM calendar_events ORDER BY recurrence_id IS NOT NULL, id").all().map((raw) => ({
		...Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value])),
		startsAt: new Date(raw.starts_at * 1000),
		endsAt: new Date(raw.ends_at * 1000),
		repeatUntil: raw.repeat_until == null ? null : new Date(raw.repeat_until * 1000),
		recurrenceId: raw.recurrence_id == null ? null : new Date(raw.recurrence_id * 1000),
		createdAt: new Date(raw.created_at * 1000),
		updatedAt: new Date(raw.updated_at * 1000),
		allDay: Boolean(raw.all_day),
		inviteDtstamp: raw.invite_dtstamp == null ? null : new Date(raw.invite_dtstamp * 1000),
	}));
	assert.equal(rows.length, 2);
	const master = rows.find((row) => row.recurrenceId === null);
	const override = rows.find((row) => row.recurrenceId !== null);
	assert.equal(master.uid, "import-uid@example.test");
	assert.equal(override.uid, null);
	assert.equal(master.organizer, "boss@example.test");
	assert.ok(master.participants.includes("mailto:guest@example.test"));
	const object = sqlite.prepare("SELECT uid, body, rows_hash FROM dav_calendar_objects WHERE id = ?").get(master.id);
	assert.equal(object.uid, "import-uid@example.test");
	assert.match(object.body, /UID:import-uid@example\.test/);
	assert.match(object.body, /X-CUSTOM:keep me/);
	assert.equal(object.rows_hash, await app.rowsHash(master, [override]));
	const logCount = sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n;
	const again = await app.importCalendarGroups(db, input);
	assert.deepEqual([again.imported, again.skipped], [0, 2]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n, logCount);
	await app.insertCalendarEvent(db, "u1", { id: "evt_existing_uid", title: "Already here", startsAt: new Date(1000), endsAt: new Date(2000), uid: "already@example.test" });
	const skipped = await app.importCalendarGroups(db, { ...input, groups: [group.replaceAll("import-uid@example.test", "already@example.test").replaceAll("Imported", "Ignored")] });
	assert.equal(skipped.imported, 0);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid = 'already@example.test'").get().n, 1);
});

test("the subscription feed uses the stored uid, folds DAV overrides and hides off-calendar events", async (t) => {
	const { env, sqlite, db } = await newSchemaDb(t);
	await app.insertCalendarEvent(db, "u1", { id: "evt_feed", title: "Feed event", repeat: "daily", startsAt: new Date("2026-11-02T09:00:00Z"), endsAt: new Date("2026-11-02T10:00:00Z"), uid: "stored-feed-uid" });
	await app.insertCalendarEvent(db, "u1", { id: "evt_feed_override", title: "Moved", startsAt: new Date("2026-11-03T11:00:00Z"), endsAt: new Date("2026-11-03T12:00:00Z"), davObjectId: "evt_feed", recurrenceId: new Date("2026-11-03T09:00:00Z") });
	await app.insertCalendarEvent(db, "u1", { id: "evt_hidden", title: "Hidden", startsAt: new Date("2026-11-02T09:00:00Z"), endsAt: new Date("2026-11-02T10:00:00Z"), responseStatus: "needs-action", uid: "hidden-uid" });
	const key = await app.generateApiKey();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('feed-key', 'u1', 'feed', ?, ?, ?, 'app', '[\"calendar:read\"]', 1)").run(key.prefix, key.hash, key.sha256);
	globalThis.__calendarEnv = env;
	const response = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(key.fullKey)}`));
	assert.equal(response.status, 200);
	const body = await response.text();
	assert.match(body, /\r\nUID:stored-feed-uid\r\n/);
	assert.doesNotMatch(body, /hidden-uid/);
	assert.equal((body.match(/BEGIN:VEVENT/g) ?? []).length, 2, "one master and one folded override, no standalone override event");
	assert.match(body, /\r\nRECURRENCE-ID:20261103T090000Z\r\n/);
	assert.match(body, /\r\nDTSTART:20261103T110000Z\r\n/);
});
