import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__ioEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__ioUser ?? null} export async function requireUser(){ if(!globalThis.__ioUser) throw new Error('Unauthorized'); return globalThis.__ioUser }",
};

const { app, newDatabase } = await loadApp("folders-labels-import-export", `
	export * as exportRoute from "./src/app/api/export/messages/route.ts";
	export * as importRoute from "./src/app/api/import/messages/route.ts";
	export * as lists from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export * as folders from "./extensions/plugin-app-email/src/routes/folders/route.ts";
	export * as labels from "./extensions/plugin-app-email/src/routes/labels/route.ts";
	export { importProviderMessage } from "./src/lib/mail-connectors/import-message.ts";
	export { resolveInboxRuleDestination } from "./src/lib/email/routing.ts";
	export { placeOf } from "./src/lib/messages/place.ts";
`, { mocks });

const owner = { id: "owner", email: "owner@example.test", role: "user" };

async function setup(t) {
	const fixture = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mb', 'owner', 'd1', 'owner', 'personal', 1),
			('mb2', 'owner', 'd1', 'again', 'personal', 1);
	`);
	fixture.env.BUCKET = memoryBucket();
	fixture.env.CF_TOKEN = "test-secret";
	fixture.env.MAILFLARE_RUNTIME = "node";
	globalThis.__ioEnv = fixture.env;
	globalThis.__ioUser = owner;
	t.after(() => {
		delete globalThis.__ioEnv;
		delete globalThis.__ioUser;
	});
	return fixture;
}

const jsonRequest = (path, method = "GET", body) => new Request(`https://mail.test${path}`, {
	method,
	headers: { "Content-Type": "application/json" },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const rawEml = (headers, body = "Body") => new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${body}\r\n`);

async function upload(mailboxId, files, destination = "system:inbox", flags) {
	const form = new FormData();
	form.set("mailboxId", mailboxId);
	form.set("destination", destination);
	if (flags) form.set("flags", JSON.stringify(flags));
	for (const [name, bytes] of files) form.append("files", new Blob([bytes], { type: "message/rfc822" }), name);
	const response = await app.importRoute.POST(new Request("https://mail.test/api/import/messages", { method: "POST", body: form }));
	return { status: response.status, body: await response.json().catch(() => null) };
}

test("export writes folder and label headers and a fresh import reads them back with read and star state", async (t) => {
	const { env, sqlite } = await setup(t);
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, sibling_key, created_at) VALUES
			('f-fin', 'owner', 'mb', 'Finanzen', '#2563eb', NULL, 0, 'root:finanzen', 1),
			('f-steuer', 'owner', 'mb', 'Steuer', '#16a34a', 'f-fin', 0, 'fld:f-steuer:steuer', 2);
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
			('l1', 'owner', 'mb', 'Kunden, alt', '#2563eb', 'kunden-alt', 0, 1),
			('l2', 'owner', 'mb', 'Rechnungen', '#dc2626', 'rechnungen', 1, 2);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, folder_id, read, starred, created_at) VALUES
			('m1', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Filed', 'Body one', 'received', 'f-steuer', 1, 1, 10),
			('m2', 'owner', 'mb', 'inbound', 'b@example.test', 'owner@example.test', 'Trashed', 'Body two', 'trash', NULL, 0, 0, 20);
		INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES
			('l1', 'm1', 'mb', 1), ('l2', 'm1', 'mb', 1);
	`);
	const exported = await app.exportRoute.GET(jsonRequest("/api/export/messages?mailboxId=mb"));
	assert.equal(exported.status, 200);
	const mbox = await exported.text();
	assert.match(mbox, /X-Hyprflare-Folder: Finanzen\/Steuer/);
	assert.match(mbox, /X-Hyprflare-Labels: "Kunden, alt", Rechnungen/);
	assert.match(mbox, /Status: RO/);
	assert.match(mbox, /X-Hyprflare-Starred: true/);

	const imported = await upload("mb2", [["export.mbox", new TextEncoder().encode(mbox)]]);
	assert.equal(imported.body.errors.length, 0, JSON.stringify(imported.body));
	assert.equal(imported.body.imported, 2);

	const folders = await (await app.folders.GET(jsonRequest("/api/folders?mailboxId=mb2"))).json();
	const root = folders.folders.find((folder) => folder.name === "Finanzen");
	const child = folders.folders.find((folder) => folder.name === "Steuer");
	assert.ok(root && child);
	assert.equal(child.parentId, root.id);
	const labels = await (await app.labels.GET(jsonRequest("/api/labels?mailboxId=mb2"))).json();
	assert.deepEqual(labels.labels.map((label) => label.name).sort(), ["Kunden, alt", "Rechnungen"]);
	const rows = sqlite.prepare("SELECT id, subject, status, folder_id, read, starred FROM messages WHERE mailbox_id = 'mb2' ORDER BY subject").all();
	const filed = rows.find((row) => row.subject === "Filed");
	assert.deepEqual({ ...filed, folder_id: filed.folder_id === child.id ? "child" : filed.folder_id }, { id: filed.id, subject: "Filed", status: "received", folder_id: "child", read: 1, starred: 1 });
	assert.equal(rows.find((row) => row.subject === "Trashed").status, "trash");
	const parsed = await (await app.lists.GET(jsonRequest("/api/messages?mailboxId=mb2&folderId=" + child.id))).json();
	assert.equal(parsed.messages.length, 1);
	assert.equal(parsed.messages[0].subject, "Filed");
	assert.deepEqual(parsed.messages[0].labels.map((label) => label.name).sort(), ["Kunden, alt", "Rechnungen"]);
});

test("Takeout Gmail labels in Inbox stay labels; outside Inbox the first custom path becomes nested folders", async (t) => {
	const { sqlite } = await setup(t);
	const inbox = rawEml([
		"From: a@example.test",
		"To: owner@example.test",
		"Subject: Inboxed",
		"Message-ID: <inboxed@example.test>",
		"X-Gmail-Labels: Inbox,Unread,Starred,Kunden,Alt",
	]);
	const archived = rawEml([
		"From: b@example.test",
		"To: owner@example.test",
		"Subject: Archived",
		"Message-ID: <archived@example.test>",
		"X-Gmail-Labels: Archived,Starred,Newton/Doped,Rechnungen",
	]);
	const first = await upload("mb", [["takeout-1.eml", inbox], ["takeout-2.eml", archived]]);
	assert.equal(first.body.errors.length, 0, JSON.stringify(first.body));
	assert.equal(first.body.imported, 2);
	const messages = Object.fromEntries(sqlite.prepare("SELECT subject, status, folder_id, read, starred FROM messages WHERE mailbox_id = 'mb'").all().map((row) => [row.subject, row]));
	assert.deepEqual(messages.Inboxed, { subject: "Inboxed", status: "received", folder_id: null, read: 0, starred: 1 });
	assert.equal(messages.Archived.status, "received");
	assert.ok(messages.Archived.folder_id);
	const folderRows = sqlite.prepare("SELECT id, name, parent_id FROM folders WHERE mailbox_id = 'mb'").all();
	const newton = folderRows.find((row) => row.name === "Newton");
	const doped = folderRows.find((row) => row.name === "Doped");
	assert.ok(newton && doped);
	assert.equal(doped.parent_id, newton.id);
	assert.equal(messages.Archived.folder_id, doped.id);
	const labelRows = sqlite.prepare("SELECT l.name, ml.message_id AS message_id FROM labels l JOIN message_labels ml ON ml.label_id = l.id JOIN messages m ON m.id = ml.message_id ORDER BY l.name, m.subject").all();
	assert.deepEqual(labelRows.map((row) => row.name).sort(), ["Alt", "Kunden", "Rechnungen"]);
	assert.equal(labelRows.find((row) => row.name === "Kunden").message_id, sqlite.prepare("SELECT id FROM messages WHERE subject = 'Inboxed'").get().id);
	assert.equal(labelRows.find((row) => row.name === "Rechnungen").message_id, sqlite.prepare("SELECT id FROM messages WHERE subject = 'Archived'").get().id);
});

test("import keeps mail in the archive with the path as a label when its folder cannot be created", async (t) => {
	const { sqlite } = await setup(t);
	const deep = Array.from({ length: 11 }, (_, index) => `L${index}`).join("/");
	const longName = "L".repeat(81);
	const tooMany = "Over limit";
	const insertFolder = sqlite.prepare("INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, sibling_key, created_at) VALUES (?, 'owner', 'mb2', ?, '#2563eb', NULL, 0, ?, ?)");
	for (let index = 0; index < 250; index += 1) insertFolder.run(`limit-${index}`, `Folder ${index}`, `limit-${index}`, index + 1);
	const files = [
		["deep.eml", rawEml(["From: a@example.test", "To: owner@example.test", "Subject: Deep", "Message-ID: <deep@example.test>", `X-Hyprflare-Folder: ${deep}`])],
		["long.eml", rawEml(["From: a@example.test", "To: owner@example.test", "Subject: Long", "Message-ID: <long@example.test>", `X-Hyprflare-Folder: ${longName}`])],
		["limit.eml", rawEml(["From: a@example.test", "To: owner@example.test", "Subject: Limit", "Message-ID: <limit@example.test>", `X-Hyprflare-Folder: ${tooMany}`])],
	];
	for (const [name, bytes] of files) {
		const mailbox = name === "limit.eml" ? "mb2" : "mb";
		const result = await upload(mailbox, [[name, bytes]]);
		assert.equal(result.status, 200, name);
		assert.equal(result.body.errors.length, 0, `${name}: ${JSON.stringify(result.body)}`);
		assert.equal(result.body.imported, 1, name);
		const row = sqlite.prepare("SELECT id, status, folder_id FROM messages WHERE subject = ?").get(name.replace(".eml", "").replace(/^./, (c) => c.toUpperCase()));
		assert.deepEqual({ status: row.status, folder_id: row.folder_id }, { status: "archived", folder_id: null }, name);
		const labels = sqlite.prepare("SELECT l.name FROM labels l JOIN message_labels ml ON ml.label_id = l.id WHERE ml.message_id = ?").all(row.id).map((label) => label.name);
		if (name === "long.eml") assert.deepEqual(labels, ["L".repeat(80)], "a long path is kept as a truncated label");
		else assert.ok(labels.length > 0, `${name} keeps its path as a label`);
	}
});

test("IMAP and provider folder paths create nested folders and file mail into them", async (t) => {
	const { env, db, sqlite } = await setup(t);
	const eml = rawEml(["From: c@example.test", "To: owner@example.test", "Subject: Provider", "Message-ID: <provider@example.test>"]);
	sqlite.exec("UPDATE domains SET receiving_provider = 'imap' WHERE id = 'd1'");
	// An external-accounts install has its plugin tables, but the folder created by this import has no
	// email_client_folders mapping; the imported row must still be filed into it directly.
	sqlite.exec(`
		CREATE TABLE email_client_accounts (id text PRIMARY KEY, mailbox_id text) ;
		CREATE TABLE email_client_folders (id text PRIMARY KEY, account_id text, path text, folder_id text);
		INSERT INTO email_client_accounts VALUES ('acct-1', 'mb');
	`);
	const imported = await app.importProviderMessage(env, "imap", {
		raw: eml.buffer,
		folder: "Projects/2026",
		role: "custom",
		read: false,
		starred: false,
	});
	assert.equal(imported, true);
	const rows = sqlite.prepare("SELECT id, name, parent_id FROM folders WHERE mailbox_id = 'mb'").all();
	const projects = rows.find((row) => row.name === "Projects");
	const year = rows.find((row) => row.name === "2026");
	assert.ok(projects && year);
	assert.equal(year.parent_id, projects.id);
	const message = sqlite.prepare("SELECT status, folder_id, direction FROM messages WHERE provider_message_id = '<provider@example.test>'").get();
	assert.equal(message.folder_id, year.id);
	assert.equal(message.status, "received");
	assert.equal(message.direction, "inbound");
	assert.deepEqual(app.placeOf({ status: message.status, folderId: message.folder_id }), { kind: "folder", folderId: year.id });

	// A mailbox rule files the next delivered mail into nested folder plus labels.
	sqlite.exec(`INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, folder_id, label_ids, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at) VALUES ('r1', 'owner', 'd1', 'mailbox', 'mb', '${year.id}', '[]', 'd@example.test', 'email', 'contains', 'd@example.test', 'store', 1, 1, 1)`);
	sqlite.exec(`INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('l-rule', 'owner', 'mb', 'Rule', '#2563eb', 'rule', 0, 1)`);
	sqlite.exec(`UPDATE routing_rules SET label_ids = '["l-rule"]' WHERE id = 'r1'`);
	const destination = await app.resolveInboxRuleDestination(db, { mailboxId: "mb", toAddress: "owner@example.test", fromAddress: "d@example.test" });
	assert.deepEqual(destination, { status: "received", folderId: year.id, labelIds: ["l-rule"] });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders WHERE mailbox_id = 'mb'").get().n, 2);
});
