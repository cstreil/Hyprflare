import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("shared-mailbox-access", `
	export { getMailboxAccessLevel, getMessageWithAccess, listAccessibleMailboxes } from "./src/lib/mailboxes/access.ts";
`);

test("a person with a grant on a shared mailbox reads it, one without does not", async (t) => {
	const { db } = await newDatabase(t, `
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES
			('owner', 'owner@example.com', 'Owner', 'x', 'user', 1),
			('reader', 'reader@example.com', 'Reader', 'x', 'user', 1),
			('outsider', 'outsider@example.com', 'Outsider', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('domain', 'owner', 'example.com', 'zone', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('shared', 'owner', 'domain', 'shared', 'shared', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('grant', 'shared', 'reader', 'read_only', 101);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, thread_id, snippet, text_body, html_body, raw_r2_key, created_at)
			VALUES ('msg', 'owner', 'shared', 'inbound', 'a@example.org', 'shared@example.com', 'received', 0, 'thread', 'preview', 'body', '<p>body</p>', 'raw', 1);
	`);
	const reader = { id: "reader", email: "reader@example.com", role: "user" };
	const outsider = { id: "outsider", email: "outsider@example.com", role: "user" };

	assert.equal((await app.getMailboxAccessLevel(db, reader, "shared"))?.canRead, true);
	assert.equal(await app.getMailboxAccessLevel(db, outsider, "shared"), null);
	assert.equal((await app.getMessageWithAccess(db, reader, "msg"))?.access.canRead, true);
	assert.equal(await app.getMessageWithAccess(db, outsider, "msg"), null);
	assert.ok((await app.listAccessibleMailboxes(db, reader)).some((mailbox) => mailbox.id === "shared"));
	assert.equal((await app.listAccessibleMailboxes(db, outsider)).some((mailbox) => mailbox.id === "shared"), false);
});
