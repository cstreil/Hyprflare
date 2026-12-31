import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const ORIGIN = "https://mail.example.test";
const LONG_ORGANIZER = `2_${"b".repeat(77)}@imip.me.com`;

const { app, newDatabase } = await loadApp("calendar-invite-outgoing", `
	export { GET as inviteGet, POST as invitePost } from "./extensions/plugin-app-email/src/routes/messages/[messageId]/invite/route.ts";
	export { GET as authenticationGet } from "./extensions/plugin-app-email/src/routes/messages/[messageId]/authentication/route.ts";
	export { GET as eventsGet, POST as eventsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/route.ts";
	export { PATCH as eventPatch, DELETE as eventDelete } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { createSession } from "./src/lib/auth/session.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__calendarEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/email/send": "export async function sendEmail(_env, input) { globalThis.__calendarSent.push(input); return { messageId: `sent-${globalThis.__calendarSent.length}@example.test` }; }",
		"@mailflare/plugin-sdk/host/lib/meetings/service": "export const ensureMeetingLink = async () => { throw new Error('unused'); }; export const findMeetingByRequest = async () => null; export const holdMeetingInvites = async () => {}; export const cancelMeetingForEvent = async () => {};",
	},
});

const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const vevent = (...lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
const unfold = (text) => text.replace(/\r\n[ \t]/g, "");

async function fixture(t) {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
			('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
			('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mb1', 'u1', 'd1', 'owner', 'personal', 1);
		UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default';
	`);
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	env.BUCKET = memoryBucket();
	env.MAILFLARE_RUNTIME = "node";
	globalThis.__calendarEnv = env;
	globalThis.__calendarSent = [];
	t.after(() => { delete globalThis.__calendarEnv; delete globalThis.__calendarSent; });
	const session = await app.createSession(env, "u1");
	const auth = { Authorization: `Bearer ${session}` };
	const davKey = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('dav-k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)")
		.run(davKey.prefix, davKey.hash, davKey.sha256);
	const davBasic = `Basic ${Buffer.from(`owner@example.test:${davKey.fullKey}`).toString("base64")}`;
	const davEnv = { ...env, MAILFLARE_RUNTIME: undefined };
	const dav = (method, name, { body } = {}) => app.handleDavRequest(new Request(`${ORIGIN}/dav/calendars/u1/default/${name}`, {
		method, body, headers: { Authorization: davBasic, ...(body ? { "Content-Type": "text/calendar; charset=utf-8" } : {}) },
	}), davEnv);
	return { env, sqlite, session, auth, sent: globalThis.__calendarSent, dav };
}

const requestIcs = (lines) => ics(
	"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 26//EN", "METHOD:REQUEST",
	"BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR",
);

test("an answer goes to the organizer of any domain, from the invited address, with one ATTENDEE and the request SEQUENCE", async (t) => {
	const { env, sqlite, auth, sent } = await fixture(t);
	const invite = requestIcs([
		"UID:ical-invite-1", "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z",
		"SEQUENCE:3", "SUMMARY:Design review", `ORGANIZER;CN=Apple Calendar:mailto:${LONG_ORGANIZER}`,
		"ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:Owner@Example.Test",
	]);
	const bytes = new TextEncoder().encode(invite);
	await env.BUCKET.put("attachments/msg1/att1/invite.ics", bytes);
	sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, reply_to, subject, status, read, thread_id, created_at) VALUES ('msg1', 'u1', 'mb1', 'inbound', '<invite-1@email.apple.com>', 'noreply@email.apple.com', 'owner@example.test', 'sender@example.com', 'Invitation: Design review', 'received', 1, 'thr-1', 1)").run();
	sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('att1', 'msg1', 'invite.ics', 'text/calendar', ?, 'attachment', 'attachments/msg1/att1/invite.ics', 1)").run(bytes.byteLength);

	const response = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg1/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted" }),
	}), { params: Promise.resolve({ messageId: "msg1" }) });
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(body.replySent, true);
	assert.equal(sent.length, 1);
	const reply = sent[0];
	assert.deepEqual(reply.to, [LONG_ORGANIZER]);
	assert.equal(reply.from, "Owner@Example.Test");
	assert.match(reply.subject, /^Accepted: Design review$/);
	assert.equal(reply.inReplyTo, "<invite-1@email.apple.com>");
	assert.deepEqual(reply.references, ["<invite-1@email.apple.com>"]);
	assert.equal(reply.attachments.length, 1);
	assert.equal(reply.attachments[0].type, "text/calendar; method=REPLY; charset=utf-8");
	const replyIcs = unfold(new TextDecoder().decode(reply.attachments[0].content));
	assert.match(replyIcs, /\r\nMETHOD:REPLY\r\n/);
	assert.match(replyIcs, /\r\nUID:ical-invite-1\r\n/);
	assert.match(replyIcs, /\r\nSEQUENCE:3\r\n/);
	assert.match(replyIcs, new RegExp(`ORGANIZER:mailto:${LONG_ORGANIZER.replace(/[.+]/g, "\\$&")}\\r\\n`));
	assert.equal((replyIcs.match(/\r\nATTENDEE/g) ?? []).length, 1);
	assert.match(replyIcs, /\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:Owner@Example\.Test\r\n/);
	assert.match(replyIcs, /\r\nDTSTAMP:\d{8}T\d{6}Z\r\n/);
	assert.match(replyIcs, /\r\nDTSTART:20261102T090000Z\r\n/);
});

test("without a valid ORGANIZER no answer is sent instead of falling back to the sender", async (t) => {
	const { env, sqlite, auth, sent } = await fixture(t);
	const invite = requestIcs([
		"UID:no-organizer", "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z",
		"SUMMARY:No organizer", "ATTENDEE:mailto:owner@example.test",
	]);
	const bytes = new TextEncoder().encode(invite);
	await env.BUCKET.put("attachments/msg2/att2/invite.ics", bytes);
	sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES ('msg2', 'u1', 'mb1', 'inbound', 'sender@example.com', 'owner@example.test', 'Invitation', 'received', 1, 1)").run();
	sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('att2', 'msg2', 'invite.ics', 'text/calendar', ?, 'attachment', 'attachments/msg2/att2/invite.ics', 1)").run(bytes.byteLength);
	const response = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg2/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted" }),
	}), { params: Promise.resolve({ messageId: "msg2" }) });
	const body = await response.json();
	assert.equal(body.replySent, false);
	assert.equal(sent.length, 0);
});

test("web invitations, updates and cancellations carry the same UID, a higher SEQUENCE, the sender as ORGANIZER and the METHOD", async (t) => {
	const { auth, sent, sqlite } = await fixture(t);
	const start = "2026-11-02T09:00:00.000Z";
	const end = "2026-11-02T10:00:00.000Z";
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" },
		body: JSON.stringify({ title: "Review", startsAt: start, endsAt: end, mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}));
	const created = await post.json();
	assert.equal(post.status, 200, JSON.stringify(created));
	const eventId = created.event.id;
	const initial = unfold(new TextDecoder().decode(sent[0].attachments[0].content));
	assert.match(initial, /\r\nMETHOD:REQUEST\r\n/);
	assert.match(initial, new RegExp(`\\r\\nUID:${eventId}@mailflare\\r\\n`));
	assert.match(initial, /\r\nSEQUENCE:0\r\n/);
	assert.match(initial, /\r\nORGANIZER:mailto:owner@example\.test\r\n/);
	assert.match(initial, /\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:guest@example\.com\r\n/);

	const patch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${eventId}`, {
		method: "PATCH", headers: { ...auth, "Content-Type": "application/json" },
		body: JSON.stringify({ title: "Review 2", startsAt: "2026-11-02T11:00:00.000Z", endsAt: "2026-11-02T12:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}), { params: Promise.resolve({ eventId }) });
	assert.equal(patch.status, 200, await patch.text());
	assert.equal(sent.length, 2);
	const updated = unfold(new TextDecoder().decode(sent[1].attachments[0].content));
	assert.match(updated, /\r\nMETHOD:REQUEST\r\n/);
	assert.match(updated, /\r\nUID:(\S+@mailflare)\r\n/);
	assert.equal(updated.match(/\r\nUID:(\S+@mailflare)\r\n/)[1], initial.match(/\r\nUID:(\S+@mailflare)\r\n/)[1]);
	assert.match(updated, /\r\nSEQUENCE:1\r\n/);
	assert.match(updated, /\r\nORGANIZER:mailto:owner@example\.test\r\n/);
	assert.equal(sqlite.prepare("SELECT event_sequence FROM calendar_events WHERE id = ?").get(eventId).event_sequence, 1);

	const del = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${eventId}`, {
		method: "DELETE", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId }) });
	assert.equal(del.status, 200, await del.text());
	assert.equal(sent.length, 3);
	const cancelled = unfold(new TextDecoder().decode(sent[2].attachments[0].content));
	assert.match(cancelled, /\r\nMETHOD:CANCEL\r\n/);
	assert.equal(cancelled.match(/\r\nUID:(\S+@mailflare)\r\n/)[1], initial.match(/\r\nUID:(\S+@mailflare)\r\n/)[1]);
	assert.match(cancelled, /\r\nSEQUENCE:2\r\n/);
	assert.match(cancelled, /\r\nSTATUS:CANCELLED\r\n/);
	assert.match(cancelled, /\r\nORGANIZER:mailto:owner@example\.test\r\n/);
});

async function seedInviteMessage(env, sqlite, { id, uid, organizer, from, spamSignals = null }) {
	const invite = requestIcs([
		`UID:${uid}`, "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z",
		"SEQUENCE:0", "SUMMARY:Design review", `ORGANIZER:mailto:${organizer}`,
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test",
	]);
	const bytes = new TextEncoder().encode(invite);
	const key = `attachments/${id}/att/invite.ics`;
	await env.BUCKET.put(key, bytes);
	sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, spam_signals, created_at) VALUES (?, 'u1', 'mb1', 'inbound', ?, ?, 'owner@example.test', 'Invitation: Design review', 'received', 1, ?, 1)")
		.run(id, `<${id}@example.test>`, from, spamSignals);
	sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, 'invite.ics', 'text/calendar', ?, 'attachment', ?, 1)")
		.run(`att-${id}`, id, bytes.byteLength, key);
}

test("an answer to a CalDAV event updates that event instead of making a second inv_ row", async (t) => {
	const { env, sqlite, auth, dav } = await fixture(t);
	const body = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...vevent(
		"UID:cal-route-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Design review",
		"ORGANIZER:mailto:organizer@example.com", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test",
	), "END:VCALENDAR");
	const put = await dav("PUT", "cal-route.ics", { body });
	assert.equal(put.status, 201, await put.text());
	const eventId = sqlite.prepare("SELECT id FROM calendar_events").get().id;
	await seedInviteMessage(env, sqlite, { id: "msg-cal", uid: "cal-route-1", organizer: "organizer@example.com", from: "organizer@example.com" });
	const got = await app.inviteGet(new Request(`${ORIGIN}/api/messages/msg-cal/invite`, { headers: auth }), { params: Promise.resolve({ messageId: "msg-cal" }) });
	assert.equal((await got.json()).eventId, eventId);
	const response = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-cal/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted" }),
	}), { params: Promise.resolve({ messageId: "msg-cal" }) });
	assert.equal(response.status, 200, await response.text());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.equal(sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(eventId).response_status, "accepted");
});

test("an answer on the relay mail finds a CalDAV-reused row, requires the organizer to match and rejects DMARC failure", async (t) => {
	const { env, sqlite, auth, dav, sent } = await fixture(t);
	const body = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...vevent(
		"UID:cal-route-2", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Design review",
		`ORGANIZER:mailto:${LONG_ORGANIZER}`, "ATTENDEE;PARTSTAT=ACCEPTED:mailto:owner@example.test",
	), "END:VCALENDAR");
	const put = await dav("PUT", "cal-route2.ics", { body });
	assert.equal(put.status, 201, await put.text());
	await seedInviteMessage(env, sqlite, { id: "msg-relay", uid: "cal-route-2", organizer: LONG_ORGANIZER, from: "noreply@email.apple.com", spamSignals: JSON.stringify([{ id: "dmarc_passed" }]) });
	const response = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-relay/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted" }),
	}), { params: Promise.resolve({ messageId: "msg-relay" }) });
	assert.equal(response.status, 200, await response.text());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.equal(sqlite.prepare("SELECT response_status FROM calendar_events").get().response_status, "accepted");
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].to, [LONG_ORGANIZER]);

	await seedInviteMessage(env, sqlite, { id: "msg-wrong", uid: "cal-route-2", organizer: "other@example.com", from: "noreply@email.apple.com", spamSignals: JSON.stringify([{ id: "dmarc_passed" }]) });
	const wrong = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-wrong/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "declined" }),
	}), { params: Promise.resolve({ messageId: "msg-wrong" }) });
	assert.equal(wrong.status, 409, "a relay mail naming another ORGANIZER cannot change the event");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);

	await seedInviteMessage(env, sqlite, { id: "msg-fail", uid: "cal-route-2", organizer: LONG_ORGANIZER, from: "noreply@email.apple.com", spamSignals: JSON.stringify([{ id: "dmarc_failed" }]) });
	const failed = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-fail/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "declined" }),
	}), { params: Promise.resolve({ messageId: "msg-fail" }) });
	assert.equal(failed.status, 409);
	assert.equal(sqlite.prepare("SELECT response_status FROM calendar_events").get().response_status, "accepted");
});

test("a mailbox with use-all-domains and an IMAP domain trusts neither raw Cloudflare nor raw SES traces", async (t) => {
	const { env, sqlite, auth, dav } = await fixture(t);
	sqlite.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at) VALUES ('d2', 'u1', 'other.test', 'z2', 'active', 'imap', 1)").run();
	sqlite.prepare("UPDATE mailboxes SET use_all_domains = 1 WHERE id = 'mb1'").run();
	env.MAILFLARE_RUNTIME = undefined;
	const body = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...vevent(
		"UID:cal-all-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Design review",
		`ORGANIZER:mailto:${LONG_ORGANIZER}`, "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:owner@example.test",
	), "END:VCALENDAR");
	const put = await dav("PUT", "cal-all.ics", { body });
	assert.equal(put.status, 201, await put.text());
	await seedInviteMessage(env, sqlite, { id: "msg-all", uid: "cal-all-1", organizer: LONG_ORGANIZER, from: "noreply@email.apple.com" });
	const rawKey = "inbound/msg-all.eml";
	sqlite.prepare("UPDATE messages SET raw_r2_key = ? WHERE id = 'msg-all'").run(rawKey);
	await env.BUCKET.put(rawKey, new TextEncoder().encode("Authentication-Results: mx.cloudflare.net; spf=pass; dmarc=pass header.from=email.apple.com\r\nFrom: noreply@email.apple.com\r\nTo: owner@example.test\r\nSubject: Invitation\r\n\r\nBody"));
	const details = await app.authenticationGet(new Request(`${ORIGIN}/api/messages/msg-all/authentication`, { headers: auth }), { params: Promise.resolve({ messageId: "msg-all" }) });
	assert.equal(details.status, 200);
	assert.deepEqual(await details.json(), { available: false, reason: "untrusted" });
	const response = await app.invitePost(new Request(`${ORIGIN}/api/messages/msg-all/invite`, {
		method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ response: "accepted" }),
	}), { params: Promise.resolve({ messageId: "msg-all" }) });
	assert.equal(response.status, 409, "the answer route must not trust the raw Cloudflare trace when another domain receives over IMAP");
	assert.equal(sqlite.prepare("SELECT response_status FROM calendar_events WHERE title = 'Design review'").get().response_status, "needs-action");

	sqlite.prepare("UPDATE domains SET receiving_provider = 'ses' WHERE id = 'd1'").run();
	await env.BUCKET.put(rawKey, new TextEncoder().encode("Return-Path: <bounce@email.apple.com>\r\nReceived: from mail.example.com ([203.0.113.5]) by inbound-smtp.us-east-1.amazonaws.com with SMTP id abc; Tue, 01 Dec 2026 10:00:00 +0000\r\nAuthentication-Results: amazonses.com; spf=pass; dmarc=pass header.from=email.apple.com;\r\nX-SES-Receipt: abc\r\nFrom: noreply@email.apple.com\r\nTo: owner@example.test\r\n\r\nBody"));
	const sesDetails = await app.authenticationGet(new Request(`${ORIGIN}/api/messages/msg-all/authentication`, { headers: auth }), { params: Promise.resolve({ messageId: "msg-all" }) });
	assert.equal(sesDetails.status, 200);
	assert.deepEqual(await sesDetails.json(), { available: false, reason: "untrusted" });
});
