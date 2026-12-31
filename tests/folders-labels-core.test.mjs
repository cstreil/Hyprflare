import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("folders-labels-core", `
	export {
		FolderError, MAX_FOLDER_DEPTH, MAX_FOLDER_COUNT, createFolder, updateFolder, deleteFolder, ensureFolderPath, listFolders,
		rulesUsingFolder, clearFolderFromRules,
	} from "./src/lib/folders/service.ts";
	export {
		buildFolderTree, orderFolders, folderPathText, folderPathSegments, subtreeIds, unreadInSubtree, allowedDropTargets, canDropFolder, maxFolderDepth,
	} from "./src/lib/folders/tree.ts";
	export {
		LabelError, labelKeyword, listLabels, createLabel, updateLabel, deleteLabel, setMessageLabels, labelsForMessages, labelsForRows, countLabels, applyFolderLabel,
		rulesUsingLabel, clearLabelFromRules,
	} from "./src/lib/labels/service.ts";
	export { getChangedStateFields, planUndoRecord } from "./src/lib/messages/actions/definitions.ts";
	export { inSystemFolder, inFolder, placeOf } from "./src/lib/messages/place.ts";
	export { applyMessageActionForUser, undoMessageActionForUser, MessageActionError } from "./src/lib/messages/actions/service.ts";
	export { resolveInboxRuleDestination } from "./src/lib/email/routing.ts";
`, { mocks: {
	"@/lib/spam/service": `
		export async function applySpamFeedback(_env, _user, messageId, classification) {
			const status = classification === "spam" ? "spam" : "received";
			globalThis.__coreSqlite.prepare("UPDATE messages SET status = ?, folder_id = NULL WHERE id = ?").run(status, messageId);
			return true;
		}
	`,
} });

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.test', 'h', 'Owner', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.test', 'z1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'owner', 'd1', 'owner', 'personal', 1);
`;

async function fixture(t) {
	const f = await newDatabase(t, seed);
	globalThis.__coreSqlite = f.sqlite;
	f.env.BUCKET = memoryBucket();
	f.env.CF_TOKEN = "test-secret";
	return f;
}

test("folder tree orders, puts orphans at the top and survives loops", () => {
	const rows = [
		{ id: "a", mailboxId: "m", parentId: null, name: "Finanzen", sortOrder: 1 },
		{ id: "b", mailboxId: "m", parentId: "a", name: "Steuer", sortOrder: 2 },
		{ id: "c", mailboxId: "m", parentId: "a", name: "Belege", sortOrder: 1 },
		{ id: "d", mailboxId: "m", parentId: null, name: "Arbeit", sortOrder: 0 },
		{ id: "e", mailboxId: "m", parentId: "missing", name: "Waise", sortOrder: 3 },
		{ id: "x", mailboxId: "m", parentId: "y", name: "Loop X", sortOrder: 0 },
		{ id: "y", mailboxId: "m", parentId: "x", name: "Loop Y", sortOrder: 0 },
	];
	const tree = app.buildFolderTree(rows);
	const ids = [];
	const collect = (nodes) => { for (const node of nodes) { ids.push(node.id); collect(node.children); } };
	collect(tree);
	assert.deepEqual([...ids].sort(), rows.map((row) => row.id).sort());
	assert.deepEqual(tree.map((node) => node.id), ["d", "a", "e", "x"]);
	assert.deepEqual(tree.find((node) => node.id === "a").children.map((node) => node.id), ["c", "b"]);
	assert.equal(tree.find((node) => node.id === "a").children[0].depth, 2);
	assert.equal(app.folderPathText(rows, "b"), "Finanzen/Steuer");
	assert.deepEqual(app.folderPathSegments(rows, "b"), ["Finanzen", "Steuer"]);
	assert.deepEqual(app.subtreeIds(rows, "a"), ["a", "c", "b"]);
	assert.deepEqual(app.allowedDropTargets(rows, "a").map((row) => row.id).sort(), ["d", "e", "x", "y"]);
	assert.equal(app.canDropFolder(rows, "a", "b"), false);
	assert.equal(app.canDropFolder(rows, "b", "a"), true);
	assert.equal(app.canDropFolder(rows, "a", "a"), false);
	assert.equal(app.unreadInSubtree(rows, "a", { a: { unread: 1 }, b: { unread: 2 }, c: { unread: 3 }, d: { unread: 9 } }), 6);
	assert.equal(app.maxFolderDepth(rows), 2);
});

test("folder service creates, names, nests, moves and refuses loops and deep paths", async (t) => {
	const { db } = await fixture(t);
	const root = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Finanzen" });
	assert.equal(root.sortOrder, 0);
	const child = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Steuer", parentId: root.id });
	await assert.rejects(app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "  steuer ", parentId: root.id }), (error) => error.code === "name_taken");
	await assert.rejects(app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "  " }), (error) => error.code === "name_invalid");
	assert.equal((await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Steuer", parentId: null })).name, "Steuer");
	await assert.rejects(app.updateFolder(db, root.id, { parentId: child.id }), (error) => error.code === "loop");
	const renamed = await app.updateFolder(db, child.id, { name: "Steuer 2026", sortOrder: 5 });
	assert.equal(renamed.name, "Steuer 2026");
	assert.equal(renamed.sortOrder, 5);

	const path = await app.ensureFolderPath(db, "mb1", ["Finanzen", "Belege", "2026"]);
	assert.equal(path.name, "2026");
	const again = await app.ensureFolderPath(db, "mb1", ["finanzen", "belege"]);
	assert.equal(again.name, "Belege");
	const chain = await app.ensureFolderPath(db, "mb1", Array.from({ length: 10 }, (_, index) => `Level ${index}`));
	assert.ok(chain);
	await assert.rejects(app.ensureFolderPath(db, "mb1", Array.from({ length: 11 }, (_, index) => `Too ${index}`)), (error) => error.code === "too_deep");
	const folders = await app.listFolders(db, "mb1");
	assert.equal(folders.length, 15);
});

test("folder service deletes a subtree and moves its mail to archive or trash, keeping labels", async (t) => {
	const { db, sqlite } = await fixture(t);
	const root = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Root" });
	const child = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Child", parentId: root.id });
	const label = await app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Wichtig" });
	sqlite.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES
			('m-root', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', '${root.id}', 1),
			('m-child', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'sent', '${child.id}', 2),
			('m-other', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', NULL, 3);
		INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('${label.id}', 'm-root', 'mb1', 1);
	`);
	const archived = await app.deleteFolder(db, root.id, { mailTo: "archive" });
	assert.deepEqual(archived.deleted.sort(), [root.id, child.id].sort());
	assert.equal(archived.moved, 2);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm-root'").get(), { status: "archived", folder_id: null });
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm-child'").get(), { status: "archived", folder_id: null });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id = 'm-root'").get().n, 1);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders").get().n, 0);

	const root2 = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Root2" });
	const child2 = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Child2", parentId: root2.id });
	sqlite.exec(`UPDATE messages SET folder_id = '${child2.id}' WHERE id = 'm-root'`);
	await app.deleteFolder(db, root2.id, { mailTo: "trash" });
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'm-root'").get().status, "trash");
});

test("label service makes unique keywords, keeps them on rename, and labels single messages", async (t) => {
	const { db, sqlite } = await fixture(t);
	assert.equal(app.labelKeyword("Rechnungen 2026"), "rechnungen-2026");
	assert.equal(app.labelKeyword("  !!  "), "label");
	const first = await app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Rechnungen 2026" });
	const second = await app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Rechnungen-2026" });
	assert.equal(first.keyword, "rechnungen-2026");
	assert.notEqual(second.keyword, first.keyword);
	await assert.rejects(app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "rechnungen 2026" }), (error) => error.code === "name_taken");
	const renamed = await app.updateLabel(db, first.id, { name: "Rechnungen Juli" });
	assert.equal(renamed.keyword, "rechnungen-2026");
	await assert.rejects(app.deleteLabel(db, "missing"), (error) => error.code === "not_found");
	const lowered = await app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Mixed Case", keyword: "MiXeD" });
	assert.equal(lowered.keyword, "mixed");
	await assert.rejects(app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Bad Keyword", keyword: "has space" }), (error) => error.code === "name_invalid");
	await assert.rejects(app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Bad Keyword", keyword: "a]b" }), (error) => error.code === "name_invalid");

	sqlite.exec(`
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb2', 'owner', 'd1', 'two', 'personal', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, thread_id, created_at) VALUES
			('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 't1', 1),
			('m2', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 't1', 2),
			('m3', 'owner', 'mb2', 'inbound', 'a@b.test', 'two@example.test', 'received', NULL, 3),
			('m4', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'trash', NULL, 4);
	`);
	const result = await app.setMessageLabels(db, ["m1", "m2", "m3", "m4"], { add: [first.id, second.id], remove: [] });
	assert.equal(result.added, 6);
	const m1 = (await app.labelsForMessages(db, ["m1"])).get("m1");
	assert.deepEqual(m1.map((chip) => chip.id).sort(), [first.id, second.id].sort());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE message_id = 'm3'").get().n, 0, "only labels of the message's mailbox apply");
	await app.setMessageLabels(db, ["m1"], { remove: [first.id] });
	assert.deepEqual((await app.labelsForMessages(db, ["m1"])).get("m1").map((chip) => chip.id).sort(), [second.id].sort());
	const counts = await app.countLabels(db);
	assert.deepEqual(counts[first.id], { total: 1, unread: 1 });
	assert.deepEqual(counts[second.id], { total: 2, unread: 2 });
	const grouped = await app.labelsForRows(db, [
		{ id: "m1", mailboxId: "mb1", threadMessageIds: ["m1", "m2"] },
		{ id: "m2", mailboxId: "mb1" },
	]);
	assert.equal(grouped.get("m2").length, 2);
	const byThreadId = await app.labelsForRows(db, [{ id: "m1", mailboxId: "mb1", threadId: "t1" }]);
	assert.equal(byThreadId.get("m1").length, 1, "a row without threadMessageIds shows only its own labels");
	await app.deleteLabel(db, first.id);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels WHERE label_id = ?").get(first.id).n, 0);
});

test("an old undo is stale once the message was filed elsewhere, even when its status is the same", async (t) => {
	const { getChangedStateFields, planUndoRecord } = app;
	const state = (status, folderId = null) => ({ status, folderId, read: true, starred: false, snoozedUntil: null });
	const record = { id: "m1", mailboxId: "mb1", previous: state("archived"), applied: state("received") };
	assert.deepEqual(getChangedStateFields(record.previous, record.applied), ["status", "folderId"]);
	const rights = { canRead: true, canManage: true, canLabel: true };
	const row = (folderId) => ({ id: "m1", mailboxId: "mb1", direction: "inbound", privateDraft: false, ...state("received", folderId) });
	assert.equal(planUndoRecord(record, row("f1"), rights, null).reason, "stale");
	assert.deepEqual(planUndoRecord(record, row(null), rights, null).patch, { status: "archived", folderId: null });
});

test("place and message actions keep one place and undo folder and label moves", async (t) => {
	const { db, sqlite, env } = await fixture(t);
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'owner', 'mb1', 'F1', '#2563eb', 1), ('f2', 'owner', 'mb1', 'F2', '#2563eb', 1);
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('l1', 'owner', 'mb1', 'L1', '#2563eb', 'l1', 0, 1), ('l2', 'owner', 'mb1', 'L2', '#2563eb', 'l2', 1, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, starred, folder_id, snoozed_until, thread_id, created_at) VALUES
			('inbox', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 0, 0, NULL, NULL, NULL, 1),
			('sent', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'sent', 0, 0, NULL, NULL, NULL, 2),
			('arch', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'archived', 0, 0, NULL, NULL, NULL, 3),
			('spam', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'spam', 0, 0, NULL, NULL, NULL, 4),
			('trash', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'trash', 0, 0, NULL, NULL, NULL, 5),
			('draft', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'draft', 1, 0, NULL, NULL, NULL, 6),
			('snoozed', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 0, 0, NULL, 1800000000, NULL, 7);
	`);
	const user = { id: "owner", role: "user" };
	const action = (action, messageIds, extra = {}) => app.applyMessageActionForUser(env, user, { action, messageIds, ...extra });
	const undo = (token) => app.undoMessageActionForUser(env, user, token);

	const movedSent = await action("folder", ["sent"], { folderId: "f1" });
	assert.equal(movedSent.applied[0].applied.status, "sent");
	assert.equal(movedSent.applied[0].applied.folderId, "f1");
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'sent'").get(), { status: "sent", folder_id: "f1" });

	const movedAll = await action("folder", ["inbox", "arch", "spam", "trash", "snoozed"], { folderId: "f1" });
	assert.equal(movedAll.applied.length, 5);
	assert.equal(movedAll.applied.find((record) => record.id === "inbox").applied.status, "received");
	assert.equal(sqlite.prepare("SELECT snoozed_until FROM messages WHERE id = 'snoozed'").get().snoozed_until, 1800000000);
	const refusedDraft = await action("folder", ["draft"], { folderId: "f1" });
	assert.deepEqual(refusedDraft.applied, []);
	assert.equal(refusedDraft.skipped[0].reason, "not_applicable");
	await undo(movedAll.undoToken);

	const archived = await action("archive", ["inbox"]);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'inbox'").get(), { status: "archived", folder_id: null });
	await undo(archived.undoToken);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'inbox'").get(), { status: "received", folder_id: null });
	for (const [act, status] of [["trash", "trash"], ["inbox", "received"]]) {
		const res = await action(act, ["inbox"]);
		assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'inbox'").get().status, status);
		if (res.undoToken) await undo(res.undoToken);
	}
	const spam = await action("spam", ["inbox"]);
	assert.equal(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'inbox'").get().status, "spam");
	assert.equal(spam.undoToken, undefined);
	await action("inbox", ["inbox"]);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'inbox'").get().status, "received");

	const labelled = await action("label", ["inbox"], { add: ["l1", "l2"], remove: [] });
	assert.equal(labelled.applied.length, 1);
	assert.deepEqual(labelled.applied[0].applied.labels, ["l1", "l2"]);
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'inbox'").get().folder_id, null);
	const removed = await action("label", ["inbox"], { add: [], remove: ["l1"] });
	assert.deepEqual(removed.applied[0].applied.labels, ["l2"]);
	await undo(removed.undoToken);
	assert.deepEqual((await app.labelsForMessages(db, ["inbox"])).get("inbox").map((chip) => chip.id).sort(), ["l1", "l2"]);
	await undo(labelled.undoToken);
	assert.equal((await app.labelsForMessages(db, ["inbox"])).has("inbox"), false);

	const toFolder = await action("folder", ["inbox"], { folderId: "f2" });
	sqlite.exec("DELETE FROM folders WHERE id = 'f2'");
	const undoDeletedFolder = await undo(toFolder.undoToken);
	assert.deepEqual(undoDeletedFolder.restored, []);
	assert.equal(undoDeletedFolder.skipped[0].id, "inbox");

	await action("label", ["inbox"], { add: [], remove: ["l2"] });
	const labelled2 = await action("label", ["inbox"], { add: ["l2"], remove: [] });
	sqlite.exec("DELETE FROM labels WHERE id = 'l2'");
	const undoDeletedLabel = await undo(labelled2.undoToken);
	assert.deepEqual(undoDeletedLabel.restored, []);
	assert.equal(undoDeletedLabel.skipped[0].id, "inbox");

	const read = await action("read", ["inbox"]);
	assert.equal(read.applied.length, 1);
	const star = await action("star", ["inbox"]);
	assert.equal(star.applied.length, 1);
});

test("place invariant: every action and rule leaves each message in exactly one place", async (t) => {
	const { db, sqlite, env } = await fixture(t);
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'owner', 'mb1', 'F1', '#2563eb', 1);
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('l1', 'owner', 'mb1', 'L1', '#2563eb', 'l1', 0, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES
			('m1', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', NULL, 1),
			('m2', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'sent', NULL, 2),
			('m3', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'archived', NULL, 3),
			('m4', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'spam', NULL, 4),
			('m5', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'trash', NULL, 5),
			('m6', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'draft', NULL, 6),
			('m7', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 'f1', 7),
			('m8', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'sent', 'f1', 8);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, label_ids, action, priority, created_at)
		VALUES ('r1', 'owner', 'd1', 'mailbox', 'R', 1, 'a@b.test', 'email', 'contains', 'a@b.test', 'mb1', 'f1', '["l1"]', 'store', 0, 1);
	`);
	const conditions = {
		inbox: "status = 'received' AND folder_id IS NULL",
		sent: "status IN ('sent','queued','failed') AND folder_id IS NULL",
		drafts: "status IN ('draft','template') AND folder_id IS NULL",
		archive: "status = 'archived' AND folder_id IS NULL",
		spam: "status = 'spam' AND folder_id IS NULL",
		trash: "status = 'trash' AND folder_id IS NULL",
	};
	const check = () => {
		const rows = sqlite.prepare("SELECT id, status, folder_id, direction FROM messages").all();
		const folderIds = sqlite.prepare("SELECT id FROM folders").all().map((row) => row.id);
		let sum = 0;
		for (const folder of Object.keys(conditions)) sum += Number(sqlite.prepare(`SELECT count(*) AS n FROM messages WHERE ${conditions[folder]}`).get().n);
		for (const folder of folderIds) sum += Number(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE folder_id = ?").get(folder).n);
		assert.equal(sum, rows.length, "sum of all places equals the number of messages");
		for (const row of rows) {
			const matches = Object.keys(conditions).filter((folder) => {
				if (folder === "inbox") return row.status === "received" && row.folder_id === null;
				if (folder === "sent") return ["sent", "queued", "failed"].includes(row.status) && row.folder_id === null;
				if (folder === "drafts") return ["draft", "template"].includes(row.status) && row.folder_id === null;
				if (folder === "archive") return row.status === "archived" && row.folder_id === null;
				if (folder === "spam") return row.status === "spam" && row.folder_id === null;
				return row.status === "trash" && row.folder_id === null;
			});
			const folderMatch = row.folder_id ? [row.folder_id] : [];
			assert.equal(matches.length + folderMatch.length, 1, `exactly one place for ${row.id}`);
			const place = app.placeOf({ status: row.status, folderId: row.folder_id, direction: row.direction });
			assert.equal(place.kind === "folder" ? folderMatch.length === 1 && folderMatch[0] === place.folderId : matches.includes(place.folder), true, row.id);
		}
	};
	check();
	const user = { id: "owner", role: "user" };
	const action = (name, messageIds, extra = {}) => app.applyMessageActionForUser(env, user, { action: name, messageIds, ...extra });
	const undo = (token) => app.undoMessageActionForUser(env, user, token);

	check();
	let result = await action("folder", ["m1", "m2", "m3", "m4", "m5"], { folderId: "f1" });
	check();
	await undo(result.undoToken);
	check();
	result = await action("archive", ["m1", "m2", "m3", "m4", "m5"]);
	check();
	await undo(result.undoToken);
	check();
	result = await action("trash", ["m1", "m2", "m3"]);
	check();
	await undo(result.undoToken);
	check();
	result = await action("spam", ["m1"]);
	check();
	await action("inbox", ["m1"]);
	check();
	result = await action("label", ["m1"], { add: ["l1"], remove: [] });
	check();
	await undo(result.undoToken);
	check();
	const destination = await app.resolveInboxRuleDestination(db, {
		mailboxId: "mb1", toAddress: "owner@example.test", fromAddress: "a@b.test", subject: "Hi", content: "Hi", headers: null,
	});
	assert.deepEqual(destination, { status: "received", folderId: "f1", labelIds: ["l1"] });
	// Apply the rule to a new message: the folder decides its place, the label is added beside it.
	sqlite.exec("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES ('m9', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 'f1', 9)");
	sqlite.exec("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('l1', 'm9', 'mb1', 9)");
	check();
});

test("applyFolderLabel files only archived mail without a folder and leaves the rest of the thread alone", async (t) => {
	const { db, sqlite } = await fixture(t);
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('work', 'owner', 'mb1', 'Work', '#2563eb', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, private_draft, thread_id, created_at) VALUES
			('inbox', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', NULL, 0, 't1', 1),
			('archived', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'archived', NULL, 0, 't1', 2),
			('archived-out', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'archived', NULL, 0, 't1', 3),
			('trashed', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'trash', NULL, 0, 't1', 4),
			('spam', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'spam', NULL, 0, 't1', 5),
			('draft', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'draft', NULL, 0, 't1', 6),
			('hidden-draft', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'archived', NULL, 1, 't1', 7),
			('filed', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'received', 'work', 0, 't1', 8),
			('other-thread', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'archived', NULL, 0, 't2', 9);
	`);
	await app.applyFolderLabel(db, "mb1", "t1", "work");
	const row = (id) => ({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = ?").get(id) });
	assert.deepEqual(row("inbox"), { status: "received", folder_id: null });
	assert.deepEqual(row("archived"), { status: "received", folder_id: "work" });
	assert.deepEqual(row("archived-out"), { status: "received", folder_id: "work" });
	assert.deepEqual(row("trashed"), { status: "trash", folder_id: null });
	assert.deepEqual(row("spam"), { status: "spam", folder_id: null });
	assert.deepEqual(row("draft"), { status: "draft", folder_id: null });
	assert.deepEqual(row("hidden-draft"), { status: "archived", folder_id: null });
	assert.deepEqual(row("filed"), { status: "received", folder_id: "work" });
	assert.deepEqual(row("other-thread"), { status: "archived", folder_id: null });
});

test("rules using a label or folder are listed, cleaned and switched off when left without a destination", async (t) => {
	const { db, sqlite } = await fixture(t);
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, created_at) VALUES
			('f1', 'owner', 'mb1', 'F1', '#2563eb', NULL, 1),
			('f2', 'owner', 'mb1', 'F2', '#2563eb', 'f1', 2);
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
			('l1', 'owner', 'mb1', 'L1', '#2563eb', 'l1', 0, 1),
			('l2', 'owner', 'mb1', 'L2', '#2563eb', 'l2', 1, 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, mailbox_id, folder_id, label_ids, action, priority, created_at) VALUES
			('r1', 'owner', 'd1', 'mailbox', 'Both', 1, 'a@b.test', 'mb1', 'f2', '["l1"]', 'store', 0, 1),
			('r2', 'owner', 'd1', 'mailbox', 'LabelOnly', 1, 'a@b.test', 'mb1', NULL, '["l1"]', 'store', 0, 2),
			('r3', 'owner', 'd1', 'mailbox', 'TwoLabels', 1, 'a@b.test', 'mb1', NULL, '["l1","l2"]', 'store', 0, 3),
			('r4', 'owner', 'd1', 'mailbox', 'Forward', 1, 'a@b.test', 'mb1', 'f1', '[]', 'forward', 0, 4);
	`);
	assert.deepEqual((await app.rulesUsingLabel(db, "l1")).map((rule) => rule.id).sort(), ["r1", "r2", "r3"]);
	assert.deepEqual(await app.clearLabelFromRules(db, "l1"), { rules: 3, disabled: 1 });
	const rule = (id) => ({ ...sqlite.prepare("SELECT enabled, folder_id, label_ids FROM routing_rules WHERE id = ?").get(id) });
	assert.equal(rule("r1").enabled, 1);
	assert.equal(rule("r1").folder_id, "f2");
	assert.equal(rule("r2").enabled, 0, "a store rule with no destination is switched off");
	assert.equal(rule("r3").enabled, 1);
	assert.deepEqual(JSON.parse(rule("r3").label_ids), ["l2"]);
	assert.deepEqual((await app.rulesUsingFolder(db, "f1")).map((item) => item.id).sort(), ["r1", "r4"], "subfolders count too");
	assert.deepEqual(await app.clearFolderFromRules(db, "f1"), { rules: 2, disabled: 1 });
	assert.equal(rule("r1").enabled, 0);
	assert.equal(rule("r4").enabled, 1);
	assert.equal(rule("r4").folder_id, null);

	// Deleting a folder or label also cleans its rules and reports the counts.
	const deletedFolder = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Rules" });
	const deletedLabel = await app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "Rules Label" });
	sqlite.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, name, enabled, pattern, mailbox_id, folder_id, label_ids, action, priority, created_at) VALUES
			('r5', 'owner', 'd1', 'mailbox', 'FolderRule', 1, 'a@b.test', 'mb1', '${deletedFolder.id}', '[]', 'store', 0, 5),
			('r6', 'owner', 'd1', 'mailbox', 'LabelRule', 1, 'a@b.test', 'mb1', NULL, '${JSON.stringify([deletedLabel.id])}', 'store', 0, 6);
	`);
	assert.deepEqual(await app.deleteLabel(db, deletedLabel.id), { rules: 1, disabled: 1 });
	assert.deepEqual(await app.deleteFolder(db, deletedFolder.id), { deleted: [deletedFolder.id], moved: 0, rules: 1, disabled: 1 });
});

test("a never-sent draft stays out of folders and returns to Drafts; queued mail stays queued", async (t) => {
	const { db, sqlite, env } = await fixture(t);
	const folder = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Folder" });
	sqlite.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, private_draft, created_at) VALUES
			('private-draft', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'trash', NULL, 1, 1),
			('scheduled', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'queued', NULL, 0, 2);
	`);
	const user = { id: "owner", role: "user" };
	const refused = await app.applyMessageActionForUser(env, user, { action: "folder", messageIds: ["private-draft"], folderId: folder.id });
	assert.deepEqual(refused.skipped, [{ id: "private-draft", reason: "not_applicable" }]);
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'private-draft'").get() }, { status: "trash", folder_id: null });
	const restored = await app.applyMessageActionForUser(env, user, { action: "inbox", messageIds: ["private-draft", "scheduled"] });
	assert.deepEqual(restored.applied.map((record) => [record.id, record.applied.status]), [["private-draft", "draft"]]);
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'private-draft'").get() }, { status: "draft", folder_id: null });
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'scheduled'").get() }, { status: "queued", folder_id: null });
});

test("outbound mail returns to Sent when moved to the inbox", async (t) => {
	const { db, sqlite, env } = await fixture(t);
	sqlite.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'owner', 'mb1', 'F1', '#2563eb', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, created_at) VALUES
			('filed-sent', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'sent', 'f1', 1),
			('archived-out', 'owner', 'mb1', 'outbound', 'owner@example.test', 'a@b.test', 'archived', NULL, 2);
	`);
	const user = { id: "owner", role: "user" };
	const result = await app.applyMessageActionForUser(env, user, { action: "inbox", messageIds: ["filed-sent", "archived-out"] });
	assert.equal(result.applied.length, 2);
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'filed-sent'").get(), { status: "sent", folder_id: null });
	assert.deepEqual(sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'archived-out'").get(), { status: "sent", folder_id: null });
	assert.deepEqual(app.placeOf({ status: "sent", folderId: null, direction: "outbound" }), { kind: "system", folder: "sent" });
});

test("concurrent folder moves and creates keep the tree free of loops and duplicate siblings", async (t) => {
	const { db } = await fixture(t);
	const a = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "A" });
	const b = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "B" });
	const moved = await Promise.allSettled([
		app.updateFolder(db, a.id, { parentId: b.id }),
		app.updateFolder(db, b.id, { parentId: a.id }),
	]);
	assert.equal(moved.filter((result) => result.status === "fulfilled").length, 1);
	const rejected = moved.find((result) => result.status === "rejected");
	assert.equal(rejected.reason.code, "loop");
	const rows = await app.listFolders(db, "mb1");
	const byId = new Map(rows.map((row) => [row.id, row]));
	for (const row of rows) {
		const seen = new Set();
		let current = row;
		while (current.parentId) {
			assert.equal(seen.has(current.id), false, "no folder loop");
			seen.add(current.id);
			current = byId.get(current.parentId);
		}
	}
	const parent = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Parent" });
	const created = await Promise.allSettled(Array.from({ length: 5 }, (_, index) =>
		app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: index % 2 ? "Sibling" : " sibling " , parentId: parent.id })));
	assert.equal(created.filter((result) => result.status === "fulfilled").length, 1, "one unique sibling wins");
	for (const result of created.filter((item) => item.status === "rejected")) assert.equal(result.reason.code, "name_taken");
	assert.equal((await app.listFolders(db, "mb1")).filter((row) => row.parentId === parent.id).length, 1);

	const first = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "First" });
	const second = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Second" });
	const renamed = await Promise.allSettled([
		app.updateFolder(db, first.id, { name: "Same" }),
		app.updateFolder(db, second.id, { name: "Same" }),
	]);
	assert.equal(renamed.filter((result) => result.status === "fulfilled").length, 1);
	assert.equal(renamed.find((result) => result.status === "rejected").reason.code, "name_taken");

	let parentId = null;
	let root;
	let bottom;
	for (let level = 0; level < 10; level += 1) {
		bottom = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: `Level ${level}`, parentId });
		root ??= bottom;
		parentId = bottom.id;
	}
	const loose = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Loose" });
	await assert.rejects(app.updateFolder(db, loose.id, { parentId }), (error) => error.code === "too_deep");
	await assert.rejects(app.updateFolder(db, root.id, { parentId: bottom.id }), (error) => error.code === "loop");
});

test("a mailbox holds at most 500 labels", async (t) => {
	const { db, sqlite } = await fixture(t);
	const insert = sqlite.prepare("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES (?, 'owner', 'mb1', ?, '#2563eb', ?, 0, 1)");
	for (let index = 0; index < 500; index += 1) insert.run(`l${index}`, `Label ${index}`, `label-${index}`);
	await assert.rejects(app.createLabel(db, { mailboxId: "mb1", userId: "owner", name: "One More" }), (error) => error.code === "too_many");
});

test("deleting a folder clears the external account references and applyFolderLabel never recreates it", async (t) => {
	const { db, sqlite } = await fixture(t);
	sqlite.exec(`
		CREATE TABLE email_client_accounts (id text PRIMARY KEY, mailbox_id text NOT NULL);
		CREATE TABLE email_client_folders (id text PRIMARY KEY, account_id text NOT NULL, path text NOT NULL, folder_id text);
		CREATE TABLE email_client_messages (message_id text PRIMARY KEY, account_id text NOT NULL, folder_path text NOT NULL, folder_id text);
		INSERT INTO email_client_accounts VALUES ('acct', 'mb1');
		INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES
			('lbl_old', 'owner', 'mb1', 'Old Work', '#16a34a', 'old-work', 0, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, folder_id, thread_id, created_at) VALUES
			('twin-msg', 'owner', 'mb1', 'inbound', 'a@b.test', 'owner@example.test', 'archived', NULL, 'twin', 1);
	`);
	const folder = await app.createFolder(db, { mailboxId: "mb1", userId: "owner", name: "Old Work" });
	sqlite.exec(`
		INSERT INTO email_client_folders VALUES ('ef1', 'acct', 'Old Work', '${folder.id}');
		INSERT INTO email_client_messages VALUES ('twin-msg', 'acct', 'Old Work', '${folder.id}');
	`);
	await app.applyFolderLabel(db, "mb1", "twin", folder.id);
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'twin-msg'").get() }, { status: "received", folder_id: folder.id });
	await app.deleteFolder(db, folder.id);
	assert.equal(sqlite.prepare("SELECT folder_id FROM email_client_folders WHERE id = 'ef1'").get().folder_id, null);
	assert.equal(sqlite.prepare("SELECT folder_id FROM email_client_messages WHERE message_id = 'twin-msg'").get().folder_id, null);
	await app.applyFolderLabel(db, "mb1", "twin", folder.id);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders").get().n, 0, "a deleted folder is not recreated from its label twin");
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'twin-msg'").get() }, { status: "archived", folder_id: null });
});
