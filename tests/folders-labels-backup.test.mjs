import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import Database from "better-sqlite3";
import { memoryBucket } from "./helpers/memory-bucket.mjs";
import { createdMigrationTables } from "../scripts/plugin-migration-files.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-folders-labels-backup-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: { contents: 'export * from "./src/lib/backups/export";', resolveDir: root, loader: "ts" },
	outfile: join(outDir, "backup.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
	banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
const lib = await import(pathToFileURL(join(outDir, "backup.mjs")).href);
const { migrations } = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"));
const generated = JSON.parse(readFileSync(join(root, "src/plugins/generated-migrations.json"), "utf8"));

function d1(sqlite) {
	const prepare = (sql) => {
		const statement = {
			values: [],
			bind(...values) { statement.values = values; return statement; },
			async all() { return { results: sqlite.prepare(sql).all(...statement.values), success: true, meta: {} }; },
			async run() { const result = sqlite.prepare(sql).run(...statement.values); return { results: [], success: true, meta: { changes: result.changes } }; },
			async first(column) { const row = sqlite.prepare(sql).get(...statement.values) ?? null; return column && row ? row[column] : row; },
		};
		return statement;
	};
	return { prepare, async batch(statements) { return Promise.all(statements.map((statement) => statement.run())); } };
}

function database() {
	const sqlite = new Database(":memory:");
	sqlite.pragma("foreign_keys = ON");
	for (const migration of migrations) for (const statement of migration.statements) sqlite.exec(statement);
	const present = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
	for (const plugin of generated.plugins) {
		for (const file of plugin.migrations.sqlite) {
			const tables = [...createdMigrationTables([file])];
			if (file.baseline && tables.length && tables.every((table) => present.get(table))) continue;
			for (const statement of file.statements) sqlite.exec(statement);
		}
	}
	return sqlite;
}

test("backups keep nested folders parent-first and restore labels, message_labels and rule label ids", async () => {
	const source = database();
	source.exec(`
		INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('owner', 'owner@example.test', 'Owner', 'x', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'one', 'personal', 1);
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
			('top', 'owner', 'mb1', 'Top', '#2563eb', NULL, 0, 1),
			('mid', 'owner', 'mb1', 'Mid', '#dc2626', 'top', 1, 2),
			('leaf', 'owner', 'mb1', 'Leaf', '#16a34a', 'mid', 2, 3);
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
			('l1', 'owner', 'mb1', 'Invoices', '#2563eb', 'invoices', 0, 1),
			('l2', 'owner', 'mb1', 'Urgent', '#dc2626', 'urgent', 1, 2);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES
			('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', 'leaf', 1),
			('m2', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 2);
		INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES
			('l1', 'm1', 'mb1', 1), ('l2', 'm1', 'mb1', 2), ('l1', 'm2', 'mb1', 3);
		INSERT INTO routing_rules (id, user_id, domain_id, pattern, mailbox_id, folder_id, label_ids, action, priority, created_at) VALUES
			('r1', 'owner', 'd1', 'a@b.test', 'mb1', 'leaf', '["l1"]', 'store', 0, 1);
	`);
	const document = JSON.parse(new TextDecoder().decode(await lib.exportDatabaseRecords(d1(source))));
	assert.deepEqual(document.tables.labels.map((row) => row.id).sort(), ["l1", "l2"]);
	assert.equal(document.tables.message_labels.length, 3);
	// Reverse the folder rows on purpose: restore must still insert parents before children.
	document.tables.folders.reverse();
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

	const target = database();
	await lib.restoreDatabaseRecords(d1(target), content, { bucket: memoryBucket() });
	const folders = target.prepare("SELECT id, parent_id, sort_order FROM folders ORDER BY id").all();
	assert.deepEqual(folders, [
		{ id: "leaf", parent_id: "mid", sort_order: 2 },
		{ id: "mid", parent_id: "top", sort_order: 1 },
		{ id: "top", parent_id: null, sort_order: 0 },
	]);
	assert.deepEqual(target.prepare("SELECT id, keyword FROM labels ORDER BY id").all(), [
		{ id: "l1", keyword: "invoices" },
		{ id: "l2", keyword: "urgent" },
	]);
	assert.deepEqual(target.prepare("SELECT label_id, message_id FROM message_labels ORDER BY label_id, message_id").all(), [
		{ label_id: "l1", message_id: "m1" },
		{ label_id: "l1", message_id: "m2" },
		{ label_id: "l2", message_id: "m1" },
	]);
	assert.deepEqual(target.prepare("SELECT folder_id, status FROM messages WHERE id = 'm1'").get(), { folder_id: "leaf", status: "received" });
	assert.deepEqual(target.prepare("SELECT folder_id, label_ids FROM routing_rules WHERE id = 'r1'").get(), { folder_id: "leaf", label_ids: '["l1"]' });
});

test("restoring a backup from before labels converts folders and conversation labels", async () => {
	const source = database();
	source.exec(`
		INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('owner', 'owner@example.test', 'Owner', 'x', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'one', 'personal', 1);
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES
			('f1', 'owner', 'mb1', 'Orders 2026', '#2563eb', 1),
			('f2', 'owner', 'mb1', 'Orders-2026', '#dc2626', 2),
			('f3', 'owner', 'mb1', 'Keep', '#16a34a', 3);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, thread_id, created_at) VALUES
			('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't1', 1),
			('m2', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't1', 2),
			('m3', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't2', 3),
			('m4', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', 'f3', 't3', 4);
		INSERT INTO conversation_labels (id, folder_id, mailbox_id, thread_key, created_at) VALUES
			('c1', 'f1', 'mb1', 't1', 10),
			('c2', 'f1', 'mb1', 't2', 12);
		INSERT INTO routing_rules (id, user_id, domain_id, pattern, mailbox_id, folder_id, action, priority, created_at) VALUES
			('r1', 'owner', 'd1', 'a@b.test', 'mb1', 'f1', 'store', 0, 1);
	`);
	const document = JSON.parse(new TextDecoder().decode(await lib.exportDatabaseRecords(d1(source))));
	// Shape of a backup written before labels split off from folders.
	delete document.tables.labels;
	delete document.tables.message_labels;
	document.includedTables = document.includedTables.filter((table) => table !== "labels" && table !== "message_labels");
	for (const folder of document.tables.folders) delete folder.sibling_key;
	for (const rule of document.tables.routing_rules) delete rule.label_ids;
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

	const target = database();
	await lib.restoreDatabaseRecords(d1(target), content, { bucket: memoryBucket() });
	assert.deepEqual(target.prepare("SELECT id, keyword FROM labels ORDER BY id").all(), [
		{ id: "lbl_f1", keyword: "orders-2026" },
		{ id: "lbl_f2", keyword: "orders-2026--2" },
		{ id: "lbl_f3", keyword: "keep" },
	]);
	assert.deepEqual(target.prepare("SELECT label_id, message_id FROM message_labels ORDER BY label_id, message_id").all(), [
		{ label_id: "lbl_f1", message_id: "m1" },
		{ label_id: "lbl_f1", message_id: "m2" },
		{ label_id: "lbl_f1", message_id: "m3" },
	]);
	assert.equal(target.prepare("SELECT count(*) AS n FROM conversation_labels").get().n, 0);
	assert.deepEqual(target.prepare("SELECT id, sibling_key FROM folders").all(), [{ id: "f3", sibling_key: "/keep" }]);
	assert.deepEqual(target.prepare("SELECT label_ids, folder_id FROM routing_rules WHERE id = 'r1'").get(), { label_ids: '["lbl_f1"]', folder_id: null });
	assert.deepEqual(target.prepare("SELECT folder_id FROM messages WHERE id = 'm4'").get(), { folder_id: "f3" });
});
