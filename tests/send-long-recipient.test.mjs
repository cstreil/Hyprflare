import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("send-long-recipient", `
	export { sendEmail } from "./src/lib/email/send.ts";
	export { recipientLocalPartOctets, hasLongLocalPart } from "./src/lib/email/recipient-address.ts";
	export { createOutboundFailure, OutboundRecipientError, providerRecipientRefusal, readOutboundFailure, RECIPIENT_REFUSED_CODE, recipientRefusedSubmissionError } from "./src/lib/email/outbound-failure.ts";
`, {});

const LONG = `2_${"a".repeat(77)}@imip.me.com`;
const LONG_CASE = `2_${"B".repeat(77)}@imip.me.com`;
const LONG_THIRD = `2_${"c".repeat(77)}@imip.me.com`;
const PLAIN_FAILURE = /The calendar service of the sender uses an address the mail provider refuses\. Answer by the link in the original mail\./;

async function fixture(t, { sendingEnabled = true, provider = "resend", sendAs = false, refuseRaw = [] } = {}) {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'owner@example.test', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, send_as, created_at) VALUES
			('d1', 'u1', 'example.test', 'z1', 'active', '${provider}', ${sendingEnabled ? 1 : 0}, ${sendAs ? 1 : 0}, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
	`);
	env.BUCKET = memoryBucket();
	const cloudflareSent = [];
	const cloudflareAccepted = [];
	const cloudflareObjectCalls = [];
	const refused = new Set(refuseRaw.map((address) => address.toLowerCase()));
	env.EMAIL = {
		send: async (message) => {
			const rawForm = message && typeof message === "object" && typeof message.from === "string" && typeof message.to === "string" && typeof message.raw === "string";
			if (!rawForm) {
				cloudflareObjectCalls.push(message);
				throw Object.assign(new Error("Invalid email address: Invalid email user"), { code: "E_VALIDATION_ERROR", status: 400 });
			}
			cloudflareSent.push({ from: message.from, to: message.to, raw: message.raw });
			if (refused.has(message.to.toLowerCase())) {
				throw Object.assign(new Error("Invalid email address: Invalid email user"), { code: "E_VALIDATION_ERROR", status: 400 });
			}
			cloudflareAccepted.push({ from: message.from, to: message.to, raw: message.raw });
			return { messageId: `<cf-${cloudflareSent.length}@example.test>` };
		},
	};
	env.OUTBOUND_QUEUE = { send: async () => undefined };
	env.RESEND_API_KEY = "re_test";
	const fetchCalls = [];
	const errors = [];
	globalThis.fetch = async (url, init) => {
		fetchCalls.push({ url: String(url), body: JSON.parse(init.body) });
		const result = errors.shift();
		if (result) return new Response(JSON.stringify(result.body), { status: result.status, headers: { "Content-Type": "application/json" } });
		return new Response(JSON.stringify({ id: "email_1" }), { status: 200, headers: { "Content-Type": "application/json" } });
	};
	t.after(() => { delete globalThis.fetch; });
	const input = (overrides = {}) => ({ userId: "u1", mailboxId: "mb1", from: "owner@example.test", to: "guest@example.test", subject: "Hi", text: "Hello", ...overrides });
	const auditProvider = () => {
		const row = sqlite.prepare("SELECT metadata FROM audit_logs WHERE action = 'email.send' ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
		return row ? JSON.parse(row.metadata).provider : null;
	};
	const lastJob = () => {
		const row = sqlite.prepare("SELECT status, error FROM outbound_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
		return { ...row, failure: row?.error ? JSON.parse(row.error) : null };
	};
	const message = (id) => sqlite.prepare("SELECT status, provider_message_id, thread_id FROM messages WHERE id = ? AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1").get(id);
	return { env, sqlite, cloudflareSent, cloudflareAccepted, cloudflareObjectCalls, fetchCalls, errors, input, auditProvider, lastJob, message };
}

function header(raw, name) {
	return new RegExp(`^${name}:\\s*(.*)$`, "im").exec(raw)?.[1]?.trim();
}

function mimeParts(raw, boundary) {
	return raw.split(`--${boundary}`).slice(1, -1).map((part) => {
		const trimmed = part.replace(/^\r\n/, "");
		const split = trimmed.indexOf("\r\n\r\n");
		return { headers: trimmed.slice(0, split), body: trimmed.slice(split + 4).replace(/\r?\n$/, "") };
	});
}

const decodeBase64 = (body) => Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");

test("local part length counts octets", async (t) => {
	await fixture(t);
	assert.equal(app.recipientLocalPartOctets("user@example.test"), 4);
	assert.equal(app.hasLongLocalPart("a".repeat(64) + "@example.test"), false);
	assert.equal(app.hasLongLocalPart("a".repeat(65) + "@example.test"), true);
	assert.equal(app.hasLongLocalPart(LONG), true);
});

test("a Resend domain sends a long-local-part recipient through the Cloudflare raw binding when its sending is enabled", async (t) => {
	const { env, cloudflareSent, cloudflareAccepted, cloudflareObjectCalls, fetchCalls, input, auditProvider, message } = await fixture(t, { sendingEnabled: true });
	const sent = await app.sendEmail(env, input({ to: LONG_CASE }));
	assert.equal(fetchCalls.length, 0, "Resend was not asked to refuse it");
	assert.equal(cloudflareObjectCalls.length, 0, "the Cloudflare object form is never used for a long recipient");
	assert.equal(cloudflareSent.length, 1);
	assert.equal(cloudflareAccepted.length, 1);
	assert.equal(cloudflareSent[0].from, "owner@example.test");
	assert.equal(cloudflareSent[0].to, LONG_CASE);
	const raw = cloudflareSent[0].raw;
	assert.equal(header(raw, "To"), LONG_CASE, "the To header keeps the recipient's case");
	assert.match(header(raw, "From"), /owner@example\.test/);
	assert.doesNotMatch(raw, /^Bcc:/mi);
	const messageId = header(raw, "Message-ID");
	assert.equal(messageId, `<${sent.messageId}@example.test>`);
	assert.equal(message(sent.messageId).status, "sent");
	assert.equal(message(sent.messageId).provider_message_id, messageId);
	assert.equal(auditProvider(), "cloudflare");
});

test("a raw Cloudflare refusal fails in plain words, stores the provider reference, and never tries the object form", async (t) => {
	const { env, sqlite, cloudflareSent, cloudflareObjectCalls, fetchCalls, input, lastJob } = await fixture(t, { sendingEnabled: true, refuseRaw: [LONG_CASE] });
	await assert.rejects(app.sendEmail(env, input({ to: LONG_CASE })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG_CASE]);
		assert.match(error.message, PLAIN_FAILURE);
		return true;
	});
	assert.equal(cloudflareSent.length, 1, "the raw form was tried once");
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(fetchCalls.length, 0);
	const job = lastJob();
	assert.equal(job.status, "failed");
	assert.equal(job.failure.kind, "rejected");
	assert.equal(job.failure.reference, "Cloudflare Email");
	assert.match(job.failure.detail, PLAIN_FAILURE);
	assert.match(job.failure.detail, /Invalid email user/, "the log keeps what the provider answered");
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE direction = 'outbound' ORDER BY created_at DESC, rowid DESC LIMIT 1").get().status, "failed",
		"a normal web/API send keeps its failed row for the failed-send view and retry");
});

test("a sending limit on the raw way is reported as it is, not as a refused address", async (t) => {
	const { env, input, lastJob } = await fixture(t, { sendingEnabled: true });
	env.EMAIL.send = async () => { throw Object.assign(new Error("Daily sending limit exceeded"), { code: "E_DAILY_LIMIT_EXCEEDED" }); };
	await assert.rejects(app.sendEmail(env, input({ to: LONG })), (error) => {
		assert.notEqual(error.code, app.RECIPIENT_REFUSED_CODE);
		return /Daily sending limit/.test(error.message);
	});
	assert.match(lastJob().failure.detail, /Daily sending limit/);
});

test("without Cloudflare sending the long recipient fails in plain words and records the Resend provider", async (t) => {
	const { env, cloudflareSent, cloudflareObjectCalls, fetchCalls, input, lastJob } = await fixture(t, { sendingEnabled: false });
	await assert.rejects(app.sendEmail(env, input({ to: LONG })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG]);
		assert.match(error.message, PLAIN_FAILURE);
		return true;
	});
	assert.equal(cloudflareSent.length, 0);
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(fetchCalls.length, 0);
	const job = lastJob();
	assert.equal(job.failure.kind, "rejected");
	assert.equal(job.failure.reference, "Resend");
	assert.match(job.failure.detail, PLAIN_FAILURE);
});

test("a Cloudflare domain sends long recipients through the raw binding instead of the object form", async (t) => {
	const { env, cloudflareSent, cloudflareObjectCalls, fetchCalls, input, auditProvider } = await fixture(t, { provider: "cloudflare", sendingEnabled: false });
	await app.sendEmail(env, input({ to: LONG_CASE }));
	assert.equal(fetchCalls.length, 0);
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(cloudflareSent.length, 1);
	assert.equal(cloudflareSent[0].to, LONG_CASE);
	assert.equal(auditProvider(), "cloudflare");
});

test("other mail keeps its domain provider even when Cloudflare sending is enabled", async (t) => {
	const { env, cloudflareSent, cloudflareObjectCalls, fetchCalls, input, auditProvider } = await fixture(t, { sendingEnabled: true });
	await app.sendEmail(env, input({ to: "guest@example.test" }));
	assert.equal(fetchCalls.length, 1);
	assert.equal(cloudflareSent.length, 0);
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(auditProvider(), "resend");
});

test("a message mixing a long address with other recipients is refused clearly before anything is sent", async (t) => {
	const { env, cloudflareSent, cloudflareObjectCalls, fetchCalls, input, lastJob } = await fixture(t, { sendingEnabled: true });
	await assert.rejects(app.sendEmail(env, input({ to: [LONG, "guest@example.test"] })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG]);
		assert.match(error.message, /together with other recipients/);
		assert.match(error.message, /own message/);
		return true;
	});
	assert.equal(fetchCalls.length, 0);
	assert.equal(cloudflareSent.length, 0);
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(lastJob().failure.reference, "Cloudflare Email");
});

test("every long recipient gets exactly one copy, Bcc stays out of the headers, and a failure names only its recipient", async (t) => {
	const { env, cloudflareSent, cloudflareAccepted, cloudflareObjectCalls, fetchCalls, input, lastJob } = await fixture(t, { sendingEnabled: true, refuseRaw: [LONG_THIRD] });
	await assert.rejects(app.sendEmail(env, input({ to: LONG_CASE, cc: [LONG], bcc: [LONG_THIRD] })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG_THIRD], "only the refused recipient is reported");
		assert.match(error.message, PLAIN_FAILURE);
		return true;
	});
	assert.equal(fetchCalls.length, 0);
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.deepEqual(cloudflareSent.map(({ to }) => to), [LONG_CASE, LONG, LONG_THIRD]);
	assert.deepEqual(cloudflareAccepted.map(({ to }) => to), [LONG_CASE, LONG]);
	for (const { to, raw } of cloudflareSent) {
		assert.equal(header(raw, "To"), LONG_CASE);
		assert.equal(header(raw, "Cc"), LONG);
		assert.doesNotMatch(raw, /^Bcc:/mi);
		assert.ok(!raw.includes(LONG_THIRD), `${to} never sees the Bcc address in the MIME`);
	}
	const job = lastJob();
	assert.equal(job.failure.reference, "Cloudflare Email");
	assert.equal(job.failure.retrySafe, false, "a partial delivery is not replayed for the recipients that already got it");
});

test("a calendar reply is sent with an inline calendar alternative, the .ics attachment, and the exact address case", async (t) => {
	const { env, cloudflareSent, cloudflareObjectCalls, input } = await fixture(t, { sendingEnabled: true });
	const ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:abc\r\nORGANIZER:mailto:" + LONG_CASE + "\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:Owner@Example.Test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
	await app.sendEmail(env, input({
		from: "Owner@Example.Test",
		to: LONG_CASE,
		subject: "Accepted: Design review",
		text: "Owner@Example.Test accepted: Design review",
		attachments: [{ filename: "reply.ics", type: "text/calendar; method=REPLY; charset=utf-8", content: new TextEncoder().encode(ics).buffer, disposition: "attachment" }],
	}));
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(cloudflareSent.length, 1);
	const raw = cloudflareSent[0].raw;
	assert.equal(cloudflareSent[0].to, LONG_CASE);
	assert.equal(header(raw, "To"), LONG_CASE);
	assert.equal(header(raw, "Message-ID")?.endsWith("@example.test>"), true);
	const mixedBoundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(raw)?.[1];
	assert.ok(mixedBoundary, raw);
	const mixedParts = mimeParts(raw, mixedBoundary);
	assert.equal(mixedParts.length, 2);
	const alternative = mixedParts[0];
	const alternativeBoundary = /multipart\/alternative; boundary="([^"]+)"/.exec(alternative.headers)?.[1];
	assert.ok(alternativeBoundary, alternative.headers);
	const alternativeParts = mimeParts(alternative.body, alternativeBoundary);
	assert.equal(alternativeParts.length, 2);
	assert.match(alternativeParts[0].headers, /^Content-Type: text\/plain; charset=utf-8$/m);
	assert.match(decodeBase64(alternativeParts[0].body), /Owner@Example\.Test accepted: Design review/);
	assert.match(alternativeParts[1].headers, /^Content-Type: text\/calendar; method=REPLY; charset=utf-8$/m);
	assert.equal(decodeBase64(alternativeParts[1].body), ics);
	const attachment = mixedParts[1];
	assert.match(attachment.headers, /^Content-Type: text\/calendar; method=REPLY; charset=utf-8; name="reply\.ics"$/m);
	assert.match(attachment.headers, /^Content-Disposition: attachment; filename="reply\.ics"$/m);
	assert.equal(decodeBase64(attachment.body), ics);
	assert.ok(!raw.includes("Bcc:"));
});

test("a provider recipient refusal becomes OutboundRecipientError with the refused addresses", async (t) => {
	const { env, fetchCalls, errors, input, sqlite } = await fixture(t, { sendingEnabled: false });
	errors.push({ status: 422, body: { message: 'Invalid "to" field.', name: "validation_error" } });
	await assert.rejects(app.sendEmail(env, input({ to: "Bad <bad@example.net>" })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, ["bad@example.net"]);
		assert.match(error.message, /Invalid "to" field/);
		return true;
	});
	assert.equal(fetchCalls.length, 1);
	const job = sqlite.prepare("SELECT error, status FROM outbound_jobs ORDER BY created_at DESC LIMIT 1").get();
	assert.equal(job.status, "failed");
	assert.match(job.error, /Invalid/);
	const submission = app.recipientRefusedSubmissionError({ addresses: ["bad@example.net"], message: 'Resend: Invalid "to" field.' }, ["Bad <Bad@Example.Net>"]);
	assert.deepEqual(submission, { type: "invalidRecipients", description: 'Resend: Invalid "to" field.', invalidRecipients: ["Bad@Example.Net"] });
});

test("temporary SMTP refusals stay temporary and plan restrictions keep their reference", async (t) => {
	await fixture(t);
	const fields = { to: ["guest@example.test"] };
	const greylisted = Object.assign(new Error("SMTP RCPT TO failed: 450 4.2.0 Greylisted"), { responseCode: 450 });
	assert.equal(app.providerRecipientRefusal(greylisted, fields), null);
	const temporary = app.createOutboundFailure(greylisted, true);
	assert.equal(temporary.kind, "temporary");
	assert.equal(temporary.reference, "SMTP 450");
	const refused = app.providerRecipientRefusal(Object.assign(new Error("SMTP RCPT TO failed: 550 5.1.1 No such user"), { responseCode: 550 }), fields);
	assert.ok(refused);
	assert.deepEqual(refused.addresses, ["guest@example.test"]);
	const rejected = app.createOutboundFailure(refused, true);
	assert.equal(rejected.kind, "rejected");
	assert.equal(rejected.reference, "SMTP 550");
	const plan = Object.assign(new Error("Cloudflare Email Sending failed (403): 10208 recipient plan restricted"), { code: 10208, status: 403 });
	assert.equal(app.providerRecipientRefusal(plan, fields), null, "plan restrictions are not blamed on the recipient");
	const planFailure = app.createOutboundFailure(plan, true);
	assert.deepEqual([planFailure.kind, planFailure.reference], ["rejected", "Cloudflare 10208"]);
	const stored = app.readOutboundFailure(JSON.stringify({ ...planFailure, reference: "Cloudflare Email" }), "job-1");
	assert.equal(stored.reference, "Cloudflare Email");
	const storedResend = app.readOutboundFailure(JSON.stringify({ ...planFailure, reference: "Resend" }), "job-1");
	assert.equal(storedResend.reference, "Resend");
});

test("a From or Reply-To validation error never blames the To recipients", async (t) => {
	await fixture(t);
	const fields = { to: ["guest@example.test"], cc: ["cc@example.test"], bcc: ["bcc@example.test"] };
	assert.equal(app.providerRecipientRefusal(Object.assign(new Error("Resend: Invalid `from` field. The email address needs to be a valid email address."), { status: 422, name: "validation_error" }), fields), null);
	assert.equal(app.providerRecipientRefusal(new Error("Resend: Invalid `reply_to` field."), fields), null);
	assert.equal(app.providerRecipientRefusal(Object.assign(new Error("Invalid `from` field. The email address needs to be a valid email address."), { code: "E_VALIDATION_ERROR" }), fields), null);
	const cc = app.providerRecipientRefusal(Object.assign(new Error('Resend: Invalid "cc" field.'), { status: 422, name: "validation_error" }), fields);
	assert.ok(cc);
	assert.deepEqual(cc.addresses, ["cc@example.test"]);
});

test("a send-as domain is never sent through the Cloudflare fallback", async (t) => {
	const { env, cloudflareSent, cloudflareObjectCalls, fetchCalls, input, lastJob } = await fixture(t, { sendingEnabled: true, sendAs: true });
	await assert.rejects(app.sendEmail(env, input({ to: LONG })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG]);
		assert.match(error.message, PLAIN_FAILURE);
		return true;
	});
	assert.equal(cloudflareSent.length, 0);
	assert.equal(cloudflareObjectCalls.length, 0);
	assert.equal(fetchCalls.length, 0);
	assert.equal(lastJob().failure.reference, "Resend");
});

test("a post-acceptance bookkeeping failure still resolves the send as sent", async (t) => {
	const { env, sqlite, fetchCalls, input } = await fixture(t);
	sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit down'); END;");
	const logs = [];
	t.mock.method(console, "error", (...args) => logs.push(args.map(String).join(" ")));
	const result = await app.sendEmail(env, input({ to: "guest@example.test" }));
	assert.ok(result.messageId);
	assert.equal(fetchCalls.length, 1);
	const row = sqlite.prepare("SELECT status, provider_message_id FROM messages WHERE direction = 'outbound' ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
	assert.equal(row.status, "sent");
	assert.ok(row.provider_message_id);
	assert.ok(logs.some((line) => line.includes("Post-send bookkeeping failed")));
});
