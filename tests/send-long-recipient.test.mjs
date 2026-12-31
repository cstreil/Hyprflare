import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("send-long-recipient", `
	export { sendEmail } from "./src/lib/email/send.ts";
	export { recipientLocalPartOctets, hasLongLocalPart } from "./src/lib/email/recipient-address.ts";
	export { createOutboundFailure, OutboundRecipientError, providerRecipientRefusal, RECIPIENT_REFUSED_CODE, recipientRefusedSubmissionError } from "./src/lib/email/outbound-failure.ts";
`, {});

const LONG = `2_${"a".repeat(77)}@imip.me.com`;

async function fixture(t, { sendingEnabled = true, provider = "resend", sendAs = false } = {}) {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'owner@example.test', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, send_as, created_at) VALUES
			('d1', 'u1', 'example.test', 'z1', 'active', '${provider}', ${sendingEnabled ? 1 : 0}, ${sendAs ? 1 : 0}, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
	`);
	env.BUCKET = memoryBucket();
	const cloudflareSent = [];
	env.EMAIL = { send: async (message) => { cloudflareSent.push(message); return { messageId: `<cf-${cloudflareSent.length}@example.test>` }; } };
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
	return { env, sqlite, cloudflareSent, fetchCalls, errors, input, auditProvider };
}

test("local part length counts octets", async (t) => {
	await fixture(t);
	assert.equal(app.recipientLocalPartOctets("user@example.test"), 4);
	assert.equal(app.hasLongLocalPart("a".repeat(64) + "@example.test"), false);
	assert.equal(app.hasLongLocalPart("a".repeat(65) + "@example.test"), true);
	assert.equal(app.hasLongLocalPart(LONG), true);
});

test("a Resend domain sends a long-local-part recipient through Cloudflare when its sending is enabled", async (t) => {
	const { env, cloudflareSent, fetchCalls, input, auditProvider } = await fixture(t, { sendingEnabled: true });
	await app.sendEmail(env, input({ to: LONG }));
	assert.equal(fetchCalls.length, 0, "Resend was not asked to refuse it");
	assert.equal(cloudflareSent.length, 1);
	assert.deepEqual(cloudflareSent[0].to, [LONG]);
	assert.equal(auditProvider(), "cloudflare");
});

test("without Cloudflare sending the long recipient fails clearly and names the addresses", async (t) => {
	const { env, cloudflareSent, fetchCalls, input } = await fixture(t, { sendingEnabled: false });
	await assert.rejects(app.sendEmail(env, input({ to: LONG })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG]);
		assert.match(error.message, /Resend/);
		assert.match(error.message, /64 characters/);
		assert.match(error.message, /Cloudflare Email Sending/);
		return true;
	});
	assert.equal(cloudflareSent.length, 0);
	assert.equal(fetchCalls.length, 0);
});

test("other mail keeps its domain provider even when Cloudflare sending is enabled", async (t) => {
	const { env, cloudflareSent, fetchCalls, input, auditProvider } = await fixture(t, { sendingEnabled: true });
	await app.sendEmail(env, input({ to: "guest@example.test" }));
	assert.equal(fetchCalls.length, 1);
	assert.equal(cloudflareSent.length, 0);
	assert.equal(auditProvider(), "resend");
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
	const { env, cloudflareSent, fetchCalls, input } = await fixture(t, { sendingEnabled: true, sendAs: true });
	await assert.rejects(app.sendEmail(env, input({ to: LONG })), (error) => {
		assert.equal(error.code, app.RECIPIENT_REFUSED_CODE);
		assert.deepEqual(error.addresses, [LONG]);
		return true;
	});
	assert.equal(cloudflareSent.length, 0);
	assert.equal(fetchCalls.length, 0);
});
