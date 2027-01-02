import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { splitStatements } from "../scripts/generate-app-baselines.mjs";
import { loadApp } from "./helpers/real-db.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("calendar-migration", `
	export { dropOwnedTables } from "./src/lib/plugins/data-utils.ts";
`);
const calendarMigrations = (dialect) => join(root, `extensions/plugin-app-calendar/migrations/${dialect}`);
const sqlFile = (dialect, name) => readFileSync(join(calendarMigrations(dialect), `${name}.sql`), "utf8");
const statements = (text) => text.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
function upgradeSqlite(sqlite) {
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) {
		for (const statement of statements(sqlFile("sqlite", name))) sqlite.exec(statement);
	}
}
const columns = (sqlite, table) => sqlite.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const triggers = (sqlite) => sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name LIKE 'dav_changes_calendar_%' OR name LIKE 'dav_changes_users_%') ORDER BY name").all().map((row) => row.name);
const changeRows = (sqlite) => sqlite.prepare("SELECT collection_id AS c, object_key AS k, change_type AS t FROM dav_changes ORDER BY rowid").all();
const seedSqlite = (sqlite) => sqlite.exec(`
	INSERT INTO users (id, email, password_hash, name, role, time_zone, created_at) VALUES
		('u1', 'one@example.test', 'h', 'One', 'user', 'Europe/Berlin', 1),
		('u2', 'two@example.test', 'h', 'Two', 'user', 'Europe/Berlin', 1);
`);

test("SQLite: app migrations add the JMAP columns, tables, unique uid index and changelog triggers", async (t) => {
	const { sqlite } = await newDatabase(t, "");
	seedSqlite(sqlite);
	const oldColumns = columns(sqlite, "calendar_events");
	assert.ok(!oldColumns.includes("uid"));
	upgradeSqlite(sqlite);
	const newColumns = columns(sqlite, "calendar_events");
	for (const column of ["uid", "organizer", "privacy", "event_status", "participants", "alerts", "free_busy_status", "invite_dtstamp", "is_draft", "use_default_alerts", "extra"]) assert.ok(newColumns.includes(column), column);
	assert.ok(columns(sqlite, "calendar_event_notifications").includes("event_patch"));
	assert.ok(columns(sqlite, "calendar_itip_outbox").includes("status"));
	const indexSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'calendar_events_user_uid_idx'").get().sql;
	assert.match(indexSql, /UNIQUE INDEX/);
	assert.deepEqual(triggers(sqlite), [
		"dav_changes_calendar_event_notifications_ad", "dav_changes_calendar_event_notifications_ai", "dav_changes_calendar_event_notifications_au",
		"dav_changes_calendar_event_overrides_ad", "dav_changes_calendar_event_overrides_ai", "dav_changes_calendar_event_overrides_au",
		"dav_changes_calendar_events_ad", "dav_changes_calendar_events_ai", "dav_changes_calendar_events_au", "dav_changes_calendar_events_bd",
		"dav_changes_calendar_occurrence_responses_ad", "dav_changes_calendar_occurrence_responses_ai", "dav_changes_calendar_occurrence_responses_au",
		"dav_changes_users_time_zone_au",
	]);
	const insertEvent = (id, uid = null) => sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, uid) VALUES (?, 'u1', 'T', 1, 2, 1, 1, ?)").run(id, uid);
	insertEvent("e1", "uid-1");
	assert.throws(() => insertEvent("e2", "uid-1"), /UNIQUE/);
	insertEvent("e3", null);
	insertEvent("e4", null);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, uid) VALUES ('u2e', 'u2', 'T', 1, 2, 1, 1, 'uid-1')").run();
	// Existing trigger still records create/update/delete for the event row; uid/organizer changes count as updates.
	const afterInsert = changeRows(sqlite).length;
	sqlite.prepare("UPDATE calendar_events SET last_reminded_start = 10 WHERE id = 'e1'").run();
	assert.equal(changeRows(sqlite).length, afterInsert, "a reminder mark does not change the event");
	sqlite.prepare("UPDATE calendar_events SET uid = 'uid-1b' WHERE id = 'e1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	sqlite.prepare("UPDATE calendar_events SET organizer = 'owner@example.test', participants = '{}', privacy = 'private', event_status = 'confirmed', free_busy_status = 'busy' WHERE id = 'e1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	sqlite.prepare("DELETE FROM calendar_events WHERE id = 'e3'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e3", t: "destroyed" });
	// Overrides and occurrence answers bump their master row.
	sqlite.prepare("INSERT INTO calendar_event_overrides (id, event_id, occurrence_ms, starts_at, ends_at, title, created_at, updated_at) VALUES ('o1', 'e1', 1000, 3, 4, 'Moved', 1, 1)").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	sqlite.prepare("UPDATE calendar_event_overrides SET title = 'Moved again' WHERE id = 'o1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	sqlite.prepare("DELETE FROM calendar_event_overrides WHERE id = 'o1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	sqlite.prepare("INSERT INTO calendar_occurrence_responses (id, event_id, occurrence_ms, guest, status, updated_at) VALUES ('r1', 'e1', 1000, 'guest@example.test', 'accepted', 1)").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	sqlite.prepare("DELETE FROM calendar_occurrence_responses WHERE id = 'r1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "e1", t: "updated" });
	// Notifications log their own ntf objects.
	sqlite.prepare("INSERT INTO calendar_event_notifications (id, user_id, type, calendar_event_id, created_at) VALUES ('ntf_1', 'u1', 'created', 'e1', 1)").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "ntf_1", t: "created" });
	sqlite.prepare("UPDATE calendar_event_notifications SET type = 'updated' WHERE id = 'ntf_1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "ntf_1", t: "updated" });
	sqlite.prepare("DELETE FROM calendar_event_notifications WHERE id = 'ntf_1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "ntf_1", t: "destroyed" });
	// An account timezone change logs the calendar collection once, only when it changes.
	const beforeZone = changeRows(sqlite).length;
	sqlite.prepare("UPDATE users SET time_zone = 'Europe/Berlin' WHERE id = 'u1'").run();
	assert.equal(changeRows(sqlite).length, beforeZone);
	sqlite.prepare("UPDATE users SET time_zone = 'America/New_York' WHERE id = 'u1'").run();
	assert.deepEqual(changeRows(sqlite).at(-1), { c: "cal:u1", k: "cal:u1", t: "updated" });
	// Transferring an event moves its change-list membership from the old user to the new one.
	sqlite.prepare("UPDATE calendar_events SET user_id = 'u2' WHERE id = 'e1'").run();
	assert.deepEqual(changeRows(sqlite).slice(-2), [{ c: "cal:u1", k: "e1", t: "destroyed" }, { c: "cal:u2", k: "e1", t: "created" }]);
	// Removing the app's data drops its trigger on users: changing the timezone still works with dav_changes there or gone.
	const { env } = await newDatabase(t, "");
	seedSqlite(env.DB.db);
	upgradeSqlite(env.DB.db);
	assert.ok(triggers(env.DB.db).includes("dav_changes_users_time_zone_au"));
	const dropped = await app.dropOwnedTables(env.DB, ["calendar_events", "calendar_event_overrides", "calendar_occurrence_responses", "calendar_event_notifications", "calendar_itip_outbox", "calendar_invite_tombstones", "calendar_invite_occurrence_messages", "dav_calendar_objects"]);
	assert.equal(dropped.failed.size, 0);
	assert.ok(!triggers(env.DB.db).includes("dav_changes_users_time_zone_au"));
	env.DB.db.prepare("UPDATE users SET time_zone = 'America/New_York' WHERE id = 'u1'").run();
	env.DB.db.exec("DROP TABLE dav_changes");
	env.DB.db.prepare("UPDATE users SET time_zone = 'Asia/Tokyo' WHERE id = 'u1'").run();
});

test("PostgreSQL: the same migrations and triggers run in PGlite", async (context) => {
	let PGlite;
	try {
		({ PGlite } = await import("@electric-sql/pglite"));
	} catch {
		context.skip("PGlite is not installed");
		return;
	}
	const pg = new PGlite();
	try {
		for (const file of readdirSync(join(root, "drizzle/migrations-pg")).filter((name) => name.endsWith(".sql")).sort()) {
			for (const statement of splitStatements(readFileSync(join(root, "drizzle/migrations-pg", file), "utf8"))) await pg.exec(statement);
		}
		for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) {
			for (const statement of statements(sqlFile("pg", name))) await pg.exec(statement);
		}
		const tableColumns = async (table) => (await pg.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [table])).rows.map((row) => row.column_name);
		for (const column of ["uid", "organizer", "privacy", "event_status", "participants", "alerts", "free_busy_status", "invite_dtstamp", "is_draft", "use_default_alerts", "extra"]) assert.ok((await tableColumns("calendar_events")).includes(column), column);
		assert.ok((await tableColumns("calendar_event_notifications")).includes("event_patch"));
		assert.ok((await tableColumns("calendar_itip_outbox")).includes("status"));
		assert.ok((await tableColumns("calendar_event_notifications")).includes("is_draft"));
		const triggerNames = (await pg.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND (tgname LIKE 'dav_changes_calendar_%' OR tgname LIKE 'dav_changes_users_%') ORDER BY tgname")).rows.map((row) => row.tgname);
		assert.deepEqual(triggerNames, [
			"dav_changes_calendar_event_notifications_ad", "dav_changes_calendar_event_notifications_ai", "dav_changes_calendar_event_notifications_au",
			"dav_changes_calendar_event_overrides_ad", "dav_changes_calendar_event_overrides_ai", "dav_changes_calendar_event_overrides_au",
			"dav_changes_calendar_events_ad", "dav_changes_calendar_events_ai", "dav_changes_calendar_events_au", "dav_changes_calendar_events_bd",
			"dav_changes_calendar_occurrence_responses_ad", "dav_changes_calendar_occurrence_responses_ai", "dav_changes_calendar_occurrence_responses_au",
			"dav_changes_users_time_zone_au",
		]);
		await pg.exec(`INSERT INTO users (id, email, password_hash, name, role, time_zone, created_at) VALUES ('u1', 'one@example.test', 'h', 'One', 'user', 'Europe/Berlin', 1), ('u2', 'two@example.test', 'h', 'Two', 'user', 'Europe/Berlin', 1)`);
		const changes = async () => (await pg.query("SELECT collection_id AS c, object_key AS k, change_type AS t FROM dav_changes ORDER BY ctid")).rows;
		const last = async () => (await changes()).at(-1);
		await pg.exec("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at, uid) VALUES ('e1', 'u1', 'T', 1, 2, 1, 1, 'uid-1')");
		assert.deepEqual(await last(), { c: "cal:u1", k: "e1", t: "created" });
		const afterInsert = (await changes()).length;
		await pg.exec("UPDATE calendar_events SET last_reminded_start = 10 WHERE id = 'e1'");
		assert.equal((await changes()).length, afterInsert, "a reminder mark does not change the event");
		await pg.exec("UPDATE calendar_events SET organizer = 'owner@example.test', participants = '{}', privacy = 'private', event_status = 'confirmed', free_busy_status = 'busy' WHERE id = 'e1'");
		assert.deepEqual(await last(), { c: "cal:u1", k: "e1", t: "updated" });
		await pg.exec("INSERT INTO calendar_event_overrides (id, event_id, occurrence_ms, starts_at, ends_at, title, created_at, updated_at) VALUES ('o1', 'e1', 1000, 3, 4, 'Moved', 1, 1)");
		assert.deepEqual(await last(), { c: "cal:u1", k: "e1", t: "updated" });
		await pg.exec("DELETE FROM calendar_event_overrides WHERE id = 'o1'");
		assert.deepEqual(await last(), { c: "cal:u1", k: "e1", t: "updated" });
		await pg.exec("INSERT INTO calendar_occurrence_responses (id, event_id, occurrence_ms, guest, status, updated_at) VALUES ('r1', 'e1', 1000, 'guest@example.test', 'accepted', 1)");
		assert.deepEqual(await last(), { c: "cal:u1", k: "e1", t: "updated" });
		await pg.exec("DELETE FROM calendar_occurrence_responses WHERE id = 'r1'");
		assert.deepEqual(await last(), { c: "cal:u1", k: "e1", t: "updated" });
		await pg.exec("INSERT INTO calendar_event_notifications (id, user_id, type, calendar_event_id, created_at) VALUES ('ntf_1', 'u1', 'created', 'e1', 1)");
		assert.deepEqual(await last(), { c: "cal:u1", k: "ntf_1", t: "created" });
		await pg.exec("UPDATE calendar_event_notifications SET type = 'updated' WHERE id = 'ntf_1'");
		assert.deepEqual(await last(), { c: "cal:u1", k: "ntf_1", t: "updated" });
		await pg.exec("DELETE FROM calendar_event_notifications WHERE id = 'ntf_1'");
		assert.deepEqual(await last(), { c: "cal:u1", k: "ntf_1", t: "destroyed" });
		const beforeZone = (await changes()).length;
		await pg.exec("UPDATE users SET time_zone = 'Europe/Berlin' WHERE id = 'u1'");
		assert.equal((await changes()).length, beforeZone);
		await pg.exec("UPDATE users SET time_zone = 'America/New_York' WHERE id = 'u1'");
		assert.equal((await last()).c, "cal:u1");
		assert.equal((await last()).t, "updated");
		await pg.exec("UPDATE calendar_events SET user_id = 'u2' WHERE id = 'e1'");
		assert.deepEqual((await changes()).slice(-2), [{ c: "cal:u1", k: "e1", t: "destroyed" }, { c: "cal:u2", k: "e1", t: "created" }]);
		await pg.exec("DELETE FROM calendar_events WHERE id = 'e1'");
		assert.deepEqual(await last(), { c: "cal:u2", k: "e1", t: "destroyed" });
		// After calendar data is removed the users trigger is dropped; timezone updates work with dav tables there or gone.
		await pg.exec('DROP TRIGGER IF EXISTS "dav_changes_users_time_zone_au" ON users');
		await pg.exec("UPDATE users SET time_zone = 'Asia/Tokyo' WHERE id = 'u1'");
		await pg.exec("DROP TABLE dav_changes");
		await pg.exec("UPDATE users SET time_zone = 'UTC' WHERE id = 'u1'");
	} finally {
		await pg.close();
	}
});

test("MySQL: migration files define the same columns, tables and triggers; runs live only when a server is up", async (context) => {
	const mysql = sqlFile("mysql", "0001_jmap_calendar");
	for (const column of ["uid", "organizer", "privacy", "event_status", "participants", "alerts", "free_busy_status", "invite_dtstamp", "is_draft", "use_default_alerts", "extra"]) assert.match(mysql, new RegExp("`" + column + "`"));
	assert.match(mysql, /CREATE TABLE `calendar_event_notifications`/);
	assert.match(mysql, /CREATE TABLE `calendar_itip_outbox`/);
	assert.match(mysql, /ADD UNIQUE INDEX `calendar_events_user_uid_idx`|CREATE UNIQUE INDEX `calendar_events_user_uid_idx`/);
	const changelog = sqlFile("mysql", "0002_calendar_changelog");
	for (const name of [
		"dav_changes_calendar_events_ai", "dav_changes_calendar_events_au", "dav_changes_calendar_events_bd", "dav_changes_calendar_events_ad",
		"dav_changes_calendar_event_overrides_ai", "dav_changes_calendar_event_overrides_au", "dav_changes_calendar_event_overrides_ad",
		"dav_changes_calendar_occurrence_responses_ai", "dav_changes_calendar_occurrence_responses_au", "dav_changes_calendar_occurrence_responses_ad",
		"dav_changes_calendar_event_notifications_ai", "dav_changes_calendar_event_notifications_au", "dav_changes_calendar_event_notifications_ad",
		"dav_changes_users_time_zone_au",
	]) assert.match(changelog, new RegExp("CREATE TRIGGER (?:`" + name + "`|" + name + ")\\b"));
	let mysql2;
	try {
		mysql2 = await import("mysql2/promise");
	} catch {
		context.skip("mysql2 is not installed");
		return;
	}
	const net = await import("node:net");
	const open = await new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port: 3306 });
		const done = (value) => { socket.removeAllListeners(); socket.destroy(); resolve(value); };
		socket.setTimeout(400);
		socket.once("connect", () => done(true));
		socket.once("timeout", () => done(false));
		socket.once("error", () => done(false));
	});
	if (!open) {
		context.skip("no MySQL server is listening on 127.0.0.1:3306");
		return;
	}
	const connection = await mysql2.createConnection({
		host: "127.0.0.1", port: 3306,
		user: process.env.MYSQL_TEST_USER ?? "root",
		password: process.env.MYSQL_TEST_PASSWORD ?? "",
		connectTimeout: 1500,
	});
	try {
		const database = `mailflare_calendar_migration_${Date.now()}`;
		await connection.query(`CREATE DATABASE \`${database}\``);
		try {
			await connection.query(`USE \`${database}\``);
			const core = readFileSync(join(root, "src/lib/migrations/bundle-mysql.json"), "utf8");
			const bundle = JSON.parse(core);
			for (const migration of bundle.migrations) for (const statement of migration.statements) await connection.query(statement);
			for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) for (const statement of statements(sqlFile("mysql", name))) await connection.query(statement);
			const [tables] = await connection.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_name IN ('calendar_event_notifications','calendar_itip_outbox') ORDER BY table_name", [database]);
			assert.deepEqual(tables.map((row) => row.name), ["calendar_event_notifications", "calendar_itip_outbox"]);
			const [columns] = await connection.query("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'calendar_events'", [database]);
			assert.ok(columns.some((row) => row.name === "uid"));
		} finally {
			await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
		}
	} finally {
		await connection.end();
	}
});

const ownedCalendarTables = JSON.parse(readFileSync(join(root, "extensions/plugin-app-calendar/package.json"), "utf8")).mailflare.tables;
const laterMigrations = (dialect) => readdirSync(calendarMigrations(dialect)).filter((name) => name.endsWith(".sql") && !name.startsWith("0000")).sort().map((name) => name.slice(0, -4));

test("SQLite: address books and calendars stay writable after the Calendar app's data is removed", async (t) => {
	const { env } = await newDatabase(t, "");
	const sqlite = env.DB.db;
	seedSqlite(sqlite);
	for (const name of laterMigrations("sqlite")) for (const statement of statements(sqlFile("sqlite", name))) sqlite.exec(statement);
	assert.equal((await app.dropOwnedTables(env.DB, ownedCalendarTables)).failed.size, 0);
	for (const [id, kind] of [["card:u1", "addressbook"], ["cal:u1", "calendar"]]) {
		sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, color, created_at, updated_at) VALUES (?, 'u1', ?, '#112233ff', 1, 1)").run(id, kind);
		sqlite.prepare("UPDATE dav_collections SET display_name = 'Renamed', color = '#445566ff' WHERE id = ?").run(id);
	}
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE display_name = 'Renamed'").get().n, 2);
});

test("PostgreSQL: address books and calendars stay writable after the Calendar app's data is removed", async (context) => {
	let PGlite;
	try {
		({ PGlite } = await import("@electric-sql/pglite"));
	} catch {
		context.skip("PGlite is not installed");
		return;
	}
	const pg = new PGlite();
	try {
		for (const file of readdirSync(join(root, "drizzle/migrations-pg")).filter((name) => name.endsWith(".sql")).sort()) {
			for (const statement of splitStatements(readFileSync(join(root, "drizzle/migrations-pg", file), "utf8"))) await pg.exec(statement);
		}
		for (const name of laterMigrations("pg")) for (const statement of statements(sqlFile("pg", name))) await pg.exec(statement);
		await pg.exec("INSERT INTO users (id, email, password_hash, name, role, time_zone, created_at) VALUES ('u1', 'one@example.test', 'h', 'One', 'user', 'Europe/Berlin', 1)");
		const db = { config: { dialect: "postgres" }, createDrizzle() {}, prepare: (sql) => ({ run: () => pg.exec(sql) }) };
		assert.equal((await app.dropOwnedTables(db, ownedCalendarTables)).failed.size, 0);
		for (const [id, kind] of [["card:u1", "addressbook"], ["cal:u1", "calendar"]]) {
			await pg.query("INSERT INTO dav_collections (id, user_id, kind, color, created_at, updated_at) VALUES ($1, 'u1', $2, '#112233ff', 1, 1)", [id, kind]);
			await pg.query("UPDATE dav_collections SET display_name = 'Renamed', color = '#445566ff' WHERE id = $1", [id]);
		}
		assert.equal((await pg.query("SELECT count(*)::int AS n FROM dav_collections WHERE display_name = 'Renamed'")).rows[0].n, 2);
	} finally {
		await pg.close();
	}
});
