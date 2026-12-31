import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-folders-labels-pg-loops-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
process.env.MAILFLARE_DB_DIALECT = "postgres";
await build({
	stdin: {
		contents: `
			export { sql } from "drizzle-orm";
			export { openExternalDatabase } from "./src/db/external.ts";
			export { getDb } from "./src/db/index.ts";
			export { resolveDatabaseConfig } from "./src/db/dialect.ts";
			export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
			export { createFolder, updateFolder, listFolders } from "./src/lib/folders/service.ts";
		`,
		resolveDir: root,
		sourcefile: "folders-labels-pg-loops-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

test("a move that closes a loop with a concurrent committed move is undone on PostgreSQL", async (t) => {
	const config = app.resolveDatabaseConfig({ DATABASE_URL: "pglite://memory" });
	const DB = app.openExternalDatabase(config, true);
	t.after(() => DB.sqlExecutor.close?.());
	const env = { DB };
	await app.applyPendingMigrations(env.DB);
	await env.DB.prepare("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind("owner", "owner@example.test", "h", "Owner", "user", 1).run();
	await env.DB.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind("d1", "owner", "example.test", "z1", "active", 1).run();
	await env.DB.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind("mb1", "owner", "d1", "owner", "personal", 1).run();
	const db = app.getDb(env);
	const a = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "A" });
	const b = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "B" });
	let raced = false;
	const racing = new Proxy(db, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (property === "run") {
				return async (query) => {
					const result = await value.call(target, query);
					if (!raced) {
						raced = true;
						// The other transaction committed B inside A before our commit was checked.
						await target.run(app.sql`UPDATE folders SET parent_id = ${a.id}, sibling_key = ${`/${a.id}:b`} WHERE id = ${b.id}`);
					}
					return result;
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	await assert.rejects(app.updateFolder(racing, a.id, { parentId: b.id }), (error) => error.code === "loop");
	const rows = await app.listFolders(db, "mb1");
	const byId = new Map(rows.map((row) => [row.id, row]));
	assert.equal(byId.get(a.id).parentId, null, "the racing move was undone");
	assert.equal(byId.get(b.id).parentId, a.id, "the other transaction stays");
	let cursor = byId.get(a.id);
	const seen = new Set();
	while (cursor) {
		assert.equal(seen.has(cursor.id), false, "no folder loop");
		seen.add(cursor.id);
		cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
	}
});
