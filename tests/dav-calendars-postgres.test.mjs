import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-dav-calendars-postgres-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
process.env.MAILFLARE_DB_DIALECT = "postgres";

await build({
	stdin: {
		contents: `
			export { openExternalDatabase } from "./src/db/external.ts";
			export { resolveDatabaseConfig } from "./src/db/dialect.ts";
			export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
			export { applyPluginMigrations } from "./src/lib/plugins/migrations.ts";
			export { handleDavRequest } from "./src/lib/dav/handler.ts";
			export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
			export { generateAppPassword } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
		`,
		resolveDir: root,
		sourcefile: "dav-calendars-postgres-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	plugins: [{
		name: "dav-calendars-postgres-mocks",
		setup(builder) {
			const mocks = {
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
			};
			builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js", resolveDir: root }));
		},
	}],
});
const app = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const ORIGIN = "https://mail.example.test";
const eventBody = (uid, summary) => [
	"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
	"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261101T000000Z", "DTSTART:20300107T100000Z", "DTEND:20300107T110000Z", `SUMMARY:${summary}`, "END:VEVENT", "END:VCALENDAR",
].join("\r\n") + "\r\n";

test("PostgreSQL accepts a DAV PUT whose UID does not end in @mailflare", { timeout: 120_000 }, async (t) => {
	const config = app.resolveDatabaseConfig({ DATABASE_URL: "pglite://memory" });
	const DB = app.openExternalDatabase(config, true);
	t.after(() => DB.sqlExecutor.close?.());
	const env = { DB };
	globalThis.__davEnv = env;
	globalThis.__davActivities = [];
	app.clearApiKeyVerificationCache();
	app.clearDavEnabledCache();
	t.after(() => { delete globalThis.__davEnv; delete globalThis.__davActivities; app.clearApiKeyVerificationCache(); app.clearDavEnabledCache(); });
	await app.applyPendingMigrations(DB);
	await app.applyPluginMigrations(DB, "postgres", { only: "app-calendar", includeDisabled: true });
	const seed = async (sql, ...params) => {
		const statement = DB.prepare(sql);
		await (params.length ? statement.bind(...params) : statement).run();
	};
	await seed("INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", "u1", "one@example.test", "h", "One", "user", 1, "Europe/Berlin", 1);
	await seed("UPDATE app_settings SET dav_enabled = true, dav_contacts_enabled = true WHERE id = 'default'");
	const key = await app.generateAppPassword();
	await seed("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", "k1", "u1", "phone", key.prefix, key.hash, key.sha256, "app", '["dav"]', 1);
	const basic = `Basic ${Buffer.from(`one@example.test:${key.fullKey}`).toString("base64")}`;
	const put = await app.handleDavRequest(new Request(`${ORIGIN}/dav/calendars/u1/default/plain.ics`, {
		method: "PUT",
		body: eventBody("plain@example.test", "Plain"),
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
	}), env);
	assert.equal(put.status, 201, await put.text());
	const get = await app.handleDavRequest(new Request(`${ORIGIN}/dav/calendars/u1/default/plain.ics`, {
		headers: { Authorization: basic },
	}), env);
	assert.equal(get.status, 200);
	assert.match(await get.text(), /UID:plain@example\.test/);
});
