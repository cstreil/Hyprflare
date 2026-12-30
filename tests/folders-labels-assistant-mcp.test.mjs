import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__toolsEnv}",
};

const { app, newDatabase } = await loadApp("folders-labels-assistant-mcp", `
	export { changeTools, applyChange } from "./src/lib/agent/change-tools.ts";
	export { emailTools } from "./extensions/plugin-app-email/src/tools/index.ts";
	export { resolveInboxRuleDestination } from "./src/lib/email/routing.ts";
`, { mocks });

const personalSeed = `
	INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 0, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'd1', 'owner', 'personal', 1);
	INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
		('f-fin', 'owner', 'mb', 'Finanzen', '#2563eb', NULL, 0, 1),
		('f-steuer', 'owner', 'mb', 'Steuer', '#16a34a', 'f-fin', 0, 2);
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
		('l1', 'owner', 'mb', 'Kunden', '#2563eb', 'kunden', 0, 1),
		('l2', 'owner', 'mb', 'Wichtig', '#dc2626', 'wichtig', 1, 2);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, starred, folder_id, created_at) VALUES
		('m1', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'One', 'received', 0, 0, NULL, 1),
		('m2', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Two', 'sent', 1, 0, NULL, 2),
		('m3', 'owner', 'mb', 'inbound', 'b@example.test', 'owner@example.test', 'Three', 'received', 0, 0, NULL, 3);
`;

async function setupPersonal(t) {
	const fixture = await newDatabase(t, personalSeed);
	fixture.env.BUCKET = memoryBucket();
	fixture.env.CF_TOKEN = "test-secret";
	globalThis.__toolsEnv = fixture.env;
	t.after(() => delete globalThis.__toolsEnv);
	const context = { env: fixture.env, user: { id: "owner", email: "owner@example.test", role: "user" }, mailboxId: "mb", origin: "chat", timeZone: "UTC" };
	const mcpContext = { ...context, origin: "mcp", mcpKeyId: "key-1" };
	return { ...fixture, context, mcpContext };
}

const tool = (name, surface = "mcp") => app.emailTools.find((entry) => entry.name === name && (surface === "mcp" ? !!entry.mcp : entry.assistant !== false));

test("assistant change tools propose first and apply after approval for folders, labels and rules", async (t) => {
	const { sqlite, context } = await setupPersonal(t);
	const tools = app.changeTools(context);
	const moved = await tools.move_to_folder.execute({ emailIds: ["m1", "m2"], folderId: "f-steuer" });
	assert.equal(moved.status, "pending_approval");
	assert.equal(moved.changes.folder, "Finanzen/Steuer");
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'm1'").get().folder_id, null, "nothing changes before approval");
	await app.applyChange(context, "move_to_folder", moved.input);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id IN ('m1','m2') ORDER BY id").all(), [
		{ status: "received", folder_id: "f-steuer" },
		{ status: "sent", folder_id: "f-steuer" },
	]);

	const labelled = await tools.label_emails.execute({ emailIds: ["m1", "m3"], add: ["l1", "l2"], remove: [] });
	assert.equal(labelled.status, "pending_approval");
	assert.deepEqual(labelled.changes.add, ["Kunden", "Wichtig"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels").get().n, 0);
	await app.applyChange(context, "label_emails", labelled.input);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id IN ('m1','m3')").get().n, 4);
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'm3'").get().folder_id, null, "labels do not move mail");
	const removed = await tools.label_emails.execute({ emailIds: ["m1"], add: [], remove: ["l2"] });
	await app.applyChange(context, "label_emails", removed.input);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id = 'm1'").get().n, 1);

	const rule = await tools.create_inbox_rule.execute({ matchField: "email", matchOperator: "contains", matchValue: "news@example.test", folderId: "f-steuer", labelIds: ["l1"] });
	assert.equal(rule.status, "pending_approval");
	assert.equal(rule.changes.folder, "Finanzen/Steuer");
	assert.deepEqual(rule.changes.labels, ["Kunden"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules").get().n, 0);
	await app.applyChange(context, "create_inbox_rule", rule.input);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules").get().n, 1);
});

test("rules created by the assistant apply folder and labels to new mail", async (t) => {
	const { sqlite, context } = await setupPersonal(t);
	const tools = app.changeTools(context);
	const rule = await tools.create_inbox_rule.execute({ matchField: "email", matchOperator: "contains", matchValue: "news@example.test", folderId: "f-steuer", labelIds: ["l1", "l2"] });
	await app.applyChange(context, "create_inbox_rule", rule.input);
	const row = sqlite.prepare("SELECT action, folder_id, label_ids FROM routing_rules").get();
	assert.equal(row.action, "store");
	assert.equal(row.folder_id, "f-steuer");
	assert.equal(row.label_ids, '["l1","l2"]');
});

test("MCP exposes folders with paths, labels, folder moves, labels and rules with organize scope", async (t) => {
	const { sqlite, mcpContext } = await setupPersonal(t);
	const listFolders = tool("list_folders", "mcp");
	const listLabels = tool("list_labels", "mcp");
	assert.equal(listFolders.mcp.scope, "mcp:read");
	assert.equal(listLabels.mcp.scope, "mcp:read");
	assert.equal(listLabels.assistant !== false, true, "list_labels is available to the assistant too");
	const folders = await listFolders.run(mcpContext, {});
	assert.deepEqual(folders.folders.map((folder) => [folder.id, folder.path, folder.parentId]), [
		["f-fin", "Finanzen", null],
		["f-steuer", "Finanzen/Steuer", "f-fin"],
	]);
	const labels = await listLabels.run(mcpContext, {});
	assert.deepEqual(labels.labels.map((label) => label.name).sort(), ["Kunden", "Wichtig"]);

	const move = tool("move_to_folder", "mcp");
	const label = tool("label_emails", "mcp");
	const rule = tool("create_inbox_rule", "mcp");
	for (const entry of [move, label, rule]) {
		assert.ok(entry, entry?.name);
		assert.equal(entry.mcp.scope, "mcp:organize");
		assert.equal(entry.assistant, false);
	}
	await move.run(mcpContext, { emailIds: ["m1"], folderId: "f-steuer" });
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm1'").get(), { status: "received", folder_id: "f-steuer" });
	await label.run(mcpContext, { emailIds: ["m1", "m3"], add: ["l1"], remove: [] });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE label_id = 'l1'").get().n, 2);
	const created = await rule.run(mcpContext, { matchField: "email", matchOperator: "contains", matchValue: "import@example.test", destination: "folder:f-fin", labelIds: ["l2"] });
	assert.deepEqual(created.labelIds, ["l2"]);
	assert.equal(created.folderId, "f-fin");
	assert.equal(sqlite.prepare("SELECT label_ids FROM routing_rules").get().label_ids, '["l2"]');
});

test("assistant and MCP tools respect shared mailbox permissions", async (t) => {
	const fixture = await newDatabase(t, `${sharedMailboxSeed("read_only")}
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('team-label', 'admin', 'mb-team', 'Team', '#2563eb', 'team', 0, 1);
		INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('team-folder', 'admin', 'mb-team', 'Team', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES
			('team-message', 'admin', 'mb-team', 'inbound', 'a@example.test', 'team@example.com', 'Team mail', 'received', 1);
	`);
	fixture.env.BUCKET = memoryBucket();
	fixture.env.CF_TOKEN = "test-secret";
	globalThis.__toolsEnv = fixture.env;
	t.after(() => delete globalThis.__toolsEnv);
	const context = { env: fixture.env, user: { id: "delegate", email: "delegate@example.com", role: "user" }, mailboxId: "mb-team", origin: "chat", timeZone: "UTC" };
	const tools = app.changeTools(context);
	await assert.rejects(tools.label_emails.execute({ emailIds: ["team-message"], add: ["team-label"] }), /permission denied/i);
	await assert.rejects(tools.move_to_folder.execute({ emailIds: ["team-message"], folderId: "team-folder" }), /permission denied/i);
	await assert.rejects(tool("label_emails", "mcp").run({ ...context, origin: "mcp", mcpKeyId: "k" }, { emailIds: ["team-message"], add: ["team-label"] }), /Permission denied/);
	await assert.rejects(tool("move_to_folder", "mcp").run({ ...context, origin: "mcp", mcpKeyId: "k" }, { emailIds: ["team-message"], folderId: "team-folder" }), /Permission denied/);
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM message_labels").get().n, 0);
	assert.equal(fixture.sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'team-message'").get().folder_id, null);
});
