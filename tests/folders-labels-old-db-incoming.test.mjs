import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-old-db-incoming-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { intakeIncomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/intake.ts";
			export { handleIncomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/handler.ts";
			export { processInboundMessage } from "./extensions/plugin-app-email/src/system/lib/incoming/process.ts";
			export { settleInboundFailure } from "./worker-utils.ts";
			export { placeOf } from "./src/lib/messages/place.ts";
		`,
		resolveDir: root,
		sourcefile: "old-db-incoming-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const { migrations } = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"));
const oldMigrations = migrations.filter((migration) => migration.name !== "0126_folders_labels.sql");
const newMigration = migrations.find((migration) => migration.name === "0126_folders_labels.sql");

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
		VALUES ('admin', 'me@one.test', 'h', 'Owner', 'admin', 1, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at)
		VALUES ('one', 'admin', 'one.test', 'z', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, created_at, auto_reply_enabled, auto_reply_subject, auto_reply_body)
		VALUES ('mb', 'admin', 'one', 'me', 'Me', 1, 1, 'Away', 'On vacation');
	INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at)
		VALUES ('f1', 'admin', 'mb', 'Alerts', '#2563eb', 1);
	INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value,
		action, forward_to, keep_copy, folder_id, reject_reason, enabled, priority, created_at) VALUES
		('block', 'admin', 'one', 'domain', NULL, 'blocked@ext.test', 'email', 'exact', 'blocked@ext.test',
			'reject', NULL, 0, NULL, 'Blocked sender', 1, 100, 1),
		('domfwd', 'admin', 'one', 'domain', NULL, 'domainfwd@ext.test', 'email', 'exact', 'domainfwd@ext.test',
			'forward', 'outside@dest.test', 0, NULL, NULL, 1, 90, 2),
		('fwd', 'admin', 'one', 'mailbox', 'mb', 'fwd@ext.test', 'email', 'exact', 'fwd@ext.test',
			'forward', 'forwarded@dest.test', 0, NULL, NULL, 1, 80, 3),
		('file', 'admin', 'one', 'mailbox', 'mb', 'file@ext.test', 'email', 'exact', 'file@ext.test',
			'store', NULL, 0, 'f1', NULL, 1, 70, 4);
	INSERT INTO mailbox_agent_settings (mailbox_id, enabled, auto_draft_enabled, reviewer_user_id, instructions, daily_limit, updated_at)
		VALUES ('mb', 1, 1, 'admin', '', 25, 1);
`;

function oldDatabase() {
	const database = new app.SqliteDatabase(":memory:");
	const db = database.db;
	db.pragma("foreign_keys = ON");
	for (const migration of oldMigrations) for (const statement of migration.statements) db.exec(statement);
	db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)");
	for (const migration of oldMigrations) db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(migration.name);
	db.exec(SEED);
	return database;
}

function setupEnv(t, database) {
	const queued = [];
	const forwarded = [];
	const rejected = [];
	const sent = [];
	const agentJobs = [];
	const env = {
		DB: database,
		BUCKET: memoryBucket(),
		CF_TOKEN: "test-secret",
		INBOUND_QUEUE: { send: async (payload) => { queued.push(payload); } },
		AGENT_QUEUE: { send: async (payload) => { agentJobs.push(payload); } },
		EMAIL: { send: async (message) => { sent.push(message); return { messageId: `<out-${sent.length}@one.test>` }; } },
		REALTIME: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
	};
	const actions = {
		reject: async (reason) => { rejected.push(reason); },
		forward: async (destination, headers) => { forwarded.push({ destination, headers }); return true; },
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	return { env, queued, forwarded, rejected, sent, agentJobs, actions };
}

function rawMail(from, to, subject, id) {
	return new TextEncoder().encode([
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Message-ID: <${id}@ext.test>`,
		"",
		`Body ${id}`,
		"",
	].join("\r\n")).buffer;
}

function intake(env, actions, from, to, subject, id) {
	return app.intakeIncomingMail(env, {
		from, to, raw: rawMail(from, to, subject, id),
		headers: { from, to, subject, "message-id": `<${id}@ext.test>` },
	}, actions);
}

test("old database: block, mailbox forward, domain forward and inbox rule work on arrival; mail is stored, replied and auto-drafted", async (t) => {
	const warn = console.warn;
	const error = console.error;
	console.warn = () => {};
	console.error = () => {};
	t.after(() => { console.warn = warn; console.error = error; });
	const database = oldDatabase();
	t.after(() => database.db.close());
	const { env, queued, forwarded, rejected, sent, agentJobs, actions } = setupEnv(t, database);

	// A block rule rejects at the edge, as intended, and never stores the message.
	const blocked = await intake(env, actions, "blocked@ext.test", "me@one.test", "Blocked", "blocked");
	assert.deepEqual(blocked, { action: "reject", reason: "Blocked sender" });
	assert.equal(queued.length, 0);
	assert.deepEqual(rejected, ["Blocked sender"]);
	assert.equal(forwarded.length, 0);

	// A mailbox forward rule runs on the live message and does not queue the dropped copy.
	const mailboxForward = await intake(env, actions, "fwd@ext.test", "me@one.test", "Forward me", "mb-fwd");
	assert.deepEqual(mailboxForward, { action: "forward", forwardedTo: "forwarded@dest.test" });
	assert.equal(forwarded.length, 1);
	assert.equal(forwarded[0].destination, "forwarded@dest.test");
	assert.ok(forwarded[0].headers["X-Mailflare-Forwarded"]);
	assert.equal(queued.length, 0);

	// A domain forward with no target mailbox forwards at the edge; it must never reach the queue's dropRaw path.
	const domainForward = await intake(env, actions, "domainfwd@ext.test", "x@one.test", "Domain forward", "dom-fwd");
	assert.deepEqual(domainForward, { action: "forward", forwardedTo: "outside@dest.test" });
	assert.equal(forwarded.length, 2);
	assert.equal(forwarded[1].destination, "outside@dest.test");
	assert.equal(queued.length, 0);

	// The Worker `email` handler path forwards the same way through its live-message adapter.
	const handlerRaw = rawMail("domainfwd@ext.test", "x@one.test", "Domain forward handler", "dom-fwd-handler");
	await app.handleIncomingMail(env, {
		from: "domainfwd@ext.test", to: "x@one.test", rawSize: handlerRaw.byteLength,
		headers: { from: "domainfwd@ext.test", to: "x@one.test", subject: "Domain forward handler", "message-id": "<dom-fwd-handler@ext.test>" },
		raw: async () => handlerRaw,
		reject: (reason) => rejected.push(reason),
		forward: async (destination, headers) => { forwarded.push({ destination, headers }); },
	});
	assert.equal(forwarded.length, 3);
	assert.equal(forwarded[2].destination, "outside@dest.test");
	assert.equal(queued.length, 0);

	// An inbox rule files the stored message into its folder; the old routing_rules table has no label_ids column.
	const filed = await intake(env, actions, "file@ext.test", "me@one.test", "File me", "file-me");
	assert.equal(filed.action, "store");
	assert.equal(queued.length, 1);
	await app.processInboundMessage(env, queued[0]);
	const filedRow = { ...database.db.prepare("SELECT id, subject, status, folder_id, from_addr FROM messages WHERE subject = 'File me'").get() };
	assert.equal(filedRow.status, "received");
	assert.equal(filedRow.folder_id, "f1");
	assert.deepEqual(app.placeOf({ status: filedRow.status, folderId: filedRow.folder_id }), { kind: "folder", folderId: "f1" });
	// The vacation reply works on the old database (its sender lookup uses routing rules).
	assert.equal(sent.length, 1);
	assert.ok(JSON.stringify(sent[0].to).includes("file@ext.test"));
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM auto_reply_deliveries").get().n, 1);

	// With the responder off, the next message schedules an auto-draft automation on old tables.
	database.db.prepare("UPDATE mailboxes SET auto_reply_enabled = 0 WHERE id = 'mb'").run();
	const normal = await intake(env, actions, "hello@ext.test", "me@one.test", "Hello", "hello");
	assert.equal(normal.action, "store");
	assert.equal(queued.length, 2);
	await app.processInboundMessage(env, queued[1]);
	const hello = database.db.prepare("SELECT id, subject, status, folder_id FROM messages WHERE subject = 'Hello'").get();
	assert.deepEqual({ ...hello, id: undefined }, { id: undefined, subject: "Hello", status: "received", folder_id: null });
	const job = database.db.prepare("SELECT source_message_id, status FROM agent_jobs WHERE source_message_id = ?").get(hello.id);
	assert.deepEqual({ ...job }, { source_message_id: hello.id, status: "pending" });
	assert.equal(agentJobs.length, 1);

	assert.deepEqual([...env.BUCKET.objects.keys()].filter((key) => key.startsWith("dead/")), []);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM messages WHERE direction = 'inbound'").get().n, 2);
});

test("a rule that needs the new labels table waits in the queue and finishes after the migration", async (t) => {
	const warn = console.warn;
	const error = console.error;
	console.warn = () => {};
	console.error = () => {};
	t.after(() => { console.warn = warn; console.error = error; });
	const database = oldDatabase();
	t.after(() => database.db.close());
	const db = database.db;
	// Half-updated schema: the rule column exists with a label destination, the labels tables do not yet.
	db.exec("ALTER TABLE routing_rules ADD label_ids text DEFAULT '[]' NOT NULL");
	db.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, label_ids, enabled, priority, created_at) VALUES ('labelrule', 'admin', 'one', 'mailbox', 'mb', 'label@ext.test', 'email', 'exact', 'label@ext.test', 'store', '[\"lbl_x\"]', 1, 60, 5)").run();
	db.prepare("UPDATE mailboxes SET auto_reply_enabled = 0 WHERE id = 'mb'").run();
	const { env, queued, actions } = setupEnv(t, database);
	const stored = await intake(env, actions, "label@ext.test", "me@one.test", "Label me", "label-me");
	assert.equal(stored.action, "store");
	assert.equal(queued.length, 1);
	const rawKey = queued[0].rawR2Key;

	let failure;
	await assert.rejects(app.processInboundMessage(env, queued[0]), (caught) => { failure = caught; return /labels/i.test(String(caught?.cause ?? caught)); });
	assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0, "nothing is stored while the step cannot work");
	assert.ok(env.BUCKET.objects.has(rawKey), "the raw mail stays in the queue's storage");
	const calls = [];
	await app.settleInboundFailure({
		attempts: 1,
		body: queued[0],
		ack: () => calls.push(["ack"]),
		retry: (options) => calls.push(["retry", options]),
	}, env, failure);
	assert.deepEqual(calls, [["retry", { delaySeconds: 300 }]], "a schema gap retries instead of acking or dead-lettering");

	// Finish the migration (the label_ids ALTER was already applied in this partial schema).
	for (const statement of newMigration.statements) {
		if (/^ALTER TABLE `routing_rules` ADD `label_ids`/.test(statement)) continue;
		db.exec(statement);
	}
	db.prepare("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('lbl_x', 'admin', 'mb', 'X', '#2563eb', 'x', 0, 1)").run();
	await app.processInboundMessage(env, queued[0]);
	const row = db.prepare("SELECT id, subject, status, folder_id FROM messages").get();
	assert.deepEqual({ ...row }, { id: row.id, subject: "Label me", status: "received", folder_id: null });
	assert.deepEqual({ ...db.prepare("SELECT label_id, message_id, mailbox_id FROM message_labels").get() }, { label_id: "lbl_x", message_id: row.id, mailbox_id: "mb" });
});
