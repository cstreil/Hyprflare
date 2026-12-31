import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

// The new flag code runs before the owner applies the plugin migration. Incoming mail, the inbox list,
// the reader and sending must keep working while message_flags does not exist yet.
const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__oldFlagsEnv}",
	"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	"@/lib/auth/cookies": "export async function requireUser(){return globalThis.__oldFlagsUser} export async function getCurrentUser(){return globalThis.__oldFlagsUser}",
	"@/lib/i18n/server": "export async function getRequestLocale(){return 'en'}",
};

const { app, newDatabase } = await loadApp("message-flags-old-db", `
	export { intakeIncomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/intake.ts";
	export { processInboundMessage } from "./extensions/plugin-app-email/src/system/lib/incoming/process.ts";
	export * as messagesRoute from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export * as messageRoute from "./extensions/plugin-app-email/src/routes/messages/[messageId]/route.ts";
	export * as draftsRoute from "./extensions/plugin-app-email/src/routes/drafts/route.ts";
	export * as sendRoute from "./extensions/plugin-app-email/src/routes/send/route.ts";
`, { mocks });

const previousPluginMigrations = [
	readFileSync(new URL("../extensions/plugin-app-email/migrations/sqlite/0002_jmap_labels.sql", import.meta.url), "utf8"),
	readFileSync(new URL("../extensions/plugin-app-email/migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8"),
].flatMap((sql) => sql.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean));

const owner = { id: "owner", email: "owner@example.com", role: "user", name: "Owner" };

function rawMail(id) {
	return new TextEncoder().encode([
		"From: sender@example.net",
		"To: owner@example.com",
		"Subject: Old database mail",
		`Message-ID: <${id}@example.net>`,
		"Date: Tue, 2 Feb 2021 10:00:00 +0000",
		"",
		"Hello before the migration",
	].join("\r\n")).buffer;
}

test("old database without message_flags: incoming mail, inbox, reader and reply send work", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.com', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'owner', 'example.com', 'z1', 'active', 'cloudflare', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'd1', 'owner', 'personal', 1);
	`);
	for (const statement of previousPluginMigrations) sqlite.exec(statement);
	assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_flags'").get(), undefined);
	env.BUCKET = memoryBucket();
	env.MAILFLARE_RUNTIME = "node";
	env.CF_TOKEN = "test-secret";
	const queued = [];
	const sent = [];
	env.INBOUND_QUEUE = { send: async (payload) => { queued.push(payload); } };
	env.AGENT_QUEUE = { send: async () => {} };
	env.EMAIL = { send: async (message) => { sent.push(message); return { messageId: `<out-${sent.length}@example.com>` }; } };
	env.REALTIME = { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) };
	env.OUTBOUND_QUEUE = { send: async () => {} };
	globalThis.__mailflareNodeEnv = env;
	globalThis.__oldFlagsEnv = env;
	globalThis.__oldFlagsUser = owner;
	t.after(() => {
		delete globalThis.__mailflareNodeEnv;
		delete globalThis.__oldFlagsEnv;
		delete globalThis.__oldFlagsUser;
	});

	const raw = rawMail("old-in");
	const intake = await app.intakeIncomingMail(env, {
		from: "sender@example.net", to: "owner@example.com", raw,
		headers: { from: "sender@example.net", to: "owner@example.com", subject: "Old database mail", "message-id": "<old-in@example.net>" },
	}, { reject: async () => assert.fail("rejected"), forward: async () => false });
	assert.equal(intake.action, "store");
	assert.equal(queued.length, 1);
	await app.processInboundMessage(env, queued[0]);
	const row = sqlite.prepare("SELECT id, subject, status FROM messages WHERE subject = 'Old database mail'").get();
	assert.equal(row.status, "received");
	assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_flags'").get(), undefined);

	const list = await app.messagesRoute.GET(new Request("https://mail.test/api/messages?mailboxId=mb&status=received"));
	assert.equal(list.status, 200);
	const listed = await list.json();
	assert.equal(listed.messages.length, 1);
	assert.equal(listed.messages[0].id, row.id);
	assert.equal(listed.messages[0].answered, false);
	assert.equal(listed.messages[0].forwarded, false);

	const detail = await app.messageRoute.GET(new Request(`https://mail.test/api/messages/${row.id}?view=reader`), { params: Promise.resolve({ messageId: row.id }) });
	assert.equal(detail.status, 200);
	const detailBody = await detail.json();
	assert.equal(detailBody.message.id, row.id);
	assert.equal(detailBody.message.answered, false);
	assert.equal(detailBody.message.forwarded, false);

	const draftResponse = await app.draftsRoute.POST(new Request("https://mail.test/api/drafts", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			mailboxId: "mb", from: "owner@example.com", to: "sender@example.net",
			subject: "Re: Old database mail", text: "Thanks", replyOfMessageId: row.id,
		}),
	}));
	const draftBody = await draftResponse.json();
	assert.equal(draftResponse.status, 200, JSON.stringify(draftBody));
	const sentResponse = await app.sendRoute.POST(new Request("https://mail.test/api/send", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			draftId: draftBody.draft.id, mailboxId: "mb", from: "owner@example.com",
			to: "sender@example.net", subject: "Re: Old database mail", text: "Thanks",
		}),
	}));
	assert.equal(sentResponse.status, 200, await sentResponse.clone().text());
	assert.equal(sent.length, 1);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE status = 'sent'").get().n, 1);
	assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_flags'").get(), undefined);
});
