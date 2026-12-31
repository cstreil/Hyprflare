import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.__rulesEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.__rulesUser ?? null} export async function requireUser(){ if(!globalThis.__rulesUser) throw new Error('Unauthorized'); return globalThis.__rulesUser }",
	"@/lib/auth/webauthn/authorize": "export async function authorizeSecurityChange(_env,_user,_token,input,action){ (globalThis.__proofCalls ??= []).push({ input, action }); return !!globalThis.__allowProof }",
	"@/lib/api/auth": "export async function requireSessionUser(){ return { user: globalThis.__rulesUser, error: null } }",
};

const { app, newDatabase } = await loadApp("routing-rule-definitions", `
	export * as rules from "./src/app/api/routing-rules/route.ts";
	export * as rule from "./src/app/api/routing-rules/[id]/route.ts";
	export * as enabled from "./src/app/api/routing-rules/[id]/enabled/route.ts";
	export * as order from "./src/app/api/routing-rules/order/route.ts";
	export * as apply from "./src/app/api/routing-rules/apply/route.ts";
	export * as domainRules from "./src/app/api/routing-rules/domain/route.ts";
	export * as domainRule from "./src/app/api/routing-rules/domain/[id]/route.ts";
	export * as folder from "./extensions/plugin-app-email/src/routes/folders/[id]/route.ts";
	export * as label from "./extensions/plugin-app-email/src/routes/labels/[id]/route.ts";
	export { resolveInboxRuleActions, resolveInboundAddress, matchesRule } from "./src/lib/email/routing.ts";
	export { matchesConditions, normalizeRuleDefinition, toStoredRuleColumns, conditionsFromRow, actionsFromRow, normalizeRuleRow, RuleDefinitionError } from "./src/lib/email/rule-definition.ts";
	export { processInboundMessage } from "./extensions/plugin-app-email/src/system/lib/incoming/process.ts";
	export { applyMessageActionForUser, undoMessageActionForUser } from "./src/lib/messages/actions/service.ts";
	export { placeOf } from "./src/lib/messages/place.ts";
	export { changeTools, applyChange } from "./src/lib/agent/change-tools.ts";
	export { blockContact, blockSenderDomain } from "./src/lib/contacts/service.ts";
	export { intakeIncomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/intake.ts";
	export { handleIncomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/handler.ts";
	export { decodeEncodedWords, decodeEncodedWordsWithStatus } from "./src/lib/email/encoded-words.ts";
	export { listMailboxRules } from "./src/lib/email/routing.ts";
`, { mocks });

const users = {
	admin: { id: "admin", email: "admin@example.com", role: "admin", isPrimaryAdmin: true },
	delegate: { id: "delegate", email: "delegate@example.com", role: "user" },
	author: { id: "author", email: "author@example.com", role: "user" },
};

const seed = (permission = "full_access") => `${sharedMailboxSeed(permission)}
	INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES
		('f1', 'admin', 'mb-team', 'Projekte', 1),
		('f2', 'admin', 'mb-admin', 'Archiv', 2),
		('fd', 'delegate', 'mb-delegate', 'Fremd', 3);
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
		('l1', 'admin', 'mb-team', 'Kunden', '#2563eb', 'kunden', 0, 1),
		('l2', 'admin', 'mb-admin', 'Wichtig', '#dc2626', 'wichtig', 1, 2),
		('l2t', 'admin', 'mb-team', 'Team-Wichtig', '#dc2626', 'team-wichtig', 1, 2),
		('ld', 'delegate', 'mb-delegate', 'Fremd', '#16a34a', 'fremd', 0, 3);
	UPDATE domains SET sending_provider = 'cloudflare' WHERE id = 'domain-1';
	UPDATE mailboxes SET auto_reply_enabled = 1, auto_reply_subject = 'Away', auto_reply_body = 'On vacation' WHERE id IN ('mb-admin', 'mb-team');
`;

async function setup(t, { permission = "full_access", user = "admin" } = {}) {
	const fixture = await newDatabase(t, seed(permission));
	fixture.env.MAILFLARE_RUNTIME = "node";
	fixture.env.CF_TOKEN = "test-secret";
	fixture.env.BUCKET = memoryBucket();
	fixture.sent = [];
	fixture.realtime = [];
	fixture.env.EMAIL = { send: async (message) => { fixture.sent.push(message); return { messageId: `<out-${fixture.sent.length}@example.com>` }; } };
	fixture.env.REALTIME = { getByName: () => ({ fetch: async () => { fixture.realtime.push(1); return new Response(null, { status: 204 }); } }) };
	fixture.env.AGENT_QUEUE = { send: async () => {} };
	fixture.env.INBOUND_QUEUE = { send: async () => {} };
	globalThis.__rulesEnv = fixture.env;
	globalThis.__rulesUser = users[user];
	globalThis.__allowProof = false;
	globalThis.__proofCalls = [];
	t.after(() => {
		delete globalThis.__rulesEnv;
		delete globalThis.__rulesUser;
		delete globalThis.__allowProof;
		delete globalThis.__proofCalls;
	});
	return fixture;
}

const req = (path, method = "GET", body, headers = {}) => new Request(`https://mail.test${path}`, {
	method,
	headers: { "Content-Type": "application/json", ...headers },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const ctx = (id) => ({ params: Promise.resolve({ id }) });
const send = async (handler, method, path, body, id = "none") => {
	const response = await handler[method](req(path, method, body), ctx(id));
	return { status: response.status, body: await response.json().catch(() => null) };
};
const definition = (overrides = {}) => ({
	mailboxId: "mb-team",
	match: "all",
	conditions: [{ field: "sender", operator: "contains", value: "a@example.net" }],
	actions: { place: "folder:f1", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false },
	continueRules: false,
	...overrides,
});

function rawMail({ from, to, subject, cc, body = "Hello", headers = [] }) {
	return new TextEncoder().encode([
		`From: ${from}`,
		`To: ${to}`,
		...(cc ? [`Cc: ${cc}`] : []),
		`Subject: ${subject}`,
		`Message-ID: <${Math.random().toString(36).slice(2)}@example.test>`,
		...headers,
		"",
		body,
		"",
	].join("\r\n")).buffer;
}


function guardParameters(t, database) {
	const prepare = database.prepare.bind(database);
	t.mock.method(database, "prepare", (query) => {
		const statement = prepare(query);
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => {
			assert.ok(values.length <= 100, `statement binds ${values.length} parameters (max 100): ${query}`);
			return bind(...values);
		};
		return statement;
	});
}

function rawEmail({ from, to, subject, body = "Hello" }) {
	return new TextEncoder().encode([`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${Math.random().toString(36).slice(2)}@example.test>`, "", body, ""].join("\r\n")).buffer;
}

test("matching covers every field and operator, negatives with several recipients, umlauts, all/any and broken conditions", async (t) => {
	await setup(t);
	const context = {
		envelopeFrom: "bounce@example.net",
		fromAddress: "Anna Müller <anna@example.test>",
		fromName: "Anna Müller",
		envelopeTo: "team@example.com",
		headerTo: "Team <team@example.com>, Chef <chef@example.org>",
		headerCc: "Kopie <kopie@example.de>",
		subject: "Überweisung für März",
		content: "Der Betrag ist überwiesen.",
		headers: { "List-Unsubscribe": "<mailto:unsub@example.test>", "Precedence": "bulk" },
		hasAttachment: true,
		sizeKb: 25,
	};
	const match = (field, operator, value, override = {}) => app.matchesConditions({ match: "all", items: [{ field, operator, value }] }, { ...context, ...override });
	assert.equal(match("email", "contains", "anna@example.test"), true);
	assert.equal(match("sender", "exact", "anna@example.test"), true);
	assert.equal(match("sender_name", "contains", "müller"), true);
	assert.equal(match("sender_name", "not_contains", " Müller "), false);
	assert.equal(match("recipient", "contains", "chef@example.org"), true);
	assert.equal(match("recipient", "contains", "kopie@example.de"), true);
	assert.equal(match("recipient", "not_contains", "chef@example.org"), false, "a negative operator matches none of several recipients");
	assert.equal(match("recipient", "not_contains", "niemand@example.test"), true);
	assert.equal(match("recipient", "starts_with", "kopie@"), true);
	assert.equal(match("recipient", "ends_with", "@example.de"), true);
	assert.equal(match("title", "contains", "märz"), true);
	assert.equal(match("title", "not_contains", "überweisung"), false);
	assert.equal(match("title", "exact", "überweisung für märz"), true);
	assert.equal(match("title", "not_exact", "überweisung für märz"), false);
	assert.equal(match("content", "contains", "betrag"), true);
	assert.equal(match("attachment", "is", ""), true);
	assert.equal(match("attachment", "is_not", ""), false);
	assert.equal(match("attachment", "is", "", { hasAttachment: false }), false);
	assert.equal(match("attachment", "is_not", "", { hasAttachment: false }), true);
	assert.equal(match("size", "greater", "24"), true);
	assert.equal(match("size", "greater", "25"), false);
	assert.equal(match("size", "less", "26"), true);
	assert.equal(match("size", "less", "25"), false);
	assert.equal(match("mail_type", "is", "bulk"), true);
	assert.equal(match("mail_type", "is_not", "bulk"), false);
	assert.equal(match("mail_type", "is_not", "bulk", { headers: {} }), true);
	assert.equal(match("mail_type", "is_not", "bulk", { headers: undefined }), false, "unavailable headers never match, also when negated");
	assert.equal(match("unknown_field", "contains", "x"), false);
	assert.equal(match("unknown_field", "not_contains", "x"), false, "a broken condition never matches, also negated");
	assert.equal(match("title", "not_contains", ""), false);
	// all / any and broken conditions in an all rule.
	assert.equal(app.matchesConditions({ match: "any", items: [{ field: "title", operator: "contains", value: "märz" }, { field: "sender_name", operator: "contains", value: "müller" }] }, context), true);
	assert.equal(app.matchesConditions({ match: "all", items: [{ field: "title", operator: "contains", value: "märz" }, { field: "sender_name", operator: "not_contains", value: "müller" }] }, context), false);
	assert.equal(app.matchesConditions({ match: "all", items: [{ field: "title", operator: "contains", value: "märz" }, { field: "unknown_field", operator: "contains", value: "x" }] }, context), false);
	assert.equal(app.matchesConditions({ match: "all", items: [] }, context), false);
});

test("old rows and old bodies keep working; GET adds normalized fields and keeps running order", async (t) => {
	const { sqlite } = await setup(t);
	sqlite.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, folder_id, label_ids, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at) VALUES
			('old1', 'admin', 'domain-1', 'mailbox', 'mb-team', 'f1', '["l1"]', '*', 'email', 'contains', '*', 'store', 1, 5, 1),
			('old2', 'admin', 'domain-1', 'mailbox', 'mb-team', NULL, '[]', 'a@example.net', 'email', 'exact', 'a@example.net', 'trash', 1, 10, 2);
	`);
	const listed = await send(app.rules, "GET", "/api/routing-rules?mailboxId=mb-team");
	assert.equal(listed.status, 200);
	assert.deepEqual(listed.body.rules.map((item) => item.id), ["old2", "old1"]);
	const old1 = listed.body.rules.find((item) => item.id === "old1");
	assert.equal(old1.match, "all");
	assert.deepEqual(old1.conditions, [{ field: "email", operator: "contains", value: "*" }]);
	assert.deepEqual(old1.actions, { place: "folder:f1", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false });
	assert.deepEqual(old1.labelIds, ["l1"]);
	assert.equal(old1.conditionsRaw, undefined);
	const old2 = listed.body.rules.find((item) => item.id === "old2");
	assert.deepEqual(old2.conditions, [{ field: "email", operator: "exact", value: "a@example.net" }]);

	// Old body create and patch store the old form with both new columns null.
	const base = { mailboxId: "mb-team", matchField: "email", matchOperator: "contains", matchValue: "x@example.net", priority: 3 };
	const created = await send(app.rules, "POST", "/api/routing-rules", { ...base, folderId: "f1", labelIds: ["l1"] });
	assert.equal(created.status, 200);
	assert.equal(created.body.folderId, "f1");
	assert.deepEqual(created.body.labelIds, ["l1"]);
	const row = sqlite.prepare("SELECT conditions, options, pattern, match_value, action, folder_id FROM routing_rules WHERE id = ?").get(created.body.id);
	assert.deepEqual({ ...row }, { conditions: null, options: null, pattern: "x@example.net", match_value: "x@example.net", action: "store", folder_id: "f1" });
	const patched = await send(app.rule, "PATCH", `/api/routing-rules/${created.body.id}`, { ...base, matchValue: "y@example.net", destination: "spam", labelIds: ["l1"], priority: 4 }, created.body.id);
	assert.equal(patched.status, 200);
	assert.deepEqual(patched.body.labelIds, []);
	assert.equal(sqlite.prepare("SELECT action, label_ids, conditions FROM routing_rules WHERE id = ?").get(created.body.id).action, "spam");
	// Old match semantics unchanged: exact sender, "email" and "*" still match.
	assert.equal(app.matchesRule({ pattern: "a@example.net", matchField: "email", matchOperator: "exact", matchValue: "a@example.net" }, { toAddress: "team@example.com", fromAddress: "Anna <a@example.net>" }), true);
	assert.equal(app.matchesRule({ pattern: "*", matchField: "title", matchOperator: "contains", matchValue: "*" }, { toAddress: "team@example.com", subject: "Anything" }), true);
});

test("new definitions validate, store legacy-safe forms, enforce limits, order and permissions", async (t) => {
	const { sqlite } = await setup(t);
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		name: "Kunden",
		conditions: [
			{ field: "recipient", operator: "not_contains", value: "spam@example.test" },
			{ field: "title", operator: "contains", value: "Rechnung" },
		],
		match: "any",
		actions: { place: "folder:f1", labelIds: ["l1"], markRead: true, star: true, forwardTo: null, keepCopy: false },
		continueRules: true,
	}));
	assert.equal(created.status, 200);
	assert.equal(created.body.id.startsWith("rule"), true);
	assert.equal(created.body.match, "any");
	assert.equal(created.body.continueRules, true);
	assert.deepEqual(created.body.actions, { place: "folder:f1", labelIds: ["l1"], markRead: true, star: true, forwardTo: null, keepCopy: false });
	const stored = sqlite.prepare("SELECT conditions, options, pattern, match_value, action, folder_id, label_ids FROM routing_rules WHERE id = ?").get(created.body.id);
	assert.equal(stored.pattern, "");
	assert.equal(stored.match_value, "");
	assert.deepEqual(JSON.parse(stored.options), { markRead: true, star: true, continue: true });
	assert.deepEqual(JSON.parse(stored.conditions), { match: "any", items: [{ field: "recipient", operator: "not_contains", value: "spam@example.test" }, { field: "title", operator: "contains", value: "Rechnung" }] });

	// A rule the old columns can express is stored in the old form.
	const legacy = await send(app.rules, "POST", "/api/routing-rules", definition({
		conditions: [{ field: "email", operator: "starts_with", value: "news@" }],
		actions: { place: "folder:f1", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	assert.equal(legacy.status, 200);
	const legacyRow = sqlite.prepare("SELECT conditions, options, match_field, match_operator, match_value, pattern FROM routing_rules WHERE id = ?").get(legacy.body.id);
	assert.deepEqual({ ...legacyRow }, { conditions: null, options: null, match_field: "email", match_operator: "starts_with", match_value: "news@", pattern: "news@" });

	// Validation codes.
	const bad = [
		[{ ...definition(), conditions: [] }, "conditions_count"],
		[{ ...definition(), conditions: [{ field: "title", operator: "is", value: "x" }] }, "invalid_operator"],
		[{ ...definition(), conditions: [{ field: "title", operator: "contains", value: "x".repeat(501) }] }, "value_too_long"],
		[{ ...definition(), actions: { place: "spam", labelIds: ["l1"], markRead: true, star: true, forwardTo: "me@example.com", keepCopy: true } }, null],
		[{ ...definition(), actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false } }, "action_required"],
		[{ ...definition(), conditions: [{ field: "mail_type", operator: "is", value: "bulk" }], actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: false } }, "mail_type_unsafe_action"],
		[{ ...definition(), actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: "outside@example.net", keepCopy: true }, conditions: [{ field: "attachment", operator: "is", value: "" }] }, "forward_condition_unsupported"],
		[{ ...definition(), actions: { place: "folder:fremd", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false } }, "folder_not_found"],
		[{ ...definition(), actions: { place: "folder:f1", labelIds: ["ld"], markRead: false, star: false, forwardTo: null, keepCopy: false } }, "label_not_found"],
	];
	for (const [body, code] of bad) {
		const result = await send(app.rules, "POST", "/api/routing-rules", body);
		if (code === null) {
			assert.equal(result.status, 200, JSON.stringify(result.body));
			continue;
		}
		assert.equal(result.body?.code, code, JSON.stringify({ body, result }));
		assert.ok(result.status >= 400);
	}
	const spamStripped = sqlite.prepare("SELECT action, label_ids, folder_id, options FROM routing_rules WHERE action = 'spam' ORDER BY created_at DESC LIMIT 1").get();
	assert.deepEqual({ ...spamStripped }, { action: "spam", label_ids: "[]", folder_id: null, options: null });

	// Permission checks: read-only and send-on-behalf cannot use any rule route.
	await setup(t, { permission: "read_only", user: "delegate" });
	assert.equal((await send(app.rules, "GET", "/api/routing-rules?mailboxId=mb-team")).status, 404);
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", definition())).status, 404);
	assert.equal((await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true })).status, 404);
	assert.equal((await send(app.order, "PUT", "/api/routing-rules/order", { mailboxId: "mb-team", ruleIds: [] })).status, 404);
	await setup(t, { permission: "send_on_behalf", user: "author" });
	assert.equal((await send(app.rules, "POST", "/api/routing-rules", definition())).status, 404);
	// Foreign mailbox through delegate on another mailbox.
	const foreign = await setup(t, { permission: "full_access", user: "delegate" });
	const foreignRule = await send(app.rules, "POST", "/api/routing-rules", definition({ mailboxId: "mb-admin", conditions: [{ field: "sender", operator: "contains", value: "x" }], actions: { place: "folder:f2", labelIds: ["l2"], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	assert.equal(foreignRule.status, 404);
	assert.equal(foreign.sqlite.prepare("SELECT count(*) AS n FROM routing_rules WHERE mailbox_id = 'mb-admin'").get().n, 0);
	const own = await send(app.rules, "POST", "/api/routing-rules", definition({ mailboxId: "mb-delegate", actions: { place: "folder:fd", labelIds: ["ld"], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	assert.equal(own.status, 200);
	const foreignFolder = await send(app.rule, "PATCH", `/api/routing-rules/${own.body.id}`, definition({ mailboxId: "mb-delegate", actions: { place: "folder:f1", labelIds: ["ld"], markRead: false, star: false, forwardTo: null, keepCopy: false } }), own.body.id);
	assert.equal(foreignFolder.status, 404);
	assert.equal(foreignFolder.body.code, "folder_not_found");
	const foreignLabel = await send(app.rule, "PATCH", `/api/routing-rules/${own.body.id}`, definition({ mailboxId: "mb-delegate", actions: { place: "folder:fd", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false } }), own.body.id);
	assert.equal(foreignLabel.status, 404);
	assert.equal(foreignLabel.body.code, "label_not_found");

	// Order: all mailbox rules once, else 409; list follows running order.
	const admin = await setup(t, { permission: "full_access", user: "admin" });
	const a = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions: [{ field: "title", operator: "contains", value: "A" }], actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	const b = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions: [{ field: "title", operator: "contains", value: "B" }], actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	const c = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions: [{ field: "title", operator: "contains", value: "C" }], actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	assert.equal((await send(app.order, "PUT", "/api/routing-rules/order", { mailboxId: "mb-team", ruleIds: [a.body.id, b.body.id] })).status, 409);
	assert.equal((await send(app.order, "PUT", "/api/routing-rules/order", { mailboxId: "mb-team", ruleIds: [a.body.id, b.body.id, c.body.id, "missing"] })).status, 409);
	const ordered = await send(app.order, "PUT", "/api/routing-rules/order", { mailboxId: "mb-team", ruleIds: [c.body.id, a.body.id, b.body.id] });
	assert.equal(ordered.status, 200);
	const list = await send(app.rules, "GET", "/api/routing-rules?mailboxId=mb-team");
	assert.deepEqual(list.body.rules.map((item) => item.id), [c.body.id, a.body.id, b.body.id]);

	// 100 rules per mailbox for new rules.
	const insert = admin.sqlite.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at, conditions, options) VALUES (?, 'admin', 'domain-1', 'mailbox', 'mb-admin', '', 'email', 'contains', '', 'store', 1, 0, 1, ?, ?)");
	const conditions = JSON.stringify({ match: "all", items: [{ field: "title", operator: "contains", value: "x" }] });
	const options = JSON.stringify({ markRead: true });
	for (let index = 0; index < 100; index += 1) insert.run(`bulk${index}`, conditions, options);
	const tooMany = await send(app.rules, "POST", "/api/routing-rules", definition({ mailboxId: "mb-admin", actions: { place: "folder:f2", labelIds: ["l2"], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	assert.equal(tooMany.status, 400);
	assert.equal(tooMany.body.code, "too_many_rules");
});

test("forward proof counts condition, match mode and enabling changes, and mailbox PATCH/enabled accept proof tokens", async (t) => {
	const { sqlite } = await setup(t);
	// Outside target needs proof on create; a step-up token from the body is passed to the proof check.
	globalThis.__allowProof = false;
	const denied = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "title", operator: "contains", value: "Secret" }],
		actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: "spy@example.net", keepCopy: true },
		stepUpToken: "step-up-token-123",
	}));
	assert.equal(denied.status, 401);
	assert.equal(denied.body.code, "verification_failed");
	assert.equal(globalThis.__proofCalls.at(-1).input.stepUpToken, "step-up-token-123");
	assert.equal(globalThis.__proofCalls.at(-1).action, "routing.forward");
	globalThis.__allowProof = true;
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "title", operator: "contains", value: "Secret" }],
		actions: { place: "folder:f2", labelIds: ["l2"], markRead: true, star: true, forwardTo: "spy@example.net", keepCopy: true },
		continueRules: true,
	}));
	assert.equal(created.status, 200);
	const id = created.body.id;
	const row = sqlite.prepare("SELECT conditions, options, action, forward_to, keep_copy, folder_id FROM routing_rules WHERE id = ?").get(id);
	assert.equal(row.action, "forward");
	assert.equal(row.forward_to, "spy@example.net");
	assert.equal(row.keep_copy, 1);
	assert.equal(row.folder_id, "f2");
	assert.deepEqual(JSON.parse(row.options), { markRead: true, star: true, continue: true });
	globalThis.__allowProof = false;
	// Same rule unchanged needs no proof.
	assert.equal((await send(app.rule, "PATCH", `/api/routing-rules/${id}`, definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "title", operator: "contains", value: "Secret" }],
		actions: { place: "folder:f2", labelIds: ["l2"], markRead: true, star: true, forwardTo: "spy@example.net", keepCopy: true },
		continueRules: true,
	}), id)).status, 200);
	// Any change of conditions, match mode, options or enabling counts.
	for (const change of [
		{ match: "any" },
		{ conditions: [{ field: "title", operator: "contains", value: "Secre" }] },
		{ continueRules: false },
		{ actions: { place: "folder:f2", labelIds: ["l2"], markRead: false, star: true, forwardTo: "spy@example.net", keepCopy: true } },
	]) {
		const result = await send(app.rule, "PATCH", `/api/routing-rules/${id}`, definition({
			mailboxId: "mb-admin",
			conditions: [{ field: "title", operator: "contains", value: "Secret" }],
			actions: { place: "folder:f2", labelIds: ["l2"], markRead: true, star: true, forwardTo: "spy@example.net", keepCopy: true },
			continueRules: true,
			...change,
		}), id);
		assert.equal(result.status, 401, JSON.stringify(change));
	}
	// Disabling never needs proof; enabling again does.
	assert.equal((await send(app.rule, "PATCH", `/api/routing-rules/${id}`, definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "title", operator: "contains", value: "Secret" }],
		actions: { place: "folder:f2", labelIds: ["l2"], markRead: true, star: true, forwardTo: "spy@example.net", keepCopy: true },
		continueRules: true,
		enabled: false,
	}), id)).status, 200);
	assert.equal(sqlite.prepare("SELECT enabled FROM routing_rules WHERE id = ?").get(id).enabled, 0);
	const enableDenied = await send(app.enabled, "PATCH", `/api/routing-rules/${id}/enabled`, { enabled: true }, id);
	assert.equal(enableDenied.status, 401);
	assert.equal(enableDenied.body.code, "verification_failed");
	globalThis.__allowProof = true;
	const enableOk = await send(app.enabled, "PATCH", `/api/routing-rules/${id}/enabled`, { enabled: true, stepUpToken: "step-up-token-123" }, id);
	assert.equal(enableOk.status, 200);
	assert.equal(globalThis.__proofCalls.at(-1).input.stepUpToken, "step-up-token-123");
	assert.equal(sqlite.prepare("SELECT enabled FROM routing_rules WHERE id = ?").get(id).enabled, 1);
	// A forward to the user's own mailbox needs no proof.
	globalThis.__allowProof = false;
	const internal = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "sender", operator: "contains", value: "a@example.net" }],
		actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: false },
	}));
	assert.equal(internal.status, 200);
});

test("arrival delivery: labels, flags, archive, continue and place decided once; spam, trash and verdict win; mark read sends no notification", async (t) => {
	const { env, sqlite, sent, realtime } = await setup(t);
	const create = async (body) => {
		const result = await send(app.rules, "POST", "/api/routing-rules", definition(body));
		assert.equal(result.status, 200, JSON.stringify(result.body));
		return result.body;
	};
	await create({ conditions: [{ field: "title", operator: "contains", value: "Contin" }], match: "all", actions: { place: "folder:f1", labelIds: ["l1"], markRead: true, star: false, forwardTo: null, keepCopy: false }, continueRules: true });
	await create({ conditions: [{ field: "sender", operator: "contains", value: "anna@example.net" }], match: "all", actions: { place: "folder:f1", labelIds: ["l2t"], markRead: false, star: true, forwardTo: null, keepCopy: false }, continueRules: false });
	await create({ conditions: [{ field: "title", operator: "contains", value: "ARCHIVE" }], match: "all", actions: { place: "archive", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false }, continueRules: false });
	await create({ conditions: [{ field: "title", operator: "contains", value: "READONLY" }], match: "all", actions: { place: null, labelIds: ["l1"], markRead: true, star: true, forwardTo: null, keepCopy: false }, continueRules: false });
	await create({ conditions: [{ field: "title", operator: "contains", value: "SPAMRULE" }], match: "all", actions: { place: "spam", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false }, continueRules: false });
	await create({ conditions: [{ field: "title", operator: "contains", value: "TRASHRULE" }], match: "all", actions: { place: "trash", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false }, continueRules: false });
	await create({ match: "all", conditions: [{ field: "attachment", operator: "is", value: "" }, { field: "size", operator: "greater", value: "1" }], actions: { place: "folder:f1", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false }, continueRules: false });

	const deliver = async (name, { from, subject, extraHeaders = [], verdicts, body = "Hello" }) => {
		const raw = Buffer.from(rawMail({ from, to: "team@example.com", subject, headers: extraHeaders, body }));
		const key = `raw/${name}.eml`;
		await env.BUCKET.put(key, raw, {});
		const realtimeBefore = realtime.length;
		const sentBefore = sent.length;
		await app.processInboundMessage(env, {
			from: from.replace(/.*<|>.*/g, ""),
			to: "team@example.com",
			rawR2Key: key,
			headers: { from, to: "team@example.com", subject },
			verdicts,
		});
		const row = sqlite.prepare("SELECT id, status, folder_id, read, starred, subject FROM messages WHERE raw_r2_key = ? ORDER BY created_at DESC LIMIT 1").get(key);
		const labels = row ? sqlite.prepare("SELECT label_id FROM message_labels WHERE message_id = ? ORDER BY label_id").all(row.id).map((item) => item.label_id) : [];
		return { row, labels, notified: realtime.length - realtimeBefore, replies: sent.length - sentBefore };
	};

	const continued = await deliver("continue", { from: "Anna Müller <anna@example.net>", subject: "Contin 1" });
	assert.equal(continued.row.status, "received");
	assert.equal(continued.row.folder_id, "f1", "place decided once by the first rule naming a place");
	assert.equal(continued.row.read, 1);
	assert.equal(continued.row.starred, 1);
	assert.deepEqual(continued.labels, ["l1", "l2t"]);
	assert.equal(continued.notified, 0, "markRead sends no notification");
	assert.equal(continued.replies, 1, "markRead still gets the auto reply");

	const archived = await deliver("archive", { from: "arch@example.net", subject: "ARCHIVE me" });
	assert.equal(archived.row.status, "archived");
	assert.equal(archived.row.folder_id, null);
	assert.ok(archived.notified > 0);
	assert.equal(archived.replies, 1, "archived mail still gets the auto reply");

	const markRead = await deliver("readonly", { from: "read@example.net", subject: "READONLY one" });
	assert.equal(markRead.row.status, "received");
	assert.equal(markRead.row.read, 1);
	assert.equal(markRead.row.starred, 1);
	assert.deepEqual(markRead.labels, ["l1"]);
	assert.equal(markRead.notified, 0);
	assert.equal(markRead.replies, 1);

	const spamRule = await deliver("spamrule", { from: "sp@example.net", subject: "SPAMRULE now" });
	assert.equal(spamRule.row.status, "spam");
	assert.equal(spamRule.row.folder_id, null);
	assert.equal(spamRule.row.read, 0);
	assert.deepEqual(spamRule.labels, []);
	assert.equal(spamRule.notified, 0);
	const trashRule = await deliver("trashrule", { from: "tr@example.net", subject: "TRASHRULE now" });
	assert.equal(trashRule.row.status, "trash");
	assert.equal(trashRule.row.folder_id, null);
	assert.equal(trashRule.row.read, 0);
	assert.deepEqual(trashRule.labels, []);
	assert.equal(trashRule.notified, 0);

	// Spam verdict wins over a filing/label/read/star rule.
	await create({ conditions: [{ field: "title", operator: "contains", value: "FILED" }], match: "all", actions: { place: "folder:f1", labelIds: ["l1"], markRead: true, star: true, forwardTo: null, keepCopy: false }, continueRules: false });
	const verdict = await deliver("verdict", { from: "fake@example.net", subject: "FILED but spam", verdicts: { spf: "pass", dkim: "pass", dmarc: "fail" } });
	assert.equal(verdict.row.status, "spam");
	assert.equal(verdict.row.folder_id, null);
	assert.equal(verdict.row.read, 0);
	assert.equal(verdict.row.starred, 0);
	assert.deepEqual(verdict.labels, []);
	assert.equal(verdict.notified, 0);
	assert.equal(verdict.replies, 0);

	// Attachment and size come from the parsed mail: a real attachment with a small body matches size is over 1 KB.
	const rawWithAttachment = new TextEncoder().encode([
		"From: att@example.net",
		"To: team@example.com",
		"Subject: SMALL file",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"Hello",
		"--b",
		'Content-Type: application/octet-stream; name="data.bin"',
		'Content-Disposition: attachment; filename="data.bin"',
		"Content-Transfer-Encoding: base64",
		"",
		"A".repeat(2048),
		"--b--",
		"",
	].join("\r\n")).buffer;
	const rawKey = "raw/attachment.eml";
	await env.BUCKET.put(rawKey, rawWithAttachment, {});
	await app.processInboundMessage(env, { from: "att@example.net", to: "team@example.com", rawR2Key: rawKey, headers: { from: "att@example.net", to: "team@example.com", subject: "SMALL file" } });
	const attRow = sqlite.prepare("SELECT id, status, folder_id FROM messages WHERE raw_r2_key = ?").get(rawKey);
	assert.equal(attRow.status, "received");
	assert.equal(attRow.folder_id, "f1", "attachment and parsed size match");
	assert.deepEqual(sqlite.prepare("SELECT label_id FROM message_labels WHERE message_id = ?").all(attRow.id).map((row) => row.label_id), ["l1"]);
	// An inline image is not a real attachment, so the rule does not match it.
	const inlineRaw = new TextEncoder().encode([
		"From: att@example.net",
		"To: team@example.com",
		"Subject: INLINE image",
		"MIME-Version: 1.0",
		'Content-Type: multipart/related; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"Hello",
		"--b",
		"Content-Type: image/png",
		"Content-Disposition: inline; filename=\"logo.png\"",
		"Content-ID: <logo@example>",
		"Content-Transfer-Encoding: base64",
		"",
		"A".repeat(2048),
		"--b--",
		"",
	].join("\r\n")).buffer;
	const inlineKey = "raw/inline.eml";
	await env.BUCKET.put(inlineKey, inlineRaw, {});
	await app.processInboundMessage(env, { from: "att@example.net", to: "team@example.com", rawR2Key: inlineKey, headers: { from: "att@example.net", to: "team@example.com", subject: "INLINE image" } });
	const inlineRow = sqlite.prepare("SELECT status, folder_id FROM messages WHERE raw_r2_key = ?").get(inlineKey);
	assert.deepEqual({ ...inlineRow }, { status: "received", folder_id: null });
});

test("forward rules: several conditions and any/all, envelope or From, mail_type keeps a copy, copy gets other actions and survives a queue retry", async (t) => {
	const { env, sqlite } = await setup(t);
	// Forward to the user's own mailbox needs no proof.
	const fwd = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		match: "all",
		conditions: [
			{ field: "sender", operator: "contains", value: "sender@example.net" },
			{ field: "title", operator: "contains", value: "Forward" },
		],
		actions: { place: "folder:f2", labelIds: ["l2"], markRead: true, star: true, forwardTo: "admin@example.com", keepCopy: true },
	}));
	assert.equal(fwd.status, 200);
	const raw = Buffer.from(rawMail({ from: "Sender <sender@example.net>", to: "admin@example.com", subject: "Forward this" }));
	const rawKey = "raw/fwd.eml";
	await env.BUCKET.put(rawKey, raw, {});
	const payload = { from: "sender@example.net", to: "admin@example.com", rawR2Key: rawKey, headers: { from: "Sender <sender@example.net>", to: "admin@example.com", subject: "Forward this" } };
	// Queue retry: the rule's other actions still apply to the kept copy.
	await app.processInboundMessage(env, payload);
	await app.processInboundMessage(env, payload);
	const stored = sqlite.prepare("SELECT id, status, folder_id, read, starred FROM messages WHERE raw_r2_key = ?").get(rawKey);
	assert.equal(stored.status, "received");
	assert.equal(stored.folder_id, "f2");
	assert.equal(stored.read, 1);
	assert.equal(stored.starred, 1);
	assert.deepEqual(sqlite.prepare("SELECT label_id FROM message_labels WHERE message_id = ?").all(stored.id).map((row) => row.label_id), ["l2"]);
	// A non-forward rule after it still behaves as today when the forward copy names no place/actions.
	const plainFwd = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "title", operator: "contains", value: "PlainFwd" }],
		actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: true },
	}));
	assert.equal(plainFwd.status, 200);
	await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "title", operator: "contains", value: "PlainFwd" }],
		actions: { place: "folder:f2", labelIds: ["l2"], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		match: "any",
		conditions: [{ field: "title", operator: "contains", value: "PlainFwd" }],
		actions: { place: "folder:f2", labelIds: ["l2"], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	// From header matches when the envelope sender is a bounce address; envelope sender matches too.
	const fromRule = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "sender", operator: "contains", value: "hdr@example.net" }],
		actions: { place: "folder:f2", labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: true },
	}));
	assert.equal(fromRule.status, 200);
	const envRule = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		match: "any",
		conditions: [{ field: "email", operator: "contains", value: "bounce-env@example.net" }, { field: "title", operator: "contains", value: "Never" }],
		actions: { place: "folder:f2", labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: true },
	}));
	assert.equal(envRule.status, 200);
	const hdrKey = "raw/hdr.eml";
	await env.BUCKET.put(hdrKey, Buffer.from(rawMail({ from: "Header <hdr@example.net>", to: "admin@example.com", subject: "FromHeader" })), {});
	await app.processInboundMessage(env, { from: "bounce@example.net", to: "admin@example.com", rawR2Key: hdrKey, headers: { from: "Header <hdr@example.net>", to: "admin@example.com", subject: "FromHeader" } });
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE raw_r2_key = ?").get(hdrKey).folder_id, "f2");
	const envKey = "raw/env.eml";
	await env.BUCKET.put(envKey, Buffer.from(rawMail({ from: "Other <other@example.net>", to: "admin@example.com", subject: "EnvMail" })), {});
	await app.processInboundMessage(env, { from: "bounce-env@example.net", to: "admin@example.com", rawR2Key: envKey, headers: { from: "Other <other@example.net>", to: "admin@example.com", subject: "EnvMail" } });
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE raw_r2_key = ?").get(envKey).folder_id, "f2");
	// mail_type forward rules always keep a copy.
	const bulkForward = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "mail_type", operator: "is", value: "bulk" }],
		actions: { place: null, labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: true },
	}));
	assert.equal(bulkForward.status, 200);
	assert.equal(sqlite.prepare("SELECT keep_copy FROM routing_rules WHERE id = ?").get(bulkForward.body.id).keep_copy, 1);
});

test("apply: dry run preview, saved rules and definition, cursor, mixed batch undo, snoozed/private/foreign untouched, import without raw", async (t) => {
	const { env, sqlite, db } = await setup(t);
	// Messages in the team mailbox: 20 inbox + archive/folder + excluded ones.
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, subject, snippet, text_body, raw_r2_key, status, read, starred, folder_id, snoozed_until, private_draft, created_at) VALUES (?, 'admin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)");
	insert.run("m-foreign", "mb-delegate", "inbound", "x@example.net", "delegate@example.com", null, "Hello", null, null, null, "received", null, null, 0, 1);
	for (let index = 1; index <= 20; index += 1) {
		insert.run(`m${index}`, "mb-team", "inbound", `user${index}@example.net`, "team@example.com", index % 2 ? "chef@example.net" : null, `Message ${index}`, "", "Body text", null, "received", null, null, 0, 100 + index);
	}
	insert.run("m-snooze", "mb-team", "inbound", "user1@example.net", "team@example.com", null, "Snoozed", null, null, null, "received", null, null, 0, 200);
	insert.run("m-draft", "mb-team", "inbound", "user1@example.net", "team@example.com", null, "Draft", null, null, null, "draft", null, null, 1, 201);
	insert.run("m-private", "mb-team", "inbound", "user1@example.net", "team@example.com", null, "Private in folder", null, null, null, "received", "f1", null, 1, 202);
	insert.run("m-sent", "mb-team", "outbound", "team@example.com", "user1@example.net", null, "Sent", null, null, null, "sent", null, null, 0, 203);
	insert.run("m-spam", "mb-team", "inbound", "user1@example.net", "team@example.com", null, "Spam", null, null, null, "spam", null, null, 0, 204);
	insert.run("m-trash", "mb-team", "inbound", "user1@example.net", "team@example.com", null, "Trash", null, null, null, "trash", null, null, 0, 205);
	insert.run("m-archive", "mb-team", "inbound", "user1@example.net", "team@example.com", null, "Archived", null, null, null, "archived", null, null, 0, 206);
	sqlite.prepare("UPDATE messages SET snoozed_until = ? WHERE id = 'm-snooze'").run(Math.floor(Date.now() / 1000) + 3600);

	const rule = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-team",
		conditions: [{ field: "sender", operator: "contains", value: "user" }],
		actions: { place: "folder:f1", labelIds: ["l1"], markRead: true, star: true, forwardTo: null, keepCopy: false },
	}));
	assert.equal(rule.status, 200);
	// Scope inbox: excludes archived, folders, snoozed, private drafts, sent, spam, trash and other mailboxes.
	const dry = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true });
	assert.equal(dry.status, 200);
	assert.equal(dry.body.checked, 15, "newest first, bounded batch");
	assert.equal(dry.body.matched, 15);
	assert.equal(dry.body.changed, 15);
	assert.equal(dry.body.undoToken, undefined);
	assert.equal(dry.body.nextCursor !== null, true);
	assert.equal(dry.body.sample.length, 15);
	assert.deepEqual(dry.body.sample[0].actions, { place: "folder:f1", labelIds: ["l1"], markRead: true, star: true });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE folder_id = 'f1' AND id LIKE 'm%'").get().n, 1, "dryRun changed nothing (only the seeded private draft is in f1)");
	// Run the first batch, insert a new mail during the run, continue with cursor: no repeat and no shift.
	const first = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox" });
	assert.equal(first.status, 200);
	assert.equal(first.body.changed, 15);
	assert.ok(first.body.undoToken);
	assert.ok(first.body.nextCursor);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id, read, starred FROM messages WHERE id = 'm20'").get(), { status: "received", folder_id: "f1", read: 1, starred: 1 });
	assert.deepEqual(sqlite.prepare("SELECT label_id FROM message_labels WHERE message_id = 'm20'").all().map((row) => row.label_id), ["l1"]);
	const newId = "m-arrived";
	insert.run(newId, "mb-team", "inbound", "user9@example.net", "team@example.com", null, "Arrived during run", null, null, null, "received", null, null, 0, 999);
	const second = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", cursor: first.body.nextCursor });
	assert.equal(second.status, 200);
	assert.equal(second.body.checked, 5, "m20..m6 first, then m5..m1; the arrived mail is neither repeated nor shifted");
	assert.equal(second.body.nextCursor, null);
	const checkedIds = [...first.body.sample, ...second.body.sample].map((item) => item.id);
	assert.equal(new Set(checkedIds).size, checkedIds.length);
	assert.equal(checkedIds.includes(newId), false);
	// Undo the first batch as one mixed token: folder, labels, read and star all come back.
	const undo = await app.undoMessageActionForUser(env, users.admin, first.body.undoToken);
	assert.equal(undo.ok, true);
	assert.equal(undo.action, "rule-apply");
	assert.equal(undo.restored.length, 15);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id, read, starred FROM messages WHERE id = 'm20'").get(), { status: "received", folder_id: null, read: 0, starred: 0 });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id IN (SELECT id FROM messages WHERE id IN ('m20','m19'))").get().n, 0);
	assert.equal(sqlite.prepare("SELECT status, folder_id, read, starred FROM messages WHERE id = 'm1'").get().folder_id, "f1", "the second batch is undone by its own token");
	await assert.rejects(() => app.undoMessageActionForUser(env, users.admin, first.body.undoToken), /already been used/);
	// Second batch undo token restores its messages too.
	assert.ok(second.body.undoToken);
	const undo2 = await app.undoMessageActionForUser(env, users.admin, second.body.undoToken);
	assert.equal(undo2.restored.length, 5);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id, read, starred FROM messages WHERE id = 'm1'").get(), { status: "received", folder_id: null, read: 0, starred: 0 });
	// Undoing the second batch did not touch the arrived mail nor excluded rows.
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm-snooze'").get(), { status: "received", folder_id: null });
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'm-private'").get().folder_id, "f1");
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm-foreign'").get(), { status: "received", folder_id: null });
	assert.deepEqual(sqlite.prepare("SELECT status FROM messages WHERE id IN ('m-sent','m-spam','m-trash','m-archive') ORDER BY id").all().map((row) => row.status), ["archived", "sent", "spam", "trash"]);

	// Saved rule selection, archive scope and definition dry run.
	const archiveDry = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "archive", dryRun: true });
	assert.equal(archiveDry.status, 200);
	assert.equal(archiveDry.body.matched, 1, "archived mail is matched");
	const definitionDry = await send(app.apply, "POST", "/api/routing-rules/apply", {
		mailboxId: "mb-team",
		scope: "all",
		dryRun: true,
		definition: {
			mailboxId: "mb-team",
			match: "all",
			conditions: [{ field: "content", operator: "contains", value: "body text" }],
			actions: { place: "archive", labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false },
			continueRules: false,
		},
	});
	assert.equal(definitionDry.status, 200);
	assert.ok(definitionDry.body.matched > 0 && definitionDry.body.matched === definitionDry.body.sample.length);
	assert.equal(definitionDry.body.forwardsSkipped, false);
	const skippedForward = await send(app.apply, "POST", "/api/routing-rules/apply", {
		mailboxId: "mb-team",
		scope: "all",
		dryRun: true,
		definition: {
			mailboxId: "mb-team",
			match: "all",
			conditions: [{ field: "sender", operator: "contains", value: "user" }],
			actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: true },
			continueRules: false,
		},
	});
	assert.equal(skippedForward.body.forwardsSkipped, true);
	// Selecting ruleIds applies only those rules; a disabled rule is not in the default set.
	const other = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-team",
		conditions: [{ field: "sender", operator: "contains", value: "user" }],
		actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
		enabled: false,
	}));
	assert.equal(other.status, 200);
	const onlySelected = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true, ruleIds: [rule.body.id] });
	assert.equal(onlySelected.status, 200);
	assert.equal(onlySelected.body.matched, 15, "the new mail and m20..m7 in the first inbox batch");
	const noneSelected = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true, ruleIds: [other.body.id] });
	assert.equal(noneSelected.status, 200);
	assert.equal(noneSelected.body.matched, 15, "explicit ruleIds applies the saved rule even when switched off");
});

test("apply reads mail_type headers from the raw object only when needed, and imported mail without a raw object never matches", async (t) => {
	const { env, sqlite } = await setup(t);
	let gets = 0;
	const originalGet = env.BUCKET.get.bind(env.BUCKET);
	env.BUCKET.get = async (...args) => { gets += 1; return originalGet(...args); };
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, raw_r2_key, status, created_at) VALUES (?, 'admin', 'mb-admin', 'inbound', ?, 'admin@example.com', ?, ?, 'received', ?)");
	insert.run("bulk", "news@example.net", "Newsletter", "raw/bulk.eml", 10);
	insert.run("plain", "friend@example.net", "Hi", "raw/plain.eml", 11);
	insert.run("imported", "news@example.net", "Imported", null, 12);
	await env.BUCKET.put("raw/bulk.eml", Buffer.from("From: news@example.net\r\nTo: admin@example.com\r\nSubject: Newsletter\r\nList-Unsubscribe: <mailto:u@example.net>\r\n\r\nBody"), {});
	await env.BUCKET.put("raw/plain.eml", Buffer.from("From: friend@example.net\r\nTo: admin@example.com\r\nSubject: Hi\r\n\r\nBody"), {});
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-admin",
		conditions: [{ field: "mail_type", operator: "is", value: "bulk" }],
		actions: { place: "folder:f2", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	assert.equal(created.status, 200);
	const dry = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-admin", scope: "inbox", dryRun: true });
	assert.equal(dry.status, 200);
	assert.deepEqual(dry.body.sample.map((item) => item.id), ["bulk"], "only the raw bulk mail matches; imported mail without a raw object does not");
	assert.equal(gets, 2, "one bounded header read per stored raw mail");
	const isNot = await send(app.apply, "POST", "/api/routing-rules/apply", {
		mailboxId: "mb-admin",
		scope: "inbox",
		dryRun: true,
		definition: {
			mailboxId: "mb-admin",
			match: "all",
			conditions: [{ field: "mail_type", operator: "is_not", value: "bulk" }],
			actions: { place: "folder:f2", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
			continueRules: false,
		},
	});
	assert.deepEqual(isNot.body.sample.map((item) => item.id), ["plain"], "imported mail with no raw object does not match even a negated mail_type condition");
	// A rule with a cheap condition already deciding does not read headers.
	gets = 0;
	const cheap = await send(app.apply, "POST", "/api/routing-rules/apply", {
		mailboxId: "mb-admin",
		scope: "inbox",
		dryRun: true,
		definition: {
			mailboxId: "mb-admin",
			match: "all",
			conditions: [
				{ field: "mail_type", operator: "is", value: "bulk" },
				{ field: "sender", operator: "contains", value: "nobody@example.net" },
			],
			actions: { place: "folder:f2", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
			continueRules: false,
		},
	});
	assert.equal(cheap.body.matched, 0);
	assert.equal(gets, 0, "no cheaper condition was decided first");
	// Attachment and size from stored rows.
	sqlite.exec(`
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES
			('a1', 'bulk', 'real.pdf', 'application/pdf', 10, 'attachment', 'k1', 1),
			('a2', 'plain', 'inline.png', 'image/png', 10, 'inline', 'k2', 1);
	`);
	const attachmentIs = await send(app.apply, "POST", "/api/routing-rules/apply", {
		mailboxId: "mb-admin",
		scope: "inbox",
		dryRun: true,
		definition: {
			mailboxId: "mb-admin",
			match: "all",
			conditions: [{ field: "attachment", operator: "is", value: "" }],
			actions: { place: "folder:f2", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
			continueRules: false,
		},
	});
	assert.deepEqual(attachmentIs.body.sample.map((item) => item.id), ["bulk"], "an inline image is not a real attachment");
});

test("apply handles 1000 messages newest first without repeating, stays under D1 parameters, and keeps one place per message", async (t) => {
	const { sqlite, env } = await setup(t);
	guardParameters(t, env.DB);
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES (?, 'admin', 'mb-team', 'inbound', ?, 'team@example.com', ?, 'received', ?)");
	for (let index = 0; index < 1000; index += 1) insert.run(`m${String(index).padStart(4, "0")}`, `sender${index}@example.net`, `Bulk ${index}`, 1000 + index);
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-team",
		conditions: [{ field: "sender", operator: "contains", value: "sender" }],
		actions: { place: "archive", labelIds: [], markRead: true, star: false, forwardTo: null, keepCopy: false },
	}));
	assert.equal(created.status, 200);
	let cursor = null;
	let checked = 0;
	let changed = 0;
	const seen = new Set();
	let calls = 0;
	do {
		const response = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", cursor });
		assert.equal(response.status, 200);
		checked += response.body.checked;
		changed += response.body.changed;
		for (const item of response.body.sample) {
			assert.equal(seen.has(item.id), false, `repeated ${item.id}`);
			seen.add(item.id);
		}
		cursor = response.body.nextCursor;
		calls += 1;
	} while (cursor);
	assert.equal(checked, 1000);
	assert.equal(changed, 1000);
	assert.equal(seen.size, 1000);
	assert.equal(calls <= 70, true, `bounded batches: ${calls}`);
	const places = sqlite.prepare("SELECT status, folder_id FROM messages WHERE id LIKE 'm%'").all();
	assert.equal(places.every((row) => row.status === "archived" && row.folder_id === null), true, "every message stays in exactly one place");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE read = 1").get().n, 1000);
});

test("apply passwords and folder/label foreign ids, dry run changes nothing and spam apply teaches the filter nothing", async (t) => {
	const { sqlite } = await setup(t);
	sqlite.exec(`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES ('m1','admin','mb-team','inbound','spam@example.net','team@example.com','Buy','received',1)`);
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		mailboxId: "mb-team",
		conditions: [{ field: "sender", operator: "contains", value: "spam@" }],
		actions: { place: "spam", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	assert.equal(created.status, 200);
	const before = sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm1'").get();
	const dry = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true });
	assert.deepEqual(dry.body.sample[0].actions, { place: "spam", labelIds: [], markRead: false, star: false });
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm1'").get(), before);
	const run = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox" });
	assert.equal(run.body.changed, 1);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm1'").get(), { status: "spam", folder_id: null });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM spam_feedback").get().n, 0, "applying a rule teaches the spam filter nothing");
	const undo = await app.undoMessageActionForUser(globalThis.__rulesEnv, users.admin, run.body.undoToken);
	assert.equal(undo.restored.length, 1);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm1'").get(), before);
	// Invalid scope/cursor/rule ids and foreign folder.
	assert.equal((await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "spam" })).status, 400);
	assert.equal((await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "all", cursor: "bad" })).status, 400);
	assert.equal((await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "folder:fd" })).status, 404);
	assert.equal((await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "all", ruleIds: ["missing"] })).status, 404);
});

test("deleting a folder or label keeps a rule with other actions on and switches off a rule left with none", async (t) => {
	const { sqlite } = await setup(t);
	const mk = async (actions) => {
		const response = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions: [{ field: "title", operator: "contains", value: String(Math.random()) }], actions }));
		assert.equal(response.status, 200, JSON.stringify(response.body));
		return response.body.id;
	};
	const folderAndFlag = await mk({ place: "folder:f1", labelIds: [], markRead: true, star: false, forwardTo: null, keepCopy: false });
	const flagOnlyOnLabel = await mk({ place: null, labelIds: ["l2t"], markRead: false, star: true, forwardTo: null, keepCopy: false });
	const labelOnly = await mk({ place: null, labelIds: ["l1"], markRead: false, star: false, forwardTo: null, keepCopy: false });
	sqlite.exec(`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES ('tmp','admin','mb-team','inbound','x@y.test','team@example.com','received',1)`);
	const deletedFolder = await send(app.folder, "DELETE", "/api/folders/f1", { mailTo: "archive" }, "f1");
	assert.equal(deletedFolder.status, 200);
	assert.equal(deletedFolder.body.disabled, 0);
	const fRow = sqlite.prepare("SELECT folder_id, enabled, options FROM routing_rules WHERE id = ?").get(folderAndFlag);
	assert.equal(fRow.folder_id, null);
	assert.equal(fRow.enabled, 1, "markRead is still an action");
	const deletedFlagLabel = await send(app.label, "DELETE", "/api/labels/l2t", undefined, "l2t");
	assert.equal(deletedFlagLabel.status, 200);
	assert.equal(deletedFlagLabel.body.disabled, 0);
	const lRow = sqlite.prepare("SELECT label_ids, enabled, options FROM routing_rules WHERE id = ?").get(flagOnlyOnLabel);
	assert.equal(lRow.label_ids, "[]");
	assert.equal(lRow.enabled, 1, "star is still an action");
	const deletedOnlyLabel = await send(app.label, "DELETE", "/api/labels/l1", undefined, "l1");
	assert.equal(deletedOnlyLabel.status, 200);
	assert.equal(sqlite.prepare("SELECT enabled FROM routing_rules WHERE id = ?").get(labelOnly).enabled, 0);
});

test("an old database without conditions and options: incoming mail, rule list, folder/label deletion work and extended save answers a clear error", async (t) => {
	const { readFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { migrations } = JSON.parse(readFileSync(join(process.cwd(), "src/lib/migrations/bundle.json"), "utf8"));
	const oldMigrations = migrations.filter((migration) => migration.name !== "0127_routing_rule_conditions.sql");
	assert.equal(oldMigrations.length, migrations.length - 1);
	const database = new app.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	database.db.pragma("foreign_keys = ON");
	for (const migration of oldMigrations) for (const statement of migration.statements) database.db.exec(statement);
	database.db.exec(seed("full_access"));
	database.db.exec(`
		UPDATE mailboxes SET auto_reply_enabled = 0 WHERE id = 'mb-team';
		INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, folder_id, label_ids, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at) VALUES
			('oldfile', 'admin', 'domain-1', 'mailbox', 'mb-team', 'f1', '[]', 'old@example.net', 'email', 'exact', 'old@example.net', 'store', 1, 10, 1),
			('oldlabel', 'admin', 'domain-1', 'mailbox', 'mb-team', NULL, '["l1"]', 'lab@example.net', 'email', 'exact', 'lab@example.net', 'store', 1, 5, 2);
	`);
	const env = {
		DB: database,
		BUCKET: memoryBucket(),
		CF_TOKEN: "test-secret",
		EMAIL: { send: async () => ({ messageId: "<x@example.com>" }) },
		REALTIME: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
		AGENT_QUEUE: { send: async () => {} },
		INBOUND_QUEUE: { send: async () => {} },
		MAILFLARE_RUNTIME: "node",
	};
	globalThis.__rulesEnv = env;
	globalThis.__rulesUser = users.admin;
	globalThis.__allowProof = false;
	t.after(() => { delete globalThis.__rulesEnv; delete globalThis.__rulesUser; delete globalThis.__allowProof; });

	const rawKey = "raw/old.eml";
	await env.BUCKET.put(rawKey, Buffer.from(rawEmail({ from: "old@example.net", to: "team@example.com", subject: "Old mail" })), {});
	await app.processInboundMessage(env, { from: "old@example.net", to: "team@example.com", rawR2Key: rawKey, headers: { from: "old@example.net", to: "team@example.com", subject: "Old mail" } });
	const stored = database.db.prepare("SELECT status, folder_id FROM messages WHERE raw_r2_key = ?").get(rawKey);
	assert.deepEqual({ ...stored }, { status: "received", folder_id: "f1" });

	const listed = await send(app.rules, "GET", "/api/routing-rules?mailboxId=mb-team");
	assert.equal(listed.status, 200);
	const oldFile = listed.body.rules.find((item) => item.id === "oldfile");
	assert.equal(oldFile.match, "all");
	assert.deepEqual(oldFile.conditions, [{ field: "email", operator: "exact", value: "old@example.net" }]);
	assert.deepEqual(oldFile.actions, { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false });

	// Saving with the old body still works on the old database.
	const oldSaved = await send(app.rules, "POST", "/api/routing-rules", { mailboxId: "mb-team", matchField: "email", matchOperator: "contains", matchValue: "keep@example.net", destination: "spam", priority: 1 });
	assert.equal(oldSaved.status, 200);
	const oldPatched = await send(app.rule, "PATCH", `/api/routing-rules/${oldSaved.body.id}`, { mailboxId: "mb-team", matchField: "email", matchOperator: "contains", matchValue: "keep2@example.net", destination: "spam", priority: 2 }, oldSaved.body.id);
	assert.equal(oldPatched.status, 200);
	assert.equal(database.db.prepare("SELECT match_value FROM routing_rules WHERE id = ?").get(oldSaved.body.id).match_value, "keep2@example.net");

	const extended = await send(app.rules, "POST", "/api/routing-rules", definition({
		actions: { place: "folder:f1", labelIds: [], markRead: true, star: false, forwardTo: null, keepCopy: false },
		conditions: [{ field: "title", operator: "not_contains", value: "x" }],
	}));
	assert.equal(extended.status, 409);
	assert.equal(extended.body.code, "rules_schema_missing");
	assert.match(extended.body.error, /database/i);

	const deletedFolder = await send(app.folder, "DELETE", "/api/folders/f1", { mailTo: "archive" }, "f1");
	assert.equal(deletedFolder.status, 200);
	assert.equal(deletedFolder.body.rules, 1);
	assert.equal(database.db.prepare("SELECT enabled, folder_id FROM routing_rules WHERE id = 'oldfile'").get().enabled, 0);
	const deletedLabel = await send(app.label, "DELETE", "/api/labels/l1", undefined, "l1");
	assert.equal(deletedLabel.status, 200);
	assert.equal(database.db.prepare("SELECT enabled FROM routing_rules WHERE id = 'oldlabel'").get().enabled, 0);
});

test("agent and MCP create_inbox_rule accept new conditions and actions, never forwarding", async (t) => {
	const { env, sqlite } = await setup(t);
	const context = { env, user: users.admin, mailboxId: "mb-team", origin: "chat", timeZone: "UTC" };
	const tools = app.changeTools(context);
	const preview = await tools.create_inbox_rule.execute({
		name: "Archiv",
		match: "any",
		conditions: [{ field: "title", operator: "contains", value: "Rechnung" }, { field: "attachment", operator: "is", value: "" }],
		actions: { place: "archive", labelIds: ["l1"], markRead: true, star: true },
		continueRules: true,
	});
	assert.equal(preview.status, "pending_approval");
	assert.deepEqual(preview.changes.conditions.length, 2);
	assert.equal(preview.changes.place, "archive");
	assert.deepEqual(preview.changes.labels, ["Kunden"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules").get().n, 0);
	await app.applyChange(context, "create_inbox_rule", preview.input);
	const row = sqlite.prepare("SELECT conditions, options, action, folder_id, label_ids FROM routing_rules").get();
	assert.deepEqual(JSON.parse(row.conditions), { match: "any", items: [{ field: "title", operator: "contains", value: "Rechnung" }, { field: "attachment", operator: "is", value: "" }] });
	assert.deepEqual(JSON.parse(row.options), { archive: true, markRead: true, star: true, continue: true });
	assert.equal(row.action, "store");
	assert.deepEqual(JSON.parse(row.label_ids), ["l1"]);
	await assert.rejects(() => tools.create_inbox_rule.execute({
		conditions: [{ field: "title", operator: "contains", value: "x" }],
		actions: { place: null, forwardTo: "spy@example.net", keepCopy: true },
	}), /cannot forward/);
});

test("defect 1: RFC 2047 words decode before forward matching for all connectors; broken and missing values fail safe", async (t) => {
	const { env, sqlite } = await setup(t);
	// Decoder: B and Q, folded lines, several charsets, broken words keep raw text and flag failure.
	assert.equal(app.decodeEncodedWords("=?UTF-8?Q?M=C3=A4rz?="), "März");
	assert.equal(app.decodeEncodedWords("=?UTF-8?B?TcO8bGxlcg==?= <a@example.net>"), "Müller <a@example.net>");
	assert.equal(app.decodeEncodedWords("=?UTF-8?B?R3LDvMOfZQ==?=\r\n =?ISO-8859-1?Q?_Welt?="), "Grüße Welt");
	assert.equal(app.decodeEncodedWords("plain text"), "plain text");
	for (const broken of ["=?utf-8?B?%%%?=", "=?unknown-charset?Q?abc?=", "=?utf-8?Q?=ZZ?=", "=?utf-8?Q?M=C3?="]) {
		const result = app.decodeEncodedWordsWithStatus(broken);
		assert.equal(result.value, broken, broken);
		assert.equal(result.failed, true, broken);
	}
	assert.equal(app.decodeEncodedWordsWithStatus("=?utf-8?B?TcO8bGxlcg==?=").failed, false);

	const create = async (mailboxId, body) => {
		const result = await send(app.rules, "POST", "/api/routing-rules", definition({ mailboxId, ...body }));
		assert.equal(result.status, 200, JSON.stringify(result.body));
		return result.body;
	};
	const forwardToAdmin = { place: null, labelIds: [], markRead: false, star: false, forwardTo: "admin@example.com", keepCopy: false };
	const subject = "=?UTF-8?Q?M=C3=A4rz?=";
	const fromHeader = "=?UTF-8?Q?M=C3=BCller?= <anna@example.net>";
	// New rule on the subject, positive; SMTP/intake connector.
	await create("mb-team", { conditions: [{ field: "title", operator: "contains", value: "März" }], actions: forwardToAdmin });
	const forwarded = [];
	const rejected = [];
	const intake = (headers, from = "anna@example.net") => app.intakeIncomingMail(env, {
		from, to: "team@example.com",
		raw: rawMail({ from: fromHeader, to: "team@example.com", subject: headers.subject ?? "" }),
		headers,
	}, {
		forward: async (destination) => { forwarded.push(destination); return true; },
		reject: (reason) => rejected.push(reason),
	});
	const positive = await intake({ from: fromHeader, to: "team@example.com", subject });
	assert.equal(positive.action, "forward");
	assert.deepEqual(forwarded, ["admin@example.com"]);
	// Cloudflare handler connector uses the same decoded forward matching.
	const raw = rawMail({ from: fromHeader, to: "team@example.com", subject });
	await app.handleIncomingMail(env, {
		from: "anna@example.net", to: "team@example.com", rawSize: raw.byteLength,
		headers: { from: fromHeader, to: "team@example.com", subject, "message-id": "<cf@example.test>" },
		raw: async () => raw,
		reject: (reason) => rejected.push(reason),
		forward: async (destination) => { forwarded.push(destination); return true; },
	});
	assert.deepEqual(forwarded, ["admin@example.com", "admin@example.com"]);
	// A negative rule with the encoded subject must not forward: it decodes to März, so it does not match.
	const negativeRule = await create("mb-admin", { conditions: [{ field: "title", operator: "not_contains", value: "März" }], actions: forwardToAdmin });
	const negative = await app.intakeIncomingMail(env, {
		from: "anna@example.net", to: "admin@example.com",
		raw: rawMail({ from: fromHeader, to: "admin@example.com", subject }),
		headers: { from: fromHeader, to: "admin@example.com", subject },
	}, { forward: async (destination) => { forwarded.push(`neg:${destination}`); return true; } });
	assert.equal(negative.action, "store");
	// Missing subject and a broken encoded word are not forwarded by a negative rule.
	for (const headers of [
		{ from: fromHeader, to: "admin@example.com" },
		{ from: fromHeader, to: "admin@example.com", subject: "=?utf-8?B?%%%?=" },
	]) {
		const result = await app.intakeIncomingMail(env, {
			from: "anna@example.net", to: "admin@example.com",
			raw: rawMail({ from: fromHeader, to: "admin@example.com", subject: headers.subject ?? "" }),
			headers,
		}, { forward: async (destination) => { forwarded.push(`fail:${destination}`); return true; } });
		assert.equal(result.action, "store", JSON.stringify(headers));
	}
	assert.equal(forwarded.length, 2);
	// Disable the negative title rule so only the display-name rule can forward in mb-admin.
	assert.equal((await send(app.enabled, "PATCH", `/api/routing-rules/${negativeRule.id}/enabled`, { enabled: false }, negativeRule.id)).status, 200);
	// Display name: positive matches decoded Müller; negative not_contains does not forward.
	await create("mb-team", { conditions: [{ field: "sender_name", operator: "contains", value: "Müller" }], actions: { ...forwardToAdmin, place: "folder:f1" } });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules").get().n, 3);
	const display = await app.intakeIncomingMail(env, {
		from: "anna@example.net", to: "team@example.com",
		raw: rawMail({ from: fromHeader, to: "team@example.com", subject: "Hello" }),
		headers: { from: fromHeader, to: "team@example.com", subject: "Hello" },
	}, { forward: async (destination) => { forwarded.push(`display:${destination}`); return true; } });
	assert.equal(display.action, "forward");
	// Negative display name rule on another mailbox.
	await create("mb-admin", { conditions: [{ field: "sender_name", operator: "not_contains", value: "Müller" }], actions: forwardToAdmin });
	const displayNeg = await app.intakeIncomingMail(env, {
		from: "anna@example.net", to: "admin@example.com",
		raw: rawMail({ from: fromHeader, to: "admin@example.com", subject: "Hello" }),
		headers: { from: fromHeader, to: "admin@example.com", subject: "Hello" },
	}, { forward: async (destination) => { forwarded.push(`displayNeg:${destination}`); return true; } });
	assert.equal(displayNeg.action, "store");
	// Legacy title forward rule matches the encoded subject too (correction).
	sqlite.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, forward_to, keep_copy, enabled, priority, created_at) VALUES ('legacy-title', 'admin', 'domain-1', 'mailbox', 'mb-team', 'März', 'title', 'contains', 'März', 'forward', 'admin@example.com', 0, 1, 1, 1)").run();
	const legacy = await app.intakeIncomingMail(env, {
		from: "anna@example.net", to: "team@example.com",
		raw: rawMail({ from: fromHeader, to: "team@example.com", subject }),
		headers: { from: fromHeader, to: "team@example.com", subject },
	}, { forward: async (destination) => { forwarded.push(`legacy:${destination}`); return true; } });
	assert.equal(legacy.action, "forward");
	assert.ok(forwarded.includes("legacy:admin@example.com"));
});

test("defect 2: blocking a sender always blocks, resets fields, and editing a block rule gives the edit a new id", async (t) => {
	const { env, sqlite } = await setup(t);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 404 });
	t.after(() => { globalThis.fetch = originalFetch; });
	const input = { userId: "admin", domainId: "domain-1", mailboxId: "mb-team", address: "Spam <spam@example.net>" };
	assert.deepEqual(await app.blockContact(env, input), { email: "spam@example.net", blocked: true });
	const blockId = "block:mb-team:spam@example.net";
	assert.deepEqual({ ...sqlite.prepare("SELECT action, enabled, conditions, options, folder_id, label_ids FROM routing_rules WHERE id = ?").get(blockId) }, { action: "trash", enabled: 1, conditions: null, options: null, folder_id: null, label_ids: "[]" });
	// Editing the generated rule into something else gives the edit a new id and keeps old block rule separate.
	const edit = await send(app.rule, "PATCH", `/api/routing-rules/${blockId}`, definition({
		mailboxId: "mb-team",
		match: "all",
		conditions: [
			{ field: "title", operator: "contains", value: "Invoice" },
			{ field: "sender", operator: "contains", value: "spam@example.net" },
		],
		actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}), blockId);
	assert.equal(edit.status, 200, JSON.stringify(edit.body));
	assert.notEqual(edit.body.id, blockId);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules WHERE id = ?").get(blockId).n, 0);
	const editedRow = sqlite.prepare("SELECT folder_id, conditions FROM routing_rules WHERE id = ?").get(edit.body.id);
	assert.equal(editedRow.folder_id, "f1");
	assert.ok(editedRow.conditions);
	// An older edited block row with the same id is restored by blocking again, never left broken.
	sqlite.prepare("UPDATE routing_rules SET enabled = 0, action = 'store', folder_id = 'f1', label_ids = '[\"l1\"]', conditions = ?, options = ? WHERE id = ?").run(JSON.stringify({ match: "all", items: [{ field: "title", operator: "contains", value: "Nope" }] }), JSON.stringify({ markRead: true }), blockId);
	// (There is no row with blockId now; blocking must recreate it and reset every blocking field.)
	await app.blockContact(env, input);
	assert.deepEqual({ ...sqlite.prepare("SELECT action, enabled, conditions, options, folder_id, label_ids FROM routing_rules WHERE id = ?").get(blockId) }, { action: "trash", enabled: 1, conditions: null, options: null, folder_id: null, label_ids: "[]" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules WHERE id = ?").get(edit.body.id).n, 1, "the owner's edited rule stays");
	// Simulate an old version's edited block rule with the generated id: blocking resets it so it always blocks again.
	const block2Id = "block:mb-team:other@example.net";
	await app.blockContact(env, { ...input, address: "other@example.net" });
	sqlite.prepare("UPDATE routing_rules SET enabled = 0, action = 'store', folder_id = 'f1', label_ids = '[\"l1\"]', conditions = ?, options = ? WHERE id = ?").run(JSON.stringify({ match: "all", items: [{ field: "title", operator: "contains", value: "Nope" }] }), JSON.stringify({ markRead: true }), block2Id);
	await app.blockContact(env, { ...input, address: "other@example.net" });
	assert.deepEqual({ ...sqlite.prepare("SELECT action, enabled, conditions, options, folder_id, label_ids FROM routing_rules WHERE id = ?").get(block2Id) }, { action: "trash", enabled: 1, conditions: null, options: null, folder_id: null, label_ids: "[]" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM routing_rules WHERE id = ?").get(edit.body.id).n, 1);
});

test("defect 3: a single recipient condition matches To and Cc and is never stored in the old form", async (t) => {
	const { sqlite, db } = await setup(t);
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		conditions: [{ field: "recipient", operator: "contains", value: "sales@example.com" }],
		actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	assert.equal(created.status, 200);
	const row = sqlite.prepare("SELECT conditions, pattern, match_value FROM routing_rules WHERE id = ?").get(created.body.id);
	assert.notEqual(row.conditions, null);
	assert.equal(row.pattern, "");
	assert.equal(row.match_value, "");
	const context = { mailboxId: "mb-team", toAddress: "team@example.com", fromAddress: "a@example.net", headerTo: "Team <team@example.com>", headerCc: "Sales <sales@example.com>", subject: "x", content: "", headers: {} };
	assert.equal((await app.resolveInboxRuleActions(db, context)).folderId, "f1");
	assert.equal((await app.resolveInboxRuleActions(db, { ...context, headerCc: null })).folderId, null);
});

test("defect 4 and 5: apply touches inbound mail only and treats woken snoozed mail as normal", async (t) => {
	const { sqlite, env } = await setup(t);
	const nowSec = Math.floor(Date.now() / 1000);
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, starred, folder_id, snoozed_until, private_draft, created_at) VALUES (?, 'admin', 'mb-team', ?, ?, ?, ?, ?, 0, 0, NULL, ?, 0, ?)");
	insert.run("sent-archived", "outbound", "team@example.com", "client@example.com", "Reply to client", "archived", null, 10);
	insert.run("snoozed-future", "inbound", "client@example.com", "team@example.com", "Future", "received", nowSec + 3600, 11);
	insert.run("snoozed-past", "inbound", "client@example.com", "team@example.com", "Woken", "received", 1000, 12);
	insert.run("normal", "inbound", "client@example.com", "team@example.com", "Normal", "received", null, 13);
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({
		conditions: [{ field: "email", operator: "contains", value: "client@example.com" }],
		actions: { place: "trash", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false },
	}));
	assert.equal(created.status, 200);
	const dry = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "all", dryRun: true });
	assert.equal(dry.status, 200);
	assert.deepEqual(dry.body.sample.map((item) => item.id).sort(), ["normal", "snoozed-past"]);
	const run = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "all" });
	assert.equal(run.body.changed, 2);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'sent-archived'").get().status, "archived", "archived sent mail is not touched");
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'snoozed-future'").get().status, "received", "still snoozed mail is skipped");
	assert.equal(sqlite.prepare("SELECT status, snoozed_until FROM messages WHERE id = 'snoozed-past'").get().status, "trash");
	assert.equal(Number(sqlite.prepare("SELECT snoozed_until FROM messages WHERE id = 'snoozed-past'").get().snoozed_until), 1000);
	const undo = await app.undoMessageActionForUser(env, users.admin, run.body.undoToken);
	assert.equal(undo.restored.length, 2);
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id, read, starred, snoozed_until FROM messages WHERE id = 'snoozed-past'").get() }, { status: "received", folder_id: null, read: 0, starred: 0, snoozed_until: 1000 });
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'sent-archived'").get().status, "archived");
});

test("defect 6: old database writes work through a D1-like wrapper that refuses Date and objects", async (t) => {
	const { readFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { migrations } = JSON.parse(readFileSync(join(process.cwd(), "src/lib/migrations/bundle.json"), "utf8"));
	const oldMigrations = migrations.filter((migration) => migration.name !== "0127_routing_rule_conditions.sql");
	const database = new app.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	database.db.pragma("foreign_keys = ON");
	for (const migration of oldMigrations) for (const statement of migration.statements) database.db.exec(statement);
	database.db.exec(seed("full_access"));
	database.db.exec("UPDATE mailboxes SET auto_reply_enabled = 0 WHERE id = 'mb-team';");
	const strictD1 = (() => {
		const check = (values, sql) => {
			for (const value of values) {
				if (value === null || typeof value === "number" || typeof value === "string") continue;
				throw new Error(`D1 rejects bind value ${Object.prototype.toString.call(value)} ${String(value)} in ${sql}`);
			}
		};
		const wrap = (statement, sql) => ({
			bind: (...values) => { check(values, sql); return wrap(statement.bind(...values), sql); },
			first: (...args) => statement.first(...args),
			run: (...args) => statement.run(...args),
			all: (...args) => statement.all(...args),
			raw: (...args) => statement.raw(...args),
		});
		const wrapper = {
			prepare: (sql) => wrap(database.prepare(sql), sql),
			batch: (statements) => database.batch(statements),
			exec: (sql) => database.exec(sql),
			withSession: () => wrapper,
			getBookmark: () => null,
		};
		return wrapper;
	})();
	const env = {
		DB: strictD1,
		BUCKET: memoryBucket(),
		CF_TOKEN: "test-secret",
		EMAIL: { send: async () => ({ messageId: "<x@example.com>" }) },
		REALTIME: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
		AGENT_QUEUE: { send: async () => {} },
		INBOUND_QUEUE: { send: async () => {} },
		MAILFLARE_RUNTIME: "node",
	};
	globalThis.__rulesEnv = env;
	globalThis.__rulesUser = users.admin;
	globalThis.__allowProof = false;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 404 });
	t.after(() => {
		globalThis.fetch = originalFetch;
		delete globalThis.__rulesEnv;
		delete globalThis.__rulesUser;
		delete globalThis.__allowProof;
	});
	// Block sender insert, then reset conflict update.
	await app.blockContact(env, { userId: "admin", domainId: "domain-1", mailboxId: "mb-team", address: "bad@example.net" });
	assert.equal(database.db.prepare("SELECT action, enabled FROM routing_rules WHERE id = 'block:mb-team:bad@example.net'").get().action, "trash");
	database.db.prepare("UPDATE routing_rules SET enabled = 0, action = 'store', label_ids = '[\"l1\"]' WHERE id = 'block:mb-team:bad@example.net'").run();
	await app.blockContact(env, { userId: "admin", domainId: "domain-1", mailboxId: "mb-team", address: "bad@example.net" });
	assert.deepEqual({ ...database.db.prepare("SELECT action, enabled, label_ids FROM routing_rules WHERE id = 'block:mb-team:bad@example.net'").get() }, { action: "trash", enabled: 1, label_ids: "[]" });
	// Block domain insert twice.
	await app.blockSenderDomain(env, { userId: "admin", domainId: "domain-1", mailboxId: "mb-team", address: "x@bad-domain.example" });
	await app.blockSenderDomain(env, { userId: "admin", domainId: "domain-1", mailboxId: "mb-team", address: "y@bad-domain.example" });
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM routing_rules WHERE id LIKE 'block-domain:%'").get().n, 1);
	// Domain rule POST and PATCH.
	const domainBody = { domainId: "domain-1", matchField: "sender", matchOperator: "contains", matchValue: "domain@example.net", action: "store", mailboxId: "mb-team", priority: 5 };
	const domainCreated = await app.domainRules.POST(req("/api/routing-rules/domain", "POST", domainBody, { Origin: "https://mail.test" }));
	assert.equal(domainCreated.status, 200, await domainCreated.clone().text());
	const { id: domainId } = await domainCreated.json();
	const domainPatched = await app.domainRule.PATCH(req(`/api/routing-rules/domain/${domainId}`, "PATCH", { ...domainBody, matchValue: "domain2@example.net" }, { Origin: "https://mail.test" }), ctx(domainId));
	assert.equal(domainPatched.status, 200);
	assert.equal(database.db.prepare("SELECT match_value FROM routing_rules WHERE id = ?").get(domainId).match_value, "domain2@example.net");
	// Old-body mallbox POST and PATCH.
	const oldCreated = await send(app.rules, "POST", "/api/routing-rules", { mailboxId: "mb-team", matchField: "email", matchOperator: "contains", matchValue: "old@example.net", destination: "folder:f1", priority: 1 });
	assert.equal(oldCreated.status, 200);
	const oldPatched = await send(app.rule, "PATCH", `/api/routing-rules/${oldCreated.body.id}`, { mailboxId: "mb-team", matchField: "email", matchOperator: "contains", matchValue: "old2@example.net", destination: "folder:f1", priority: 2 }, oldCreated.body.id);
	assert.equal(oldPatched.status, 200);
	assert.equal(database.db.prepare("SELECT match_value FROM routing_rules WHERE id = ?").get(oldCreated.body.id).match_value, "old2@example.net");
	// Enabled route and order route.
	const toggled = await send(app.enabled, "PATCH", `/api/routing-rules/${oldCreated.body.id}/enabled`, { enabled: false }, oldCreated.body.id);
	assert.equal(toggled.status, 200);
	assert.equal(database.db.prepare("SELECT enabled FROM routing_rules WHERE id = ?").get(oldCreated.body.id).enabled, 0);
	const mailboxIds = database.db.prepare("SELECT id FROM routing_rules WHERE mailbox_id = 'mb-team' AND scope = 'mailbox' ORDER BY id").all().map((row) => row.id);
	const reordered = await send(app.order, "PUT", "/api/routing-rules/order", { mailboxId: "mb-team", ruleIds: [...mailboxIds].reverse() });
	assert.equal(reordered.status, 200);
	assert.equal(database.db.prepare("SELECT priority FROM routing_rules WHERE id = ?").get(mailboxIds.at(-1)).priority, mailboxIds.length);
});

test("a stored domain regex survives a PATCH and apply unchanged, while new or changed regex is refused", async (t) => {
	const { sqlite } = await setup(t);
	const id = "block-domain:mb-team:bad.example";
	const pattern = "@(?:[^@\\s.]+\\.)*(?:bad\\.example)$";
	sqlite.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at, label_ids) VALUES (?, 'admin', 'domain-1', 'mailbox', 'mb-team', ?, 'sender', 'regex', ?, 'trash', 1, 100, 1, '[]')").run(id, pattern, pattern);
	const conditions = [{ field: "sender", operator: "regex", value: pattern }];
	const body = { mailboxId: "mb-team", name: "Block bad", match: "all", conditions, actions: { place: "trash", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false }, continueRules: true, enabled: true };
	const kept = await send(app.rule, "PATCH", `/api/routing-rules/${id}`, body, id);
	assert.equal(kept.status, 200, JSON.stringify(kept.body));
	assert.equal(sqlite.prepare("SELECT match_value FROM routing_rules WHERE id = ?").get(id).match_value, pattern);
	assert.equal(sqlite.prepare("SELECT name FROM routing_rules WHERE id = ?").get(id).name, "Block bad");
	const changed = await send(app.rule, "PATCH", `/api/routing-rules/${id}`, { ...body, conditions: [{ field: "sender", operator: "regex", value: "@other\\.example$" }] }, id);
	assert.equal(changed.status, 400);
	assert.equal(changed.body.code, "invalid_operator");
	const added = await send(app.rule, "PATCH", `/api/routing-rules/${id}`, { ...body, conditions: [...conditions, { field: "title", operator: "regex", value: "^Rechnung$" }] }, id);
	assert.equal(added.status, 400);
	assert.equal(added.body.code, "invalid_operator");
	const posted = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions }));
	assert.equal(posted.status, 400);
	assert.equal(posted.body.code, "invalid_operator");
	const applied = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true, definition: body });
	assert.equal(applied.status, 200, JSON.stringify(applied.body));
	const appliedChanged = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-team", scope: "inbox", dryRun: true, definition: { ...body, conditions: [{ field: "sender", operator: "regex", value: "@other\\.example$" }] } });
	assert.equal(appliedChanged.status, 400);
	assert.equal(appliedChanged.body.code, "invalid_operator");
});

test("defect 7: block rules do not count for the 100 limit and 1000 block rules still evaluate and apply", async (t) => {
	const { sqlite, db } = await setup(t);
	const insertBlock = sqlite.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value, action, mailbox_id, label_ids, priority, created_at) VALUES (?, 'admin', 'domain-1', 'mailbox', NULL, 1, ?, ?, ?, ?, 'trash', 'mb-team', '[]', 100, 1)");
	for (let index = 0; index < 100; index += 1) {
		insertBlock.run(`block:mb-team:user${index}@example.net`, `user${index}@example.net`, "email", "exact", `user${index}@example.net`);
	}
	const created = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions: [{ field: "title", operator: "contains", value: "Hello" }], actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	assert.equal(created.status, 200, "100 block rules leave the 100 rule slots free");
	// Another 100 normal rules fill the slots.
	const insertRule = sqlite.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value, action, mailbox_id, label_ids, priority, created_at, conditions, options) VALUES (?, 'admin', 'domain-1', 'mailbox', NULL, 1, '', 'email', 'contains', '', 'store', 'mb-team', '[]', 0, 1, ?, ?)");
	const conditionJson = JSON.stringify({ match: "all", items: [{ field: "title", operator: "contains", value: "x" }] });
	for (let index = 0; index < 100; index += 1) insertRule.run(`rule_limit_${index}`, conditionJson, JSON.stringify({ markRead: true }));
	const tooMany = await send(app.rules, "POST", "/api/routing-rules", definition({ conditions: [{ field: "title", operator: "contains", value: "Other" }], actions: { place: "folder:f1", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false } }));
	assert.equal(tooMany.status, 400);
	assert.equal(tooMany.body.code, "too_many_rules");
	// A fresh mailbox with 1000 block rules: evaluation and apply stay fast and work.
	const { sqlite: sqlite2, db: db2 } = await setup(t);
	const insert2 = sqlite2.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value, action, mailbox_id, label_ids, priority, created_at) VALUES (?, 'admin', 'domain-1', 'mailbox', NULL, 1, ?, ?, ?, ?, 'trash', 'mb-admin', '[]', 100, 1)");
	for (let index = 0; index < 500; index += 1) {
		insert2.run(`block:mb-admin:u${index}@example.net`, `u${index}@example.net`, "email", "exact", `u${index}@example.net`);
		insert2.run(`block-domain:mb-admin:d${index}.example`, `@(?:[^@\\s.]+\\.)*(?:d${index}\\.example)$`, "sender", "regex", `@(?:[^@\\s.]+\\.)*(?:d${index}\\.example)$`);
	}
	sqlite2.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES ('blocked','admin','mb-admin','inbound','u42@example.net','admin@example.com','Blocked','received',1), ('free','admin','mb-admin','inbound','friend@example.org','admin@example.com','Free','received',2)").run();
	const started = Date.now();
	const destination = await app.resolveInboxRuleActions(db2, { mailboxId: "mb-admin", toAddress: "admin@example.com", fromAddress: "u42@example.net", subject: "Blocked", content: "x", headers: {} });
	assert.equal(destination.status, "trash");
	const ids = (await app.listMailboxRules(db2, "mb-admin")).map((rule) => rule.id);
	assert.equal(ids.length, 1000);
	const allRules = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-admin", scope: "inbox", dryRun: true, ruleIds: ids });
	assert.equal(allRules.status, 200, JSON.stringify(allRules.body));
	assert.deepEqual(allRules.body.sample.map((item) => item.id), ["blocked"]);
	const dryAll = await send(app.apply, "POST", "/api/routing-rules/apply", { mailboxId: "mb-admin", scope: "inbox", dryRun: true });
	assert.equal(dryAll.status, 200);
	assert.deepEqual(dryAll.body.sample.map((item) => item.id), ["blocked"]);
	const elapsed = Date.now() - started;
	assert.ok(elapsed < 10_000, `1000 block rules took ${elapsed}ms`);
});
