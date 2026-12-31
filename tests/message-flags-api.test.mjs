import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__apiFlagsEnv}",
	"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__apiFlagsUser} export async function requireUser(){return globalThis.__apiFlagsUser}",
};
const { app, newDatabase } = await loadApp("message-flags-api", `
	export * as messagesRoute from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export * as messageRoute from "./extensions/plugin-app-email/src/routes/messages/[messageId]/route.ts";
	export * as threadRoute from "./extensions/plugin-app-email/src/routes/messages/[messageId]/thread/route.ts";
`, { mocks });
const migration = readFileSync(new URL("../extensions/plugin-app-email/migrations/sqlite/0004_message_flags.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);
const owner = { id: "owner", email: "owner@example.test", role: "user" };

test("message list, reader and thread carry answered and forwarded flags", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'd1', 'owner', 'personal', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, text_body, status, read, thread_id, created_at) VALUES
			('m1', 'owner', 'mb', 'inbound', '<m1@example.test>', 'a@example.test', 'owner@example.test', 'Answered', 'One', 'received', 1, 't1', 10),
			('m2', 'owner', 'mb', 'outbound', '<m2@example.test>', 'owner@example.test', 'a@example.test', 'Re: Answered', 'Two', 'sent', 1, 't1', 11);
	`);
	for (const statement of migration) sqlite.exec(statement);
	sqlite.prepare("INSERT INTO message_flags (message_id, answered, forwarded) VALUES ('m1', 1, 0), ('m2', 0, 1)").run();
	globalThis.__apiFlagsEnv = env;
	globalThis.__apiFlagsUser = owner;
	t.after(() => {
		delete globalThis.__apiFlagsEnv;
		delete globalThis.__apiFlagsUser;
	});

	const listed = await (await app.messagesRoute.GET(new Request("https://mail.test/api/messages?mailboxId=mb"))).json();
	const byId = Object.fromEntries(listed.messages.map((message) => [message.id, message]));
	assert.equal(byId.m1.answered, true);
	assert.equal(byId.m1.forwarded, false);
	assert.equal(byId.m2.answered, false);
	assert.equal(byId.m2.forwarded, true);

	const detail = await (await app.messageRoute.GET(new Request("https://mail.test/api/messages/m1?view=reader"), { params: Promise.resolve({ messageId: "m1" }) })).json();
	assert.equal(detail.message.answered, true);
	assert.equal(detail.message.forwarded, false);
	const threadMessage = detail.thread.find((message) => message.id === "m2");
	assert.equal(threadMessage.answered, false);
	assert.equal(threadMessage.forwarded, true);

	const thread = await (await app.threadRoute.GET(new Request("https://mail.test/api/messages/m1/thread"), { params: Promise.resolve({ messageId: "m1" }) })).json();
	assert.equal(thread.messages.find((message) => message.id === "m1").answered, true);
	assert.equal(thread.messages.find((message) => message.id === "m2").forwarded, true);
});
