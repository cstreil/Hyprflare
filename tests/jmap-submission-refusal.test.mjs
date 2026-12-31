import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-submission-refusal", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/email/send": `export async function sendEmail(){ throw globalThis.__submissionError; }`,
	},
});

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

async function fixture(t) {
	const { env, db, sqlite } = await newDatabase(t, `${sharedMailboxSeed("full_access")}
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, bcc_addr, subject, text_body, status, read, created_at)
		VALUES ('draft-1', 'delegate', 'mb-team', 'outbound', 'team@example.com', 'Bad <Bad@Example.Net>', 'cc@example.net', NULL, 'Hi', 'Body', 'draft', 1, 1);
	`);
	t.after(() => { delete globalThis.__submissionError; });
	const ctx = {
		env, db, accountId: "delegate", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { keyId: "key", keyKind: "app", userId: "delegate", email: "delegate@example.com", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null },
	};
	const submit = async (error) => {
		globalThis.__submissionError = error;
		const response = await app.processRequest(ctx, { using: USING, methodCalls: [["EmailSubmission/set", { create: { s: { emailId: "draft-1", identityId: "mb-team~team@example.com" } } }, "c"]] });
		assert.equal(response.methodResponses[0][0], "EmailSubmission/set");
		return response.methodResponses[0][1];
	};
	return { sqlite, submit };
}

test("a recipient refused by the provider is invalidRecipients with the addresses", async (t) => {
	const { submit } = await fixture(t);
	const result = await submit(Object.assign(new Error('Resend: Invalid "to" field.'), { code: "RECIPIENT_REFUSED", addresses: ["bad@example.net"], status: 422 }));
	assert.deepEqual(result.notCreated.s, { type: "invalidRecipients", description: 'Resend: Invalid "to" field.', invalidRecipients: ["Bad@Example.Net"] });
	assert.deepEqual(result.created, {});
});

test("other provider refusals keep forbidden with a readable description", async (t) => {
	const { submit } = await fixture(t);
	const result = await submit(Object.assign(new Error("The sending provider is temporarily down"), { code: "SOME_OTHER_FAILURE" }));
	assert.deepEqual(result.notCreated.s, { type: "forbidden", description: "The sending provider is temporarily down" });
});
