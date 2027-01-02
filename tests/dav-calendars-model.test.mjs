import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("dav-calendars-model", `
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { createCalendar, listCalendars, moveCalendarEvents } from "./src/lib/calendar/calendars.ts";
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
const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'one@example.test', 'h', 'One', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'two@example.test', 'h', 'Two', 'user', 1, 'Europe/Berlin', 1);
	UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default';
`;

async function fixture(t) {
	app.clearApiKeyVerificationCache();
	app.clearDavEnabledCache();
	globalThis.__davActivities = [];
	const created = await newDatabase(t, "");
	for (const name of MIGRATIONS) for (const statement of pluginStatements(name)) created.sqlite.exec(statement);
	created.sqlite.exec(SEED);
	created.env.BUCKET = memoryBucket();
	created.env.DAV_SYNC_PAGE_SIZE = 3;
	globalThis.__davEnv = created.env;
	t.after(() => { delete globalThis.__davEnv; delete globalThis.__davActivities; app.clearApiKeyVerificationCache(); app.clearDavEnabledCache(); });
	const key = await app.generateAppPassword();
	created.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(key.prefix, key.hash, key.sha256);
	created.basic = `Basic ${Buffer.from(`one@example.test:${key.fullKey}`).toString("base64")}`;
	return created;
}

const call = (f, method, path, { body, headers = {} } = {}) =>
	app.handleDavRequest(new Request(`${ORIGIN}${path}`, { method, body, headers: { Authorization: f.basic, ...headers } }), f.env);
const propfind = (f, path, props, depth) => call(f, "PROPFIND", path, {
	body: `<?xml version="1.0"?><A:propfind xmlns:A="DAV:"><A:prop>${props}</A:prop></A:propfind>`,
	headers: { Depth: depth, "Content-Type": "application/xml" },
});
const report = (f, path, body) => call(f, "REPORT", path, {
	body: `<?xml version="1.0"?>${body}`,
	headers: { Depth: "0", "Content-Type": "application/xml" },
});
const sync = (f, path, token) => report(f, path, `<A:sync-collection xmlns:A="DAV:"><A:sync-token>${token}</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`);
const putEvent = (f, path, body, headers = {}) => call(f, "PUT", path, { body, headers: { "Content-Type": "text/calendar; charset=utf-8", ...headers } });
const syncToken = (text) => text.match(/<D:sync-token>([^<]*)<\/D:sync-token>/)?.[1];
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const eventBody = (uid, summary, extra = []) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", `SUMMARY:${summary}`, ...extra, "END:VEVENT", "END:VCALENDAR");
const pathOf = (slug) => `/dav/calendars/u1/${slug}/`;

function responsesOf(text) {
	return [...text.matchAll(/<D:response>([\s\S]*?)<\/D:response>/g)].map(([, chunk]) => {
		const href = chunk.match(/<D:href>([^<]*)<\/D:href>/)?.[1] ?? "";
		const status = Number(chunk.match(/<D:status>HTTP\/1\.1 (\d+)/)?.[1] ?? 200);
		const etag = chunk.match(/<D:getetag>&quot;([^&]*)&quot;<\/D:getetag>/)?.[1] ?? null;
		return { href, status, etag: etag === null ? null : `"${etag}"` };
	});
}

async function listing(f, path) {
	const res = await propfind(f, path, "<A:getetag/>", "1");
	assert.equal(res.status, 207);
	const state = new Map();
	for (const entry of responsesOf(await res.text())) {
		if (entry.href === path || !entry.href.startsWith(path)) continue;
		assert.ok(entry.etag, `listing entry ${entry.href} has an ETag`);
		state.set(entry.href, entry.etag);
	}
	return state;
}

async function homeSlugs(f) {
	const res = await propfind(f, "/dav/calendars/u1/", "<A:resourcetype/>", "1");
	assert.equal(res.status, 207);
	const slugs = new Set();
	for (const entry of responsesOf(await res.text())) {
		const match = entry.href.match(/^\/dav\/calendars\/u1\/([^/]+)\/$/);
		if (match) slugs.add(match[1]);
	}
	return slugs;
}

function sortedPairs(map) {
	return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function deviceState() {
	return { tokens: new Map(), states: new Map(), paths: new Map() };
}

async function syncCalendar(f, device, slug) {
	const path = device.paths.get(slug) ?? pathOf(slug);
	const state = device.states.get(slug) ?? new Map();
	let cursor = device.tokens.get(slug) ?? "";
	const roundLive = new Set();
	const roundGone = new Set();
	for (let pageNo = 0; pageNo < 100; pageNo += 1) {
		const res = await sync(f, path, cursor);
		if (res.status === 404) {
			device.tokens.delete(slug);
			device.states.delete(slug);
			device.paths.delete(slug);
			return false;
		}
		assert.equal(res.status, 207);
		const text = await res.text();
		const entries = responsesOf(text).filter((entry) => entry.href !== path);
		const seen = new Set();
		let seenPresent = false;
		for (const entry of entries) {
			assert.ok(!seen.has(entry.href), `${slug}: href ${entry.href} appears twice in one sync page`);
			seen.add(entry.href);
			if (entry.status === 200) {
				seenPresent = true;
				assert.ok(entry.etag, `${slug}: live ${entry.href} has an ETag`);
				roundLive.add(entry.href);
				state.set(entry.href, entry.etag);
			} else if (entry.status === 404) {
				assert.ok(!seenPresent, `${slug}: 404 ${entry.href} must come before live entries`);
				roundGone.add(entry.href);
				state.delete(entry.href);
			} else {
				assert.fail(`${slug}: unexpected sync status ${entry.status} for ${entry.href}`);
			}
		}
		cursor = syncToken(text);
		assert.ok(cursor, "sync response has a token");
		device.tokens.set(slug, cursor);
		device.paths.set(slug, path);
		device.states.set(slug, state);
		if (!text.includes("HTTP/1.1 507")) break;
	}
	for (const href of roundLive) assert.ok(!roundGone.has(href), `${slug}: ${href} reported both live and gone in one sync round`);
	return true;
}

async function syncDevice(f, device) {
	const calendars = await app.listCalendars(f.db, "u1");
	const slugs = new Set(calendars.map((calendar) => calendar.slug));
	for (const slug of [...device.tokens.keys()]) {
		if (slugs.has(slug)) continue;
		const res = await sync(f, device.paths.get(slug) ?? pathOf(slug), device.tokens.get(slug));
		assert.equal(res.status, 404, `deleted calendar ${slug} answers 404`);
		device.tokens.delete(slug);
		device.states.delete(slug);
		device.paths.delete(slug);
	}
	for (const calendar of calendars) await syncCalendar(f, device, calendar.slug);
	assert.deepEqual(new Set(device.states.keys()), slugs);
	assert.deepEqual(await homeSlugs(f), slugs);
	for (const calendar of calendars) {
		const path = pathOf(calendar.slug);
		const state = device.states.get(calendar.slug);
		assert.deepEqual(sortedPairs(state), sortedPairs(await listing(f, path)), `device state equals server listing for ${calendar.slug}`);
		for (const [href, etag] of state) {
			const got = await call(f, "GET", href);
			assert.equal(got.status, 200, `GET ${href}`);
			assert.equal(got.headers.get("ETag"), etag, `GET ${href} matches sync state`);
		}
	}
}

function prng(seed) {
	let value = seed >>> 0;
	return () => {
		value = (value + 0x6d2b79f5) >>> 0;
		let t = Math.imul(value ^ (value >>> 15), 1 | value);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const COLOR_LINES = ["COLOR:crimson", "COLOR:darkseagreen", "COLOR:tomato", "COLOR:#123456"];

async function runSeed(t, seed) {
	const f = await fixture(t);
	await app.createCalendar(f.db, "u1", { name: "Work", color: "#ff9500" });
	await app.createCalendar(f.db, "u1", { name: "Home", color: "#34c759" });
	const devices = [deviceState(), deviceState()];
	for (const device of devices) await syncDevice(f, device);

	const random = prng(seed);
	const pick = (items) => items[Math.floor(random() * items.length)];
	let counter = 0;
	const names = [];
	const nextName = () => {
		counter += 1;
		const name = `e${seed}-${counter}.ics`;
		names.push(name);
		return name;
	};
	const nextUid = () => `uid-${seed}-${counter}@test`;
	const addEvent = async (calendar, summary) => {
		const name = nextName();
		const color = random() < 0.45 ? [pick(COLOR_LINES)] : [];
		const uid = nextUid();
		const res = await putEvent(f, `${pathOf(calendar.slug)}${name}`, eventBody(uid, summary, color));
		assert.equal(res.status, 201, "create event");
		return name;
	};
	const currentEvents = async () => {
		const calendars = await app.listCalendars(f.db, "u1");
		const events = [];
		for (const calendar of calendars) {
			for (const href of (await listing(f, pathOf(calendar.slug))).keys()) {
				events.push({ calendar, href, name: href.slice(pathOf(calendar.slug).length) });
			}
		}
		return events;
	};
	const otherCalendar = (calendars, calendar) => calendars.filter((item) => item.slug !== calendar.slug);

	const operations = [
		async () => {
			const calendars = await app.listCalendars(f.db, "u1");
			await addEvent(pick(calendars), `Created ${counter}`);
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			const event = events.length ? pick(events) : null;
			if (!event) { await addEvent(pick(calendars), "Seed event"); return; }
			const got = await call(f, "GET", event.href);
			assert.equal(got.status, 200);
			const etag = got.headers.get("ETag");
			const edited = (await got.text()).replace(/\r\nSUMMARY:[^\r\n]*/, `\r\nSUMMARY:Edited ${counter}`);
			const res = await putEvent(f, event.href, edited, { "If-Match": etag });
			assert.equal(res.status, 204, "edit event");
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			if (!events.length) { await addEvent(pick(calendars), "Seed event"); return; }
			const event = pick(events);
			const target = pick(calendars);
			const name = nextName();
			const res = await call(f, "MOVE", event.href, { headers: { Destination: `${ORIGIN}${pathOf(target.slug)}${name}` } });
			assert.equal(res.status, 201, "MOVE rename");
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			if (!events.length) { await addEvent(pick(calendars), "Seed event"); return; }
			const event = pick(events);
			const targets = otherCalendar(calendars, event.calendar);
			if (!targets.length) return;
			const target = pick(targets);
			const res = await call(f, "MOVE", event.href, { headers: { Destination: `${ORIGIN}${pathOf(target.slug)}${event.name}` } });
			assert.equal(res.status, 201, "MOVE same name to another calendar");
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			if (!events.length) { await addEvent(pick(calendars), "Seed event"); return; }
			const event = pick(events);
			const targets = otherCalendar(calendars, event.calendar);
			if (!targets.length) return;
			const target = pick(targets);
			const body = await (await call(f, "GET", event.href)).text();
			const name = nextName();
			assert.equal((await putEvent(f, `${pathOf(target.slug)}${name}`, body)).status, 201, "PUT moves to the new calendar");
			assert.equal((await call(f, "DELETE", event.href)).status, 404, "DELETE of the old URL after the move is 404");
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			if (!events.length) { await addEvent(pick(calendars), "Seed event"); return; }
			const event = pick(events);
			const targets = otherCalendar(calendars, event.calendar);
			if (!targets.length) return;
			const target = pick(targets);
			const body = await (await call(f, "GET", event.href)).text();
			const name = nextName();
			assert.equal((await call(f, "DELETE", event.href)).status, 204, "DELETE first");
			assert.equal((await putEvent(f, `${pathOf(target.slug)}${name}`, body)).status, 201, "PUT after DELETE");
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			if (!events.length) { await addEvent(pick(calendars), "Seed event"); return; }
			const event = pick(events);
			const targets = otherCalendar(calendars, event.calendar);
			if (!targets.length) return;
			const target = pick(targets);
			const body = await (await call(f, "GET", event.href)).text();
			assert.equal((await putEvent(f, `${pathOf(target.slug)}${event.name}`, body)).status, 204, "same UID and name PUT moves the event");
		},
		async () => {
			const events = await currentEvents();
			const calendars = await app.listCalendars(f.db, "u1");
			if (!events.length) { await addEvent(pick(calendars), "Seed event"); return; }
			const event = pick(events);
			assert.equal((await call(f, "DELETE", event.href)).status, 204, "DELETE event");
		},
		async () => {
			counter += 1;
			const slug = `m-${seed}-${counter}`;
			const res = await call(f, "MKCALENDAR", `/dav/calendars/u1/${slug}/`, {
				headers: { "Content-Type": "application/xml" },
				body: `<?xml version="1.0"?><C:mkcalendar xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:set><D:prop><D:displayname>Extra ${counter}</D:displayname></D:prop></D:set></C:mkcalendar>`,
			});
			assert.equal(res.status, 201, "create calendar");
		},
		async () => {
			const calendars = await app.listCalendars(f.db, "u1");
			const calendar = pick(calendars);
			const res = await call(f, "PROPPATCH", pathOf(calendar.slug), {
				headers: { "Content-Type": "application/xml" },
				body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:I="http://apple.com/ns/ical/"><D:set><D:prop><D:displayname>Renamed ${counter}</D:displayname><I:calendar-color>${pick(["#336699", "#aa3355", "darkseagreen"])}</I:calendar-color><C:calendar-description>Model ${counter}</C:calendar-description></D:prop></D:set></D:propertyupdate>`,
			});
			assert.equal(res.status, 207, "rename calendar");
		},
		async () => {
			const calendars = await app.listCalendars(f.db, "u1");
			const further = calendars.filter((calendar) => calendar.slug !== "default");
			if (!further.length) return;
			const calendar = pick(further);
			const res = await call(f, "DELETE", pathOf(calendar.slug));
			assert.equal(res.status, 204, "delete calendar");
		},
		async () => {
			const calendars = await app.listCalendars(f.db, "u1");
			const events = await currentEvents();
			const withEvents = calendars.filter((calendar) => events.some((event) => event.calendar.slug === calendar.slug));
			const source = withEvents.length ? pick(withEvents) : pick(calendars);
			const targets = otherCalendar(calendars, source);
			if (!targets.length) return;
			const target = pick(targets);
			const moved = await app.moveCalendarEvents(f.db, "u1", source.id, target.id);
			assert.equal(moved.ok, true, "web bulk move");
		},
	];

	const schedule = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 2, 8, 10];
	for (let i = schedule.length - 1; i > 0; i -= 1) {
		const j = Math.floor(random() * (i + 1));
		[schedule[i], schedule[j]] = [schedule[j], schedule[i]];
	}
	for (const step of schedule) {
		await operations[step]();
		const device = pick(devices);
		await syncDevice(f, device);
		if (random() < 0.25) await syncDevice(f, devices.find((item) => item !== device));
	}
	for (const device of devices) await syncDevice(f, device);
	const finalCalendars = await app.listCalendars(f.db, "u1");
	assert.deepEqual(new Set(finalCalendars.map((calendar) => calendar.slug)), await homeSlugs(f));
}

const SEED_COUNT = Number(process.env.DAV_MODEL_SEEDS ?? 6) || 6;
const SEED_BASE = Number(process.env.DAV_MODEL_SEED_BASE ?? 101) || 101;
for (let index = 0; index < SEED_COUNT; index += 1) {
	const seed = SEED_BASE + index * 7919;
	test(`two-device randomized model seed ${seed}`, async (t) => {
		await runSeed(t, seed);
	});
}
