import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { newDatabase } = await loadApp("folders-labels-jmap-changes", "");
const pluginMigration = readFileSync(new URL("../extensions/plugin-app-email/migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, thread_id, created_at) VALUES ('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 't1', 1);
`;

test("label and membership changes write JMAP change records", async (t) => {
	const f = await newDatabase(t, seed);
	for (const statement of pluginMigration) f.sqlite.exec(statement);
	const changes = (objectType, objectId) => f.sqlite.prepare("SELECT change FROM jmap_changes WHERE object_type = ? AND object_id = ? ORDER BY seq").all(objectType, objectId).map((row) => row.change);

	f.sqlite.prepare("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('l1', 'owner', 'mb1', 'Work', '#2563eb', 'work', 0, 1)").run();
	assert.deepEqual(changes("label", "l1"), ["created"]);

	f.sqlite.prepare("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('l1', 'm1', 'mb1', 1)").run();
	assert.deepEqual(changes("label", "l1"), ["created", "updated"]);
	assert.ok(changes("email", "m1").length >= 2);

	f.sqlite.prepare("UPDATE labels SET color = '#dc2626' WHERE id = 'l1'").run();
	assert.deepEqual(changes("label", "l1"), ["created", "updated", "updated"]);
	const emailBeforeKeyword = changes("email", "m1").length;
	f.sqlite.prepare("UPDATE labels SET keyword = 'urgent' WHERE id = 'l1'").run();
	assert.deepEqual(changes("label", "l1"), ["created", "updated", "updated", "updated"]);
	assert.equal(changes("email", "m1").length, emailBeforeKeyword + 1, "a keyword change updates carrying messages");

	f.sqlite.prepare("DELETE FROM message_labels WHERE label_id = 'l1' AND message_id = 'm1'").run();
	assert.deepEqual(changes("label", "l1"), ["created", "updated", "updated", "updated", "updated"]);

	f.sqlite.prepare("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('l1', 'm1', 'mb1', 1)").run();
	f.sqlite.prepare("DELETE FROM labels WHERE id = 'l1'").run();
	const labelChanges = changes("label", "l1");
	assert.equal(labelChanges.at(-1), "destroyed");
	assert.equal(labelChanges.filter((change) => change === "destroyed").length, 1);
});
