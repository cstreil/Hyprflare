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
const outDir = mkdtempSync(join(root, "tests", ".tmp-message-flags-backup-"));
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

const seed = `
	INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('owner', 'owner@example.test', 'Owner', 'x', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'one', 'personal', 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES
		('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'Question', 'received', 1),
		('d1', 'owner', 'mb1', 'outbound', 'one@example.test', 'a@b.test', 'Re: Question', 'draft', 2);
	INSERT INTO message_flags (message_id, answered, forwarded) VALUES ('m1', 1, 1);
	INSERT INTO message_draft_origins (draft_id, source_message_id, kind) VALUES ('d1', 'm1', 'reply');
`;

test("backups keep message flags and draft origins", async () => {
	const source = database();
	source.exec(seed);
	const document = JSON.parse(new TextDecoder().decode(await lib.exportDatabaseRecords(d1(source))));
	assert.deepEqual(document.tables.message_flags, [{ message_id: "m1", answered: 1, forwarded: 1 }]);
	assert.deepEqual(document.tables.message_draft_origins, [{ draft_id: "d1", source_message_id: "m1", kind: "reply" }]);
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

	const target = database();
	await lib.restoreDatabaseRecords(d1(target), content, { bucket: memoryBucket() });
	assert.deepEqual(target.prepare("SELECT message_id, answered, forwarded FROM message_flags").all(), [{ message_id: "m1", answered: 1, forwarded: 1 }]);
	assert.deepEqual(target.prepare("SELECT draft_id, source_message_id, kind FROM message_draft_origins").all(), [{ draft_id: "d1", source_message_id: "m1", kind: "reply" }]);
});

test("an older backup without the flag tables restores unchanged", async () => {
	const source = database();
	source.exec(seed);
	const document = JSON.parse(new TextDecoder().decode(await lib.exportDatabaseRecords(d1(source))));
	delete document.tables.message_flags;
	delete document.tables.message_draft_origins;
	document.includedTables = document.includedTables.filter((table) => table !== "message_flags" && table !== "message_draft_origins");
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

	const target = database();
	await lib.restoreDatabaseRecords(d1(target), content, { bucket: memoryBucket() });
	assert.equal(target.prepare("SELECT count(*) AS n FROM messages").get().n, 2);
	assert.equal(target.prepare("SELECT count(*) AS n FROM message_flags").get().n, 0);
	assert.equal(target.prepare("SELECT count(*) AS n FROM message_draft_origins").get().n, 0);
});

test("a database that has not run the flag migration still restores an older backup", async () => {
	const source = database();
	source.exec(seed);
	const document = JSON.parse(new TextDecoder().decode(await lib.exportDatabaseRecords(d1(source))));
	delete document.tables.message_flags;
	delete document.tables.message_draft_origins;
	document.includedTables = document.includedTables.filter((table) => table !== "message_flags" && table !== "message_draft_origins");
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

	const target = database();
	target.exec("DROP TABLE message_draft_origins; DROP TABLE message_flags;");
	await lib.restoreDatabaseRecords(d1(target), content, { bucket: memoryBucket() });
	assert.equal(target.prepare("SELECT count(*) AS n FROM messages").get().n, 2);
	assert.equal(target.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_flags'").get(), undefined);
});
