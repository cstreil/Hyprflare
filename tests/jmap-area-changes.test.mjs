import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-area-changes-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export * from "./src/lib/jmap/changes.ts";
			export { runDavChangeRetention } from "./src/lib/dav/changes.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "jmap-area-changes-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const api = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const { SqliteDatabase, applyMigrations } = api;
const DAY = 86400;
const NOW = new Date("2026-11-20T00:00:00Z");
const nowSec = Math.floor(NOW.getTime() / 1000);

async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'u1@one.test', 'U', 'x', 'user', 1)").run();
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u2', 'u2@one.test', 'U', 'x', 'user', 1)").run();
	return { database, env: { DB: database }, sql: database.db };
}

const log = (sql, collection = null) =>
	sql
		.prepare("SELECT collection_id AS c, object_key AS k, change_type AS t FROM dav_changes WHERE (? IS NULL OR collection_id = ?) ORDER BY seq")
		.all(collection, collection);

const addBook = (sql, id = "card:u1", userId = "u1", kind = "addressbook") =>
	sql.prepare("INSERT INTO dav_collections (id, user_id, kind, created_at, updated_at) VALUES (?, ?, ?, 1, 1)").run(id, userId, kind);

const addCard = (sql, id, collection = "card:u1", userId = "u1", body = "BEGIN:VCARD\\r\\nEND:VCARD\\r\\n") =>
	sql
		.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '3.0', ?, 1, 1)")
		.run(id, userId, collection, `${id}.vcf`, `uid-${id}`, body, body.length);

const addChange = (sql, collectionId, objectKey, changeType, at = 1) =>
	sql.prepare("INSERT INTO dav_changes (collection_id, object_key, change_type, created_at) VALUES (?, ?, ?, ?)").run(collectionId, objectKey, changeType, at);

test("dav_collections inserts, updates and deletes are logged with the collection id as key", async (t) => {
	const { sql } = await fixture(t);
	addBook(sql, "card:u1", "u1", "calendar");
	addBook(sql, "card:u2", "u2", "addressbook");
	assert.deepEqual(log(sql, "card:u1"), [{ c: "card:u1", k: "card:u1", t: "created" }]);
	sql.prepare("UPDATE dav_collections SET display_name = 'Friends' WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET description = 'notes' WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET sort_order = 5 WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET color = '#112233' WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET dead_props = '{\"x\":1}' WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET kind = 'addressbook' WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET user_id = 'u2' WHERE id = 'card:u1'").run();
	assert.equal(log(sql, "card:u1").length, 8);
	sql.prepare("DELETE FROM dav_collections WHERE id = 'card:u1'").run();
	assert.equal(log(sql, "card:u1").at(-1).t, "destroyed");
});

test("seeding and updated_at bookkeeping on dav_collections writes no change row", async (t) => {
	const { sql } = await fixture(t);
	addBook(sql);
	sql.prepare("UPDATE dav_collections SET seeded_at = 10, seed_started_at = 9, seed_cursor = 'c9', updated_at = 99 WHERE id = 'card:u1'").run();
	assert.deepEqual(log(sql).map((row) => row.t), ["created"]);
});

test("nullable collection columns changing from or to null are changes", async (t) => {
	const { sql } = await fixture(t);
	addBook(sql);
	sql.prepare("UPDATE dav_collections SET display_name = 'A' WHERE id = 'card:u1'").run();
	sql.prepare("UPDATE dav_collections SET display_name = NULL WHERE id = 'card:u1'").run();
	assert.deepEqual(log(sql).map((row) => row.t), ["created", "updated", "updated"]);
});

test("state tokens format, parse and reject malformed values", () => {
	assert.equal(api.formatAreaState("contacts", "ep1", 42), "j:contacts:ep1:42");
	assert.deepEqual(api.parseAreaState("j:calendars:ep-2:0"), { area: "calendars", epoch: "ep-2", seq: 0 });
	for (const bad of ["", "c1:1:x", "j:other:ep:1", "j:contacts::1", "j:contacts:ep:-1", "j:contacts:ep:1.5", "j:contacts:ep:1:2", "j:contacts:ep:abc", null, 5]) {
		assert.equal(api.parseAreaState(bad), null, String(bad));
	}
});

test("readAreaState creates the epoch once and follows the newest change sequence and floor", async (t) => {
	const { env, sql } = await fixture(t);
	const first = await api.readAreaState(env, "contacts", "u1");
	assert.match(first.epoch, /^[A-Za-z0-9_-]{8,}$/);
	assert.equal(first.seq, 0);
	assert.equal(first.floor, 0);
	assert.equal(first.state, `j:contacts:${first.epoch}:0`);
	const second = await api.readAreaState(env, "contacts", "u1");
	assert.deepEqual(second, first);
	addCard(sql, "c1");
	const changed = await api.readAreaState(env, "contacts", "u1");
	assert.ok(changed.seq > 0);
	assert.equal(changed.epoch, first.epoch);
	sql.prepare("UPDATE dav_sync_state SET floor = ? WHERE collection_id = 'card:u1'").run(changed.seq + 5);
	assert.equal((await api.readAreaState(env, "contacts", "u1")).seq, changed.seq + 5);
});

test("probeAreaSeqs reads all requested collections in one query and reports missing ones as 0", async (t) => {
	const { database, env, sql } = await fixture(t);
	addCard(sql, "c1");
	addChange(sql, "cal:u1", "e1", "created");
	let queries = 0;
	const seen = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (statement) => {
		queries += 1;
		const prepared = prepare(statement);
		if (!/max\(/i.test(statement)) return prepared;
		return new Proxy(prepared, {
			get(target, property) {
				if (property === "bind") {
					return (...values) => {
						seen.push({ statement, values });
						return target.bind(...values);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};
	const seqs = await api.probeAreaSeqs(env, ["card:u1", "cal:u1", "card:missing"]);
	database.prepare = prepare;
	assert.equal(queries, 1);
	assert.ok(seqs.get("card:u1") > 0);
	assert.ok(seqs.get("cal:u1") > 0);
	assert.equal(seqs.get("card:missing"), 0);
	assert.equal(seen.length, 1);
	const { statement, values } = seen[0];
	assert.equal((statement.match(/max\(/gi) ?? []).length, 3, "one max(seq) subquery per collection");
	assert.equal((statement.match(/union all/gi) ?? []).length, 2, "the collections are joined with UNION ALL");
	assert.doesNotMatch(statement, /group by/i);
	const plan = database.db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...values).map((row) => row.detail).join(" | ");
	assert.equal((plan.match(/USING COVERING INDEX dav_changes_collection_seq_idx/g) ?? []).length, 3, plan);
	assert.doesNotMatch(plan, /SCAN dav_changes/i, plan);
	const opcodes = database.db.prepare(`EXPLAIN ${statement}`).all(...values);
	assert.equal(opcodes.filter((row) => row.opcode === "SeekLE").length, 3, "each max seeks the last index entry");
	assert.equal(opcodes.some((row) => row.opcode === "Rewind"), false, "no scan over the collection log");
});

test("the area probe uses the index and reads one row per collection on PostgreSQL", async (t) => {
	let PGlite;
	let drizzle;
	try {
		({ PGlite } = await import("@electric-sql/pglite"));
		({ drizzle } = await import("drizzle-orm/pglite"));
	} catch {
		t.skip("PGlite is not installed");
		return;
	}
	const pg = new PGlite();
	t.after(() => pg.close());
	await pg.exec(`
		CREATE TABLE dav_changes (
			seq bigserial PRIMARY KEY NOT NULL,
			collection_id text NOT NULL,
			object_key text NOT NULL,
			change_type text NOT NULL,
			created_at bigint NOT NULL DEFAULT 0
		);
		CREATE INDEX dav_changes_collection_seq_idx ON dav_changes (collection_id, seq);
		CREATE INDEX dav_changes_object_idx ON dav_changes (collection_id, object_key, seq);
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'card:u1', 'k' || g, 'created' FROM generate_series(1, 500) g;
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:u1', 'e1', 'created');
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'noise:u1', 'n' || g, 'created' FROM generate_series(1, 1000) g;
		ANALYZE dav_changes;
	`);
	const db = drizzle(pg);
	const query = api.areaProbeQuery(db, ["card:u1", "cal:u1"]);
	const { sql: querySql, params } = query.toSQL();
	assert.equal((querySql.match(/max\(/gi) ?? []).length, 2, "one max(seq) subquery per collection");
	assert.equal((querySql.match(/union all/gi) ?? []).length, 1);
	assert.doesNotMatch(querySql, /group by/i);
	const rows = (await pg.query(querySql, params)).rows;
	assert.deepEqual(rows.map((row) => [row.collection_id, Number(row.seq)]), [["card:u1", 500], ["cal:u1", 501]]);
	const planRows = (await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${querySql}`, params)).rows;
	const root = planRows[0]["QUERY PLAN"];
	const nodes = [];
	const walk = (node) => {
		if (!node || typeof node !== "object") return;
		if (typeof node["Node Type"] === "string") nodes.push(node);
		if (Array.isArray(node.Plans)) for (const child of node.Plans) walk(child);
	};
	walk(Array.isArray(root) ? root[0].Plan : root.Plan);
	const scans = nodes.filter((node) => node["Node Type"] === "Index Only Scan" && node["Index Name"] === "dav_changes_collection_seq_idx");
	assert.equal(scans.length, 2, JSON.stringify(nodes.map((node) => [node["Node Type"], node["Index Name"], node["Actual Rows"]])));
	assert.ok(scans.every((node) => node["Actual Rows"] === 1 && node["Actual Loops"] === 1), JSON.stringify(scans));
	assert.equal(nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "dav_changes"), false);
});

test("areaChangesSince splits collection changes from object changes and coalesces like JMAP", async (t) => {
	const { env, sql } = await fixture(t);
	addCard(sql, "before");
	const start = await api.readAreaState(env, "contacts", "u1");
	addBook(sql, "card:u1");
	addCard(sql, "keep");
	addCard(sql, "gone");
	sql.prepare("DELETE FROM dav_cards WHERE id = 'gone'").run();
	sql.prepare("DELETE FROM dav_cards WHERE id = 'before'").run();
	addCard(sql, "updated");
	sql.prepare("UPDATE dav_cards SET body = 'changed' WHERE id = 'updated'").run();
	const collection = await api.areaChangesSince(env, "contacts", "u1", start.state, 500, { kind: "collection" });
	assert.equal(collection.created.length, 1);
	assert.deepEqual(collection.created, ["card:u1"]);
	const objects = await api.areaChangesSince(env, "contacts", "u2", start.state, 500, { kind: "object" });
	assert.equal(objects, "cannotCalculateChanges");
	const afterStart = await api.areaChangesSince(env, "contacts", "u1", start.state, 500, { kind: "object" });
	assert.deepEqual(afterStart.created.sort(), ["keep", "updated"]);
	assert.deepEqual(afterStart.destroyed, ["before"]);
});

test("a created then destroyed object is dropped and created then updated stays created", async (t) => {
	const { env, sql } = await fixture(t);
	const startState = await api.readAreaState(env, "contacts", "u1");
	const start = startState.state;
	addChange(sql, "card:u1", "c1", "created");
	addChange(sql, "card:u1", "c1", "updated");
	addChange(sql, "card:u1", "c2", "created");
	addChange(sql, "card:u1", "c2", "destroyed");
	addChange(sql, "card:u1", "c3", "created");
	addChange(sql, "card:u1", "c3", "destroyed");
	addChange(sql, "card:u1", "c3", "created");
	addChange(sql, "card:u1", "c4", "updated");
	addChange(sql, "card:u1", "c4", "destroyed");
	const result = await api.areaChangesSince(env, "contacts", "u1", start, 500, { kind: "object" });
	assert.deepEqual(result.created.sort(), ["c1", "c3"]);
	assert.deepEqual(result.updated, []);
	assert.deepEqual(result.destroyed, ["c4"]);
	assert.equal(result.hasMoreChanges, false);
});

test("maxChanges caps ids and continues with newState through old and new changes", async (t) => {
	const { env, sql } = await fixture(t);
	const start = (await api.readAreaState(env, "contacts", "u1")).state;
	for (let i = 0; i < 5; i++) addChange(sql, "card:u1", `c${i}`, "created");
	const first = await api.areaChangesSince(env, "contacts", "u1", start, 2, { kind: "object" });
	assert.deepEqual(first.created.length, 2);
	assert.equal(first.hasMoreChanges, true);
	const second = await api.areaChangesSince(env, "contacts", "u1", first.newState, 2, { kind: "object" });
	assert.deepEqual(second.created.length, 2);
	assert.equal(second.hasMoreChanges, true);
	const third = await api.areaChangesSince(env, "contacts", "u1", second.newState, 2, { kind: "object" });
	assert.deepEqual(third.created.length, 1);
	assert.equal(third.hasMoreChanges, false);
	const current = await api.readAreaState(env, "contacts", "u1");
	assert.equal(third.newState, current.state);
});

test("a foreign epoch, a seq below the floor or ahead of the log cannot be calculated", async (t) => {
	const { env, sql } = await fixture(t);
	const state = await api.readAreaState(env, "contacts", "u1");
	addChange(sql, "card:u1", "c1", "created");
	const seq = (await api.readAreaState(env, "contacts", "u1")).seq;
	assert.equal(await api.areaChangesSince(env, "contacts", "u1", `j:contacts:other:${seq}`, 500, { kind: "object" }), "cannotCalculateChanges");
	assert.equal(await api.areaChangesSince(env, "calendars", "u1", state.state, 500, { kind: "object" }), "cannotCalculateChanges");
	assert.equal(await api.areaChangesSince(env, "contacts", "u1", `j:contacts:${state.epoch}:${seq + 3}`, 500, { kind: "object" }), "cannotCalculateChanges");
	sql.prepare("UPDATE dav_sync_state SET floor = ? WHERE collection_id = 'card:u1'").run(seq);
	assert.equal(await api.areaChangesSince(env, "contacts", "u1", state.state, 500, { kind: "object" }), "cannotCalculateChanges");
	assert.notEqual(await api.areaChangesSince(env, "contacts", "u1", `j:contacts:${state.epoch}:${seq}`, 500, { kind: "object" }), "cannotCalculateChanges");
});

test("the 30-day prune raises the floor so older area states answer cannotCalculateChanges", async (t) => {
	const { env, sql } = await fixture(t);
	const start = (await api.readAreaState(env, "contacts", "u1")).state;
	addCard(sql, "gone");
	sql.prepare("UPDATE dav_cards SET body = 'changed' WHERE id = 'gone'").run();
	sql.prepare("DELETE FROM dav_cards WHERE id = 'gone'").run();
	sql.prepare("UPDATE dav_changes SET created_at = ?").run(nowSec - 40 * DAY);
	await api.runDavChangeRetention(env, NOW);
	const current = await api.readAreaState(env, "contacts", "u1");
	assert.ok(current.floor > 0);
	assert.equal(await api.areaChangesSince(env, "contacts", "u1", start, 500, { kind: "object" }), "cannotCalculateChanges");
	const fresh = await api.areaChangesSince(env, "contacts", "u1", current.state, 500, { kind: "object" });
	assert.deepEqual(fresh.created, []);
	assert.equal(fresh.hasMoreChanges, false);
	assert.equal(fresh.newState, current.state);
});

test("areaChangesSince reads the newest sequence before the rows so a write between reads is not lost", async (t) => {
	const { env, sql } = await fixture(t);
	addCard(sql, "baseline");
	const start = (await api.readAreaState(env, "contacts", "u1")).state;
	let injected = false;
	const wrap = (statement, query) => new Proxy(statement, {
		get(target, property) {
			if (property === "bind") return (...args) => wrap(target.bind(...args), query);
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return async (...args) => {
				const result = await value.apply(target, args);
				if (!injected && /from\s+"?dav_changes"?/i.test(query) && /object_key/i.test(query) && !/max\s*\(/i.test(query)) {
					injected = true;
					addCard(sql, "race");
				}
				return result;
			};
		},
	});
	const DB = new Proxy(env.DB, {
		get(target, property) {
			if (property === "prepare") return (query) => wrap(target.prepare(query), query);
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const page = await api.areaChangesSince({ ...env, DB }, "contacts", "u1", start, 500, { kind: "object" });
	assert.equal(injected, true);
	assert.deepEqual(page.created, [], "the write after the max read is not inside newState");
	assert.equal(page.newState, start);
	const next = await api.areaChangesSince(env, "contacts", "u1", page.newState, 500, { kind: "object" });
	assert.deepEqual(next.created, ["race"], "the next call from newState returns the write");
});

test("before the DAV tables exist reads answer a fallback state and changes cannot be calculated", async (t) => {
	const { env, sql } = await fixture(t);
	sql.exec("DROP TABLE dav_sync_state");
	sql.exec("DROP TABLE dav_changes");
	const state = await api.readAreaState(env, "contacts", "u1");
	assert.equal(state.state, "j:contacts:0:0");
	assert.equal(state.seq, 0);
	assert.deepEqual([...(await api.probeAreaSeqs(env, ["card:u1"])).entries()], [["card:u1", 0]]);
	assert.equal(await api.areaChangesSince(env, "contacts", "u1", state.state, 500, { kind: "object" }), "cannotCalculateChanges");
});
