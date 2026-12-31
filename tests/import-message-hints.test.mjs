import test from "node:test";
import assert from "node:assert/strict";
import { applyImportHints, getImportMessageHints } from "../src/lib/import/message-hints-utils.ts";

const raw = (headers) => new TextEncoder().encode(`${headers}\n\nbody`).buffer;

test("mbox Status header sets read state", () => {
	assert.equal(getImportMessageHints(raw("Status: RO\nSubject: a")).read, true);
	assert.equal(getImportMessageHints(raw("Status: O\nSubject: a")).read, false);
	assert.equal(getImportMessageHints(raw("Subject: a")).read, undefined);
});

test("Gmail labels and spam flag pick spam or trash", () => {
	assert.equal(getImportMessageHints(raw("X-Gmail-Labels: Spam,Unread")).section, "spam");
	assert.equal(getImportMessageHints(raw("X-Gmail-Labels: Spam,Unread")).read, false);
	assert.equal(getImportMessageHints(raw("X-Gmail-Labels: Trash")).section, "trash");
	assert.equal(getImportMessageHints(raw("X-Spam-Flag: YES")).section, "spam");
	assert.equal(getImportMessageHints(raw("X-Gmail-Labels: Inbox")).section, undefined);
});

test("hints only refine the inbox destination", () => {
	const spam = { section: "spam" };
	assert.deepEqual(applyImportHints({ type: "system", section: "inbox" }, spam), { type: "system", section: "spam" });
	assert.deepEqual(applyImportHints({ type: "system", section: "sent" }, spam), { type: "system", section: "sent" });
	assert.deepEqual(applyImportHints({ type: "folder", folderId: "f" }, spam), { type: "folder", folderId: "f" });
});

test("Hyprflare export headers bring back folder path, labels, read and star state", () => {
	const hints = getImportMessageHints(raw([
		"Status: RO",
		"X-Hyprflare-Starred: true",
		"X-Mailflare-Direction: outbound",
		"X-Mailflare-Status: sent",
		"X-Hyprflare-Folder: Finanzen/Steuer",
		'X-Hyprflare-Labels: "Kunden, alt", Rechnungen',
	].join("\n")));
	assert.equal(hints.read, true);
	assert.equal(hints.starred, true);
	assert.deepEqual(hints.folderPath, ["Finanzen", "Steuer"]);
	assert.deepEqual(hints.labels, ["Kunden, alt", "Rechnungen"]);
	assert.equal(hints.direction, "outbound");
	assert.equal(hints.status, "sent");
});

test("mbox X-Status A and X-Hyprflare headers bring back answered and forwarded", () => {
	const fromXStatus = getImportMessageHints(raw("Status: RO\nX-Status: A\nSubject: a"));
	assert.equal(fromXStatus.answered, true);
	assert.equal(fromXStatus.forwarded, undefined);
	const fromHyprflare = getImportMessageHints(raw("X-Hyprflare-Answered: true\nX-Hyprflare-Forwarded: true"));
	assert.equal(fromHyprflare.answered, true);
	assert.equal(fromHyprflare.forwarded, true);
	assert.equal(getImportMessageHints(raw("X-Hyprflare-Forwarded: false")).forwarded, false);
});

test("Gmail labels in Inbox become labels and outside Inbox the first custom label is the folder", () => {
	const inbox = getImportMessageHints(raw("X-Gmail-Labels: Inbox,Unread,Kunden,Alt"));
	assert.deepEqual(inbox.folderPath, undefined);
	assert.deepEqual(inbox.labels, ["Kunden", "Alt"]);
	assert.equal(inbox.read, false);
	const archived = getImportMessageHints(raw("X-Gmail-Labels: Archived,Starred,Kunden/Alt,Rechnungen"));
	assert.deepEqual(archived.folderPath, ["Kunden", "Alt"]);
	assert.deepEqual(archived.labels, ["Rechnungen"]);
	assert.equal(archived.starred, true);
});
