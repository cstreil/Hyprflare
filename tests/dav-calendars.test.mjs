import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("dav-calendars", `
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { createCalendar, updateCalendar, setDefaultCalendar, deleteCalendar, listCalendars, getCalendarBySlug } from "./src/lib/calendar/calendars.ts";
	export { calendarMultipleReady, calendarSchemaReady } from "./src/lib/calendar/uid.ts";
	export { forgetPluginStates } from "./src/lib/plugins/state.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__davEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/activity/record": `
			export const recordActivity = async (_env, input) => { (globalThis.__davActivities ??= []).push(input); };
			export const recordActivities = async (_env, inputs) => { (globalThis.__davActivities ??= []).push(...inputs); };
			export const isActivityOn = async () => false;
			export const recordAccessDenied = async () => {};
			export const markForwardDraft = async () => {};
			export const recordForwardSent = async () => {};
			export const recordEditSession = async () => {};
		`,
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
const MIGRATIONS = ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox", "0005_multiple_calendars"];
const pluginStatements = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function migratePlugin(sqlite, names = MIGRATIONS) {
	for (const name of names) for (const statement of pluginStatements(name)) sqlite.exec(statement);
}
const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'one@example.test', 'h', 'One', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'two@example.test', 'h', 'Two', 'user', 1, 'Europe/Berlin', 1);
	UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default';
`;

async function fixture(t, { pluginMigrations = true } = {}) {
	app.clearApiKeyVerificationCache();
	app.clearDavEnabledCache();
	globalThis.__davActivities = [];
	const created = await newDatabase(t, "");
	if (pluginMigrations) migratePlugin(created.sqlite);
	created.sqlite.exec(SEED);
	created.env.BUCKET = memoryBucket();
	globalThis.__davEnv = created.env;
	t.after(() => { delete globalThis.__davEnv; delete globalThis.__davActivities; app.clearApiKeyVerificationCache(); app.clearDavEnabledCache(); });
	const key = await app.generateAppPassword();
	created.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(key.prefix, key.hash, key.sha256);
	created.basic = `Basic ${Buffer.from(`one@example.test:${key.fullKey}`).toString("base64")}`;
	return created;
}

const call = (f, method, path, { body, headers = {}, authenticated = true } = {}) =>
	app.handleDavRequest(new Request(`${ORIGIN}${path}`, { method, body, headers: { ...(authenticated ? { Authorization: f.basic } : {}), ...headers } }), f.env);
const propfind = (f, path, props, depth = "0", headers = {}) => call(f, "PROPFIND", path, {
	body: `<?xml version="1.0"?><A:propfind xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:ICAL="http://apple.com/ns/ical/"><A:prop>${props}</A:prop></A:propfind>`,
	headers: { Depth: depth, "Content-Type": "application/xml", ...headers },
});
const report = (f, path, body, depth = "1") => call(f, "REPORT", path, {
	body: `<?xml version="1.0"?>${body}`,
	headers: { Depth: depth, "Content-Type": "application/xml" },
});
const sync = (f, path, token) => report(f, path, `<A:sync-collection xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:ICAL="http://apple.com/ns/ical/"><A:sync-token>${token}</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`, "0");
const putEvent = (f, path, body, headers = {}) => call(f, "PUT", path, { body, headers: { "Content-Type": "text/calendar; charset=utf-8", ...headers } });
const hrefs = (text) => [...text.matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((match) => match[1]);
const liveHrefs = (text) => [...text.matchAll(/<D:href>([^<]*)<\/D:href><D:propstat>/g)].map((match) => match[1]);
const goneHrefs = (text) => [...text.matchAll(/<D:href>([^<]*)<\/D:href><D:status>HTTP\/1\.1 404/g)].map((match) => match[1]);
const syncToken = (text) => text.match(/<D:sync-token>([^<]*)<\/D:sync-token>/)?.[1];
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const eventBody = (uid, summary, extra = []) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", `SUMMARY:${summary}`, ...extra, "END:VEVENT", "END:VCALENDAR");
const eventRows = (sqlite, idOrUid) => sqlite.prepare("SELECT id, calendar_id, use_calendar_color, color FROM calendar_events WHERE id = ? OR uid = ? OR dav_object_id = ? ORDER BY id").all(idOrUid, idOrUid, idOrUid);

test("home set lists every calendar with its properties; unknown and foreign slugs are 404", async (t) => {
	const f = await fixture(t);
	const slug = "11111111-2222-3333-4444-555555555555";
	assert.equal((await call(f, "MKCALENDAR", `/dav/calendars/u1/${slug}/`, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><C:mkcalendar xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:" xmlns:ICAL="http://apple.com/ns/ical/"><D:set><D:prop><D:displayname>Work</D:displayname><ICAL:calendar-color symbolic-color="custom">#FF9500FF</ICAL:calendar-color><ICAL:calendar-order>7</ICAL:calendar-order><C:calendar-description>Team events</C:calendar-description><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>` })).status, 201);
	const row = f.sqlite.prepare("SELECT id, kind, display_name, description, color, sort_order FROM dav_collections WHERE id = ?").get(`cal:u1:${slug}`);
	assert.deepEqual(row, { id: `cal:u1:${slug}`, kind: "calendar", display_name: "Work", description: "Team events", color: "#ff9500ff", sort_order: 7 });

	const patched = await call(f, "PROPPATCH", `/dav/calendars/u1/${slug}/`, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:ICAL="http://apple.com/ns/ical/"><D:set><D:prop><ICAL:calendar-color symbolic-color="custom">#34C759</ICAL:calendar-color></D:prop></D:set></D:propertyupdate>` });
	assert.equal(patched.status, 207);
	assert.match(await patched.text(), /<D:status>HTTP\/1\.1 200 OK<\/D:status>/);
	assert.equal(f.sqlite.prepare("SELECT color FROM dav_collections WHERE id = ?").get(`cal:u1:${slug}`).color, "#34c759ff");

	const home = await propfind(f, "/dav/calendars/u1/", "<A:resourcetype/><A:displayname/><ICAL:calendar-color/><ICAL:calendar-order/><C:calendar-description/><A:sync-token/>", "1");
	assert.equal(home.status, 207);
	const button = await home.text();
	assert.deepEqual(hrefs(button), ["/dav/calendars/u1/", "/dav/calendars/u1/default/", `/dav/calendars/u1/${slug}/`]);
	assert.match(button, /<D:displayname>Work<\/D:displayname>/);
	assert.match(button, /<ICAL:calendar-color>#34c759<\/ICAL:calendar-color>/);
	assert.match(button, /<ICAL:calendar-order>7<\/ICAL:calendar-order>/);
	assert.match(button, /<C:calendar-description>Team events<\/C:calendar-description>/);
	const workToken = button.match(new RegExp(`<D:href>/dav/calendars/u1/${slug}/</D:href>.*?<D:sync-token>([^<]*)</D:sync-token>`, "s"))[1];
	const baseToken = button.match(/<D:href>\/dav\/calendars\/u1\/default\/<\/D:href>.*?<D:sync-token>([^<]*)<\/D:sync-token>/s)[1];
	assert.match(workToken, new RegExp(`/dav/sync/cal%3Au1%3A${slug}/`));
	assert.match(baseToken, /\/dav\/sync\/cal%3Au1\//);
	assert.equal(workToken.split("/").at(-2), baseToken.split("/").at(-2), "one epoch from the shared stream");
	assert.notEqual(workToken.split("/").at(-3), baseToken.split("/").at(-3), "the token text names the calendar");

	for (const path of ["/dav/calendars/u1/nope/", "/dav/calendars/u1/u1/", `/dav/calendars/u2/${slug}/`, "/dav/calendars/u2/default/"]) {
		assert.equal((await propfind(f, path, "<A:displayname/>")).status, 404, path);
		assert.equal((await call(f, "GET", path)).status, 404, path);
	}
	// MKCALENDAR with another component set is refused; MKCOL stays refused.
	const todo = await call(f, "MKCALENDAR", "/dav/calendars/u1/todo/", { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><C:mkcalendar xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:set><D:prop><C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>` });
	assert.equal(todo.status, 403);
	assert.match(await todo.text(), /<C:supported-calendar-component\/>/);
	assert.equal(f.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = 'cal:u1:todo'").get(), undefined);
	assert.equal((await call(f, "MKCOL", "/dav/calendars/u1/other/")).status, 403);
});

test("sync-collection uses the addressed calendar and one stream; collection, notification and other-calendar rows are 404 or absent", async (t) => {
	const f = await fixture(t);
	const basePath = "/dav/calendars/u1/default/";
	const baseToken = syncToken(await (await sync(f, basePath, "")).text());
	const work = (await app.createCalendar(f.db, "u1", { name: "Work", color: "#ff0000" })).calendar.id;
	const workPath = `/dav/calendars/u1/${work.split(":").at(-1)}/`;
	const workToken = syncToken(await (await sync(f, workPath, "")).text());
	assert.match(baseToken, /\/dav\/sync\/cal%3Au1\//);
	assert.match(workToken, /\/dav\/sync\/cal%3Au1%3Awork\//);

	// A calendar row and a notification row created after the token must never appear as members.
	assert.equal((await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:ICAL="http://apple.com/ns/ical/"><D:set><D:prop><ICAL:calendar-order>3</ICAL:calendar-order></D:prop></D:set></D:propertyupdate>` })).status, 207);
	f.sqlite.prepare("INSERT INTO calendar_event_notifications (id, user_id, created_at, type, calendar_event_id) VALUES ('ntf_test', 'u1', 1, 'updated', 'missing')").run();

	assert.equal((await putEvent(f, "/dav/calendars/u1/default/base1.ics", eventBody("base-1@test", "Base one"))).status, 201);
	assert.equal((await putEvent(f, `${workPath}work1.ics`, eventBody("work-1@test", "Work one"))).status, 201);
	assert.equal((await putEvent(f, "/dav/calendars/u1/default/base2.ics", eventBody("base-2@test", "Base two"))).status, 201);

	const baseAfter = await (await sync(f, "/dav/calendars/u1/default/", baseToken)).text();
	assert.deepEqual(liveHrefs(baseAfter).sort(), ["/dav/calendars/u1/default/base1.ics", "/dav/calendars/u1/default/base2.ics"]);
	assert.deepEqual(goneHrefs(baseAfter), ["/dav/calendars/u1/default/work1.ics"], "a change in another calendar is reported gone");
	assert.doesNotMatch(baseAfter, /ntf_test|cal%3Au1%3Awork|<D:href>[^<]*cal:u1:/);

	// Depth 1, multiget and calendar-query read only the addressed calendar.
	const workList = await (await propfind(f, workPath, "<A:getetag/>", "1")).text();
	assert.deepEqual(hrefs(workList).slice(1), [`${workPath}work1.ics`]);
	const baseList = await (await propfind(f, "/dav/calendars/u1/default/", "<A:getetag/>", "1")).text();
	assert.deepEqual(hrefs(baseList).slice(1).sort(), ["/dav/calendars/u1/default/base1.ics", "/dav/calendars/u1/default/base2.ics"]);
	const multigetBody = `<C:calendar-multiget xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><A:prop><A:getetag/><C:calendar-data/></A:prop><A:href>${workPath}work1.ics</A:href><A:href>/dav/calendars/u1/default/base1.ics</A:href><A:href>${workPath}missing.ics</A:href></C:calendar-multiget>`;
	const multiget = await (await report(f, workPath, multigetBody, "0")).text();
	assert.deepEqual(liveHrefs(multiget), [`${workPath}work1.ics`]);
	assert.deepEqual(goneHrefs(multiget).sort(), ["/dav/calendars/u1/default/base1.ics", `${workPath}missing.ics`]);
	const queryBody = `<C:calendar-query xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><A:prop><A:getetag/></A:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="20300101T000000Z" end="20300201T000000Z"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`;
	const workQuery = await (await report(f, workPath, queryBody, "0")).text();
	assert.deepEqual(liveHrefs(workQuery), [`${workPath}work1.ics`]);
	const baseQuery = await (await report(f, "/dav/calendars/u1/default/", queryBody, "0")).text();
	assert.deepEqual(liveHrefs(baseQuery).sort(), ["/dav/calendars/u1/default/base1.ics", "/dav/calendars/u1/default/base2.ics"]);

	// Tokens are not interchangeable between calendars.
	assert.equal((await sync(f, workPath, baseToken)).status, 403);
	assert.equal((await sync(f, "/dav/calendars/u1/default/", workToken)).status, 403);

	// Incremental sync in Work sees base changes as 404 entries, and notification/collection rows stay out.
	const after = await (await sync(f, workPath, workToken)).text();
	assert.deepEqual(liveHrefs(after), [`${workPath}work1.ics`]);
	assert.deepEqual(goneHrefs(after).sort(), [`${workPath}base1.ics`, `${workPath}base2.ics`]);
	assert.doesNotMatch(after, /ntf_test/);
});

test("DAVx5 sync paging over two calendars shares the stream but filters membership", async (t) => {
	const f = await fixture(t);
	const work = (await app.createCalendar(f.db, "u1", { name: "Work" })).calendar.id;
	const workPath = `/dav/calendars/u1/${work.split(":").at(-1)}/`;
	const startBase = syncToken(await (await sync(f, "/dav/calendars/u1/default/", "")).text());
	const startWork = syncToken(await (await sync(f, workPath, "")).text());
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, calendar_id, uid, created_at, updated_at) VALUES (?, 'u1', ?, 1, 2, ?, ?, 1, 1)");
	const object = f.sqlite.prepare("INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, size, created_at, updated_at) VALUES (?, 'u1', 'cal:u1', ?, ?, 0, 1, 1)");
	f.sqlite.exec("BEGIN");
	for (let i = 0; i < 520; i++) {
		const id = `evt${String(i).padStart(4, "0")}`;
		insert.run(id, `Event ${i}`, i < 260 ? null : work, `${id}@test`);
		object.run(id, `${id}.ics`, `${id}@test`);
	}
	f.sqlite.exec("COMMIT");

	const syncPages = async (path, start) => {
		let token = start;
		const pages = [];
		for (let guard = 0; guard < 5; guard++) {
			const response = await sync(f, path, token);
			assert.equal(response.status, 207);
			const text = await response.text();
			pages.push(text);
			token = syncToken(text);
			if (!text.includes("507 Insufficient Storage")) break;
		}
		return { pages, token };
	};
	const base = await syncPages("/dav/calendars/u1/default/", startBase);
	const workPages = await syncPages(workPath, startWork);
	assert.equal(base.pages.length, 2);
	assert.equal(workPages.pages.length, 2);
	assert.match(base.pages[0], /507 Insufficient Storage/);
	assert.match(workPages.pages[0], /507 Insufficient Storage/);
	assert.match(base.token, /\/dav\/sync\/cal%3Au1\//);
	assert.match(workPages.token, /\/dav\/sync\/cal%3Au1%3Awork\//);
	const baseLive = base.pages.flatMap(liveHrefs);
	const workLive = workPages.pages.flatMap(liveHrefs);
	assert.equal(baseLive.length, 260);
	assert.equal(workLive.length, 260);
	assert.ok(baseLive.every((href) => href.startsWith("/dav/calendars/u1/default/")));
	assert.ok(workLive.every((href) => href.includes("/dav/calendars/u1/work/")));
	assert.ok(base.pages.flatMap(goneHrefs).length >= 260, "changes of the other calendar are 404 entries");
	assert.ok(workPages.pages.flatMap(goneHrefs).length >= 260);
	const tokenAtEnd = syncToken(base.pages[1]);
	assert.deepEqual(liveHrefs(await (await sync(f, "/dav/calendars/u1/default/", tokenAtEnd)).text()), []);
});

test("PROPPATCH is all-or-nothing, privileges, Allow and supported-report-set tell the truth, and the limit is 507", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work", description: "Original", color: "#ff0000", sortOrder: 2 });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const failed = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:x"><D:set><D:prop><D:displayname>New name</D:displayname><X:unsupported/></D:prop></D:set></D:propertyupdate>` });
	assert.equal(failed.status, 207);
	const failedText = await failed.text();
	assert.match(failedText, /<unsupported xmlns="urn:x"\/>/);
	assert.match(failedText, /HTTP\/1\.1 403 Forbidden/);
	assert.match(failedText, /HTTP\/1\.1 424 Failed Dependency/);
	assert.match(failedText, /<D:displayname\/>/);
	let row = f.sqlite.prepare("SELECT display_name, description, color, sort_order FROM dav_collections WHERE id = ?").get(work.calendar.id);
	assert.deepEqual(row, { display_name: "Work", description: "Original", color: "#ff0000ff", sort_order: 2 }, "nothing changed on a failed PROPPATCH");

	const invalid = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:ICAL="http://apple.com/ns/ical/"><D:set><D:prop><ICAL:calendar-color>#zzz</ICAL:calendar-color><D:displayname>Changed</D:displayname></D:prop></D:set></D:propertyupdate>` });
	assert.equal(invalid.status, 207);
	const invalidText = await invalid.text();
	assert.match(invalidText, /HTTP\/1\.1 403 Forbidden/);
	assert.match(invalidText, /HTTP\/1\.1 424 Failed Dependency/);
	row = f.sqlite.prepare("SELECT display_name, description, color, sort_order FROM dav_collections WHERE id = ?").get(work.calendar.id);
	assert.equal(row.display_name, "Work");

	const ok = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:ICAL="http://apple.com/ns/ical/"><D:set><D:prop><D:displayname>Renamed</D:displayname><ICAL:calendar-color symbolic-color="red">#00FF00</ICAL:calendar-color><ICAL:calendar-order>9</ICAL:calendar-order><C:calendar-description>Changed</C:calendar-description></D:prop></D:set></D:propertyupdate>` });
	assert.equal(ok.status, 207);
	assert.match(await ok.text(), /HTTP\/1\.1 200 OK/);
	row = f.sqlite.prepare("SELECT display_name, description, color, sort_order FROM dav_collections WHERE id = ?").get(work.calendar.id);
	assert.deepEqual(row, { display_name: "Renamed", description: "Changed", color: "#00ff00ff", sort_order: 9 });

	const props = await (await propfind(f, workPath, "<A:current-user-privilege-set/><A:supported-report-set/>")).text();
	assert.match(props, /<D:privilege><D:write-properties\/><\/D:privilege>/);
	for (const report of ["calendar-multiget", "calendar-query", "sync-collection"]) assert.match(props, new RegExp(`<D:report><[A-Z]+:${report}/></D:report>`));
	const bookProps = await (await propfind(f, "/dav/addressbooks/u1/default/", "<A:current-user-privilege-set/>")).text();
	assert.doesNotMatch(bookProps, /write-properties/);
	const options = await call(f, "OPTIONS", workPath, { authenticated: false });
	assert.match(options.headers.get("Allow"), /PROPPATCH/);
	assert.match(options.headers.get("Allow"), /DELETE/);
	assert.match(options.headers.get("Allow"), /MKCALENDAR/);
	assert.doesNotMatch(options.headers.get("Allow"), /MOVE/);
	const resourceOptions = await call(f, "OPTIONS", `${workPath}x.ics`, { authenticated: false });
	assert.match(resourceOptions.headers.get("Allow"), /MOVE/);
	assert.match(resourceOptions.headers.get("Allow"), /PUT/);
	assert.match(resourceOptions.headers.get("Allow"), /DELETE/);
	assert.doesNotMatch(resourceOptions.headers.get("Allow"), /PROPPATCH|MKCALENDAR/);
	const homeOptions = await call(f, "OPTIONS", "/dav/calendars/u1/", { authenticated: false });
	assert.match(homeOptions.headers.get("Allow"), /MKCALENDAR/);
	assert.doesNotMatch(homeOptions.headers.get("Allow"), /PROPPATCH|MOVE/);
	const bookOptions = await call(f, "OPTIONS", "/dav/addressbooks/u1/default/", { authenticated: false });
	assert.doesNotMatch(bookOptions.headers.get("Allow"), /PROPPATCH|MOVE|MKCALENDAR/);
	assert.match(options.headers.get("DAV"), /calendar-access/);
	assert.match(options.headers.get("DAV"), /addressbook/);

	for (let i = 0; i < 49; i++) f.sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, display_name, created_at, updated_at) VALUES (?, 'u1', 'calendar', ?, 1, 1)").run(`cal:u1:c${i}`, `C${i}`);
	const limited = await call(f, "MKCALENDAR", "/dav/calendars/u1/too-many/", { headers: { "Content-Type": "application/xml" }, body: "" });
	assert.equal(limited.status, 507);
	assert.match(await limited.text(), /number-of-matches-within-limits/);
	// Creating on an existing calendar path is 405, not another calendar.
	assert.equal((await call(f, "MKCALENDAR", workPath)).status, 405);
});

test("DELETE of a calendar removes its events atomically, is logged and refused for base and default; another device sees the events gone", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, calendar_id, uid, attendees, created_at, updated_at) VALUES (?, 'u1', ?, 1, 2, ?, ?, '[]', 1, 1)");
	f.sqlite.exec("BEGIN");
	for (let i = 0; i < 65; i++) insert.run(`w${i}`, `Work ${i}`, work.calendar.id, `w${i}@test`);
	f.sqlite.exec("COMMIT");
	f.sqlite.prepare("INSERT INTO meeting_links (id, user_id, event_id, request_id, provider, status, starts_at, ends_at, created_at, updated_at) VALUES ('ml1', 'u1', 'w0', 'req1', 'test', 'ready', 1, 2, 1, 1)").run();
	const baseToken = syncToken(await (await sync(f, "/dav/calendars/u1/default/", "")).text());
	assert.equal((await call(f, "DELETE", "/dav/calendars/u1/default/")).status, 403);
	assert.equal((await call(f, "DELETE", workPath)).status, 204);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(work.calendar.id).n, 0);
	assert.equal(f.sqlite.prepare("SELECT status FROM meeting_links WHERE id = 'ml1'").get().status, "cancelled");
	assert.equal(f.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(work.calendar.id), undefined);
	assert.equal((await call(f, "GET", workPath)).status, 404);
	assert.equal(globalThis.__davActivities.filter((entry) => entry.type === "calendar.event_deleted").length, 65);
	const baseAfter = await (await sync(f, "/dav/calendars/u1/default/", baseToken)).text();
	assert.ok(goneHrefs(baseAfter).some((href) => href.endsWith("/w0.ics")));

	// A default further calendar cannot be deleted.
	const personal = await app.createCalendar(f.db, "u1", { name: "Personal" });
	assert.equal((await app.setDefaultCalendar(f.db, "u1", personal.calendar.id)).ok, true);
	assert.equal((await call(f, "DELETE", `/dav/calendars/u1/${personal.calendar.slug}/`)).status, 403);

	// An interrupted delete leaves the calendar row so the same DELETE finishes it.
	const temp = await app.createCalendar(f.db, "u1", { name: "Temp" });
	for (let i = 0; i < 3; i++) insert.run(`t${i}`, `Temp ${i}`, temp.calendar.id, `t${i}@test`);
	const partial = await app.deleteCalendar(f.db, "u1", temp.calendar.id, { mode: "delete-events" }, { maxEvents: 1 });
	assert.equal(partial.ok, true);
	assert.equal(partial.done, false);
	assert.ok(f.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(temp.calendar.id));
	assert.equal((await call(f, "DELETE", `/dav/calendars/u1/${temp.calendar.slug}/`)).status, 204);
	assert.equal(f.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(temp.calendar.id), undefined);
});

test("PUT moves an event with the same UID to the addressed calendar, applies colour and body, and DELETE checks membership first", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work", color: "#ff0000" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const basePath = "/dav/calendars/u1/default/";

	// New event goes to the addressed calendar; no COLOR means calendar colour.
	assert.equal((await putEvent(f, `${workPath}one.ics`, eventBody("one@test", "One"))).status, 201);
	let row = eventRows(f.sqlite, "one@test")[0];
	assert.deepEqual({ calendar_id: row.calendar_id, use_calendar_color: row.use_calendar_color }, { calendar_id: work.calendar.id, use_calendar_color: 1 });
	assert.doesNotMatch(await (await call(f, "GET", `${workPath}one.ics`)).text(), /(?:^|\r\n)COLOR:/);

	// A COLOR the client sends is chosen; the calendar's own colour is not.
	assert.equal((await putEvent(f, `${workPath}one.ics`, eventBody("one@test", "One", ["COLOR:#00ff00"]))).status, 204);
	row = eventRows(f.sqlite, "one@test")[0];
	assert.deepEqual({ use: row.use_calendar_color, color: row.color }, { use: 0, color: "#00ff00" });
	assert.match(await (await call(f, "GET", `${workPath}one.ics`)).text(), /COLOR:lime/);
	assert.equal((await putEvent(f, `${workPath}one.ics`, eventBody("one@test", "One", ["COLOR:#ff0000"]))).status, 204);
	row = eventRows(f.sqlite, "one@test")[0];
	assert.equal(row.use_calendar_color, 1);
	assert.doesNotMatch(await (await call(f, "GET", `${workPath}one.ics`)).text(), /(?:^|\r\n)COLOR:/, "the calendar's own colour is not rendered as an event colour");

	// Same UID PUT into another calendar moves it there, with its rows and a new name.
	const recurrence = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:move-me@test", "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", "RRULE:FREQ=DAILY;COUNT=2", "SUMMARY:Old", "END:VEVENT",
		"BEGIN:VEVENT", "UID:move-me@test", "DTSTAMP:20261101T000000Z", "RECURRENCE-ID:20300108T100000Z", "DTSTART:20300108T110000Z", "DTEND:20300108T120000Z", "SUMMARY:Moved", "END:VEVENT",
		"END:VCALENDAR",
	);
	assert.equal((await putEvent(f, `${basePath}old.ics`, recurrence)).status, 201);
	const oldUrl = await call(f, "GET", `${basePath}old.ics`);
	const oldUrlEtag = oldUrl.headers.get("ETag");
	const moved = await putEvent(f, `${workPath}new.ics`, recurrence.replace("SUMMARY:Old", "SUMMARY:New"));
	assert.equal(moved.status, 201, await moved.text());
	const rows = f.sqlite.prepare("SELECT id, calendar_id, dav_object_id FROM calendar_events WHERE uid = 'move-me@test' OR dav_object_id = (SELECT id FROM calendar_events WHERE uid = 'move-me@test') ORDER BY id").all();
	assert.ok(rows.length >= 2);
	assert.ok(rows.every((r) => r.calendar_id === work.calendar.id), "the master and its overrides moved together");
	assert.equal(f.sqlite.prepare("SELECT name FROM dav_calendar_objects WHERE id IN (SELECT id FROM calendar_events WHERE uid = 'move-me@test')").get().name, "new.ics");
	assert.ok(f.sqlite.prepare("SELECT 1 FROM dav_changes WHERE object_key = 'dav~old.ics'").get(), "the old name got a tombstone");
	assert.equal((await call(f, "GET", `${basePath}old.ics`)).status, 404);
	assert.match(await (await call(f, "GET", `${workPath}new.ics`)).text(), /SUMMARY:New/);

	// A stale DELETE on the old URL is 404 before any precondition, and does not touch the moved event.
	assert.equal((await call(f, "DELETE", `${basePath}old.ics`, { headers: { "If-Match": oldUrlEtag } })).status, 404);
	assert.ok(f.sqlite.prepare("SELECT 1 FROM calendar_events WHERE uid = 'move-me@test'").get());

	// PUT with the same UID and same name moves between calendars without a rename, even under If-None-Match: *.
	assert.equal((await putEvent(f, `${workPath}same.ics`, eventBody("same@test", "Same"))).status, 201);
	assert.equal((await putEvent(f, `${basePath}same.ics`, eventBody("same@test", "Same"), { "If-None-Match": "*" })).status, 204);
	assert.equal(eventRows(f.sqlite, "same@test")[0].calendar_id, null);
	assert.equal((await call(f, "GET", `${workPath}same.ics`)).status, 404);
	assert.equal((await call(f, "GET", `${basePath}same.ics`)).status, 200);

	// Name collision with another UID in another calendar is 409; in the same calendar it stays 403 no-uid-conflict.
	assert.equal((await putEvent(f, `${basePath}collide.ics`, eventBody("collide-a@test", "A"))).status, 201);
	const cross = await putEvent(f, `${workPath}collide.ics`, eventBody("collide-b@test", "B"));
	assert.equal(cross.status, 409);
	assert.equal((await putEvent(f, `${basePath}collide.ics`, eventBody("collide-b@test", "B"))).status, 403);

	// Delete first, then put loses only what Mailflare knew: a new event is created in the destination.
	assert.equal((await putEvent(f, `${basePath}del-first.ics`, eventBody("del-first@test", "First"), {})).status, 201);
	assert.equal((await call(f, "DELETE", `${basePath}del-first.ics`)).status, 204);
	assert.equal((await putEvent(f, `${workPath}del-first.ics`, eventBody("del-first@test", "First"))).status, 201);
	assert.equal(eventRows(f.sqlite, "del-first@test")[0].calendar_id, work.calendar.id);
});

test("MOVE moves across calendars, renames with a tombstone, honours Overwrite and preconditions, and tells devices the correct names", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const basePath = "/dav/calendars/u1/default/";
	assert.equal((await putEvent(f, `${basePath}ev.ics`, eventBody("ev@test", "Event"))).status, 201);
	const workToken = syncToken(await (await sync(f, workPath, "")).text());
	const baseToken = syncToken(await (await sync(f, basePath, "")).text());

	const moved = await call(f, "MOVE", `${basePath}ev.ics`, { headers: { Destination: `${ORIGIN}${workPath}ev.ics` } });
	assert.equal(moved.status, 201, await moved.text());
	assert.match(moved.headers.get("ETag"), /^"\d+"$/);
	assert.equal(eventRows(f.sqlite, "ev@test")[0].calendar_id, work.calendar.id);
	assert.equal((await call(f, "GET", `${basePath}ev.ics`)).status, 404);
	assert.equal((await call(f, "GET", `${workPath}ev.ics`)).status, 200);
	assert.ok(goneHrefs(await (await sync(f, basePath, baseToken)).text()).includes(`${basePath}ev.ics`));
	assert.ok(liveHrefs(await (await sync(f, workPath, workToken)).text()).includes(`${workPath}ev.ics`), "the same name moved across calendars needs no rename tombstone");

	const beforeRename = syncToken(await (await sync(f, workPath, "")).text());
	const renamed = await call(f, "MOVE", `${workPath}ev.ics`, { headers: { Destination: `${ORIGIN}${workPath}renamed.ics` } });
	assert.equal(renamed.status, 201, await renamed.text());
	assert.equal(f.sqlite.prepare("SELECT name FROM dav_calendar_objects WHERE id = (SELECT id FROM calendar_events WHERE uid = 'ev@test')").get().name, "renamed.ics");
	assert.ok(f.sqlite.prepare("SELECT 1 FROM dav_changes WHERE object_key = 'dav~ev.ics' AND change_type = 'destroyed' AND resource_name = 'ev.ics'").get());
	const renameSync = await (await sync(f, workPath, beforeRename)).text();
	assert.ok(goneHrefs(renameSync).includes(`${workPath}ev.ics`), "the old name is reported gone");
	assert.ok(liveHrefs(renameSync).includes(`${workPath}renamed.ics`));

	// Destination and preconditions.
	assert.equal((await call(f, "MOVE", `${workPath}renamed.ics`, {})).status, 400);
	assert.equal((await call(f, "MOVE", `${workPath}renamed.ics`, { headers: { Destination: "https://other.example/dav/calendars/u1/work/x.ics" } })).status, 502);
	assert.equal((await call(f, "MOVE", `${workPath}renamed.ics`, { headers: { Destination: `${ORIGIN}/dav/calendars/u1/nope/x.ics` } })).status, 409);
	assert.equal((await call(f, "MOVE", `${workPath}renamed.ics`, { headers: { Destination: `${ORIGIN}${workPath}renamed.ics` } })).status, 403);
	const etag = (await call(f, "GET", `${workPath}renamed.ics`)).headers.get("ETag");
	assert.equal((await call(f, "MOVE", `${workPath}renamed.ics`, { headers: { Destination: `${ORIGIN}${workPath}other.ics`, "If-Match": '"wrong"' } })).status, 412);
	assert.equal((await call(f, "MOVE", `${workPath}renamed.ics`, { headers: { Destination: `${ORIGIN}${workPath}other.ics`, "If-Match": etag } })).status, 201);
	assert.equal((await call(f, "GET", `${workPath}other.ics`)).status, 200);

	// Overwrite F refuses an occupied destination; Overwrite T replaces it.
	assert.equal((await putEvent(f, `${workPath}target.ics`, eventBody("target@test", "Target"))).status, 201);
	const noOverwrite = await call(f, "MOVE", `${workPath}other.ics`, { headers: { Destination: `${ORIGIN}${workPath}target.ics`, Overwrite: "F" } });
	assert.equal(noOverwrite.status, 412);
	assert.equal((await call(f, "MOVE", `${workPath}other.ics`, { headers: { Destination: `${ORIGIN}${workPath}target.ics`, Overwrite: "T" } })).status, 204);
	assert.equal((await call(f, "GET", `${workPath}target.ics`)).status, 200);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid = 'target@test'").get().n, 0);
	assert.equal(eventRows(f.sqlite, "ev@test")[0].calendar_id, work.calendar.id);
});

test("two devices: moves with and without a new name, stale deletes and deleting a calendar while another syncs", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const basePath = "/dav/calendars/u1/default/";
	const baseDevice = syncToken(await (await sync(f, basePath, "")).text());
	const workDevice = syncToken(await (await sync(f, workPath, "")).text());

	// Device B has the event on both calendars? Device A moves without a new name; B syncs both calendars.
	assert.equal((await putEvent(f, `${basePath}keep.ics`, eventBody("keep@test", "Keep"))).status, 201);
	assert.equal((await putEvent(f, `${basePath}rename.ics`, eventBody("rename@test", "Rename"))).status, 201);
	assert.equal((await call(f, "MOVE", `${basePath}keep.ics`, { headers: { Destination: `${ORIGIN}${workPath}keep.ics` } })).status, 201);
	assert.equal((await call(f, "MOVE", `${basePath}rename.ics`, { headers: { Destination: `${ORIGIN}${workPath}renamed.ics` } })).status, 201);

	const baseSync = await (await sync(f, basePath, baseDevice)).text();
	assert.ok(goneHrefs(baseSync).includes(`${basePath}keep.ics`));
	assert.ok(goneHrefs(baseSync).includes(`${basePath}rename.ics`));
	assert.deepEqual(liveHrefs(baseSync), []);
	const workSync = await (await sync(f, workPath, workDevice)).text();
	assert.ok(liveHrefs(workSync).includes(`${workPath}keep.ics`));
	assert.ok(liveHrefs(workSync).includes(`${workPath}renamed.ics`));
	assert.ok(!goneHrefs(workSync).includes(`${workPath}keep.ics`));

	// A device that still had the old URL and ETag gets 404 on DELETE, not 412, and the event survives.
	const stale = eventRows(f.sqlite, "keep@test")[0];
	assert.equal((await call(f, "DELETE", `${basePath}keep.ics`, { headers: { "If-Match": `"${stale.id}"` } })).status, 404);
	assert.ok(f.sqlite.prepare("SELECT 1 FROM calendar_events WHERE uid = 'keep@test'").get());

	// A device syncs while another deletes the calendar; the events are reported gone and the calendar path disappears.
	const doomed = await app.createCalendar(f.db, "u1", { name: "Doomed" });
	const doomedPath = `/dav/calendars/u1/${doomed.calendar.slug}/`;
	assert.equal((await putEvent(f, `${doomedPath}d.ics`, eventBody("doomed@test", "Doomed"))).status, 201);
	const otherToken = syncToken(await (await sync(f, basePath, "")).text());
	const doomedToken = syncToken(await (await sync(f, doomedPath, "")).text());
	assert.equal((await call(f, "DELETE", doomedPath)).status, 204);
	assert.equal((await sync(f, doomedPath, doomedToken)).status, 404);
	const otherSync = await (await sync(f, basePath, otherToken)).text();
	assert.ok(goneHrefs(otherSync).includes(`${basePath}d.ics`), "events of the deleted calendar are gone for other devices");
});

test("with the calendar sync switched off every calendar path is 404 while contacts still work", async (t) => {
	const f = await fixture(t);
	assert.equal((await propfind(f, "/dav/calendars/u1/default/", "<A:displayname/>")).status, 207);
	f.sqlite.prepare("UPDATE app_settings SET dav_enabled = 0, dav_contacts_enabled = 1 WHERE id = 'default'").run();
	app.clearDavEnabledCache();
	for (const path of ["/dav/calendars/u1/", "/dav/calendars/u1/default/", "/dav/calendars/u1/default/x.ics"]) {
		assert.equal((await propfind(f, path, "<A:displayname/>")).status, 404, path);
		assert.equal((await call(f, "GET", path)).status, 404, path);
	}
	assert.equal((await call(f, "OPTIONS", "/dav/calendars/u1/default/", { authenticated: false })).status, 404);
	assert.equal((await call(f, "MKCALENDAR", "/dav/calendars/u1/new/", { headers: { "Content-Type": "application/xml" }, body: "" })).status, 404);
	assert.equal((await propfind(f, "/dav/addressbooks/u1/default/", "<A:displayname/>")).status, 207);

	// With the sync switches on but the Calendar app itself off, calendar paths disappear as well.
	f.sqlite.prepare("UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default'").run();
	f.sqlite.prepare("INSERT INTO plugin_states (plugin_id, enabled, updated_at) VALUES ('app-calendar', 0, 1)").run();
	app.forgetPluginStates(f.env);
	app.clearDavEnabledCache();
	for (const path of ["/dav/calendars/u1/", "/dav/calendars/u1/default/"]) {
		assert.equal((await propfind(f, path, "<A:displayname/>")).status, 404, path);
		assert.equal((await call(f, "OPTIONS", path, { authenticated: false })).status, 404, path);
	}
	assert.equal((await propfind(f, "/dav/addressbooks/u1/default/", "<A:displayname/>")).status, 207);
});

test("old database: base calendar works unchanged, MKCALENDAR is a clear error, and the old base token survives the upgrade", async (t) => {
	const f = await fixture(t, { pluginMigrations: false });
	migratePlugin(f.sqlite, MIGRATIONS.slice(0, 4));
	assert.equal((await propfind(f, "/dav/calendars/u1/", "<A:resourcetype/>", "1")).status, 207);
	const home = await (await propfind(f, "/dav/calendars/u1/", "<A:resourcetype/>", "1")).text();
	assert.deepEqual(hrefs(home), ["/dav/calendars/u1/", "/dav/calendars/u1/default/"]);
	const first = await (await sync(f, "/dav/calendars/u1/default/", "")).text();
	const before = syncToken(first);
	const body = eventBody("old-db@test", "Old database");
	assert.equal((await putEvent(f, "/dav/calendars/u1/default/old.ics", body)).status, 201);
	const oldEtag = (await call(f, "GET", "/dav/calendars/u1/default/old.ics")).headers.get("ETag");
	const afterPut = await (await sync(f, "/dav/calendars/u1/default/", before)).text();
	assert.deepEqual(liveHrefs(afterPut), ["/dav/calendars/u1/default/old.ics"]);
	const token = syncToken(afterPut);
	const clearError = await call(f, "MKCALENDAR", "/dav/calendars/u1/new/", { headers: { "Content-Type": "application/xml" }, body: "" });
	assert.equal(clearError.status, 403);
	assert.match(await clearError.text(), /Several calendars are not available yet/);
	assert.equal((await propfind(f, "/dav/calendars/u1/new/", "<A:displayname/>")).status, 404);

	// Upgrade the plugin schema: the old base token stays valid, no change rows are written and the body is unchanged.
	const changesBefore = f.sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n;
	migratePlugin(f.sqlite, MIGRATIONS.slice(4));
	assert.equal(await app.calendarMultipleReady(f.db), true);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n, changesBefore, "the colour backfill writes no change rows");
	const upgraded = await sync(f, "/dav/calendars/u1/default/", token);
	assert.equal(upgraded.status, 207);
	const upgradedText = await upgraded.text();
	assert.deepEqual(hrefs(upgradedText), [], "no mass re-sync after the upgrade");
	assert.equal(syncToken(upgradedText), token, "the old base token is still the same position");
	const fetched = await call(f, "GET", "/dav/calendars/u1/default/old.ics");
	assert.equal(fetched.status, 200);
	assert.equal(fetched.headers.get("ETag"), oldEtag);
	assert.equal(await fetched.text(), body);
	assert.equal((await putEvent(f, "/dav/calendars/u1/default/old.ics", body)).status, 204);
});

function syncResponses(text) {
	return [...text.matchAll(/<D:response>([\s\S]*?)<\/D:response>/g)].map(([, chunk]) => {
		const href = chunk.match(/<D:href>([^<]*)<\/D:href>/)?.[1] ?? "";
		const status = Number(chunk.match(/<D:status>HTTP\/1\.1 (\d+)/)?.[1] ?? 200);
		const etag = chunk.match(/<D:getetag>&quot;([^&]*)&quot;<\/D:getetag>/)?.[1] ?? null;
		return { href, status, etag: etag === null ? null : `"${etag}"` };
	});
}

async function listingState(f, path) {
	const text = await (await propfind(f, path, "<A:getetag/>", "1")).text();
	const result = new Map();
	for (const entry of syncResponses(text)) {
		if (entry.href === path || !entry.href.startsWith(path)) continue;
		result.set(entry.href, entry.etag);
	}
	return result;
}

test("MOVE to a name held by a resource in a third calendar is 409 before Overwrite and deletes nothing", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work" });
	const home = await app.createCalendar(f.db, "u1", { name: "Home" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const homePath = `/dav/calendars/u1/${home.calendar.slug}/`;
	const basePath = "/dav/calendars/u1/default/";
	assert.equal((await putEvent(f, `${basePath}victim.ics`, eventBody("victim@test", "Victim"))).status, 201);
	assert.equal((await putEvent(f, `${workPath}src.ics`, eventBody("source@test", "Source"))).status, 201);
	for (const overwrite of ["T", "F"]) {
		const moved = await call(f, "MOVE", `${workPath}src.ics`, { headers: { Destination: `${ORIGIN}${homePath}victim.ics`, Overwrite: overwrite } });
		assert.equal(moved.status, 409, `Overwrite ${overwrite} still sees the other calendar's resource`);
		assert.equal((await call(f, "GET", `${basePath}victim.ics`)).status, 200);
		assert.equal((await call(f, "GET", `${workPath}src.ics`)).status, 200);
		assert.equal((await call(f, "GET", `${homePath}victim.ics`)).status, 404);
	}
});

test("sync-collection never answers the same href as both live and 404, and puts 404 entries first", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const basePath = "/dav/calendars/u1/default/";
	assert.equal((await putEvent(f, `${workPath}c.ics`, eventBody("first@test", "First"))).status, 201);
	const token = syncToken(await (await sync(f, workPath, "")).text());
	assert.equal((await putEvent(f, `${workPath}e.ics`, eventBody("second@test", "Second"))).status, 201);
	assert.equal((await call(f, "MOVE", `${workPath}e.ics`, { headers: { Destination: `${ORIGIN}${workPath}c.ics`, Overwrite: "T" } })).status, 204);
	const afterMove = await (await sync(f, workPath, token)).text();
	const entries = syncResponses(afterMove);
	const live = new Set(entries.filter((entry) => entry.status === 200).map((entry) => entry.href));
	const gone = new Set(entries.filter((entry) => entry.status === 404).map((entry) => entry.href));
	assert.ok(live.has(`${workPath}c.ics`));
	for (const href of live) assert.ok(!gone.has(href), `${href} is not reported live and gone in one answer`);
	const firstLive = entries.findIndex((entry) => entry.status === 200);
	const lastGone = entries.map((entry) => entry.status).lastIndexOf(404);
	assert.ok(lastGone < firstLive || firstLive === -1, "404 entries come before live entries");
	const token2 = syncToken(afterMove);
	assert.equal((await call(f, "MOVE", `${workPath}c.ics`, { headers: { Destination: `${ORIGIN}${workPath}x.ics` } })).status, 201);
	assert.equal((await call(f, "MOVE", `${workPath}x.ics`, { headers: { Destination: `${ORIGIN}${workPath}c.ics` } })).status, 201);
	const afterBack = await (await sync(f, workPath, token2)).text();
	const backEntries = syncResponses(afterBack);
	const backLive = new Set(backEntries.filter((entry) => entry.status === 200).map((entry) => entry.href));
	const backGone = new Set(backEntries.filter((entry) => entry.status === 404).map((entry) => entry.href));
	assert.ok(backLive.has(`${workPath}c.ics`));
	for (const href of backLive) assert.ok(!backGone.has(href), `${href} is not reported live and gone in one answer after rename back`);

	// Small pages: across the whole sync exchange a live href is never also reported gone.
	f.env.DAV_SYNC_PAGE_SIZE = 2;
	const pageToken = syncToken(await (await sync(f, workPath, "")).text());
	for (let i = 0; i < 6; i++) assert.equal((await putEvent(f, `${workPath}p${i}.ics`, eventBody(`p${i}@test`, `Page ${i}`))).status, 201);
	assert.equal((await call(f, "DELETE", `${workPath}p1.ics`)).status, 204);
	let cursor = pageToken;
	const roundLive = new Set();
	const roundGone = new Set();
	for (let guard = 0; guard < 20; guard += 1) {
		const page = await (await sync(f, workPath, cursor)).text();
		const pageEntries = syncResponses(page).filter((entry) => entry.href !== workPath);
		const pageFirstLive = pageEntries.findIndex((entry) => entry.status === 200);
		const pageLastGone = pageEntries.map((entry) => entry.status).lastIndexOf(404);
		assert.ok(pageLastGone < pageFirstLive || pageFirstLive === -1, "page 404 entries come before live entries");
		for (const entry of pageEntries) {
			if (entry.status === 200) roundLive.add(entry.href);
			if (entry.status === 404) roundGone.add(entry.href);
		}
		cursor = syncToken(page);
		if (!page.includes("507")) break;
	}
	for (const href of roundLive) assert.ok(!roundGone.has(href), `${href} not both live and gone across paged sync`);
	delete f.env.DAV_SYNC_PAGE_SIZE;
	assert.deepEqual(new Set((await listingState(f, workPath)).keys()), new Set([
		`${workPath}c.ics`, `${workPath}p0.ics`, `${workPath}p2.ics`, `${workPath}p3.ics`, `${workPath}p4.ics`, `${workPath}p5.ics`,
	]));
	assert.deepEqual(await listingState(f, basePath), new Map());
});

test("PUT without COLOR keeps an event's own colour; CSS3 names and hex colours render and round-trip without drift", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work", color: "#2563eb" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	assert.equal((await putEvent(f, `${workPath}col.ics`, eventBody("col@test", "Col", ["COLOR:#dc2626"]))).status, 201);
	let row = eventRows(f.sqlite, "col@test")[0];
	assert.deepEqual({ use: row.use_calendar_color, color: row.color }, { use: 0, color: "#dc2626" });
	assert.match(await (await call(f, "GET", `${workPath}col.ics`)).text(), /(?:^|\r\n)COLOR:crimson(?:\r\n|$)/);

	// Omitting COLOR on a later PUT keeps the event's own colour.
	const edited = eventBody("col@test", "Col edited");
	assert.equal((await putEvent(f, `${workPath}col.ics`, edited)).status, 204);
	row = eventRows(f.sqlite, "col@test")[0];
	assert.deepEqual({ use: row.use_calendar_color, color: row.color }, { use: 0, color: "#dc2626" });
	assert.match(await (await call(f, "GET", `${workPath}col.ics`)).text(), /(?:^|\r\n)COLOR:crimson(?:\r\n|$)/);

	// Sending back the CSS3 name we rendered keeps the exact stored hex instead of drifting.
	const roundTrip = eventBody("col@test", "Col round trip", ["COLOR:crimson"]);
	assert.equal((await putEvent(f, `${workPath}col.ics`, roundTrip)).status, 204);
	row = eventRows(f.sqlite, "col@test")[0];
	assert.deepEqual({ use: row.use_calendar_color, color: row.color }, { use: 0, color: "#dc2626" });

	// Every CSS3 name is accepted and served back as a CSS3 name; darkseagreen and tomato used to be dropped.
	for (const [name, hex] of [["darkseagreen", "#8fbc8f"], ["tomato", "#ff6347"]]) {
		assert.equal((await putEvent(f, `${workPath}${name}.ics`, eventBody(`${name}@test`, name, [`COLOR:${name}`]))).status, 201);
		row = eventRows(f.sqlite, `${name}@test`)[0];
		assert.deepEqual({ use: row.use_calendar_color, color: row.color }, { use: 0, color: hex });
		assert.match(await (await call(f, "GET", `${workPath}${name}.ics`)).text(), new RegExp(`(?:^|\\r\\n)COLOR:${name}(?:\\r\\n|$)`));
	}

	// The calendar's own colour as hex switches back to the calendar colour.
	assert.equal((await putEvent(f, `${workPath}col.ics`, eventBody("col@test", "Calendar colour", ["COLOR:#2563eb"]))).status, 204);
	row = eventRows(f.sqlite, "col@test")[0];
	assert.equal(row.use_calendar_color, 1);
	assert.doesNotMatch(await (await call(f, "GET", `${workPath}col.ics`)).text(), /(?:^|\r\n)COLOR:/);

	// A CSS3 name on the calendar colour property is accepted too, and matches the event's same name.
	const recoloured = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:I="http://apple.com/ns/ical/"><D:set><D:prop><I:calendar-color>darkseagreen</I:calendar-color></D:prop></D:set></D:propertyupdate>` });
	assert.equal(recoloured.status, 207);
	assert.match(await recoloured.text(), /HTTP\/1\.1 200 OK/);
	assert.equal(f.sqlite.prepare("SELECT color FROM dav_collections WHERE id = ?").get(work.calendar.id).color, "#8fbc8fff");
	assert.equal((await putEvent(f, `${workPath}cal.ics`, eventBody("cal@test", "Calendar colour name", ["COLOR:darkseagreen"]))).status, 201);
	row = eventRows(f.sqlite, "cal@test")[0];
	assert.equal(row.use_calendar_color, 1);
});

test("upgrading an old database leaves stored bodies, ETags and sync tokens unchanged until the next write", async (t) => {
	const f = await fixture(t, { pluginMigrations: false });
	migratePlugin(f.sqlite, MIGRATIONS.slice(0, 4));
	const base = "/dav/calendars/u1/default/";
	const tomatoBody = eventBody("tomato@test", "Tomato", ["COLOR:tomato"]);
	const webBody = eventBody("web@test", "Web colour");
	assert.equal((await putEvent(f, `${base}tomato.ics`, tomatoBody)).status, 201);
	assert.equal((await putEvent(f, `${base}web.ics`, webBody)).status, 201);
	f.sqlite.prepare("UPDATE calendar_events SET color = '#dc2626' WHERE uid = 'web@test'").run();
	const tomatoEtag = (await call(f, "GET", `${base}tomato.ics`)).headers.get("ETag");
	const webEtag = (await call(f, "GET", `${base}web.ics`)).headers.get("ETag");
	const token = syncToken(await (await sync(f, base, "")).text());
	const changesBefore = f.sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n;
	migratePlugin(f.sqlite, MIGRATIONS.slice(4));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM dav_changes").get().n, changesBefore);
	const tomatoAfter = await call(f, "GET", `${base}tomato.ics`);
	const webAfter = await call(f, "GET", `${base}web.ics`);
	assert.equal(tomatoAfter.headers.get("ETag"), tomatoEtag);
	assert.equal(webAfter.headers.get("ETag"), webEtag);
	assert.equal(await tomatoAfter.text(), tomatoBody, "stored COLOR:tomato stays byte-identical under the old ETag");
	assert.equal(await webAfter.text(), webBody, "web-chosen colour stays out of the stored body under the old ETag");
	const unchanged = await (await sync(f, base, token)).text();
	assert.deepEqual(syncResponses(unchanged).filter((entry) => entry.href !== base), []);
	assert.equal(syncToken(unchanged), token);

	// The next write is what makes the body and rows agree again.
	assert.equal((await putEvent(f, `${base}web.ics`, eventBody("web@test", "Web edited"))).status, 204);
	assert.match(await (await call(f, "GET", `${base}web.ics`)).text(), /COLOR:crimson/);
	const webRow = eventRows(f.sqlite, "web@test")[0];
	assert.deepEqual({ use: webRow.use_calendar_color, color: webRow.color }, { use: 0, color: "#dc2626" });
});

test("calendar DELETE refuses more than 5000 events before deleting anything", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Huge" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, calendar_id, uid, attendees, created_at, updated_at) VALUES (?, 'u1', ?, 1, 2, ?, ?, '[]', 1, 1)");
	f.sqlite.exec("BEGIN");
	for (let i = 0; i < 5001; i += 1) insert.run(`h${i}`, `Huge ${i}`, work.calendar.id, `h${i}@test`);
	f.sqlite.exec("COMMIT");
	const refused = await call(f, "DELETE", workPath);
	assert.equal(refused.status, 507);
	assert.match(await refused.text(), /number-of-matches-within-limits/);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE calendar_id = ?").get(work.calendar.id).n, 5001);
	assert.ok(f.sqlite.prepare("SELECT 1 FROM dav_collections WHERE id = ?").get(work.calendar.id));
	assert.equal(globalThis.__davActivities.length, 0);
});

test("no-uid-conflict href names the calendar holding the conflicting resource", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work" });
	const home = await app.createCalendar(f.db, "u1", { name: "Home" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const homePath = `/dav/calendars/u1/${home.calendar.slug}/`;
	assert.equal((await putEvent(f, `${workPath}a.ics`, eventBody("shared@test", "Shared"))).status, 201);
	const duplicateUid = await putEvent(f, `${workPath}b.ics`, eventBody("shared@test", "Shared elsewhere"));
	assert.equal(duplicateUid.status, 403);
	assert.match(await duplicateUid.text(), new RegExp(`<D:href>/dav/calendars/u1/${work.calendar.slug}/a\\.ics</D:href>`));
	const nameCollision = await putEvent(f, `${homePath}a.ics`, eventBody("other@test", "Other"));
	assert.equal(nameCollision.status, 409);
	assert.match(await nameCollision.text(), new RegExp(`<D:href>/dav/calendars/u1/${work.calendar.slug}/a\\.ics</D:href>`));
});

test("PROPPATCH removes calendar-description but still refuses other removals; MOVE accepts APP_URL and the request host", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work", description: "Original" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const removed = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:remove><D:prop><C:calendar-description/></D:prop></D:remove></D:propertyupdate>` });
	assert.equal(removed.status, 207);
	assert.match(await removed.text(), /HTTP\/1\.1 200 OK/);
	assert.equal(f.sqlite.prepare("SELECT description FROM dav_collections WHERE id = ?").get(work.calendar.id).description, null);
	const refused = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:remove><D:prop><D:displayname/></D:prop></D:remove></D:propertyupdate>` });
	assert.equal(refused.status, 207);
	assert.match(await refused.text(), /HTTP\/1\.1 403 Forbidden/);
	assert.equal(f.sqlite.prepare("SELECT display_name FROM dav_collections WHERE id = ?").get(work.calendar.id).display_name, "Work");

	f.env.APP_URL = "https://public.example";
	assert.equal((await putEvent(f, `${workPath}src.ics`, eventBody("src@test", "Source"))).status, 201);
	assert.equal((await call(f, "MOVE", `${workPath}src.ics`, { headers: { Destination: `${ORIGIN}${workPath}first.ics` } })).status, 201);
	assert.equal((await call(f, "MOVE", `${workPath}first.ics`, { headers: { Destination: `https://public.example${workPath}second.ics` } })).status, 201);
	assert.equal((await call(f, "MOVE", `${workPath}second.ics`, { headers: { Destination: `https://elsewhere.example${workPath}third.ics` } })).status, 502);
	assert.equal((await call(f, "GET", `${workPath}second.ics`)).status, 200);
	delete f.env.APP_URL;
});

test("PUT omits ETag when the server rewrites the stored body, and sends it when the body is stored as sent", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work", color: "#2563eb" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	const plain = await putEvent(f, `${workPath}plain.ics`, eventBody("plain@test", "Plain"));
	assert.equal(plain.status, 201);
	assert.match(plain.headers.get("ETag"), /^"\d+"$/);
	const rewritten = await putEvent(f, `${workPath}col.ics`, eventBody("col@test", "Col", ["COLOR:#00ff00"]));
	assert.equal(rewritten.status, 201);
	assert.equal(rewritten.headers.get("ETag"), null, "the server changed COLOR to lime, so the client must refetch");
	const fetched = await call(f, "GET", `${workPath}col.ics`);
	assert.match(await fetched.text(), /COLOR:lime/);
	const same = await putEvent(f, `${workPath}col.ics`, eventBody("col@test", "Col", ["COLOR:lime"]), { "If-Match": fetched.headers.get("ETag") });
	assert.equal(same.status, 204);
	assert.match(same.headers.get("ETag"), /^"\d+"$/);
	const removed = await putEvent(f, `${workPath}col.ics`, eventBody("col@test", "Col", ["COLOR:#2563eb"]), { "If-Match": same.headers.get("ETag") });
	assert.equal(removed.status, 204);
	assert.equal(removed.headers.get("ETag"), null, "the server stripped the calendar colour, so the client must refetch");
});

test("old database upgrade keeps bodies and hashes, and colour changes clear stale stored bodies under a new ETag", async (t) => {
	const f = await fixture(t, { pluginMigrations: false });
	migratePlugin(f.sqlite, MIGRATIONS.slice(0, 4));
	const base = "/dav/calendars/u1/default/";
	const tomatoBody = eventBody("lotomato@test", "Tomato", ["COLOR:tomato"]);
	const plainBody = eventBody("laplain@test", "Plain");
	const calBody = eventBody("lacol@test", "Calendar colour", ["COLOR:#2563eb"]);
	const ownBody = eventBody("laown@test", "Own colour", ["COLOR:#ff0000"]);
	for (const [name, body] of [["tomato.ics", tomatoBody], ["plain.ics", plainBody], ["calcol.ics", calBody], ["own.ics", ownBody]]) {
		assert.equal((await putEvent(f, `${base}${name}`, body)).status, 201, name);
	}
	f.sqlite.prepare("UPDATE calendar_events SET color = '#ff0000' WHERE uid = 'laown@test'").run();
	f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, color, created_at, updated_at) VALUES ('native-red', 'u1', 'Native red', 1, 2, '#dc2626', 1, 1)").run();
	const hashesBefore = Object.fromEntries(f.sqlite.prepare("SELECT id, rows_hash FROM dav_calendar_objects ORDER BY id").all().map((row) => [row.id, row.rows_hash]));
	const nativeBefore = await call(f, "GET", `${base}native-red.ics`);
	const nativeBodyBefore = await nativeBefore.text();
	const nativeEtagBefore = nativeBefore.headers.get("ETag");
	const calBefore = await call(f, "GET", `${base}calcol.ics`);
	const calBodyBefore = await calBefore.text();
	const calEtagBefore = calBefore.headers.get("ETag");
	const ownBefore = await call(f, "GET", `${base}own.ics`);
	const ownBodyBefore = await ownBefore.text();
	const ownEtagBefore = ownBefore.headers.get("ETag");

	migratePlugin(f.sqlite, MIGRATIONS.slice(4));
	const hashesAfter = Object.fromEntries(f.sqlite.prepare("SELECT id, rows_hash FROM dav_calendar_objects ORDER BY id").all().map((row) => [row.id, row.rows_hash]));
	assert.deepEqual(hashesAfter, hashesBefore, "the migration backfill must not empty any stored body hash");
	const nativeAfter = await call(f, "GET", `${base}native-red.ics`);
	assert.equal(nativeAfter.headers.get("ETag"), nativeEtagBefore, "web-coloured native event keeps its ETag at the upgrade");
	assert.equal(await nativeAfter.text(), nativeBodyBefore, "web-coloured native event body does not change under the same ETag at the upgrade");
	const calUnchanged = await call(f, "GET", `${base}calcol.ics`);
	assert.equal(await calUnchanged.text(), calBodyBefore);
	assert.equal(calUnchanged.headers.get("ETag"), calEtagBefore);

	// A web colour change clears the legacy hash; the served body updates under the new ETag.
	const tomatoEtag = (await call(f, "GET", `${base}tomato.ics`)).headers.get("ETag");
	f.sqlite.prepare("UPDATE calendar_events SET color = '#ff0000', use_calendar_color = 0 WHERE uid = 'lotomato@test'").run();
	const tomatoChanged = await call(f, "GET", `${base}tomato.ics`);
	const tomatoBodyAfter = await tomatoChanged.text();
	assert.notEqual(tomatoChanged.headers.get("ETag"), tomatoEtag);
	assert.match(tomatoBodyAfter, /(?:^|\r\n)COLOR:red(?:\r\n|$)/);
	assert.doesNotMatch(tomatoBodyAfter, /COLOR:tomato/);
	assert.equal(f.sqlite.prepare("SELECT rows_hash FROM dav_calendar_objects WHERE id = (SELECT id FROM calendar_events WHERE uid = 'lotomato@test')").get().rows_hash, "");
	f.sqlite.prepare("UPDATE calendar_events SET color = '#ff0000', use_calendar_color = 0 WHERE uid = 'laplain@test'").run();
	assert.match(await (await call(f, "GET", `${base}plain.ics`)).text(), /(?:^|\r\n)COLOR:red(?:\r\n|$)/);
	f.sqlite.prepare("UPDATE calendar_events SET color = '#2563eb', use_calendar_color = 1 WHERE uid = 'lotomato@test'").run();
	assert.doesNotMatch(await (await call(f, "GET", `${base}tomato.ics`)).text(), /(?:^|\r\n)COLOR:/);

	// Changing the calendar's own colour stales a stored COLOR equal to the old calendar colour, and only that.
	const basePatch = await call(f, "PROPPATCH", base, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:I="http://apple.com/ns/ical/"><D:set><D:prop><I:calendar-color>#00ff00</I:calendar-color></D:prop></D:set></D:propertyupdate>` });
	assert.equal(basePatch.status, 207);
	const calChanged = await call(f, "GET", `${base}calcol.ics`);
	const calBodyAfter = await calChanged.text();
	assert.notEqual(calChanged.headers.get("ETag"), calEtagBefore);
	assert.doesNotMatch(calBodyAfter, /(?:^|\r\n)COLOR:/);
	const ownAfter = await call(f, "GET", `${base}own.ics`);
	assert.equal(ownAfter.headers.get("ETag"), ownEtagBefore, "an event with its own colour is not invalidated by the calendar colour");
	assert.equal(await ownAfter.text(), ownBodyBefore);
});

test("changing a further calendar's own colour clears stored COLOR equal to the old calendar colour", async (t) => {
	const f = await fixture(t);
	const work = await app.createCalendar(f.db, "u1", { name: "Work", color: "#ff0000" });
	const workPath = `/dav/calendars/u1/${work.calendar.slug}/`;
	assert.equal((await putEvent(f, `${workPath}stored.ics`, eventBody("stored@test", "Stored"))).status, 201);
	const id = f.sqlite.prepare("SELECT id FROM calendar_events WHERE uid = 'stored@test'").get().id;
	const body = f.sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(id).body.replace("END:VEVENT", "COLOR:#ff0000\r\nEND:VEVENT");
	f.sqlite.prepare("UPDATE dav_calendar_objects SET body = ? WHERE id = ?").run(body, id);
	const before = await call(f, "GET", `${workPath}stored.ics`);
	const etagBefore = before.headers.get("ETag");
	assert.match(await before.text(), /COLOR:#ff0000/);
	const patched = await call(f, "PROPPATCH", workPath, { headers: { "Content-Type": "application/xml" }, body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:I="http://apple.com/ns/ical/"><D:set><D:prop><I:calendar-color>#0000ff</I:calendar-color></D:prop></D:set></D:propertyupdate>` });
	assert.equal(patched.status, 207);
	const after = await call(f, "GET", `${workPath}stored.ics`);
	assert.notEqual(after.headers.get("ETag"), etagBefore);
	assert.doesNotMatch(await after.text(), /(?:^|\r\n)COLOR:/);
});
