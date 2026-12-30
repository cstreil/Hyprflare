import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__invariantEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__invariantUser ?? null} export async function requireUser(){ if(!globalThis.__invariantUser) throw new Error('Unauthorized'); return globalThis.__invariantUser }",
};

const { app, newDatabase } = await loadApp("folders-labels-invariant", `
	export * as importRoute from "./src/app/api/import/messages/route.ts";
	export * as rules from "./src/app/api/routing-rules/route.ts";
	export * as actions from "./extensions/plugin-app-email/src/routes/messages/actions/route.ts";
	export * as bulk from "./extensions/plugin-app-email/src/routes/messages/bulk/route.ts";
	export * as v1 from "./src/app/api/v1/messages/route.ts";
	export { changeTools, applyChange } from "./src/lib/agent/change-tools.ts";
	export { resolveInboxRuleDestination } from "./src/lib/email/routing.ts";
	export { setMessageLabels } from "./src/lib/labels/service.ts";
	export { placeOf } from "./src/lib/messages/place.ts";
	export { hashApiKey } from "./src/lib/api-keys.ts";
`, { mocks });

const owner = { id: "owner", email: "owner@example.test", role: "user" };
const jsonRequest = (path, method = "GET", body) => new Request(`https://mail.test${path}`, {
	method,
	headers: { "Content-Type": "application/json" },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("every new way in (import, rules, assistant, v1, bulk) keeps each message in exactly one place", async (t) => {
	const fixture = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'd1', 'owner', 'personal', 1);
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
			('f-fin', 'owner', 'mb', 'Finanzen', '#2563eb', NULL, 0, 1),
			('f-steuer', 'owner', 'mb', 'Steuer', '#16a34a', 'f-fin', 0, 2);
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
			('l1', 'owner', 'mb', 'Kunden', '#2563eb', 'kunden', 0, 1),
			('l2', 'owner', 'mb', 'Wichtig', '#dc2626', 'wichtig', 1, 2);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, starred, private_draft, folder_id, created_at) VALUES
			('seed-inbox', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Inbox', 'received', 0, 0, 0, NULL, 1),
			('seed-sent', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Sent', 'sent', 1, 0, 0, NULL, 2),
			('seed-trash', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Trash', 'trash', 0, 0, 0, NULL, 3),
			('seed-draft', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Draft', 'draft', 1, 0, 1, NULL, 4),
			('seed-folder', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Folder', 'received', 0, 0, 0, 'f-steuer', 5);
	`);
	fixture.env.BUCKET = memoryBucket();
	fixture.env.CF_TOKEN = "test-secret";
	fixture.env.MAILFLARE_RUNTIME = "node";
	globalThis.__invariantEnv = fixture.env;
	globalThis.__invariantUser = owner;
	t.after(() => {
		delete globalThis.__invariantEnv;
		delete globalThis.__invariantUser;
	});
	const { sqlite, db } = fixture;
	const keySecret = "ep_test_invariant_key";
	const hash = await app.hashApiKey(keySecret);
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES ('key1', 'owner', 'test', 'ep_test', ?, ?, '[\"read\"]', 1)").run(hash, hash);

	const systemPlaces = {
		inbox: (row) => row.status === "received" && row.folder_id === null,
		sent: (row) => ["sent", "queued", "failed"].includes(row.status) && row.folder_id === null,
		drafts: (row) => ["draft", "template"].includes(row.status) && row.folder_id === null,
		archive: (row) => row.status === "archived" && row.folder_id === null,
		spam: (row) => row.status === "spam" && row.folder_id === null,
		trash: (row) => row.status === "trash" && row.folder_id === null,
	};
	const check = (label) => {
		const rows = sqlite.prepare("SELECT id, status, folder_id, direction FROM messages").all();
		const folderIds = new Set(sqlite.prepare("SELECT id FROM folders").all().map((row) => row.id));
		let sum = 0;
		for (const place of Object.values(systemPlaces)) sum += rows.filter(place).length;
		for (const folderId of folderIds) sum += rows.filter((row) => row.folder_id === folderId).length;
		assert.equal(sum, rows.length, `${label}: sum of all places equals the number of messages`);
		for (const row of rows) {
			const matches = Object.entries(systemPlaces).filter(([, test]) => test(row)).map(([name]) => name);
			const folderMatch = row.folder_id ? (folderIds.has(row.folder_id) ? [row.folder_id] : []) : [];
			assert.equal(matches.length + folderMatch.length, 1, `${label}: exactly one place for ${row.id}`);
			const place = app.placeOf({ status: row.status, folderId: row.folder_id, direction: row.direction });
			assert.equal(place.kind === "folder" ? folderMatch[0] === place.folderId : matches[0] === place.folder, true, `${label}: placeOf ${row.id}`);
		}
	};
	check("seed");

	// Import: folder header, trash status, labels.
	const mbox = [
		"From a@example.test Thu Jan  1 00:00:00 2026",
		"From: a@example.test",
		"To: owner@example.test",
		"Subject: Nested",
		"Message-ID: <nested@example.test>",
		"X-Mailflare-Direction: inbound",
		"X-Mailflare-Status: received",
		"X-Hyprflare-Folder: Finanzen/Steuer",
		"X-Hyprflare-Labels: Kunden, Wichtig",
		"",
		"Body",
		"",
		"From b@example.test Thu Jan  1 00:00:00 2026",
		"From: b@example.test",
		"To: owner@example.test",
		"Subject: Spam import",
		"Message-ID: <spam-import@example.test>",
		"X-Mailflare-Status: spam",
		"",
		"Body",
		"",
	].join("\r\n");
	const form = new FormData();
	form.set("mailboxId", "mb");
	form.set("destination", "system:inbox");
	form.append("files", new Blob([new TextEncoder().encode(mbox)], { type: "application/mbox" }), "export.mbox");
	const imported = await app.importRoute.POST(new Request("https://mail.test/api/import/messages", { method: "POST", body: form }));
	assert.equal(imported.status, 200);
	const importedBody = await imported.json();
	assert.equal(importedBody.errors.length, 0, JSON.stringify(importedBody));
	check("import");

	// Rules: folder plus labels applied to delivered mail.
	const rule = await app.rules.POST(jsonRequest("/api/routing-rules", "POST", { mailboxId: "mb", matchField: "email", matchOperator: "contains", matchValue: "news@example.test", folderId: "f-fin", labelIds: ["l1", "l2"], priority: 5 }));
	assert.equal(rule.status, 200);
	const destination = await app.resolveInboxRuleDestination(db, { mailboxId: "mb", toAddress: "owner@example.test", fromAddress: "news@example.test" });
	assert.equal(destination.status, "received");
	assert.equal(destination.folderId, "f-fin");
	sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, created_at) VALUES ('ruled', 'owner', 'mb', 'inbound', 'news@example.test', 'owner@example.test', 'News', ?, ?, 6)").run(destination.status, destination.folderId);
	await app.setMessageLabels(db, ["ruled"], { add: destination.labelIds, remove: [] });
	check("rules");

	// Assistant approvals.
	const context = { env: fixture.env, user: owner, mailboxId: "mb", origin: "chat", timeZone: "UTC" };
	const tools = app.changeTools(context);
	const move = await tools.move_to_folder.execute({ emailIds: ["seed-inbox", "seed-sent"], folderId: "f-steuer" });
	await app.applyChange(context, "move_to_folder", move.input);
	check("assistant move");
	const label = await tools.label_emails.execute({ emailIds: ["seed-inbox", "seed-sent"], add: ["l1"], remove: [] });
	await app.applyChange(context, "label_emails", label.input);
	check("assistant label");

	// Actions undo and bulk moves.
	const moved = await app.actions.POST(jsonRequest("/api/messages/actions", "POST", { action: "folder", messageIds: ["seed-inbox"], folderId: "f-fin" }));
	assert.equal(moved.status, 200);
	check("action folder");
	const undo = await app.actions.POST(jsonRequest("/api/messages/actions", "POST", { op: "undo", token: (await moved.json()).undoToken }));
	assert.equal(undo.status, 200);
	check("action undo");
	const bulkMove = await app.bulk.POST(jsonRequest("/api/messages/bulk", "POST", { messageIds: ["seed-inbox", "seed-sent", "seed-trash", "seed-draft", "seed-folder"], action: "folder", folderId: "f-fin" }));
	assert.equal(bulkMove.status, 200);
	check("bulk folder");
	const bulkTrash = await app.bulk.POST(jsonRequest("/api/messages/bulk", "POST", { messageIds: ["seed-inbox", "seed-sent"], action: "trash" }));
	assert.equal(bulkTrash.status, 200);
	check("bulk trash");
	const bulkInbox = await app.bulk.POST(jsonRequest("/api/messages/bulk", "POST", { messageIds: ["seed-inbox", "seed-sent"], action: "inbox" }));
	assert.equal(bulkInbox.status, 200);
	check("bulk inbox");
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'seed-sent'").get(), { status: "sent", folder_id: null });

	// v1 reads stay in place and carry labels.
	const listed = await app.v1.GET(new Request("https://mail.test/api/v1/messages?mailboxId=mb&q=in:Finanzen", { headers: { Authorization: `Bearer ${keySecret}` } }));
	assert.equal(listed.status, 200);
	const v1Body = await listed.json();
	assert.ok(v1Body.messages.length > 0);
	assert.ok(v1Body.messages.every((message) => Array.isArray(message.labels)));
	check("v1");
});
