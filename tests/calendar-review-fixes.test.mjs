import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const ORIGIN = "https://mail.example.test";
const appMigration = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);

const { app, newDatabase } = await loadApp("calendar-review-fixes", `
	export { CALENDAR_UID_JOB_PAGE_BUDGET, CALENDAR_UID_JOB_STATEMENT_BUDGET, backfillCalendarUids, calendarSchemaReady, defaultCalendarUid, ensureCalendarUidsForUser, inviteEventId, upsertCalendarObject } from "./src/lib/calendar/uid.ts";
	export { findCalendarEvent, insertCalendarEvent, updateCalendarEvent } from "./src/lib/calendar/write-service.ts";
	export { registerInboundInvite, findEventByUid } from "./src/lib/calendar/invite-store.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateApiKey, generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { createSession } from "./src/lib/auth/session.ts";
	export { GET as eventsGet, POST as eventsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/route.ts";
	export { PATCH as eventPatch, DELETE as eventDelete } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
	export { GET as feedGet } from "./extensions/plugin-app-calendar/src/routes/calendar/feed/route.ts";
	export { GET as inviteGet, POST as invitePost } from "./extensions/plugin-app-email/src/routes/messages/[messageId]/invite/route.ts";
	export { importCalendarGroups } from "./extensions/plugin-app-calendar/src/system/lib/calendar/import-store.ts";
	export { createBookedCalendarEventsWithUid, cancelBookedCalendarEvents } from "./extensions/plugin-app-calendar/src/system/lib/calendar/booking-service.ts";
	export { transferCalendarData } from "./src/lib/accounts/app-cleanup.ts";
	export { transferAccountData, deleteAccounts } from "./src/lib/accounts/deletion.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__reviewEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/email/send": "export async function sendEmail(_env, input) { (globalThis.__reviewSent ??= []).push(input); return { messageId: `sent-${globalThis.__reviewSent.length}@example.test` }; }",
		"@mailflare/plugin-sdk/host/lib/meetings/service": "export class MeetingError extends Error { constructor(message, code) { super(message); this.code = code; } } export const ensureMeetingLink = async () => { throw new Error('unused'); }; export const findMeetingByRequest = async () => null; export const holdMeetingInvites = async () => {}; export const cancelMeetingForEvent = async () => {};",
	},
});

const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const vevent = (...lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
const requestIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", ...vevent(...lines), "END:VCALENDAR");
const replyIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY", ...vevent(...lines), "END:VCALENDAR");
const cancelIcs = (lines) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:CANCEL", ...vevent(...lines), "END:VCALENDAR");
const USER_SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'other@example.test', 'h', 'Other', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
	UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default';
`;
function migrate(sqlite, names = ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) {
	for (const name of names) for (const statement of appMigration(name)) sqlite.exec(statement);
}

async function newFixture(t, { seed = USER_SEED, migrateNow = false, backfillNow = false } = {}) {
	const created = await newDatabase(t, "");
	created.sqlite.exec(seed);
	created.env.BUCKET = memoryBucket();
	created.env.MAILFLARE_RUNTIME = "node";
	globalThis.__reviewEnv = created.env;
	globalThis.__reviewSent = [];
	t.after(() => { delete globalThis.__reviewEnv; delete globalThis.__reviewSent; });
	if (migrateNow) migrate(created.sqlite);
	if (backfillNow) await app.backfillCalendarUids(created.env);
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	const session = await app.createSession(created.env, "u1");
	const auth = { Authorization: `Bearer ${session}`, Origin: ORIGIN };
	const davKey = await app.generateAppPassword();
	created.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('dav-k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)")
		.run(davKey.prefix, davKey.hash, davKey.sha256);
	const davBasic = `Basic ${Buffer.from(`owner@example.test:${davKey.fullKey}`).toString("base64")}`;
	const davEnv = { ...created.env, MAILFLARE_RUNTIME: undefined };
	const dav = (method, name, { body, headers = {} } = {}) => app.handleDavRequest(new Request(`${ORIGIN}/dav/calendars/u1/default/${name}`, {
		method, body, headers: { Authorization: davBasic, ...(body ? { "Content-Type": "text/calendar; charset=utf-8" } : {}), ...headers },
	}), davEnv);
	return { ...created, auth, dav, davEnv, davBasic };
}

async function issueKey(sqlite, userId, scopes) {
	const key = await app.generateApiKey();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, ?, 'test', ?, ?, ?, 'app', ?, 1)")
		.run(crypto.randomUUID(), userId, key.prefix, key.hash, key.sha256, JSON.stringify(scopes));
	app.clearApiKeyVerificationCache();
	return key.fullKey;
}

async function deliverInvite(env, { messageId, sender, text }) {
	const content = new TextEncoder().encode(text).buffer;
	await app.registerInboundInvite(env, { userId: "u1", mailboxId: "mb1", messageId, senderAddress: sender, dmarc: "pass", attachments: [{ filename: "invite.ics", type: "text/calendar", content }] });
}

async function seedMessageInvite(fixture, { messageId, text, from = "org@example.test", to = "owner@example.test", subject = "Invitation" }) {
	const bytes = new TextEncoder().encode(text);
	const key = `attachments/${messageId}/att/invite.ics`;
	await fixture.env.BUCKET.put(key, bytes);
	fixture.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, thread_id, created_at) VALUES (?, 'u1', 'mb1', 'inbound', ?, ?, ?, ?, 'received', 1, ?, 1)")
		.run(messageId, `<${messageId}@example.test>`, from, to, subject, `thr-${messageId}`);
	fixture.sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, 'invite.ics', 'text/calendar', ?, 'attachment', ?, 1)")
		.run(`att-${messageId}`, messageId, bytes.byteLength, key);
}

function patchEvent(fixture, id, body) {
	return app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
		method: "PATCH", headers: { ...fixture.auth, "Content-Type": "application/json" }, body: JSON.stringify({ startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", repeat: "none", attendees: [], ...body }),
	}), { params: Promise.resolve({ eventId: id }) });
}

test("1. P1: edits/replies before backfill never overwrite a DAV UID; old rows stay NULL until backfill, first use fills them", async (t) => {
	const f = await newFixture(t);
	const dav = (name, uid, extra = []) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...vevent("UID:" + uid, "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SUMMARY:Original", ...extra), "END:VCALENDAR");
	assert.equal((await f.dav("PUT", "first.ics", { body: dav("first.ics", "orig-dav-1") })).status, 201);
	assert.equal((await f.dav("PUT", "second.ics", { body: dav("second.ics", "orig-dav-2", ["ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:guest@example.com"]) })).status, 201);
	const id1 = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = 'first.ics'").get().id;
	const id2 = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = 'second.ics'").get().id;
	// Old schema: a web edit works without a uid column and keeps the DAV object UID.
	assert.equal((await patchEvent(f, id1, { title: "Edited on old schema" })).status, 200);
	assert.equal(f.sqlite.prepare("SELECT uid FROM dav_calendar_objects WHERE id = ?").get(id1).uid, "orig-dav-1");
	migrate(f.sqlite);
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = ?").get(id1).uid, null);
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = ?").get(id2).uid, null);
	// Direct writer before any request must not stamp the row or its object.
	await app.updateCalendarEvent(f.db, { id: id1, userId: "u1" }, { title: "Direct edit before backfill" }, { existing: await app.findCalendarEvent(f.db, "u1", id1) });
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = ?").get(id1).uid, null);
	assert.equal(f.sqlite.prepare("SELECT uid FROM dav_calendar_objects WHERE id = ?").get(id1).uid, "orig-dav-1");
	// Guest reply on an old DAV row before backfill leaves uid NULL too.
	const reply = replyIcs(["UID:orig-dav-2", "DTSTAMP:20200101T000000Z", "DTSTART:20300107T100000Z", "SEQUENCE:0", "ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.com"]);
	await deliverInvite(f.env, { messageId: "m-reply-old", sender: "guest@example.com", text: reply });
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = ?").get(id2).uid, null);
	assert.deepEqual(JSON.parse(f.sqlite.prepare("SELECT attendee_responses FROM calendar_events WHERE id = ?").get(id2).attendee_responses), { "guest@example.com": "accepted" });
	// First web use runs the user backfill, then the edit keeps the recovered UID.
	assert.equal((await patchEvent(f, id1, { title: "Edited after migration" })).status, 200);
	const rows = Object.fromEntries(f.sqlite.prepare("SELECT id, uid FROM calendar_events").all().map((row) => [row.id, row.uid]));
	assert.equal(rows[id1], "orig-dav-1");
	assert.equal(rows[id2], "orig-dav-2");
	assert.equal(f.sqlite.prepare("SELECT uid FROM dav_calendar_objects WHERE id = ?").get(id1).uid, "orig-dav-1");
	await app.backfillCalendarUids(f.env, { pageSize: 500 });
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = ?").get(id1).uid, "orig-dav-1");
});

test("2. P1: moved CalDAV occurrences show in web GET and feed on old schema, after migration and after backfill", async (t) => {
	const f = await newFixture(t);
	const feedKey = await issueKey(f.sqlite, "u1", ["calendar:read"]);
	const series = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		...vevent("UID:series-moved@example.test", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SUMMARY:Series"),
		...vevent("UID:series-moved@example.test", "DTSTAMP:20261101T000000Z", "RECURRENCE-ID:20261103T090000Z", "DTSTART:20261103T110000Z", "DTEND:20261103T120000Z", "SUMMARY:Moved"),
		"END:VCALENDAR");
	assert.equal((await f.dav("PUT", "series.ics", { body: series })).status, 201);
	const checkMoved = async (label) => {
		const range = "start=2026-11-01T00:00:00.000Z&end=2026-11-10T00:00:00.000Z";
		const response = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?${range}`, { headers: f.auth }));
		assert.equal(response.status, 200, label);
		const data = await response.json();
		assert.ok(data.events.some((event) => event.title === "Moved" && event.startsAt === "2026-11-03T11:00:00.000Z"), `${label}: web GET keeps the moved occurrence`);
		const feed = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
		assert.equal(feed.status, 200, label);
		const body = await feed.text();
		assert.match(body, /RECURRENCE-ID[^:]*:20261103T090000Z/, `${label}: feed has the folded override`);
		assert.match(body, /DTSTART[^:]*:20261103T110000Z/, `${label}: feed has the moved start`);
	};
	await checkMoved("old schema");
	migrate(f.sqlite);
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE dav_object_id = 'series-moved' OR uid IS NOT NULL").get()?.uid ?? null, null);
	await checkMoved("after migration before backfill");
	await app.backfillCalendarUids(f.env, { pageSize: 500 });
	await checkMoved("after backfill");
});

test("3. P1: invitations with stored bodies are not CalDAV resources (occurrence overrides, RDATE, email answer)", async (t) => {
	const f = await newFixture(t, { migrateNow: true });
	const uid = "invite-series@example.test";
	const base = ["UID:" + uid, "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SEQUENCE:0", "SUMMARY:Invite", "ORGANIZER:mailto:org@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test"];
	await deliverInvite(f.env, { messageId: "m-inv-1", sender: "org@example.test", text: requestIcs(base) });
	const masterId = await app.inviteEventId("u1", uid);
	assert.equal(f.sqlite.prepare("SELECT dav_object_id FROM calendar_events WHERE id = ?").get(masterId).dav_object_id, null);
	assert.equal(f.sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(masterId).body, requestIcs(base));
	const occurrence = requestIcs(["UID:" + uid, "DTSTAMP:20261231T110000Z", "SEQUENCE:0", "RECURRENCE-ID:20261103T090000Z", "DTSTART:20261103T110000Z", "DTEND:20261103T120000Z", "SUMMARY:Moved", "ORGANIZER:mailto:org@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test"]);
	await deliverInvite(f.env, { messageId: "m-inv-2", sender: "org@example.test", text: occurrence });
	const overrides = f.sqlite.prepare("SELECT event_id, occurrence_ms, starts_at FROM calendar_event_overrides").all();
	assert.deepEqual(overrides.map((row) => [row.event_id, row.occurrence_ms, row.starts_at]), [[masterId, Date.parse("2026-11-03T09:00:00Z"), Date.parse("2026-11-03T11:00:00Z") / 1000]]);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1, "no DAV override row was made for a mail invitation");
	const rdate = requestIcs(["UID:" + uid, "DTSTAMP:20261231T120000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SEQUENCE:1", "RDATE:20261105T090000Z", "SUMMARY:Invite", "ORGANIZER:mailto:org@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test"]);
	await deliverInvite(f.env, { messageId: "m-inv-3", sender: "org@example.test", text: rdate });
	assert.ok(f.sqlite.prepare("SELECT 1 FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-05T09:00:00Z")));

	// Email answer route: updating a received invitation with stored raw body is not treated as a DAV resource.
	const answerUid = "email-answer@example.test";
	const answerInvite = requestIcs(["UID:" + answerUid, "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Answer me", "ORGANIZER:mailto:org@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test"]);
	await seedMessageInvite(f, { messageId: "msg-answer", text: answerInvite });
	await deliverInvite(f.env, { messageId: "msg-answer", sender: "org@example.test", text: answerInvite });
	f.sqlite.prepare("UPDATE dav_calendar_objects SET body = 'STALE' WHERE id = ?").run(await app.inviteEventId("u1", answerUid));
	const answered = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-answer/invite`, {
		method: "POST", headers: { ...f.auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted", sendReply: false }),
	}), { params: Promise.resolve({ messageId: "msg-answer" }) });
	assert.equal(answered.status, 200, await answered.clone().text());
	assert.equal(f.sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(await app.inviteEventId("u1", answerUid)).body, answerInvite);
});

test("3b. P1: the same invitation override behavior on the old schema", async (t) => {
	const f = await newFixture(t);
	const uid = "old-schema-invite@example.test";
	const base = ["UID:" + uid, "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SEQUENCE:0", "SUMMARY:Invite", "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"];
	await deliverInvite(f.env, { messageId: "old-m1", sender: "org@example.test", text: requestIcs(base) });
	const masterId = await app.inviteEventId("u1", uid);
	await deliverInvite(f.env, { messageId: "old-m2", sender: "org@example.test", text: requestIcs(["UID:" + uid, "DTSTAMP:20261231T110000Z", "SEQUENCE:0", "RECURRENCE-ID:20261103T090000Z", "DTSTART:20261103T110000Z", "DTEND:20261103T120000Z", "SUMMARY:Moved", "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]) });
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-03T09:00:00Z")).n, 1);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1, "old schema also makes no DAV override row");
});

test("5. P2: a web edit keeps organizer NULL on an old invitation, DAV row and guestless event", async (t) => {
	const f = await newFixture(t, { migrateNow: true });
	f.sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, attendees, response_status, organizer, created_at, updated_at) VALUES
			('evt_old_inv', 'u1', 'Old invite', 1893456000, 1893459600, '["guest@example.test"]', 'needs-action', NULL, 1, 1);
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, attendees, organizer, dav_object_id, created_at, updated_at) VALUES
			('evt_dav_null', 'u1', 'DAV no organizer', 1893456000, 1893459600, '["guest@example.test"]', NULL, 'evt_dav_null', 1, 1),
			('evt_no_guests', 'u1', 'Solo', 1893456000, 1893459600, '[]', NULL, NULL, 1, 1);
	`);
	for (const [id, body] of [
		["evt_old_inv", { title: "Old invite edited", attendees: ["guest@example.test"], from: "owner@example.test" }],
		["evt_dav_null", { title: "DAV edited", attendees: ["guest@example.test"], from: "owner@example.test" }],
		["evt_no_guests", { title: "Solo edited", attendees: [], from: "owner@example.test" }],
	]) {
		const response = await patchEvent(f, id, body);
		assert.equal(response.status, 200, `${id}: ${await response.clone().text()}`);
		assert.equal(f.sqlite.prepare("SELECT organizer FROM calendar_events WHERE id = ?").get(id).organizer, null, `${id} keeps organizer NULL`);
	}
});

test("6. P2: booking 20 hosts stays under D1's 100 bound parameters and stores organizer + participants", async (t) => {
	const hostIds = Array.from({ length: 20 }, (_, i) => `h${i}`);
	const seed = hostIds.map((id) => `INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES ('${id}', '${id}@example.test', 'h', '${id}', 'user', 1, 'UTC', 1);`).join("\n");
	const f = await newFixture(t, { seed: USER_SEED + seed, migrateNow: true });
	let maxParams = 0;
	const limitedDb = new Proxy(f.env.DB, {
		get(target, property) {
			if (property === "prepare") return (sql) => {
				const wrap = (statement) => new Proxy(statement, {
					get(inner, key) {
						if (key === "bind") return (...values) => {
							maxParams = Math.max(maxParams, values.length);
							if (values.length > 100) throw new Error(`Too many bound parameters: ${values.length}`);
							return wrap(inner.bind(...values));
						};
						const value = inner[key];
						return typeof value === "function" ? value.bind(inner) : value;
					},
				});
				return wrap(target.prepare(sql));
			};
			const value = target[property];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const env = { ...f.env, DB: limitedDb };
	const booking = { hostIds, name: "Group", location: "", color: "#2563eb", timeZone: "UTC" };
	const uid = await app.createBookedCalendarEventsWithUid(env, booking, "Guest", "guest@example.net", "2030-01-07T10:00:00.000Z", "2030-01-07T11:00:00.000Z");
	assert.ok(typeof uid === "string" && uid.endsWith("@mailflare"));
	assert.ok(maxParams <= 100, `max bound parameters was ${maxParams}`);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 20);
	const rows = f.sqlite.prepare("SELECT organizer, participants FROM calendar_events").all();
	assert.deepEqual(rows.map((row) => row.organizer).sort(), hostIds.map((id) => `${id}@example.test`).sort());
	for (const row of rows) assert.match(row.participants, /guest@example\.net/);
});

test("7. P2: occurrence duplicate check compares DTSTAMP with that occurrence's own last message (old/pre-0003/migrated/backfilled)", async (t) => {
	const uid = "occ-series@example.test";
	const base = ["UID:" + uid, "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SEQUENCE:0", "SUMMARY:Series", "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"];
	const policy = (recurrence, start, stamp, summary = "Moved") => requestIcs(["UID:" + uid, `DTSTAMP:${stamp}`, "SEQUENCE:0", `RECURRENCE-ID:${recurrence}`, `DTSTART:${start}`, "DTEND:20261105T120000Z", `SUMMARY:${summary}`, "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]);
	for (const state of ["old", "pre0003", "migrated", "backfilled"]) {
		const f = await newFixture(t);
		if (state === "pre0003") migrate(f.sqlite, ["0001_jmap_calendar", "0002_calendar_changelog"]);
		else if (state !== "old") migrate(f.sqlite);
		if (state === "backfilled") await app.backfillCalendarUids(f.env, { pageSize: 500 });
		await deliverInvite(f.env, { messageId: `o1-${state}`, sender: "org@example.test", text: requestIcs(base) });
		// Newer move of occurrence A (stamp 09:00) then its late older duplicate (08:00): the duplicate must not overwrite it.
		await deliverInvite(f.env, { messageId: `o2-${state}`, sender: "org@example.test", text: policy("20261103T090000Z", "20261103T110000Z", "20261231T090000Z", "Moved A") });
		if (state === "pre0003") {
			const masterId = await app.inviteEventId("u1", uid);
			assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-03T09:00:00Z")).n, 1, "missing occurrence table is harmless");
			continue;
		}
		if (state !== "old") {
			await deliverInvite(f.env, { messageId: `o2-old-${state}`, sender: "org@example.test", text: policy("20261103T090000Z", "20261103T103000Z", "20261231T080000Z", "Late A") });
			const masterId = await app.inviteEventId("u1", uid);
			const movedA = f.sqlite.prepare("SELECT starts_at FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-03T09:00:00Z"));
			assert.equal(new Date(movedA.starts_at * 1000).toISOString(), "2026-11-03T11:00:00.000Z", `${state}: late older duplicate ignored`);
			// Occurrence B with an older stamp than A (and the series) is still applied: series-wide stamps are not used.
			await deliverInvite(f.env, { messageId: `o3-${state}`, sender: "org@example.test", text: policy("20261104T090000Z", "20261104T110000Z", "20261231T070000Z", "Moved B") });
			assert.equal(new Date(f.sqlite.prepare("SELECT starts_at FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-04T09:00:00Z")).starts_at * 1000).toISOString(), "2026-11-04T11:00:00.000Z", `${state}: older stamp on another occurrence applies`);
			// B gets a newer move (08:00) and then a late older one (07:30): ignore the late one.
			await deliverInvite(f.env, { messageId: `o4-${state}`, sender: "org@example.test", text: policy("20261104T090000Z", "20261104T120000Z", "20261231T080000Z", "Moved B2") });
			await deliverInvite(f.env, { messageId: `o4-old-${state}`, sender: "org@example.test", text: policy("20261104T090000Z", "20261104T110000Z", "20261231T073000Z", "Late B") });
			const movedB = f.sqlite.prepare("SELECT starts_at FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-04T09:00:00Z"));
			assert.equal(new Date(movedB.starts_at * 1000).toISOString(), "2026-11-04T12:00:00.000Z", `${state}: newer B move kept and late older duplicate ignored`);
			// Late older CANCEL cannot exclude an occurrence after its newer move.
			const cancel = cancelIcs(["UID:" + uid, "DTSTAMP:20261231T074500Z", "SEQUENCE:0", "RECURRENCE-ID:20261104T090000Z", "DTSTART:20261104T090000Z", "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]);
			await deliverInvite(f.env, { messageId: `o5-old-${state}`, sender: "org@example.test", text: cancel });
			const excluded = JSON.parse(f.sqlite.prepare("SELECT excluded_occurrences FROM calendar_events WHERE id = ?").get(masterId).excluded_occurrences);
			assert.ok(!excluded.includes(Date.parse("2026-11-04T09:00:00Z")), `${state}: late older cancel ignored`);
			// A late SEQUENCE 1 request cannot undo a SEQUENCE 2 cancel of that occurrence, even with a newer DTSTAMP.
			const newerCancel = cancelIcs(["UID:" + uid, "DTSTAMP:20261231T100000Z", "SEQUENCE:2", "RECURRENCE-ID:20261102T090000Z", "DTSTART:20261102T090000Z", "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]);
			await deliverInvite(f.env, { messageId: `o6-${state}`, sender: "org@example.test", text: newerCancel });
			const afterCancel = JSON.parse(f.sqlite.prepare("SELECT excluded_occurrences FROM calendar_events WHERE id = ?").get(masterId).excluded_occurrences);
			assert.ok(afterCancel.includes(Date.parse("2026-11-02T09:00:00Z")), `${state}: sequence 2 cancel excludes the date`);
			const lateRequest = requestIcs(["UID:" + uid, "DTSTAMP:20261231T110000Z", "SEQUENCE:1", "RECURRENCE-ID:20261102T090000Z", "DTSTART:20261102T100000Z", "DTEND:20261102T110000Z", "SUMMARY:Late request", "ORGANIZER:mailto:org@example.test", "ATTENDEE:mailto:owner@example.test"]);
			await deliverInvite(f.env, { messageId: `o7-late-${state}`, sender: "org@example.test", text: lateRequest });
			assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides WHERE event_id = ? AND occurrence_ms = ?").get(masterId, Date.parse("2026-11-02T09:00:00Z")).n, 0, `${state}: late lower-sequence request rejected`);
			assert.ok(JSON.parse(f.sqlite.prepare("SELECT excluded_occurrences FROM calendar_events WHERE id = ?").get(masterId).excluded_occurrences).includes(Date.parse("2026-11-02T09:00:00Z")), `${state}: cancel stays`);
		}
	}
});

test("8. P2: import skips a UID already stored on a DAV object before backfill (and old schema / after backfill)", async (t) => {
	for (const state of ["old", "migrated", "backfilled"]) {
		const f = await newFixture(t);
		const uid = `import-existing-${state}@example.test`;
		const body = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...vevent("UID:" + uid, "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SUMMARY:Existing"), "END:VCALENDAR");
		assert.equal((await f.dav("PUT", `${state}.ics`, { body })).status, 201, state);
		const originalId = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(`${state}.ics`).id;
		if (state !== "old") migrate(f.sqlite);
		if (state === "backfilled") await app.backfillCalendarUids(f.env, { pageSize: 500 });
		const group = ["BEGIN:VEVENT", `UID:${uid}`, "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SUMMARY:Import duplicate", "END:VEVENT"].join("\r\n");
		const summary = await app.importCalendarGroups(f.db, { userId: "u1", userZone: "UTC", ownAddresses: ["owner@example.test"], color: "#16a34a", reminders: true, skipDeclined: true, groups: [group] });
		assert.equal(summary.imported, 0, `${state}: import must skip`);
		assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1, `${state}: no duplicate row`);
		assert.equal(f.sqlite.prepare("SELECT uid FROM dav_calendar_objects WHERE id = ?").get(originalId).uid, uid, `${state}: original object uid intact`);
		if (state === "old") migrate(f.sqlite);
		if (state !== "backfilled") await app.backfillCalendarUids(f.env, { pageSize: 500 });
		assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = ?").get(originalId).uid, uid, `${state}: original row recovers uid`);
	}
});

test("9. P3: mail cannot change or cancel imported events on old schema, before or after backfill; email route refuses", async (t) => {
	for (const state of ["old", "migrated", "backfilled"]) {
		const f = await newFixture(t);
		const uid = `import-mail-${state}@example.test`;
		const group = ["BEGIN:VEVENT", `UID:${uid}`, "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SUMMARY:Imported", "ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:guest@example.com", "END:VEVENT"].join("\r\n");
		const imported = await app.importCalendarGroups(f.db, { userId: "u1", userZone: "UTC", ownAddresses: ["owner@example.test"], color: "#16a34a", reminders: true, skipDeclined: true, groups: [group] });
		assert.equal(imported.imported, 1, state);
		const row = f.sqlite.prepare("SELECT id FROM calendar_events WHERE title = 'Imported'").get();
		if (state !== "old") migrate(f.sqlite);
		if (state === "backfilled") await app.backfillCalendarUids(f.env, { pageSize: 500 });
		// The backfill may write; a fixed old time afterwards shows any write by mail.
		f.sqlite.prepare("UPDATE calendar_events SET updated_at = 1 WHERE id = ?").run(row.id);
		await deliverInvite(f.env, { messageId: `u-${state}`, sender: "owner@example.test", text: requestIcs(["UID:" + uid, "DTSTAMP:20261231T110000Z", "SEQUENCE:1", "DTSTART:20300107T120000Z", "DTEND:20300107T130000Z", "SUMMARY:Changed by mail", "ORGANIZER:mailto:owner@example.test", "ATTENDEE:mailto:guest@example.com"]) });
		await deliverInvite(f.env, { messageId: `c-${state}`, sender: "owner@example.test", text: cancelIcs(["UID:" + uid, "DTSTAMP:20261231T120000Z", "SEQUENCE:2", "DTSTART:20300107T100000Z", "ORGANIZER:mailto:owner@example.test", "ATTENDEE:mailto:guest@example.com"]) });
		await deliverInvite(f.env, { messageId: `r-${state}`, sender: "guest@example.com", text: replyIcs(["UID:" + uid, "DTSTAMP:20261231T130000Z", "SEQUENCE:0", "DTSTART:20300107T100000Z", "ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.com"]) });
		const after = f.sqlite.prepare("SELECT title, response_status, attendee_responses, updated_at FROM calendar_events WHERE id = ?").get(row.id);
		assert.ok(after, `${state}: imported row still exists`);
		assert.equal(after.title, "Imported", `${state}: title unchanged`);
		assert.equal(after.response_status, null, `${state}: status unchanged`);
		assert.equal(after.attendee_responses, null, `${state}: reply ignored`);
		assert.equal(after.updated_at, 1, `${state}: no write happened`);
		if (state === "migrated") {
			const messageUid = `import-route-${state}@example.test`;
			const routeGroup = group.replace(uid, messageUid);
			await app.importCalendarGroups(f.db, { userId: "u1", userZone: "UTC", ownAddresses: ["owner@example.test"], color: "#16a34a", reminders: true, skipDeclined: true, groups: [routeGroup] });
			const routeRow = f.sqlite.prepare("SELECT e.id, e.title FROM calendar_events e JOIN dav_calendar_objects o ON o.id = e.id WHERE o.uid = ?").get(messageUid);
			const routeInvite = requestIcs(["UID:" + messageUid, "DTSTAMP:20261231T100000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "SEQUENCE:0", "SUMMARY:Imported", "ORGANIZER:mailto:owner@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test"]);
			await seedMessageInvite(f, { messageId: "msg-import", text: routeInvite, from: "owner@example.test" });
			const response = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-import/invite`, {
				method: "POST", headers: { ...f.auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted", sendReply: false }),
			}), { params: Promise.resolve({ messageId: "msg-import" }) });
			assert.equal(response.status, 409, `${state}: email route refuses imported event`);
			assert.equal(f.sqlite.prepare("SELECT title FROM calendar_events WHERE id = ?").get(routeRow.id).title, "Imported");
		}
	}
});

test("4. P1: transfer keeps colliding booking and shared/DAV copies, moves DAV objects, and aborts deletion on failure", async (t) => {
	for (const state of ["migrated", "backfilled"]) {
		const f = await newFixture(t);
		migrate(f.sqlite);
		const seed = `
			INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, uid, organizer, free_busy_status, participants, created_at, updated_at) VALUES
				('b1', 'u1', 'Call with Guest', 1893456000, 1893459600, 'UTC', 'none', '[]', '["guest@example.net"]', 'bkg_shared@mailflare', 'owner@example.test', 'busy', '{}', 1, 1),
				('b2', 'u2', 'Call with Guest', 1893456000, 1893459600, 'UTC', 'none', '[]', '["guest@example.net"]', 'bkg_shared@mailflare', 'owner@example.test', 'busy', '{}', 1, 1),
				('e1', 'u1', 'Shared invitee', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 'shared-inv@example.test', 'other@example.test', 'busy', '{}', 1, 1),
				('e2', 'u2', 'Shared organizer', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 'shared-inv@example.test', 'other@example.test', 'busy', '{}', 1, 1);
			INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, uid, organizer, invite_message_id, response_status, participants, created_at, updated_at) VALUES
				('w1', 'u1', 'Old web organizer', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 'old-web@example.test', NULL, NULL, NULL, '{}', 1, 1),
				('w2', 'u2', 'Invited colleague', 1893456000, 1893459600, 'UTC', 'none', '[]', '["owner@example.test","other@example.test"]', 'old-web@example.test', 'owner@example.test', 'msg-w', 'accepted', '{}', 1, 1),
				('v1', 'u1', 'Invited by other', 1893456000, 1893459600, 'UTC', 'none', '[]', '["org@example.test","owner@example.test"]', 'old-web-target@example.test', 'org@example.test', 'msg-v', 'needs-action', '{}', 1, 1),
				('v2', 'u2', 'Old web target organizer', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 'old-web-target@example.test', NULL, NULL, NULL, '{}', 1, 1);
			INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, uid, organizer, dav_object_id, created_at, updated_at) VALUES
				('d1', 'u1', 'Organizer copy', 1893456000, 1893459600, 'UTC', 'none', '[]', '["guest@example.test"]', 'shared-dav@example.test', 'owner@example.test', 'd1', 1, 1);
			INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, uid, organizer, dav_object_id, created_at, updated_at) VALUES
				('d2', 'u2', 'Guest copy', 1893456000, 1893459600, 'UTC', 'none', '[]', '["guest@example.test"]', 'shared-dav@example.test', 'guest@example.test', 'd2', 1, 1);
			INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, body, rows_hash, size, created_at, updated_at) VALUES
				('d1', 'u1', 'cal:u1', 'meeting.ics', 'shared-dav@example.test', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', NULL, 26, 1, 1),
				('d2', 'u2', 'cal:u2', 'meeting.ics', 'shared-dav@example.test', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', NULL, 26, 1, 1);
		`;
		f.sqlite.exec(seed);
		if (state === "backfilled") await app.backfillCalendarUids(f.env, { pageSize: 500 });
		else {
			// The old-schema rows above predate the migration columns only after migrating; clear uids to model old rows.
			f.sqlite.exec("UPDATE calendar_events SET uid = NULL WHERE id IN ('d1', 'd2')");
		}
		await app.transferCalendarData(f.env, "u1", "u2");
		const rows = f.sqlite.prepare("SELECT id, user_id, uid, organizer FROM calendar_events ORDER BY id").all();
		assert.equal(rows.length, 10, `${state}: nothing deleted`);
		assert.ok(rows.every((row) => row.user_id === "u2"), `${state}: all rows moved`);
		const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
		assert.equal(byId.b1.uid, "bkg_shared@mailflare", `${state}: host booking keeps its UID`);
		assert.equal(byId.b2.uid, "b2@mailflare", `${state}: guest booking copy renamed`);
		assert.equal(byId.e2.uid, "shared-inv@example.test", `${state}: target organizer keeps UID`);
		assert.equal(byId.e1.uid, "e1@mailflare", `${state}: source invitee copy renamed`);
		assert.equal(byId.w1.uid, "old-web@example.test", `${state}: old web event is organizer-owned`);
		assert.equal(byId.w2.uid, "w2@mailflare", `${state}: invited colleague copy renamed`);
		assert.equal(byId.v2.uid, "old-web-target@example.test", `${state}: target old web event keeps UID`);
		assert.equal(byId.v1.uid, "v1@mailflare", `${state}: source invited row renamed`);
		const movedObject = f.sqlite.prepare("SELECT user_id, collection_id, name, uid FROM dav_calendar_objects WHERE id = 'd1'").get();
		assert.equal(movedObject.user_id, "u2");
		assert.equal(movedObject.collection_id, "cal:u2");
		assert.notEqual(movedObject.name, "meeting.ics");
		assert.equal(movedObject.uid, "shared-dav@example.test", `${state}: organizer keeps UID`);
		const renamedInvitee = f.sqlite.prepare("SELECT user_id, name, uid FROM dav_calendar_objects WHERE id = 'd2'").get();
		assert.deepEqual(renamedInvitee, { user_id: "u2", name: "meeting.ics", uid: "d2@mailflare" }, `${state}: invitee copy renamed`);
		if (state === "backfilled") {
			assert.equal(byId.d1.uid, "shared-dav@example.test", `${state}: organizer row keeps UID`);
			assert.equal(byId.d2.uid, "d2@mailflare", `${state}: invitee row renamed`);
			assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid = 'bkg_shared@mailflare'").get().n, 1);
		} else {
			assert.equal(byId.d1.uid, null, "old row stays NULL until backfill");
			assert.equal(byId.d2.uid, null, "target old row stays NULL until backfill");
			await app.backfillCalendarUids(f.env, { pageSize: 500 });
			assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = 'd1'").get().uid, "shared-dav@example.test");
			assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = 'd2'").get().uid, "d2@mailflare");
			assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid = 'shared-dav@example.test'").get().n, 1);
		}
		// Both booking copies are readable for the receiving user.
		const session2 = await app.createSession(f.env, "u2");
		const listed = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=2030-01-01T00:00:00.000Z&end=2031-01-01T00:00:00.000Z`, { headers: { Authorization: `Bearer ${session2}` } }));
		assert.equal(listed.status, 200, `${state}: target lists events`);
		const events = (await listed.json()).events;
		assert.equal(events.filter((event) => event.title === "Call with Guest").length, 2, `${state}: both booking copies listed`);
	}
	// Old schema (no uid column): DAV objects and their name/UID collisions move with the events too.
	const old = await newFixture(t);
	old.sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, dav_object_id, created_at, updated_at) VALUES
			('d1', 'u1', 'Old organizer', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 'd1', 1, 1),
			('d2', 'u2', 'Old guest', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 'd2', 1, 1);
		INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, body, rows_hash, size, created_at, updated_at) VALUES
			('d1', 'u1', 'cal:u1', 'first.ics', 'shared-old@example.test', NULL, NULL, 0, 1, 1),
			('d2', 'u2', 'cal:u2', 'first.ics', 'shared-old@example.test', NULL, NULL, 0, 1, 1);
	`);
	await app.transferCalendarData(old.env, "u1", "u2");
	const oldRows = old.sqlite.prepare("SELECT id, user_id FROM calendar_events ORDER BY id").all();
	assert.deepEqual(oldRows, [{ id: "d1", user_id: "u2" }, { id: "d2", user_id: "u2" }]);
	const oldObject = old.sqlite.prepare("SELECT user_id, collection_id, name, uid FROM dav_calendar_objects WHERE id = 'd1'").get();
	assert.deepEqual(oldObject, { user_id: "u2", collection_id: "cal:u2", name: "d1.ics", uid: "d1@mailflare" });
	assert.deepEqual(old.sqlite.prepare("SELECT name, uid FROM dav_calendar_objects WHERE id = 'd2'").get(), { name: "first.ics", uid: "shared-old@example.test" });

	// A transfer failure stops account deletion instead of cascading the unmoved events away.
	const f = await newFixture(t, { migrateNow: true });
	f.sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, uid, created_at, updated_at) VALUES ('keep1', 'u1', 'Keep me', 1893456000, 1893459600, 'keep1@mailflare', 1, 1);
		CREATE TRIGGER block_transfer BEFORE UPDATE OF user_id ON calendar_events WHEN NEW.user_id = 'u2' BEGIN SELECT RAISE(ABORT, 'blocked transfer'); END;
		UPDATE users SET role = 'admin', is_primary_admin = 1 WHERE id = 'u2';
	`);
	const actor = { id: "u2", email: "other@example.test", role: "admin", isPrimaryAdmin: true };
	const result = await app.deleteAccounts(f.env, actor, { ids: ["u1"], transferToId: "u2" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
	assert.equal(f.sqlite.prepare("SELECT deleted_at FROM users WHERE id = 'u1'").get().deleted_at, null, "source account not deleted");
	assert.equal(f.sqlite.prepare("SELECT user_id FROM calendar_events WHERE id = 'keep1'").get().user_id, "u1", "event not lost");
});

function countingDb(db, counts) {
	return new Proxy(db, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (prop === "prepare") return (...args) => { counts.queries += 1; return value.apply(target, args); };
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function seedLegacyEvents(sqlite, count) {
	const insert = sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, created_at, updated_at) VALUES (?, 'u1', 'Old', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 1, 1)");
	for (let index = 0; index < count; index += 1) insert.run(`old_${String(index).padStart(2, "0")}`);
}

test("10. P1: first-use backfill is one small page once per request under counted statement budget; the job finishes the rest", async (t) => {
	const f = await newFixture(t);
	seedLegacyEvents(f.sqlite, 45);
	migrate(f.sqlite);
	const nullCount = () => f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid IS NULL").get().n;
	const filledCount = () => f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid IS NOT NULL").get().n;
	assert.equal(nullCount(), 45);
	const counts = { queries: 0 };
	const counted = { ...f.env, DB: countingDb(f.env.DB, counts) };
	globalThis.__reviewEnv = counted;
	const list = () => app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=2030-01-01T00:00:00.000Z&end=2031-01-01T00:00:00.000Z`, { headers: f.auth }));
	assert.equal((await list()).status, 200);
	const firstQueries = counts.queries;
	assert.ok(firstQueries < 36, `first request made ${firstQueries} statements`);
	assert.equal(filledCount(), 20, "first request backfills only one small page");
	const afterFirst = counts.queries;
	assert.equal((await list()).status, 200);
	assert.equal(filledCount(), 40, "second request takes the next page");
	const secondDelta = counts.queries - afterFirst;
	assert.ok(secondDelta < 36, `second request made ${secondDelta} statements`);
	assert.equal((await list()).status, 200);
	assert.equal(filledCount(), 45, "third request finishes the user");
	const afterThird = counts.queries;
	assert.equal((await list()).status, 200);
	const fourthDelta = counts.queries - afterThird;
	assert.ok(fourthDelta < secondDelta, `finished user does no backfill: ${fourthDelta} vs ${secondDelta}`);

	// A DAV-style request calling the hook several times with one token still runs one page and then no statement.
	const g = await newFixture(t);
	seedLegacyEvents(g.sqlite, 45);
	migrate(g.sqlite);
	const counts2 = { queries: 0 };
	const counted2 = { ...g.env, DB: countingDb(g.env.DB, counts2) };
	const token = {};
	const before = counts2.queries;
	await app.ensureCalendarUidsForUser(counted2, "u1", { token });
	const oneToken = counts2.queries - before;
	assert.ok(oneToken <= 35, `ensure made ${oneToken} statements`);
	assert.equal(g.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid IS NOT NULL").get().n, 20);
	await app.ensureCalendarUidsForUser(counted2, "u1", { token });
	assert.equal(counts2.queries - before, oneToken, "same token runs no second backfill");
	let pages = 1;
	while (g.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid IS NULL").get().n > 0 && pages < 6) {
		await app.backfillCalendarUids(counted2, { now: new Date() });
		pages += 1;
	}
	assert.equal(g.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid IS NULL").get().n, 0, "job finishes all rows");
	assert.ok(pages <= 4, `job pages ${pages}`);
});

test("11. P1: a failing row is skipped and logged, request succeeds, top-level ensure error is swallowed, object upsert is conflict-safe", async (t) => {
	const f = await newFixture(t, { migrateNow: true });
	f.sqlite.exec(`
		INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, uid, created_at, updated_at) VALUES
			('bad', 'u1', 'Bad', 1893456000, 1893459600, NULL, 1, 1),
			('good1', 'u1', 'Good 1', 1893456000, 1893459600, NULL, 1, 1),
			('good2', 'u1', 'Good 2', 1893456000, 1893459600, NULL, 1, 1);
		CREATE TRIGGER block_bad BEFORE UPDATE OF uid ON calendar_events WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END;
	`);
	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...args) => { warnings.push(args); };
	let response;
	try {
		response = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=2030-01-01T00:00:00.000Z&end=2031-01-01T00:00:00.000Z`, { headers: f.auth }));
	} finally {
		console.warn = originalWarn;
	}
	assert.equal(response.status, 200, "a failing backfill row never breaks the request");
	assert.equal(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = 'bad'").get().uid, null, "failed row stays for the job");
	assert.ok(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = 'good1'").get().uid, "good row after the failed row is filled");
	assert.ok(f.sqlite.prepare("SELECT uid FROM calendar_events WHERE id = 'good2'").get().uid, "later rows are filled");
	assert.ok(warnings.length >= 1, "the skipped row is logged");

	const originalWarn2 = console.warn;
	let caught = 0;
	console.warn = () => { caught += 1; };
	try {
		await app.ensureCalendarUidsForUser({ ...f.env, DB: { prepare() { throw new Error("database unavailable"); } } }, "u2", { token: {} });
	} finally {
		console.warn = originalWarn2;
	}
	assert.ok(caught >= 1, "a top-level ensure failure is logged, not thrown");

	f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, uid, created_at, updated_at) VALUES ('race-event', 'u1', 'Race', 1893456000, 1893459600, 'race-event@mailflare', 1, 1)").run();
	await Promise.all([
		app.upsertCalendarObject(f.db, { id: "race-event", userId: "u1", uid: "race@example.test", body: "BODY A", name: "race.ics" }),
		app.upsertCalendarObject(f.db, { id: "race-event", userId: "u1", uid: "race@example.test", body: "BODY B", name: "race.ics" }),
	]);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_calendar_objects WHERE id = 'race-event'").get().n, 1, "parallel object inserts conflict safely");
});

test("12. P3: backfill conflict lookups filter by user_id, so another user's UID never blocks a candidate", async (t) => {
	const f = await newFixture(t);
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, attendees, created_at, updated_at) VALUES (?, ?, 'Old', 1893456000, 1893459600, 'UTC', 'none', '[]', '[]', 1, 1)");
	insert.run("old-a", "u1");
	insert.run("old-b", "u2");
	migrate(f.sqlite);
	f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, uid, created_at, updated_at) VALUES ('u2-taken', 'u2', 'Other', 1893456000, 1893459600, 'old-a@mailflare', 1, 1)").run();
	const statements = [];
	const proxy = new Proxy(f.env.DB, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (prop === "prepare") return (...args) => { statements.push(String(args[0])); return value.apply(target, args); };
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const result = await app.backfillCalendarUids({ ...f.env, DB: proxy }, { pageSize: 20, queryBudget: 25 });
	assert.equal(result.scanned, 2);
	assert.equal(result.updated, 2);
	const selects = statements.filter((sql) => /^\s*select/i.test(sql));
	assert.ok(selects.some((sql) => sql.includes('from "calendar_events"') && sql.includes('"uid" in') && sql.includes('"user_id"')), "event uid conflict lookup filters by user_id");
	assert.ok(selects.some((sql) => sql.includes('from "calendar_events"') && sql.includes('"id" in') && sql.includes('"user_id"')), "legacy id conflict lookup filters by user_id");
	assert.ok(selects.some((sql) => sql.includes('from "dav_calendar_objects"') && sql.includes('"uid" in') && sql.includes('"user_id"')), "object uid conflict lookup filters by user_id");
	const byId = Object.fromEntries(f.sqlite.prepare("SELECT id, uid FROM calendar_events WHERE id IN ('old-a', 'old-b')").all().map((row) => [row.id, row.uid]));
	assert.deepEqual(byId, { "old-a": "old-a@mailflare", "old-b": "old-b@mailflare" });
});

test("13. P1: the spaced job finishes 5,000 legacy rows under its 300-statement per-run budget", async (t) => {
	const f = await newFixture(t);
	f.sqlite.exec("BEGIN");
	seedLegacyEvents(f.sqlite, 5000);
	f.sqlite.exec("COMMIT");
	migrate(f.sqlite);
	const counts = { queries: 0 };
	const counted = { ...f.env, DB: countingDb(f.env.DB, counts) };
	const remaining = () => f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid IS NULL").get().n;
	let runs = 0;
	let maxRun = 0;
	while (remaining() > 0 && runs < 40) {
		const before = counts.queries;
		runs += 1;
		await app.backfillCalendarUids(counted, { now: new Date("2027-01-01T00:00:00Z") });
		maxRun = Math.max(maxRun, counts.queries - before);
	}
	assert.equal(remaining(), 0, "all rows backfilled");
	assert.ok(runs <= 40, `runs ${runs}`);
	assert.ok(maxRun <= 305, `max statements per run ${maxRun}`);
	assert.ok(maxRun <= app.CALENDAR_UID_JOB_STATEMENT_BUDGET, `max statements per run ${maxRun} > ${app.CALENDAR_UID_JOB_STATEMENT_BUDGET}`);
});
