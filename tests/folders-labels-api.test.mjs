import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__foldersEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__foldersUser ?? null} export async function requireUser(){ if(!globalThis.__foldersUser) throw new Error('Unauthorized'); return globalThis.__foldersUser }",
};

const { app, newDatabase } = await loadApp("folders-labels-api", `
	export * as folders from "./extensions/plugin-app-email/src/routes/folders/route.ts";
	export * as folder from "./extensions/plugin-app-email/src/routes/folders/[id]/route.ts";
	export * as labels from "./extensions/plugin-app-email/src/routes/labels/route.ts";
	export * as label from "./extensions/plugin-app-email/src/routes/labels/[id]/route.ts";
	export * as messageLabels from "./extensions/plugin-app-email/src/routes/messages/labels/route.ts";
	export * as actions from "./extensions/plugin-app-email/src/routes/messages/actions/route.ts";
	export * as bulk from "./extensions/plugin-app-email/src/routes/messages/bulk/route.ts";
`, { mocks });

const users = {
	admin: { id: "admin", email: "admin@example.com", role: "admin" },
	delegate: { id: "delegate", email: "delegate@example.com", role: "user" },
	author: { id: "author", email: "author@example.com", role: "user" },
};

const seed = (permission = "full_access") => `${sharedMailboxSeed(permission)}
	INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES
		('other-folder', 'admin', 'mb-admin', 'Elsewhere', '#2563eb', 1);
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
		('other-label', 'admin', 'mb-admin', 'Elsewhere', '#2563eb', 'elsewhere', 0, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, starred, private_draft, folder_id, thread_id, created_at) VALUES
		('inbox-1', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'Hello', 'received', 0, 0, 0, NULL, 't1', 10),
		('sent-1', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'Re', 'sent', 1, 0, 0, NULL, 't1', 9),
		('trash-1', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'Junk', 'trash', 0, 0, 0, NULL, NULL, 8),
		('draft-1', 'author', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'Draft', 'draft', 1, 0, 1, NULL, NULL, 7);
`;

async function setup(t, { permission = "full_access", user = "admin", sql: extra = "" } = {}) {
	const fixture = await newDatabase(t, seed(permission) + extra);
	fixture.env.MAILFLARE_RUNTIME = "node";
	fixture.env.BUCKET = memoryBucket();
	fixture.env.CF_TOKEN = "test-secret";
	globalThis.__foldersEnv = fixture.env;
	globalThis.__foldersUser = users[user];
	t.after(() => {
		delete globalThis.__foldersEnv;
		delete globalThis.__foldersUser;
	});
	return fixture;
}

const context = (id) => ({ params: Promise.resolve({ id }) });
const request = (path, method = "GET", body) => new Request(`https://mail.test${path}`, {
	method,
	headers: { "Content-Type": "application/json" },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const call = async (handler, method, req) => {
	const response = await handler[method](req, context(new URL(req.url).pathname.split("/").at(-1)));
	return { status: response.status, body: await response.json().catch(() => null) };
};
const json = async (handler, method, path, body, id) => {
	const response = await handler[method](request(path, method, body), context(id ?? "none"));
	return { status: response.status, body: await response.json().catch(() => null) };
};

test("folders API validates names, nesting and errors, and reports full folder rows", async (t) => {
	const { app: _, sqlite } = await setup(t);
	const created = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Finanzen", color: "#16a34a" });
	assert.equal(created.status, 200);
	assert.equal(created.body.name, "Finanzen");
	assert.equal(created.body.parentId, null);
	assert.equal(created.body.sortOrder, 0);
	assert.equal(created.body.mailboxId, "mb-team");
	assert.ok(created.body.createdAt);
	const parentId = created.body.id;
	const child = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Steuer", parentId });
	assert.equal(child.status, 200);
	assert.equal(child.body.parentId, parentId);
	assert.equal(child.body.sortOrder, 0);

	const listed = await json(app.folders, "GET", "/api/folders?mailboxId=mb-team");
	assert.equal(listed.status, 200);
	assert.deepEqual(listed.body.folders.map((folder) => [folder.name, folder.parentId]), [["Finanzen", null], ["Steuer", parentId]]);
	assert.deepEqual(Object.keys(listed.body.folders[0]).sort(), ["color", "createdAt", "id", "mailboxId", "name", "parentId", "sortOrder"]);

	const duplicate = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "  steuer ", parentId });
	assert.equal(duplicate.status, 409);
	assert.equal(duplicate.body.code, "name_taken");
	const invalid = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "   " });
	assert.equal(invalid.status, 400);
	assert.equal(invalid.body.code, "name_invalid");
	const missingParent = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "X", parentId: "nope" });
	assert.equal(missingParent.status, 404);
	assert.equal(missingParent.body.code, "not_found");

	const root = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Root" });
	const renamed = await json(app.folder, "PATCH", `/api/folders/${parentId}`, { name: "Finanzen 2026", color: "#dc2626", sortOrder: 4 }, parentId);
	assert.equal(renamed.status, 200);
	assert.equal(renamed.body.name, "Finanzen 2026");
	assert.equal(renamed.body.color, "#dc2626");
	assert.equal(renamed.body.sortOrder, 4);
	const loop = await json(app.folder, "PATCH", `/api/folders/${parentId}`, { parentId: child.body.id }, parentId);
	assert.equal(loop.status, 400);
	assert.equal(loop.body.code, "loop");
	await json(app.folder, "PATCH", `/api/folders/${child.body.id}`, { parentId: root.body.id }, child.body.id);
	const movedBack = await json(app.folder, "PATCH", `/api/folders/${child.body.id}`, { parentId }, child.body.id);
	assert.equal(movedBack.status, 200);
	assert.equal(movedBack.body.parentId, parentId);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders WHERE mailbox_id = 'mb-team'").get().n, 3);
});

test("deleting a folder moves its subtree mail to archive or trash and tells about affected rules", async (t) => {
	const { sqlite } = await setup(t);
	const root = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Projekte" });
	const child = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Alpha", parentId: root.body.id });
	sqlite.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, created_at) VALUES
			('f1', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'One', 'received', '${root.body.id}', 1),
			('f2', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'Two', 'sent', '${child.body.id}', 2);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, label_ids, action, priority, created_at)
		VALUES ('rule-folder', 'admin', 'domain-1', 'mailbox', 'Folder rule', 1, 'a@example.net', 'email', 'contains', 'a@example.net', 'mb-team', '${child.body.id}', '[]', 'store', 1, 1);
	`);
	const invalid = await json(app.folder, "DELETE", `/api/folders/${root.body.id}`, { mailTo: "nowhere" }, root.body.id);
	assert.equal(invalid.status, 400);
	assert.equal(invalid.body.code, "invalid_request");

	const deleted = await json(app.folder, "DELETE", `/api/folders/${root.body.id}`, { mailTo: "trash" }, root.body.id);
	assert.equal(deleted.status, 200);
	assert.deepEqual(deleted.body.deleted.sort(), [root.body.id, child.body.id].sort());
	assert.equal(deleted.body.moved, 2);
	assert.equal(deleted.body.rules, 1);
	assert.equal(deleted.body.disabled, 1);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id IN ('f1','f2') ORDER BY id").all(), [
		{ status: "trash", folder_id: null },
		{ status: "trash", folder_id: null },
	]);
	assert.deepEqual({ ...sqlite.prepare("SELECT folder_id, enabled FROM routing_rules WHERE id = 'rule-folder'").get() }, { folder_id: null, enabled: 0 });
});

test("labels API creates unique keywords, updates, deletes and reports rules it disables", async (t) => {
	const { sqlite } = await setup(t);
	const first = await json(app.labels, "POST", "/api/labels", { mailboxId: "mb-team", name: "Rechnungen 2026", color: "#2563eb" });
	assert.equal(first.status, 200);
	assert.equal(first.body.keyword, "rechnungen-2026");
	assert.equal(first.body.mailboxId, "mb-team");
	const second = await json(app.labels, "POST", "/api/labels", { mailboxId: "mb-team", name: "Rechnungen-2026" });
	assert.equal(second.status, 200);
	assert.notEqual(second.body.keyword, first.body.keyword);
	const duplicate = await json(app.labels, "POST", "/api/labels", { mailboxId: "mb-team", name: "rechnungen 2026" });
	assert.equal(duplicate.status, 409);
	assert.equal(duplicate.body.code, "name_taken");
	const conflict = await json(app.label, "PATCH", `/api/labels/${second.body.id}`, { keyword: first.body.keyword }, second.body.id);
	assert.equal(conflict.status, 409);
	assert.equal(conflict.body.code, "keyword_taken");
	const invalidKeyword = await json(app.label, "PATCH", `/api/labels/${second.body.id}`, { keyword: "Bad Keyword" }, second.body.id);
	assert.equal(invalidKeyword.status, 400);
	assert.equal(invalidKeyword.body.code, "name_invalid");
	const mixedCase = await json(app.label, "PATCH", `/api/labels/${second.body.id}`, { keyword: "MiXeD" }, second.body.id);
	assert.equal(mixedCase.status, 200);
	assert.equal(mixedCase.body.keyword, "mixed");
	const renamed = await json(app.label, "PATCH", `/api/labels/${first.body.id}`, { name: "Rechnungen Juli", sortOrder: 3 }, first.body.id);
	assert.equal(renamed.status, 200);
	assert.equal(renamed.body.name, "Rechnungen Juli");
	assert.equal(renamed.body.keyword, "rechnungen-2026");
	const listed = await json(app.labels, "GET", "/api/labels?mailboxId=mb-team");
	assert.deepEqual(listed.body.labels.map((label) => label.id).sort(), [first.body.id, second.body.id].sort());
	assert.deepEqual(Object.keys(listed.body.labels[0]).sort(), ["color", "id", "keyword", "mailboxId", "name", "sortOrder"]);

	sqlite.exec(`
		INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('${first.body.id}', 'inbox-1', 'mb-team', 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, label_ids, action, priority, created_at)
		VALUES ('rule-label', 'admin', 'domain-1', 'mailbox', 'Label rule', 1, 'a@example.net', 'email', 'contains', 'a@example.net', 'mb-team', NULL, '["${first.body.id}"]', 'store', 1, 1);
	`);
	const deleted = await json(app.label, "DELETE", `/api/labels/${first.body.id}`, undefined, first.body.id);
	assert.equal(deleted.status, 200);
	assert.equal(deleted.body.rules, 1);
	assert.equal(deleted.body.disabled, 1);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE label_id = ?").get(first.body.id).n, 0);
	assert.deepEqual({ ...sqlite.prepare("SELECT label_ids, enabled FROM routing_rules WHERE id = 'rule-label'").get() }, { label_ids: "[]", enabled: 0 });
	const missing = await json(app.label, "DELETE", "/api/labels/missing", undefined, "missing");
	assert.equal(missing.status, 404);
	assert.equal(missing.body.code, "not_found");
});

test("shared mailbox permissions: read-only reads, send-on-behalf labels, full access manages folders and labels", async (t) => {
	const readFixture = await setup(t, { permission: "read_only", user: "delegate" });
	assert.equal((await json(app.folders, "GET", "/api/folders?mailboxId=mb-team")).status, 200);
	assert.equal((await json(app.labels, "GET", "/api/labels?mailboxId=mb-team")).status, 200);
	assert.equal((await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Nope" })).status, 404);
	assert.equal((await json(app.labels, "POST", "/api/labels", { mailboxId: "mb-team", name: "Nope" })).status, 404);
	const readOnlyLabel = await json(app.messageLabels, "POST", "/api/messages/labels", { messageIds: ["inbox-1"], add: ["other-label"] });
	assert.equal(readOnlyLabel.status, 200);
	assert.equal(readOnlyLabel.body.applied.length, 0);
	assert.equal(readOnlyLabel.body.skipped[0].reason, "not_applicable");
	readFixture.sqlite.exec("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('team-label', 'admin', 'mb-team', 'Team', '#2563eb', 'team', 0, 1)");
	const readOnlyApply = await json(app.messageLabels, "POST", "/api/messages/labels", { messageIds: ["inbox-1"], add: ["team-label"] });
	assert.deepEqual(readOnlyApply.body.skipped, [{ id: "inbox-1", reason: "forbidden" }]);
	assert.equal(readFixture.sqlite.prepare("SELECT count(*) AS n FROM message_labels").get().n, 0);

	await setup(t, { permission: "send_on_behalf", user: "author" });
	await setup(t, { permission: "full_access", user: "delegate" });
	const fullFixture = await setup(t, { permission: "full_access", user: "delegate" });
	const folder = await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Team" });
	assert.equal(folder.status, 200);
	const moved = await json(app.actions, "POST", "/api/messages/actions", { action: "folder", messageIds: ["inbox-1"], folderId: folder.body.id });
	assert.equal(moved.status, 200);
	assert.equal(moved.body.applied[0].applied.folderId, folder.body.id);
	assert.equal(fullFixture.sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'inbox-1'").get().folder_id, folder.body.id);
});

test("send-on-behalf can add and remove labels and undo restores them, without moving mail", async (t) => {
	const { sqlite } = await setup(t, { permission: "send_on_behalf", user: "author" });
	sqlite.exec(`
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
			('l1', 'admin', 'mb-team', 'Kunden', '#2563eb', 'kunden', 0, 1),
			('l2', 'admin', 'mb-team', 'Rechnungen', '#dc2626', 'rechnungen', 1, 1);
		INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('team-folder', 'admin', 'mb-team', 'Team', 1);
	`);
	assert.equal((await json(app.folders, "POST", "/api/folders", { mailboxId: "mb-team", name: "Denied" })).status, 404);
	assert.equal((await json(app.labels, "POST", "/api/labels", { mailboxId: "mb-team", name: "Denied" })).status, 404);
	assert.equal((await json(app.actions, "POST", "/api/messages/actions", { action: "folder", messageIds: ["inbox-1"], folderId: "team-folder" })).status, 404);

	const added = await json(app.messageLabels, "POST", "/api/messages/labels", { messageIds: ["inbox-1", "sent-1"], add: ["l1", "l2"], remove: [] });
	assert.equal(added.status, 200);
	assert.equal(added.body.applied.length, 2);
	assert.deepEqual(added.body.applied[0].applied.labels, ["l1", "l2"]);
	assert.ok(added.body.undoToken);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id IN ('inbox-1','sent-1') ORDER BY id").all(), [
		{ status: "received", folder_id: null },
		{ status: "sent", folder_id: null },
	]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id IN ('inbox-1','sent-1')").get().n, 4);

	const removed = await json(app.messageLabels, "POST", "/api/messages/labels", { messageIds: ["inbox-1"], add: [], remove: ["l1"] });
	assert.equal(removed.status, 200);
	assert.deepEqual(removed.body.applied[0].applied.labels, ["l2"]);
	const undoRemoved = await json(app.actions, "POST", "/api/messages/actions", { op: "undo", token: removed.body.undoToken });
	assert.equal(undoRemoved.status, 200);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id = 'inbox-1'").get().n, 2);
	const undoAdded = await json(app.actions, "POST", "/api/messages/actions", { op: "undo", token: added.body.undoToken });
	assert.equal(undoAdded.status, 200);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id IN ('inbox-1','sent-1')").get().n, 0);

	const unknown = await json(app.messageLabels, "POST", "/api/messages/labels", { messageIds: ["inbox-1"], add: ["nope"] });
	assert.equal(unknown.status, 404);
	const tooMany = await json(app.messageLabels, "POST", "/api/messages/labels", { messageIds: Array.from({ length: 101 }, (_, index) => `m${index}`), add: ["l1"] });
	assert.equal(tooMany.status, 400);
});

test("bulk move to the inbox restores private drafts to Drafts and leaves scheduled mail queued", async (t) => {
	const { sqlite } = await setup(t, { permission: "full_access", user: "admin" });
	sqlite.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, private_draft, created_at) VALUES
			('i-draft', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'Draft', 'trash', 1, 1),
			('i-scheduled', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'Scheduled', 'queued', 0, 2);
	`);
	const result = await json(app.bulk, "POST", "/api/messages/bulk", { messageIds: ["i-draft", "i-scheduled"], action: "inbox" });
	assert.equal(result.status, 200);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'i-draft'").get().status, "draft");
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'i-scheduled'").get().status, "queued");
});

test("bulk folder moves take only filed, sent, archived, spam and trashed mail, never unsent mail", async (t) => {
	const { sqlite } = await setup(t, { permission: "full_access", user: "delegate" });
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('target', 'admin', 'mb-team', 'Ziel', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, private_draft, folder_id, created_at) VALUES
			('b-received', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'r', 'received', 0, NULL, 1),
			('b-sent', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 's', 'sent', 0, NULL, 2),
			('b-queued', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'q', 'queued', 0, NULL, 3),
			('b-failed', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'f', 'failed', 0, NULL, 4),
			('b-draft', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'd', 'draft', 1, NULL, 5),
			('b-template', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 't', 'template', 1, NULL, 6),
			('b-private-trash', 'admin', 'mb-team', 'outbound', 'team@example.com', 'a@example.net', 'pt', 'trash', 1, NULL, 7),
			('b-archived', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'a', 'archived', 0, NULL, 8),
			('b-spam', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'sp', 'spam', 0, NULL, 9),
			('b-trash', 'admin', 'mb-team', 'inbound', 'a@example.net', 'team@example.com', 'tr', 'trash', 0, NULL, 10);
	`);
	const ids = ["b-received", "b-sent", "b-queued", "b-failed", "b-draft", "b-template", "b-private-trash", "b-archived", "b-spam", "b-trash"];
	const moved = await json(app.bulk, "POST", "/api/messages/bulk", { messageIds: ids, action: "folder", folderId: "target" });
	assert.equal(moved.status, 200);
	const rows = Object.fromEntries(sqlite.prepare("SELECT id, status, folder_id FROM messages WHERE id LIKE 'b-%'").all().map((row) => [row.id, row]));
	for (const id of ["b-received", "b-sent", "b-archived", "b-spam", "b-trash"]) {
		assert.equal(rows[id].folder_id, "target", id);
		assert.equal(rows[id].status, id === "b-sent" ? "sent" : "received", id);
	}
	for (const id of ["b-queued", "b-failed", "b-draft", "b-template", "b-private-trash"]) {
		assert.equal(rows[id].folder_id, null, id);
	}
	assert.equal(rows["b-queued"].status, "queued");
	assert.equal(rows["b-failed"].status, "failed");
	assert.equal(rows["b-private-trash"].status, "trash");

	// Restoring sent mail to Inbox returns it to Sent, never to Inbox.
	sqlite.exec("UPDATE messages SET status = 'archived', folder_id = NULL WHERE id = 'b-sent'");
	await json(app.bulk, "POST", "/api/messages/bulk", { messageIds: ["b-sent"], action: "inbox" });
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'b-sent'").get(), { status: "sent", folder_id: null });
	assert.equal((await json(app.bulk, "POST", "/api/messages/bulk", { messageIds: ["b-sent"], action: "spam" })).status, 404);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'b-sent'").get(), { status: "sent", folder_id: null });
});
