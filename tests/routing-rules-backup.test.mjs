import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import Database from "better-sqlite3";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-routing-rules-backup-"));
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

function database({ oldColumns = false } = {}) {
	const sqlite = new Database(":memory:");
	sqlite.pragma("foreign_keys = ON");
	for (const migration of migrations) {
		if (oldColumns && migration.name === "0127_routing_rule_conditions.sql") continue;
		for (const statement of migration.statements) sqlite.exec(statement);
	}
	sqlite.exec(`
		INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('owner', 'owner@example.test', 'Owner', 'x', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'one', 'personal', 1);
	`);
	return sqlite;
}

test("backup and restore keep rule conditions and options, and older backups restore with null columns", async () => {
	const source = database();
	source.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, name, mailbox_id, pattern, match_field, match_operator, match_value, action, label_ids, enabled, priority, created_at, conditions, options) VALUES
			('new', 'owner', 'd1', 'mailbox', 'Complex', 'mb1', '', 'sender', 'contains', '', 'store', '[]', 1, 1, 1,
				'{"match":"any","items":[{"field":"sender_name","operator":"contains","value":"Müller"},{"field":"attachment","operator":"is","value":""}]}',
				'{"archive":true,"markRead":true,"star":true,"continue":true}'),
			('old', 'owner', 'd1', 'mailbox', NULL, 'mb1', 'a@b.test', 'email', 'exact', 'a@b.test', 'store', '[]', 1, 0, 2, NULL, NULL);
	`);
	const document = JSON.parse(new TextDecoder().decode(await lib.exportDatabaseRecords(d1(source))));
	const newRow = document.tables.routing_rules.find((row) => row.id === "new");
	assert.equal(newRow.options, '{"archive":true,"markRead":true,"star":true,"continue":true}');
	assert.match(newRow.conditions, /sender_name/);
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

	const target = database();
	await lib.restoreDatabaseRecords(d1(target), content, { bucket: memoryBucket() });
	assert.deepEqual(target.prepare("SELECT id, conditions, options, action FROM routing_rules ORDER BY id").all().map((row) => ({ ...row })), [
		{ id: "new", conditions: newRow.conditions, options: newRow.options, action: "store" },
		{ id: "old", conditions: null, options: null, action: "store" },
	]);

	// A backup from before the two columns restores into the new database with both null.
	const older = JSON.parse(JSON.stringify(document));
	for (const row of older.tables.routing_rules) {
		delete row.conditions;
		delete row.options;
	}
	const olderBytes = new TextEncoder().encode(JSON.stringify(older));
	const olderContent = olderBytes.buffer.slice(olderBytes.byteOffset, olderBytes.byteOffset + olderBytes.byteLength);
	const target2 = database();
	await lib.restoreDatabaseRecords(d1(target2), olderContent, { bucket: memoryBucket() });
	assert.deepEqual(target2.prepare("SELECT id, conditions, options, match_value FROM routing_rules ORDER BY id").all().map((row) => ({ ...row })), [
		{ id: "new", conditions: null, options: null, match_value: "" },
		{ id: "old", conditions: null, options: null, match_value: "a@b.test" },
	]);

	// A new backup into a database before the two columns drops the unknown columns; the new rule never matches.
	const oldTarget = database({ oldColumns: true });
	await lib.restoreDatabaseRecords(d1(oldTarget), content, { bucket: memoryBucket() });
	assert.equal(oldTarget.prepare("SELECT count(*) AS n FROM pragma_table_info('routing_rules') WHERE name IN ('conditions','options')").get().n, 0);
	assert.deepEqual(oldTarget.prepare("SELECT id, match_value, pattern FROM routing_rules WHERE id = 'new'").get(), { id: "new", match_value: "", pattern: "" });
});
