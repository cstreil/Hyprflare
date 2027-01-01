import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("calendar-scheduling-send", `
	export { sendEmail } from "./src/lib/email/send.ts";
`, {});

test("scheduling discardFailedCopy always removes the failed Sent copy while the job keeps the failure", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'owner@example.test', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 'personal', 1);
	`);
	env.BUCKET = memoryBucket();
	env.EMAIL = {
		send: async () => { throw Object.assign(new Error("Invalid email address: Invalid email user"), { code: "E_VALIDATION_ERROR", status: 400 }); },
	};
	await assert.rejects(app.sendEmail(env, {
		userId: "u1", mailboxId: "mb1", from: "owner@example.test", to: "guest@example.test",
		subject: "Invitation: Review", text: "Come", discardFailedCopy: "always",
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: new TextEncoder().encode("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n").buffer }],
	}));
	const job = sqlite.prepare("SELECT status, message_id, error FROM outbound_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, null);
	assert.match(job.error, /"kind":"rejected"/);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE direction = 'outbound'").get().n, 0, "no failed copy accumulates in Sent for a scheduling attempt");
});
