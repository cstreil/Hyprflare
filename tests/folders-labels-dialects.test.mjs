import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import net from "node:net";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pgBundle = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle-postgres.json"), "utf8"));
const oldPg = pgBundle.migrations.filter((m) => m.name !== "0050_folders_labels.sql");
const newPg = pgBundle.migrations.find((m) => m.name === "0050_folders_labels.sql");

const mysqlBundle = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle-mysql.json"), "utf8"));
const oldMysql = mysqlBundle.migrations.filter((m) => m.name !== "0050_folders_labels.sql");
const newMysql = mysqlBundle.migrations.find((m) => m.name === "0050_folders_labels.sql");

const pluginMigration = (dialect) => readFileSync(join(root, "extensions/plugin-app-email/migrations", dialect, "0003_jmap_message_labels.sql"), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);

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
		('m6', 'owner', 'mb2', 'inbound', 'a@b.test', 'two@example.test', 'received', NULL, 't6', 6);
	INSERT INTO conversation_labels (id, folder_id, mailbox_id, thread_key, created_at) VALUES
		('c1', 'f1', 'mb1', 't1', 10),
		('c2', 'f2', 'mb1', 't1', 11),
		('c3', 'f1', 'mb1', 'm3', 12),
		('c4', 'f3', 'mb2', 'm6', 13);
	INSERT INTO routing_rules (id, user_id, domain_id, pattern, mailbox_id, folder_id, action, priority, created_at) VALUES
		('r1', 'owner', 'd1', 'a@b.test', 'mb1', 'f1', 'store', 0, 1);
`;

function checkLabels(labels) {
	const byId = Object.fromEntries(labels.map((row) => [String(row.id), row]));
	assert.equal(String(byId.lbl_f1.keyword), "rechnungen-2026");
	assert.equal(String(byId.lbl_f2.keyword), "rechnungen-2026--2");
	assert.equal(String(byId.lbl_f3.keyword), "rechnungen-2026");
	assert.equal(String(byId.lbl_f4.keyword), "ext-folder");
	assert.equal(String(byId.lbl_f5.keyword), "kept-folder");
}
function checkLinks(links) {
	const keys = links.map((row) => `${String(row.label_id)}:${String(row.message_id)}`).sort();
	assert.deepEqual(keys, ["lbl_f1:m1", "lbl_f1:m2", "lbl_f1:m3", "lbl_f2:m1", "lbl_f2:m2", "lbl_f3:m6"]);
}
function checkRule(rule) {
	assert.equal(rule.folder_id, null);
	assert.deepEqual(JSON.parse(String(rule.label_ids)), ["lbl_f1"]);
}

test("PostgreSQL data migration keeps labels, rules and external account folders", async (t) => {
	let PGlite;
	try {
		({ PGlite } = await import("@electric-sql/pglite"));
	} catch {
		t.skip("PGlite is not installed");
		return;
	}
	const pg = new PGlite();
	t.after(() => pg.close());
	for (const migration of oldPg) for (const statement of migration.statements) await pg.exec(statement);
	await pg.exec(SEED);
	await pg.exec("CREATE TABLE email_client_folders (id text PRIMARY KEY, folder_id text)");
	await pg.exec("INSERT INTO email_client_folders VALUES ('ef1', 'f4')");
	for (const statement of newPg.statements) await pg.exec(statement);
	checkLabels((await pg.query("SELECT id, mailbox_id, keyword FROM labels")).rows);
	checkLinks((await pg.query("SELECT label_id, message_id FROM message_labels")).rows);
	assert.equal(Number((await pg.query("SELECT count(*)::int AS n FROM conversation_labels")).rows[0].n), 0);
	const rule = (await pg.query("SELECT label_ids, folder_id FROM routing_rules WHERE id = 'r1'")).rows[0];
	checkRule(rule);
	const folders = (await pg.query("SELECT id FROM folders ORDER BY id")).rows.map((row) => row.id);
	assert.deepEqual(folders, ["f4", "f5"]);
	const restored = (await pg.query("SELECT id, name, color, parent_id, sort_order, created_at FROM folders WHERE id = 'f4'")).rows[0];
	assert.deepEqual(restored, { id: "f4", name: "Ext Folder", color: "#7c3aed", parent_id: null, sort_order: 0, created_at: 4 });
	for (const statement of pluginMigration("pg")) await pg.exec(statement);
	await pg.exec("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('lbl_new', 'owner', 'mb1', 'New', '#2563eb', 'new', 0, 1)");
	await pg.exec("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('lbl_new', 'm1', 'mb1', 1)");
	await pg.exec("UPDATE labels SET keyword = 'renamed' WHERE id = 'lbl_new'");
	assert.deepEqual((await pg.query("SELECT change FROM jmap_changes WHERE object_type = 'label' AND object_id = 'lbl_new' ORDER BY seq")).rows.map((row) => row.change), ["created", "updated", "updated"]);
	await pg.exec("DELETE FROM labels WHERE id = 'lbl_new'");
	const labelChanges = (await pg.query("SELECT change FROM jmap_changes WHERE object_type = 'label' AND object_id = 'lbl_new' ORDER BY seq")).rows.map((row) => row.change);
	assert.equal(labelChanges.at(-1), "destroyed");
	assert.ok((await pg.query("SELECT 1 FROM jmap_changes WHERE object_type = 'email' AND object_id = 'm1' AND change = 'updated'")).rows.length > 0);
});

test("MariaDB data migration keeps labels, rules and external account folders", { timeout: 120_000 }, async (t) => {
	if (process.env.HYPRFLARE_DB_TESTS !== "1") {
		t.skip("set HYPRFLARE_DB_TESTS=1 to run the MariaDB container test");
		return;
	}
	const podman = (args) => spawnSync("podman", args, { encoding: "utf8" });
	if (podman(["--version"]).status !== 0) {
		t.skip("podman is not available");
		return;
	}
	const image = "docker.io/library/mariadb:11";
	if (podman(["image", "exists", image]).status !== 0) {
		t.skip(`container image ${image} is not available`);
		return;
	}
	const port = await new Promise((resolve, reject) => {
		const server = net.createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => resolve(address.port));
		});
	});
	const name = `mailflare-folders-test-${process.pid}-${Date.now()}`;
	const started = podman([
		"run", "-d", "--rm", "--name", name,
		"-e", "MARIADB_ROOT_PASSWORD=test",
		"-e", "MARIADB_DATABASE=mailflare",
		"-p", `127.0.0.1:${port}:3306`,
		image,
	]);
	assert.equal(started.status, 0, started.stderr);
	t.after(() => podman(["rm", "-f", name]));
	const mysql = await import("mysql2/promise");
	let connection;
	for (let attempt = 0; attempt < 60; attempt += 1) {
		try {
			connection = await mysql.createConnection({ host: "127.0.0.1", port, user: "root", password: "test", database: "mailflare", multipleStatements: true });
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	assert.ok(connection, "MariaDB did not become ready");
	t.after(async () => { await connection.end().catch(() => undefined); });
	for (const migration of oldMysql) for (const statement of migration.statements) await connection.query(statement);
	for (const statement of SEED.split(";").map((part) => part.trim()).filter(Boolean)) await connection.query(statement);
	await connection.query("CREATE TABLE email_client_folders (id varchar(191) PRIMARY KEY, folder_id varchar(191))");
	await connection.query("INSERT INTO email_client_folders VALUES ('ef1', 'f4')");
	for (const statement of newMysql.statements) await connection.query(statement);
	const [labels] = await connection.query("SELECT id, mailbox_id, keyword FROM labels");
	checkLabels(labels);
	const [links] = await connection.query("SELECT label_id, message_id FROM message_labels");
	checkLinks(links);
	const [[old]] = await connection.query("SELECT count(*) AS n FROM conversation_labels");
	assert.equal(Number(old.n), 0);
	const [[rule]] = await connection.query("SELECT label_ids, folder_id FROM routing_rules WHERE id = 'r1'");
	checkRule(rule);
	const [folders] = await connection.query("SELECT id FROM folders ORDER BY id");
	assert.deepEqual(folders.map((row) => row.id), ["f4", "f5"]);
	const [[restored]] = await connection.query("SELECT id, name, color, parent_id, sort_order, created_at FROM folders WHERE id = 'f4'");
	assert.deepEqual({ ...restored }, { id: "f4", name: "Ext Folder", color: "#7c3aed", parent_id: null, sort_order: 0, created_at: 4 });
	for (const statement of pluginMigration("mysql")) await connection.query(statement);
	await connection.query("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('lbl_new', 'owner', 'mb1', 'New', '#2563eb', 'new', 0, 1)");
	await connection.query("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('lbl_new', 'm1', 'mb1', 1)");
	await connection.query("UPDATE labels SET keyword = 'renamed' WHERE id = 'lbl_new'");
	const [labelRows] = await connection.query("SELECT `change` FROM jmap_changes WHERE object_type = 'label' AND object_id = 'lbl_new' ORDER BY seq");
	assert.deepEqual(labelRows.map((row) => row.change), ["created", "updated", "updated"]);
	await connection.query("DELETE FROM labels WHERE id = 'lbl_new'");
	const [labelDeleteRows] = await connection.query("SELECT `change` FROM jmap_changes WHERE object_type = 'label' AND object_id = 'lbl_new' ORDER BY seq");
	assert.equal(labelDeleteRows.at(-1).change, "destroyed");
	const [[email]] = await connection.query("SELECT count(*) AS n FROM jmap_changes WHERE object_type = 'email' AND object_id = 'm1' AND `change` = 'updated'");
	assert.ok(Number(email.n) > 0);
});
