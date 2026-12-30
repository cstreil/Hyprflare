import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__listingEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__listingUser ?? null} export async function requireUser(){ if(!globalThis.__listingUser) throw new Error('Unauthorized'); return globalThis.__listingUser }",
};

const { app, newDatabase } = await loadApp("folders-labels-listing", `
	export * as listRoute from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export * as navigationRoute from "./extensions/plugin-app-email/src/routes/messages/navigation/route.ts";
	export * as countsRoute from "./extensions/plugin-app-email/src/routes/messages/counts/route.ts";
	export * as v1Messages from "./src/app/api/v1/messages/route.ts";
	export { hashApiKey } from "./src/lib/api-keys.ts";
`, { mocks });

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 0, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'd1', 'owner', 'personal', 1);
	INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
		('f-fin', 'owner', 'mb', 'Finanzen', '#2563eb', NULL, 0, 1),
		('f-sub', 'owner', 'mb', 'Steuer', '#16a34a', 'f-fin', 0, 2),
		('f-subsub', 'owner', 'mb', 'Belege', '#d97706', 'f-sub', 0, 3),
		('f-other', 'owner', 'mb', 'Andere', '#dc2626', NULL, 4, 4);
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
		('l-kunden', 'owner', 'mb', 'Kunden', '#2563eb', 'kunden', 0, 1),
		('l-alt', 'owner', 'mb', 'Kunden Alt', '#dc2626', 'kunden-alt', 1, 2);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, snippet, text_body, status, folder_id, read, starred, private_draft, thread_id, created_at) VALUES
		('in-thread2', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Thread two', 'body', 'body', 'received', NULL, 1, 0, 0, 't1', 100),
		('in-inbox', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Thread one', 'body', 'body', 'received', NULL, 0, 1, 0, 't1', 90),
		('arch', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Archived', 'body', 'body', 'archived', NULL, 1, 0, 0, NULL, 80),
		('sent', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Sent', 'body', 'body', 'sent', NULL, 1, 0, 0, NULL, 70),
		('queued', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Queued', 'body', 'body', 'queued', NULL, 1, 0, 0, NULL, 69),
		('spam', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Spam', 'body', 'body', 'spam', NULL, 0, 0, 0, NULL, 60),
		('trash', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Trash', 'body', 'body', 'trash', NULL, 0, 0, 0, NULL, 50),
		('draft', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Draft', 'body', 'body', 'draft', NULL, 1, 0, 1, NULL, 40),
		('fin', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Fin', 'body', 'body', 'received', 'f-fin', 0, 0, 0, NULL, 30),
		('sub', 'owner', 'mb', 'outbound', 'owner@example.test', 'a@example.test', 'Sub', 'body', 'body', 'sent', 'f-sub', 0, 0, 0, NULL, 20),
		('subsub', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Subsub', 'body', 'body', 'received', 'f-subsub', 0, 1, 0, NULL, 10),
		('other', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Other', 'body', 'body', 'received', 'f-other', 1, 0, 0, NULL, 5);
	INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES
		('l-kunden', 'in-inbox', 'mb', 1),
		('l-alt', 'in-thread2', 'mb', 1),
		('l-kunden', 'arch', 'mb', 1),
		('l-kunden', 'sent', 'mb', 1),
		('l-kunden', 'spam', 'mb', 1),
		('l-kunden', 'trash', 'mb', 1),
		('l-kunden', 'draft', 'mb', 1),
		('l-kunden', 'fin', 'mb', 1),
		('l-kunden', 'sub', 'mb', 1),
		('l-kunden', 'subsub', 'mb', 1);
`;

async function setup(t) {
	const fixture = await newDatabase(t, seed);
	fixture.env.MAILFLARE_RUNTIME = "node";
	globalThis.__listingEnv = fixture.env;
	globalThis.__listingUser = { id: "owner", email: "owner@example.test", role: "user", timeZone: "UTC" };
	const key = "ep_test_listing_key";
	const hash = await app.hashApiKey(key);
	fixture.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES ('key1', 'owner', 'test', 'ep_test', ?, ?, '[\"read\"]', 1)").run(hash, hash);
	t.after(() => {
		delete globalThis.__listingEnv;
		delete globalThis.__listingUser;
	});
	const get = async (handler, path, headers = {}) => {
		const response = await handler.GET(new Request(`https://mail.test${path}`, { headers }));
		return { status: response.status, body: await response.json().catch(() => null) };
	};
	const list = (query) => get(app.listRoute, `/api/messages?mailboxId=mb&${query}`);
	const nav = (query) => get(app.navigationRoute, `/api/messages/navigation?mailboxId=mb&${query}`);
	const counts = () => get(app.countsRoute, "/api/messages/counts?mailboxId=mb");
	const v1 = (query, authorization = `Bearer ${key}`) => get(app.v1Messages, `/api/v1/messages?${query}`, { Authorization: authorization });
	return { ...fixture, get, list, nav, counts, v1 };
}

const ids = (result) => result.body.messages.map((row) => row.id).sort();

test("folder and label lists combine filters, totals and row labels", async (t) => {
	const { list } = await setup(t);
	const folder = await list("folderId=f-fin");
	assert.equal(folder.status, 200);
	assert.deepEqual(ids(folder), ["fin"]);
	assert.equal(folder.body.total, 1);
	assert.equal(folder.body.messageTotal, 1);
	assert.equal(folder.body.messages[0].folderId, "f-fin");
	assert.deepEqual(folder.body.messages[0].labels, [{ id: "l-kunden", name: "Kunden", color: "#2563eb" }]);

	const other = await list("folderId=f-other");
	assert.deepEqual(other.body.messages[0].labels, [], "rows always carry labels");
	assert.equal(other.body.messages[0].folderId, "f-other");

	const label = await list("labelId=l-kunden");
	assert.deepEqual(ids(label), ["arch", "fin", "in-inbox", "sent", "sub", "subsub"]);
	assert.equal(label.body.total, 6);
	assert.ok(label.body.messages.every((row) => row.labels.some((item) => item.id === "l-kunden")));

	const unreadInLabel = await list("labelId=l-kunden&filter=unread");
	assert.deepEqual(ids(unreadInLabel), ["fin", "in-inbox", "sub", "subsub"]);
	const starredInLabel = await list("labelId=l-kunden&filter=starred");
	assert.deepEqual(ids(starredInLabel), ["in-inbox", "subsub"]);
	const combined = await list("folderId=f-sub&labelId=l-kunden&filter=unread");
	assert.deepEqual(ids(combined), ["sub"]);
	const loop = await list("folderId=f-subsub&filter=unread&starred=true");
	assert.deepEqual(ids(loop), ["subsub"]);
	const sent = await list("direction=outbound&status=sent");
	assert.deepEqual(ids(sent), ["sent"], "filed sent mail does not stay in Sent");
});

test("conversation rows show the labels of every message they stand for, ungrouped rows only their own", async (t) => {
	const { list } = await setup(t);
	const flat = await list("status=received&limit=50");
	const inbox = Object.fromEntries(flat.body.messages.map((row) => [row.id, row.labels.map((label) => label.id)]));
	assert.deepEqual(inbox["in-inbox"], ["l-kunden"]);
	assert.deepEqual(inbox["in-thread2"], ["l-alt"]);

	const grouped = await list("status=received&group=thread&limit=50");
	const thread = grouped.body.messages.find((row) => row.threadId === "t1");
	assert.ok(thread);
	assert.deepEqual(thread.labels.map((label) => label.id).sort(), ["l-alt", "l-kunden"]);
	assert.deepEqual(thread.threadMessageIds.toSorted(), ["in-inbox", "in-thread2"]);
	assert.equal(grouped.body.total, 1);
	assert.equal(grouped.body.messageTotal, 2);
});

test("counts report folder totals and label totals in grouped queries", async (t) => {
	const { counts } = await setup(t);
	const result = await counts();
	assert.equal(result.status, 200);
	assert.deepEqual(result.body.counts.customFolders["f-fin"], { total: 1, unread: 1 });
	assert.deepEqual(result.body.counts.customFolders["f-sub"], { total: 1, unread: 0 });
	assert.deepEqual(result.body.counts.customFolders["f-subsub"], { total: 1, unread: 1 });
	assert.deepEqual(result.body.counts.labels["l-kunden"], { total: 6, unread: 3 });
	assert.equal(result.body.counts.labels["l-alt"].total, 1);
	assert.equal(result.body.counts.folders.inbox.total, 2);
});

test("navigation follows the same folder, label, unread and starred filters", async (t) => {
	const { nav, list } = await setup(t);
	const labelNav = await nav("folder=inbox&labelId=l-kunden&filter=unread");
	assert.deepEqual(ids(labelNav), ids(await list("labelId=l-kunden&filter=unread")));
	const folderNav = await nav("folder=inbox&folderId=f-subsub");
	assert.deepEqual(ids(folderNav), ["subsub"]);
	const combined = await nav("folder=inbox&folderId=f-sub&labelId=l-kunden&filter=unread");
	assert.deepEqual(ids(combined), ["sub"]);
	const sent = await nav("folder=sent");
	assert.deepEqual(ids(sent), ["sent"], "queued mail is not in Sent navigation");
});

test("search resolves in: system folders and folder paths with subfolders, and label: by name", async (t) => {
	const { list } = await setup(t);
	assert.deepEqual(ids(await list("q=in:inbox")), ["in-inbox", "in-thread2"]);
	assert.deepEqual(ids(await list("q=in:archive")), ["arch"]);
	assert.deepEqual(ids(await list("q=in:sent")), ["queued", "sent"], "the sent place includes queued mail");
	assert.deepEqual(ids(await list("q=in:drafts")), ["draft"]);
	assert.deepEqual(ids(await list("q=in:spam")), ["spam"]);
	assert.deepEqual(ids(await list("q=in:trash")), ["trash"]);
	assert.deepEqual(ids(await list(`q=${encodeURIComponent('in:"Finanzen/Steuer"')}`)), ["sub", "subsub"]);
	assert.deepEqual(ids(await list(`q=${encodeURIComponent("in:finanzen/steuer")}`)), ["sub", "subsub"]);
	assert.deepEqual(ids(await list(`q=${encodeURIComponent("in:Finanzen")}`)), ["fin", "sub", "subsub"]);
	assert.deepEqual(ids(await list("q=in:Missing")), []);
	assert.deepEqual(ids(await list("q=label:Kunden")), ["arch", "draft", "fin", "in-inbox", "sent", "spam", "sub", "subsub", "trash"]);
	assert.deepEqual(ids(await list("q=label:kunden&filter=starred")), ["in-inbox", "subsub"]);
});

test("v1 messages supports folder and label filters, scoped in: search and row labels", async (t) => {
	const { v1 } = await setup(t);
	assert.equal((await v1("mailboxId=mb", "")).status, 401);
	const folder = await v1("mailboxId=mb&folderId=f-fin");
	assert.equal(folder.status, 200);
	assert.deepEqual(ids(folder), ["fin"]);
	assert.deepEqual(folder.body.messages[0].labels.map((label) => label.id), ["l-kunden"]);
	const label = await v1("mailboxId=mb&labelId=l-kunden");
	assert.deepEqual(ids(label), ["arch", "fin", "in-inbox", "sent", "sub", "subsub"]);
	const searched = await v1(`q=${encodeURIComponent('in:"Finanzen/Steuer"')}`);
	assert.deepEqual(ids(searched), ["sub", "subsub"]);
	assert.deepEqual(searched.body.messages.find((row) => row.id === "sub").labels.map((item) => item.id), ["l-kunden"]);
});
