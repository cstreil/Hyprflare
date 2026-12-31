import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__flagsEnv}",
	"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	"@/lib/auth/cookies": "export async function requireUser(){return globalThis.__flagsUser} export async function getCurrentUser(){return globalThis.__flagsUser}",
	"@/lib/i18n/server": "export async function getRequestLocale(){return 'en'}",
};

const { app, newDatabase } = await loadApp("message-flags-send", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
	export * as draftsRoute from "./extensions/plugin-app-email/src/routes/drafts/route.ts";
	export * as draftGetRoute from "./extensions/plugin-app-email/src/routes/drafts/[id]/route.ts";
	export * as sendRoute from "./extensions/plugin-app-email/src/routes/send/route.ts";
	export * as cancelScheduleRoute from "./extensions/plugin-app-email/src/routes/messages/[messageId]/cancel-schedule/route.ts";
	export * as publicSendRoute from "./src/app/api/v1/send/route.ts";
	export { sendEmail, processOutboundQueue, sendScheduledMessageNow } from "./src/lib/email/send.ts";
	export { cancelScheduledSend } from "./src/lib/email/scheduled.ts";
	export { markOriginMessage } from "./src/lib/email/message-flags.ts";
	export { requestAgentSend, confirmAgentSend } from "./src/lib/agent/approvals/utils.ts";
	export { runEmailTool } from "./src/lib/agent/tools.ts";
	export { approveAgentSend } from "./extensions/plugin-app-email/src/tools/approve-send.ts";
	export { generateApiKey } from "./src/lib/api-keys.ts";
`, { mocks });

const migration = readFileSync(new URL("../extensions/plugin-app-email/migrations/sqlite/0004_message_flags.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);

const owner = { id: "owner", email: "owner@example.com", role: "user", name: "Owner" };
const principal = (keyId) => ({ keyId, user: owner, scopes: ["mcp:request-send"], mailboxIds: ["mb-owner"], canApproveOwnSends: true });

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
		('owner', 'owner@example.com', 'h', 'Owner', 'user', 1),
		('stranger', 'stranger@example.com', 'h', 'Stranger', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'owner', 'example.com', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('mb-owner', 'owner', 'd1', 'owner', 'personal', 1),
		('mb-stranger', 'stranger', 'd1', 'stranger', 'personal', 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, text_body, status, read, thread_id, created_at) VALUES
		('src-no-id', 'owner', 'mb-owner', 'inbound', NULL, 'friend@example.net', 'owner@example.com', 'Hi', 'Question', 'received', 1, 't-none', 2),
		('src-reply', 'owner', 'mb-owner', 'inbound', '<src-reply@example.net>', 'friend@example.net', 'owner@example.com', 'Project', 'Question', 'received', 1, 't-reply', 3),
		('src-forward', 'owner', 'mb-owner', 'inbound', '<src-forward@example.net>', 'friend@example.net', 'owner@example.com', 'Read this', 'Question', 'received', 1, 't-forward', 4),
		('foreign', 'stranger', 'mb-stranger', 'inbound', '<foreign@example.net>', 'friend@example.net', 'stranger@example.com', 'Foreign', 'Question', 'received', 1, 't-foreign', 5);
`;

async function setup(t) {
	const { env, db, sqlite } = await newDatabase(t, seed);
	for (const statement of migration) sqlite.exec(statement);
	const bucket = memoryBucket();
	env.BUCKET = bucket;
	env.MAILFLARE_RUNTIME = "node";
	const sent = [];
	const queued = [];
	env.EMAIL = { send: async (message) => { sent.push(message); return { messageId: `<out-${sent.length}@example.com>` }; } };
	env.OUTBOUND_QUEUE = { send: async (message) => { queued.push(message); } };
	const publicKey = await app.generateApiKey();
	sqlite.prepare("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES ('key-public', 'legacy', 'owner', 'Public', ?, ?, ?, '[\"send\"]', 1)").run(publicKey.prefix, publicKey.hash, publicKey.sha256);
	const mcpKey = await app.generateApiKey();
	sqlite.prepare("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES ('key-mcp', 'mcp', 'owner', 'MCP', ?, ?, ?, '[\"mcp:request-send\"]', 1)").run(mcpKey.prefix, mcpKey.hash, mcpKey.sha256);
	globalThis.__flagsEnv = env;
	globalThis.__flagsUser = owner;
	t.after(() => {
		delete globalThis.__flagsEnv;
		delete globalThis.__flagsUser;
	});
	const flags = (id) => sqlite.prepare("SELECT answered, forwarded FROM message_flags WHERE message_id = ?").get(id);
	const stateOf = (id) => sqlite.prepare("SELECT status FROM messages WHERE id = ?").get(id)?.status;
	const draftRequest = (body) => new Request("https://mail.test/api/drafts", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const sendRequest = (body) => new Request("https://mail.test/api/send", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const sendFromDraft = async (draftId, overrides = {}) => {
		const response = await app.sendRoute.POST(sendRequest({
			draftId,
			mailboxId: "mb-owner",
			from: "owner@example.com",
			to: "friend@example.net",
			subject: "Re: Hi",
			text: "Thanks",
			...overrides,
		}));
		return { status: response.status, body: await response.json() };
	};
	const deleteDraft = (id) => app.draftGetRoute.DELETE(
		new Request(`https://mail.test/api/drafts/${id}`, { method: "DELETE" }),
		{ params: Promise.resolve({ id }) },
	);
	const cancelScheduled = (messageId) => app.cancelScheduleRoute.POST(
		new Request(`https://mail.test/api/messages/${messageId}/cancel-schedule`, { method: "POST" }),
		{ params: Promise.resolve({ messageId }) },
	);
	const loadDraft = async (id) => (await app.draftGetRoute.GET(
		new Request(`https://mail.test/api/drafts/${id}`),
		{ params: Promise.resolve({ id }) },
	)).json();
	const jmapCtx = (overrides = {}) => ({
		env, db, accountId: "owner", origin: "https://mail.example.com", createdIds: {}, memo: undefined,
		auth: { userId: "owner", user: owner, scopes: ["jmap"], mailboxIds: null },
		...overrides,
	});
	return { env, db, sqlite, sent, queued, flags, stateOf, draftRequest, sendRequest, sendFromDraft, deleteDraft, cancelScheduled, loadDraft, publicKey, mcpKey, jmapCtx };
}

test("web reply and forward drafts carry their origin, mark only when sent", async (t) => {
	const { sent, flags, draftRequest, sendFromDraft, sqlite } = await setup(t);

	const reply = await app.draftsRoute.POST(draftRequest({
		mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net", subject: "Re: Hi", text: "Thanks",
		replyOfMessageId: "src-no-id",
	}));
	const replyBody = await reply.json();
	assert.equal(reply.status, 200, JSON.stringify(replyBody));
	const replyDraftId = replyBody.draft.id;
	const loaded = await (await app.draftGetRoute.GET(new Request(`https://mail.test/api/drafts/${replyDraftId}`), { params: Promise.resolve({ id: replyDraftId }) })).json();
	assert.deepEqual(loaded.draft.origin, { messageId: "src-no-id", kind: "reply" });
	assert.equal(flags("src-no-id"), undefined, "creating a draft does not mark the source");

	const replySend = await sendFromDraft(replyDraftId, { subject: "Re: Hi", text: "Thanks" });
	assert.equal(replySend.status, 200, JSON.stringify(replySend.body));
	assert.equal(sent.length, 1);
	assert.deepEqual({ ...flags("src-no-id") }, { answered: 1, forwarded: 0 });

	const forward = await app.draftsRoute.POST(draftRequest({
		mailboxId: "mb-owner", from: "owner@example.com", to: "friend2@example.net", subject: "Fwd: Read this", text: "FYI",
		forwardOfMessageId: "src-forward",
	}));
	const forwardBody = await forward.json();
	assert.equal(forward.status, 200, JSON.stringify(forwardBody));
	const forwardDraftId = forwardBody.draft.id;
	const loadedForward = await (await app.draftGetRoute.GET(new Request(`https://mail.test/api/drafts/${forwardDraftId}`), { params: Promise.resolve({ id: forwardDraftId }) })).json();
	assert.deepEqual(loadedForward.draft.origin, { messageId: "src-forward", kind: "forward" });
	assert.equal(flags("src-forward"), undefined);
	const forwardSend = await sendFromDraft(forwardDraftId, { to: "friend2@example.net", subject: "Fwd: Read this", text: "FYI" });
	assert.equal(forwardSend.status, 200, JSON.stringify(forwardSend.body));
	assert.deepEqual({ ...flags("src-forward") }, { answered: 0, forwarded: 1 });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE mailbox_id = 'mb-owner' AND direction = 'outbound' AND status = 'sent'").get().n, 2);
});

test("scheduled and queued sends mark only after delivery; cancellation and failure never mark", async (t) => {
	const { env, sent, queued, flags, stateOf, db, sqlite } = await setup(t);
	const future = new Date(Date.now() + 3600_000).toISOString();
	const scheduled = await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Project", text: "Later", inReplyTo: "<src-reply@example.net>", scheduledAt: future,
	});
	assert.equal(scheduled.scheduled, true);
	assert.equal(flags("src-reply"), undefined);
	assert.equal(await app.sendScheduledMessageNow(env, scheduled.messageId), true);
	assert.deepEqual({ ...flags("src-reply") }, { answered: 1, forwarded: 0 });
	assert.equal(sent.length, 1);

	const queuedSend = await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Fwd: Read this", text: "Soon", undoSend: true, origin: { messageId: "src-forward", kind: "forward" },
	});
	assert.equal(queuedSend.scheduled, true);
	assert.equal(flags("src-forward"), undefined);
	const job = sqlite.prepare("SELECT id, scheduled_at FROM outbound_jobs WHERE message_id = ?").get(queuedSend.messageId);
	sqlite.prepare("UPDATE outbound_jobs SET scheduled_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 60, job.id);
	await app.processOutboundQueue(env, { kind: "email.scheduled", jobId: job.id, messageId: queuedSend.messageId, scheduledAt: new Date(Date.now() - 60_000).toISOString() });
	assert.deepEqual({ ...flags("src-forward") }, { answered: 0, forwarded: 1 });
	assert.equal(sent.length, 2);

	const cancelled = await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Project", text: "Cancel me", inReplyTo: "<src-reply@example.net>", undoSend: true,
	});
	assert.equal(await app.cancelScheduledSend(db, cancelled.messageId), true);
	assert.equal(stateOf(cancelled.messageId), "draft");
	await app.processOutboundQueue(env, { kind: "email.scheduled", jobId: "missing", messageId: cancelled.messageId, scheduledAt: future });
	assert.equal(sent.length, 2, "a cancelled send is never delivered");
	assert.equal(queued.length >= 2, true);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_flags WHERE message_id = 'src-no-id'").get().n, 0);

	const originalSend = env.EMAIL.send;
	env.EMAIL.send = async () => { throw new Error("provider down"); };
	await assert.rejects(app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Read this", text: "Fail", origin: { messageId: "src-no-id", kind: "reply" },
	}), /provider down/);
	env.EMAIL.send = originalSend;
	assert.equal(flags("src-no-id"), undefined, "a failed send marks nothing");
});

test("undo send keeps the origin when the old draft is gone and marks the source on the second send", async (t) => {
	const { flags, stateOf, draftRequest, sendFromDraft, deleteDraft, cancelScheduled, loadDraft } = await setup(t);
	const draftResponse = await app.draftsRoute.POST(draftRequest({
		mailboxId: "mb-owner", from: "owner@example.com", to: "friend2@example.net",
		subject: "Fwd: Read this", text: "FYI", forwardOfMessageId: "src-forward",
	}));
	const draftId = (await draftResponse.json()).draft.id;
	const first = await sendFromDraft(draftId, { to: "friend2@example.net", subject: "Fwd: Read this", text: "FYI", undoSend: true });
	assert.equal(first.status, 200, JSON.stringify(first.body));
	assert.equal(first.body.scheduled, true);
	const queuedId = first.body.messageId;
	assert.equal((await deleteDraft(draftId)).status, 200, "the composer removes the old draft after sending");

	const cancelled = await cancelScheduled(queuedId);
	assert.equal(cancelled.status, 200, await cancelled.clone().text());
	assert.equal(stateOf(queuedId), "draft");
	const reopened = await loadDraft(queuedId);
	assert.deepEqual(reopened.draft.origin, { messageId: "src-forward", kind: "forward" });
	assert.equal(flags("src-forward"), undefined, "undoing does not mark the source");

	const second = await sendFromDraft(queuedId, { to: "friend2@example.net", subject: "Fwd: Read this", text: "FYI" });
	assert.equal(second.status, 200, JSON.stringify(second.body));
	assert.deepEqual({ ...flags("src-forward") }, { answered: 0, forwarded: 1 });
});

test("cancelling a scheduled send reopens it with its origin and sending again marks the source", async (t) => {
	const { flags, stateOf, draftRequest, sendFromDraft, deleteDraft, cancelScheduled, loadDraft } = await setup(t);
	const draftResponse = await app.draftsRoute.POST(draftRequest({
		mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Hi", text: "Later", replyOfMessageId: "src-no-id",
	}));
	const draftId = (await draftResponse.json()).draft.id;
	const scheduledAt = new Date(Date.now() + 3600_000).toISOString();
	const first = await sendFromDraft(draftId, { subject: "Re: Hi", text: "Later", scheduledAt });
	assert.equal(first.status, 200, JSON.stringify(first.body));
	assert.equal(first.body.scheduled, true);
	const queuedId = first.body.messageId;
	assert.equal((await deleteDraft(draftId)).status, 200);

	const cancelled = await cancelScheduled(queuedId);
	assert.equal(cancelled.status, 200, await cancelled.clone().text());
	assert.equal(stateOf(queuedId), "draft");
	const reopened = await loadDraft(queuedId);
	assert.deepEqual(reopened.draft.origin, { messageId: "src-no-id", kind: "reply" });
	const second = await sendFromDraft(queuedId, { subject: "Re: Hi", text: "Later" });
	assert.equal(second.status, 200, JSON.stringify(second.body));
	assert.deepEqual({ ...flags("src-no-id") }, { answered: 1, forwarded: 0 });
});

test("cancelling still restores the draft when its source was deleted meanwhile", async (t) => {
	const { sqlite, flags, stateOf, draftRequest, sendFromDraft, deleteDraft, cancelScheduled, loadDraft } = await setup(t);
	const draftResponse = await app.draftsRoute.POST(draftRequest({
		mailboxId: "mb-owner", from: "owner@example.com", to: "friend2@example.net",
		subject: "Fwd: Read this", text: "FYI", forwardOfMessageId: "src-forward",
	}));
	const draftId = (await draftResponse.json()).draft.id;
	const scheduledAt = new Date(Date.now() + 3600_000).toISOString();
	const first = await sendFromDraft(draftId, { to: "friend2@example.net", subject: "Fwd: Read this", text: "FYI", scheduledAt });
	assert.equal(first.status, 200, JSON.stringify(first.body));
	const queuedId = first.body.messageId;
	assert.equal((await deleteDraft(draftId)).status, 200);
	sqlite.prepare("DELETE FROM messages WHERE id = 'src-forward'").run();

	const cancelled = await cancelScheduled(queuedId);
	assert.equal(cancelled.status, 200, await cancelled.clone().text());
	assert.equal(stateOf(queuedId), "draft");
	const reopened = await loadDraft(queuedId);
	assert.equal(reopened.draft.origin, null);
	const second = await sendFromDraft(queuedId, { to: "friend2@example.net", subject: "Fwd: Read this", text: "FYI" });
	assert.equal(second.status, 200, JSON.stringify(second.body));
	assert.equal(flags("src-forward"), undefined);
});

test("In-Reply-To prefers the sending mailbox with many copies and scans more than 90 usable mailboxes", async (t) => {
	const { env, sqlite, flags } = await setup(t);
	const insertMailbox = sqlite.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES (?, 'owner', 'd1', ?, 'personal', 1)");
	const insertMessage = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, text_body, status, read, thread_id, created_at) VALUES (?, 'owner', ?, 'inbound', ?, 'friend@example.net', 'owner@example.com', 'Copy', 'Body', 'received', 1, ?, ?)");

	const many = "<many@example.net>";
	for (let i = 0; i < 60; i++) {
		const mailboxId = `mb-copy-${String(i).padStart(2, "0")}`;
		insertMailbox.run(mailboxId, `copy-${i}`);
		insertMessage.run(`copy-${i}`, mailboxId, many, `t-copy-${i}`, 10 + i);
	}
	insertMessage.run("copy-foreign", "mb-stranger", many, "t-copy-foreign", 1);
	insertMessage.run("copy-own", "mb-owner", many, "t-copy-own", 999);
	await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Copy", text: "Answer", inReplyTo: many,
	});
	assert.deepEqual({ ...flags("copy-own") }, { answered: 1, forwarded: 0 });
	assert.equal(flags("copy-00"), undefined, "another mailbox's copy is not marked");
	assert.equal(flags("copy-foreign"), undefined, "an inaccessible copy is not marked");

	const deep = "<deep@example.net>";
	for (let i = 0; i < 95; i++) {
		const mailboxId = `mb-z-${String(i).padStart(3, "0")}`;
		insertMailbox.run(mailboxId, `deep-${i}`);
		if (i === 94) insertMessage.run("deep-source", mailboxId, deep, "t-deep", 1);
	}
	await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Deep", text: "Answer", inReplyTo: deep,
	});
	assert.deepEqual({ ...flags("deep-source") }, { answered: 1, forwarded: 0 });
});

test("a send without an origin makes no origin or mailbox-access queries", async (t) => {
	const { env, sent } = await setup(t);
	const database = env.DB;
	const originalPrepare = database.prepare.bind(database);
	const statements = [];
	database.prepare = (sql) => {
		statements.push(sql);
		return originalPrepare(sql);
	};
	try {
		await app.sendEmail(env, {
			userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
			subject: "No origin", text: "Body",
		});
	} finally {
		database.prepare = originalPrepare;
	}
	assert.equal(sent.length, 1);
	assert.equal(
		statements.some((sql) => /\b(message_flags|mailbox_access|message_draft_origins)\b/i.test(sql)),
		false,
		statements.join("\n"),
	);
	const forbidden = { select() { throw new Error("unexpected query"); } };
	await app.markOriginMessage(forbidden, { userId: "owner", origin: null, inReplyTo: null });
	await app.markOriginMessage(forbidden, { userId: "owner", origin: null, inReplyTo: " " });
});

test("the origin must belong to a mailbox the sender may use, and a scoped key cannot mark outside its scope", async (t) => {
	const { env, sent, flags } = await setup(t);
	await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Foreign", text: "Body", origin: { messageId: "foreign", kind: "reply" },
	});
	assert.equal(sent.length, 1, "the send still succeeds");
	assert.equal(flags("foreign"), undefined);
	await app.sendEmail(env, {
		userId: "owner", mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
		subject: "Re: Project", text: "Body", inReplyTo: "<src-reply@example.net>", allowedMailboxIds: ["mb-stranger"],
	});
	assert.equal(flags("src-reply"), undefined, "a key scoped to another mailbox marks nothing");
});

test("public API send marks a replied-to message by In-Reply-To", async (t) => {
	const { env, publicKey, flags } = await setup(t);
	const response = await app.publicSendRoute.POST(new Request("https://mail.example.com/api/v1/send", {
		method: "POST",
		headers: { Authorization: `Bearer ${publicKey.fullKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			mailboxId: "mb-owner", from: "owner@example.com", to: "friend@example.net",
			subject: "Re: Project", text: "Answer", inReplyTo: "<src-reply@example.net>",
		}),
	}));
	assert.equal(response.status, 200, await response.clone().text());
	assert.deepEqual({ ...flags("src-reply") }, { answered: 1, forwarded: 0 });
	assert.ok(env);
});

test("assistant approval sends the draft and marks its origin", async (t) => {
	const { env, sqlite, flags, sent } = await setup(t);
	const context = { env, user: owner, mailboxId: "mb-owner", origin: "chat" };
	const draft = await app.runEmailTool(context, "draft_reply", { emailId: "src-reply", body: "Thanks", replyAll: false });
	const origin = sqlite.prepare("SELECT source_message_id, kind FROM message_draft_origins WHERE draft_id = ?").get(draft.draftId);
	assert.deepEqual({ ...origin }, { source_message_id: "src-reply", kind: "reply" });
	assert.equal(flags("src-reply"), undefined);
	const request = await app.requestAgentSend(env, owner, draft.draftId, 1);
	const result = await app.confirmAgentSend(env, owner, request.approvalId, "https://mail.example.com");
	assert.equal(result.status, "sent");
	assert.equal(sent.length, 1);
	assert.deepEqual({ ...flags("src-reply") }, { answered: 1, forwarded: 0 });
});

test("MCP approve_send sends the draft and marks its origin", async (t) => {
	const { env, flags, sent } = await setup(t);
	const context = { env, user: owner, mailboxId: "mb-owner", origin: "mcp", mcpKeyId: "key-mcp" };
	const draft = await app.runEmailTool(context, "draft_reply", { emailId: "src-forward", body: "Thanks", replyAll: false });
	const request = await app.requestAgentSend(env, owner, draft.draftId, 1, "key-mcp");
	const result = await app.approveAgentSend(env, principal("key-mcp"), { mailboxId: "mb-owner", approvalId: request.approvalId }, "https://mail.example.com");
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.status, "sent");
	assert.equal(sent.length, 1);
	assert.deepEqual({ ...flags("src-forward") }, { answered: 1, forwarded: 0 });
});

test("JMAP submission marks replied-to mail by In-Reply-To and a forwarded draft by its stored origin", async (t) => {
	const { env, db, sqlite, sent, flags, jmapCtx } = await setup(t);
	const ctx = jmapCtx();
	const call = (methodCalls) => app.processRequest(ctx, {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
		methodCalls,
	});
	const draftId = "draft-jmap-reply";
	sqlite.prepare(`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, private_draft, read, thread_id, in_reply_to, created_at)
		VALUES (?, 'owner', 'mb-owner', 'outbound', 'owner@example.com', 'friend@example.net', 'Re: Project', 'Thanks', 'draft', 1, 1, 't-reply', '<src-reply@example.net>', 10)`).run(draftId);
	const result = await call([["EmailSubmission/set", {
		create: { s: { emailId: draftId, identityId: "mb-owner~owner@example.com" } },
	}, "sub"]]);
	const submission = result.methodResponses[0][1];
	assert.ok(submission.created.s?.id, JSON.stringify(result));
	assert.equal(sent.length, 1);
	assert.deepEqual({ ...flags("src-reply") }, { answered: 1, forwarded: 0 });

	const forwardDraftId = "draft-jmap-forward";
	sqlite.prepare(`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, private_draft, read, thread_id, created_at)
		VALUES (?, 'owner', 'mb-owner', 'outbound', 'owner@example.com', 'friend2@example.net', 'Fwd: Read this', 'FYI', 'draft', 1, 1, 't-fwd', 11)`).run(forwardDraftId);
	sqlite.prepare("INSERT INTO message_draft_origins (draft_id, source_message_id, kind) VALUES (?, 'src-forward', 'forward')").run(forwardDraftId);
	const forwarded = await call([["EmailSubmission/set", {
		create: { f: { emailId: forwardDraftId, identityId: "mb-owner~owner@example.com" } },
	}, "sub2"]]);
	assert.ok(forwarded.methodResponses[0][1].created.f?.id, JSON.stringify(forwarded));
	assert.equal(sent.length, 2);
	assert.deepEqual({ ...flags("src-forward") }, { answered: 0, forwarded: 1 });
	assert.ok(env.DB === env.DB);
	assert.ok(db);
});
