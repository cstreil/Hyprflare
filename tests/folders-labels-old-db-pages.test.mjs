import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { app } = await loadApp("folders-labels-old-db-pages", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export * as folders from "./extensions/plugin-app-email/src/routes/folders/route.ts";
	export * as labels from "./extensions/plugin-app-email/src/routes/labels/route.ts";
	export * as rules from "./src/app/api/routing-rules/route.ts";
	export * as domainRules from "./src/app/api/routing-rules/domain/route.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export function getEnv(){ return globalThis.__oldPagesEnv; }",
		"@/lib/auth/cookies": "export async function getCurrentUser(){ return globalThis.__oldPagesUser; } export async function requireUser(){ return globalThis.__oldPagesUser; }",
		"@/lib/api/auth": "export async function requireSessionUser(){ return { user: globalThis.__oldPagesUser, error: null }; }",
	},
});

const { migrations } = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"));
const oldMigrations = migrations.filter((migration) => migration.name !== "0126_folders_labels.sql");

function oldDatabase() {
	const database = new app.SqliteDatabase(":memory:");
	const db = database.db;
	db.pragma("foreign_keys = ON");
	for (const migration of oldMigrations) for (const statement of migration.statements) db.exec(statement);
	db.exec(sharedMailboxSeed("full_access"));
	db.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'admin', 'mb-team', 'Old', '#2563eb', 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, folder_id, enabled, priority, created_at)
			VALUES ('r-old', 'admin', 'domain-1', 'mailbox', 'mb-team', '*', 'email', 'contains', '*', 'store', 'f1', 1, 10, 1),
				('r-dom', 'admin', 'domain-1', 'domain', NULL, 'domainfwd@ext.test', 'email', 'exact', 'domainfwd@ext.test', 'forward', NULL, 1, 20, 2);
	`);
	return database;
}

test("old database: folder/label lists, rule pages and JMAP Mailbox/get fail softly", async (t) => {
	const database = oldDatabase();
	t.after(() => database.db.close());
	const env = { DB: database, MAILFLARE_RUNTIME: "node" };
	const user = { id: "admin", email: "admin@example.test", role: "admin", isPrimaryAdmin: true, canManageDomains: true };
	globalThis.__oldPagesEnv = env;
	globalThis.__oldPagesUser = user;
	t.after(() => {
		delete globalThis.__oldPagesEnv;
		delete globalThis.__oldPagesUser;
	});
	const request = (path, method = "GET", body) => new Request(`https://mail.test${path}`, {
		method,
		headers: { "Content-Type": "application/json", Origin: "https://mail.test" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

	// Mailbox/get answers with roots, system folders and counts; no folder rows are read from the old table.
	const jmapCtx = {
		env, db: app.getDb({ DB: database }), accountId: "admin", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: "admin", user, scopes: ["jmap"], mailboxIds: null },
	};
	const response = await app.processRequest(jmapCtx, { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Mailbox/get", {}, "m"]] });
	assert.equal(response.methodResponses[0][0], "Mailbox/get", JSON.stringify(response));
	const ids = response.methodResponses[0][1].list.map((item) => item.id);
	assert.ok(ids.includes("mb-team"));
	assert.ok(ids.includes("mb-team~inbox"));
	assert.equal(ids.includes("mb-team~f~f1"), false);
	assert.ok(response.methodResponses[0][1].state);

	const folderList = await app.folders.GET(request("/api/folders?mailboxId=mb-team"));
	assert.equal(folderList.status, 200);
	assert.deepEqual(await folderList.json(), { folders: [] });
	const labelList = await app.labels.GET(request("/api/labels?mailboxId=mb-team"));
	assert.equal(labelList.status, 200);
	assert.deepEqual(await labelList.json(), { labels: [] });

	const listed = await app.rules.GET(request("/api/routing-rules?mailboxId=mb-team"));
	assert.equal(listed.status, 200);
	const listedRules = (await listed.json()).rules;
	assert.deepEqual(listedRules.map((item) => ({ id: item.id, labelIds: item.labelIds })), [{ id: "r-old", labelIds: [] }]);

	const domain = await app.domainRules.GET(request("/api/routing-rules/domain?domainId=domain-1"));
	assert.equal(domain.status, 200);
	assert.deepEqual((await domain.json()).rules.map((item) => item.id), ["r-dom"]);
});
