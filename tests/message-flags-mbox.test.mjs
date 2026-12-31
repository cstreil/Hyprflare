import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__mboxEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__mboxUser ?? null} export async function requireUser(){return globalThis.__mboxUser}",
};
const { app, newDatabase } = await loadApp("message-flags-mbox", `
	export * as exportRoute from "./src/app/api/export/messages/route.ts";
	export * as importRoute from "./src/app/api/import/messages/route.ts";
	export * as lists from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export { exportMailboxToMbox } from "./src/lib/export/mbox.ts";
`, { mocks });

const migration = readFileSync(new URL("../extensions/plugin-app-email/migrations/sqlite/0004_message_flags.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);
const owner = { id: "owner", email: "owner@example.test", role: "user" };

test("mbox export writes flags and a fresh import keeps them; X-Status A is answered", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mb', 'owner', 'd1', 'owner', 'personal', 1),
			('mb2', 'owner', 'd1', 'again', 'personal', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, created_at) VALUES
			('m1', 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', 'Answered', 'Body', 'received', 1, 10);
	`);
	for (const statement of migration) sqlite.exec(statement);
	sqlite.prepare("INSERT INTO message_flags (message_id, answered, forwarded) VALUES ('m1', 1, 1)").run();
	env.BUCKET = memoryBucket();
	env.CF_TOKEN = "test-secret";
	env.MAILFLARE_RUNTIME = "node";
	globalThis.__mboxEnv = env;
	globalThis.__mboxUser = owner;
	t.after(() => {
		delete globalThis.__mboxEnv;
		delete globalThis.__mboxUser;
	});

	const exported = await app.exportRoute.GET(new Request("https://mail.test/api/export/messages?mailboxId=mb"));
	assert.equal(exported.status, 200);
	const mbox = await exported.text();
	assert.match(mbox, /X-Hyprflare-Answered: true/);
	assert.match(mbox, /X-Hyprflare-Forwarded: true/);

	const form = new FormData();
	form.set("mailboxId", "mb2");
	form.set("destination", "system:inbox");
	form.append("files", new Blob([new TextEncoder().encode(mbox)], { type: "application/mbox" }), "export.mbox");
	const imported = await app.importRoute.POST(new Request("https://mail.test/api/import/messages", { method: "POST", body: form }));
	const importedBody = await imported.json();
	assert.equal(imported.status, 200, JSON.stringify(importedBody));
	assert.equal(importedBody.imported, 1, JSON.stringify(importedBody));
	const copied = sqlite.prepare("SELECT m.id, f.answered, f.forwarded FROM messages m JOIN message_flags f ON f.message_id = m.id WHERE m.mailbox_id = 'mb2'").get();
	assert.deepEqual({ ...copied, id: undefined }, { id: undefined, answered: 1, forwarded: 1 });
	const listed = await (await app.lists.GET(new Request("https://mail.test/api/messages?mailboxId=mb2&status=received"))).json();
	assert.equal(listed.messages[0].answered, true);
	assert.equal(listed.messages[0].forwarded, true);

	const emlForm = new FormData();
	emlForm.set("mailboxId", "mb");
	emlForm.set("destination", "system:inbox");
	emlForm.append("files", new Blob([new TextEncoder().encode([
		"From: b@example.test",
		"To: owner@example.test",
		"Subject: Standard answer",
		"Message-ID: <standard-answer@example.test>",
		"X-Status: A",
		"",
		"Body",
	].join("\r\n"))], { type: "message/rfc822" }), "answered.eml");
	const emlImport = await app.importRoute.POST(new Request("https://mail.test/api/import/messages", { method: "POST", body: emlForm }));
	assert.equal(emlImport.status, 200, await emlImport.clone().text());
	const standard = sqlite.prepare("SELECT f.answered, f.forwarded FROM messages m JOIN message_flags f ON f.message_id = m.id WHERE m.subject = 'Standard answer'").get();
	assert.deepEqual({ ...standard }, { answered: 1, forwarded: 0 });
});

test("mbox export loads flags in one query for a large mailbox", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'd1', 'owner', 'personal', 1);
	`);
	for (const statement of migration) sqlite.exec(statement);
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, created_at) VALUES (?, 'owner', 'mb', 'inbound', 'a@example.test', 'owner@example.test', ?, 'Body', 'received', 1, ?)");
	for (let i = 0; i < 120; i++) insert.run(`bulk-${i}`, `Message ${i}`, 10 + i);
	sqlite.prepare("INSERT INTO message_flags (message_id, answered, forwarded) VALUES ('bulk-119', 1, 0)").run();
	env.BUCKET = memoryBucket();
	env.CF_TOKEN = "test-secret";
	env.MAILFLARE_RUNTIME = "node";
	globalThis.__mboxEnv = env;
	globalThis.__mboxUser = owner;
	t.after(() => {
		delete globalThis.__mboxEnv;
		delete globalThis.__mboxUser;
	});
	const database = env.DB;
	const originalPrepare = database.prepare.bind(database);
	let queries = 0;
	database.prepare = (sql) => {
		queries += 1;
		return originalPrepare(sql);
	};
	let mbox;
	try {
		mbox = await app.exportMailboxToMbox(env, "mb", "owner");
	} finally {
		database.prepare = originalPrepare;
	}
	assert.equal(queries, 4, "three mailbox queries plus one flag query, whatever the message count");
	assert.match(mbox, /Subject: Message 119\r\nStatus: RO\r\nX-Hyprflare-Answered: true/);
});
