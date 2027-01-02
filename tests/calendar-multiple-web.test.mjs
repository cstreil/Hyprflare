import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const ORIGIN = "https://mail.example.test";
const MIGRATIONS = ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox", "0005_multiple_calendars"];
const OLD_MIGRATIONS = MIGRATIONS.slice(0, 4);
const pluginMigration = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function migrate(sqlite, names = MIGRATIONS) {
	for (const name of names) for (const statement of pluginMigration(name)) sqlite.exec(statement);
}

const { app, newDatabase } = await loadApp("calendar-multiple-web", `
	export { GET as calendarsGet, POST as calendarsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/calendars/route.ts";
	export { PATCH as calendarPatch, DELETE as calendarDelete } from "./extensions/plugin-app-calendar/src/routes/calendar/calendars/[calendarId]/route.ts";
	export { GET as eventsGet, POST as eventsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/route.ts";
	export { PATCH as eventPatch } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
	export { GET as feedGet } from "./extensions/plugin-app-calendar/src/routes/calendar/feed/route.ts";
	export { POST as importPost } from "./extensions/plugin-app-calendar/src/routes/import/calendar/route.ts";
	export { runCalendarTool } from "./extensions/plugin-app-calendar/src/tools/calendar-tools.ts";
export { GET as calendarConfirmationGet } from "./extensions/plugin-app-calendar/src/routes/agent/calendar-confirmation/route.ts";
	export { readCalendarImportBody } from "./src/lib/calendar/import-store-utils.ts";
	export { generateApiKey } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { createSession } from "./src/lib/auth/session.ts";
	export { calendarEvents } from "./src/db/schema/index.ts";
	export { readableTextColor, solidBlockColor, contrastRatio, opaqueColor, eventDisplayColor, eventIsVisible, visibleEvents, eventBlockPresentation, eventKnownCalendarId, calendarChoicePayload } from "./extensions/plugin-app-calendar/src/pages/(calendar)/calendar/event-color.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__calendarWebEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/activity/record": "export const recordActivity = async () => {}; export const recordActivities = async () => {}; export const isActivityOn = async () => false; export const recordAccessDenied = async () => {};",
		"@mailflare/plugin-sdk/host/lib/activity/outside": "export const recordOutsideInvitation = async () => {};",
		"@mailflare/plugin-sdk/host/lib/email/send": "export async function sendEmail() { throw new Error('mail was not expected'); }",
		"@mailflare/plugin-sdk/host/lib/meetings/service": `
			export class MeetingError extends Error { constructor(message, code) { super(message); this.code = code; } }
			export const ensureMeetingLink = async () => { throw new Error("no meetings in this test"); };
			export const findMeetingByRequest = async () => null;
			export const holdMeetingInvites = async () => {};
			export const cancelMeetingForEvent = async (_env, _userId, eventId) => { (globalThis.__calendarCancelled ??= []).push(eventId); };
			export const cancelMeetingsForEvents = async (_env, _userId, eventIds) => {
				(globalThis.__calendarCancelCalls ??= []).push([...eventIds]);
				if (globalThis.__calendarFailCancel) { globalThis.__calendarFailCancel = false; throw new Error("cancel failed"); }
				for (const id of eventIds) (globalThis.__calendarCancelled ??= []).push(id);
			};
		`,
	},
});

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'other@example.test', 'h', 'Other', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
`;

async function fixture(t, { migrations = MIGRATIONS } = {}) {
	const created = await newDatabase(t, "");
	migrate(created.sqlite, migrations);
	created.sqlite.exec(SEED);
	created.env.BUCKET = memoryBucket();
	created.env.MAILFLARE_RUNTIME = "node";
	globalThis.__calendarWebEnv = created.env;
	globalThis.__calendarCancelled = [];
	globalThis.__calendarCancelCalls = [];
	globalThis.__calendarFailCancel = false;
	t.after(() => { delete globalThis.__calendarWebEnv; delete globalThis.__calendarCancelled; delete globalThis.__calendarCancelCalls; delete globalThis.__calendarFailCancel; });
	const session = await app.createSession(created.env, "u1");
	const auth = { Authorization: `Bearer ${session}`, Origin: ORIGIN };
	return { ...created, auth };
}

const authHeaders = (f, extra = {}) => ({ ...f.auth, "Content-Type": "application/json", ...extra });

async function issueKey(f, scopes, mailboxIds = null) {
	const key = await app.generateApiKey();
	const id = `k_${crypto.randomUUID()}`;
	const scoped = mailboxIds !== null;
	f.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, mailbox_scope_enabled, created_at) VALUES (?, 'u1', 'test', ?, ?, ?, 'app', ?, ?, 1)")
		.run(id, key.prefix, key.hash, key.sha256, JSON.stringify(scopes), scoped ? 1 : 0);
	if (scoped) for (const mailboxId of mailboxIds) f.sqlite.prepare("INSERT INTO mcp_key_mailboxes (key_id, mailbox_id) VALUES (?, ?)").run(id, mailboxId);
	app.clearApiKeyVerificationCache();
	return key.fullKey;
}

const calendarRequest = (f, method, path, body, auth = f.auth) => new Request(`${ORIGIN}/api/calendar/calendars${path}`, {
	method, headers: { ...auth, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const calendarParams = (calendarId) => ({ params: Promise.resolve({ calendarId }) });

async function createCalendar(f, body) {
	const response = await app.calendarsPost(calendarRequest(f, "POST", "", body));
	const data = await response.json();
	assert.equal(response.status, 201, JSON.stringify(data));
	return data.calendar;
}

async function createEvent(f, body) {
	const response = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: authHeaders(f), body: JSON.stringify({ title: "Event", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", ...body }),
	}));
	const data = await response.json();
	assert.equal(response.status, 200, JSON.stringify(data));
	return data.event;
}

const eventPatch = (f, id, body) => app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
	method: "PATCH", headers: authHeaders(f), body: JSON.stringify({ title: "Event", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", ...body }),
}), { params: Promise.resolve({ eventId: id }) });

const group = (uid) => ["BEGIN:VEVENT", `UID:${uid}`, "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", `SUMMARY:${uid}`, "END:VEVENT"].join("\r\n");
const importRequest = (f, body, auth = f.auth) => new Request(`${ORIGIN}/api/import/calendar`, {
	method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
});

test("calendar routes: list, create, update, default, counts, validation and permissions", async (t) => {
	const f = await fixture(t);
	const list = await (await app.calendarsGet(calendarRequest(f, "GET", ""))).json();
	assert.equal(list.canManage, true);
	assert.equal(list.calendars.length, 1);
	assert.equal(list.calendars[0].id, "cal:u1");
	assert.equal(list.calendars[0].isBase, true);
	assert.equal(list.calendars[0].isDefault, true);
	assert.equal(list.calendars[0].eventCount, 0);

	const work = await createCalendar(f, { name: "Work", color: "#123456", inAvailability: false });
	assert.equal(work.id, "cal:u1:work");
	assert.equal(work.color, "#123456");
	assert.equal(work.inAvailability, false);
	const duplicate = await app.calendarsPost(calendarRequest(f, "POST", "", { name: "Work" }));
	assert.equal(duplicate.status, 201);
	assert.equal((await duplicate.json()).calendar.id, "cal:u1:work-2");

	for (const [body, code] of [[{ name: "  " }, "invalidName"], [{ name: "Ok", color: "nope" }, "invalidColor"], [{ name: "Ok", isVisible: "yes" }, "invalidInput"]]) {
		const response = await app.calendarsPost(calendarRequest(f, "POST", "", body));
		assert.equal(response.status, 400, JSON.stringify(body));
		assert.equal((await response.json()).code, code);
	}

	const patched = await app.calendarPatch(calendarRequest(f, "PATCH", "/cal:u1:work", { name: "Office", color: "#00ff00", inAvailability: true, isVisible: false }), calendarParams("cal:u1:work"));
	assert.equal(patched.status, 200);
	const patchedBody = await patched.json();
	assert.equal(patchedBody.calendar.name, "Office");
	assert.equal(patchedBody.calendar.isVisible, false);
	const madeDefault = await app.calendarPatch(calendarRequest(f, "PATCH", "/cal:u1:work", { isDefault: true }), calendarParams("cal:u1:work"));
	assert.equal(madeDefault.status, 200);
	assert.equal((await madeDefault.json()).calendar.isDefault, true);
	const afterDefault = await (await app.calendarsGet(calendarRequest(f, "GET", ""))).json();
	const office = afterDefault.calendars.find((calendar) => calendar.id === "cal:u1:work");
	const base = afterDefault.calendars.find((calendar) => calendar.id === "cal:u1");
	assert.equal(office.isDefault, true);
	assert.equal(base.isDefault, false);
	assert.equal(office.color, "#00ff00");
	assert.equal(office.isVisible, false);

	const baseDelete = await app.calendarDelete(calendarRequest(f, "DELETE", "/cal:u1", { mode: "delete" }), calendarParams("cal:u1"));
	assert.equal(baseDelete.status, 400);
	assert.equal((await baseDelete.json()).code, "cannotDeleteBase");
	const defaultDelete = await app.calendarDelete(calendarRequest(f, "DELETE", "/cal:u1:work", { mode: "delete" }), calendarParams("cal:u1:work"));
	assert.equal(defaultDelete.status, 400);
	assert.equal((await defaultDelete.json()).code, "cannotDeleteDefault");
	const foreign = await app.calendarPatch(calendarRequest(f, "PATCH", "/cal:u2:work", { name: "Stolen" }), calendarParams("cal:u2:work"));
	assert.equal(foreign.status, 404);
	assert.equal((await foreign.json()).code, "notFound");
	const missing = await app.calendarDelete(calendarRequest(f, "DELETE", "/cal:u1:missing", { mode: "delete" }), calendarParams("cal:u1:missing"));
	assert.equal(missing.status, 404);

	await createEvent(f, { title: "In base", calendarId: "cal:u1" });
	await createEvent(f, { title: "In office", calendarId: "cal:u1:work" });
	const counted = await (await app.calendarsGet(calendarRequest(f, "GET", ""))).json();
	assert.equal(counted.calendars.find((calendar) => calendar.id === "cal:u1").eventCount, 1);
	assert.equal(counted.calendars.find((calendar) => calendar.id === "cal:u1:work").eventCount, 1);

	const readKey = await issueKey(f, ["calendar:read"]);
	const keyList = await app.calendarsGet(new Request(`${ORIGIN}/api/calendar/calendars`, { headers: { Authorization: `Bearer ${readKey}` } }));
	assert.equal(keyList.status, 200);
	assert.equal((await keyList.json()).canManage, false);
	const keyCreate = await app.calendarsPost(calendarRequest(f, "POST", "", { name: "Nope" }, { Authorization: `Bearer ${readKey}` }));
	assert.equal(keyCreate.status, 403);
	const limitedKey = await issueKey(f, ["calendar:write", "calendar:read"], ["mb1"]);
	const limitedList = await app.calendarsGet(new Request(`${ORIGIN}/api/calendar/calendars`, { headers: { Authorization: `Bearer ${limitedKey}` } }));
	assert.equal((await limitedList.json()).canManage, false);
	const limitedCreate = await app.calendarsPost(calendarRequest(f, "POST", "", { name: "Nope" }, { Authorization: `Bearer ${limitedKey}` }));
	assert.equal(limitedCreate.status, 403);
	assert.equal((await limitedCreate.json()).code, "forbidden");
	const limitedPatch = await app.calendarPatch(calendarRequest(f, "PATCH", "/cal:u1:work-2", { isVisible: false }, { Authorization: `Bearer ${limitedKey}` }), calendarParams("cal:u1:work-2"));
	assert.equal(limitedPatch.status, 403);
	const limitedEvent = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: { Authorization: `Bearer ${limitedKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ title: "Key event", startsAt: "2030-01-08T10:00:00.000Z", endsAt: "2030-01-08T11:00:00.000Z" }),
	}));
	assert.equal(limitedEvent.status, 200, await limitedEvent.clone().text());
	assert.equal(f.sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE title = 'Key event'").get().calendar_id, "cal:u1:work");
});

test("event API: calendarId and useCalendarColor on create and update", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	await app.calendarPatch(calendarRequest(f, "PATCH", "/cal:u1:work", { isDefault: true }), calendarParams("cal:u1:work"));
	const life = await createCalendar(f, { name: "Life" });

	const defaulted = await createEvent(f, { title: "Default" });
	assert.equal(defaulted.calendarId, "cal:u1:work");
	assert.equal(defaulted.useCalendarColor, true);
	let row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color, color FROM calendar_events WHERE title = 'Default'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color], ["cal:u1:work", 1]);

	const inBase = await createEvent(f, { title: "Base", calendarId: "cal:u1" });
	assert.equal(inBase.calendarId, null);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE title = 'Base'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color], [null, 1]);

	const ownColor = await createEvent(f, { title: "Green", calendarId: life.id, color: "#16a34a" });
	assert.equal(ownColor.calendarId, life.id);
	assert.equal(ownColor.useCalendarColor, false);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color, color FROM calendar_events WHERE title = 'Green'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color, row.color], [life.id, 0, "#16a34a"]);

	const explicit = await createEvent(f, { title: "Explicit", calendarId: life.id, color: "#16a34a", useCalendarColor: true });
	assert.equal(explicit.useCalendarColor, true);

	const notFound = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: authHeaders(f), body: JSON.stringify({ title: "Unknown", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", calendarId: "cal:u1:missing" }),
	}));
	assert.equal(notFound.status, 404);
	assert.equal((await notFound.json()).code, "notFound");
	const foreign = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: authHeaders(f), body: JSON.stringify({ title: "Foreign", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", calendarId: "cal:u2:work" }),
	}));
	assert.equal(foreign.status, 404);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE title IN ('Unknown', 'Foreign')").get().n, 0);

	const moved = await eventPatch(f, defaulted.id, { calendarId: life.id, useCalendarColor: true });
	assert.equal(moved.status, 200, await moved.clone().text());
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE id = ?").get(defaulted.id);
	assert.deepEqual([row.calendar_id, row.use_calendar_color], [life.id, 1]);

	const kept = await eventPatch(f, defaulted.id, { title: "Moved and renamed" });
	assert.equal(kept.status, 200);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE id = ?").get(defaulted.id);
	assert.deepEqual([row.calendar_id, row.use_calendar_color], [life.id, 1]);

	const own = await eventPatch(f, defaulted.id, { color: "#d97706" });
	assert.equal(own.status, 200);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color, color FROM calendar_events WHERE id = ?").get(defaulted.id);
	assert.deepEqual([row.calendar_id, row.use_calendar_color, row.color], [life.id, 0, "#d97706"]);

	const backToCalendar = await eventPatch(f, defaulted.id, { useCalendarColor: true });
	assert.equal(backToCalendar.status, 200);
	assert.equal(f.sqlite.prepare("SELECT use_calendar_color FROM calendar_events WHERE id = ?").get(defaulted.id).use_calendar_color, 1);

	const toBase = await eventPatch(f, defaulted.id, { calendarId: "cal:u1" });
	assert.equal(toBase.status, 200);
	assert.equal(f.sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE id = ?").get(defaulted.id).calendar_id, null);

	const badMove = await eventPatch(f, defaulted.id, { calendarId: "cal:u1:missing" });
	assert.equal(badMove.status, 404);
	assert.equal(f.sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE id = ?").get(defaulted.id).calendar_id, null);
});

test("phone-set colours survive web edits and drags; echoing the GET colour does not pin it", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	const phone = await createEvent(f, { title: "Phone", calendarId: work.id, color: "#b5651d" });
	assert.equal(phone.useCalendarColor, false);
	const raw = () => f.sqlite.prepare("SELECT color, use_calendar_color FROM calendar_events WHERE id = ?").get(phone.id);

	// Drag payload: the stored colour is echoed together with the old boolean flag.
	const dragged = await eventPatch(f, phone.id, { color: "#b5651d", useCalendarColor: false, startsAt: "2030-01-08T10:00:00.000Z", endsAt: "2030-01-08T11:00:00.000Z" });
	assert.equal(dragged.status, 200, await dragged.clone().text());
	assert.deepEqual(raw(), { color: "#b5651d", use_calendar_color: 0 });
	const renamed = await eventPatch(f, phone.id, { title: "Phone renamed" });
	assert.equal(renamed.status, 200);
	assert.deepEqual(raw(), { color: "#b5651d", use_calendar_color: 0 });

	// A calendar-coloured event returns its stored colour (blue) from GET; a client echoing it must not pin it.
	const calendarColored = await createEvent(f, { title: "Calendar colour", calendarId: work.id });
	const listed = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=2030-01-01T00:00:00.000Z&end=2030-01-10T00:00:00.000Z`, { headers: f.auth }));
	assert.equal(listed.status, 200, await listed.clone().text());
	const listedEvent = (await listed.json()).events.find((event) => event.id === calendarColored.id);
	assert.equal(listedEvent.useCalendarColor, true);
	assert.equal(listedEvent.color, "#2563eb");
	const echoed = await eventPatch(f, calendarColored.id, { title: "Calendar colour renamed", color: listedEvent.color });
	assert.equal(echoed.status, 200, await echoed.clone().text());
	assert.deepEqual(f.sqlite.prepare("SELECT color, use_calendar_color FROM calendar_events WHERE id = ?").get(calendarColored.id), { color: "#2563eb", use_calendar_color: 1 });

	// Only a genuinely different colour without useCalendarColor chooses the event's own colour.
	const own = await eventPatch(f, calendarColored.id, { color: "#16a34a" });
	assert.equal(own.status, 200);
	assert.deepEqual(f.sqlite.prepare("SELECT color, use_calendar_color FROM calendar_events WHERE id = ?").get(calendarColored.id), { color: "#16a34a", use_calendar_color: 0 });
	const back = await eventPatch(f, calendarColored.id, { color: "#16a34a", useCalendarColor: true });
	assert.equal(back.status, 200);
	assert.deepEqual(f.sqlite.prepare("SELECT color, use_calendar_color FROM calendar_events WHERE id = ?").get(calendarColored.id), { color: "#16a34a", use_calendar_color: 1 });
	const echoOwn = await eventPatch(f, calendarColored.id, { color: "#16a34a", title: "Still calendar colour" });
	assert.equal(echoOwn.status, 200);
	assert.equal(f.sqlite.prepare("SELECT use_calendar_color FROM calendar_events WHERE id = ?").get(calendarColored.id).use_calendar_color, 1);
});

test("untouched calendar picker follows the server default and unknown calendars stay unselected", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	const life = await createCalendar(f, { name: "Life" });
	await app.calendarPatch(calendarRequest(f, "PATCH", `/${work.id}`, { isDefault: true }), calendarParams(work.id));
	const first = await createEvent(f, { title: "No id one" });
	assert.equal(first.calendarId, work.id);
	await app.calendarPatch(calendarRequest(f, "PATCH", `/${life.id}`, { isDefault: true }), calendarParams(life.id));
	const second = await createEvent(f, { title: "No id two" });
	assert.equal(second.calendarId, life.id);

	const calendars = [
		{ id: "cal:u1", isBase: true, isVisible: true, color: "#2563eb", name: "Base" },
		{ id: work.id, isBase: false, isVisible: true, color: "#16a34a", name: "Work" },
	];
	assert.equal(app.eventKnownCalendarId({ calendarId: work.id }, calendars), work.id);
	assert.equal(app.eventKnownCalendarId({ calendarId: "cal:u1:missing" }, calendars), null);
	assert.equal(app.eventKnownCalendarId({ calendarId: null }, calendars), "cal:u1");
	assert.equal(app.calendarChoicePayload(null, null), undefined);
	assert.equal(app.calendarChoicePayload(null, work.id), work.id);
	assert.equal(app.calendarChoicePayload(work.id, work.id), undefined);
	assert.equal(app.calendarChoicePayload(work.id, life.id), life.id);
	assert.equal(app.calendarChoicePayload(null, life.id), life.id);
});

test("assistant review preview names calendars and rejects unknown ids before approval", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	const baseEvent = await createEvent(f, { title: "Existing", calendarId: "cal:u1" });
	const context = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Europe/Berlin" }, confirmed: false, origin: "chat" };
	const preview = async (proposal) => {
		const url = new URL(proposal.reviewUrl, ORIGIN);
		const token = url.searchParams.get("token");
		const response = await app.calendarConfirmationGet(new Request(`${ORIGIN}/api/agent/calendar-confirmation?token=${encodeURIComponent(token)}`, { headers: f.auth }));
		return { response, body: await response.json() };
	};

	const createProposal = await app.runCalendarTool(context, "create_event", { title: "Proposed", calendarId: work.id, startsAt: "2030-01-09T10:00:00.000Z", endsAt: "2030-01-09T11:00:00.000Z" });
	const createPreview = await preview(createProposal);
	assert.equal(createPreview.response.status, 200, JSON.stringify(createPreview.body));
	assert.equal(createPreview.body.events[0].calendar, "Work");
	assert.equal(createPreview.body.changes[0].calendar, "Work");
	assert.equal("calendarId" in createPreview.body.changes[0], false);

	const updateProposal = await app.runCalendarTool(context, "update_events", { updates: [{ eventId: baseEvent.id, calendarId: work.id, title: "Moved" }] });
	const updatePreview = await preview(updateProposal);
	assert.equal(updatePreview.response.status, 200, JSON.stringify(updatePreview.body));
	assert.equal(updatePreview.body.events[0].calendar, "Work");
	assert.equal(updatePreview.body.changes[0].calendar, "Work");
	assert.equal("calendarId" in updatePreview.body.changes[0], false);

	const unknownProposal = await app.runCalendarTool(context, "update_events", { updates: [{ eventId: baseEvent.id, calendarId: "cal:u1:missing" }] });
	const unknownPreview = await preview(unknownProposal);
	assert.equal(unknownPreview.response.status, 409);
	assert.match(unknownPreview.body.error, /Calendar not found/);
});

test("a moved CalDAV occurrence refuses a calendar change instead of ignoring it", async (t) => {
	const f = await fixture(t);
	const life = await createCalendar(f, { name: "Life" });
	const series = await createEvent(f, { title: "DAV series", calendarId: "cal:u1", repeat: "daily" });
	f.sqlite.prepare("UPDATE calendar_events SET dav_object_id = id WHERE id = ?").run(series.id);
	assert.equal(f.sqlite.prepare("SELECT dav_object_id FROM calendar_events WHERE id = ?").get(series.id).dav_object_id, series.id);
	const occurrenceMs = new Date(series.startsAt).getTime();
	const response = await eventPatch(f, `${series.id}@${occurrenceMs}`, {
		title: "Moved DAV occurrence", calendarId: life.id, moveOccurrenceToPast: true,
		startsAt: "2020-01-01T10:00:00.000Z", endsAt: "2020-01-01T11:00:00.000Z",
	});
	assert.equal(response.status, 409, await response.clone().text());
	assert.match((await response.json()).error, /CalDAV series/);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(life.id).n, 0);
});

test("deleting a calendar moves or deletes events in pages, closes rooms before deleting and retries safely", async (t) => {
	const f = await fixture(t);
	const bulk = await createCalendar(f, { name: "Bulk" });
	const archive = await createCalendar(f, { name: "Archive" });
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, calendar_id, use_calendar_color, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, ?, 1, 1, 1)");
	for (let index = 0; index < 105; index += 1) insert.run(`bulk_${index}`, `Bulk ${index}`, 1_900_000_000_000 + index, 1_900_000_000_100 + index, bulk.id);
	const deleteAll = async (id, body) => {
		let deleted = 0, moved = 0, pages = 0;
		for (;;) {
			const response = await app.calendarDelete(calendarRequest(f, "DELETE", `/${id}`, body), calendarParams(id));
			assert.equal(response.status, 200, await response.clone().text());
			const data = await response.json();
			deleted += data.deleted; moved += data.moved; pages += 1;
			assert.ok(data.deleted <= 50 && data.moved <= 50);
			if (data.done) return { deleted, moved, pages };
			assert.equal(data.done, false);
			if (pages > 10) assert.fail("delete loop did not finish");
		}
	};

	const removed = await deleteAll(bulk.id, { mode: "delete" });
	assert.deepEqual(removed, { deleted: 105, moved: 0, pages: 3 });
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(bulk.id).n, 0);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE id = ?").get(bulk.id).n, 0);
	assert.equal(globalThis.__calendarCancelled.length, 105);
	assert.ok(globalThis.__calendarCancelled.includes("bulk_104"));
	assert.equal(globalThis.__calendarCancelCalls.length, 3, "one bounded meeting batch per request");
	assert.ok(globalThis.__calendarCancelCalls.every((ids) => ids.length <= 50));

	const movable = await createCalendar(f, { name: "Movable" });
	const one = await createEvent(f, { title: "One", calendarId: movable.id });
	const two = await createEvent(f, { title: "Two", calendarId: movable.id });
	globalThis.__calendarCancelled.length = 0;
	const moved = await app.calendarDelete(calendarRequest(f, "DELETE", `/${movable.id}`, { mode: "move", targetId: archive.id }), calendarParams(movable.id));
	assert.equal(moved.status, 200, await moved.clone().text());
	assert.deepEqual(await moved.json(), { ok: true, done: true, deleted: 0, moved: 2 });
	assert.deepEqual([one, two].map((event) => f.sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE id = ?").get(event.id).calendar_id), [archive.id, archive.id]);
	assert.equal(globalThis.__calendarCancelled.length, 0);

	// A failure before rows are removed leaves the calendar and its events for a retry.
	const retry = await createCalendar(f, { name: "Retry" });
	const keepOne = await createEvent(f, { title: "Keep one", calendarId: retry.id });
	const keepTwo = await createEvent(f, { title: "Keep two", calendarId: retry.id });
	globalThis.__calendarFailCancel = true;
	globalThis.__calendarCancelled.length = 0;
	await assert.rejects(() => app.calendarDelete(calendarRequest(f, "DELETE", `/${retry.id}`, { mode: "delete" }), calendarParams(retry.id)), /cancel failed/);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(retry.id).n, 2);
	const second = await app.calendarDelete(calendarRequest(f, "DELETE", `/${retry.id}`, { mode: "delete" }), calendarParams(retry.id));
	assert.equal(second.status, 200, await second.clone().text());
	assert.deepEqual(await second.json(), { ok: true, done: true, deleted: 2, moved: 0 });
	assert.deepEqual(globalThis.__calendarCancelled.sort(), [keepOne.id, keepTwo.id].sort());

	for (const [body, status, code] of [
		[{}, 400, "invalidInput"],
		[{ mode: "move" }, 400, "invalidInput"],
		[{ mode: "move", targetId: "__same" }, 400, "sameCalendar"],
		[{ mode: "move", targetId: "cal:u1:missing" }, 404, "destinationNotFound"],
	]) {
		const fresh = await createCalendar(f, { name: `Temp ${code} ${status}` });
		const payload = body.mode === "move" && body.targetId === "__same" ? { ...body, targetId: fresh.id } : body;
		const response = await app.calendarDelete(calendarRequest(f, "DELETE", `/${fresh.id}`, payload), calendarParams(fresh.id));
		assert.equal(response.status, status, JSON.stringify(payload));
		assert.equal((await response.json()).code, code);
	}
});

test("calendar feed lists all calendars or one", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	await createEvent(f, { title: "Base event", calendarId: "cal:u1" });
	await createEvent(f, { title: "Work event", calendarId: work.id });
	await app.calendarPatch(calendarRequest(f, "PATCH", `/${work.id}`, { isVisible: false }), calendarParams(work.id));
	const key = await issueKey(f, ["calendar:read"]);
	const feed = async (query = "") => app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(key)}${query}`));

	const all = await (await feed()).text();
	assert.match(all, /Base event/);
	assert.match(all, /Work event/);
	const onlyWork = await feed(`&calendar=${encodeURIComponent(work.id)}`);
	assert.equal(onlyWork.status, 200);
	const workBody = await onlyWork.text();
	assert.doesNotMatch(workBody, /Base event/);
	assert.match(workBody, /Work event/);
	assert.match(workBody, /X-WR-CALNAME:Work/);
	const onlyBase = await (await feed("&calendar=cal:u1")).text();
	assert.match(onlyBase, /Base event/);
	assert.doesNotMatch(onlyBase, /Work event/);
	const bySlug = await (await feed("&calendar=work")).text();
	assert.match(bySlug, /Work event/);
	assert.doesNotMatch(bySlug, /Base event/);
	assert.equal((await feed("&calendar=cal:u1:missing")).status, 404);
	assert.equal((await feed("&calendar=cal:u2:work")).status, 404);
});

test("calendar import targets an existing calendar or creates one from the file", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	const newImport = await app.importPost(importRequest(f, {
		source: { name: "Team.ics", color: "#16a34a", newCalendar: true },
		options: { reminders: true, skipDeclined: true },
		groups: [group("team-1@example.test")],
	}));
	assert.equal(newImport.status, 200, await newImport.clone().text());
	assert.equal((await newImport.json()).imported, 1);
	const created = f.sqlite.prepare("SELECT id, display_name, color FROM dav_collections WHERE user_id = 'u1' AND display_name = 'Team.ics'").get();
	assert.ok(created, "the new calendar exists");
	assert.equal(created.color, "#16a34aff");
	let row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color, color FROM calendar_events WHERE uid = 'team-1@example.test'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color, row.color], [created.id, 1, "#16a34a"]);

	const repeatImport = await app.importPost(importRequest(f, {
		source: { name: "Team.ics", color: "#16a34a", newCalendar: true },
		options: {},
		groups: [group("team-2@example.test")],
	}));
	assert.equal(repeatImport.status, 200);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE user_id = 'u1' AND display_name = 'Team.ics'").get().n, 1);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE uid = 'team-2@example.test'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color], [created.id, 1]);

	const existingImport = await app.importPost(importRequest(f, {
		source: { name: "Old.ics", color: "#dc2626", calendarId: work.id },
		options: {},
		groups: [group("old-1@example.test")],
	}));
	assert.equal(existingImport.status, 200);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color, color FROM calendar_events WHERE uid = 'old-1@example.test'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color, row.color], [work.id, 1, "#dc2626"]);

	const baseImport = await app.importPost(importRequest(f, {
		source: { name: "Base.ics", color: "#0d9488", calendarId: "cal:u1" },
		options: {},
		groups: [group("base-1@example.test")],
	}));
	assert.equal(baseImport.status, 200);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE uid = 'base-1@example.test'").get();
	assert.deepEqual([row.calendar_id, row.use_calendar_color], [null, 1]);

	// A long CJK file name is cut to the 255-byte limit instead of failing with invalidName.
	const longName = "予定表".repeat(35);
	const longImport = await app.importPost(importRequest(f, {
		source: { name: longName, color: "#16a34a", newCalendar: true },
		options: {},
		groups: [group("long-1@example.test")],
	}));
	assert.equal(longImport.status, 200, await longImport.clone().text());
	const longCalendar = f.sqlite.prepare("SELECT opacity_placeholder FROM (SELECT display_name AS opacity_placeholder FROM dav_collections WHERE user_id = 'u1' AND kind = 'calendar' AND display_name LIKE '予定表%' LIMIT 1)").get();
	assert.ok(longCalendar, "the long-named calendar was created");
	assert.ok(Buffer.byteLength(longCalendar.opacity_placeholder, "utf8") <= 255);

	// After renaming the calendar or importing an event that exists elsewhere, "new calendar" must not stay empty.
	const beforeRepeat = f.sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE user_id = 'u1' AND kind = 'calendar'").get().n;
	f.sqlite.prepare("UPDATE dav_collections SET display_name = 'Renamed Team' WHERE id = ?").run(created.id);
	const duplicateImport = await app.importPost(importRequest(f, {
		source: { name: "Team.ics", color: "#16a34a", newCalendar: true },
		options: {},
		groups: [group("team-1@example.test")],
	}));
	assert.equal(duplicateImport.status, 200);
	assert.equal((await duplicateImport.json()).imported, 0);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE user_id = 'u1' AND kind = 'calendar'").get().n, beforeRepeat);
	row = f.sqlite.prepare("SELECT calendar_id FROM calendar_events WHERE uid = 'team-1@example.test'").get();
	assert.equal(row.calendar_id, created.id);
	const elsewhereImport = await app.importPost(importRequest(f, {
		source: { name: "Elsewhere.ics", color: "#16a34a", newCalendar: true },
		options: {},
		groups: [group("old-1@example.test")],
	}));
	assert.equal(elsewhereImport.status, 200);
	assert.equal((await elsewhereImport.json()).imported, 0);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE user_id = 'u1' AND display_name = 'Elsewhere.ics'").get().n, 0);

	const unknown = await app.importPost(importRequest(f, {
		source: { name: "Nope.ics", calendarId: "cal:u1:missing" },
		options: {},
		groups: [group("nope@example.test")],
	}));
	assert.equal(unknown.status, 404);
	assert.equal((await unknown.json()).code, "notFound");

	const limitedKey = await issueKey(f, ["calendar:write", "calendar:read"], ["mb1"]);
	const forbidden = await app.importPost(importRequest(f, {
		source: { name: "Key.ics", color: "#16a34a", newCalendar: true },
		options: {},
		groups: [group("key@example.test")],
	}, { Authorization: `Bearer ${limitedKey}` }));
	assert.equal(forbidden.status, 403);
	assert.equal((await forbidden.json()).code, "forbidden");

	const parsed = app.readCalendarImportBody({ source: { name: "x", calendarId: "a", newCalendar: true }, groups: ["g"] });
	assert.match(parsed.error, /not both/);
});

test("assistant tools list calendars and place or move events", async (t) => {
	const f = await fixture(t);
	const work = await createCalendar(f, { name: "Work" });
	await app.calendarPatch(calendarRequest(f, "PATCH", `/${work.id}`, { isDefault: true }), calendarParams(work.id));
	const context = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Europe/Berlin" }, confirmed: true, origin: "auto" };

	const listed = await app.runCalendarTool(context, "get_calendars", {});
	assert.deepEqual(listed.calendars.map((calendar) => calendar.id), ["cal:u1", work.id]);
	assert.equal(listed.calendars.find((calendar) => calendar.id === work.id).isDefault, true);

	const defaultCreated = await app.runCalendarTool(context, "create_event", { title: "Tool default", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z" });
	assert.equal(f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE id = ?").get(defaultCreated.eventId).calendar_id, work.id);
	const colored = await app.runCalendarTool(context, "create_event", { title: "Tool colored", color: "#16a34a", calendarId: "cal:u1", startsAt: "2030-01-07T12:00:00.000Z", endsAt: "2030-01-07T13:00:00.000Z" });
	let row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color, color FROM calendar_events WHERE id = ?").get(colored.eventId);
	assert.deepEqual([row.calendar_id, row.use_calendar_color, row.color], [null, 0, "#16a34a"]);

	const moved = await app.runCalendarTool(context, "update_events", { updates: [{ eventId: colored.eventId, calendarId: work.id }] });
	assert.deepEqual(moved.eventIds, [colored.eventId]);
	row = f.sqlite.prepare("SELECT calendar_id, use_calendar_color FROM calendar_events WHERE id = ?").get(colored.eventId);
	assert.deepEqual([row.calendar_id, row.use_calendar_color], [work.id, 0]);

	await assert.rejects(() => app.runCalendarTool(context, "update_events", { updates: [{ eventId: colored.eventId, calendarId: "cal:u1:missing" }] }), /Calendar not found/);

	const schedule = await app.runCalendarTool(context, "get_schedule", { start: "2030-01-07T00:00:00.000Z", end: "2030-01-08T00:00:00.000Z" });
	assert.equal(schedule.events.length, 2);

	const proposed = await app.runCalendarTool({ ...context, confirmed: false, origin: "chat" }, "create_event", { title: "Proposed", calendarId: work.id, startsAt: "2030-01-09T10:00:00.000Z", endsAt: "2030-01-09T11:00:00.000Z" });
	assert.equal(proposed.status, "confirmation_required");
});

test("old database without migration 0005: calendar routes fail clearly and events keep today's behaviour", async (t) => {
	const f = await fixture(t, { migrations: OLD_MIGRATIONS });
	const seededEvent = await createEvent(f, { title: "Old event" });
	assert.equal("calendarId" in seededEvent, false);
	assert.equal("calendar_id" in f.sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(seededEvent.id), false);

	const list = await (await app.calendarsGet(calendarRequest(f, "GET", ""))).json();
	assert.equal(list.canManage, false);
	assert.equal(list.calendars.length, 1);
	assert.equal(list.calendars[0].eventCount, 1);

	const create = await app.calendarsPost(calendarRequest(f, "POST", "", { name: "Work" }));
	assert.equal(create.status, 503);
	assert.equal((await create.json()).code, "unavailable");
	const patch = await app.calendarPatch(calendarRequest(f, "PATCH", "/cal:u1", { isVisible: false }), calendarParams("cal:u1"));
	assert.equal(patch.status, 503);
	assert.equal((await patch.json()).code, "unavailable");
	const remove = await app.calendarDelete(calendarRequest(f, "DELETE", "/cal:u1", { mode: "delete" }), calendarParams("cal:u1"));
	assert.equal(remove.status, 503);

	const withCalendar = await createEvent(f, { title: "Old with fields", calendarId: "cal:u1:missing", useCalendarColor: false });
	assert.equal(withCalendar.title, "Old with fields");
	const row = f.sqlite.prepare("SELECT * FROM calendar_events WHERE title = 'Old with fields'").get();
	assert.equal("calendar_id" in row, false);
	assert.equal("use_calendar_color" in row, false);

	const patched = await eventPatch(f, seededEvent.id, { title: "Old renamed", calendarId: "cal:u1:missing", useCalendarColor: true });
	assert.equal(patched.status, 200);

	const key = await issueKey(f, ["calendar:read"]);
	const feed = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(key)}&calendar=cal:u1`));
	assert.equal(feed.status, 200);
	assert.match(await feed.text(), /Old renamed/);

	const newImport = await app.importPost(importRequest(f, {
		source: { name: "Old.ics", color: "#16a34a", newCalendar: true }, options: {}, groups: [group("old-db@example.test")],
	}));
	assert.equal(newImport.status, 503);
	const oldImport = await app.importPost(importRequest(f, {
		source: { name: "Old.ics", color: "#16a34a", calendarId: "cal:u1:missing" }, options: {}, groups: [group("old-db@example.test")],
	}));
	assert.equal(oldImport.status, 200);
	assert.equal("calendar_id" in f.sqlite.prepare("SELECT * FROM calendar_events WHERE uid = 'old-db@example.test'").get(), false);

	const context = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "UTC" }, confirmed: true, origin: "auto" };
	const listed = await app.runCalendarTool(context, "get_calendars", {});
	assert.equal(listed.calendars.length, 1);
	const toolEvent = await app.runCalendarTool(context, "create_event", { title: "Old tool", calendarId: "cal:u1:missing", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z" });
	assert.equal("calendar_id" in f.sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(toolEvent.eventId), false);
});

test("event colours stay readable for arbitrary hex values and hidden calendars filter events", async () => {
	const colors = ["#000000", "#ffffff", "#777777", "#808080", "#7f7f7f", "#ffff00", "#ff0000", "#00ff00", "#0000ff", "#00ffff", "#ff00ff", "#123456", "#fedcba", "#2563eb", "#7c3aed", "#db2777", "#dc2626", "#ea580c", "#d97706", "#16a34a", "#0d9488", "#f97316", "#800080", "#ffc0cb", "#40e0d0"];
	for (const color of colors) {
		const text = app.readableTextColor(color);
		assert.ok(app.contrastRatio(color, text) >= 4.5, `${color} with ${text}`);
	}
	assert.equal(app.readableTextColor("#000000"), "#ffffff");
	assert.equal(app.opaqueColor("#abc"), "#aabbcc");
	assert.equal(app.opaqueColor("#12345680"), "#123456");
	assert.ok(app.contrastRatio(app.opaqueColor("#12345680"), app.readableTextColor("#12345680")) >= 4.5);

	const calendars = [
		{ id: "cal:u1", isBase: true, isVisible: true, color: "#2563eb", name: "Base" },
		{ id: "cal:u1:work", isBase: false, isVisible: false, color: "#aa5500", name: "Work" },
	];
	assert.equal(app.eventDisplayColor({ color: "#dc2626", calendarId: "cal:u1:work", useCalendarColor: true }, calendars), "#aa5500");
	assert.equal(app.eventDisplayColor({ color: "#dc2626", calendarId: "cal:u1:work", useCalendarColor: false }, calendars), "#dc2626");
	assert.equal(app.eventDisplayColor({ color: "#dc2626", calendarId: "cal:u1:missing", useCalendarColor: true }, calendars), "#2563eb");
	assert.equal(app.eventDisplayColor({ color: "#dc2626", useCalendarColor: true }, calendars), "#2563eb");
	assert.equal(app.eventDisplayColor({ color: "#dc2626", useCalendarColor: true }, null), "#dc2626");
	const events = [
		{ id: "base", calendarId: null },
		{ id: "work", calendarId: "cal:u1:work" },
		{ id: "dangling", calendarId: "cal:u1:gone" },
	];
	assert.deepEqual(app.visibleEvents(events, calendars).map((event) => event.id), ["base", "dangling"]);
	assert.equal(app.visibleEvents(events, null).length, 3);
	assert.equal(app.eventIsVisible({ calendarId: "cal:u1:work" }, calendars), false);
	assert.equal(app.eventBlockPresentation("#2563eb", false).className, "bg-blue-600 text-white");
	assert.equal(app.eventBlockPresentation("#2563eb", true).className, "bg-blue-200 text-blue-900");
	assert.equal(app.eventBlockPresentation("#16a34a", false).className, "bg-green-600 text-white");
	assert.equal(app.eventBlockPresentation("#16a34a", true).className, "bg-green-200 text-green-900");
	const current = app.eventBlockPresentation("#aa5500", false);
	assert.equal(current.className, "");
	assert.equal(current.style.color, "#ffffff");
	assert.ok(app.contrastRatio(current.style.backgroundColor, current.style.color) >= 4.5);
	const past = app.eventBlockPresentation("#aa5500", true);
	assert.equal(past.className, "");
	assert.match(past.style.backgroundColor, /^color-mix\(in srgb, #aa5500 22%, var\(--color-surface\)\)$/);
	assert.match(past.style.color, /^color-mix\(in srgb, #aa5500 38%, var\(--color-fg\)\)$/);
	assert.notEqual(past.style.color, "var(--color-fg)");
	for (const light of ["#ffffff", "#ffff00", "#fedcba", "#ffc0cb"]) {
		const block = app.eventBlockPresentation(light, false);
		assert.equal(block.className, "");
		assert.equal(block.style.color, "#ffffff");
		assert.ok(app.contrastRatio(block.style.backgroundColor, "#ffffff") >= 4.5, `${light} darkens for white text`);
		assert.notEqual(block.style.backgroundColor.toLowerCase(), light, `${light} is darkened for display`);
	}
});
