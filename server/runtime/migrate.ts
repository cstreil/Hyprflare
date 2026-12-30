import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import type { SqliteDatabase } from "./sqlite-database";
import { folderSiblingKey } from "../../src/lib/folders/tree";
import { migratedLabelId } from "../../src/lib/labels/migrated";

/**
 * Apply the repository's D1 migrations to the local database in journal
 * order, recording them in `d1_migrations` exactly as Wrangler does. A fresh
 * database and an upgraded one therefore follow the same path, and the
 * hand-copied bootstrap schema in src/lib/setup/migration.ts is never used
 * here.
 */
export async function applyMigrations(database: SqliteDatabase, migrationsDir: string): Promise<string[]> {
	const db = database.db;
	db.exec(
		"CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
	);
	const applied = new Set(db.prepare("SELECT name FROM d1_migrations").all().map((row) => (row as { name: string }).name));

	let order: string[];
	try {
		const journal = JSON.parse(await readFile(join(migrationsDir, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> };
		order = journal.entries.map((entry) => `${entry.tag}.sql`);
	} catch {
		order = [];
	}
	const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
	// Anything the journal does not list (hand-written migrations) runs after it, in name order.
	const names = [...order.filter((name) => files.includes(name)), ...files.filter((name) => !order.includes(name))];

	const ran: string[] = [];
	for (const name of names) {
		if (applied.has(name)) continue;
		const sql = await readFile(join(migrationsDir, name), "utf8");
		const statements = sql
			.split(/-->\s*statement-breakpoint/g)
			.map((statement) => statement.trim())
			.filter((statement) => statement && !/^--/.test(statement.replace(/\n.*/gs, "")) || statement.includes("\n"));
		db.exec("BEGIN");
		try {
			for (const statement of statements) {
				const clean = statement.replace(/^\s*--.*$/gm, "").trim();
				if (clean) db.exec(clean);
			}
			db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		ran.push(name);
	}
	// Idempotent: external account folders may still point at folders removed by an earlier run.
	restoreExternalClientFolders(db);
	return ran;
}

/** SQLite core migrations run before plugin tables; see src/lib/migrations/service.ts. */
function restoreExternalClientFolders(db: BetterSqlite3.Database): void {
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => (row as { name: string }).name);
	const refTables = ["email_client_folders", "email_client_messages"].filter((name) => tables.includes(name));
	if (refTables.length === 0 || !tables.includes("labels") || !tables.includes("folders")) return;
	const refs = new Set<string>();
	for (const table of refTables) {
		for (const row of db.prepare(`SELECT DISTINCT folder_id FROM "${table}" WHERE folder_id IS NOT NULL`).all() as Array<{ folder_id: string }>) {
			if (row.folder_id) refs.add(String(row.folder_id));
		}
	}
	if (refs.size === 0) return;
	const existing = new Set((db.prepare("SELECT id FROM folders").all() as Array<{ id: string }>).map((row) => String(row.id)));
	const selectLabel = db.prepare("SELECT id, user_id, mailbox_id, name, color, created_at FROM labels WHERE id = ?");
	const selectSibling = db.prepare("SELECT id FROM folders WHERE mailbox_id = ? AND sibling_key = ? LIMIT 1");
	const insert = db.prepare("INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sibling_key, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
	for (const id of refs) {
		if (existing.has(id)) continue;
		const label = selectLabel.get(migratedLabelId(id)) as { id: string; user_id: string; mailbox_id: string; name: string; color: string; created_at: number } | undefined;
		if (!label) continue;
		const key = folderSiblingKey(null, String(label.name));
		insert.run(id, label.user_id, label.mailbox_id, label.name, label.color, null, selectSibling.get(label.mailbox_id, key) ? null : key, 0, label.created_at);
	}
}
