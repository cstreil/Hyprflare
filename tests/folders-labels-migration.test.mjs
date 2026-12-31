import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-folders-labels-migration-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
		`,
		resolveDir: root,
		sourcefile: "migration-entry.ts",
	},
	outfile: join(outDir, "migration.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(outDir, "migration.mjs")).href);
const { migrations } = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"));
const oldMigrations = migrations.filter((migration) => migration.name !== "0126_folders_labels.sql");
const newMigration = migrations.find((migration) => migration.name === "0126_folders_labels.sql");
const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('mb1', 'owner', 'd1', 'one', 'personal', 1),
		('mb2', 'owner', 'd1', 'two', 'personal', 1);
	INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES
		('f1', 'owner', 'mb1', 'Rechnungen 2026', '#2563eb', 1),
		('f2', 'owner', 'mb1', 'Rechnungen-2026', '#dc2626', 2),
		('f3', 'owner', 'mb2', 'Rechnungen 2026', '#16a34a', 3),
		('f4', 'owner', 'mb1', 'Ext Folder', '#7c3aed', 4),
		('f5', 'owner', 'mb1', 'Kept Folder', '#ea580c', 5);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, thread_id, created_at) VALUES
		('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't1', 1),
		('m2', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't1', 2),
		('m3', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't3', 3),
		('m4', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', 'f5', 't4', 4),
		('m5', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', NULL, 't5', 5),
		('m6', 'owner', 'mb2', 'inbound', 'a@b.test', 'two@example.test', 'received', NULL, 't6', 6);
	INSERT INTO conversation_labels (id, folder_id, mailbox_id, thread_key, created_at) VALUES
		('c1', 'f1', 'mb1', 't1', 10),
		('c2', 'f2', 'mb1', 't1', 11),
		('c3', 'f1', 'mb1', 'm3', 12),
		('c4', 'f3', 'mb2', 'm6', 13);
	INSERT INTO routing_rules (id, user_id, domain_id, pattern, mailbox_id, folder_id, action, priority, created_at) VALUES
		('r1', 'owner', 'd1', 'a@b.test', 'mb1', 'f1', 'store', 0, 1);
`;

function oldDatabase(extra = "", external = true) {
	const database = new app.SqliteDatabase(":memory:");
	const db = database.db;
	db.pragma("foreign_keys = ON");
	for (const migration of oldMigrations) for (const statement of migration.statements) db.exec(statement);
	db.exec(SEED);
	if (external) {
		db.exec("CREATE TABLE email_client_folders (id text PRIMARY KEY, folder_id text)");
		db.exec("CREATE TABLE email_client_messages (id text PRIMARY KEY, folder_id text)");
		db.exec("INSERT INTO email_client_folders VALUES ('ef1', 'f4')");
	}
	db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)");
	for (const migration of oldMigrations) db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(migration.name);
	if (extra) db.exec(extra);
	return database;
}

function applyNewRaw(database) {
	for (const statement of newMigration.statements) database.db.exec(statement);
}

function verifyCoreMoved(db, expectedFolders = ["f5"]) {
	const labels = db.prepare("SELECT id, mailbox_id, name, color, keyword, sort_order, created_at FROM labels ORDER BY id").all();
	assert.deepEqual(labels, [
		{ id: "lbl_f1", mailbox_id: "mb1", name: "Rechnungen 2026", color: "#2563eb", keyword: "rechnungen-2026", sort_order: 0, created_at: 1 },
		{ id: "lbl_f2", mailbox_id: "mb1", name: "Rechnungen-2026", color: "#dc2626", keyword: "rechnungen-2026--2", sort_order: 0, created_at: 2 },
		{ id: "lbl_f3", mailbox_id: "mb2", name: "Rechnungen 2026", color: "#16a34a", keyword: "rechnungen-2026", sort_order: 0, created_at: 3 },
		{ id: "lbl_f4", mailbox_id: "mb1", name: "Ext Folder", color: "#7c3aed", keyword: "ext-folder", sort_order: 0, created_at: 4 },
		{ id: "lbl_f5", mailbox_id: "mb1", name: "Kept Folder", color: "#ea580c", keyword: "kept-folder", sort_order: 0, created_at: 5 },
	]);
	const links = db.prepare("SELECT label_id, message_id, mailbox_id, created_at FROM message_labels ORDER BY label_id, message_id").all();
	assert.deepEqual(links, [
		{ label_id: "lbl_f1", message_id: "m1", mailbox_id: "mb1", created_at: 10 },
		{ label_id: "lbl_f1", message_id: "m2", mailbox_id: "mb1", created_at: 10 },
		{ label_id: "lbl_f1", message_id: "m3", mailbox_id: "mb1", created_at: 12 },
		{ label_id: "lbl_f2", message_id: "m1", mailbox_id: "mb1", created_at: 11 },
		{ label_id: "lbl_f2", message_id: "m2", mailbox_id: "mb1", created_at: 11 },
		{ label_id: "lbl_f3", message_id: "m6", mailbox_id: "mb2", created_at: 13 },
	]);
	assert.equal(db.prepare("SELECT count(*) AS n FROM conversation_labels").get().n, 0);
	assert.deepEqual({ ...db.prepare("SELECT label_ids, folder_id FROM routing_rules WHERE id = 'r1'").get() }, { label_ids: '["lbl_f1"]', folder_id: null });
	const folderIds = db.prepare("SELECT id FROM folders").all().map((row) => row.id);
	assert.deepEqual(db.prepare("SELECT id FROM folders ORDER BY id").all().map((row) => row.id), expectedFolders);
	assert.equal(labels.some((label) => folderIds.includes(label.id)), false, "labels and folders have their own ids");
	for (const row of db.prepare("SELECT name, sibling_key FROM folders").all()) {
		assert.equal(row.sibling_key, `/${String(row.name).toLowerCase()}`);
	}
}

test("the data migration copies folders to labels, expands conversation labels and moves rules", () => {
	const database = oldDatabase();
	applyNewRaw(database);
	verifyCoreMoved(database.db);
	const columns = database.db.prepare("PRAGMA table_info(folders)").all().map((row) => row.name);
	assert.ok(columns.includes("parent_id"));
	assert.ok(columns.includes("sort_order"));
	database.db.close();
});

test("the data migration allows folder names that differ only in case and keeps the first sibling key", () => {
	const database = oldDatabase(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES
			('f6', 'owner', 'mb1', 'Work', '#2563eb', 6),
			('f7', 'owner', 'mb1', 'work ', '#dc2626', 7);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES
			('m7', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', 'f6', 7),
			('m8', 'owner', 'mb1', 'inbound', 'a@b.test', 'one@example.test', 'received', 'f7', 8);
	`);
	applyNewRaw(database);
	const db = database.db;
	assert.deepEqual(db.prepare("SELECT id, sibling_key FROM folders WHERE id IN ('f6', 'f7') ORDER BY created_at").all(), [
		{ id: "f6", sibling_key: "/work" },
		{ id: "f7", sibling_key: null },
	]);
	assert.deepEqual(db.prepare("SELECT id, keyword FROM labels WHERE id IN ('lbl_f6', 'lbl_f7') ORDER BY id").all(), [
		{ id: "lbl_f6", keyword: "work" },
		{ id: "lbl_f7", keyword: "work--2" },
	]);
	db.close();
});

test("the data migration on an empty database creates no rows", () => {
	const database = new app.SqliteDatabase(":memory:");
	const db = database.db;
	for (const migration of oldMigrations) for (const statement of migration.statements) db.exec(statement);
	applyNewRaw(database);
	for (const table of ["folders", "labels", "message_labels", "conversation_labels", "routing_rules"]) {
		assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
	}
	assert.equal(db.prepare("SELECT count(*) AS n FROM labels").get().n, 0);
	db.close();
});

test("a linked message keeps its folder and external account folders survive the runtime step", async () => {
	const database = oldDatabase();
	const ran = await app.applyMigrations(database, join(root, "drizzle", "migrations"));
	assert.ok(ran.includes("0126_folders_labels.sql"));
	const db = database.db;
	assert.deepEqual(db.prepare("SELECT id FROM folders ORDER BY id").all().map((row) => row.id), ["f4", "f5"]);
	const restored = { ...db.prepare("SELECT id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at FROM folders WHERE id = 'f4'").get() };
	assert.deepEqual(restored, { id: "f4", user_id: "owner", mailbox_id: "mb1", name: "Ext Folder", color: "#7c3aed", parent_id: null, sort_order: 0, created_at: 4 });
	assert.equal(db.prepare("SELECT sibling_key FROM folders WHERE id = 'f4'").get().sibling_key, "/ext folder");
	verifyCoreMoved(db, ["f4", "f5"]);
	db.close();
});

function d1Over(sqlite) {
	return {
		prepare(sql) {
			const statement = {
				values: [],
				bind(...values) { statement.values = values; return statement; },
				async all() { return { results: sqlite.prepare(sql).all(...statement.values), success: true, meta: {} }; },
				async run() { const result = sqlite.prepare(sql).run(...statement.values); return { results: [], success: true, meta: { changes: result.changes } }; },
				async first(column) { const row = sqlite.prepare(sql).get(...statement.values); return (column && row ? row[column] : row) ?? null; },
			};
			return statement;
		},
		async batch(statements) {
			const results = [];
			for (const statement of statements) results.push(await statement.run());
			return results;
		},
	};
}

test("the migration service restores an external account folder when the core migration is already recorded", async () => {
	// A run that recorded 0126 but was interrupted before the external-folder restore.
	const database = oldDatabase();
	const db = database.db;
	for (const statement of newMigration.statements) db.exec(statement);
	db.prepare("INSERT INTO d1_migrations (name) VALUES ('0126_folders_labels.sql')").run();
	assert.equal(db.prepare("SELECT id FROM folders WHERE id = 'f4'").get(), undefined);
	const result = await app.applyPendingMigrations(d1Over(db));
	assert.equal(result.pending.includes("0126_folders_labels.sql"), false);
	assert.deepEqual({ ...db.prepare("SELECT id, name, color FROM folders WHERE id = 'f4'").get() }, { id: "f4", name: "Ext Folder", color: "#7c3aed" });
	db.close();
});

test("a deleted external account folder is not restored by a later migration check", async () => {
	const database = oldDatabase();
	await app.applyMigrations(database, join(root, "drizzle", "migrations"));
	const db = database.db;
	// What deleteFolder does: remove the folder and clear the plugin's reference to it.
	db.exec("UPDATE email_client_folders SET folder_id = NULL WHERE folder_id = 'f4'; UPDATE email_client_messages SET folder_id = NULL WHERE folder_id = 'f4'; DELETE FROM folders WHERE id = 'f4';");
	const ran = await app.applyMigrations(database, join(root, "drizzle", "migrations"));
	assert.deepEqual(ran, []);
	assert.equal(db.prepare("SELECT id FROM folders WHERE id = 'f4'").get(), undefined);
	assert.ok(db.prepare("SELECT id FROM labels WHERE id = 'lbl_f4'").get());
	db.close();
});

test("the external account folder restore runs again on a later migration check", async () => {
	const database = oldDatabase("", false);
	await app.applyMigrations(database, join(root, "drizzle", "migrations"));
	const db = database.db;
	assert.equal(db.prepare("SELECT id FROM folders WHERE id = 'f4'").get(), undefined, "folder f4 was removed when no external account named it");
	assert.ok(db.prepare("SELECT id FROM labels WHERE id = 'lbl_f4'").get(), "its label twin remains");
	db.exec("CREATE TABLE email_client_folders (id text PRIMARY KEY, folder_id text)");
	db.exec("CREATE TABLE email_client_messages (id text PRIMARY KEY, folder_id text)");
	db.exec("INSERT INTO email_client_folders VALUES ('ef1', 'f4')");
	const ran = await app.applyMigrations(database, join(root, "drizzle", "migrations"));
	assert.deepEqual(ran, []);
	assert.deepEqual({ ...db.prepare("SELECT id, name, color FROM folders WHERE id = 'f4'").get() }, { id: "f4", name: "Ext Folder", color: "#7c3aed" });
	assert.ok(db.prepare("SELECT id FROM labels WHERE id = 'lbl_f4'").get());
	db.close();
});
