import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("folders-labels-queries", `
	export { hasLabelId, hasLabelNamed, inLabelView } from "./src/lib/labels/conditions.ts";
	export { messages as messagesTable } from "./src/db/schema/index.ts";
	export { and, eq } from "drizzle-orm";
`);

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('l1', 'owner', 'mb1', 'Work', '#2563eb', 'work', 0, 1);
`;

test("the label filter uses the label's primary index instead of a correlated mailbox scan", async (t) => {
	const f = await newDatabase(t, seed);
	const insert = f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES (?, 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', ?)");
	for (let index = 0; index < 5000; index += 1) insert.run(`m${index}`, index + 1);
	const link = f.sqlite.prepare("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('l1', ?, 'mb1', 1)");
	for (let index = 0; index < 1000; index += 1) link.run(`m${index}`);

	let captured = "";
	const prepare = f.env.DB.prepare.bind(f.env.DB);
	t.mock.method(f.env.DB, "prepare", (sql) => {
		if (sql.includes("message_labels")) captured = sql;
		return prepare(sql);
	});
	const started = performance.now();
	const rows = await f.db
		.select({ id: app.messagesTable.id })
		.from(app.messagesTable)
		.where(app.and(app.eq(app.messagesTable.mailboxId, "mb1"), app.hasLabelId("l1"), app.inLabelView));
	const elapsed = performance.now() - started;
	assert.equal(rows.length, 1000);
	assert.ok(elapsed < 500, `label filter took ${elapsed.toFixed(1)} ms`);
	assert.ok(captured, "captured the label filter query");
	const placeholders = (captured.match(/\?/g) ?? []).length;
	const plan = f.sqlite.prepare(`EXPLAIN QUERY PLAN ${captured}`).all(...Array(placeholders).fill("l1")).map((row) => row.detail).join("\n");
	assert.match(plan, /SEARCH message_labels USING COVERING INDEX/, plan);
	assert.doesNotMatch(plan, /CORRELATED/, plan);
	assert.doesNotMatch(plan, /message_labels_mailbox_idx/, plan);

	const namedStarted = performance.now();
	const named = await f.db
		.select({ id: app.messagesTable.id })
		.from(app.messagesTable)
		.where(app.and(app.eq(app.messagesTable.mailboxId, "mb1"), app.hasLabelNamed("work"), app.inLabelView));
	assert.equal(named.length, 1000);
	assert.ok(performance.now() - namedStarted < 500);
});
