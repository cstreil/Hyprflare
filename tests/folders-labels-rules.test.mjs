import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__rulesEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__rulesUser ?? null} export async function requireUser(){ if(!globalThis.__rulesUser) throw new Error('Unauthorized'); return globalThis.__rulesUser }",
	"@/lib/auth/webauthn/authorize": "export async function authorizeSecurityChange(){return false}",
};

const { app, newDatabase } = await loadApp("folders-labels-rules", `
	export * as rules from "./src/app/api/routing-rules/route.ts";
	export * as rule from "./src/app/api/routing-rules/[id]/route.ts";
	export * as folders from "./extensions/plugin-app-email/src/routes/folders/route.ts";
	export * as folder from "./extensions/plugin-app-email/src/routes/folders/[id]/route.ts";
	export * as labels from "./extensions/plugin-app-email/src/routes/labels/route.ts";
	export * as label from "./extensions/plugin-app-email/src/routes/labels/[id]/route.ts";
	export { resolveInboxRuleDestination, resolveRuleTarget } from "./src/lib/email/routing.ts";
	export { setMessageLabels, labelsForMessages } from "./src/lib/labels/service.ts";
	export { placeOf } from "./src/lib/messages/place.ts";
`, { mocks });

const seed = (permission = "full_access") => `${sharedMailboxSeed(permission)}
	INSERT INTO folders (id, user_id, mailbox_id, name, parent_id, created_at) VALUES
		('f1', 'admin', 'mb-team', 'Projekte', NULL, 1),
		('f2', 'admin', 'mb-team', 'Archiv', NULL, 2);
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
		('l1', 'admin', 'mb-team', 'Kunden', '#2563eb', 'kunden', 0, 1),
		('l2', 'admin', 'mb-team', 'Wichtig', '#dc2626', 'wichtig', 1, 2);
`;

const users = {
	admin: { id: "admin", email: "admin@example.com", role: "admin" },
	delegate: { id: "delegate", email: "delegate@example.com", role: "user" },
	author: { id: "author", email: "author@example.com", role: "user" },
};

async function setup(t, { permission = "full_access", user = "admin" } = {}) {
	const fixture = await newDatabase(t, seed(permission));
	fixture.env.MAILFLARE_RUNTIME = "node";
	fixture.env.CF_TOKEN = "test-secret";
	globalThis.__rulesEnv = fixture.env;
	globalThis.__rulesUser = users[user];
	t.after(() => {
		delete globalThis.__rulesEnv;
		delete globalThis.__rulesUser;
	});
	return fixture;
}

const ctx = (id) => ({ params: Promise.resolve({ id }) });
const req = (path, method = "GET", body) => new Request(`https://mail.test${path}`, {
	method,
	headers: { "Content-Type": "application/json" },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const send = async (handler, method, path, body, id) => {
	const response = await handler[method](req(path, method, body), ctx(id ?? "none"));
	return { status: response.status, body: await response.json().catch(() => null) };
};

const baseRule = { mailboxId: "mb-team", matchField: "email", matchOperator: "contains", matchValue: "a@example.net", priority: 10 };

test("rules accept folderId and labelIds together, keep old destination form, and reject unknown targets", async (t) => {
	const { sqlite } = await setup(t);
	const created = await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, folderId: "f1", labelIds: ["l1", "l2"] });
	assert.equal(created.status, 200);
	assert.equal(created.body.folderId, "f1");
	assert.deepEqual(created.body.labelIds, ["l1", "l2"]);
	assert.equal(sqlite.prepare("SELECT folder_id, label_ids, action FROM routing_rules WHERE id = ?").get(created.body.id).label_ids, '["l1","l2"]');
	const legacy = await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, destination: "folder:f2", labelId: "l1" });
	assert.equal(legacy.status, 200);
	assert.equal(legacy.body.folderId, "f2");
	assert.deepEqual(legacy.body.labelIds, ["l1"]);
	const labelOnly = await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, labelIds: ["l2"] });
	assert.equal(labelOnly.status, 200);
	assert.equal(labelOnly.body.folderId, null);
	assert.deepEqual(labelOnly.body.labelIds, ["l2"]);
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", { ...baseRule })).status, 400);
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, folderId: "missing" })).status, 404);
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, labelIds: ["missing"] })).status, 404);

	const listed = await send(app.rules, "GET", "/api/routing-rules?mailboxId=mb-team");
	assert.equal(listed.status, 200);
	assert.deepEqual(listed.body.rules.find((item) => item.id === created.body.id).labelIds, ["l1", "l2"]);

	const patched = await send(app.rule, "PATCH", `/api/routing-rules/${labelOnly.body.id}`, { ...baseRule, folderId: "f1", labelIds: ["l1"] }, labelOnly.body.id);
	assert.equal(patched.status, 200);
	assert.deepEqual(patched.body.labelIds, ["l1"]);
	assert.equal(patched.body.folderId, "f1");
	const spam = await send(app.rule, "PATCH", `/api/routing-rules/${labelOnly.body.id}`, { ...baseRule, destination: "spam", labelIds: ["l1"] }, labelOnly.body.id);
	assert.equal(spam.status, 200);
	assert.deepEqual(spam.body.labelIds, []);
});

test("rules API needs full access on a shared mailbox; read-only and send-on-behalf are refused", async (t) => {
	const readOnly = await setup(t, { permission: "read_only", user: "delegate" });
	assert.equal((await send(app.rules, "GET", "/api/routing-rules?mailboxId=mb-team")).status, 404);
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, folderId: "f1" })).status, 404);
	assert.equal(readOnly.sqlite.prepare("SELECT count(*) AS n FROM routing_rules").get().n, 0);
	await setup(t, { permission: "send_on_behalf", user: "author" });
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, folderId: "f1" })).status, 404);
	const full = await setup(t, { permission: "full_access", user: "delegate" });
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, folderId: "f1", labelIds: ["l1"] })).status, 200);
	assert.equal(full.sqlite.prepare("SELECT count(*) AS n FROM routing_rules").get().n, 1);
});

test("spam and trash rules win over higher-priority folder rules, and folder plus labels apply together", async (t) => {
	const { db, sqlite } = await setup(t);
	sqlite.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, folder_id, label_ids, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at) VALUES
			('store', 'admin', 'domain-1', 'mailbox', 'mb-team', 'f1', '["l1","l2"]', 'a@example.net', 'email', 'contains', 'a@example.net', 'store', 1, 1000, 1);
	`);
	const input = { mailboxId: "mb-team", toAddress: "team@example.com", fromAddress: "a@example.net", subject: "Hi" };
	assert.deepEqual(await app.resolveInboxRuleDestination(db, input), { status: "received", folderId: "f1", labelIds: ["l1", "l2"] });
	sqlite.exec(`INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, folder_id, label_ids, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at) VALUES ('trash', 'admin', 'domain-1', 'mailbox', 'mb-team', NULL, '[]', 'a@example.net', 'email', 'contains', 'a@example.net', 'trash', 1, 1, 2);`);
	assert.deepEqual(await app.resolveInboxRuleDestination(db, input), { status: "trash", folderId: null, labelIds: [] });
	sqlite.exec("UPDATE routing_rules SET action = 'spam' WHERE id = 'trash'");
	assert.equal((await app.resolveInboxRuleDestination(db, input)).status, "spam");
	sqlite.exec("DELETE FROM routing_rules WHERE id = 'trash'");
	const destination = await app.resolveInboxRuleDestination(db, input);
	sqlite.exec(`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, created_at) VALUES ('fresh', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'Hi', '${destination.status}', '${destination.folderId}', 1)`);
	await app.setMessageLabels(db, ["fresh"], { add: destination.labelIds, remove: [] });
	assert.deepEqual((await app.labelsForMessages(db, ["fresh"])).get("fresh").map((item) => item.id).sort(), ["l1", "l2"]);
	assert.deepEqual(app.placeOf(sqlite.prepare("SELECT status, folder_id AS folderId FROM messages WHERE id = 'fresh'").get()), { kind: "folder", folderId: "f1" });
});

test("deleting a folder or label keeps rules honest: remaining targets stay, empty store rules switch off", async (t) => {
	const { sqlite } = await setup(t);
	const both = await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, folderId: "f1", labelIds: ["l1", "l2"] });
	const labelOnly = await send(app.rules, "POST", "/api/routing-rules", { ...baseRule, matchValue: "b@example.net", labelIds: ["l1"] });
	const folderDeleted = await send(app.folder, "DELETE", "/api/folders/f1", { mailTo: "archive" }, "f1");
	assert.equal(folderDeleted.status, 200);
	assert.equal(folderDeleted.body.rules, 1);
	assert.equal(folderDeleted.body.disabled, 0);
	assert.deepEqual({ ...sqlite.prepare("SELECT folder_id, enabled, label_ids FROM routing_rules WHERE id = ?").get(both.body.id) }, { folder_id: null, enabled: 1, label_ids: '["l1","l2"]' });

	const labelOne = await send(app.label, "DELETE", "/api/labels/l1", undefined, "l1");
	assert.equal(labelOne.status, 200);
	assert.equal(labelOne.body.rules, 2);
	assert.equal(labelOne.body.disabled, 1);
	assert.deepEqual({ ...sqlite.prepare("SELECT enabled, label_ids FROM routing_rules WHERE id = ?").get(labelOnly.body.id) }, { enabled: 0, label_ids: "[]" });
	assert.deepEqual({ ...sqlite.prepare("SELECT enabled, label_ids FROM routing_rules WHERE id = ?").get(both.body.id) }, { enabled: 1, label_ids: '["l2"]' });
	const labelTwo = await send(app.label, "DELETE", "/api/labels/l2", undefined, "l2");
	assert.equal(labelTwo.body.disabled, 1);
	assert.equal(sqlite.prepare("SELECT enabled FROM routing_rules WHERE id = ?").get(both.body.id).enabled, 0);
});
