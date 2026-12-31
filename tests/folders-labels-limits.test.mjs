import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__limitsEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__limitsUser ?? null} export async function requireUser(){ if(!globalThis.__limitsUser) throw new Error('Unauthorized'); return globalThis.__limitsUser }",
};

const { app, newDatabase } = await loadApp("folders-labels-limits", `
	export { createFolder, updateFolder, deleteFolder, ensureFolderPath, listFolders, rulesUsingFolder, clearFolderFromRules } from "./src/lib/folders/service.ts";
	export { createLabel, updateLabel, deleteLabel, listLabels, setMessageLabels, labelsForMessages, labelsForRows, countLabels, applyFolderLabel, rulesUsingLabel, clearLabelFromRules } from "./src/lib/labels/service.ts";
	export { applyMessageActionForUser, undoMessageActionForUser } from "./src/lib/messages/actions/service.ts";
	export * as listRoute from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export * as navigationRoute from "./extensions/plugin-app-email/src/routes/messages/navigation/route.ts";
	export * as countsRoute from "./extensions/plugin-app-email/src/routes/messages/counts/route.ts";
`, { mocks });

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
`;

function guardParameters(t, database) {
	const prepare = database.prepare.bind(database);
	t.mock.method(database, "prepare", (query) => {
		const statement = prepare(query);
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => {
			assert.ok(values.length <= 100, `statement binds ${values.length} parameters (max 100): ${query}`);
			return bind(...values);
		};
		return statement;
	});
}

test("all folder and label services and actions stay under 100 bound parameters with 100 messages", async (t) => {
	const f = await newDatabase(t, seed);
	globalThis.__limitsSqlite = f.sqlite;
	f.env.BUCKET = memoryBucket();
	f.env.CF_TOKEN = "test-secret";
	const insert = f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, thread_id, created_at) VALUES (?, 'owner', 'mb1', ?, 'a@b.test', 'owner@example.test', ?, ?, ?)");
	for (let index = 0; index < 100; index += 1) {
		insert.run(`m${index}`, index % 3 === 0 ? "outbound" : "inbound", index % 3 === 0 ? "archived" : index % 7 === 0 ? "received" : "archived", `t${Math.floor(index / 2)}`, index + 1);
	}
	guardParameters(t, f.env.DB);

	const root = await app.createFolder(f.db, { mailboxId: "mb1", userId: "owner", name: "Root" });
	const child = await app.createFolder(f.db, { mailboxId: "mb1", userId: "owner", name: "Child", parentId: root.id });
	await app.updateFolder(f.db, child.id, { name: "Child 2", sortOrder: 3, color: "#dc2626" });
	await app.listFolders(f.db, "mb1");
	const path = await app.ensureFolderPath(f.db, "mb1", ["Root", "Deep", "Leaf"]);
	assert.equal(path.name, "Leaf");

	const first = await app.createLabel(f.db, { mailboxId: "mb1", userId: "owner", name: "First" });
	const second = await app.createLabel(f.db, { mailboxId: "mb1", userId: "owner", name: "Second" });
	await app.updateLabel(f.db, first.id, { name: "First 2", sortOrder: 2 });
	await app.listLabels(f.db, "mb1");
	f.sqlite.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, mailbox_id, folder_id, label_ids, action, priority, created_at) VALUES ('r1', 'owner', 'd1', 'mailbox', 'Rule', 1, 'a@b.test', 'mb1', ?, ?, 'store', 0, 1)").run(child.id, JSON.stringify([first.id]));
	assert.equal((await app.rulesUsingLabel(f.db, first.id)).length, 1);
	assert.equal((await app.rulesUsingFolder(f.db, root.id)).length, 1);
	assert.deepEqual(await app.clearLabelFromRules(f.db, first.id), { rules: 1, disabled: 0 });
	f.sqlite.prepare("UPDATE routing_rules SET label_ids = ? WHERE id = 'r1'").run(JSON.stringify([first.id, second.id]));
	const ids = Array.from({ length: 100 }, (_, index) => `m${index}`);
	const labelled = await app.setMessageLabels(f.db, ids, { add: [first.id, second.id], remove: [] });
	assert.equal(labelled.added, 200);
	assert.equal((await app.labelsForMessages(f.db, ids)).size, 100);
	assert.equal((await app.labelsForRows(f.db, ids.map((id, index) => ({ id, mailboxId: "mb1", threadMessageIds: index < 50 ? ids.slice(0, 50) : undefined })))).size, 100);
	const counts = await app.countLabels(f.db);
	assert.equal(counts[first.id].total, 100);
	await app.applyFolderLabel(f.db, "mb1", "t0", root.id);

	const user = { id: "owner", role: "user" };
	const moved = await app.applyMessageActionForUser(f.env, user, { action: "folder", messageIds: ids, folderId: child.id });
	assert.equal(moved.applied.length, 100);
	await app.undoMessageActionForUser(f.env, user, moved.undoToken);
	const labelledAction = await app.applyMessageActionForUser(f.env, user, { action: "label", messageIds: ids, add: [], remove: [first.id] });
	assert.equal(labelledAction.applied.length, 100);
	await app.undoMessageActionForUser(f.env, user, labelledAction.undoToken);

	await app.setMessageLabels(f.db, ids, { add: [], remove: [first.id, second.id] });
	assert.deepEqual(await app.deleteLabel(f.db, first.id), { rules: 1, disabled: 0 });
	await app.deleteLabel(f.db, second.id);
	assert.deepEqual(await app.deleteFolder(f.db, root.id, { mailTo: "archive" }).then(({ rules, disabled }) => ({ rules, disabled })), { rules: 1, disabled: 1 });
});

test("search, list, navigation and counts stay under 100 bound parameters with 250 folders in 10 mailboxes", async (t) => {
	const f = await newDatabase(t, seed);
	f.env.MAILFLARE_RUNTIME = "node";
	f.sqlite.exec("INSERT INTO plugin_states (plugin_id, enabled, updated_at) VALUES ('email-unified-inbox', 0, 1)");
	globalThis.__limitsEnv = f.env;
	globalThis.__limitsUser = { id: "owner", email: "owner@example.test", role: "user", timeZone: "UTC" };
	t.after(() => {
		delete globalThis.__limitsEnv;
		delete globalThis.__limitsUser;
	});
	const addMailbox = f.sqlite.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES (?, 'owner', 'd1', ?, 'personal', 1)");
	const addFolder = f.sqlite.prepare("INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, sibling_key, created_at) VALUES (?, 'owner', ?, ?, '#2563eb', ?, 0, ?, ?)");
	const addMessage = f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, thread_id, created_at) VALUES (?, 'owner', ?, 'inbound', 'a@b.test', 'owner@example.test', 'received', ?, NULL, ?)");
	for (let mailbox = 0; mailbox < 10; mailbox += 1) {
		const mailboxId = `mbx${mailbox}`;
		addMailbox.run(mailboxId, `box${mailbox}`);
		const rootId = `r${mailbox}`;
		addFolder.run(rootId, mailboxId, "Finanzen", null, "/finanzen", 1);
		for (let child = 0; child < 249; child += 1) {
			addFolder.run(`f${mailbox}_${child}`, mailboxId, `Sub${child}`, rootId, `${rootId}/sub${child}`, 2 + child);
		}
		addMessage.run(`m${mailbox}`, mailboxId, rootId, 100 + mailbox);
	}
	guardParameters(t, f.env.DB);
	const query = encodeURIComponent('in:"Finanzen"');
	const list = await app.listRoute.GET(new Request(`https://mail.test/api/messages?q=${query}&limit=10`));
	assert.equal(list.status, 200);
	assert.equal((await list.json()).total, 10);
	const navigation = await app.navigationRoute.GET(new Request(`https://mail.test/api/messages/navigation?folder=inbox&folderId=r0&q=${query}&limit=25`));
	assert.equal(navigation.status, 200);
	assert.equal((await navigation.json()).messages.length, 1);
	const counts = await app.countsRoute.GET(new Request("https://mail.test/api/messages/counts"));
	assert.equal(counts.status, 200);
});
