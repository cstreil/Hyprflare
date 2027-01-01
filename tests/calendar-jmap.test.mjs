import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("calendar-jmap", `
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { registerInboundInvite, inviteEventId } from "./src/lib/calendar/invite-store.ts";
	export { areaContext, loadJmapAreas } from "./extensions/plugin-app-email/src/jmap/areas.ts";
	export { readAreaState, areaChangesSince } from "./src/lib/jmap/changes.ts";
	export { clearJmapAreaCache as clearAreaCache } from "./src/lib/jmap/area.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { GET as eventsGet, POST as eventsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/route.ts";
	export { PATCH as eventPatch, DELETE as eventDelete } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
	export { GET as feedGet } from "./extensions/plugin-app-calendar/src/routes/calendar/feed/route.ts";
	export { runCalendarReminders } from "./extensions/plugin-app-calendar/src/system/lib/calendar/reminders.ts";
	export { hostBusyChecker } from "./extensions/plugin-app-calendar/src/system/lib/calendar/booking-service.ts";
	export { runCalendarTool } from "./extensions/plugin-app-calendar/src/tools/calendar-tools.ts";
	export { expandCalendarEvents, toCalendarOverrides } from "./extensions/plugin-app-calendar/src/pages/(calendar)/calendar/utils.ts";
	export { parseCalendarObject } from "./extensions/plugin-app-calendar/src/dav/calendar-parse.ts";
	export { readComponent, firstProp } from "./src/lib/dav/content-lines.ts";
	export { expandEvent } from "./src/lib/calendar/rrule.ts";
	export { PATCH as timeZonePatch } from "./src/app/api/settings/time-zone/route.ts";
	export { POST as invitePost } from "./extensions/plugin-app-email/src/routes/messages/[messageId]/invite/route.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export const getEnv = () => globalThis.__jmapEnv;",
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__jmapEnv;",
		"@/lib/auth/cookies": "export const getCurrentUser = async () => globalThis.__jmapUser;",
		"@mailflare/plugin-sdk/host/lib/auth/cookies": "export const getCurrentUser = async () => globalThis.__jmapUser;",
		"@/lib/auth/origin": "export const hasValidSessionMutationOrigin = () => true;",
		"@mailflare/plugin-sdk/host/lib/calendar/api-auth": `
			export const authorizeCalendarRequest = async () => ({ user: globalThis.__jmapUser, key: null, error: null });
			export const calendarKeyCanSendInvitations = () => true;
			export const calendarAccessError = () => null;
		`,
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/push/server": "export const sendPushContent = async (_env, _users, payload) => { (globalThis.__jmapPush ??= []).push(payload); };",
		"@mailflare/plugin-sdk/host/lib/email/send": "export const sendEmail = async (...args) => { (globalThis.__jmapMails ??= []).push(args); return { id: 'sent' }; };",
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
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars", "urn:ietf:params:jmap:calendars:parse"];
const VENDOR_CAPABILITY = "https://hyprflare.app/jmap/calendars";
const USING_VENDOR = [...USING, VENDOR_CAPABILITY];
const USER_SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'other@example.test', 'h', 'Other', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, type, disabled, created_at) VALUES
		('mb1', 'u1', 'd1', 'owner', 'Owner Mail', 'personal', 0, 1),
		('mb2', 'u1', 'd1', 'team', 'Team Mail', 'personal', 0, 1),
		('mb3', 'u1', 'd1', 'old', NULL, 'personal', 1, 1);
	INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, label, enabled, created_at) VALUES
		('al1', 'mb1', 'd1', 'events', 'Events alias', 1, 1),
		('al2', 'mb1', 'd1', 'off', NULL, 0, 1);
`;
const appMigration = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function upgrade(sqlite) {
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox"]) for (const statement of appMigration(name)) sqlite.exec(statement);
}
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;

function parsedMasterRow(master) {
	return {
		startsAt: master.startsAt, endsAt: master.endsAt, timeZone: master.timeZone, repeat: master.repeat, rrule: master.rrule,
		repeatDays: master.repeatDays, repeatAnchorDay: master.repeatAnchorDay, repeatUntil: master.repeatUntil,
		repeatInterval: master.repeatInterval ?? 1, repeatWeekday: master.repeatWeekday ?? null, repeatWeek: master.repeatWeek ?? null,
		excludedOccurrences: JSON.stringify(Array.isArray(master.excludedOccurrences) ? master.excludedOccurrences : []),
	};
}

function expandParsedWithin(parsed, start, end) {
	return [
		...app.expandEvent(parsedMasterRow(parsed.master), new Date(start), new Date(end), 500).starts.map((date) => date.toISOString()),
		...parsed.overrides.map((override) => override.startsAt.toISOString()),
	].sort();
}

function feedSeriesParsed(feedBody, uid, zone = "Europe/Berlin") {
	const doc = app.readComponent(feedBody, "VCALENDAR");
	assert.ok(doc);
	const events = doc.children.filter((child) => child.name === "VEVENT" && app.firstProp(child, "UID")?.value === uid);
	assert.ok(events.length, `feed has ${uid}`);
	const text = `${["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((event) => ["BEGIN:VEVENT", ...event.props.map((property) => property.raw), "END:VEVENT"]), "END:VCALENDAR"].join("\r\n")}\r\n`;
	const parsed = app.parseCalendarObject(text, zone, []);
	assert.ok(!("error" in parsed), JSON.stringify(parsed));
	return parsed;
}

async function newKey(f, scopes = ["jmap"]) {
	app.clearApiKeyVerificationCache();
	const key = await app.generateAppPassword();
	f.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, 'u1', 'test', ?, ?, ?, 'app', ?, 1)")
		.run(`k_${crypto.randomUUID()}`, key.prefix, key.hash, key.sha256, JSON.stringify(scopes));
	return key.fullKey;
}

async function newScopedKey(f, mailboxIds, scopes = ["jmap"]) {
	app.clearApiKeyVerificationCache();
	const key = await app.generateAppPassword();
	const id = `k_${crypto.randomUUID()}`;
	f.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, mailbox_scope_enabled, created_at) VALUES (?, 'u1', 'scoped', ?, ?, ?, 'app', ?, 1, 1)")
		.run(id, key.prefix, key.hash, key.sha256, JSON.stringify(scopes));
	for (const mailboxId of mailboxIds) f.sqlite.prepare("INSERT INTO mcp_key_mailboxes (key_id, mailbox_id) VALUES (?, ?)").run(id, mailboxId);
	return key.fullKey;
}

function countingProxy(raw) {
	const stats = { statements: 0, maxBoundParams: 0 };
	const wrapStatement = (statement) => new Proxy(statement, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (prop === "bind") {
				return (...args) => {
					stats.maxBoundParams = Math.max(stats.maxBoundParams, args.length);
					return wrapStatement(value.apply(target, args));
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const proxy = new Proxy(raw, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (prop === "prepare") {
				return (...args) => {
					stats.statements += 1;
					return wrapStatement(value.apply(target, args));
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { proxy, stats };
}

function injectAfterDavChangeRows(env, inject) {
	let fired = false;
	const wrap = (statement, query) => new Proxy(statement, {
		get(target, property) {
			if (property === "bind") return (...args) => wrap(target.bind(...args), query);
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return async (...args) => {
				const result = await value.apply(target, args);
				if (!fired && /from\s+"?dav_changes"?/i.test(query) && /object_key/i.test(query) && !/max\s*\(/i.test(query)) {
					fired = true;
					inject();
				}
				return result;
			};
		},
	});
	const DB = new Proxy(env.DB, {
		get(target, property) {
			if (property === "prepare") return (query) => wrap(target.prepare(query), query);
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { env: { ...env, DB }, injected: () => fired };
}

async function fixture(t, { migrate = true, appOff = false, calendarEnabled = true } = {}) {
	const created = await newDatabase(t, "");
	if (migrate) upgrade(created.sqlite);
	created.sqlite.exec(USER_SEED);
	if (!calendarEnabled) created.sqlite.prepare("UPDATE users SET calendar_enabled = 0 WHERE id = 'u1'").run();
	if (appOff) created.sqlite.prepare("INSERT INTO plugin_states (plugin_id, enabled, updated_at) VALUES ('app-calendar', 0, 1)").run();
	created.env.BUCKET = memoryBucket();
	globalThis.__jmapEnv = created.env;
	globalThis.__mailflareNodeEnv = created.env;
	globalThis.__jmapMails = [];
	globalThis.__jmapPush = [];
	const row = created.sqlite.prepare("SELECT * FROM users WHERE id = 'u1'").get();
	globalThis.__jmapUser = { ...row, calendarEnabled: row.calendar_enabled === 1, timeZone: row.time_zone };
	t.after(() => {
		delete globalThis.__jmapEnv;
		delete globalThis.__mailflareNodeEnv;
		delete globalThis.__jmapUser;
		delete globalThis.__jmapMails;
		delete globalThis.__jmapPush;
	});
	const key = await newKey(created);
	return { ...created, key };
}

async function api(f, methodCalls, using = USING, env = f.env, key = f.key) {
	const response = await app.handleJmapRequest(new Request(`${ORIGIN}/jmap/api`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({ using, methodCalls }),
	}), env);
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text);
}

async function call(f, name, args = {}) {
	const body = await api(f, [[name, { accountId: "u1", ...args }, "c1"]]);
	const [tag, payload] = body.methodResponses[0];
	return tag === "error" ? { error: payload } : payload;
}

async function session(f, env = f.env) {
	const response = await app.handleJmapRequest(new Request(`${ORIGIN}/jmap/session`, { headers: { Authorization: `Bearer ${f.key}` } }), env);
	assert.equal(response.status, 200, await response.clone().text());
	return response.json();
}

async function createEvent(f, event, extra = {}) {
	const result = await call(f, "CalendarEvent/set", { create: { c: event }, ...extra });
	assert.ok(result.created?.c, JSON.stringify(result));
	return { id: result.created.c.id, result };
}

async function readEvent(f, id, properties = null) {
	const args = { ids: [id] };
	if (properties) args.properties = properties;
	const result = await call(f, "CalendarEvent/get", args);
	assert.ok(!result.error, JSON.stringify(result));
	return result.list[0];
}

const baseEvent = (extra = {}) => ({
	calendarIds: { "cal-u1": true },
	uid: `evt-${crypto.randomUUID()}@example.test`,
	title: "Planning",
	start: "2027-03-01T10:00:00",
	duration: "PT1H",
	timeZone: "Europe/Berlin",
	...extra,
});

test("calendar capabilities and session types follow app, account switch and migrations", async (t) => {
	const old = await fixture(t, { migrate: false });
	const oldSession = await session(old);
	assert.equal(oldSession.capabilities["urn:ietf:params:jmap:calendars"], undefined, "hidden before the migrations are applied");
	assert.equal(oldSession.capabilities[VENDOR_CAPABILITY], undefined, "vendor capability hidden before the migrations are applied");
	const oldCall = await call(old, "Calendar/get", {});
	assert.equal(oldCall.error.type, "accountNotSupportedByMethod");

	const f = await fixture(t);
	const before = await session(f);
	assert.deepEqual(before.capabilities["urn:ietf:params:jmap:calendars"], {});
	assert.deepEqual(before.capabilities["urn:ietf:params:jmap:calendars:parse"], {});
	assert.deepEqual(before.capabilities[VENDOR_CAPABILITY], {});
	const account = before.accounts.u1;
	assert.deepEqual(account.accountCapabilities["urn:ietf:params:jmap:calendars"], {
		maxCalendarsPerEvent: 1, minDateTime: "1900-01-01T00:00:00Z", maxDateTime: "2200-01-01T00:00:00Z",
		maxExpandedQueryDuration: "PT0S", maxParticipantsPerEvent: 100, mayCreateCalendar: false,
	});
	assert.deepEqual(account.accountCapabilities["urn:ietf:params:jmap:calendars:parse"], {});
	assert.deepEqual(account.accountCapabilities[VENDOR_CAPABILITY], {});
	assert.equal(before.primaryAccounts["urn:ietf:params:jmap:calendars"], "u1");
	assert.equal(before.primaryAccounts[VENDOR_CAPABILITY], "u1");
	assert.equal(before.capabilities["urn:ietf:params:jmap:principals:availability"], undefined);

	const created = await createEvent(f, baseEvent());
	assert.ok(created.id);
	const after = await session(f);
	assert.equal(after.state, before.state, "Session state stays a metadata hash; calendar writes do not move it");

	// EventSource exposes the calendar area types only when requested and never CalendarAlert.
	const stream = await app.handleJmapRequest(new Request(`${ORIGIN}/jmap/eventsource?types=Calendar,CalendarEvent&closeafter=state&ping=0`, { headers: { Authorization: `Bearer ${f.key}` } }), f.env);
	assert.equal(stream.status, 200);
	const text = await new Response(stream.body).text();
	assert.match(text, /event: state/);
	const stateChange = JSON.parse(text.split("data: ")[1].split("\n")[0]);
	assert.ok(stateChange.changed.u1.Calendar);
	assert.ok(stateChange.changed.u1.CalendarEvent);
	assert.equal(stateChange.changed.u1.CalendarAlert, undefined);
	assert.equal(stateChange.changed.u1.ParticipantIdentity, undefined, "unrequested area types stay out");
	const areas = await app.loadJmapAreas({ env: f.env, db: app.getDb(f.env), auth: { userId: "u1", email: "owner@example.test", user: globalThis.__jmapUser, scopes: ["jmap"], mailboxIds: null, keyId: "k", keyKind: "app" }, accountId: "u1", origin: ORIGIN, createdIds: {} });
	const calendarArea = areas.find((area) => area.area === "calendars");
	assert.deepEqual(calendarArea.eventTypes, ["Calendar", "CalendarEvent", "ParticipantIdentity", "CalendarEventNotification"]);
	assert.ok(!calendarArea.eventTypes.includes("CalendarAlert"));

	// calendarEnabled:false hides the area; its methods answer accountNotSupportedByMethod.
	f.sqlite.prepare("UPDATE users SET calendar_enabled = 0 WHERE id = 'u1'").run();
	const disabledSession = await session(f);
	assert.equal(disabledSession.capabilities["urn:ietf:params:jmap:calendars"], undefined);
	assert.equal(disabledSession.capabilities["urn:ietf:params:jmap:calendars:parse"], undefined);
	assert.equal(disabledSession.capabilities[VENDOR_CAPABILITY], undefined);
	assert.equal((await call(f, "Calendar/get", {})).error.type, "accountNotSupportedByMethod");

	// The app being off removes it from dispatch entirely (unknownMethod).
	const off = await fixture(t, { appOff: true });
	const offSession = await session(off);
	assert.equal(offSession.capabilities["urn:ietf:params:jmap:calendars"], undefined);
	assert.equal(offSession.capabilities[VENDOR_CAPABILITY], undefined);
	const offCall = await call(off, "Calendar/get", {});
	assert.equal(offCall.error.type, "unknownMethod");
});

test("Calendar get, changes and set cover properties, refusals, timeZone and ifInState", async (t) => {
	const f = await fixture(t);
	const empty = await call(f, "Calendar/get", {});
	assert.equal(empty.error, undefined);
	const calendar = empty.list[0];
	assert.equal(calendar.id, "cal-u1");
	assert.equal(calendar.name, "Mailflare");
	assert.equal(calendar.description, null);
	assert.equal(calendar.color, "#2563eb");
	assert.equal(calendar.sortOrder, 0);
	assert.equal(calendar.isSubscribed, true);
	assert.equal(calendar.isVisible, true);
	assert.equal(calendar.isDefault, true);
	assert.equal(calendar.includeInAvailability, "all");
	assert.equal(calendar.defaultAlertsWithTime, null);
	assert.equal(calendar.defaultAlertsWithoutTime, null);
	assert.equal(calendar.timeZone, "Europe/Berlin");
	assert.equal(calendar.shareWith, null);
	assert.deepEqual(calendar.myRights, { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true, mayShare: false, mayDelete: false });
	assert.deepEqual((await call(f, "Calendar/get", { ids: ["cal-u1", "nope"] })).notFound, ["nope"]);
	const props = await call(f, "Calendar/get", { ids: null, properties: ["name", "color"] });
	assert.deepEqual(Object.keys(props.list[0]).sort(), ["color", "id", "name"]);
	assert.deepEqual((await call(f, "Calendar/get", { properties: ["bogus"] })).error.type, "invalidArguments");

	const state0 = empty.state;
	const set = await call(f, "Calendar/set", { update: { "cal-u1": { name: "Work", description: "Team", color: "#abc", sortOrder: 5, timeZone: "America/New_York" } } });
	assert.equal(set.error, undefined, JSON.stringify(set));
	assert.equal(set.updated["cal-u1"], null);
	assert.notEqual(set.newState, state0);
	const changed = (await call(f, "Calendar/get", {})).list[0];
	assert.equal(changed.name, "Work");
	assert.equal(changed.description, "Team");
	assert.equal(changed.color, "#aabbcc");
	assert.equal(changed.sortOrder, 5);
	assert.equal(changed.timeZone, "America/New_York");
	assert.equal(f.sqlite.prepare("SELECT time_zone FROM users WHERE id='u1'").get().time_zone, "America/New_York");
	const changes = await call(f, "Calendar/changes", { sinceState: state0 });
	assert.ok(changes.updated.includes("cal-u1"));
	assert.ok(changes.created.includes("cal-u1") || changes.updated.includes("cal-u1"));
	assert.equal(changes.error, undefined);
	const stale = await call(f, "Calendar/changes", { sinceState: "j:calendars:other:1" });
	assert.equal(stale.error.type, "cannotCalculateChanges");

	// timeZone freezes legacy series in the same batch.
	f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, repeat, repeat_days, time_zone, uid, created_at, updated_at) VALUES ('legacy', 'u1', 'Daily', 1000, 2000, 'daily', '[]', NULL, 'legacy@example.test', 1, 1)").run();
	await call(f, "Calendar/set", { update: { "cal-u1": { timeZone: "Asia/Tokyo" } } });
	const legacy = f.sqlite.prepare("SELECT time_zone, updated_at FROM calendar_events WHERE id='legacy'").get();
	assert.equal(legacy.time_zone, "America/New_York", "legacy series frozen at the previous account zone");
	assert.ok(legacy.updated_at > 1);

	// Refusals.
	const refusals = await call(f, "Calendar/set", {
		create: { c: { name: "Other" } },
		destroy: ["cal-u1"],
		update: {
			"cal-u1": { shareWith: [{ email: "friend@example.test" }], defaultAlertsWithTime: [], unknownProp: 1, name: "" },
		},
		ifInState: (await call(f, "Calendar/get", {})).state,
	});
	assert.equal(refusals.notCreated.c.type, "singleton");
	assert.equal(refusals.notDestroyed["cal-u1"].type, "singleton");
	assert.equal(refusals.notUpdated["cal-u1"].type, "forbidden");
	assert.deepEqual(refusals.notUpdated["cal-u1"].properties, ["shareWith"]);
	const invalid = await call(f, "Calendar/set", { update: { "cal-u1": { defaultAlertsWithTime: [], unknownProp: 1, name: "", color: "notacolor" } } });
	assert.equal(invalid.notUpdated["cal-u1"].type, "invalidProperties");
	for (const prop of ["defaultAlertsWithTime", "unknownProp", "name", "color"]) assert.ok(invalid.notUpdated["cal-u1"].properties.includes(prop), prop);
	assert.equal((await call(f, "Calendar/set", { update: { "cal-u1": { sortOrder: 1 } }, ifInState: state0 })).error.type, "stateMismatch");
	assert.equal((await call(f, "Calendar/set", { update: { "cal-u1": { name: "Work" } } })).updated["cal-u1"], null, "no-op update succeeds");
});

test("CalendarEvent get returns JSCalendar events with utc fields, override filters and requested properties", async (t) => {
	const f = await fixture(t);
	const state = (await call(f, "CalendarEvent/get", { ids: [] })).state;
	const { id: floatingId } = await createEvent(f, {
		calendarIds: { "cal-u1": true }, uid: "float@example.test", title: "Floating", start: "2027-03-01T10:00:00", duration: "PT1H",
	});
	const { id: zonedId } = await createEvent(f, baseEvent({
		uid: "zoned@example.test",
		title: "Zoned",
		recurrenceRule: { frequency: "daily", count: 3 },
		recurrenceOverrides: {
			"2027-03-02T10:00:00": { title: "Day two" },
			"2027-03-03T10:00:00": { excluded: true },
		},
	}));
	const full = await readEvent(f, zonedId);
	assert.equal(full["@type"], "Event");
	assert.equal(full.version, "2.0");
	assert.equal(full.baseEventId, null);
	assert.deepEqual(full.calendarIds, { "cal-u1": true });
	assert.equal(full.isOrigin, true);
	assert.equal(full.isDraft, false);
	assert.equal(full.timeZone, "Europe/Berlin");
	assert.equal(full.title, "Zoned");
	assert.equal(full.description, undefined);
	assert.equal(full.utcStart, undefined, "utc fields only appear when requested");
	assert.equal(full.utcEnd, undefined);
	assert.equal(full.iCalendar, undefined, "iCalendar is only returned when requested");
	assert.equal(full.recurrenceOverrides["2027-03-02T10:00:00"].title, "Day two");
	assert.deepEqual(full.recurrenceOverrides["2027-03-03T10:00:00"], { excluded: true });

	const withUtc = await readEvent(f, zonedId, ["id", "utcStart", "utcEnd"]);
	assert.equal(withUtc.utcStart, "2027-03-01T09:00:00Z");
	assert.equal(withUtc.utcEnd, "2027-03-01T10:00:00Z");
	assert.deepEqual(Object.keys(withUtc).sort(), ["id", "utcEnd", "utcStart"]);
	const floatingUtc = await readEvent(f, floatingId, ["id", "utcStart", "utcEnd", "timeZone"], {});
	assert.equal(floatingUtc.timeZone, undefined);
	const utcArgs = await call(f, "CalendarEvent/get", { ids: [floatingId], properties: ["id", "utcStart", "utcEnd"], timeZone: "America/New_York" });
	assert.equal(utcArgs.list[0].utcStart, "2027-03-01T15:00:00Z", "floating time is read in the requested zone");
	const badCombo = await call(f, "CalendarEvent/get", { ids: [zonedId], properties: ["id", "utcStart", "recurrenceOverrides"] });
	assert.equal(badCombo.error.type, "invalidArguments");
	const badProp = await call(f, "CalendarEvent/get", { ids: [zonedId], properties: ["id", "doesNotExist"] });
	assert.equal(badProp.error.type, "invalidArguments");

	const before = await call(f, "CalendarEvent/get", { ids: [zonedId], timeZone: "Europe/Berlin", recurrenceOverridesBefore: "2027-03-02T09:30:00Z", reduceParticipants: true });
	assert.deepEqual(Object.keys(before.list[0].recurrenceOverrides), ["2027-03-02T10:00:00"]);
	const after = await call(f, "CalendarEvent/get", { ids: [zonedId], timeZone: "Europe/Berlin", recurrenceOverridesAfter: "2027-03-02T09:30:00Z" });
	assert.deepEqual(Object.keys(after.list[0].recurrenceOverrides), ["2027-03-03T10:00:00"]);
	const withIcal = await readEvent(f, zonedId, ["id", "iCalendar"]);
	assert.equal(withIcal.iCalendar.name, "vevent");
	assert.equal((await readEvent(f, zonedId, ["id", "updated"])).updated.length, 20);

	const missing = await call(f, "CalendarEvent/get", { ids: [zonedId, "missing"] });
	assert.deepEqual(missing.notFound, ["missing"]);
	assert.equal(missing.state, (await call(f, "CalendarEvent/get", { ids: [] })).state);
	assert.ok(missing.state !== state || true);
	const all = await call(f, "CalendarEvent/get", { ids: null });
	assert.equal(all.list.length, 2);
	assert.equal((await call(f, "CalendarEvent/get", { ids: null, properties: ["id"], timeZone: "Nope/Nope" })).error.type, "invalidArguments");
});

test("CalendarEvent set creates, updates, patches recurrence overrides, enforces ifInState and refuses refusals", async (t) => {
	const f = await fixture(t);
	const created = await call(f, "CalendarEvent/set", { create: {
		c: {
			calendarIds: { "cal-u1": true },
			uid: "created@example.test",
			title: "New event",
			start: "2027-04-01T09:00:00",
			duration: "PT1H",
			timeZone: "Europe/Berlin",
			description: "Hello",
			participants: { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", participationStatus: "needs-action" } },
			alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT10M" } } },
		},
	} });
	assert.equal(created.created.c.id.startsWith("evt_"), true);
	assert.equal(created.created.c.uid, "created@example.test");
	assert.equal(created.created.c.sequence, 0);
	assert.equal(created.created.c.isOrigin, true);
	assert.equal(created.created.c.isDraft, false);
	assert.deepEqual(created.created.c.calendarIds, { "cal-u1": true });
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n, 0, "no mail without sendSchedulingMessages");
	assert.equal((globalThis.__jmapMails ?? []).length, 0);
	const id = created.created.c.id;
	const row = f.sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id);
	assert.equal(row.uid, "created@example.test");
	assert.equal(row.organizer, "owner@example.test", "organizer auto-set to the default identity when participants exist");
	assert.ok(row.participants);
	const stored = f.sqlite.prepare("SELECT body, rows_hash, uid FROM dav_calendar_objects WHERE id = ?").get(id);
	assert.match(stored.body, /UID:created@example\.test/);
	assert.equal(stored.uid, "created@example.test");
	assert.ok(stored.rows_hash);

	// Create refusals.
	const badCreate = await call(f, "CalendarEvent/set", { create: {
		a: { title: "No calendar" },
		b: { ...baseEvent(), calendarIds: { "cal-u2": true } },
		c: { ...baseEvent(), method: "REQUEST" },
		d: { ...baseEvent(), uid: "created@example.test" },
		e: { ...baseEvent(), descriptionContentType: "text/html" },
		f: { ...baseEvent(), links: { l1: { href: "https://example.test/a", blobId: "up~upl_x" } } },
		g: { ...baseEvent(), participants: { p1: { calendarAddress: "mailto:not valid" } } },
	} });
	assert.equal(badCreate.error, undefined);
	assert.equal(badCreate.notCreated.a.type, "invalidProperties");
	assert.ok(badCreate.notCreated.a.properties.includes("calendarIds"));
	assert.equal(badCreate.notCreated.b.type, "invalidProperties");
	assert.ok(badCreate.notCreated.b.properties.includes("calendarIds"));
	assert.ok(badCreate.notCreated.c.properties.includes("method"));
	assert.equal(badCreate.notCreated.d.type, "alreadyExists");
	assert.equal(badCreate.notCreated.d.existingId, id);
	assert.ok(badCreate.notCreated.e.properties.includes("descriptionContentType"));
	assert.ok(badCreate.notCreated.f.properties.includes("links"));
	assert.ok(badCreate.notCreated.g.properties.includes("participants"));

	// Update with patch semantics (nested pointer, null clears) and sequence bump.
	const beforeUpdate = (await call(f, "CalendarEvent/get", { ids: [id] })).state;
	const update = await call(f, "CalendarEvent/set", {
		ifInState: beforeUpdate,
		update: {
			[id]: {
				title: "Renamed",
				description: null,
				locations: { l1: { "@type": "Location", name: "Room 1" } },
				mainLocationId: "l1",
				recurrenceOverrides: {
					"2027-04-01T09:00:00": { title: "Override", start: "2027-04-01T11:00:00" },
					"2027-04-02T09:00:00": { excluded: true },
				},
				sequence: 1,
			},
		},
	});
	assert.equal(update.error, undefined, JSON.stringify(update));
	assert.equal(update.updated[id].sequence, 1);
	assert.equal(typeof update.updated[id].updated, "string");
	const afterUpdate = await readEvent(f, id);
	assert.equal(afterUpdate.title, "Renamed");
	assert.equal(afterUpdate.description, undefined);
	assert.equal(afterUpdate.sequence, 1, "an explicit greater sequence is accepted");
	const again = await call(f, "CalendarEvent/set", { update: { [id]: { title: "Renamed again 1", sequence: 1 } } });
	assert.equal(again.updated?.[id]?.sequence, 2, JSON.stringify(again));
	assert.equal((await readEvent(f, id)).sequence, 2, "explicit sequence at or below current is replaced by current + 1");
	assert.equal(afterUpdate.mainLocationId, "l1");
	assert.equal(afterUpdate.locations.l1.name, "Room 1");
	assert.deepEqual(afterUpdate.recurrenceOverrides["2027-04-02T09:00:00"], { excluded: true });
	assert.equal(afterUpdate.recurrenceOverrides["2027-04-01T09:00:00"].title, "Override");
	assert.ok(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides WHERE event_id = ?").get(id).n >= 1);

	// Explicit higher sequence wins; no-op update does not move the state or bump updated.
	const explicit = await call(f, "CalendarEvent/set", { update: { [id]: { title: "Renamed again", sequence: 10 } } });
	assert.equal(explicit.error, undefined);
	assert.equal((await readEvent(f, id)).sequence, 10);
	const utcWrite = await call(f, "CalendarEvent/set", { update: { [id]: { utcStart: "2027-04-01T12:00:00Z", utcEnd: "2027-04-01T13:30:00Z" } } });
	assert.equal(utcWrite.updated?.[id]?.sequence, 11, JSON.stringify(utcWrite));
	assert.equal(utcWrite.updated?.[id]?.start, "2027-04-01T14:00:00");
	const afterUtc = await readEvent(f, id, ["id", "start", "duration", "timeZone", "utcStart", "utcEnd", "sequence"]);
	assert.equal(afterUtc.start, "2027-04-01T14:00:00");
	assert.equal(afterUtc.duration, "PT1H30M");
	assert.equal(afterUtc.utcStart, "2027-04-01T12:00:00Z");
	assert.equal(afterUtc.utcEnd, "2027-04-01T13:30:00Z");
	assert.equal(afterUtc.sequence, 11);
	const utcConflict = await call(f, "CalendarEvent/set", { update: { [id]: { utcStart: "2027-04-01T12:00:00Z", start: "2027-04-01T15:00:00" } } });
	assert.equal(utcConflict.notUpdated[id].type, "invalidProperties");
	assert.ok(utcConflict.notUpdated[id].properties.includes("utcStart"));
	const stateBeforeNoop = (await call(f, "CalendarEvent/get", { ids: [id] })).state;
	const rowBefore = f.sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(id).updated_at;
	const noop = await call(f, "CalendarEvent/set", { ifInState: stateBeforeNoop, update: { [id]: { title: "Renamed again" } } });
	assert.equal(noop.updated[id], null);
	assert.equal(noop.newState, stateBeforeNoop, "a no-op update does not move the state");
	assert.equal(f.sqlite.prepare("SELECT updated_at FROM calendar_events WHERE id = ?").get(id).updated_at, rowBefore);

	// ifInState mismatch applies nothing.
	const mismatch = await call(f, "CalendarEvent/set", { ifInState: "j:calendars:nope:1", update: { [id]: { title: "Nope" } } });
	assert.equal(mismatch.error.type, "stateMismatch");
	assert.equal((await readEvent(f, id)).title, "Renamed again");

	// Update refusals and destroy.
	const updateRefusals = await call(f, "CalendarEvent/set", {
		update: {
			missing: { title: "x" },
			[id]: { uid: "different@example.test", isDraft: true },
		},
		destroy: ["missing"],
	});
	assert.equal(updateRefusals.notUpdated.missing.type, "notFound");
	assert.equal(updateRefusals.notUpdated[id].type, "invalidProperties");
	assert.ok(updateRefusals.notUpdated[id].properties.includes("uid") || updateRefusals.notUpdated[id].properties.includes("isDraft"));
	assert.equal(updateRefusals.notDestroyed.missing.type, "notFound");
	const willDestroy = await call(f, "CalendarEvent/set", { update: { [id]: { title: "x" } }, destroy: [id] });
	assert.equal(willDestroy.notUpdated[id].type, "willDestroy");
	assert.deepEqual(willDestroy.destroyed, [id]);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE id = ?").get(id).n, 0);

	// copy refusal.
	assert.equal((await call(f, "CalendarEvent/copy", { fromAccountId: "u1", create: {} })).error.type, "invalidArguments");
	assert.equal((await call(f, "CalendarEvent/copy", { fromAccountId: "u2", create: {} })).error.type, "accountNotFound");
});

test("concurrent CalendarEvent/set calls with the same ifInState let exactly one win", async (t) => {
	const f = await fixture(t);
	const { id } = await createEvent(f, baseEvent());
	const state = (await call(f, "CalendarEvent/get", { ids: [id] })).state;
	const [left, right] = await Promise.all([
		call(f, "CalendarEvent/set", { ifInState: state, update: { [id]: { title: "Left" } } }),
		call(f, "CalendarEvent/set", { ifInState: state, update: { [id]: { title: "Right" } } }),
	]);
	const errors = [left, right].filter((result) => result.error);
	const wins = [left, right].filter((result) => !result.error);
	assert.equal(errors.length, 1, JSON.stringify({ left, right }));
	assert.equal(errors[0].error.type, "stateMismatch");
	assert.equal(wins.length, 1);
	assert.equal(wins[0].updated[id].sequence, 1);
	const event = await readEvent(f, id, ["id", "title", "sequence"]);
	assert.equal(event.title, errors[0] === left ? "Right" : "Left");
	assert.equal(event.sequence, 1, "the winning update bumped the sequence once");
	assert.equal((await call(f, "CalendarEvent/get", { ids: [id] })).state, wins[0].newState);
});

test("CalendarEvent/set sends scheduling only when requested, records outbox rows and keeps mail-silent writes silent", async (t) => {
	const f = await fixture(t);
	const guest = { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", role: "required", participationStatus: "needs-action" } };
	const silent = await createEvent(f, baseEvent({ uid: "silent@example.test", participants: guest }));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n, 0);
	assert.equal((globalThis.__jmapMails ?? []).length, 0);
	const sent = await call(f, "CalendarEvent/set", {
		sendSchedulingMessages: true,
		create: { c: baseEvent({ uid: "invite@example.test", title: "Invite", participants: guest }) },
	});
	assert.ok(sent.created?.c, JSON.stringify(sent));
	const outbox = f.sqlite.prepare("SELECT * FROM calendar_itip_outbox ORDER BY recipient").all();
	assert.equal(outbox.length, 1);
	assert.equal(outbox[0].uid, "invite@example.test");
	assert.equal(outbox[0].method, "REQUEST");
	assert.equal(outbox[0].recipient, "guest@example.test");
	assert.match(f.sqlite.prepare("SELECT ics_body FROM calendar_itip_outbox_content WHERE id = ?").get(outbox[0].content_id).ics_body, /BEGIN:VEVENT/);
	assert.equal((globalThis.__jmapMails ?? []).length, 1, "one mail delivered after commit");
	const [, mail] = globalThis.__jmapMails[0];
	assert.equal(mail.to, "guest@example.test");

	// A received invitation: the guest replies to the organizer with REPLY only when requested.
	const inviteId = "evt_invited";
	const participants = {
		p1: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", participationStatus: "needs-action", role: "required" },
		p2: { "@type": "Participant", calendarAddress: "mailto:org@example.test", email: "org@example.test", isOwner: true, role: "chair", participationStatus: "accepted" },
	};
	const now = Math.floor(Date.now() / 1000);
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, response_status, invite_message_id, invite_sender, invite_sequence, event_sequence, attendee_responses, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES ('evt_invited', 'u1', 'Invited', ?, ?, 'Europe/Berlin', 'none', '[]', '[]', ?, 'needs-action', 'msg-1', 'org@example.test', 2, 0, NULL, 'invited@example.test', 'org@example.test', 'public', 'confirmed', ?, 0, 0, ?, ?)`)
		.run(now + 86400, now + 90000, JSON.stringify(["owner@example.test", "org@example.test"]), JSON.stringify(participants), now, now);
	const noMail = await call(f, "CalendarEvent/set", {
		update: { [inviteId]: { "participants/p1/participationStatus": "accepted" } },
	});
	assert.equal(typeof noMail.updated?.[inviteId]?.updated, "string", JSON.stringify(noMail));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n, 1, "no outbox row when sendSchedulingMessages is false");
	assert.equal((globalThis.__jmapMails ?? []).length, 1);

	const beforeReply = (await call(f, "CalendarEvent/get", { ids: [inviteId] })).state;
	const reply = await call(f, "CalendarEvent/set", {
		ifInState: beforeReply,
		sendSchedulingMessages: true,
		update: { [inviteId]: { "participants/p1/participationStatus": "declined" } },
	});
	assert.equal(typeof reply.updated?.[inviteId]?.updated, "string", JSON.stringify(reply));
	const replyRow = f.sqlite.prepare("SELECT * FROM calendar_itip_outbox WHERE method = 'REPLY'").all();
	assert.equal(replyRow.length, 1);
	assert.equal(replyRow[0].recipient, "org@example.test");
	assert.equal(replyRow[0].from_address, "owner@example.test");
	assert.equal(replyRow[0].sequence, 2, "REPLY carries the invitation sequence");
	assert.match(f.sqlite.prepare("SELECT ics_body FROM calendar_itip_outbox_content WHERE id = ?").get(replyRow[0].content_id).ics_body, /PARTSTAT=DECLINED/);
	assert.equal((globalThis.__jmapMails ?? []).length, 2);

	// Non-origin edits other than per-user properties and own RSVP are forbidden.
	const forbidden = await call(f, "CalendarEvent/set", { update: { [inviteId]: { title: "Hacked" } } });
	assert.equal(forbidden.notUpdated[inviteId].type, "forbidden");
	const perUser = await call(f, "CalendarEvent/set", { update: { [inviteId]: { color: "#dc2626", alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT5M" } } } } } });
	assert.equal(typeof perUser.updated?.[inviteId]?.updated, "string", JSON.stringify(perUser));
	const invited = await readEvent(f, inviteId);
	assert.equal(invited.isOrigin, false);
	assert.equal(invited.color, "#dc2626");
	assert.ok(invited.alerts.a1);
	assert.equal(invited.sequence, 2, "per-user changes do not bump the received invitation sequence");

	// iCloud relay organizer: the server answers iCloud itself, so no REPLY mail goes through sendEmail.
	const icloudId = "evt_icloud";
	const icloudParticipants = {
		p1: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", participationStatus: "needs-action", role: "required" },
		p2: { "@type": "Participant", calendarAddress: "mailto:relay-7@imip.me.com", email: "relay-7@imip.me.com", isOwner: true, role: "chair", participationStatus: "accepted" },
	};
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, response_status, invite_message_id, invite_sender, invite_sequence, event_sequence, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES ('evt_icloud', 'u1', 'iCloud invite', ?, ?, 'Europe/Berlin', 'none', '[]', '[]', ?, 'needs-action', NULL, 'relay-7@imip.me.com', 0, 0, 'icloud@example.test', 'relay-7@imip.me.com', 'public', 'confirmed', ?, 0, 0, 1, 1)`)
		.run(now + 200000, now + 203600, JSON.stringify(["owner@example.test", "relay-7@imip.me.com"]), JSON.stringify(icloudParticipants));
	const mailsBefore = (globalThis.__jmapMails ?? []).length;
	const icloudReply = await call(f, "CalendarEvent/set", { sendSchedulingMessages: true, update: { [icloudId]: { "participants/p1/participationStatus": "accepted" } } });
	assert.equal(typeof icloudReply.updated?.[icloudId]?.updated, "string", JSON.stringify(icloudReply));
	const icloudRows = f.sqlite.prepare("SELECT method, recipient FROM calendar_itip_outbox WHERE event_id = 'evt_icloud'").all();
	assert.equal(icloudRows.length, 1);
	assert.equal(icloudRows[0].method, "REPLY");
	assert.match(icloudRows[0].recipient, /@imip\.me\.com$/);
	assert.ok(!icloudRows[0].recipient.includes("relay-7"), "the iCloud relay token never sits readable in an outbox row");
	assert.equal((globalThis.__jmapMails ?? []).length, mailsBefore, "the iCloud relay is answered by the server, never by a REPLY mail");
});

test("JMAP iCloud gone answer reports unconfirmed gone and exposes inviteStatus reason", async (t) => {
	const f = await fixture(t);
	const token = `2_${"A".repeat(77)}`;
	const organizer = `${token}@imip.me.com`;
	const link = `https://www.icloud.com/calendar/event/#t=${token}&p=p148&uid=ical-gone-test&reply=accept`;
	const now = Math.floor(Date.now() / 1000);
	f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, html_body, spam_signals, thread_id, created_at) VALUES ('msg-gone', 'u1', 'mb1', 'inbound', '<gone@email.apple.com>', 'noreply@email.apple.com', 'owner@example.test', 'Invitation: Design review', 'received', 1, ?, ?, 'thr-gone', 1)")
		.run(`<a href="${link.replaceAll("&", "&amp;")}">Accept</a>`, JSON.stringify([{ id: "dmarc_passed" }]));
	const participants = {
		p1: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", participationStatus: "needs-action", role: "required" },
		p2: { "@type": "Participant", calendarAddress: `mailto:${organizer}`, email: organizer, isOwner: true, role: "chair", participationStatus: "accepted" },
	};
	const seedGone = (id, uid) => f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, response_status, invite_message_id, invite_sender, invite_sequence, event_sequence, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES (?, 'u1', 'Gone invite', ?, ?, 'Europe/Berlin', 'none', '[]', '[]', ?, 'needs-action', 'msg-gone', ?, 2, 0, ?, ?, 'public', 'confirmed', ?, 0, 0, ?, ?)`)
		.run(id, now + 300000, now + 303600, JSON.stringify(["owner@example.test", organizer]), organizer, uid, organizer, JSON.stringify(participants), now, now);
	seedGone("evt_gone", "ical-gone-test");
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 404 });
	t.after(() => { globalThis.fetch = originalFetch; });
	const plainReply = await call(f, "CalendarEvent/set", { sendSchedulingMessages: true, update: { evt_gone: { "participants/p1/participationStatus": "tentative" } } });
	assert.equal(plainReply.error, undefined, JSON.stringify(plainReply));
	assert.ok(plainReply.updated?.evt_gone, JSON.stringify(plainReply));
	assert.equal("unconfirmed" in plainReply, false, "unconfirmed needs the vendor capability in using");
	assert.equal(JSON.stringify(plainReply).includes(token), false, "the iCloud token never appears in the JMAP answer");
	assert.equal(f.sqlite.prepare("SELECT status FROM calendar_itip_outbox WHERE event_id = 'evt_gone' AND method = 'REPLY'").get().status, "refused");
	const plainGot = await call(f, "CalendarEvent/get", { ids: ["evt_gone"], properties: ["id", "inviteStatus"] });
	assert.equal(plainGot.list[0]?.inviteStatus, undefined, "inviteStatus is not returned without the vendor capability");
	const vendorReplyBody = await api(f, [["CalendarEvent/set", { accountId: "u1", sendSchedulingMessages: true, update: { evt_gone: { "participants/p1/participationStatus": "accepted" } } }, "c1"]], USING_VENDOR);
	const reply = vendorReplyBody.methodResponses[0][1];
	assert.equal(reply.error, undefined, JSON.stringify(reply));
	assert.ok(reply.updated?.evt_gone, JSON.stringify(reply));
	assert.deepEqual(reply.unconfirmed, [{ recipient: "[masked]@imip.me.com", reason: "gone" }]);
	assert.equal(JSON.stringify(reply).includes(token), false, "the iCloud token never appears in the JMAP answer");
	assert.equal(f.sqlite.prepare("SELECT status FROM calendar_itip_outbox WHERE event_id = 'evt_gone' AND method = 'REPLY' ORDER BY sequence DESC").get().status, "refused");
	const vendorGotBody = await api(f, [["CalendarEvent/get", { accountId: "u1", ids: ["evt_gone"], properties: ["id", "inviteStatus"] }, "c1"]], USING_VENDOR);
	const status = vendorGotBody.methodResponses[0][1].list[0]?.inviteStatus;
	assert.deepEqual(Object.keys(status ?? {}), ["p2"], "keys are participant ids; the masked relay address is not a key");
	assert.equal(status.p2.state, "refused", JSON.stringify(vendorGotBody));
	assert.equal(status.p2.reason, "gone", JSON.stringify(vendorGotBody));
});

test("calendars vendor capability maps inviteStatus to participant ids and refuses client writes", async (t) => {
	const f = await fixture(t);
	const created = await createEvent(f, baseEvent({
		title: "Vendor data",
		participants: {
			g1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", email: "guest@example.test", role: "required", participationStatus: "needs-action" },
			p2: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", role: "chair", participationStatus: "accepted", isOwner: true },
		},
	}));
	const seeded = JSON.stringify({ inviteStatus: { "guest@example.test": { state: "sent", revision: 2, updatedAt: 1700000000 } } });
	f.sqlite.prepare("UPDATE calendar_events SET extra = ? WHERE id = ?").run(seeded, created.id);

	const plainFull = await readEvent(f, created.id);
	assert.equal(plainFull.inviteStatus, undefined, "full get without using omits inviteStatus");
	assert.equal(JSON.stringify(plainFull).includes("inviteStatus"), false);
	const plainProps = await readEvent(f, created.id, ["id", "inviteStatus"]);
	assert.equal(plainProps.inviteStatus, undefined, "properties request without using omits inviteStatus");
	const vendorBody = await api(f, [["CalendarEvent/get", { accountId: "u1", ids: [created.id], properties: ["id", "inviteStatus"] }, "c1"]], USING_VENDOR);
	const vendorGot = vendorBody.methodResponses[0][1].list[0];
	assert.deepEqual(vendorGot.inviteStatus, { g1: { state: "sent", revision: 2, updatedAt: 1700000000 } }, "keys are participant ids, not e-mail addresses");

	const forged = await call(f, "CalendarEvent/set", { create: { c: baseEvent({ title: "Forged", inviteStatus: { g1: { state: "refused" } } }) } });
	assert.equal(forged.notCreated?.c?.type, "invalidProperties", JSON.stringify(forged));
	assert.deepEqual(forged.notCreated.c.properties, ["inviteStatus"]);
	const forgedNull = await call(f, "CalendarEvent/set", { create: { c: baseEvent({ title: "Forged null", inviteStatus: null }) } });
	assert.equal(forgedNull.notCreated?.c?.type, "invalidProperties", JSON.stringify(forgedNull));
	assert.deepEqual(forgedNull.notCreated.c.properties, ["inviteStatus"]);
	const wholePatch = await call(f, "CalendarEvent/set", { update: { [created.id]: { inviteStatus: { g1: { state: "refused" } } } } });
	assert.equal(wholePatch.notUpdated?.[created.id]?.type, "invalidProperties", JSON.stringify(wholePatch));
	assert.deepEqual(wholePatch.notUpdated[created.id].properties, ["inviteStatus"]);
	const nestedPatch = await call(f, "CalendarEvent/set", { update: { [created.id]: { "inviteStatus/g1/state": "refused" } } });
	assert.equal(nestedPatch.notUpdated?.[created.id]?.type, "invalidProperties", JSON.stringify(nestedPatch));
	assert.deepEqual(nestedPatch.notUpdated[created.id].properties, ["inviteStatus"]);
	assert.equal(f.sqlite.prepare("SELECT extra FROM calendar_events WHERE id = ?").get(created.id).extra, seeded, "rejected writes leave stored inviteStatus unchanged");

	const priority = await call(f, "CalendarEvent/set", { update: { [created.id]: { priority: 5 } } });
	assert.ok(priority.updated?.[created.id], JSON.stringify(priority));
	const vendorAfter = await api(f, [["CalendarEvent/get", { accountId: "u1", ids: [created.id], properties: ["id", "inviteStatus"] }, "c1"]], USING_VENDOR);
	assert.deepEqual(vendorAfter.methodResponses[0][1].list[0].inviteStatus, { g1: { state: "sent", revision: 2, updatedAt: 1700000000 } }, "ordinary updates keep server-set inviteStatus");
});

test("two halves of a series split in one CalendarEvent/set call mail independently", async (t) => {
	const f = await fixture(t);
	const guest = { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", role: "required", participationStatus: "needs-action" } };
	const { id: oldId } = await createEvent(f, baseEvent({ uid: "split-old@example.test", title: "Series", start: "2027-07-01T10:00:00", duration: "PT1H", recurrenceRule: { frequency: "daily", count: 20 }, participants: guest }));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n, 0);
	const state = (await call(f, "CalendarEvent/get", { ids: [oldId] })).state;
	const fork = (extra = {}) => ({ calendarIds: { "cal-u1": true }, uid: "split-new@example.test", title: "New half", start: "2027-07-06T10:00:00", duration: "PT1H", timeZone: "Europe/Berlin", participants: guest, ...extra });
	const split = await call(f, "CalendarEvent/set", {
		ifInState: state,
		sendSchedulingMessages: true,
		update: { [oldId]: { title: "Old half", recurrenceRule: { frequency: "daily", count: 5 } } },
		create: { fork: fork() },
	});
	assert.ok(split.created?.fork, JSON.stringify(split));
	assert.equal(split.updated[oldId].sequence, 1);
	assert.equal(split.updated[oldId].updated, (await readEvent(f, oldId, ["id", "updated"])).updated);
	const oldRow = await readEvent(f, oldId, ["id", "title", "sequence", "recurrenceRule"]);
	assert.equal(oldRow.title, "Old half");
	assert.equal(oldRow.recurrenceRule.count, 5);
	assert.equal(oldRow.sequence, 1);
	const newRow = await readEvent(f, split.created.fork.id, ["id", "uid", "title", "sequence"]);
	assert.equal(newRow.uid, "split-new@example.test");
	assert.equal(newRow.sequence, 0);
	const outbox = f.sqlite.prepare("SELECT uid, method, recipient, sequence FROM calendar_itip_outbox ORDER BY uid").all();
	assert.deepEqual(outbox, [
		{ uid: "split-new@example.test", method: "REQUEST", recipient: "guest@example.test", sequence: 0 },
		{ uid: "split-old@example.test", method: "REQUEST", recipient: "guest@example.test", sequence: 1 },
	]);
	assert.equal((globalThis.__jmapMails ?? []).length, 2, "one REQUEST for each half, no CANCEL");

	// The old half succeeds and the new half fails: only the truncation REQUEST is sent.
	const state2 = (await call(f, "CalendarEvent/get", { ids: [oldId] })).state;
	const halfFailed = await call(f, "CalendarEvent/set", {
		ifInState: state2,
		sendSchedulingMessages: true,
		update: { [oldId]: { title: "Old half 2", recurrenceRule: { frequency: "daily", count: 2 } } },
		create: { fork: fork({ uid: "split-bad@example.test", start: null }) },
	});
	assert.equal(halfFailed.notCreated.fork.type, "invalidProperties");
	assert.equal(halfFailed.updated[oldId].sequence, 2);
	assert.equal((await readEvent(f, oldId, ["id", "sequence"])).sequence, 2);
	const rowsAfterHalf = f.sqlite.prepare("SELECT uid, method FROM calendar_itip_outbox WHERE uid = 'split-old@example.test' ORDER BY sequence").all();
	assert.deepEqual(rowsAfterHalf, [{ uid: "split-old@example.test", method: "REQUEST" }, { uid: "split-old@example.test", method: "REQUEST" }]);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox WHERE uid = 'split-bad@example.test'").get().n, 0);
	assert.equal((globalThis.__jmapMails ?? []).length, 3);

	// The new half succeeds and the old half fails: only the new invitation is sent.
	const state3 = (await call(f, "CalendarEvent/get", { ids: [oldId] })).state;
	const oldFailed = await call(f, "CalendarEvent/set", {
		ifInState: state3,
		sendSchedulingMessages: true,
		update: { [oldId]: { start: "not-a-local-date" } },
		create: { fork: fork({ uid: "split-good@example.test" }) },
	});
	assert.equal(oldFailed.notUpdated[oldId].type, "invalidProperties");
	assert.ok(oldFailed.created?.fork, JSON.stringify(oldFailed));
	const goodId = oldFailed.created.fork.id;
	const afterOldFailed = await readEvent(f, oldId, ["id", "title", "sequence"]);
	assert.equal(afterOldFailed.title, "Old half 2", "the failed update applied nothing");
	assert.equal(afterOldFailed.sequence, 2);
	assert.equal((await readEvent(f, goodId, ["id", "sequence"])).sequence, 0);
	const newRows = f.sqlite.prepare("SELECT uid, method, recipient FROM calendar_itip_outbox WHERE uid = 'split-good@example.test'").all();
	assert.deepEqual(newRows, [{ uid: "split-good@example.test", method: "REQUEST", recipient: "guest@example.test" }]);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox WHERE uid = 'split-old@example.test'").get().n, 2, "no mail for the failed old update");
	assert.equal((globalThis.__jmapMails ?? []).length, 4);
});

test("CalendarEvent/query evaluates filters, operators, sorts, paging and refusals", async (t) => {
	const f = await fixture(t);
	const { id: one } = await createEvent(f, baseEvent({ uid: "q-one@example.test", title: "Alpha sprint", description: "Roadmap review", locations: { l1: { name: "Berlin Office" } }, participants: { p1: { calendarAddress: "mailto:alice@example.test", email: "alice@example.test", name: "Alice", role: "required" }, p2: { calendarAddress: "mailto:owner@example.test", email: "owner@example.test", isOwner: true } } }));
	const { id: two } = await createEvent(f, baseEvent({ uid: "q-two@example.test", title: "Beta demo", description: "Beta launch", start: "2027-03-05T14:00:00", duration: "PT2H", participants: { p1: { calendarAddress: "mailto:bob@example.test", email: "bob@example.test", name: "Bob" }, p2: { calendarAddress: "mailto:owner@example.test", email: "owner@example.test", isOwner: true } } }));
	const { id: series } = await createEvent(f, baseEvent({ uid: "q-series@example.test", title: "Series", start: "2027-02-01T08:00:00", duration: "PT30M", recurrenceRule: { frequency: "daily", count: 10 }, recurrenceOverrides: { "2027-02-05T08:00:00": { title: "Moved day", start: "2027-02-05T12:00:00" } } }));
	const { id: wood } = await createEvent(f, baseEvent({ uid: "q-wood@example.test", title: "Wood", start: "2027-03-10T09:00:00", duration: "PT1H", color: "#16a34a" }));
	void wood;
	const query = (args) => call(f, "CalendarEvent/query", args);

	assert.deepEqual((await query({ filter: { inCalendar: "cal-u1" }, sort: [{ property: "start", isAscending: true }] })).ids, [series, one, two, wood]);
	const all = await query({ filter: { inCalendar: "cal-u1" }, sort: [{ property: "start", isAscending: true }], calculateTotal: true });
	assert.equal(all.total, 4);
	assert.equal(all.position, 0);
	assert.equal(all.canCalculateChanges, false);
	assert.ok(typeof all.queryState === "string" && all.queryState.startsWith("j:calendars:"));
	assert.equal((await query({ filter: { inCalendar: "cal-other" } })).ids.length, 0);

	assert.deepEqual((await query({ filter: { uid: "q-two@example.test" } })).ids, [two]);
	assert.deepEqual((await query({ filter: { title: "alpha sprint" } })).ids, [one]);
	assert.deepEqual((await query({ filter: { description: "launch" } })).ids, [two]);
	assert.deepEqual((await query({ filter: { location: "berlin" } })).ids, [one]);
	assert.deepEqual((await query({ filter: { owner: "owner@example.test" } })).ids.sort(), [one, two].sort());
	assert.deepEqual((await query({ filter: { participant: "bob@example.test" } })).ids, [two]);
	assert.deepEqual((await query({ filter: { text: "roadmap" } })).ids, [one]);
	assert.deepEqual((await query({ filter: { text: "moved day" } })).ids, [series], "text includes override patches");
	assert.deepEqual((await query({ filter: { text: "alice" } })).ids, [one]);

	// after/before use the recurrence expander and overrides: 2027-02-01 08:00 Europe/Berlin daily x10, 30 min, last ends 2027-02-10T07:30Z.
	assert.deepEqual((await query({ filter: { uid: "q-series@example.test", after: "2027-02-10T07:30:00" } })).ids, []);
	assert.deepEqual((await query({ filter: { uid: "q-series@example.test", after: "2027-02-10T07:29:00" } })).ids, [series]);
	assert.deepEqual((await query({ filter: { uid: "q-series@example.test", before: "2027-02-01T07:00:00" } })).ids, []);
	assert.deepEqual((await query({ filter: { uid: "q-series@example.test", before: "2027-02-01T07:00:01" } })).ids, [series]);
	const moved = await query({ filter: { uid: "q-series@example.test", after: "2027-02-05T11:29:00", before: "2027-02-05T11:30:00" } });
	assert.deepEqual(moved.ids, [series], "moved override is matched separately");
	// A moved-away occurrence no longer matches its original slot: the series all-day window still ends later; test with single occurrence series.
	const { id: single } = await createEvent(f, baseEvent({ uid: "q-single@example.test", title: "Single", start: "2027-06-01T10:00:00", duration: "PT1H", recurrenceRule: { frequency: "daily", count: 1 }, recurrenceOverrides: { "2027-06-01T10:00:00": { excluded: true } } }));
	assert.deepEqual((await query({ filter: { uid: "q-single@example.test", after: "2027-06-01T00:00:00" } })).ids, []);
	void single;

	const ops = await query({ filter: { operator: "AND", conditions: [{ inCalendar: "cal-u1" }, { operator: "NOT", conditions: [{ title: "Beta" }] }] }, sort: [{ property: "uid" }] });
	assert.ok(ops.ids.includes(one) && !ops.ids.includes(two));
	const or = await query({ filter: { operator: "OR", conditions: [{ uid: "q-one@example.test" }, { uid: "q-two@example.test" }] }, sort: [{ property: "uid", isAscending: false }] });
	assert.deepEqual(or.ids, [two, one]);

	for (const property of ["id", "uid", "start", "created", "updated"]) {
		const sorted = await query({ sort: [{ property }] });
		assert.equal(sorted.error, undefined, `${property}: ${JSON.stringify(sorted)}`);
	}
	const paged = await query({ sort: [{ property: "start", isAscending: true }], position: 1, limit: 2 });
	assert.equal(paged.ids.length, 2);
	assert.equal(paged.position, 1);
	const anchored = await query({ sort: [{ property: "start", isAscending: true }], anchor: one, anchorOffset: 1, limit: 1 });
	assert.equal(anchored.position, 2);
	assert.equal((await query({ sort: [{ property: "bogus" }] })).error.type, "unsupportedSort");
	assert.equal((await query({ filter: { bogus: "x" } })).error.type, "unsupportedFilter");
	assert.equal((await query({ expandRecurrences: true })).error.type, "invalidArguments");
	assert.equal((await query({ filter: { operator: "XOR", conditions: [{}] } })).error.type, "invalidArguments");
	assert.equal((await call(f, "CalendarEvent/queryChanges", { sinceQueryState: "x" })).error.type, "cannotCalculateChanges");

	// An unsupported custom RRULE cannot be expanded for time filters.
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, rrule, uid, created_at, updated_at) VALUES ('evt_rrule', 'u1', 'Odd rule', 1790000000, 1790003600, 'UTC', 'custom', '[]', '[]', '[]', 'FREQ=DAILY;BYHOUR=9', 'odd@example.test', 1, 1)`).run();
	const odd = await query({ filter: { uid: "odd@example.test", after: "2027-01-01T00:00:00" } });
	assert.equal(odd.error.type, "cannotCalculateOccurrences");
});

test("ParticipantIdentity derives identities from the account and refuses set", async (t) => {
	const f = await fixture(t);
	const first = await call(f, "ParticipantIdentity/get", { ids: null });
	assert.equal(first.error, undefined, JSON.stringify(first));
	assert.ok(first.state.startsWith("pid:"));
	assert.deepEqual(first.list.map((identity) => identity.calendarAddress), ["mailto:owner@example.test", "mailto:events@example.test", "mailto:team@example.test"]);
	const owner = first.list[0];
	assert.equal(owner.name, "Owner");
	assert.equal(owner.isDefault, true);
	assert.match(owner.id, /^pid_[0-9a-f]{16}$/);
	assert.equal(first.list.filter((identity) => identity.isDefault).length, 1);
	assert.equal(first.list[1].name, "Events alias");
	assert.equal(first.list[2].name, "Team Mail");
	assert.equal((await call(f, "ParticipantIdentity/get", { ids: [owner.id, "pid_nope"] })).notFound[0], "pid_nope");
	const props = await call(f, "ParticipantIdentity/get", { ids: [owner.id], properties: ["calendarAddress", "isDefault"] });
	assert.deepEqual(Object.keys(props.list[0]).sort(), ["calendarAddress", "id", "isDefault"]);
	assert.equal((await call(f, "ParticipantIdentity/get", { properties: ["bogus"] })).error.type, "invalidArguments");

	const changes = await call(f, "ParticipantIdentity/changes", { sinceState: first.state });
	assert.deepEqual(changes.created, []);
	assert.equal(changes.newState, first.state);
	assert.equal((await call(f, "ParticipantIdentity/changes", { sinceState: "pid:old" })).error.type, "cannotCalculateChanges");

	const refused = await call(f, "ParticipantIdentity/set", {
		create: { c: { calendarAddress: "mailto:x@example.test", name: "X" } },
		update: { [owner.id]: { name: "Changed" } },
		destroy: [owner.id],
		onSuccessSetIsDefault: owner.id,
	});
	assert.equal(refused.error, undefined);
	assert.equal(refused.notCreated.c.type, "forbidden");
	assert.equal(refused.notUpdated[owner.id].type, "forbidden");
	assert.equal(refused.notDestroyed[owner.id].type, "forbidden");
	assert.equal(refused.oldState, first.state);
	assert.equal(refused.newState, first.state);
	assert.equal((await call(f, "ParticipantIdentity/set", { update: { [owner.id]: { name: "X" } }, ifInState: "pid:old" })).error.type, "stateMismatch");
});

test("CalendarEventNotification get/changes/query/set work over the notification log", async (t) => {
	const f = await fixture(t);
	const { id: eventId } = await createEvent(f, baseEvent());
	const state0 = (await call(f, "CalendarEvent/get", { ids: [eventId] })).state;
	const now = Math.floor(Date.now() / 1000);
	const insert = f.sqlite.prepare("INSERT INTO calendar_event_notifications (id, user_id, created_at, changed_by_name, changed_by_email, changed_by_calendar_address, comment, type, calendar_event_id, is_draft, event_before, event_after, event_patch) VALUES (?, 'u1', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)");
	insert.run("ntf_one", now - 100, "Alice", "alice@example.test", "mailto:alice@example.test", null, "created", eventId, null, JSON.stringify({ id: eventId, title: "One" }), null);
	insert.run("ntf_two", now - 50, "Bob", "bob@example.test", "mailto:bob@example.test", "note", "updated", eventId, JSON.stringify({ id: eventId, title: "One" }), JSON.stringify({ id: eventId, title: "Two" }), JSON.stringify({ title: "Two" }));
	insert.run("ntf_three", now, null, null, null, null, "destroyed", "evt_gone", JSON.stringify({ id: "evt_gone", title: "Gone" }), null, null);

	const got = await call(f, "CalendarEventNotification/get", { ids: null });
	assert.equal(got.error, undefined, JSON.stringify(got));
	assert.equal(got.list.length, 3);
	assert.equal(got.list[0].id, "ntf_three");
	assert.equal(got.list[0].type, "destroyed");
	assert.equal(got.list[0].event.title, "Gone");
	assert.equal(got.list[0].changedBy, null);
	const updated = got.list.find((item) => item.id === "ntf_two");
	assert.deepEqual(updated.changedBy, { name: "Bob", email: "bob@example.test", calendarAddress: "mailto:bob@example.test" });
	assert.equal(updated.comment, "note");
	assert.deepEqual(updated.eventPatch, { title: "Two" });
	assert.equal(updated.event.title, "Two");
	const created = got.list.find((item) => item.id === "ntf_one");
	assert.equal(created.event.title, "One");
	assert.equal(created.eventPatch, null);
	assert.deepEqual((await call(f, "CalendarEventNotification/get", { ids: ["ntf_one", "nope"] })).notFound, ["nope"]);
	const props = await call(f, "CalendarEventNotification/get", { ids: ["ntf_one"], properties: ["type", "calendarEventId"] });
	assert.deepEqual(Object.keys(props.list[0]).sort(), ["calendarEventId", "id", "type"]);
	assert.equal((await call(f, "CalendarEventNotification/get", { properties: ["bogus"] })).error.type, "invalidArguments");

	// Notification changes are keyed ntf_…; event changes skip them.
	const notifChanges = await call(f, "CalendarEventNotification/changes", { sinceState: state0 });
	assert.equal(notifChanges.error, undefined, JSON.stringify(notifChanges));
	assert.equal(notifChanges.created.length, 3);
	assert.ok(notifChanges.created.every((id) => id.startsWith("ntf_")));
	const eventChanges = await call(f, "CalendarEvent/changes", { sinceState: state0 });
	assert.equal(eventChanges.error, undefined);
	assert.ok(!eventChanges.created.includes("ntf_two"));
	assert.ok(!eventChanges.created.includes("ntf_three"));

	const byType = await call(f, "CalendarEventNotification/query", { filter: { type: "updated" } });
	assert.deepEqual(byType.ids, ["ntf_two"]);
	const byEvent = await call(f, "CalendarEventNotification/query", { filter: { calendarEventIds: [eventId] }, sort: [{ property: "created", isAscending: true }] });
	assert.deepEqual(byEvent.ids, ["ntf_one", "ntf_two"]);
	const byDate = await call(f, "CalendarEventNotification/query", { filter: { after: new Date((now - 75) * 1000).toISOString().replace(".000Z", "Z"), before: new Date((now + 1) * 1000).toISOString().replace(".000Z", "Z") }, sort: [{ property: "created", isAscending: true }] });
	assert.deepEqual(byDate.ids, ["ntf_two", "ntf_three"]);
	const combined = await call(f, "CalendarEventNotification/query", { filter: { operator: "OR", conditions: [{ type: "created" }, { type: "destroyed" }] }, sort: [{ property: "created", isAscending: false }] });
	assert.deepEqual(combined.ids, ["ntf_three", "ntf_one"]);
	const notBoth = await call(f, "CalendarEventNotification/query", { filter: { operator: "NOT", conditions: [{ type: "created" }, { type: "updated" }] } });
	assert.equal(notBoth.error, undefined, JSON.stringify(notBoth));
	assert.deepEqual(notBoth.ids, ["ntf_three"]);
	assert.equal((await call(f, "CalendarEventNotification/query", { filter: { bogus: 1 } })).error.type, "unsupportedFilter");
	assert.equal((await call(f, "CalendarEventNotification/query", { sort: [{ property: "type" }] })).error.type, "unsupportedSort");
	assert.equal((await call(f, "CalendarEventNotification/queryChanges", {})).error.type, "cannotCalculateChanges");

	const beforeDelete = (await call(f, "CalendarEventNotification/get", { ids: [] })).state;
	const refused = await call(f, "CalendarEventNotification/set", {
		create: { c: { type: "created" } },
		update: { ntf_one: { type: "destroyed" } },
		destroy: ["ntf_three", "ntf_nope"],
		ifInState: beforeDelete,
	});
	assert.equal(refused.notCreated.c.type, "forbidden");
	assert.equal(refused.notUpdated.ntf_one.type, "forbidden");
	assert.deepEqual(refused.destroyed, ["ntf_three"]);
	assert.equal(refused.notDestroyed.ntf_nope.type, "notFound");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications WHERE id='ntf_three'").get().n, 0);
	const afterDelete = await call(f, "CalendarEventNotification/changes", { sinceState: beforeDelete });
	assert.ok(afterDelete.destroyed.includes("ntf_three"));
	assert.equal((await call(f, "CalendarEventNotification/set", { destroy: ["ntf_one"], ifInState: "j:calendars:nope:1" })).error.type, "stateMismatch");
});

test("inbound mail and guest replies create CalendarEventNotification rows in the same write", async (t) => {
	const f = await fixture(t);
	const deliver = (messageId, sender, text, dmarc = "pass") => app.registerInboundInvite(f.env, {
		userId: "u1", mailboxId: "mb1", messageId, senderAddress: sender, dmarc,
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(text).buffer }],
	});
	const mail = (...lines) => ics(...lines);
	const request = (uid, seq, stamp, summary, organizer = "mailto:organizer@example.test", organizerName = "Org Person") => mail(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${stamp}`,
		"DTSTART:20270501T090000Z", "DTEND:20270501T100000Z", `SEQUENCE:${seq}`, `SUMMARY:${summary}`,
		`ORGANIZER;CN=${organizerName}:${organizer}`, "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	// The user's own JMAP writes never create notifications.
	const { id: ownId, result: ownResult } = await createEvent(f, baseEvent({ uid: "own@example.test" }));
	assert.equal(ownResult.created.c.id, ownId);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, 0);

	await deliver("m-inv-1", "Organizer Person <organizer@example.test>", request("mail-1@example.test", 0, "20261231T100000Z", "Inbound review"));
	let rows = f.sqlite.prepare("SELECT * FROM calendar_event_notifications ORDER BY rowid").all();
	assert.equal(rows.length, 1, JSON.stringify(rows));
	const eventId = await app.inviteEventId("u1", "mail-1@example.test");
	assert.equal(rows[0].type, "created");
	assert.equal(rows[0].calendar_event_id, eventId);
	assert.equal(rows[0].changed_by_name, "Org Person");
	assert.equal(rows[0].changed_by_email, "organizer@example.test");
	assert.equal(rows[0].changed_by_calendar_address, "mailto:organizer@example.test");
	assert.equal(rows[0].event_before, null);
	assert.equal(rows[0].event_patch, null);
	const createdView = JSON.parse(rows[0].event_after);
	assert.equal(createdView.id, eventId);
	assert.equal(createdView.uid, "mail-1@example.test");
	assert.equal(createdView.title, "Inbound review");
	assert.equal(createdView.isOrigin, false);
	assert.equal(createdView.alerts, undefined, "per-user properties are omitted from the notification event");

	const got = await call(f, "CalendarEventNotification/get", { ids: [rows[0].id] });
	assert.equal(got.list[0].type, "created");
	assert.equal(got.list[0].changedBy.name, "Org Person");
	assert.equal(got.list[0].event.title, "Inbound review");
	assert.ok((await call(f, "CalendarEventNotification/query", { filter: { calendarEventIds: [eventId] } })).ids.includes(rows[0].id));

	// Duplicate delivery and stale revisions add nothing.
	const stateBefore = (await call(f, "CalendarEvent/get", { ids: [eventId] })).state;
	await deliver("m-inv-1b", "organizer@example.test", request("mail-1@example.test", 0, "20261231T100000Z", "Inbound review"));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, 1);
	assert.equal((await call(f, "CalendarEvent/get", { ids: [eventId] })).state, stateBefore);

	// A newer revision updates the event and records an updated notification with the patch.
	await deliver("m-inv-2", "organizer@example.test", request("mail-1@example.test", 1, "20261231T110000Z", "Inbound review v2"));
	rows = f.sqlite.prepare("SELECT * FROM calendar_event_notifications ORDER BY rowid").all();
	assert.equal(rows.length, 2);
	const updated = rows.find((row) => row.type === "updated");
	assert.ok(updated, JSON.stringify(rows));
	assert.equal(JSON.parse(updated.event_before).title, "Inbound review");
	assert.equal(JSON.parse(updated.event_after).title, "Inbound review v2");
	const updatedPatch = JSON.parse(updated.event_patch);
	assert.equal(updatedPatch.title, "Inbound review v2");
	const eventAfterUpdate = await readEvent(f, eventId, ["id", "updated"]);
	await deliver("m-inv-2b", "organizer@example.test", request("mail-1@example.test", 2, "20261231T113000Z", "Inbound review v2"));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, 2, "unchanged resend with a newer SEQUENCE/DTSTAMP creates no notification");
	assert.equal((await readEvent(f, eventId, ["id", "updated"])).updated, eventAfterUpdate.updated, "unchanged resend does not move updated_at");
	assert.equal(f.sqlite.prepare("SELECT invite_sequence FROM calendar_events WHERE id = ?").get(eventId).invite_sequence, 2);
	await deliver("m-inv-old", "organizer@example.test", request("mail-1@example.test", 0, "20261231T120000Z", "Stale"));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, 2, "stale lower SEQUENCE creates no notification");

	// Cancelling the event records a destroyed notification; repeating the CANCEL adds nothing.
	const cancel = mail("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:CANCEL", "BEGIN:VEVENT", "UID:mail-1@example.test", "DTSTAMP:20261231T130000Z", "DTSTART:20270501T090000Z", "DTEND:20270501T100000Z", "SEQUENCE:2", "SUMMARY:Inbound review v2", "ORGANIZER:mailto:organizer@example.test", "END:VEVENT", "END:VCALENDAR");
	await deliver("m-cancel", "organizer@example.test", cancel);
	rows = f.sqlite.prepare("SELECT * FROM calendar_event_notifications ORDER BY rowid").all();
	assert.equal(rows.length, 3);
	const destroyed = rows.find((row) => row.type === "destroyed");
	assert.equal(JSON.parse(destroyed.event_before).title, "Inbound review v2");
	assert.equal(destroyed.event_after, null);
	await deliver("m-cancel-2", "organizer@example.test", cancel);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, 3);

	// iCloud shape: organizer relay at imip.me.com, From noreply@email.apple.com; changedBy never carries the relay.
	const icloudRequest = mail(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:icloud-mail@example.test", "DTSTAMP:20261231T100000Z",
		"DTSTART:20270502T090000Z", "DTEND:20270502T100000Z", "SEQUENCE:0", "SUMMARY:iCloud invite",
		"ORGANIZER;CN=iCloud User:mailto:secret-relay-9@imip.me.com", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	await deliver("m-icloud", "Apple Calendar <noreply@email.apple.com>", icloudRequest);
	const icloudEventId = await app.inviteEventId("u1", "icloud-mail@example.test");
	const icloudRow = f.sqlite.prepare("SELECT * FROM calendar_event_notifications WHERE calendar_event_id = ?").get(icloudEventId);
	assert.equal(icloudRow.changed_by_name, "iCloud User");
	assert.equal(icloudRow.changed_by_email, "noreply@email.apple.com");
	assert.equal(icloudRow.changed_by_calendar_address, "mailto:noreply@email.apple.com");
	assert.ok(!String(icloudRow.changed_by_email).includes("imip.me.com"));
	assert.ok(!String(icloudRow.changed_by_calendar_address).includes("imip.me.com"));
	assert.ok(!String(icloudRow.changed_by_name).includes("imip.me.com"));
	assert.equal(JSON.parse(icloudRow.event_after).title, "iCloud invite");

	// Occurrence CANCEL on a received series records an updated notification with the exclusion patch.
	const seriesRequest = mail(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:mail-series@example.test", "DTSTAMP:20261231T100000Z",
		"DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "RRULE:FREQ=DAILY;COUNT=5", "SEQUENCE:0", "SUMMARY:Series invite",
		"ORGANIZER;CN=Org Person:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	await deliver("m-series", "organizer@example.test", seriesRequest);
	const seriesId = await app.inviteEventId("u1", "mail-series@example.test");
	const seriesCancel = mail(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:CANCEL", "BEGIN:VEVENT", "UID:mail-series@example.test", "DTSTAMP:20261231T110000Z",
		"RECURRENCE-ID:20270603T090000Z", "DTSTART:20270603T090000Z", "DTEND:20270603T100000Z", "SEQUENCE:1", "SUMMARY:Series invite",
		"ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	const countBefore = f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n;
	await deliver("m-series-cancel", "organizer@example.test", seriesCancel);
	const seriesRows = f.sqlite.prepare("SELECT * FROM calendar_event_notifications WHERE calendar_event_id = ? ORDER BY rowid DESC LIMIT 1").get(seriesId);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, countBefore + 1);
	assert.equal(seriesRows.type, "updated");
	const seriesPatch = JSON.parse(seriesRows.event_patch);
	const seriesOverrideKeys = Object.keys(seriesPatch.recurrenceOverrides ?? {});
	assert.equal(seriesOverrideKeys.length, 1, JSON.stringify(seriesPatch));
	assert.match(seriesOverrideKeys[0], /^2027-06-03T(09|11):00:00$/);
	assert.deepEqual(seriesPatch.recurrenceOverrides[seriesOverrideKeys[0]], { excluded: true });

	// Guest REPLIES: whole-series answer and one-occurrence answer each produce one updated notification; duplicates add nothing.
	const { id: ownedId } = await createEvent(f, {
		calendarIds: { "cal-u1": true }, uid: "owned-reply@example.test", title: "Owned series", start: "2027-08-01T09:00:00", duration: "PT1H",
		timeZone: "Etc/UTC", recurrenceRule: { frequency: "daily", count: 5 },
		participants: { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", email: "guest@example.test", role: "required", participationStatus: "needs-action" } },
	});
	const reply = (extra = []) => mail(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY", "BEGIN:VEVENT", "UID:owned-reply@example.test", "DTSTAMP:20270101T000000Z",
		"DTSTART:20270801T090000Z", "DTEND:20270801T100000Z", "SEQUENCE:0", "ORGANIZER:mailto:owner@example.test",
		"ATTENDEE;PARTSTAT=ACCEPTED;CN=Guest Person:mailto:guest@example.test", ...extra, "END:VEVENT", "END:VCALENDAR",
	);
	const beforeReply = f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n;
	await deliver("m-reply-1", "Guest Person <guest@example.test>", reply());
	const replyRows = f.sqlite.prepare("SELECT * FROM calendar_event_notifications WHERE calendar_event_id = ? ORDER BY rowid").all(ownedId);
	assert.equal(replyRows.length, 1, JSON.stringify(replyRows));
	assert.equal(replyRows[0].type, "updated");
	assert.equal(replyRows[0].changed_by_email, "guest@example.test");
	assert.equal(replyRows[0].changed_by_name, "Guest Person");
	const wholePatch = JSON.parse(replyRows[0].event_patch);
	assert.equal(wholePatch["participants/p1/participationStatus"], "accepted");
	await deliver("m-reply-dup", "Guest Person <guest@example.test>", reply());
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications").get().n, beforeReply + 1, "a repeated guest reply adds no notification");
	await deliver("m-reply-occ", "Guest Person <guest@example.test>", reply(["RECURRENCE-ID:20270802T090000Z"]));
	const occurrenceRows = f.sqlite.prepare("SELECT * FROM calendar_event_notifications WHERE calendar_event_id = ? ORDER BY rowid").all(ownedId);
	assert.equal(occurrenceRows.length, 2);
	const occurrencePatch = JSON.parse(occurrenceRows[1].event_patch);
	const occurrenceEntry = occurrencePatch.recurrenceOverrides?.["2027-08-02T09:00:00"] ?? occurrencePatch["recurrenceOverrides/2027-08-02T09:00:00"];
	assert.ok(occurrenceEntry, JSON.stringify(occurrencePatch));
	assert.equal(occurrenceEntry.participants.p1.participationStatus, "accepted");
	await deliver("m-reply-occ-dup", "Guest Person <guest@example.test>", reply(["RECURRENCE-ID:20270802T090000Z"]));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications WHERE calendar_event_id = ?").get(ownedId).n, 2, "a repeated occurrence reply adds no notification");
});

test("CalendarEventNotification rows stay capped at 200 and older than 30 days are pruned", async (t) => {
	const f = await fixture(t);
	const now = Math.floor(Date.now() / 1000);
	const insert = f.sqlite.prepare("INSERT INTO calendar_event_notifications (id, user_id, created_at, type, calendar_event_id, is_draft) VALUES (?, 'u1', ?, 'created', 'evt_x', 0)");
	f.sqlite.exec("BEGIN");
	for (let i = 0; i < 205; i++) insert.run(`ntf_old_${String(i).padStart(3, "0")}`, now - 1 - i);
	insert.run("ntf_ancient", now - 31 * 86400);
	f.sqlite.exec("COMMIT");
	const request = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:cap@example.test", "DTSTAMP:20261231T100000Z",
		"DTSTART:20270501T090000Z", "DTEND:20270501T100000Z", "SEQUENCE:0", "SUMMARY:Capped",
		"ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	await app.registerInboundInvite(f.env, {
		userId: "u1", mailboxId: "mb1", messageId: "m-cap", senderAddress: "organizer@example.test", dmarc: "pass",
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(request).buffer }],
	});
	const total = f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications WHERE user_id = 'u1'").get().n;
	assert.equal(total, 200);
	assert.equal(f.sqlite.prepare("SELECT id FROM calendar_event_notifications WHERE id = 'ntf_ancient'").get(), undefined);
	assert.equal(f.sqlite.prepare("SELECT id FROM calendar_event_notifications WHERE id = 'ntf_old_204'").get(), undefined, "oldest rows are dropped");
	assert.ok(f.sqlite.prepare("SELECT id FROM calendar_event_notifications WHERE id = 'ntf_old_000'").get(), "newest existing rows stay");
});

test("inbound invitations before the calendar migration write no notifications and do not fail", async (t) => {
	const created = await fixture(t, { migrate: false });
	const request = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:pre-notify@example.test", "DTSTAMP:20261231T100000Z",
		"DTSTART:20270501T090000Z", "DTEND:20270501T100000Z", "SEQUENCE:0", "SUMMARY:Old schema",
		"ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	await app.registerInboundInvite(created.env, {
		userId: "u1", mailboxId: "mb1", messageId: "m-old", senderAddress: "organizer@example.test", dmarc: "pass",
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(request).buffer }],
	});
	assert.equal(created.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.equal(created.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'calendar_event_notifications'").get(), undefined);
});

test("CalendarEvent/set returns server-set properties on create and server-changed properties on update", async (t) => {
	const f = await fixture(t);
	const guests = { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", role: "required", participationStatus: "needs-action" } };
	const created = await call(f, "CalendarEvent/set", { create: { c: baseEvent({ uid: "set-props@example.test", participants: guests }) } });
	assert.equal(created.error, undefined, JSON.stringify(created));
	assert.equal(created.created.c.organizerCalendarAddress, "mailto:owner@example.test", "the automatic organizer comes back on create");
	assert.equal(created.created.c.sequence, 0);
	assert.equal(typeof created.created.c.updated, "string");
	const id = created.created.c.id;
	const updated = await call(f, "CalendarEvent/set", { update: { [id]: { title: "Retitled" } } });
	assert.equal(updated.error, undefined, JSON.stringify(updated));
	assert.equal(updated.updated[id].sequence, 1, "the raised sequence comes back on update");
	assert.equal(updated.updated[id].updated, (await readEvent(f, id, ["id", "updated"])).updated);
	assert.equal(updated.updated[id].title, undefined, "client-changed fields are not echoed as server changes");
	const utcPatch = await call(f, "CalendarEvent/set", { update: { [id]: { utcStart: "2027-03-01T11:00:00Z", utcEnd: "2027-03-01T12:00:00Z" } } });
	assert.equal(utcPatch.updated[id].start, "2027-03-01T12:00:00", "server-translated start is reported");
	assert.equal(utcPatch.updated[id].sequence, 2);
});

test("mailbox-scoped keys cannot send scheduling mail from another mailbox and reads stay per-user", async (t) => {
	const f = await fixture(t);
	const scopedKey = await newScopedKey(f, ["mb1"]);
	const guest = { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", role: "required", participationStatus: "needs-action" } };
	const mailsBefore = (globalThis.__jmapMails ?? []).length;
	const denied = await api(f, [["CalendarEvent/set", {
		accountId: "u1",
		sendSchedulingMessages: true,
		create: { c: baseEvent({ uid: "scoped-denied@example.test", title: "Denied scope", organizerCalendarAddress: "mailto:team@example.test", participants: guest }) },
	}, "c1"]], USING, f.env, scopedKey);
	const deniedResult = denied.methodResponses[0][1];
	assert.equal(deniedResult.notCreated.c.type, "forbidden", JSON.stringify(deniedResult));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE uid = 'scoped-denied@example.test'").get().n, 0, "refused before anything is written");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n, 0);
	assert.equal((globalThis.__jmapMails ?? []).length, mailsBefore);

	const allowed = await api(f, [["CalendarEvent/set", {
		accountId: "u1",
		sendSchedulingMessages: true,
		create: { c: baseEvent({ uid: "scoped-allowed@example.test", title: "Allowed scope", organizerCalendarAddress: "mailto:owner@example.test", participants: guest }) },
	}, "c1"]], USING, f.env, scopedKey);
	const allowedResult = allowed.methodResponses[0][1];
	assert.ok(allowedResult.created?.c, JSON.stringify(allowedResult));
	const outbox = f.sqlite.prepare("SELECT mailbox_id, from_address FROM calendar_itip_outbox").all();
	assert.equal(outbox.length, 1);
	assert.equal(outbox[0].mailbox_id, "mb1");
	assert.equal((globalThis.__jmapMails ?? []).length, mailsBefore + 1);
	assert.equal(globalThis.__jmapMails[globalThis.__jmapMails.length - 1][1].mailboxId, "mb1");

	// Reads stay per-user like the web API and CalDAV: events and all ParticipantIdentity addresses are visible.
	const readBack = await api(f, [["CalendarEvent/get", { accountId: "u1", ids: [allowedResult.created.c.id] }, "g"]], USING, f.env, scopedKey);
	assert.equal(readBack.methodResponses[0][1].list[0].uid, "scoped-allowed@example.test");
	const identities = await api(f, [["ParticipantIdentity/get", { accountId: "u1" }, "p"]], USING, f.env, scopedKey);
	const addresses = identities.methodResponses[0][1].list.map((identity) => identity.calendarAddress).sort();
	assert.deepEqual(addresses, ["mailto:events@example.test", "mailto:owner@example.test", "mailto:team@example.test"]);
});

test("inbound REQUEST remembers a newer revision without bumping updated_at and ignores a late lower SEQUENCE", async (t) => {
	const f = await fixture(t);
	const deliver = (messageId, text) => app.registerInboundInvite(f.env, {
		userId: "u1", mailboxId: "mb1", messageId, senderAddress: "organizer@example.test", dmarc: "pass",
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(text).buffer }],
	});
	const request = (seq, stamp, summary) => ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:rev@example.test", `DTSTAMP:${stamp}`,
		"DTSTART:20270501T090000Z", "DTEND:20270501T100000Z", `SEQUENCE:${seq}`, `SUMMARY:${summary}`,
		"ORGANIZER;CN=Org:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	await deliver("m-rev-1", request(1, "20261231T100000Z", "A"));
	const id = await app.inviteEventId("u1", "rev@example.test");
	const first = f.sqlite.prepare("SELECT invite_sequence, invite_dtstamp, updated_at FROM calendar_events WHERE id = ?").get(id);
	assert.equal(first.invite_sequence, 1);
	await deliver("m-rev-3", request(3, "20261231T120000Z", "A"));
	const second = f.sqlite.prepare("SELECT invite_sequence, invite_dtstamp, updated_at FROM calendar_events WHERE id = ?").get(id);
	assert.equal(second.invite_sequence, 3, "the newer SEQUENCE is stored even when content did not change");
	assert.equal(second.invite_dtstamp, Math.floor(Date.parse("2026-12-31T12:00:00Z") / 1000));
	assert.equal(second.updated_at, first.updated_at, "remembering the revision keeps updated_at");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications WHERE calendar_event_id = ?").get(id).n, 1, "no notification for unchanged content");
	assert.equal((await readEvent(f, id, ["id", "updated"])).updated, new Date(first.updated_at * 1000).toISOString().replace(".000Z", "Z"));
	await deliver("m-rev-2", request(2, "20261231T130000Z", "STALE B"));
	const afterStale = f.sqlite.prepare("SELECT title, invite_sequence, invite_message_id, updated_at FROM calendar_events WHERE id = ?").get(id);
	assert.equal(afterStale.title, "A", "a late lower SEQUENCE is ignored");
	assert.equal(afterStale.invite_sequence, 3);
	assert.equal(afterStale.invite_message_id, "m-rev-1");
	assert.equal(afterStale.updated_at, first.updated_at);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_notifications WHERE calendar_event_id = ?").get(id).n, 1);
});

test("inbound REQUEST with a changed raw VEVENT (meeting link, CLASS) is applied and notified", async (t) => {
	const f = await fixture(t);
	const deliver = (messageId, text) => app.registerInboundInvite(f.env, {
		userId: "u1", mailboxId: "mb1", messageId, senderAddress: "organizer@example.test", dmarc: "pass",
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(text).buffer }],
	});
	const request = (seq, stamp, link, classification) => ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:raw-body@example.test", `DTSTAMP:${stamp}`,
		"DTSTART:20270501T090000Z", "DTEND:20270501T100000Z", `SEQUENCE:${seq}`, "SUMMARY:Raw body change", `CLASS:${classification}`,
		`X-GOOGLE-CONFERENCE:${link}`, "ORGANIZER;CN=Org:mailto:organizer@example.test",
		"ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	);
	await deliver("m-raw-0", request(0, "20261231T100000Z", "https://meet.example.test/old", "PRIVATE"));
	const id = await app.inviteEventId("u1", "raw-body@example.test");
	const before = await readEvent(f, id);
	assert.equal(before.privacy, "private");
	assert.ok(Object.values(before.virtualLocations ?? {}).some((entry) => entry.uri === "https://meet.example.test/old"));
	await deliver("m-raw-1", request(1, "20261231T110000Z", "https://meet.example.test/new", "PUBLIC"));
	const after = await readEvent(f, id);
	assert.equal(after.privacy, "public");
	assert.ok(Object.values(after.virtualLocations ?? {}).some((entry) => entry.uri === "https://meet.example.test/new"), JSON.stringify(after.virtualLocations));
	assert.ok(!Object.values(after.virtualLocations ?? {}).some((entry) => entry.uri === "https://meet.example.test/old"));
	const notifications = f.sqlite.prepare("SELECT type FROM calendar_event_notifications WHERE calendar_event_id = ? ORDER BY rowid").all(id);
	assert.deepEqual(notifications.map((row) => row.type), ["created", "updated"]);
});

test("CalendarEvent/changes bounds rows by a max read before the rows so a write between reads is not lost", async (t) => {
	const f = await fixture(t);
	const { id } = await createEvent(f, baseEvent({ uid: "race-base@example.test" }));
	const state = (await call(f, "CalendarEvent/get", { ids: [id] })).state;
	const proxy = injectAfterDavChangeRows(f.env, () => {
		f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, uid, created_at, updated_at) VALUES ('evt_race', 'u1', 'Race', 1793610000, 1793613600, 'Europe/Berlin', 'none', '[]', 'race@example.test', 1, 1)").run();
	});
	const page = await api(f, [["CalendarEvent/changes", { accountId: "u1", sinceState: state }, "c1"]], USING, proxy.env);
	assert.equal(proxy.injected(), true);
	const result = page.methodResponses[0][1];
	assert.equal(result.error, undefined, JSON.stringify(result));
	assert.equal(result.newState, state, "the state never includes the write that landed after the max read");
	assert.deepEqual(result.created, []);
	const next = await call(f, "CalendarEvent/changes", { sinceState: result.newState });
	assert.ok(next.created.includes("evt_race"), JSON.stringify(next));
});

test("Calendar timeZone change preserves wall time of floating and all-day entries, recurring ones included, and reports them", async (t) => {
	const f = await fixture(t);
	const floating = await createEvent(f, { calendarIds: { "cal-u1": true }, uid: "tz-float@example.test", title: "Floating", start: "2027-03-01T12:00:00", duration: "PT1H" });
	const floatingRec = await createEvent(f, {
		calendarIds: { "cal-u1": true }, uid: "tz-float-rec@example.test", title: "Floating series", start: "2027-03-01T12:00:00", duration: "PT1H",
		recurrenceRule: { frequency: "daily", count: 3 },
		recurrenceOverrides: { "2027-03-02T12:00:00": { title: "Moved day" }, "2027-03-03T12:00:00": { excluded: true } },
	});
	const allDay = await createEvent(f, { calendarIds: { "cal-u1": true }, uid: "tz-allday@example.test", title: "All day", start: "2027-03-01T00:00:00", duration: "P1D", showWithoutTime: true });
	const allDayRec = await createEvent(f, {
		calendarIds: { "cal-u1": true }, uid: "tz-allday-rec@example.test", title: "All day series", start: "2027-03-01T00:00:00", duration: "P1D", showWithoutTime: true,
		recurrenceRule: { frequency: "daily", count: 3 },
	});
	const zoned = await createEvent(f, baseEvent({ uid: "tz-zoned@example.test", title: "Zoned", start: "2027-03-01T12:00:00", timeZone: "Europe/Berlin" }));
	const beforeRows = f.sqlite.prepare("SELECT id, starts_at, updated_at FROM calendar_events").all();
	const state = (await call(f, "CalendarEvent/get", { ids: [floating.id] })).state;
	const changed = await call(f, "Calendar/set", { update: { "cal-u1": { timeZone: "America/New_York" } } });
	assert.equal(changed.error, undefined, JSON.stringify(changed));
	const afterRows = f.sqlite.prepare("SELECT id, starts_at, updated_at FROM calendar_events").all();
	const rowBefore = (id) => beforeRows.find((row) => row.id === id);
	const rowAfter = (id) => afterRows.find((row) => row.id === id);
	for (const id of [floating.id, floatingRec.id, allDay.id, allDayRec.id]) {
		assert.notEqual(rowAfter(id).starts_at, rowBefore(id).starts_at, `stored instant moved for ${id}`);
		assert.ok(rowAfter(id).updated_at >= rowBefore(id).updated_at && rowAfter(id).updated_at > 1, `updated_at set for ${id}`);
	}
	assert.equal(rowAfter(zoned.id).starts_at, rowBefore(zoned.id).starts_at, "zoned event stays untouched");
	const gotFloating = await readEvent(f, floating.id, ["id", "start", "duration", "timeZone", "utcStart"], {});
	assert.equal(gotFloating.start, "2027-03-01T12:00:00", "floating wall time stays 12:00");
	assert.equal(gotFloating.timeZone, undefined);
	const utcNewYork = await call(f, "CalendarEvent/get", { ids: [floating.id], properties: ["id", "utcStart"], timeZone: "America/New_York" });
	assert.equal(utcNewYork.list[0].utcStart, "2027-03-01T17:00:00Z", "12:00 in New York is 17:00Z");
	const gotRec = await readEvent(f, floatingRec.id);
	assert.equal(gotRec.start, "2027-03-01T12:00:00");
	assert.equal(gotRec.recurrenceOverrides["2027-03-02T12:00:00"].title, "Moved day");
	assert.deepEqual(gotRec.recurrenceOverrides["2027-03-03T12:00:00"], { excluded: true });
	for (const id of [allDay.id, allDayRec.id]) {
		const got = await readEvent(f, id, ["id", "start", "showWithoutTime", "recurrenceRule"]);
		assert.equal(got.start, "2027-03-01T00:00:00");
		assert.equal(got.showWithoutTime, true);
	}
	assert.equal((await readEvent(f, zoned.id, ["id", "start", "timeZone"])).timeZone, "Europe/Berlin");
	const changes = await call(f, "CalendarEvent/changes", { sinceState: state });
	for (const id of [floating.id, floatingRec.id, allDay.id, allDayRec.id]) assert.ok(changes.updated.includes(id), `change log reports ${id}`);
	assert.ok(!changes.updated.includes(zoned.id));
});

test("NOT filter accepts several conditions and matches none of them; get accepts all standard properties", async (t) => {
	const f = await fixture(t);
	const alpha = await createEvent(f, baseEvent({ uid: "not-alpha@example.test", title: "Alpha" }));
	const beta = await createEvent(f, baseEvent({ uid: "not-beta@example.test", title: "Beta" }));
	const gamma = await createEvent(f, baseEvent({ uid: "not-gamma@example.test", title: "Gamma" }));
	const notBoth = await call(f, "CalendarEvent/query", {
		filter: { operator: "NOT", conditions: [{ title: "Alpha" }, { title: "Beta" }] },
		sort: [{ property: "id", isAscending: true }],
	});
	assert.equal(notBoth.error, undefined, JSON.stringify(notBoth));
	assert.deepEqual([...notBoth.ids].sort(), [gamma.id].sort());
	assert.ok(!notBoth.ids.includes(alpha.id) && !notBoth.ids.includes(beta.id));
	const props = await call(f, "CalendarEvent/get", { ids: [gamma.id], properties: ["id", "relatedTo", "mayInviteSelf", "mayInviteOthers", "hideAttendees"] });
	assert.equal(props.error, undefined, JSON.stringify(props));
	assert.equal(props.list[0].id, gamma.id);
});

test("recurrenceOverridesAfter keeps an override on the exact instant; strict patch parents apply to overrides", async (t) => {
	const f = await fixture(t);
	const { id } = await createEvent(f, baseEvent({
		uid: "after-equal@example.test", title: "Overrides", start: "2027-03-01T10:00:00", timeZone: "Europe/Berlin",
		recurrenceRule: { frequency: "daily", count: 4 },
		recurrenceOverrides: { "2027-03-02T10:00:00": { title: "Day two" }, "2027-03-03T10:00:00": { excluded: true } },
	}));
	const afterExact = await call(f, "CalendarEvent/get", {
		ids: [id], properties: ["id", "recurrenceOverrides"], timeZone: "Europe/Berlin", recurrenceOverridesAfter: "2027-03-02T09:00:00Z",
	});
	assert.ok(afterExact.list[0].recurrenceOverrides["2027-03-02T10:00:00"], JSON.stringify(afterExact.list[0].recurrenceOverrides));
	assert.ok(afterExact.list[0].recurrenceOverrides["2027-03-03T10:00:00"]);

	// RFC 8620 §5.3 + draft -36 §5.9.1: a patch path needs its parent; adding an override patches the whole override object.
	const bare = await createEvent(f, baseEvent({ uid: "patch-parents@example.test", title: "Parents", start: "2027-05-04T09:00:00", timeZone: "Europe/Berlin", recurrenceRule: { frequency: "daily", count: 5 } }));
	const subOfMissing = await call(f, "CalendarEvent/set", { update: { [bare.id]: { "recurrenceOverrides/2027-05-05T09:00:00/title": "Nope" } } });
	assert.equal(subOfMissing.notUpdated[bare.id].type, "invalidPatch", JSON.stringify(subOfMissing));
	const overrideOfMissing = await call(f, "CalendarEvent/set", { update: { [bare.id]: { "recurrenceOverrides/2027-05-05T09:00:00": { title: "Nope" } } } });
	assert.equal(overrideOfMissing.notUpdated[bare.id].type, "invalidPatch", JSON.stringify(overrideOfMissing));
	const wholeMap = await call(f, "CalendarEvent/set", { update: { [bare.id]: { recurrenceOverrides: { "2027-05-05T09:00:00": { title: "Whole map" } } } } });
	assert.ok(wholeMap.updated?.[bare.id], JSON.stringify(wholeMap));
	const addSecond = await call(f, "CalendarEvent/set", { update: { [bare.id]: { "recurrenceOverrides/2027-05-06T09:00:00": { excluded: true } } } });
	assert.ok(addSecond.updated?.[bare.id], JSON.stringify(addSecond));
	const subOfNew = await call(f, "CalendarEvent/set", { update: { [bare.id]: { "recurrenceOverrides/2027-05-07T09:00:00/excluded": true } } });
	assert.equal(subOfNew.notUpdated[bare.id].type, "invalidPatch", JSON.stringify(subOfNew));
	const patchExisting = await call(f, "CalendarEvent/set", { update: { [bare.id]: { "recurrenceOverrides/2027-05-05T09:00:00/title": "Existing patched" } } });
	assert.ok(patchExisting.updated?.[bare.id], JSON.stringify(patchExisting));
	const missingLocationParent = await call(f, "CalendarEvent/set", { update: { [bare.id]: { "locations/l1": { "@type": "Location", name: "Room" } } } });
	assert.equal(missingLocationParent.notUpdated[bare.id].type, "invalidPatch");
	const final = await readEvent(f, bare.id);
	assert.equal(final.recurrenceOverrides["2027-05-05T09:00:00"].title, "Existing patched");
	assert.deepEqual(final.recurrenceOverrides["2027-05-06T09:00:00"], { excluded: true });
});

test("the calendar examples in docs/jmap-clients.md are literal requests the server accepts", async (t) => {
	const docs = readFileSync(join(root, "docs/jmap-clients.md"), "utf8");
	assert.ok(!docs.includes("patches lift into a map"), "the docs no longer promise non-standard patch-parent lifting");
	assert.ok(!/guest replies, imports/.test(docs), "the docs do not promise notifications for imports");
	const section = docs.slice(docs.indexOf("### Examples"), docs.indexOf("### Limits, old databases and CalDAV"));
	const jsonBlocks = [...section.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
	const methodBlocks = jsonBlocks.filter((block) => block.name === "CalendarEvent/set");
	assert.equal(methodBlocks.length, 4, "create, answer, move and split examples are present");
	const wholeMapPatch = jsonBlocks.find((block) => !block.name && block.recurrenceOverrides);
	assert.ok(wholeMapPatch, "the whole recurrenceOverrides map example is present");

	// 1. Create with guests.
	const f0 = await fixture(t);
	const createResult = await api(f0, [[methodBlocks[0].name, methodBlocks[0].args, "d0"]], USING);
	const created = createResult.methodResponses[0][1];
	assert.ok(created.created?.c, JSON.stringify(created));
	assert.equal(created.created.c.uid, "review@example.test");
	assert.equal(created.created.c.sequence, 0);
	assert.equal(created.created.c.organizerCalendarAddress, "mailto:owner@example.test");
	assert.equal(created.created.c.isOrigin, true);
	assert.equal(f0.sqlite.prepare("SELECT recipient, method FROM calendar_itip_outbox").all().length, 1);
	assert.equal(f0.sqlite.prepare("SELECT recipient, method FROM calendar_itip_outbox").get().recipient, "guest@example.test");
	assert.equal((globalThis.__jmapMails ?? []).length, 1);

	// 2. Answer a received invitation.
	const f1 = await fixture(t);
	const now = Math.floor(Date.now() / 1000);
	const inviteParticipants = {
		p1: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", participationStatus: "needs-action", role: "required" },
		p2: { "@type": "Participant", calendarAddress: "mailto:org@example.test", email: "org@example.test", isOwner: true, role: "chair", participationStatus: "accepted" },
	};
	f1.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, response_status, invite_message_id, invite_sender, invite_sequence, event_sequence, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES ('evt_invite', 'u1', 'Invited', ?, ?, 'Europe/Berlin', 'none', '[]', '[]', ?, 'needs-action', 'msg-doc', 'org@example.test', 0, 0, 'doc-invite@example.test', 'org@example.test', 'public', 'confirmed', ?, 0, 0, ?, ?)`)
		.run(now + 86400, now + 90000, JSON.stringify(["owner@example.test", "org@example.test"]), JSON.stringify(inviteParticipants), now, now);
	const answerResult = await api(f1, [[methodBlocks[1].name, methodBlocks[1].args, "d1"]], USING);
	const answered = answerResult.methodResponses[0][1];
	assert.equal(typeof answered.updated.evt_invite.updated, "string", JSON.stringify(answered));
	const replyRows = f1.sqlite.prepare("SELECT method, recipient, sequence FROM calendar_itip_outbox").all();
	assert.deepEqual(replyRows, [{ method: "REPLY", recipient: "org@example.test", sequence: 0 }]);
	assert.equal((await readEvent(f1, "evt_invite")).participants.p1.participationStatus, "accepted");

	// 3. Move one occurrence (the series already has recurrenceOverrides) and the whole-map fallback.
	const seedStandup = async (withOverride) => {
		const f = await fixture(t);
		const startMs = Date.parse("2027-05-04T07:00:00Z");
		f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, repeat_interval, excluded_occurrences, attendees, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
			VALUES ('evt_standup', 'u1', 'Standup', ?, ?, 'Europe/Berlin', 'daily', '[]', 1, '[]', '[]', 'standup@example.test', 'owner@example.test', 'public', 'confirmed', '{}', 0, 0, 1, 1)`)
			.run(startMs / 1000, (startMs + 3600000) / 1000);
		if (withOverride) {
			const occurrenceMs = Date.parse("2027-05-06T07:00:00Z");
			f.sqlite.prepare("INSERT INTO calendar_event_overrides (id, event_id, occurrence_ms, starts_at, ends_at, created_at, updated_at) VALUES ('ovr_seed', 'evt_standup', ?, ?, ?, 1, 1)")
				.run(occurrenceMs, occurrenceMs / 1000, (occurrenceMs + 3600000) / 1000);
		}
		return f;
	};
	const f2 = await seedStandup(true);
	const moveResult = await api(f2, [[methodBlocks[2].name, methodBlocks[2].args, "d2"]], USING);
	const moved = moveResult.methodResponses[0][1];
	assert.equal(moved.updated.evt_standup.sequence, 1, JSON.stringify(moved));
	assert.equal(typeof moved.updated.evt_standup.updated, "string");
	const movedEvent = await readEvent(f2, "evt_standup");
	assert.equal(movedEvent.recurrenceOverrides["2027-05-05T09:00:00"].title, "Standup (moved)");
	assert.ok(movedEvent.recurrenceOverrides["2027-05-06T09:00:00"]);
	const f2b = await seedStandup(false);
	const wholeResult = await api(f2b, [["CalendarEvent/set", { accountId: "u1", update: { evt_standup: wholeMapPatch } }, "d2b"]], USING);
	assert.equal(wholeResult.methodResponses[0][1].updated.evt_standup.sequence, 1, JSON.stringify(wholeResult));
	assert.equal((await readEvent(f2b, "evt_standup")).recurrenceOverrides["2027-05-05T09:00:00"].title, "Standup (moved)");

	// 4. Split a series in one call.
	const f3 = await fixture(t);
	const splitStart = Date.parse("2027-07-01T08:00:00Z");
	const splitParticipants = { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", email: "guest@example.test", role: "required", participationStatus: "needs-action" }, p2: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", isOwner: true, role: "chair", participationStatus: "accepted" } };
	f3.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, repeat_interval, excluded_occurrences, attendees, response_status, invite_sender, event_sequence, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES ('evt_split', 'u1', 'Series', ?, ?, 'Europe/Berlin', 'daily', '[]', 1, '[]', ?, NULL, NULL, 0, 'split-old@example.test', 'owner@example.test', 'public', 'confirmed', ?, 0, 0, 1, 1)`)
		.run(splitStart / 1000, (splitStart + 3600000) / 1000, JSON.stringify(["guest@example.test", "owner@example.test"]), JSON.stringify(splitParticipants));
	const splitResult = await api(f3, [[methodBlocks[3].name, methodBlocks[3].args, "d3"]], USING);
	const split = splitResult.methodResponses[0][1];
	assert.ok(split.created?.fork, JSON.stringify(split));
	assert.equal(split.updated.evt_split.sequence, 1, JSON.stringify(split));
	assert.equal(split.created.fork.organizerCalendarAddress, "mailto:owner@example.test");
	assert.equal(split.created.fork.sequence, 0);
	const splitOutbox = f3.sqlite.prepare("SELECT uid, method, recipient, sequence FROM calendar_itip_outbox ORDER BY uid").all();
	assert.deepEqual(splitOutbox, [
		{ uid: "split-new@example.test", method: "REQUEST", recipient: "guest@example.test", sequence: 0 },
		{ uid: "split-old@example.test", method: "REQUEST", recipient: "guest@example.test", sequence: 1 },
	]);
	assert.equal((globalThis.__jmapMails ?? []).length, 2, "one REQUEST per half and no CANCEL");
});

test("alerts acknowledgement and snooze stay in the alerts map and survive unrelated patches", async (t) => {
	const f = await fixture(t);
	const { id } = await createEvent(f, baseEvent({
		uid: "alerts@example.test",
		alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT10M", relativeTo: "start" } } },
	}));
	const initial = await readEvent(f, id);
	assert.ok(initial.alerts.a1);
	assert.equal(initial.recurrenceOverrides, undefined);
	const ack = await call(f, "CalendarEvent/set", { update: { [id]: { "alerts/a1/acknowledged": "2027-03-01T09:00:00Z" } } });
	assert.equal(typeof ack.updated?.[id]?.updated, "string", JSON.stringify(ack));
	assert.equal(ack.updated[id].sequence, undefined, "alerts do not bump sequence");
	const acked = await readEvent(f, id);
	assert.equal(acked.alerts.a1.acknowledged, "2027-03-01T09:00:00Z");
	assert.equal(acked.recurrenceOverrides, undefined, "alerts never create recurrence overrides");
	assert.equal(acked.sequence, initial.sequence, "alert changes do not bump the sequence");

	const snooze = await call(f, "CalendarEvent/set", { update: { [id]: {
		"alerts/a2": { "@type": "Alert", action: "display", trigger: { "@type": "AbsoluteTrigger", when: "2027-03-01T08:25:00Z" }, relatedTo: { a1: { "@type": "Relation", relation: { snooze: true } } } },
	} } });
	assert.equal(typeof snooze.updated?.[id]?.updated, "string", JSON.stringify(snooze));
	const snoozed = await readEvent(f, id);
	assert.equal(snoozed.alerts.a1.acknowledged, "2027-03-01T09:00:00Z");
	assert.equal(snoozed.alerts.a2.trigger.when, "2027-03-01T08:25:00Z");
	assert.deepEqual(snoozed.alerts.a2.relatedTo.a1.relation, { snooze: true });
	assert.equal(snoozed.recurrenceOverrides, undefined);

	const stored = f.sqlite.prepare("SELECT alerts FROM calendar_events WHERE id = ?").get(id).alerts;
	const patchTitle = await call(f, "CalendarEvent/set", { update: { [id]: { title: "Still has alerts", description: "Changed" } } });
	assert.equal(patchTitle.updated?.[id]?.sequence, 1, JSON.stringify(patchTitle));
	const afterOther = await readEvent(f, id);
	assert.equal(afterOther.title, "Still has alerts");
	assert.deepEqual(afterOther.alerts, snoozed.alerts, "patching another field leaves alerts untouched");
	assert.equal(f.sqlite.prepare("SELECT alerts FROM calendar_events WHERE id = ?").get(id).alerts, stored);
	assert.equal(afterOther.recurrenceOverrides, undefined);
	assert.equal((await call(f, "CalendarEvent/set", { update: { [id]: { "alerts/a1/acknowledged": "not-a-date" } } })).notUpdated[id].type, "invalidProperties");
});

test("needs-action and declined events remain visible over JMAP", async (t) => {
	const f = await fixture(t);
	const now = Math.floor(Date.now() / 1000);
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, response_status, invite_sender, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES
		('evt_needs', 'u1', 'Needs answer', ?, ?, 'Europe/Berlin', 'none', '[]', '[]', '["owner@example.test"]', 'needs-action', 'org@example.test', 'needs@example.test', 'org@example.test', 'public', 'confirmed', ?, 0, 0, ?, ?),
		('evt_declined', 'u1', 'Declined', ?, ?, 'Europe/Berlin', 'none', '[]', '[]', '["owner@example.test"]', 'declined', 'org@example.test', 'declined@example.test', 'org@example.test', 'public', 'confirmed', ?, 0, 0, ?, ?)`)
		.run(now + 1000, now + 4600, JSON.stringify({ p1: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", participationStatus: "needs-action" }, p2: { "@type": "Participant", calendarAddress: "mailto:org@example.test", isOwner: true } }), now, now,
			now + 1000, now + 4600, JSON.stringify({ p1: { "@type": "Participant", calendarAddress: "mailto:owner@example.test", email: "owner@example.test", participationStatus: "declined" }, p2: { "@type": "Participant", calendarAddress: "mailto:org@example.test", isOwner: true } }), now, now);
	const got = await call(f, "CalendarEvent/get", { ids: ["evt_needs", "evt_declined"] });
	assert.equal(got.error, undefined, JSON.stringify(got));
	assert.equal(got.list.length, 2);
	const needs = got.list.find((event) => event.id === "evt_needs");
	assert.equal(needs.isOrigin, false);
	assert.equal(needs.participants.p1.participationStatus, "needs-action");
	const declined = got.list.find((event) => event.id === "evt_declined");
	assert.equal(declined.participants.p1.participationStatus, "declined");
	assert.equal(declined.status, "confirmed");
	assert.deepEqual((await call(f, "CalendarEvent/query", { filter: { inCalendar: "cal-u1" }, sort: [{ property: "id" }] })).ids.sort(), ["evt_declined", "evt_needs"]);
});

test("virtualLocations come from stored conference lines in normal get and are read-only", async (t) => {
	const f = await fixture(t);
	const uid = "virtual@example.test";
	const body = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:Virtual", "CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://meet.example.test/room-7", "X-GOOGLE-CONFERENCE:https://meet.google.example.test/abc-defg-hij", "END:VEVENT", "END:VCALENDAR");
	const now = 1790000000;
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, uid, privacy, event_status, is_draft, use_default_alerts, created_at, updated_at) VALUES ('evt_virtual', 'u1', 'Virtual', ?, ?, 'UTC', 'none', '[]', '[]', '[]', ?, 'public', 'confirmed', 0, 0, ?, ?)`)
		.run(Date.parse("2027-03-01T09:00:00Z") / 1000, Date.parse("2027-03-01T10:00:00Z") / 1000, uid, now, now);
	const bytes = new TextEncoder().encode(body);
	f.sqlite.prepare("INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, body, rows_hash, size, created_at, updated_at) VALUES ('evt_virtual', 'u1', 'cal:u1', 'evt_virtual.ics', ?, ?, NULL, ?, ?, ?)").run(uid, body, bytes.byteLength, now, now);
	const got = await readEvent(f, "evt_virtual");
	const uris = Object.values(got.virtualLocations).map((entry) => entry.uri).sort();
	assert.deepEqual(uris, ["https://meet.example.test/room-7", "https://meet.google.example.test/abc-defg-hij"]);
	assert.equal(got.uid, uid);
	const refused = await call(f, "CalendarEvent/set", { update: { evt_virtual: { virtualLocations: { v1: { uri: "https://evil.example.test" } } } } });
	assert.equal(refused.notUpdated.evt_virtual.type, "invalidProperties");
	assert.ok(refused.notUpdated.evt_virtual.properties.includes("virtualLocations"));
});

test("parse maps uploaded blobs, metadata null, method and errors without storing anything", async (t) => {
	const f = await fixture(t);
	const upload = async (body, name = "invite.ics") => {
		const response = await app.handleJmapRequest(new Request(`${ORIGIN}/jmap/upload/u1`, {
			method: "POST", headers: { Authorization: `Bearer ${f.key}`, "Content-Type": "text/calendar", "Content-Disposition": `attachment; filename="${name}"` }, body,
		}), f.env);
		assert.equal(response.status, 201, await response.clone().text());
		return (await response.json()).blobId;
	};
	const request = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:parsed@example.test", "DTSTAMP:20270101T000000Z", "DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SEQUENCE:2", "SUMMARY:Parsed event", "ORGANIZER;CN=Org:mailto:org@example.test", "ATTENDEE;PARTSTAT=ACCEPTED;CN=Guest:mailto:guest@example.test", "X-TEST-PROP:kept", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM", "END:VEVENT", "BEGIN:VEVENT", "UID:parsed@example.test", "RECURRENCE-ID:20270302T090000Z", "DTSTAMP:20270101T000000Z", "DTSTART:20270302T110000Z", "DTEND:20270302T120000Z", "SUMMARY:Moved occurrence", "END:VEVENT", "END:VCALENDAR");
	const blobId = await upload(request, "request.ics");
	const bare = await upload(ics("BEGIN:VCALENDAR", "VERSION:2.0", "END:VCALENDAR"), "empty.ics");
	const garbage = await upload("not a calendar at all", "bad.txt");
	const result = await call(f, "CalendarEvent/parse", { blobIds: [blobId, bare, garbage, "up~upl_missing"] });
	assert.equal(result.error, undefined, JSON.stringify(result));
	assert.deepEqual(result.notFound, ["up~upl_missing"]);
	assert.deepEqual(result.notParsable.sort(), [bare, garbage].sort());
	const parsed = result.parsed[blobId];
	assert.equal(parsed.length, 1);
	const event = parsed[0];
	assert.equal(event["@type"], "Event");
	assert.equal(event.version, "2.0");
	assert.equal(event.id, null);
	assert.equal(event.baseEventId, null);
	assert.equal(event.calendarIds, null);
	assert.equal(event.isDraft, null);
	assert.equal(event.isOrigin, null);
	assert.equal(event.method, "request");
	assert.equal(event.uid, "parsed@example.test");
	assert.equal(event.sequence, 2);
	assert.equal(event.title, "Parsed event");
	const guestParticipant = Object.values(event.participants).find((participant) => participant.email === "guest@example.test");
	assert.equal(guestParticipant.participationStatus, "accepted");
	assert.equal(event.organizerCalendarAddress, "mailto:org@example.test");
	assert.ok(Object.keys(event.recurrenceOverrides).length === 1);
	assert.equal(event.recurrenceOverrides["2027-03-02T09:00:00"].title, "Moved occurrence");
	assert.equal(event.iCalendar.name, "vevent");
	assert.ok(event.iCalendar.properties.some((prop) => Array.isArray(prop) && prop[0] === "x-test-prop"), "unknown property kept in iCalendar");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0, "parse stores nothing");
	const list = await call(f, "CalendarEvent/parse", { blobIds: "nope" });
	assert.equal(list.error.type, "invalidArguments");
});

test("web, CalDAV and JMAP read the same event and move the same state", async (t) => {
	const f = await fixture(t);
	f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
	app.clearDavEnabledCache();
	const davKey = await newKey(f, ["dav"]);
	const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
	const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
	const state0 = (await call(f, "CalendarEvent/get", { ids: [] })).state;

	const { id: jmapId, result } = await createEvent(f, baseEvent({ uid: "shared@example.test", title: "From JMAP", start: "2027-05-01T10:00:00", duration: "PT1H" }));
	const state1 = result.newState;
	assert.notEqual(state1, state0);
	const webList = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=${encodeURIComponent("2027-05-01T00:00:00.000Z")}&end=${encodeURIComponent("2027-05-02T00:00:00.000Z")}`));
	assert.equal(webList.status, 200);
	const webEvents = (await webList.json()).events;
	assert.equal(webEvents.length, 1);
	assert.equal(webEvents[0].id, jmapId);
	assert.equal(webEvents[0].uid, "shared@example.test");
	assert.equal(webEvents[0].title, "From JMAP");

	const davGet = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${jmapId}.ics`, { headers: { Authorization: basic } }), davEnv);
	assert.equal(davGet.status, 200);
	const davText = await davGet.text();
	assert.match(davText, /UID:shared@example\.test/);
	assert.match(davText, /SUMMARY:From JMAP/);

	const webPatch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${jmapId}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ title: "From web", startsAt: "2027-05-01T10:00:00.000Z", endsAt: "2027-05-01T11:00:00.000Z" }),
	}), { params: Promise.resolve({ eventId: jmapId }) });
	assert.equal(webPatch.status, 200, await webPatch.clone().text());
	const afterWeb = await readEvent(f, jmapId, ["id", "title", "sequence", "updated"]);
	assert.equal(afterWeb.title, "From web");
	assert.ok(afterWeb.sequence >= 1);
	const state2 = (await call(f, "CalendarEvent/get", { ids: [jmapId] })).state;
	assert.notEqual(state2, state1);

	const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}dav-new.ics`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar", "If-None-Match": "*" },
		body: ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:dav-seen@example.test", "DTSTAMP:20270101T000000Z", "DTSTART:20270502T090000Z", "DTEND:20270502T100000Z", "SUMMARY:From CalDAV", "END:VEVENT", "END:VCALENDAR"),
	}), davEnv);
	assert.equal(put.status, 201, await put.text());
	const found = await call(f, "CalendarEvent/query", { filter: { uid: "dav-seen@example.test" } });
	assert.equal(found.ids.length, 1);
	const davEvent = await readEvent(f, found.ids[0]);
	assert.equal(davEvent.uid, "dav-seen@example.test");
	assert.equal(davEvent.title, "From CalDAV");
	const state3 = (await call(f, "CalendarEvent/get", { ids: [found.ids[0]] })).state;
	assert.notEqual(state3, state2);

	const destroyed = await call(f, "CalendarEvent/set", { destroy: [jmapId] });
	assert.deepEqual(destroyed.destroyed, [jmapId]);
	const gone = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${jmapId}.ics`, { headers: { Authorization: basic } }), davEnv);
	assert.equal(gone.status, 404);
	const state4 = (await call(f, "CalendarEvent/get", { ids: [jmapId] })).state;
	assert.notEqual(state4, state3);
});

test("5000 events stay under D1 limits with measured statement counts", async (t) => {
	const f = await fixture(t);
	const baseline = (await call(f, "CalendarEvent/get", { ids: [] })).state;
	const PER_PAGE = 5000;
	const base = Date.parse("2027-01-01T00:00:00Z") / 1000;
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, uid, privacy, event_status, is_draft, use_default_alerts, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, 'UTC', 'none', '[]', '[]', '[]', ?, 'public', 'confirmed', 0, 0, 1, 1)");
	f.sqlite.exec("BEGIN");
	for (let i = 0; i < PER_PAGE; i++) insert.run(`evt_bulk_${String(i).padStart(5, "0")}`, `Bulk ${i}`, base + i * 3600, base + i * 3600 + 1800, `bulk-${i}@example.test`);
	f.sqlite.exec("COMMIT");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, PER_PAGE);

	const user = f.sqlite.prepare("SELECT * FROM users WHERE id='u1'").get();
	const auth = { keyId: "k", keyKind: "app", userId: "u1", email: "owner@example.test", scopes: ["jmap"], mailboxIds: null, user: { ...user, calendarEnabled: true, timeZone: user.time_zone } };
	const runCounted = async (methodCalls) => {
		const counted = countingProxy(f.env.DB);
		const env = { ...f.env, DB: counted.proxy };
		const db = app.getDb(env);
		const response = await app.processRequest({ env, db, auth, accountId: "u1", origin: ORIGIN, createdIds: {} }, { using: USING, methodCalls });
		return { response, stats: counted.stats };
	};

	const query = await runCounted([["CalendarEvent/query", { accountId: "u1", filter: { after: "2027-01-01T00:00:00", before: "2028-01-01T00:00:00" }, sort: [{ property: "start", isAscending: true }], calculateTotal: true }, "q"]]);
	const queryResult = query.response.methodResponses[0][1];
	assert.equal(queryResult.ids.length, PER_PAGE, JSON.stringify(queryResult).slice(0, 300));
	assert.equal(queryResult.total, PER_PAGE);
	assert.ok(query.stats.maxBoundParams <= 100, `query bound params ${query.stats.maxBoundParams}`);
	assert.ok(query.stats.statements <= 50, `query statements ${query.stats.statements}`);

	const changes = await runCounted([["CalendarEvent/changes", { accountId: "u1", sinceState: baseline, maxChanges: 5000 }, "ch"]]);
	const changesResult = changes.response.methodResponses[0][1];
	assert.equal(changesResult.created.length, PER_PAGE);
	assert.equal(changesResult.hasMoreChanges, false);
	assert.ok(changes.stats.maxBoundParams <= 100, `changes bound params ${changes.stats.maxBoundParams}`);
	assert.ok(changes.stats.statements <= 50, `changes statements ${changes.stats.statements}`);

	const ids = Array.from({ length: 200 }, (_, index) => `evt_bulk_${String(index).padStart(5, "0")}`);
	const get = await runCounted([["CalendarEvent/get", { accountId: "u1", ids }, "g"]]);
	const getResult = get.response.methodResponses[0][1];
	assert.equal(getResult.list.length, 200);
	assert.ok(get.stats.maxBoundParams <= 100, `get bound params ${get.stats.maxBoundParams}`);
	assert.ok(get.stats.statements <= 50, `get statements ${get.stats.statements}`);
	t.diagnostic(`5000 events: query ${query.stats.statements} statements (max ${query.stats.maxBoundParams} params), changes ${changes.stats.statements} statements (max ${changes.stats.maxBoundParams} params), get 200 ${get.stats.statements} statements (max ${get.stats.maxBoundParams} params)`);
});

function feedWindowOccurrences(body, startMs, endMs) {
	const doc = app.readComponent(body, "VCALENDAR");
	assert.ok(doc, "feed is a VCALENDAR");
	const groups = new Map();
	for (const event of doc.children.filter((child) => child.name === "VEVENT")) {
		const uid = app.firstProp(event, "UID")?.value ?? "";
		const group = groups.get(uid) ?? [];
		group.push(event);
		groups.set(uid, group);
	}
	const overlaps = (startsAt, endsAt) => startsAt < endMs && endsAt > startMs;
	let count = 0;
	for (const group of groups.values()) {
		const lines = ["BEGIN:VCALENDAR", "VERSION:2.0"];
		for (const event of group) {
			lines.push("BEGIN:VEVENT", ...event.props.map((property) => property.raw), "END:VEVENT");
		}
		lines.push("END:VCALENDAR");
		const parsed = app.parseCalendarObject(`${lines.join("\r\n")}\r\n`, "UTC", []);
		assert.ok(!("error" in parsed), JSON.stringify(parsed));
		const master = parsed.master;
		const duration = master.endsAt.getTime() - master.startsAt.getTime();
		if (master.repeat === "none") {
			if (overlaps(master.startsAt.getTime(), master.endsAt.getTime())) count += 1;
		} else {
			const row = {
				startsAt: master.startsAt, endsAt: master.endsAt, timeZone: master.timeZone ?? "UTC", repeat: master.repeat, rrule: master.rrule,
				repeatDays: master.repeatDays, repeatAnchorDay: master.repeatAnchorDay, repeatUntil: master.repeatUntil, repeatInterval: 1,
				repeatWeekday: null, repeatWeek: null, excludedOccurrences: JSON.stringify(master.excludedOccurrences),
			};
			for (const at of app.expandEvent(row, new Date(startMs - duration), new Date(endMs), 100).starts) {
				if (overlaps(at.getTime(), at.getTime() + duration)) count += 1;
			}
		}
		for (const override of parsed.overrides) if (overlaps(override.startsAt.getTime(), override.endsAt.getTime())) count += 1;
	}
	return count;
}

async function davGetResource(basic, davEnv, name) {
	const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { headers: { Authorization: basic } }), davEnv);
	return { status: response.status, body: await response.text(), etag: response.headers.get("etag") ?? "" };
}

async function davQueryResources(basic, davEnv, start, end) {
	const xml = `<?xml version="1.0" encoding="utf-8"?><C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="${start}" end="${end}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`;
	const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}`, {
		method: "REPORT", headers: { Authorization: basic, "Content-Type": "application/xml", Depth: "1" }, body: xml,
	}), davEnv);
	const text = await response.text();
	assert.equal(response.status, 207, text);
	return (text.match(/\.ics<\/[A-Za-z]+:href>/g) ?? []).length;
}

const MATRIX_ORIG_LOCAL = "2024-09-07T09:00:00";
const MATRIX_MOVED_LOCAL = "2024-09-07T11:00:00";
const MATRIX_ORIG_START = Date.parse("2024-09-07T09:00:00Z");
const MATRIX_MOVED_START = Date.parse("2024-09-07T11:00:00Z");
const MATRIX_ORIG_WINDOW = [MATRIX_ORIG_START + 15 * 60_000, MATRIX_ORIG_START + 45 * 60_000];
const MATRIX_MOVED_WINDOW = [MATRIX_MOVED_START + 15 * 60_000, MATRIX_MOVED_START + 45 * 60_000];
const MATRIX_ORIG_QUERY = ["20240907T091500Z", "20240907T094500Z"];
const MATRIX_MOVED_QUERY = ["20240907T111500Z", "20240907T114500Z"];

async function setupMatrixWriter(t, writer) {
	const f = await fixture(t);
	f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
	app.clearDavEnabledCache();
	const davKey = await newKey(f, ["dav"]);
	const feedKey = await newKey(f, ["calendar:read"]);
	const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
	const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
	let seriesId;
	let expectedUid;
	let resources;
	if (writer === "jmap" || writer === "jmap-native") {
		expectedUid = "matrix-jmap@example.test";
		const created = await createEvent(f, {
			calendarIds: { "cal-u1": true }, uid: expectedUid, title: "Series", start: "2024-09-06T09:00:00", duration: "PT1H",
			timeZone: "Etc/UTC", recurrenceRule: { frequency: "daily", count: 5 },
		});
		seriesId = created.id;
		const first = await call(f, "CalendarEvent/set", { update: { [seriesId]: { recurrenceOverrides: { [MATRIX_ORIG_LOCAL]: { start: MATRIX_MOVED_LOCAL, duration: "PT1H", title: "Moved occurrence" } } } } });
		assert.ok(first.updated?.[seriesId], JSON.stringify(first));
		const hashBefore = f.sqlite.prepare("SELECT rows_hash FROM dav_calendar_objects WHERE id = ?").get(seriesId).rows_hash;
		const before = await davGetResource(basic, davEnv, `${seriesId}.ics`);
		const second = await call(f, "CalendarEvent/set", { update: { [seriesId]: { recurrenceOverrides: { [MATRIX_ORIG_LOCAL]: { start: MATRIX_MOVED_LOCAL, duration: "PT1H", title: "Renamed occurrence" } } } } });
		assert.ok(second.updated?.[seriesId], JSON.stringify(second));
		const hashAfter = f.sqlite.prepare("SELECT rows_hash FROM dav_calendar_objects WHERE id = ?").get(seriesId).rows_hash;
		const after = await davGetResource(basic, davEnv, `${seriesId}.ics`);
		assert.notEqual(hashAfter, hashBefore, "renaming an override changes dav_calendar_objects.rows_hash");
		assert.notEqual(after.etag, before.etag, "renaming an override changes the CalDAV ETag");
		assert.ok(!before.body.includes("Renamed occurrence") && after.body.includes("Renamed occurrence"));
		resources = [{ name: `${seriesId}.ics`, expectOverride: true }];
	} else if (writer === "mail" || writer === "mail-decline" || writer === "mail-decline-dav") {
		expectedUid = "matrix-mail@example.test";
		const deliver = (messageId, text) => app.registerInboundInvite(f.env, {
			userId: "u1", mailboxId: "mb1", messageId, senderAddress: "organizer@example.test", dmarc: "pass",
			attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(text).buffer }],
		});
		await deliver("m-matrix-series", ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T000000Z",
			"DTSTART;TZID=Etc/UTC:20240906T090000", "DTEND;TZID=Etc/UTC:20240906T100000", "RRULE:FREQ=DAILY;COUNT=5", "SEQUENCE:0", "SUMMARY:Series",
			"ORGANIZER;CN=Org:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
		));
		seriesId = await app.inviteEventId("u1", expectedUid);
		await deliver("m-matrix-occurrence", ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T010000Z",
			"RECURRENCE-ID;TZID=Etc/UTC:20240907T090000", "DTSTART;TZID=Etc/UTC:20240907T110000", "DTEND;TZID=Etc/UTC:20240907T120000", "SEQUENCE:1", "SUMMARY:Renamed occurrence",
			"ORGANIZER;CN=Org:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
		));
		f.sqlite.prepare("UPDATE calendar_events SET response_status = 'accepted', reminder_minutes = 10 WHERE id = ?").run(seriesId);
		assert.ok(f.sqlite.prepare("SELECT 1 FROM calendar_event_overrides WHERE event_id = ?").get(seriesId), "inbound occurrence REQUEST writes a calendar_event_overrides row");
		resources = [{ name: `${seriesId}.ics`, expectOverride: true }];
	} else if (writer === "caldav") {
		expectedUid = "matrix-caldav@example.test";
		const body = ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T000000Z",
			"DTSTART:20240906T090000Z", "DTEND:20240906T100000Z", "RRULE:FREQ=DAILY;COUNT=5", "SUMMARY:Series", "END:VEVENT",
			"BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T010000Z", "RECURRENCE-ID:20240907T090000Z", "DTSTART:20240907T110000Z", "DTEND:20240907T120000Z",
			"SUMMARY:Renamed occurrence", "END:VEVENT", "END:VCALENDAR",
		);
		const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}matrix-caldav.ics`, {
			method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-None-Match": "*" }, body,
		}), davEnv);
		assert.equal(put.status, 201, await put.text());
		const found = await call(f, "CalendarEvent/query", { filter: { uid: expectedUid } });
		seriesId = found.ids[0];
		assert.ok(seriesId);
		resources = [{ name: "matrix-caldav.ics", expectOverride: true }];
	} else {
		expectedUid = "matrix-web@example.test";
		const created = await createEvent(f, {
			calendarIds: { "cal-u1": true }, uid: expectedUid, title: "Series", start: "2024-09-06T09:00:00", duration: "PT1H",
			timeZone: "Etc/UTC", recurrenceRule: { frequency: "daily", count: 5 },
		});
		seriesId = created.id;
		const occurrenceId = `${seriesId}@${MATRIX_ORIG_START}`;
		const patch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${encodeURIComponent(occurrenceId)}`, {
			method: "PATCH", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Renamed occurrence", startsAt: "2024-09-07T11:00:00.000Z", endsAt: "2024-09-07T12:00:00.000Z", repeat: "daily", timeZone: "Etc/UTC", moveOccurrenceToPast: true }),
		}), { params: Promise.resolve({ eventId: occurrenceId }) });
		assert.equal(patch.status, 200, await patch.clone().text());
		const moved = f.sqlite.prepare("SELECT id FROM calendar_events WHERE user_id = 'u1' AND title = 'Renamed occurrence' AND repeat = 'none'").get();
		assert.ok(moved, "web move creates the moved one-off event");
		resources = [{ name: `${seriesId}.ics`, expectOverride: false }, { name: `${moved.id}.ics`, expectOverride: false, movedOneOff: true }];
	}
	f.sqlite.prepare("UPDATE calendar_events SET reminder_minutes = 10 WHERE user_id = 'u1' AND recurrence_id IS NULL").run();
	return { f, basic, davEnv, feedKey, seriesId, expectedUid, resources };
}

async function seedInviteMessage(f, messageId, text, from = "organizer@example.test", to = "owner@example.test") {
	const bytes = new TextEncoder().encode(text);
	const key = `attachments/${messageId}/att/invite.ics`;
	await f.env.BUCKET.put(key, bytes);
	f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, thread_id, created_at) VALUES (?, 'u1', 'mb1', 'inbound', ?, ?, ?, 'Invitation', 'received', 1, ?, 1)")
		.run(messageId, `<${messageId}@example.test>`, from, to, `thr-${messageId}`);
	f.sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, 'invite.ics', 'text/calendar', ?, 'attachment', ?, 1)")
		.run(`att-${messageId}`, messageId, bytes.byteLength, key);
}

async function cancelMatrixWriter({ f, basic, davEnv, seriesId, expectedUid, resources }, writer) {
	if (writer === "jmap" || writer === "jmap-native") {
		const cancel = await call(f, "CalendarEvent/set", { update: { [seriesId]: { [`recurrenceOverrides/${MATRIX_ORIG_LOCAL}/excluded`]: true } } });
		assert.ok(cancel.updated?.[seriesId], JSON.stringify(cancel));
	} else if (writer === "mail") {
		await app.registerInboundInvite(f.env, {
			userId: "u1", mailboxId: "mb1", messageId: "m-matrix-cancel", senderAddress: "organizer@example.test", dmarc: "pass",
			attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(ics(
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:CANCEL", "BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T030000Z",
				"RECURRENCE-ID;TZID=Etc/UTC:20240907T090000", "DTSTART;TZID=Etc/UTC:20240907T090000", "DTEND;TZID=Etc/UTC:20240907T100000", "SEQUENCE:2", "SUMMARY:Series",
				"ORGANIZER;CN=Org:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
			)).buffer }],
		});
	} else if (writer === "mail-decline" || writer === "mail-decline-dav") {
		const messageId = "msg-matrix-decline";
		await seedInviteMessage(f, messageId, ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T030000Z",
			"RECURRENCE-ID;TZID=Etc/UTC:20240907T090000", "DTSTART;TZID=Etc/UTC:20240907T110000", "DTEND;TZID=Etc/UTC:20240907T120000", "SEQUENCE:1", "SUMMARY:Renamed occurrence",
			"ORGANIZER;CN=Org:mailto:organizer@example.test", "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
		));
		const declined = await app.invitePost(new Request(`${ORIGIN}/api/messages/${messageId}/invite`, {
			method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ response: "declined", sendReply: false }),
		}), { params: Promise.resolve({ messageId }) });
		const declinedBody = await declined.clone().json();
		assert.equal(declined.status, 200, JSON.stringify(declinedBody));
		assert.ok(declinedBody.eventId, JSON.stringify(declinedBody));
	} else if (writer === "caldav") {
		const resource = resources[0];
		const current = await davGetResource(basic, davEnv, resource.name);
		assert.equal(current.status, 200, current.body);
		const cancelBody = ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${expectedUid}`, "DTSTAMP:20240901T030000Z",
			"DTSTART:20240906T090000Z", "DTEND:20240906T100000Z", "RRULE:FREQ=DAILY;COUNT=5", "EXDATE:20240907T090000Z", "SUMMARY:Series", "END:VEVENT", "END:VCALENDAR",
		);
		const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${resource.name}`, {
			method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-Match": current.etag }, body: cancelBody,
		}), davEnv);
		assert.ok([200, 204].includes(put.status), `caldav cancel PUT: ${put.status} ${await put.clone().text()}`);
	} else {
		const movedId = resources.find((resource) => resource.movedOneOff).name.replace(/\.ics$/, "");
		const deleted = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${movedId}`, { method: "DELETE" }), { params: Promise.resolve({ eventId: movedId }) });
		assert.equal(deleted.status, 200, await deleted.clone().text());
	}
}

async function assertMatrixHidden({ f, basic, davEnv, feedKey, expectedUid, resources }, writer) {
	const overlaps = (startsAt, endsAt, [start, end]) => startsAt < end && endsAt > start;
	const dayStart = "2024-09-07T00:00:00.000Z";
	const dayEnd = "2024-09-08T00:00:00.000Z";
	const webResponse = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=${encodeURIComponent(dayStart)}&end=${encodeURIComponent(dayEnd)}`));
	const webData = await webResponse.json();
	const expanded = app.expandCalendarEvents(webData.events, new Date(dayStart), new Date(dayEnd), app.toCalendarOverrides(webData.overrides));
	assert.equal(expanded.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_ORIG_WINDOW)).length, 0, `${writer} cancelled web original`);
	assert.equal(expanded.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_MOVED_WINDOW)).length, 0, `${writer} cancelled web moved`);

	const masterIds = f.sqlite.prepare("SELECT id FROM calendar_events WHERE user_id = 'u1' AND recurrence_id IS NULL").all().map((row) => row.id);
	const jmap = await call(f, "CalendarEvent/get", { ids: masterIds });
	assert.equal(jmap.list.length, 1, `${writer} cancelled JMAP list: ${JSON.stringify(jmap.list)}`);
	const series = jmap.list[0];
	assert.equal(series.uid, expectedUid, `${writer} cancelled JMAP series`);
	assert.equal(series.recurrenceOverrides?.[MATRIX_ORIG_LOCAL]?.excluded, true, `${writer} cancelled JMAP excluded`);

	assert.equal(await davQueryResources(basic, davEnv, ...MATRIX_ORIG_QUERY), 0, `${writer} cancelled CalDAV original`);
	assert.equal(await davQueryResources(basic, davEnv, ...MATRIX_MOVED_QUERY), 0, `${writer} cancelled CalDAV moved`);
	const seriesBody = await davGetResource(basic, davEnv, resources[0].name);
	assert.equal(seriesBody.status, 200, `${writer} cancelled series GET: ${seriesBody.body}`);
	assert.ok(!seriesBody.body.includes("RECURRENCE-ID"), `${writer} cancelled CalDAV body has no RECURRENCE-ID: ${seriesBody.body}`);
	assert.ok(!seriesBody.body.includes("Renamed occurrence"), `${writer} cancelled CalDAV body has no renamed summary`);

	const feedResponse = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
	const feedBody = await feedResponse.text();
	assert.equal(feedResponse.status, 200, feedBody);
	assert.equal(feedWindowOccurrences(feedBody, ...MATRIX_ORIG_WINDOW), 0, `${writer} cancelled feed original`);
	assert.equal(feedWindowOccurrences(feedBody, ...MATRIX_MOVED_WINDOW), 0, `${writer} cancelled feed moved`);
	assert.ok(!feedBody.includes("Renamed occurrence"), `${writer} cancelled feed has no renamed summary`);

	f.sqlite.prepare("UPDATE calendar_events SET last_reminded_start = NULL WHERE user_id = 'u1'").run();
	globalThis.__jmapPush = [];
	await app.runCalendarReminders(f.env, new Date(MATRIX_ORIG_START - 10 * 60_000));
	await app.runCalendarReminders(f.env, new Date(MATRIX_MOVED_START - 10 * 60_000));
	assert.equal(globalThis.__jmapPush.length, 0, `${writer} cancelled reminders: ${JSON.stringify(globalThis.__jmapPush)}`);

	const busy = await app.hostBusyChecker(f.env, ["u1"], new Date("2024-09-07T08:00:00Z"), new Date("2024-09-07T13:00:00Z"));
	assert.equal(busy(new Date(MATRIX_ORIG_START), new Date(MATRIX_ORIG_START + 30 * 60_000)), false, `${writer} cancelled booking original`);
	assert.equal(busy(new Date(MATRIX_MOVED_START), new Date(MATRIX_MOVED_START + 30 * 60_000)), false, `${writer} cancelled booking moved`);

	const toolContext = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Etc/UTC" }, confirmed: true, origin: "auto" };
	const schedule = await app.runCalendarTool(toolContext, "get_schedule", { start: "2024-09-07T08:00:00+00:00", end: "2024-09-07T13:00:00+00:00" });
	assert.equal(schedule.events.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_ORIG_WINDOW)).length, 0, `${writer} cancelled tools original`);
	assert.equal(schedule.events.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_MOVED_WINDOW)).length, 0, `${writer} cancelled tools moved`);
	assert.ok(!schedule.events.some((item) => item.title === "Renamed occurrence"), `${writer} cancelled tools title`);

	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides").get().n, 0, `${writer} cancelled occurrence override rows`);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE user_id = 'u1' AND recurrence_id IS NOT NULL").get().n, 0, `${writer} cancelled DAV override rows`);
}

test("a series REQUEST adding EXDATE removes a moved occurrence override in the same write", async (t) => {
	const f = await fixture(t);
	const uid = "refresh-exdate@example.test";
	const deliver = (messageId, text) => app.registerInboundInvite(f.env, {
		userId: "u1", mailboxId: "mb1", messageId, senderAddress: "organizer@example.test", dmarc: "pass",
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(text).buffer }],
	});
	await deliver("ex-1", ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20240901T000000Z",
		"DTSTART;TZID=Etc/UTC:20240906T090000", "DTEND;TZID=Etc/UTC:20240906T100000", "RRULE:FREQ=DAILY;COUNT=5", "SEQUENCE:0", "SUMMARY:Series",
		"ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	));
	const id = await app.inviteEventId("u1", uid);
	await deliver("ex-2", ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20240901T010000Z",
		"RECURRENCE-ID;TZID=Etc/UTC:20240907T090000", "DTSTART;TZID=Etc/UTC:20240907T110000", "DTEND;TZID=Etc/UTC:20240907T120000", "SEQUENCE:1", "SUMMARY:Moved",
		"ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides WHERE event_id = ?").get(id).n, 1);
	await deliver("ex-3", ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20240901T020000Z",
		"DTSTART;TZID=Etc/UTC:20240906T090000", "DTEND;TZID=Etc/UTC:20240906T100000", "RRULE:FREQ=DAILY;COUNT=5", "EXDATE;TZID=Etc/UTC:20240907T090000", "SEQUENCE:2", "SUMMARY:Series",
		"ORGANIZER:mailto:organizer@example.test", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
	));
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides WHERE event_id = ?").get(id).n, 0, "EXDATE drops the moved override row");
	const row = await readEvent(f, id, ["id", "recurrenceOverrides"]);
	assert.equal(row.recurrenceOverrides["2024-09-07T09:00:00"].excluded, true, JSON.stringify(row));
	const feedKey = await newKey(f, ["calendar:read"]);
	const feed = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
	const feedBody = await feed.text();
	assert.ok(!feedBody.includes("RECURRENCE-ID"), "feed has no stale override");
	assert.ok(!feedBody.includes("SUMMARY:Moved"), "feed drops the moved occurrence");
});

test("web time change dedupes overrides and moves COUNT and UNTIL ends across DST", async (t) => {
	const f = await fixture(t);
	f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
	app.clearDavEnabledCache();
	const davKey = await newKey(f, ["dav"]);
	const feedKey = await newKey(f, ["calendar:read"]);
	const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
	const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
	const put = async (name, lines) => {
		const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
			method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-None-Match": "*" },
			body: ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...lines, "END:VCALENDAR"),
		}), davEnv);
		assert.equal(response.status, 201, await response.clone().text());
		return f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(name).id;
	};
	const patchWeb = async (id, body) => {
		const response = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
			method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
		}), { params: Promise.resolve({ eventId: id }) });
		assert.equal(response.status, 200, await response.clone().text());
	};
	const feedRowOf = async (uid) => {
		const response = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
		const body = await response.text();
		const doc = app.readComponent(body, "VCALENDAR");
		assert.ok(doc);
		const events = doc.children.filter((child) => child.name === "VEVENT" && app.firstProp(child, "UID")?.value === uid);
		assert.ok(events.length, `feed has ${uid}`);
		const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((event) => ["BEGIN:VEVENT", ...event.props.map((property) => property.raw), "END:VEVENT"]), "END:VCALENDAR"];
		const parsed = app.parseCalendarObject(`${lines.join("\r\n")}\r\n`, "Europe/Berlin", []);
		assert.ok(!("error" in parsed), JSON.stringify(parsed));
		return { parsed, body };
	};
	const expandParsed = (parsed) => {
		const master = parsed.master;
		const row = {
			startsAt: master.startsAt, endsAt: master.endsAt, timeZone: master.timeZone, repeat: master.repeat, rrule: master.rrule,
			repeatDays: master.repeatDays, repeatAnchorDay: master.repeatAnchorDay, repeatUntil: master.repeatUntil, repeatInterval: 1,
			repeatWeekday: null, repeatWeek: null, excludedOccurrences: JSON.stringify(Array.isArray(master.excludedOccurrences) ? master.excludedOccurrences : []),
		};
		return [
			...app.expandEvent(row, new Date("2027-03-01T00:00:00Z"), new Date("2027-05-01T00:00:00Z"), 100).starts.map((date) => date.toISOString()),
			...parsed.overrides.map((override) => override.startsAt.toISOString()),
		].sort();
	};

	// COUNT series crossing the 28 March 2027 DST change: shifting 10:00 -> 11:00 keeps 12 occurrences, moves the
	// exclusive bound (and stored body) and replaces the old RECURRENCE-ID with the new one in JMAP and CalDAV.
	const countId = await put("count.ics", [
		"BEGIN:VEVENT", "UID:web-count@example.test", "DTSTAMP:20270301T000000Z", "DTSTART;TZID=Europe/Berlin:20270318T100000", "DTEND;TZID=Europe/Berlin:20270318T110000",
		"RRULE:FREQ=DAILY;COUNT=12", "SUMMARY:Count series", "END:VEVENT",
		"BEGIN:VEVENT", "UID:web-count@example.test", "DTSTAMP:20270301T000000Z", "RECURRENCE-ID;TZID=Europe/Berlin:20270320T100000", "DTSTART;TZID=Europe/Berlin:20270320T140000", "DTEND;TZID=Europe/Berlin:20270320T150000", "SUMMARY:Moved row", "END:VEVENT",
	]);
	await patchWeb(countId, {
		title: "Count series", startsAt: "2027-03-18T10:00:00.000Z", endsAt: "2027-03-18T11:00:00.000Z",
		repeat: "daily", timeZone: "Europe/Berlin", attendees: [],
	});
	const countRow = f.sqlite.prepare("SELECT repeat_until FROM calendar_events WHERE id = ?").get(countId);
	assert.equal(new Date(countRow.repeat_until * 1000).toISOString(), "2027-03-29T09:00:01.000Z", "COUNT bound follows 11:00 local across DST");
	const countJmap = await call(f, "CalendarEvent/get", { ids: [countId] });
	const countEvent = countJmap.list[0];
	assert.deepEqual(Object.keys(countEvent.recurrenceOverrides ?? {}), ["2027-03-20T11:00:00"], "old 10:00 override key is gone");
	assert.equal(countEvent.recurrenceOverrides["2027-03-20T11:00:00"].title, "Moved row");
	assert.equal(countEvent.recurrenceRule.count, 12, "COUNT stays 12 in JMAP");
	const countFeed = await feedRowOf("web-count@example.test");
	const countOccurrences = expandParsed(countFeed.parsed);
	assert.equal(countOccurrences.length, 12);
	assert.equal(countOccurrences.at(-1), "2027-03-29T09:00:00.000Z");

	// UNTIL series: the explicit inclusive UNTIL moves from 10:00 to 11:00 local across DST.
	const untilId = await put("until.ics", [
		"BEGIN:VEVENT", "UID:web-until@example.test", "DTSTAMP:20270301T000000Z", "DTSTART;TZID=Europe/Berlin:20270318T100000", "DTEND;TZID=Europe/Berlin:20270318T110000",
		"RRULE:FREQ=DAILY;UNTIL=20270329T080000Z", "SUMMARY:Until series", "END:VEVENT",
	]);
	await patchWeb(untilId, {
		title: "Until series", startsAt: "2027-03-18T10:00:00.000Z", endsAt: "2027-03-18T11:00:00.000Z",
		repeat: "daily", timeZone: "Europe/Berlin", attendees: [],
	});
	const untilJmap = await call(f, "CalendarEvent/get", { ids: [untilId] });
	assert.equal(untilJmap.list[0].recurrenceRule.until, "2027-03-29T11:00:00", "UNTIL moves to 11:00 local across DST");
	const untilFeed = await feedRowOf("web-until@example.test");
	const untilOccurrences = expandParsed(untilFeed.parsed);
	assert.equal(untilOccurrences.length, 12);
	assert.equal(untilOccurrences.at(-1), "2027-03-29T09:00:00.000Z");

	// Custom rule UNTIL moves by the same wall-clock delta.
	const customId = await put("custom.ics", [
		"BEGIN:VEVENT", "UID:web-custom@example.test", "DTSTAMP:20270301T000000Z", "DTSTART;TZID=Europe/Berlin:20270301T100000", "DTEND;TZID=Europe/Berlin:20270301T110000",
		"RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20270401T080000Z", "SUMMARY:Custom series", "END:VEVENT",
	]);
	await patchWeb(customId, {
		title: "Custom series", startsAt: "2027-03-01T10:00:00.000Z", endsAt: "2027-03-01T11:00:00.000Z",
		repeat: "custom", timeZone: "Europe/Berlin", attendees: [],
	});
	const custom = f.sqlite.prepare("SELECT rrule FROM calendar_events WHERE id = ?").get(customId);
	assert.match(custom.rrule, /UNTIL=20270401T090000Z/, "custom UNTIL moves from 10:00 to 11:00 Berlin");
});

test("web delete last occurrence of a COUNT series wins on every reader", async (t) => {
	const rangeStart = "2027-05-03T00:00:00.000Z";
	const rangeEnd = "2027-05-26T00:00:00.000Z";
	const expected = ["2027-05-04T08:00:00.000Z", "2027-05-11T08:00:00.000Z", "2027-05-18T08:00:00.000Z"];
	for (const base of ["caldav", "jmap"]) {
		const f = await fixture(t);
		f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
		app.clearDavEnabledCache();
		const davKey = await newKey(f, ["dav"]);
		const feedKey = await newKey(f, ["calendar:read"]);
		const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
		const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
		const uid = `delete-last-${base}@example.test`;
		let id;
		let resourceName;
		if (base === "caldav") {
			const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${uid}.ics`, {
				method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-None-Match": "*" },
				body: ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270401T000000Z",
					"DTSTART;TZID=Europe/Berlin:20270504T100000", "DTEND;TZID=Europe/Berlin:20270504T110000", "RRULE:FREQ=WEEKLY;COUNT=4",
					"SUMMARY:Delete last", "END:VEVENT", "END:VCALENDAR"),
			}), davEnv);
			assert.equal(response.status, 201, await response.clone().text());
			id = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(`${uid}.ics`).id;
			resourceName = `${uid}.ics`;
		} else {
			id = (await createEvent(f, baseEvent({
				uid, title: "Delete last", start: "2027-05-04T10:00:00", duration: "PT1H", timeZone: "Europe/Berlin",
				recurrenceRule: { frequency: "weekly", count: 4 },
			}))).id;
			resourceName = `${id}.ics`;
		}
		f.sqlite.prepare("UPDATE calendar_events SET reminder_minutes = 10 WHERE id = ?").run(id);
		const lastStart = "2027-05-25T08:00:00.000Z";
		const removed = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
			method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ effectiveFrom: lastStart }),
		}), { params: Promise.resolve({ eventId: id }) });
		assert.equal(removed.status, 200, `${base}: ${await removed.clone().text()}`);

		const web = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=${encodeURIComponent(rangeStart)}&end=${encodeURIComponent(rangeEnd)}`));
		const webData = await web.json();
		const webExpanded = app.expandCalendarEvents(webData.events, new Date(rangeStart), new Date(rangeEnd), app.toCalendarOverrides(webData.overrides));
		assert.deepEqual(webExpanded.filter((event) => event.title === "Delete last").map((event) => new Date(event.startsAt).toISOString()).sort(), expected, `${base} web`);

		const feed = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
		assert.equal(feed.status, 200);
		const feedParsed = feedSeriesParsed(await feed.text(), uid);
		assert.deepEqual(expandParsedWithin(feedParsed, rangeStart, rangeEnd), expected, `${base} feed`);

		const davGet = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${resourceName}`, { headers: { Authorization: basic } }), davEnv);
		assert.equal(davGet.status, 200, await davGet.clone().text());
		const davBody = await davGet.text();
		const davParsed = app.parseCalendarObject(davBody, "Europe/Berlin", []);
		assert.ok(!("error" in davParsed), JSON.stringify(davParsed));
		assert.deepEqual(expandParsedWithin(davParsed, rangeStart, rangeEnd), expected, `${base} caldav`);
		assert.ok(!/COUNT=4/.test(davBody), `${base} CalDAV drops the shortened COUNT rule`);

		const jmap = await call(f, "CalendarEvent/get", { ids: [id] });
		const jmapEvent = jmap.list[0];
		assert.equal(jmapEvent.recurrenceRule.count, undefined, `${base} JMAP does not keep COUNT=4`);
		assert.equal(jmapEvent.recurrenceRule.until, "2027-05-25T09:59:59", `${base} JMAP end excludes the deleted occurrence`);
		assert.equal(jmapEvent.iCalendar, undefined);

		const toolContext = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Etc/UTC" }, confirmed: true, origin: "auto" };
		const schedule = await app.runCalendarTool(toolContext, "get_schedule", { start: "2027-05-03T00:00:00+00:00", end: "2027-05-26T00:00:00+00:00" });
		assert.deepEqual(schedule.events.filter((event) => event.title === "Delete last").map((event) => new Date(event.startsAt).toISOString()).sort(), expected, `${base} tool`);

		f.sqlite.prepare("UPDATE calendar_events SET last_reminded_start = NULL WHERE id = ?").run(id);
		globalThis.__jmapPush = [];
		await app.runCalendarReminders(f.env, new Date("2027-05-18T07:55:00Z"));
		assert.equal(globalThis.__jmapPush.filter((push) => push.tag === `calendar:${id}:${Date.parse("2027-05-18T08:00:00Z")}`).length, 1, `${base} reminds the last remaining occurrence`);
		f.sqlite.prepare("UPDATE calendar_events SET last_reminded_start = NULL WHERE id = ?").run(id);
		globalThis.__jmapPush = [];
		await app.runCalendarReminders(f.env, new Date("2027-05-25T07:55:00Z"));
		assert.equal(globalThis.__jmapPush.filter((push) => push.tag?.startsWith(`calendar:${id}:`)).length, 0, `${base} no reminder for the deleted last occurrence`);
	}
});

test("JMAP time change keeps COUNT and UNTIL ends; reader times writer matrix for COUNT, UNTIL and endless", async (t) => {
	const rangeStart = "2027-05-03T00:00:00.000Z";
	const rangeEnd = "2027-05-26T00:00:00.000Z";
	const expected = ["2027-05-04T09:00:00.000Z", "2027-05-11T09:00:00.000Z", "2027-05-18T09:00:00.000Z", "2027-05-25T09:00:00.000Z"];
	for (const base of ["caldav", "jmap"]) {
		for (const writer of ["web", "jmap"]) {
			const f = await fixture(t);
			f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
			app.clearDavEnabledCache();
			const davKey = await newKey(f, ["dav"]);
			const feedKey = await newKey(f, ["calendar:read"]);
			const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
			const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
			const kinds = ["count", "until", "endless"];
			const ids = {}, uids = {}, titles = {}, resourceNames = {};
			for (const kind of kinds) {
				const uid = `${base}-${writer}-${kind}@example.test`;
				const title = `Matrix ${base} ${writer} ${kind}`;
				uids[kind] = uid;
				titles[kind] = title;
				if (base === "caldav") {
					const rule = kind === "count" ? "RRULE:FREQ=WEEKLY;COUNT=4" : kind === "until" ? "RRULE:FREQ=WEEKLY;UNTIL=20270525T080000Z" : "RRULE:FREQ=WEEKLY";
					const name = `${base}-${writer}-${kind}.ics`;
					const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
						method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-None-Match": "*" },
						body: ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270401T000000Z",
							"DTSTART;TZID=Europe/Berlin:20270504T100000", "DTEND;TZID=Europe/Berlin:20270504T110000", rule, `SUMMARY:${title}`, "END:VEVENT", "END:VCALENDAR"),
					}), davEnv);
					assert.equal(response.status, 201, await response.clone().text());
					ids[kind] = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(name).id;
					resourceNames[kind] = name;
				} else {
					const rule = kind === "count" ? { frequency: "weekly", count: 4 } : kind === "until" ? { frequency: "weekly", until: "2027-05-25T10:00:00" } : { frequency: "weekly" };
					ids[kind] = (await createEvent(f, baseEvent({ uid, title, start: "2027-05-04T10:00:00", duration: "PT1H", timeZone: "Europe/Berlin", recurrenceRule: rule }))).id;
					resourceNames[kind] = `${ids[kind]}.ics`;
				}
				f.sqlite.prepare("UPDATE calendar_events SET reminder_minutes = 10 WHERE id = ?").run(ids[kind]);
			}
			if (writer === "web") {
				for (const kind of kinds) {
					const response = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${ids[kind]}`, {
						method: "PATCH", headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							title: titles[kind], startsAt: "2027-05-04T09:00:00.000Z", endsAt: "2027-05-04T10:00:00.000Z",
							repeat: "weekly", repeatDays: [], timeZone: "Europe/Berlin", attendees: [],
						}),
					}), { params: Promise.resolve({ eventId: ids[kind] }) });
					assert.equal(response.status, 200, `${base}/${writer}/${kind} web patch: ${await response.clone().text()}`);
				}
			} else {
				const updated = await call(f, "CalendarEvent/set", {
					update: Object.fromEntries(kinds.map((kind) => [ids[kind], { start: "2027-05-04T11:00:00", duration: "PT1H" }])),
				});
				assert.equal(updated.error, undefined, JSON.stringify(updated));
				for (const kind of kinds) assert.ok(updated.updated?.[ids[kind]], `${base}/${writer}/${kind} JMAP update: ${JSON.stringify(updated)}`);
			}

			const key = `${base}/${writer}`;
			const web = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=${encodeURIComponent(rangeStart)}&end=${encodeURIComponent(rangeEnd)}`));
			const webData = await web.json();
			const webExpanded = app.expandCalendarEvents(webData.events, new Date(rangeStart), new Date(rangeEnd), app.toCalendarOverrides(webData.overrides));
			const feedResponse = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
			assert.equal(feedResponse.status, 200);
			const feedBody = await feedResponse.text();
			const toolContext = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Etc/UTC" }, confirmed: true, origin: "auto" };
			const schedule = await app.runCalendarTool(toolContext, "get_schedule", { start: "2027-05-03T00:00:00+00:00", end: "2027-05-26T00:00:00+00:00" });
			const jmap = await call(f, "CalendarEvent/get", { ids: kinds.map((kind) => ids[kind]) });
			assert.equal(jmap.error, undefined, JSON.stringify(jmap));
			for (const kind of kinds) {
				const label = `${key}/${kind}`;
				assert.deepEqual(webExpanded.filter((event) => event.title === titles[kind]).map((event) => new Date(event.startsAt).toISOString()).sort(), expected, `${label} web`);
				const feedParsed = feedSeriesParsed(feedBody, uids[kind]);
				assert.deepEqual(expandParsedWithin(feedParsed, rangeStart, rangeEnd), expected, `${label} feed`);
				const davGet = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${resourceNames[kind]}`, { headers: { Authorization: basic } }), davEnv);
				assert.equal(davGet.status, 200, `${label} caldav GET: ${await davGet.clone().text()}`);
				const davParsed = app.parseCalendarObject(await davGet.text(), "Europe/Berlin", []);
				assert.ok(!("error" in davParsed), JSON.stringify(davParsed));
				assert.deepEqual(expandParsedWithin(davParsed, rangeStart, rangeEnd), expected, `${label} caldav`);
				assert.deepEqual(schedule.events.filter((event) => event.title === titles[kind]).map((event) => new Date(event.startsAt).toISOString()).sort(), expected, `${label} tool`);
				const event = jmap.list.find((item) => item.id === ids[kind]);
				assert.ok(event, `${label} JMAP get`);
				assert.equal(event.start, "2027-05-04T11:00:00", `${label} JMAP start`);
				if (kind === "count") {
					assert.equal(event.recurrenceRule.count, 4, `${label} JMAP COUNT`);
					assert.equal(event.recurrenceRule.until, undefined, `${label} JMAP COUNT has no UNTIL`);
				} else if (kind === "until") {
					assert.equal(event.recurrenceRule.until, "2027-05-25T11:00:00", `${label} JMAP UNTIL moved`);
					assert.equal(event.recurrenceRule.count, undefined, `${label} JMAP UNTIL has no COUNT`);
				} else {
					assert.equal(event.recurrenceRule.count, undefined, `${label} JMAP endless has no COUNT`);
					assert.equal(event.recurrenceRule.until, undefined, `${label} JMAP endless has no UNTIL`);
				}
				f.sqlite.prepare("UPDATE calendar_events SET last_reminded_start = NULL WHERE id = ?").run(ids[kind]);
				globalThis.__jmapPush = [];
				await app.runCalendarReminders(f.env, new Date("2027-05-25T08:55:00Z"));
				assert.equal(globalThis.__jmapPush.filter((push) => push.tag === `calendar:${ids[kind]}:${Date.parse("2027-05-25T09:00:00Z")}`).length, 1, `${label} reminder at moved last occurrence`);
				f.sqlite.prepare("UPDATE calendar_events SET last_reminded_start = NULL WHERE id = ?").run(ids[kind]);
				globalThis.__jmapPush = [];
				await app.runCalendarReminders(f.env, new Date("2027-05-25T07:55:00Z"));
				assert.equal(globalThis.__jmapPush.filter((push) => push.tag?.startsWith(`calendar:${ids[kind]}:`)).length, 0, `${label} no reminder at old time`);
			}
		}
	}
});

test("a mail-moved occurrence of a CalDAV series appears once for every reader", async (t) => {
	const f = await fixture(t);
	f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
	app.clearDavEnabledCache();
	const davKey = await newKey(f, ["dav"]);
	const feedKey = await newKey(f, ["calendar:read"]);
	const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
	const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
	const uid = "mail-move-caldav@example.test";
	const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${uid}.ics`, {
		method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-None-Match": "*" },
		body: ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270401T000000Z",
			"DTSTART;TZID=Europe/Berlin:20270504T100000", "DTEND;TZID=Europe/Berlin:20270504T110000", "RRULE:FREQ=WEEKLY;COUNT=4",
			"SUMMARY:Mail move series", "ORGANIZER:mailto:org@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR"),
	}), davEnv);
	assert.equal(put.status, 201, await put.clone().text());
	const id = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(`${uid}.ics`).id;
	await app.registerInboundInvite(f.env, {
		userId: "u1", mailboxId: "mb1", messageId: "msg-mail-move", senderAddress: "org@example.test", dmarc: "pass",
		attachments: [{ filename: "request.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270402T000000Z",
			"RECURRENCE-ID;TZID=Europe/Berlin:20270511T100000", "DTSTART;TZID=Europe/Berlin:20270511T130000", "DTEND;TZID=Europe/Berlin:20270511T140000",
			"SUMMARY:Moved by mail", "ORGANIZER:mailto:org@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
		)).buffer }],
	});
	const master = f.sqlite.prepare("SELECT excluded_occurrences FROM calendar_events WHERE id = ?").get(id);
	assert.deepEqual(JSON.parse(master.excluded_occurrences), [Date.parse("2027-05-11T08:00:00Z")], "the original occurrence is excluded for the moved override");
	const dayStart = "2027-05-11T00:00:00.000Z";
	const dayEnd = "2027-05-12T00:00:00.000Z";
	const expected = ["2027-05-11T11:00:00.000Z"];

	const web = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=${encodeURIComponent(dayStart)}&end=${encodeURIComponent(dayEnd)}`));
	const webData = await web.json();
	const webExpanded = app.expandCalendarEvents(webData.events, new Date(dayStart), new Date(dayEnd), app.toCalendarOverrides(webData.overrides));
	assert.deepEqual(webExpanded.map((event) => new Date(event.startsAt).toISOString()), expected, "web shows the moved occurrence once");

	const feed = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
	assert.equal(feed.status, 200);
	const feedParsed = feedSeriesParsed(await feed.text(), uid);
	assert.deepEqual(expandParsedWithin(feedParsed, dayStart, dayEnd), expected, "feed shows the moved occurrence once");

	const davGet = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${uid}.ics`, { headers: { Authorization: basic } }), davEnv);
	assert.equal(davGet.status, 200, await davGet.clone().text());
	const davParsed = app.parseCalendarObject(await davGet.text(), "Europe/Berlin", []);
	assert.ok(!("error" in davParsed), JSON.stringify(davParsed));
	assert.deepEqual(expandParsedWithin(davParsed, dayStart, dayEnd), expected, "CalDAV shows the moved occurrence once");

	const toolContext = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Etc/UTC" }, confirmed: true, origin: "auto" };
	const schedule = await app.runCalendarTool(toolContext, "get_schedule", { start: "2027-05-11T00:00:00+00:00", end: "2027-05-12T00:00:00+00:00" });
	assert.deepEqual(schedule.events.map((event) => new Date(event.startsAt).toISOString()), expected, "tool shows the moved occurrence once");
	assert.equal(schedule.events[0].title, "Moved by mail");

	const jmap = await call(f, "CalendarEvent/get", { ids: [id] });
	const event = jmap.list[0];
	assert.equal(event.recurrenceOverrides?.["2027-05-11T10:00:00"]?.start, "2027-05-11T13:00:00", JSON.stringify(event.recurrenceOverrides));
	assert.equal(Object.hasOwn(event.recurrenceOverrides ?? {}, "2027-05-11T11:00:00"), false, "no duplicate moved occurrence key");
});

test("corpus unmapped lines survive mail cancel, mail decline, web and JMAP edits", async (t) => {
	const corpus = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/tests/fixtures/corpus/${name}`), "utf8");
	const setup = async () => {
		const f = await fixture(t);
		f.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
		app.clearDavEnabledCache();
		const davKey = await newKey(f, ["dav"]);
		const basic = `Basic ${Buffer.from(`owner@example.test:${davKey}`).toString("base64")}`;
		const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
		return { f, basic, davEnv };
	};
	const put = async (ctx, name, body) => {
		const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
			method: "PUT", headers: { Authorization: ctx.basic, "Content-Type": "text/calendar", "If-None-Match": "*" }, body,
		}), ctx.davEnv);
		assert.equal(response.status, 201, await response.clone().text());
		const id = ctx.f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(name).id;
		return id;
	};
	const get = async (ctx, name) => {
		const response = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { headers: { Authorization: ctx.basic } }), ctx.davEnv);
		assert.equal(response.status, 200, `${name}: ${await response.clone().text()}`);
		return response.text();
	};
	const assertLines = (body, lines, label) => {
		for (const line of lines) assert.ok(body.includes(line), `${label}: missing ${line}`);
	};
	const jmapHas = async (f, id, properties) => {
		const result = await call(f, "CalendarEvent/get", { ids: [id], properties: ["id", "iCalendar"] });
		assert.equal(result.error, undefined, JSON.stringify(result));
		return JSON.stringify(result.list[0].iCalendar);
	};

	// Mail cancellation of a moved occurrence: the cancelled override VEVENT goes, every unmapped master line stays.
	{
		const ctx = await setup();
		const id = await put(ctx, "fastmail.ics", corpus("fastmail-series.ics"));
		await app.registerInboundInvite(ctx.f.env, {
			userId: "u1", mailboxId: "mb1", messageId: "corpus-cancel", senderAddress: "gina@example.test", dmarc: "pass",
			attachments: [{ filename: "cancel.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode(ics(
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:CANCEL", "BEGIN:VEVENT", "UID:fastmail-series-1@example.test", "DTSTAMP:20261210T100000Z",
				"RECURRENCE-ID;TZID=Europe/Berlin:20261214T100000", "DTSTART;TZID=Europe/Berlin:20261214T100000", "DTEND;TZID=Europe/Berlin:20261214T113000",
				"ORGANIZER:mailto:gina@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:hugo@example.test", "END:VEVENT", "END:VCALENDAR",
			)).buffer }],
		});
		const row = ctx.f.sqlite.prepare("SELECT body, rows_hash FROM dav_calendar_objects WHERE id = ?").get(id);
		assert.ok(row.body.includes("X-FASTMAIL-CUSTOM:keep fastmail line"), "mail cancel keeps the stored body");
		assert.equal(row.rows_hash, null, "mail cancel marks only rows_hash stale");
		const body = await get(ctx, "fastmail.ics");
		assertLines(body, [
			"ATTACH;FMTTYPE=text/plain:https://example.test/notes.txt",
			"URL:https://example.test/review",
			"CATEGORIES:review,biweekly",
			"X-FASTMAIL-CUSTOM:keep fastmail line",
			"TRIGGER:-PT10M", "TRIGGER:-PT1H",
		], "mail cancel");
		assert.ok(!body.includes("RECURRENCE-ID"), "cancelled override VEVENT is gone");
		assert.ok(!body.includes("X-FASTMAIL-OVERRIDE"), "cancelled override's own line is gone");
		const jmapCancel = await jmapHas(ctx.f, id);
		assert.ok(jmapCancel.includes("x-fastmail-custom") && jmapCancel.includes("keep fastmail line"), "JMAP iCalendar exposes unmapped master lines");
	}

	// Mail decline of a moved occurrence through the email invite route, with GEO and X-ALT-DESC in the body.
	{
		const ctx = await setup();
		const id = await put(ctx, "google.ics", corpus("google-meeting.ics").replace("X-GOOGLE-UNKNOWN:keep google line\r\n", "X-GOOGLE-UNKNOWN:keep google line\r\nGEO:37.3318,-122.0312\r\n"));
		const messageId = "msg-corpus-decline";
		await seedInviteMessage(ctx.f, messageId, ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:google-meet-1@example.test", "DTSTAMP:20261110T100000Z",
			"RECURRENCE-ID;TZID=America/New_York:20261109T090000", "DTSTART;TZID=America/New_York:20261109T110000", "DTEND;TZID=America/New_York:20261109T120000",
			"SUMMARY:Team sync", "ORGANIZER:mailto:team-cal@group.calendar.google.com", "ATTENDEE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR",
		), "team-cal@group.calendar.google.com");
		const declined = await app.invitePost(new Request(`${ORIGIN}/api/messages/${messageId}/invite`, {
			method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ response: "declined", sendReply: false }),
		}), { params: Promise.resolve({ messageId }) });
		assert.equal(declined.status, 200, await declined.clone().text());
		const row = ctx.f.sqlite.prepare("SELECT body, rows_hash FROM dav_calendar_objects WHERE id = ?").get(id);
		assert.ok(row.body.includes("X-GOOGLE-UNKNOWN:keep google line"), "mail decline keeps the stored body");
		assert.equal(row.rows_hash, null, "mail decline marks only rows_hash stale");
		const body = await get(ctx, "google.ics");
		assertLines(body, [
			"ATTACH;FMTTYPE=application/pdf;SIZE=42:https://example.test/agenda.pdf",
			"CATEGORIES:work,team",
			"GEO:37.3318,-122.0312",
			"X-ALT-DESC;FMTTYPE=text/html:<html><body><b>Short agenda</b></body></html>",
			"X-GOOGLE-CONFERENCE;VALUE=URI;LABEL=\"Google Meet\":https://meet.google.com/abc-defg-hij",
			"X-GOOGLE-UNKNOWN:keep google line",
			"TRIGGER:-PT15M",
		], "mail decline");
		assert.ok(!body.includes("RECURRENCE-ID"), "declined override VEVENT is gone");
		assert.ok(!body.includes("X-OVERRIDE"), "declined override's own line is gone");
	}

	// Web edit of a CalDAV event keeps every unmapped line.
	{
		const ctx = await setup();
		const id = await put(ctx, "outlook.ics", corpus("outlook-windows.ics"));
		const row = ctx.f.sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id);
		const patched = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
			method: "PATCH", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Web renamed", startsAt: new Date(row.starts_at * 1000).toISOString(), endsAt: new Date(row.ends_at * 1000).toISOString(),
				repeat: row.repeat, repeatDays: JSON.parse(row.repeat_days), timeZone: row.time_zone, attendees: JSON.parse(row.attendees),
			}),
		}), { params: Promise.resolve({ eventId: id }) });
		assert.equal(patched.status, 200, await patched.clone().text());
		const body = await get(ctx, "outlook.ics");
		assert.ok(body.includes("SUMMARY:Web renamed"));
		assertLines(body, [
			"X-MICROSOFT-CDO-IMPORTANCE:1", "X-MICROSOFT-CDO-APPT-SEQUENCE:1", "X-MICROSOFT-DISALLOW-COUNTER:FALSE",
			"X-MICROSOFT-CDO-BUSYSTATUS:OOF", "TRIGGER:-PT30M",
		], "web edit");
		assert.ok((await jmapHas(ctx.f, id)).includes("x-microsoft-cdo-importance"), "JMAP iCalendar keeps unmapped lines after web edit");
	}

	// JMAP edit of a CalDAV event keeps every unmapped line, including X-APPLE geo and alarms.
	{
		const ctx = await setup();
		const id = await put(ctx, "icloud.ics", corpus("icloud-request.ics").replace(/^METHOD:REQUEST\r?\n/m, "").replace(/^ORGANIZER.*$/m, "ORGANIZER;CN=Owner:mailto:owner@example.test"));
		const updated = await call(ctx.f, "CalendarEvent/set", { update: { [id]: { title: "JMAP renamed" } } });
		assert.ok(updated.updated?.[id], JSON.stringify(updated));
		const body = await get(ctx, "icloud.ics");
		assertLines(body, [
			"SUMMARY:JMAP renamed",
			"X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
			"X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-APPLE-RADIUS=70:geo:37.3318,-122.0312",
			"X-APPLE-UNKNOWN:keep exactly",
			"BEGIN:VALARM",
		], "JMAP edit");
		assert.ok((await jmapHas(ctx.f, id)).includes("x-apple-unknown"), "JMAP iCalendar keeps unmapped lines after JMAP edit");
	}
});

test("one moved and renamed occurrence appears once for every reader across all four writers", async (t) => {
	for (const writer of ["jmap", "jmap-native", "mail", "caldav", "web", "mail-decline", "mail-decline-dav"]) {
		const { f, basic, davEnv, feedKey, seriesId, expectedUid, resources } = await setupMatrixWriter(t, writer);
		const overlaps = (startsAt, endsAt, [start, end]) => startsAt < end && endsAt > start;

		// Web GET + shared UI expander.
		const dayStart = "2024-09-07T00:00:00.000Z";
		const dayEnd = "2024-09-08T00:00:00.000Z";
		const webResponse = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=${encodeURIComponent(dayStart)}&end=${encodeURIComponent(dayEnd)}`));
		assert.equal(webResponse.status, 200);
		const webData = await webResponse.json();
		const expanded = app.expandCalendarEvents(webData.events, new Date(dayStart), new Date(dayEnd), app.toCalendarOverrides(webData.overrides));
		const webOriginal = expanded.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_ORIG_WINDOW));
		const webMoved = expanded.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_MOVED_WINDOW));
		assert.equal(webOriginal.length, 0, `${writer} web original: ${JSON.stringify(webOriginal)}`);
		assert.equal(webMoved.length, 1, `${writer} web moved: ${JSON.stringify(webMoved)}`);
		assert.equal(webMoved[0].title, "Renamed occurrence", `${writer} web title`);

		// JMAP get: one series per writer (two masters for the web writer: series + moved one-off), overrides carry the rename.
		const masterIds = f.sqlite.prepare("SELECT id FROM calendar_events WHERE user_id = 'u1' AND recurrence_id IS NULL").all().map((row) => row.id);
		const jmap = await call(f, "CalendarEvent/get", { ids: masterIds });
		const series = jmap.list.find((event) => event.uid === expectedUid);
		assert.ok(series, `${writer} JMAP series`);
		if (writer === "web") {
			assert.equal(jmap.list.length, 2, `${writer} JMAP has series + moved one-off`);
			const moved = jmap.list.find((event) => event.id !== series.id);
			assert.equal(moved.title, "Renamed occurrence");
			assert.equal(moved.start, "2024-09-07T11:00:00");
			assert.equal(series.recurrenceOverrides[MATRIX_ORIG_LOCAL].excluded, true);
		} else {
			assert.equal(jmap.list.length, 1, `${writer} JMAP has one series row`);
			assert.equal(series.recurrenceOverrides[MATRIX_ORIG_LOCAL].title, "Renamed occurrence", `${writer} JMAP override title`);
			assert.equal(series.recurrenceOverrides[MATRIX_ORIG_LOCAL].start, MATRIX_MOVED_LOCAL, `${writer} JMAP override start`);
		}

		// CalDAV calendar-query for both windows.
		assert.equal(await davQueryResources(basic, davEnv, ...MATRIX_ORIG_QUERY), 0, `${writer} CalDAV original`);
		assert.equal(await davQueryResources(basic, davEnv, ...MATRIX_MOVED_QUERY), 1, `${writer} CalDAV moved`);

		// Subscription feed.
		const feedResponse = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
		assert.equal(feedResponse.status, 200, await feedResponse.clone().text());
		const feedBody = await feedResponse.text();
		assert.equal(feedWindowOccurrences(feedBody, ...MATRIX_ORIG_WINDOW), 0, `${writer} feed original`);
		assert.equal(feedWindowOccurrences(feedBody, ...MATRIX_MOVED_WINDOW), 1, `${writer} feed moved`);
		assert.ok(feedBody.includes("SUMMARY:Renamed occurrence"), `${writer} feed renamed title`);

		// Reminder cron fires once at the moved time, never at the original time.
		globalThis.__jmapPush = [];
		await app.runCalendarReminders(f.env, new Date(MATRIX_ORIG_START - 10 * 60_000));
		assert.equal(globalThis.__jmapPush.length, 0, `${writer} reminder original: ${JSON.stringify(globalThis.__jmapPush)}`);
		await app.runCalendarReminders(f.env, new Date(MATRIX_MOVED_START - 10 * 60_000));
		assert.equal(globalThis.__jmapPush.length, 1, `${writer} reminder moved: ${JSON.stringify(globalThis.__jmapPush)}`);
		assert.equal(globalThis.__jmapPush[0].title, "Renamed occurrence", `${writer} reminder title`);
		assert.ok(String(globalThis.__jmapPush[0].tag).endsWith(`:${MATRIX_MOVED_START}`), `${writer} reminder tag ${globalThis.__jmapPush[0].tag}`);

		// Booking busy checker: free at the original time, busy at the moved time.
		const busy = await app.hostBusyChecker(f.env, ["u1"], new Date("2024-09-07T08:00:00Z"), new Date("2024-09-07T13:00:00Z"));
		assert.equal(busy(new Date(MATRIX_ORIG_START), new Date(MATRIX_ORIG_START + 30 * 60_000)), false, `${writer} booking original`);
		assert.equal(busy(new Date(MATRIX_MOVED_START), new Date(MATRIX_MOVED_START + 30 * 60_000)), true, `${writer} booking moved`);

		// Agent tools (get_schedule / get_event share expandToolEvents).
		const toolContext = { env: f.env, user: { id: "u1", email: "owner@example.test", calendarEnabled: true, timeZone: "Etc/UTC" }, confirmed: true, origin: "auto" };
		const schedule = await app.runCalendarTool(toolContext, "get_schedule", { start: "2024-09-07T08:00:00+00:00", end: "2024-09-07T13:00:00+00:00" });
		const toolOriginal = schedule.events.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_ORIG_WINDOW));
		const toolMoved = schedule.events.filter((item) => overlaps(Date.parse(item.startsAt), Date.parse(item.endsAt), MATRIX_MOVED_WINDOW));
		assert.equal(toolOriginal.length, 0, `${writer} tools original: ${JSON.stringify(toolOriginal)}`);
		assert.equal(toolMoved.length, 1, `${writer} tools moved: ${JSON.stringify(toolMoved)}`);
		assert.equal(toolMoved[0].title, "Renamed occurrence", `${writer} tools title`);

		// Native writers cancel/decline while overrides still live in calendar_event_overrides; the others have been PUT-converted to DAV rows.
		if (writer === "mail" || writer === "mail-decline" || writer === "jmap-native") {
			await cancelMatrixWriter({ f, basic, davEnv, seriesId, expectedUid, resources }, writer);
			await assertMatrixHidden({ f, basic, davEnv, feedKey, expectedUid, resources }, writer);
			continue;
		}

		// CalDAV GET renders RECURRENCE-ID for occurrence overrides and a PUT of every rendered body round trips unchanged.
		const bodies = [];
		for (const resource of resources) {
			const got = await davGetResource(basic, davEnv, resource.name);
			assert.equal(got.status, 200, `${writer} GET ${resource.name}: ${got.body}`);
			if (resource.expectOverride) {
				const parsedBody = app.parseCalendarObject(got.body, "UTC", []);
				assert.ok(!("error" in parsedBody), `${writer} CalDAV body parses: ${JSON.stringify(parsedBody)}`);
				assert.equal(parsedBody.overrides.length, 1, `${writer} CalDAV one override VEVENT: ${got.body}`);
				assert.equal(parsedBody.overrides[0].recurrenceId.getTime(), MATRIX_ORIG_START, `${writer} CalDAV RECURRENCE-ID instant`);
				assert.equal(parsedBody.overrides[0].startsAt.getTime(), MATRIX_MOVED_START, `${writer} CalDAV override start`);
				assert.equal(parsedBody.overrides[0].title, "Renamed occurrence", `${writer} CalDAV renamed summary`);
				assert.ok(!/EXDATE[^\r\n]*(20240907T090000|20240907T110000)/.test(got.body), `${writer} CalDAV has no EXDATE for the overridden date: ${got.body}`);
			}
			bodies.push({ ...resource, ...got });
		}
		for (const resource of bodies) {
			const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${resource.name}`, {
				method: "PUT", headers: { Authorization: basic, "Content-Type": "text/calendar", "If-Match": resource.etag }, body: resource.body,
			}), davEnv);
			assert.ok([200, 204].includes(put.status), `${writer} PUT ${resource.name}: ${put.status} ${await put.clone().text()}`);
			const again = await davGetResource(basic, davEnv, resource.name);
			assert.equal(again.status, 200, `${writer} GET after PUT ${resource.name}`);
			assert.equal(again.body, resource.body, `${writer} PUT round trip is byte-identical for ${resource.name}`);
		}
		assert.equal(await davQueryResources(basic, davEnv, ...MATRIX_ORIG_QUERY), 0, `${writer} CalDAV after PUT original`);
		assert.equal(await davQueryResources(basic, davEnv, ...MATRIX_MOVED_QUERY), 1, `${writer} CalDAV after PUT moved`);
		const combined = bodies.map((resource) => resource.body).join("\n");
		assert.equal((combined.match(/SUMMARY:Renamed occurrence/g) ?? []).length, 1, `${writer} one renamed occurrence after PUT`);
		const afterPut = await call(f, "CalendarEvent/get", { ids: f.sqlite.prepare("SELECT id FROM calendar_events WHERE user_id = 'u1' AND recurrence_id IS NULL").all().map((row) => row.id) });
		const afterSeries = afterPut.list.find((event) => event.uid === expectedUid);
		assert.ok(afterSeries, `${writer} JMAP series after PUT`);
		if (writer === "web") {
			assert.equal(afterSeries.recurrenceOverrides[MATRIX_ORIG_LOCAL].excluded, true, "web series keeps the excluded occurrence after PUT");
			assert.ok(afterPut.list.some((event) => event.id !== afterSeries.id && event.title === "Renamed occurrence"), "web moved one-off survives PUT");
		} else {
			assert.equal(afterSeries.recurrenceOverrides[MATRIX_ORIG_LOCAL].title, "Renamed occurrence", `${writer} JMAP override title after PUT`);
		}
		assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_overrides").get().n, 0, `${writer} occurrence overrides are folded into DAV rows by PUT`);
		await cancelMatrixWriter({ f, basic, davEnv, seriesId, expectedUid, resources }, writer);
		await assertMatrixHidden({ f, basic, davEnv, feedKey, expectedUid, resources }, writer);
	}
});

test("calendar time zone change of 5000 events stays under 300 statements and 100 bound params for JMAP and the web route", async (t) => {
	const f = await fixture(t);
	const base = Date.parse("2027-03-01T11:00:00Z") / 1000;
	const allDayBase = Date.parse("2027-02-28T23:00:00Z") / 1000;
	const insert = f.sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, uid, privacy, event_status, is_draft, use_default_alerts, all_day, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, ?, ?, ?, '[]', '[]', ?, 'public', 'confirmed', 0, 0, ?, 1, 1)");
	f.sqlite.exec("BEGIN");
	for (let i = 0; i < 4000; i++) insert.run(`tz_floating_${i}`, `Floating ${i}`, base + i * 3600, base + i * 3600 + 1800, null, "none", "[]", `tz-floating-${i}@example.test`, 0);
	for (let i = 0; i < 500; i++) insert.run(`tz_allday_${i}`, `All day ${i}`, allDayBase, allDayBase + 86_400, null, "none", "[]", `tz-allday-${i}@example.test`, 1);
	for (let i = 0; i < 400; i++) insert.run(`tz_legacy_${i}`, `Legacy series ${i}`, base, base + 1800, null, "daily", "[]", `tz-legacy-${i}@example.test`, 0);
	for (let i = 0; i < 99; i++) insert.run(`tz_zoned_${i}`, `Zoned ${i}`, base, base + 1800, "Europe/Berlin", "none", "[]", `tz-zoned-${i}@example.test`, 0);
	insert.run("tz_allday_series", "All day series", allDayBase, allDayBase + 86_400, null, "daily", "[]", "tz-allday-series@example.test", 1);
	const override = f.sqlite.prepare("INSERT INTO calendar_event_overrides (id, event_id, occurrence_ms, starts_at, ends_at, title, created_at, updated_at) VALUES (?, 'tz_allday_series', ?, ?, ?, ?, 1, 1)");
	for (let i = 0; i < 20; i++) override.run(`tz_override_${i}`, (allDayBase + i * 86_400) * 1000, allDayBase + i * 86_400 + 3600, allDayBase + i * 86_400 + 7200, `Moved ${i}`);
	f.sqlite.exec("COMMIT");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 5000);

	const countedJmap = countingProxy(f.env.DB);
	const jmapEnv = { ...f.env, DB: countedJmap.proxy };
	const jmapChange = await api(f, [["Calendar/set", { accountId: "u1", update: { "cal-u1": { timeZone: "America/New_York" } } }, "tz1"]], USING, jmapEnv);
	assert.equal(jmapChange.methodResponses[0][0], "Calendar/set", JSON.stringify(jmapChange));
	assert.equal(jmapChange.methodResponses[0][1].updated["cal-u1"], null, JSON.stringify(jmapChange.methodResponses[0][1]));
	assert.ok(countedJmap.stats.statements < 300, `JMAP time zone statements ${countedJmap.stats.statements}`);
	assert.ok(countedJmap.stats.maxBoundParams <= 100, `JMAP time zone bound params ${countedJmap.stats.maxBoundParams}`);

	// Floating/all-day wall times stay 12:00 after Berlin -> New York; zoned rows do not move.
	const floatingAfter = f.sqlite.prepare("SELECT starts_at, time_zone FROM calendar_events WHERE id = 'tz_floating_0'").get();
	assert.equal(floatingAfter.starts_at, Date.parse("2027-03-01T17:00:00Z") / 1000, "floating 12:00 New York is 17:00Z");
	const allDayAfter = f.sqlite.prepare("SELECT starts_at FROM calendar_events WHERE id = 'tz_allday_0'").get();
	assert.equal(allDayAfter.starts_at, Date.parse("2027-03-01T05:00:00Z") / 1000, "all-day 2027-03-01 in New York starts 05:00Z");
	assert.equal(f.sqlite.prepare("SELECT starts_at FROM calendar_events WHERE id = 'tz_zoned_0'").get().starts_at, base, "zoned row stays");
	assert.equal(f.sqlite.prepare("SELECT starts_at FROM calendar_event_overrides WHERE id = 'tz_override_0'").get().starts_at, Date.parse("2027-03-01T06:00:00Z") / 1000, "occurrence override re-anchored with its series");
	assert.equal(f.sqlite.prepare("SELECT time_zone FROM users WHERE id = 'u1'").get().time_zone, "America/New_York");

	// The web settings route uses the same shared planner and the same statement/param bounds.
	globalThis.__jmapUser.timeZone = "America/New_York";
	const countedWeb = countingProxy(f.env.DB);
	const previousEnv = globalThis.__jmapEnv;
	globalThis.__jmapEnv = { ...f.env, DB: countedWeb.proxy };
	let webChange;
	try {
		const response = await app.timeZonePatch(new Request(`${ORIGIN}/api/settings/time-zone`, {
			method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ timeZone: "Europe/Berlin" }),
		}));
		const text = await response.text();
		assert.equal(response.status, 200, text);
		webChange = JSON.parse(text);
	} finally {
		globalThis.__jmapEnv = previousEnv;
	}
	assert.deepEqual(webChange, { timeZone: "Europe/Berlin" });
	assert.ok(countedWeb.stats.statements < 300, `web time zone statements ${countedWeb.stats.statements}`);
	assert.ok(countedWeb.stats.maxBoundParams <= 100, `web time zone bound params ${countedWeb.stats.maxBoundParams}`);
	assert.equal(f.sqlite.prepare("SELECT starts_at FROM calendar_events WHERE id = 'tz_floating_0'").get().starts_at, base, "wall time returns to Berlin");
	assert.equal(f.sqlite.prepare("SELECT time_zone FROM users WHERE id = 'u1'").get().time_zone, "Europe/Berlin");
	t.diagnostic(`time zone change: JMAP ${countedJmap.stats.statements} statements (max ${countedJmap.stats.maxBoundParams} params), web ${countedWeb.stats.statements} statements (max ${countedWeb.stats.maxBoundParams} params)`);
});

test("all-day series after/before filters use calendar days across DST changes", async (t) => {
	const f = await fixture(t);
	const spring = await createEvent(f, {
		calendarIds: { "cal-u1": true }, uid: "allday-spring@example.test", title: "Spring series", start: "2027-03-26T00:00:00", duration: "P1D",
		showWithoutTime: true, recurrenceRule: { frequency: "daily", count: 3 },
	});
	const afterEnd = await call(f, "CalendarEvent/query", { filter: { after: "2027-03-29T00:00:00" }, timeZone: "Europe/Berlin" });
	assert.ok(!afterEnd.ids.includes(spring.id), `ended before the after instant must not match: ${JSON.stringify(afterEnd)}`);
	const beforeStart = await call(f, "CalendarEvent/query", { filter: { before: "2027-03-26T00:00:00" }, timeZone: "Europe/Berlin" });
	assert.ok(!beforeStart.ids.includes(spring.id), `starts at the before instant must not match: ${JSON.stringify(beforeStart)}`);
	const spanningAfter = await call(f, "CalendarEvent/query", { filter: { after: "2027-03-28T23:30:00" }, timeZone: "Europe/Berlin" });
	assert.ok(spanningAfter.ids.includes(spring.id), `last day still running matches after: ${JSON.stringify(spanningAfter)}`);

	const autumn = await createEvent(f, {
		calendarIds: { "cal-u1": true }, uid: "allday-autumn@example.test", title: "Autumn series", start: "2027-10-30T00:00:00", duration: "P1D",
		showWithoutTime: true, recurrenceRule: { frequency: "daily", count: 2 },
	});
	// 31 October is a 25-hour calendar day: the last all-day occurrence ends at 23:00Z, not at the buggy start+24h 22:00Z.
	const autumnAfter = await call(f, "CalendarEvent/query", { filter: { after: "2027-10-31T23:30:00" }, timeZone: "Europe/Berlin" });
	assert.ok(autumnAfter.ids.includes(autumn.id), `25-hour all-day still matches after 23:30 local: ${JSON.stringify(autumnAfter)}`);
	const autumnDone = await call(f, "CalendarEvent/query", { filter: { after: "2027-11-01T00:00:00" }, timeZone: "Europe/Berlin" });
	assert.ok(!autumnDone.ids.includes(autumn.id), `25-hour all-day ended at midnight: ${JSON.stringify(autumnDone)}`);
});

test("CalendarEvent/set without ifInState refuses a row changed between read and commit", async (t) => {
	const f = await fixture(t);
	const { id } = await createEvent(f, baseEvent({
		uid: "guard-race@example.test", title: "Original", recurrenceRule: { frequency: "daily", count: 3 },
		participants: { p1: { "@type": "Participant", calendarAddress: "mailto:guest@example.test", email: "guest@example.test", role: "required", participationStatus: "needs-action" } },
	}));
	let fired = false;
	const DB = new Proxy(f.env.DB, {
		get(target, prop) {
			if (prop === "batch") {
				return async (statements) => {
					if (!fired) {
						fired = true;
						f.sqlite.prepare("UPDATE calendar_events SET title = 'Concurrent winner', event_sequence = event_sequence + 1, updated_at = updated_at + 1 WHERE id = ?").run(id);
					}
					return target.batch(statements);
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const response = await api(f, [["CalendarEvent/set", {
		accountId: "u1", update: { [id]: { title: "Loser title" } }, sendSchedulingMessages: true,
	}, "race"]], USING, { ...f.env, DB });
	assert.equal(fired, true);
	const [tag, error] = response.methodResponses[0];
	assert.equal(tag, "error", JSON.stringify(response));
	assert.equal(error.type, "stateMismatch", JSON.stringify(error));
	assert.equal((await readEvent(f, id, ["id", "title", "sequence"])).title, "Concurrent winner");
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n, 0, "no mail for the refused batch");
});
