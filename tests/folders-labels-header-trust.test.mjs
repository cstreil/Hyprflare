import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

// Export headers are honoured only for files a person uploads. A stranger's mail must not create
// folders or labels, leave the inbox, change its status or direction, or arrive read or starred.
const { app, newDatabase } = await loadApp("folders-labels-header-trust", `
	export { importProviderMessage } from "./src/lib/mail-connectors/import-message.ts";
	export { processImportJob } from "./src/lib/import/jobs.ts";
	export { processInboundMessage } from "./extensions/plugin-app-email/src/system/lib/incoming/process.ts";
`, {
	mocks: {
		"./imap": `
			export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
			export class Imap {}
			export const quote = (value) => JSON.stringify(String(value));
			export const xoauth2 = () => "";
			export async function fetchImapMessages(){ return globalThis.__imapFetch(); }
		`,
	},
});

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 'imap', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
`;

function hostile(id) {
	return new TextEncoder().encode([
		"From: stranger@evil.test",
		"To: owner@example.test",
		`Subject: Hostile ${id}`,
		`Message-ID: <${id}@evil.test>`,
		"Date: Tue, 2 Feb 2021 10:00:00 +0000",
		"Status: RO",
		"X-Hyprflare-Starred: true",
		"X-Mailflare-Direction: outbound",
		"X-Mailflare-Status: sent",
		"X-Hyprflare-Folder: Evil/Sub",
		"X-Hyprflare-Labels: Bad, Worse",
		"X-Gmail-Labels: Archived, Inbox, Bad, Worse",
		"",
		`Body ${id}`,
		"",
	].join("\r\n")).buffer;
}

async function setup(t) {
	const fixture = await newDatabase(t, seed);
	fixture.env.BUCKET = memoryBucket();
	fixture.env.CF_TOKEN = "test-secret";
	fixture.env.REALTIME = { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) };
	globalThis.__mailflareNodeEnv = fixture.env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; delete globalThis.__imapFetch; });
	return fixture;
}

function assertInbox(fixture, subject) {
	const row = { ...fixture.sqlite.prepare("SELECT status, direction, folder_id, read, starred FROM messages WHERE subject = ?").get(subject) };
	assert.deepEqual(row, { status: "received", direction: "inbound", folder_id: null, read: 0, starred: 0 }, subject);
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM folders").get().n, 0, "no folder was created");
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0, "no label was created");
}

test("a connector's incoming mail ignores folder, label, status, direction and flag headers", async (t) => {
	const { env, sqlite } = await setup(t);
	const imported = await app.importProviderMessage(env, "imap", {
		folder: "INBOX",
		role: "inbox",
		raw: hostile("connector"),
		read: false,
		starred: false,
	});
	assert.equal(imported, true);
	assertInbox({ env, sqlite }, "Hostile connector");
});

test("IMAP import ignores the same headers and uses only the flags from the server", async (t) => {
	const { env, sqlite } = await setup(t);
	globalThis.__imapFetch = async () => ({
		messages: [{ filename: "INBOX-1.eml", raw: hostile("imap"), read: false, starred: false }],
		total: 1,
		nextOffset: null,
	});
	sqlite.prepare("INSERT INTO import_jobs (id, user_id, mailbox_id, kind, label, status, spec, cursor, created_at, updated_at) VALUES ('job-1', 'owner', 'mb1', 'imap', 'imap', 'queued', ?, ?, 1, 1)").run(
		JSON.stringify({ host: "imap.example.test", port: 993, secure: true, username: "u", limit: 10, importAll: true, sources: [{ folder: "INBOX", destination: "system:inbox" }] }),
		JSON.stringify({ source: 0, done: 0, counted: false }),
	);
	await app.processImportJob(env, { kind: "import.run", jobId: "job-1", imapPassword: "secret" });
	assertInbox({ env, sqlite }, "Hostile imap");
});

test("normal delivery (Cloudflare and SMTP) ignores the same headers", async (t) => {
	const { env, sqlite } = await setup(t);
	const raw = new Uint8Array(hostile("delivery"));
	const key = "raw/hostile-delivery";
	await env.BUCKET.put(key, raw);
	const warn = console.warn;
	console.warn = () => {};
	t.after(() => { console.warn = warn; });
	await app.processInboundMessage(env, { from: "stranger@evil.test", to: "owner@example.test", rawR2Key: key, headers: {} });
	assertInbox({ env, sqlite }, "Hostile delivery");
});
