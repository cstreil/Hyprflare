import { isExternalDatabase } from "@/db/external";
import type { DatabaseDialect } from "@/db/dialect";
import sqliteBundle from "./bundle.json";
import { applyPluginMigrations, getPendingPluginMigrations } from "@/lib/plugins/migrations";
import { listTableNames, quoteIdentifier } from "@/db/introspect";
import { isMissingTableError } from "@/lib/database-errors";
import { folderSiblingKey } from "@/lib/folders/tree";
import { migratedLabelId } from "@/lib/labels/migrated";
import mysqlBundle from "./bundle-mysql.json";
import postgresBundle from "./bundle-postgres.json";
import type { BundledMigration, MigrationNameRow, MigrationResult, MigrationStatus } from "./types";

const BUNDLES: Record<DatabaseDialect, BundledMigration[]> = {
	sqlite: sqliteBundle.migrations as BundledMigration[],
	postgres: postgresBundle.migrations as BundledMigration[],
	mysql: mysqlBundle.migrations as BundledMigration[],
};

/** D1 keeps the table name Wrangler uses, so `wrangler d1 migrations apply` and the in-app runner agree. */
const MIGRATION_TABLES: Record<DatabaseDialect, { table: string; create: string; exists: string }> = {
	sqlite: {
		table: "d1_migrations",
		create: "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
		exists: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'",
	},
	postgres: {
		table: "mailflare_migrations",
		create: "CREATE TABLE IF NOT EXISTS mailflare_migrations (id BIGSERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
		exists: "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'mailflare_migrations'",
	},
	mysql: {
		table: "mailflare_migrations",
		create: "CREATE TABLE IF NOT EXISTS mailflare_migrations (id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(191) NOT NULL UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
		exists: "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = database() AND table_name = 'mailflare_migrations'",
	},
};

export function migrationDialect(db: D1Database): DatabaseDialect {
	return isExternalDatabase(db) ? db.config.dialect : "sqlite";
}

async function getAppliedMigrationNames(db: D1Database): Promise<string[]> {
	const { table, exists } = MIGRATION_TABLES[migrationDialect(db)];
	const found = await db.prepare(exists).first<MigrationNameRow>();
	if (!found) return [];

	const result = await db.prepare(`SELECT name FROM ${table}`).all<MigrationNameRow>();
	return result.results.map((row) => row.name);
}

export async function getMigrationStatus(db: D1Database): Promise<MigrationStatus> {
	const migrations = BUNDLES[migrationDialect(db)];
	const applied = new Set(await getAppliedMigrationNames(db));
	const committed = new Set(migrations.map((migration) => migration.name));
	const pending = [
		...migrations.filter((migration) => !applied.has(migration.name)).map((migration) => migration.name),
		...(await getPendingPluginMigrations(db, migrationDialect(db))),
	];
	const unknown = [...applied].filter((name) => !committed.has(name)).sort();

	return { ready: pending.length === 0 && unknown.length === 0, pending, unknown };
}

export async function applyPendingMigrations(db: D1Database): Promise<MigrationResult> {
	const dialect = migrationDialect(db);
	const migrations = BUNDLES[dialect];
	const { table, create } = MIGRATION_TABLES[dialect];
	const initial = await getMigrationStatus(db);
	if (initial.unknown.length > 0) {
		throw new Error("The database contains migrations that are not part of this Mailflare release.");
	}

	await db.prepare(create).run();
	const applied: string[] = [];

	for (const name of initial.pending) {
		const migration = migrations.find((candidate) => candidate.name === name);
		if (!migration) continue;

		try {
			if (dialect === "mysql") {
				// MySQL commits DDL implicitly, so a transaction cannot make a migration atomic. Record it last,
				// so a failed migration is retried rather than skipped.
				for (const statement of migration.statements) await db.prepare(statement).run();
				await db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).bind(name).run();
			} else {
				await db.batch([
					db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).bind(name),
					...migration.statements.map((statement) => db.prepare(statement)),
				]);
			}
			applied.push(name);
		} catch (error) {
			if (dialect !== "mysql") {
				const completed = await db.prepare(`SELECT name FROM ${table} WHERE name = ?`).bind(name).first<MigrationNameRow>();
				if (completed) continue;
			}
			throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : "Database error"}`);
		}
	}

	// After core: plugin tables may reference core tables.
	applied.push(...(await applyPluginMigrations(db, dialect)));
	// Idempotent: an external account's folder may need restoring on any later run too.
	await restoreExternalClientFolders(db, dialect);
	return { ...(await getMigrationStatus(db)), applied };
}

/**
 * SQLite core migrations run before the external-accounts plugin exists, so the new label
 * migration cannot see `email_client_folders` there. Once plugin tables exist, folders those
 * tables still point at are restored from their label twin (same id, name and colour).
 */
async function restoreExternalClientFolders(db: D1Database, dialect: DatabaseDialect): Promise<void> {
	const tables = await listTableNames(db);
	const refTables = ["email_client_folders", "email_client_messages"].filter((table) => tables.has(table));
	if (refTables.length === 0 || !tables.has("labels") || !tables.has("folders")) return;
	const refs = new Set<string>();
	for (const table of refTables) {
		try {
			const rows = await db.prepare(`SELECT DISTINCT folder_id FROM ${quoteIdentifier(dialect, table)} WHERE folder_id IS NOT NULL`).all<{ folder_id: string }>();
			for (const row of rows.results) if (row.folder_id) refs.add(String(row.folder_id));
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
	}
	if (refs.size === 0) return;
	const existing = new Set((await db.prepare("SELECT id FROM folders").all<{ id: string }>()).results.map((row) => String(row.id)));
	const missing = [...refs].filter((id) => !existing.has(id));
	if (missing.length === 0) return;
	for (let offset = 0; offset < missing.length; offset += 90) {
		const chunk = missing.slice(offset, offset + 90);
		const placeholders = chunk.map(() => "?").join(",");
		const labelIds = chunk.map(migratedLabelId);
		const labels = await db.prepare(`SELECT id, user_id, mailbox_id, name, color, created_at FROM labels WHERE id IN (${placeholders})`).bind(...labelIds).all<{ id: string; user_id: string; mailbox_id: string; name: string; color: string; created_at: number }>();
		const byLabelId = new Map(labels.results.map((label) => [String(label.id), label]));
		for (const folderId of chunk) {
			const label = byLabelId.get(migratedLabelId(folderId));
			if (!label) continue;
			const key = folderSiblingKey(null, String(label.name));
			const sibling = await db.prepare("SELECT id FROM folders WHERE mailbox_id = ? AND sibling_key = ? LIMIT 1").bind(label.mailbox_id, key).first();
			await db.prepare("INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sibling_key, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(folderId, label.user_id, label.mailbox_id, label.name, label.color, null, sibling ? null : key, 0, label.created_at).run();
		}
	}
}
