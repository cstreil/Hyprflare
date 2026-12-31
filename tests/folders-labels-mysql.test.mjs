import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-folders-labels-mysql-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
process.env.MAILFLARE_DB_DIALECT = "mysql";
await build({
	stdin: {
		contents: `
			export { openExternalDatabase } from "./src/db/external.ts";
			export { getDb } from "./src/db/index.ts";
			export { resolveDatabaseConfig } from "./src/db/dialect.ts";
			export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
			export { createFolder, updateFolder, deleteFolder, listFolders } from "./src/lib/folders/service.ts";
			export { createLabel, listLabels } from "./src/lib/labels/service.ts";
		`,
		resolveDir: root,
		sourcefile: "folders-labels-mysql-entry.ts",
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

const podman = (args) => spawnSync("podman", args, { encoding: "utf8" });

async function startContainer(t, { image, envVar, namePrefix }) {
	if (process.env.HYPRFLARE_DB_TESTS !== "1") {
		t.skip("set HYPRFLARE_DB_TESTS=1 to run the MySQL and MariaDB container tests");
		return null;
	}
	if (podman(["--version"]).status !== 0) {
		t.skip("podman is not available");
		return null;
	}
	if (podman(["image", "exists", image]).status !== 0) {
		t.skip(`container image ${image} is not available`);
		return null;
	}
	const port = await new Promise((resolve, reject) => {
		const server = net.createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => resolve(address.port));
		});
	});
	const name = `${namePrefix}-${process.pid}-${Date.now()}`;
	const started = podman([
		"run", "-d", "--rm", "--name", name,
		"-e", `${envVar}_ROOT_PASSWORD=test`,
		"-e", `${envVar}_DATABASE=mailflare`,
		"-p", `127.0.0.1:${port}:3306`,
		image,
	]);
	assert.equal(started.status, 0, started.stderr);
	t.after(() => podman(["rm", "-f", name]));
	const mysql = await import("mysql2/promise");
	let connection;
	for (let attempt = 0; attempt < 120; attempt += 1) {
		try {
			connection = await mysql.createConnection({ host: "127.0.0.1", port, user: "root", password: "test", database: "mailflare", multipleStatements: true });
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	assert.ok(connection, `${image} did not become ready`);
	t.after(async () => { await connection.end().catch(() => undefined); });
	return { port, connection };
}

function externalDb(port) {
	const config = app.resolveDatabaseConfig({ DATABASE_URL: `mysql://root:test@127.0.0.1:${port}/mailflare` });
	const DB = app.openExternalDatabase(config, true);
	return { DB, db: app.getDb({ DB }), env: { DB } };
}

test("MySQL 8.4 runs the folder rename, move and sort statement with folders and messages tables", { timeout: 180_000 }, async (t) => {
	const container = await startContainer(t, { image: "docker.io/library/mysql:8.4", envVar: "MYSQL", namePrefix: "mailflare-folders-mysql84" });
	if (!container) return;
	// Migration 0037 of the core history has a TEXT column default that MySQL 8.4 refuses; the folder
	// statement itself is tested here against a real MySQL 8.4 with just the two tables it touches.
	await container.connection.query(`
		CREATE TABLE folders (
			id varchar(191) PRIMARY KEY,
			user_id varchar(191) NOT NULL,
			mailbox_id varchar(191) NOT NULL,
			name text NOT NULL,
			color varchar(191) NOT NULL DEFAULT '#2563eb',
			parent_id varchar(191),
			sibling_key varchar(512),
			sort_order bigint NOT NULL DEFAULT 0,
			created_at bigint NOT NULL
		);
		CREATE TABLE messages (
			id varchar(191) PRIMARY KEY,
			user_id varchar(191) NOT NULL,
			mailbox_id varchar(191) NOT NULL,
			folder_id varchar(191),
			status varchar(32) NOT NULL
		);
	`);
	const { DB, db } = externalDb(container.port);
	t.after(() => DB.sqlExecutor.close?.());
	const root = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Work" });
	const child = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Tax", parentId: root.id });
	await container.connection.query("INSERT INTO messages (id, user_id, mailbox_id, folder_id, status) VALUES ('m1', 'owner', 'mb1', ?, 'received')", [child.id]);
	const moved = await app.updateFolder(db, child.id, { name: "Tax 2026", parentId: null, sortOrder: 4, color: "#dc2626" });
	assert.deepEqual({ name: moved.name, parentId: moved.parentId, sortOrder: moved.sortOrder }, { name: "Tax 2026", parentId: null, sortOrder: 4 });
	const nested = await app.updateFolder(db, root.id, { parentId: child.id });
	assert.equal(nested.parentId, child.id);
	await assert.rejects(app.updateFolder(db, child.id, { parentId: root.id }), (error) => error.code === "loop");
	assert.deepEqual((await app.listFolders(db, "mb1")).map((row) => row.id).sort(), [root.id, child.id].sort());
});

test("MariaDB runs the whole migration path and folder service", { timeout: 180_000 }, async (t) => {
	const container = await startContainer(t, { image: "docker.io/library/mariadb:11", envVar: "MARIADB", namePrefix: "mailflare-folders-mariadb" });
	if (!container) return;
	const { DB, db, env } = externalDb(container.port);
	t.after(() => DB.sqlExecutor.close?.());
	await app.applyPendingMigrations(env.DB);
	await container.connection.query(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
	`);
	const root = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Work" });
	const child = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Tax", parentId: root.id });
	await assert.rejects(app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "tax", parentId: root.id }), (error) => error.code === "name_taken");
	const renamed = await app.updateFolder(db, child.id, { name: "Tax 2026", sortOrder: 2 });
	assert.equal(renamed.name, "Tax 2026");
	const moved = await app.updateFolder(db, child.id, { parentId: null });
	assert.equal(moved.parentId, null);
	const nested = await app.updateFolder(db, root.id, { parentId: child.id });
	assert.equal(nested.parentId, child.id);
	await assert.rejects(app.updateFolder(db, child.id, { parentId: root.id }), (error) => error.code === "loop");
	await container.connection.query("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES ('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', ?, 1)", [root.id]);
	const deleted = await app.deleteFolder(db, child.id, { mailTo: "trash" });
	assert.equal(deleted.moved, 1);
	const [[row]] = await container.connection.query("SELECT status, folder_id FROM messages WHERE id = 'm1'");
	assert.deepEqual({ ...row }, { status: "trash", folder_id: null });
	const label = await app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Mixed", keyword: "MiXeD" });
	assert.equal(label.keyword, "mixed");
	assert.equal((await app.listLabels(db, "mb1")).length, 1);
});
