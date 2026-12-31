import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

// Plays the published email-client 1.1.0 sync with its real store, pullChanges, targetFolder and pushChanges
// against a fake IMAP server. None of these scenarios may move mail on the server unless the person did it here.
const { app, newDatabase } = await loadApp("folders-labels-external-sync", `
	export { storeMessage } from "./extensions/plugin-email-client@1.1.0/src/server/store.ts";
	export { pullChanges } from "./extensions/plugin-email-client@1.1.0/src/server/pull.ts";
	export { targetFolder, pushChanges } from "./extensions/plugin-email-client@1.1.0/src/server/push.ts";
`);
const pluginMigrations = readFileSync(new URL("../extensions/plugin-email-client@1.1.0/migrations/sqlite/0001_email_client.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);

const account = { id: "acct", userId: "owner", mailboxId: "mb1", email: "owner@example.test" };
const folderRows = [
	{ id: "ef-inbox", accountId: "acct", path: "INBOX", role: "inbox", folderId: null, uidValidity: 1, newestUid: 0, oldestUid: 0, started: true },
	{ id: "ef-sent", accountId: "acct", path: "Sent", role: "sent", folderId: null, uidValidity: 1, newestUid: 0, oldestUid: 0, started: true },
	{ id: "ef-archive", accountId: "acct", path: "Archive", role: "archive", folderId: null, uidValidity: 1, newestUid: 0, oldestUid: 0, started: true },
	{ id: "ef-work", accountId: "acct", path: "Work", role: "custom", folderId: "f-work", uidValidity: 1, newestUid: 0, oldestUid: 0, started: true },
];
const remote = [
	{ path: "INBOX", name: "INBOX", role: "inbox" },
	{ path: "Sent", name: "Sent", role: "sent" },
	{ path: "Archive", name: "Archive", role: "archive" },
	{ path: "Work", name: "Work", role: "custom" },
];
const byPath = (path) => folderRows.find((folder) => folder.path === path);

function raw(messageId, { from = "sender@example.test", inReplyTo } = {}) {
	return new TextEncoder().encode([
		`From: ${from}`,
		"To: owner@example.test",
		`Subject: ${messageId}`,
		`Message-ID: <${messageId}@example.test>`,
		...(inReplyTo ? [`In-Reply-To: <${inReplyTo}@example.test>`] : []),
		"Date: Tue, 2 Feb 2021 10:00:00 +0000",
		"",
		`Body ${messageId}`,
		"",
	].join("\r\n"));
}

function fakeImap(initialFolders) {
	let nextUid = 100;
	const folders = new Map();
	for (const [path, items] of Object.entries(initialFolders)) {
		folders.set(path, new Map(items.map((item) => [item.uid, { raw: item.raw, flags: item.flags ?? "" }])));
	}
	const state = { moves: [], stores: [], selected: "" };
	const session = {
		folders,
		capabilities: "IMAP4rev1 UIDPLUS MOVE",
		async select(path) {
			state.selected = path;
			const max = Math.max(0, ...(folders.get(path)?.keys() ?? []));
			return { uidValidity: 1, uidNext: max + 1 };
		},
		async ensureSelected(path) {
			if (state.selected !== path) await session.select(path);
		},
		async search(criteria) {
			const items = [...(folders.get(state.selected) ?? new Map()).entries()];
			const match = criteria.match(/^UID (\d+):(\*|\d+)$/i);
			if (match) {
				const from = Number(match[1]);
				const to = match[2] === "*" ? Number.MAX_SAFE_INTEGER : Number(match[2]);
				return items.map(([uid]) => uid).filter((uid) => uid >= from && uid <= to).sort((a, b) => a - b);
			}
			if (/^HEADER Message-ID /i.test(criteria)) {
				const id = criteria.match(/<([^>]+)>/)?.[1];
				return items.filter(([, item]) => new TextDecoder().decode(item.raw).includes(`Message-ID: <${id}>`)).map(([uid]) => uid).sort((a, b) => a - b);
			}
			return items.map(([uid]) => uid).sort((a, b) => a - b);
		},
		async command(text) {
			if (/^UID FETCH .* \(UID FLAGS\)$/i.test(text)) {
				const uids = text.match(/^UID FETCH ([0-9,]+)/i)[1].split(",").map(Number);
				const items = [];
				for (const uid of uids) {
					const item = folders.get(state.selected)?.get(uid);
					if (item) items.push({ text: `* 1 FETCH (UID ${uid} FLAGS (${item.flags}))` });
				}
				return { status: "OK", items };
			}
			if (/^UID FETCH .* \(UID FLAGS INTERNALDATE BODY\.PEEK\[HEADER\]\)$/i.test(text)) {
				const uids = text.match(/^UID FETCH ([0-9,]+)/i)[1].split(",").map(Number);
				const items = [];
				for (const uid of uids) {
					const item = folders.get(state.selected)?.get(uid);
					if (item) items.push({ text: `* 1 FETCH (UID ${uid} FLAGS (${item.flags}) INTERNALDATE "02-Feb-2021 10:00:00 +0000")`, bytes: item.raw });
				}
				return { status: "OK", items };
			}
			const store = text.match(/^UID STORE (\d+) ([+-])FLAGS\.SILENT \(([^)]+)\)$/i);
			if (store) {
				const [, uidText, sign, flag] = store;
				const uid = Number(uidText);
				state.stores.push({ path: state.selected, uid, sign, flag });
				const item = folders.get(state.selected)?.get(uid);
				if (item) {
					const flags = new Set(item.flags.split(/\s+/).filter(Boolean));
					if (sign === "+") flags.add(flag);
					else flags.delete(flag);
					item.flags = [...flags].join(" ");
				}
				return { status: "OK", items: [] };
			}
			const move = text.match(/^UID MOVE (\d+) "([^"]+)"$/i);
			if (move) {
				const uid = Number(move[1]);
				const target = move[2].replace(/\\(["\\])/g, "$1");
				const item = folders.get(state.selected)?.get(uid);
				state.moves.push({ from: state.selected, uid, to: target });
				if (item) {
					folders.get(state.selected).delete(uid);
					const targetUid = nextUid++;
					folders.get(target).set(targetUid, { raw: item.raw, flags: item.flags });
					return { status: `OK [COPYUID 1 ${uid} ${targetUid}]`, items: [] };
				}
				return { status: "OK", items: [] };
			}
			return { status: "OK", items: [] };
		},
	};
	return { session, state, folders };
}

async function setup(t, initialFolders) {
	const { env, db, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
		INSERT INTO folders (id, user_id, mailbox_id, name, color, sort_order, created_at) VALUES ('f-work', 'owner', 'mb1', 'Work', '#2563eb', 0, 1);
	`);
	for (const statement of pluginMigrations) sqlite.exec(statement);
	sqlite.exec(`
		INSERT INTO email_client_accounts (id, user_id, mailbox_id, email, provider, username, secret, imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, created_at)
		VALUES ('acct', 'owner', 'mb1', 'owner@example.test', 'imap', 'u', 's', 'imap.example.test', 993, 'tls', 'smtp.example.test', 465, 'tls', 1);
		INSERT INTO email_client_folders (id, account_id, path, role, folder_id, uid_validity, newest_uid, oldest_uid, started) VALUES
			('ef-inbox', 'acct', 'INBOX', 'inbox', NULL, 1, 1, 1, 1),
			('ef-sent', 'acct', 'Sent', 'sent', NULL, 1, 1, 1, 1),
			('ef-archive', 'acct', 'Archive', 'archive', NULL, 1, 1, 1, 1),
			('ef-work', 'acct', 'Work', 'custom', 'f-work', 1, 1, 1, 1);
	`);
	const imap = fakeImap(initialFolders);
	return { env, db, sqlite, ...imap };
}

async function store(env, session, path, uid) {
	const item = session.folders.get(path)?.get(uid);
	assert.ok(item, `missing fake message ${path}#${uid}`);
	const folder = byPath(path);
	return app.storeMessage(env, account, folder, 1, { uid, flags: item.flags, date: new Date(1), header: item.raw });
}

async function pullAndPush(env, session, folders = folderRows) {
	const state = { elsewhere: new Map(), changed: false };
	for (const folder of folders) {
		await app.pullChanges(env, account, session, folder, remote, state);
	}
	await app.pushChanges(env, account, session, folders, remote);
}

test("inbox and label read in both folder orders never move mail on the server", async (t) => {
	for (const order of [["INBOX", "Work"], ["Work", "INBOX"]]) {
		const fixture = await setup(t, {
			INBOX: [{ uid: 1, raw: raw("mail-one") }],
			Work: [{ uid: 1, raw: raw("mail-one") }],
			Sent: [],
			Archive: [],
		});
		for (const path of order) await store(fixture.env, fixture.session, path, 1);
		await pullAndPush(fixture.env, fixture.session);
		assert.deepEqual(fixture.state.moves, [], `${order.join(" then ")}: no server move`);
		assert.equal(fixture.session.folders.get("INBOX").size + fixture.session.folders.get("Work").size, 2);
	}
});

test("sent mail with a label never moves from the label folder to Sent", async (t) => {
	// Sent first, then the label.
	const sentFirst = await setup(t, { INBOX: [], Sent: [{ uid: 1, raw: raw("sent-one", { from: "owner@example.test" }) }], Work: [{ uid: 1, raw: raw("sent-one", { from: "owner@example.test" }) }], Archive: [] });
	for (const path of ["Sent", "Work"]) await store(sentFirst.env, sentFirst.session, path, 1);
	await pullAndPush(sentFirst.env, sentFirst.session);
	assert.deepEqual(sentFirst.state.moves, [], "sent first: no server move");

	// Label first, then Sent. This is the outbound message the old applyFolderLabel marked sent.
	const labelFirst = await setup(t, { INBOX: [], Sent: [{ uid: 1, raw: raw("sent-two", { from: "owner@example.test" }) }], Work: [{ uid: 1, raw: raw("sent-two", { from: "owner@example.test" }) }], Archive: [] });
	await store(labelFirst.env, labelFirst.session, "Work", 1);
	const row = labelFirst.sqlite.prepare("SELECT status, folder_id FROM messages").get();
	assert.deepEqual({ ...row }, { status: "received", folder_id: "f-work" });
	assert.equal(app.targetFolder({ status: row.status, folderId: row.folder_id }, folderRows, remote), "Work");
	await store(labelFirst.env, labelFirst.session, "Sent", 1);
	await pullAndPush(labelFirst.env, labelFirst.session);
	assert.deepEqual(labelFirst.state.moves, [], "label first: no server move from Work to Sent");
	assert.equal(labelFirst.session.folders.get("Work").size, 1);
	assert.equal(labelFirst.session.folders.get("Sent").size, 1);
});

test("an Archive sibling of a labelled thread stays in Archive", async (t) => {
	const fixture = await setup(t, {
		Archive: [{ uid: 1, raw: raw("thread-root") }],
		Work: [{ uid: 1, raw: raw("thread-reply", { inReplyTo: "thread-root" }) }],
		INBOX: [],
		Sent: [],
	});
	await store(fixture.env, fixture.session, "Archive", 1);
	await store(fixture.env, fixture.session, "Work", 1);
	const archived = fixture.sqlite.prepare("SELECT status, folder_id FROM messages WHERE subject = 'thread-root'").get();
	assert.deepEqual({ ...archived }, { status: "archived", folder_id: null });
	await pullAndPush(fixture.env, fixture.session);
	assert.deepEqual(fixture.state.moves, [], "the Archive sibling is not moved to Work");
	assert.deepEqual({ ...fixture.sqlite.prepare("SELECT status, folder_id FROM messages WHERE subject = 'thread-root'").get() }, { status: "archived", folder_id: null });
});

test("a mail the person moves into a folder is pushed there", async (t) => {
	const fixture = await setup(t, {
		INBOX: [{ uid: 1, raw: raw("person-move") }],
		Work: [],
		Sent: [],
		Archive: [],
	});
	await store(fixture.env, fixture.session, "INBOX", 1);
	fixture.sqlite.prepare("UPDATE messages SET status = 'received', folder_id = 'f-work' WHERE subject = 'person-move'").run();
	assert.equal(app.targetFolder({ status: "received", folderId: "f-work" }, folderRows, remote), "Work");
	await app.pushChanges(fixture.env, account, fixture.session, folderRows, remote);
	assert.deepEqual(fixture.state.moves, [{ from: "INBOX", uid: 1, to: "Work" }]);
	assert.equal(fixture.session.folders.get("Work").size, 1);
	assert.equal(fixture.session.folders.get("INBOX").size, 0);
});

test("a mail the server moves into a folder stays there and is not pushed back", async (t) => {
	const fixture = await setup(t, {
		INBOX: [{ uid: 1, raw: raw("server-move") }],
		Work: [],
		Sent: [],
		Archive: [],
	});
	await store(fixture.env, fixture.session, "INBOX", 1);
	// The server moved it to Work: INBOX is empty, Work holds it as a new UID.
	const item = fixture.session.folders.get("INBOX").get(1);
	fixture.session.folders.get("INBOX").delete(1);
	fixture.session.folders.get("Work").set(2, { raw: item.raw, flags: item.flags });
	const state = { elsewhere: new Map(), changed: false };
	const result = await app.storeMessage(fixture.env, account, byPath("Work"), 1, { uid: 2, flags: "", date: new Date(1), header: item.raw });
	assert.equal(result.kind, "elsewhere");
	state.elsewhere.set(result.messageId, { folder: byPath("Work"), uid: 2, flags: "" });
	await app.pullChanges(fixture.env, account, fixture.session, byPath("INBOX"), remote, state);
	assert.deepEqual({ ...fixture.sqlite.prepare("SELECT status, folder_id FROM messages WHERE subject = 'server-move'").get() }, { status: "archived", folder_id: null });
	await app.pushChanges(fixture.env, account, fixture.session, folderRows, remote);
	assert.deepEqual(fixture.state.moves, [], "mail moved on the server is not moved back or to Archive");
	assert.equal(fixture.session.folders.get("Work").size, 1);
});
