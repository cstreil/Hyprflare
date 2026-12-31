import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const { app, newDatabase } = await loadApp("calendar-invite-mail", `
	export { processInboundMessage } from "./extensions/plugin-app-email/src/system/lib/incoming/process.ts";
	export { intakeProviderMail } from "./extensions/plugin-app-email/src/system/lib/incoming/provider-intake.ts";
	export { handleIncomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/handler.ts";
	export { updateStoredBodyPartstat } from "./src/lib/calendar/invite-body.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
`, {});

const ORIGIN = "https://mail.example.test";
const CAL = "/dav/calendars/u1/default/";
const ICAL_UID = "2_0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f2021@imip.me.com";
const RELAY = "noreply@email.apple.com";
const OWNER = "owner@example.test";
const GUEST = "guest@example.com";

const icsLines = (...lines) => `${lines.join("\r\n")}\r\n`;
const ics = (...events) => icsLines("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Hyprpost//EN", ...events.flat(), "END:VCALENDAR");
const itip = (method, ...events) => icsLines("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Hyprpost//EN", `METHOD:${method}`, ...events.flat(), "END:VCALENDAR");
const vevent = (...lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];

function mailRaw({ from, to, subject, method, icsText, messageId, headers = "" }) {
	const headerText = typeof headers === "string" ? headers : Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
	const boundary = `b_${messageId.replace(/[^a-z0-9]/gi, "")}`;
	const textPart = `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nCalendar message\r\n`;
	const calPart = `--${boundary}\r\nContent-Type: text/calendar; method=${method}; charset=utf-8; name="invite.ics"\r\nContent-Disposition: attachment; filename="invite.ics"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${icsText}\r\n`;
	return `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${messageId}@example.test>\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\n${headerText}Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${textPart}${calPart}--${boundary}--\r\n`;
}

/** The reply shape current Apple Calendar sends: text/html plus text/calendar without a method parameter. */
function appleReplyRaw({ from, to, subject, icsText, messageId }) {
	const boundary = `apple_${messageId.replace(/[^a-z0-9]/gi, "")}`;
	const htmlPart = `--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Accepted</p>\r\n`;
	const calPart = `--${boundary}\r\nContent-Type: text/calendar; name="iCal-Reply.ics"\r\nContent-Disposition: attachment; filename="iCal-Reply.ics"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${icsText}\r\n`;
	return `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${messageId}@example.test>\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${htmlPart}${calPart}--${boundary}--\r\n`;
}

const dmarcPass = { "authentication-results": "mx.cloudflare.net; spf=pass smtp.mailfrom=email.apple.com; dmarc=pass header.from=email.apple.com" };

async function fixture(t) {
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
			('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
			('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mb1', 'u1', 'd1', 'owner', 'personal', 1);
		UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default';
	`);
	env.BUCKET = memoryBucket();
	env.MAILFLARE_RUNTIME = "node";
	env.REALTIME = { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) };
	const queued = [];
	env.INBOUND_QUEUE = { send: async (payload) => { queued.push(payload); } };
	const key = await app.generateAppPassword();
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)")
		.run(key.prefix, key.hash, key.sha256);
	delete app.__env;
	let count = 0;
	const deliver = async ({ from = GUEST, icsText, method, envelopeFrom = from, headers = "", verdicts, subject = "Calendar", raw: givenRaw }) => {
		const messageId = `m${++count}`;
		const rawKey = `raw/${messageId}.eml`;
		const raw = givenRaw ?? mailRaw({ from: from.includes("<") ? from : `${from}`, to: OWNER, subject, method, icsText, messageId, headers });
		await env.BUCKET.put(rawKey, new TextEncoder().encode(raw));
		const payloadHeaders = typeof headers === "object" ? headers : headers ? Object.fromEntries(headers.trim().split(/\r?\n/).map((line) => { const i = line.indexOf(":"); return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]; })) : {};
		await app.processInboundMessage(env, { from: envelopeFrom, to: OWNER, rawR2Key: rawKey, ...(Object.keys(payloadHeaders).length ? { headers: payloadHeaders } : {}), ...(verdicts ? { verdicts } : {}) });
		return sqlite.prepare("SELECT id FROM messages WHERE raw_r2_key = ?").get(rawKey)?.id;
	};
	const basic = `Basic ${Buffer.from(`owner@example.test:${key.fullKey}`).toString("base64")}`;
	const davEnv = { ...env, MAILFLARE_RUNTIME: undefined };
	const dav = (method, name, { body, headers = {} } = {}) => app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
		method, body, headers: { Authorization: basic, ...(body ? { "Content-Type": "text/calendar; charset=utf-8" } : {}), ...headers },
	}), davEnv);
	const davGet = async (name) => {
		const response = await dav("GET", name);
		assert.equal(response.status, 200);
		return { text: await response.text(), etag: response.headers.get("etag") };
	};
	const event = (id) => sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id);
	const countEvents = () => sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n;
	const deliverProvider = async ({ provider, raw, headers, from = RELAY, recipients = [OWNER] }) => {
		sqlite.prepare("UPDATE domains SET receiving_provider = ? WHERE id = 'd1'").run(provider);
		queued.length = 0;
		const result = await app.intakeProviderMail(env, { provider, from, recipients, raw: new TextEncoder().encode(raw).buffer, ...(headers ? { headers } : {}) });
		const payloads = queued.splice(0);
		for (const payload of payloads) await app.processInboundMessage(env, payload);
		return { result, payload: payloads[0] };
	};
	const deliverCloudflare = async ({ raw, headers, from = RELAY }) => {
		queued.length = 0;
		let rejected = null;
		await app.handleIncomingMail(env, {
			from, to: OWNER, rawSize: new TextEncoder().encode(raw).byteLength, headers,
			raw: async () => new TextEncoder().encode(raw).buffer,
			reject: (reason) => { rejected = reason; }, forward: async () => false,
		});
		const payloads = queued.splice(0);
		for (const payload of payloads) await app.processInboundMessage(env, payload);
		return { rejected, payload: payloads[0] };
	};
	return { env, sqlite, key, deliver, deliverProvider, deliverCloudflare, dav, davGet, event, countEvents };
}

const replyIcs = ({ uid, attendee = GUEST, partstat = "ACCEPTED", sequence = 0, recurrenceId, organizer = OWNER, dtstamp = "20261231T100000Z" } = {}) =>
	itip("REPLY", vevent(
		`UID:${uid}`, `DTSTAMP:${dtstamp}`, "DTSTART:20261102T090000Z", ...(recurrenceId ? [`RECURRENCE-ID:${recurrenceId}`] : []),
		`SEQUENCE:${sequence}`, "SUMMARY:Planning", ...(organizer ? [`ORGANIZER:mailto:${organizer}`] : []),
		`ATTENDEE;PARTSTAT=${partstat}:mailto:${attendee}`,
	));

test("a guest reply from the guest or an Apple relay with DMARC updates the web event, and forgeries do not", async (t) => {
	const { sqlite, deliver, event } = await fixture(t);
	const start = Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, event_sequence, created_at, updated_at) VALUES ('evt_web', 'u1', 'mb1', 'Planning', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 0, 1, 1)")
		.run(JSON.stringify([GUEST]), start, start + 3600);

	await deliver({ from: "attacker@example.com", method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", attendee: "attacker@example.com" }), subject: "Forged guest" });
	assert.equal(event("evt_web").attendee_responses, null);
	await deliver({ from: RELAY, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare" }), subject: "Relay without DMARC" });
	assert.equal(event("evt_web").attendee_responses, null);
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", organizer: null }), subject: "Re: Planning" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "accepted" });
	const firstUpdated = event("evt_web").updated_at;
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", organizer: null }), subject: "Re: Planning again" });
	assert.equal(event("evt_web").updated_at, firstUpdated, "repeated delivery does not bump updated_at");
	await deliver({ from: RELAY, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", partstat: "TENTATIVE" }), headers: dmarcPass, subject: "Relay reply" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "tentative" });
	await deliver({ from: "other@example.com", method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", attendee: "other@example.com" }), subject: "Wrong guest" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "tentative" });
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "foreign-uid@example.test" }), subject: "Foreign uid" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "tentative" });
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, event_sequence, response_status, invite_message_id, created_at, updated_at) VALUES ('evt_invited', 'u1', 'mb1', 'Received', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 0, 'needs-action', 'invite-msg', 1, 1)")
		.run(JSON.stringify([ICAL_UID, OWNER]), start, start + 3600);
	await deliver({ from: RELAY, method: "REPLY", icsText: replyIcs({ uid: "evt_invited@mailflare", attendee: OWNER }), headers: dmarcPass, subject: "Reply to someone else's event" });
	assert.equal(event("evt_invited").attendee_responses, null, "the event's organizer is not the user");
});

test("an Apple Calendar reply with the method only in the calendar body updates the event", async (t) => {
	const { sqlite, deliver, event } = await fixture(t);
	const start = Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, event_sequence, created_at, updated_at) VALUES ('evt_web', 'u1', 'mb1', 'Planning', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 0, 1, 1)")
		.run(JSON.stringify([GUEST]), start, start + 3600);
	const body = replyIcs({ uid: "evt_web@mailflare", organizer: null });
	await deliver({
		from: GUEST,
		subject: "Accepted: Planning",
		raw: appleReplyRaw({ from: GUEST, to: OWNER, subject: "Accepted: Planning", icsText: body, messageId: "apple-reply-1" }),
	});
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "accepted" });
});

test("a reply to an event created by CalDAV updates the stored body and ETag", async (t) => {
	const { sqlite, deliver, dav, davGet, event } = await fixture(t);
	const body = ics(vevent(
		"UID:cal-uid-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Planning",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	const put = await dav("PUT", "plan.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	const before = await davGet("plan.ics");
	assert.match(before.text, /ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:guest@example\.com/);
	await deliver({ from: RELAY, method: "REPLY", icsText: replyIcs({ uid: "cal-uid-1" }), headers: dmarcPass, subject: "Re: Planning" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.deepEqual(JSON.parse(event(sqlite.prepare("SELECT id FROM calendar_events").get().id).attendee_responses), { [GUEST]: "accepted" });
	if (sqlite.prepare("SELECT updated_at FROM calendar_events").get().updated_at <= 1) assert.fail("updated_at moved");
	const after = await davGet("plan.ics");
	assert.notEqual(after.etag, before.etag);
	assert.match(after.text, /ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example\.com/);
});

test("a reply to one occurrence of a CalDAV series updates that occurrence in the body and moves the ETag", async (t) => {
	const { sqlite, deliver, dav, davGet } = await fixture(t);
	const body = ics(vevent(
		"UID:cal-series-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Sync",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	const put = await dav("PUT", "series.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	const before = await davGet("series.ics");
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "cal-series-1", recurrenceId: "20261109T090000Z" }), subject: "Re: Sync" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_occurrence_responses").get().n, 1);
	const after = await davGet("series.ics");
	assert.notEqual(after.etag, before.etag);
	const override = after.text.split("BEGIN:VEVENT").find((vevent) => vevent.includes("RECURRENCE-ID:20261109T090000Z"));
	assert.ok(override, after.text);
	assert.match(override, /ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example\.com/);
	assert.match(after.text, /ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:guest@example\.com/);
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "cal-series-1", recurrenceId: "20261109T090000Z" }), subject: "Re: Sync again" });
	const repeated = await davGet("series.ics");
	assert.equal(repeated.etag, after.etag, "repeated delivery does not bump the ETag");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_occurrence_responses").get().n, 1);
});

test("an Apple relay updates and cancels a CalDAV event created from its invitation, never making a second event", async (t) => {
	const { sqlite, deliver, dav, davGet, countEvents } = await fixture(t);
	const body = ics(vevent(
		"UID:ical-inv-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Original",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	));
	const put = await dav("PUT", "invited.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	assert.equal(countEvents(), 1);
	const request = itip("REQUEST", vevent(
		"UID:ical-inv-1", "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:1", "SUMMARY:Renamed",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	));
	await deliver({ from: RELAY, method: "REQUEST", icsText: request, subject: "Updated invitation" });
	assert.equal(countEvents(), 1);
	assert.equal(sqlite.prepare("SELECT title FROM calendar_events").get().title, "Original", "relay without DMARC changes nothing");
	await deliver({ from: RELAY, method: "REQUEST", icsText: request, headers: dmarcPass, subject: "Updated invitation" });
	assert.equal(countEvents(), 1);
	assert.equal(sqlite.prepare("SELECT title, invite_sequence FROM calendar_events").get().title, "Renamed");
	const after = await davGet("invited.ics");
	assert.match(after.text, /SUMMARY:Renamed/);
	const wrongOrganizer = itip("REQUEST", vevent(
		"UID:ical-inv-1", "DTSTAMP:20261231T110000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:2", "SUMMARY:Worse",
		`ORGANIZER:mailto:other@example.test`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	));
	await deliver({ from: RELAY, method: "REQUEST", icsText: wrongOrganizer, headers: dmarcPass, subject: "Updated invitation" });
	assert.equal(sqlite.prepare("SELECT title FROM calendar_events").get().title, "Renamed", "wrong organizer changes nothing");
	const cancel = icsLines("BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:CANCEL", ...vevent(
		"UID:ical-inv-1", "DTSTAMP:20261231T120000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:2", "STATUS:CANCELLED", "SUMMARY:Original",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	), "END:VCALENDAR");
	await deliver({ from: RELAY, method: "CANCEL", icsText: cancel, subject: "Cancelled" });
	assert.equal(countEvents(), 1, "relay cancel without DMARC changes nothing");
	await deliver({ from: RELAY, method: "CANCEL", icsText: cancel.replace(`ORGANIZER:mailto:${ICAL_UID}`, "ORGANIZER:mailto:other@example.test"), headers: dmarcPass, subject: "Cancelled" });
	assert.equal(countEvents(), 1, "wrong organizer cancel changes nothing");
	await deliver({ from: RELAY, method: "CANCEL", icsText: cancel, headers: dmarcPass, subject: "Cancelled" });
	assert.equal(countEvents(), 0);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_invite_tombstones").get().n, 1);
});

test("a CalDAV client putting an event whose UID an invitation mail already created reuses that row", async (t) => {
	const { sqlite, deliver, dav, countEvents } = await fixture(t);
	const request = itip("REQUEST", vevent(
		"UID:mail-first-1", "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Invited",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${OWNER}`,
	));
	await deliver({ from: RELAY, method: "REQUEST", icsText: request, headers: dmarcPass, subject: "Invitation" });
	assert.equal(countEvents(), 1);
	const invited = sqlite.prepare("SELECT id FROM calendar_events").get().id;
	const body = ics(vevent(
		"UID:mail-first-1", "DTSTAMP:20261231T110000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Invited",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	));
	const put = await dav("PUT", "from-mail.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	assert.equal(countEvents(), 1);
	assert.equal(sqlite.prepare("SELECT id, response_status FROM calendar_events").get().id, invited);
	assert.equal(sqlite.prepare("SELECT response_status FROM calendar_events").get().response_status, "accepted");
});

test("a provider or connector cannot pass off sender-written authentication headers as trusted", async (t) => {
	const { sqlite, deliverProvider, deliverCloudflare } = await fixture(t);
	const request = (uid, summary) => itip("REQUEST", vevent(
		`UID:${uid}`, "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", `SUMMARY:${summary}`,
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${OWNER}`,
	));
	const forged = await deliverProvider({
		provider: "imap",
		from: RELAY,
		raw: mailRaw({ from: RELAY, to: OWNER, subject: "IMAP forged", method: "REQUEST", icsText: request("imap-forged-1", "Forged"), messageId: "imap1", headers: { "Authentication-Results": "mx.cloudflare.net; dmarc=pass header.from=email.apple.com", "X-SES-Receipt": "abc" } }),
		headers: { "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=email.apple.com", "x-ses-receipt": "abc" },
	});
	assert.equal(forged.result.delivered, 1);
	assert.equal(forged.payload.headers["authentication-results"], undefined);
	assert.equal(forged.payload.headers["x-ses-receipt"], undefined);
	assert.equal(forged.payload.verdicts, undefined);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0, "forged IMAP invitation with relay headers adds no event");

	const sesRaw = "Return-Path: <bounce@email.apple.com>\r\nReceived: from mail.example.com (mail.example.com [203.0.113.5]) by inbound-smtp.us-east-1.amazonaws.com with SMTP id abc (version=TLSv1.3) for <owner@example.test>; Tue, 01 Dec 2026 10:00:00 +0000\r\nAuthentication-Results: amazonses.com; spf=pass smtp.mailfrom=email.apple.com; dmarc=pass header.from=email.apple.com;\r\nX-SES-Receipt: abc\r\n"
		+ mailRaw({ from: RELAY, to: OWNER, subject: "SES invite", method: "REQUEST", icsText: request("ses-real-1", "Real SES"), messageId: "ses1" });
	const ses = await deliverProvider({ provider: "ses", from: RELAY, raw: sesRaw });
	assert.equal(ses.result.delivered, 1);
	assert.equal(ses.payload.headers["authentication-results"], undefined);
	assert.equal(ses.payload.verdicts.dmarc, "PASS");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE title = 'Real SES'").get().n, 1, "the SES verdict still adds the invitation");
	assert.match(sqlite.prepare("SELECT spam_signals FROM messages WHERE subject = 'SES invite'").get().spam_signals, /dmarc_passed/);

	const cloudflareRaw = mailRaw({
		from: RELAY, to: OWNER, subject: "Cloudflare invite", method: "REQUEST", icsText: request("cf-real-1", "Real Cloudflare"), messageId: "cf1",
		headers: "Received: from mail.example.com (mail.example.com [203.0.113.5]) by mx.cloudflare.net with ESMTPS id abc; Tue, 01 Dec 2026 10:00:00 +0000\r\nReceived-SPF: pass (mx.cloudflare.net: domain of example.com designates 203.0.113.5 as permitted sender) client-ip=203.0.113.5;\r\nReturn-Path: <bounce@example.com>\r\nAuthentication-Results: mx.cloudflare.net; spf=pass; dmarc=pass header.from=email.apple.com\r\nReceived: from attacker.example ([198.51.100.9]) by evil.example\r\nReceived-SPF: fail\r\nReturn-Path: <forged@evil.example>\r\nAuthentication-Results: mx.cloudflare.net; dmarc=fail\r\n",
	});
	const cloudflare = await deliverCloudflare({
		raw: cloudflareRaw,
		headers: {
			from: RELAY, to: OWNER, subject: "Cloudflare invite",
			received: "from attacker.example ([198.51.100.9]) by evil.example", "received-spf": "fail", "return-path": "<forged@evil.example>",
			"authentication-results": "mx.cloudflare.net; dmarc=fail",
		},
	});
	assert.match(cloudflare.payload.headers.received, /by mx\.cloudflare\.net/);
	assert.doesNotMatch(cloudflare.payload.headers.received, /attacker|198\.51\.100\.9/);
	assert.match(cloudflare.payload.headers["received-spf"], /^pass /);
	assert.equal(cloudflare.payload.headers["return-path"], "<bounce@example.com>");
	assert.equal(cloudflare.payload.headers["authentication-results"], "mx.cloudflare.net; spf=pass; dmarc=pass header.from=email.apple.com");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE title = 'Real Cloudflare'").get().n, 1, "the topmost Cloudflare result still adds the invitation");
	assert.match(sqlite.prepare("SELECT spam_signals FROM messages WHERE subject = 'Cloudflare invite'").get().spam_signals, /dmarc_passed/);
});

test("a REPLY answers only one guest and an older DTSTAMP cannot replace a newer answer", async (t) => {
	const { sqlite, deliver, event } = await fixture(t);
	const start = Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, event_sequence, created_at, updated_at) VALUES ('evt_web', 'u1', 'mb1', 'Planning', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 0, 1, 1)")
		.run(JSON.stringify([GUEST]), start, start + 3600);
	const double = itip("REPLY", vevent(
		"UID:evt_web@mailflare", "DTSTAMP:20261231T120000Z", "DTSTART:20261102T090000Z", "SUMMARY:Planning", `ORGANIZER:mailto:${OWNER}`,
		`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${GUEST}`, "ATTENDEE;PARTSTAT=ACCEPTED:mailto:other@example.com",
	));
	await deliver({ from: GUEST, method: "REPLY", icsText: double, subject: "Two answers" });
	assert.equal(event("evt_web").attendee_responses, null, "a REPLY with several ATTENDEE lines changes nothing");
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", partstat: "DECLINED", dtstamp: "20261231T120000Z" }), subject: "Declined" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "declined" });
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", partstat: "ACCEPTED", dtstamp: "20261231T110000Z" }), subject: "Old accepted" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "declined" }, "the older accepted reply is ignored");
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", partstat: "ACCEPTED", dtstamp: "20261231T130000Z" }), subject: "New accepted" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "accepted" });
});

test("an explicit DMARC failure changes no event, even with spam protection off", async (t) => {
	const { sqlite, deliver, event } = await fixture(t);
	sqlite.prepare("UPDATE users SET spam_protection_enabled = 0 WHERE id = 'u1'").run();
	const start = Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, event_sequence, created_at, updated_at) VALUES ('evt_web', 'u1', 'mb1', 'Planning', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 0, 1, 1)")
		.run(JSON.stringify([GUEST]), start, start + 3600);
	const failHeaders = { "authentication-results": "mx.cloudflare.net; spf=fail; dmarc=fail header.from=guest@example.com" };
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare" }), headers: failHeaders, subject: "Failing DMARC" });
	assert.equal(event("evt_web").attendee_responses, null);
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare" }), verdicts: { dmarc: "FAIL" }, subject: "Failing verdict" });
	assert.equal(event("evt_web").attendee_responses, null);
});

test("a whole-series answer makes the DAV merge stale, yet a later occurrence answer survives it", async (t) => {
	const { sqlite, deliver, dav, davGet } = await fixture(t);
	const body = ics(vevent(
		"UID:cal-series-2", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Sync",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	const put = await dav("PUT", "series2.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "cal-series-2" }), subject: "Re: Sync" });
	const whole = await davGet("series2.ics");
	assert.match(whole.text, /ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example\.com/);
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "cal-series-2", recurrenceId: "20261109T090000Z", partstat: "DECLINED" }), subject: "Re: Sync occurrence" });
	const after = await davGet("series2.ics");
	const override = after.text.split("BEGIN:VEVENT").find((vevent) => vevent.includes("RECURRENCE-ID:20261109T090000Z"));
	assert.ok(override, after.text);
	assert.match(override, /ATTENDEE;PARTSTAT=DECLINED:mailto:guest@example\.com/);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_occurrence_responses WHERE occurrence_ms > 0").get().n, 1);
});

test("an occurrence reply for a date the series does not have, or a body over the size limit, adds nothing", async (t) => {
	const { sqlite, deliver, dav, davGet } = await fixture(t);
	const body = ics(vevent(
		"UID:cal-series-3", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Sync",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	const put = await dav("PUT", "series3.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	const before = await davGet("series3.ics");
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "cal-series-3", recurrenceId: "20261110T090000Z" }), subject: "Not an occurrence" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_occurrence_responses").get().n, 0);
	const after = await davGet("series3.ics");
	assert.equal(after.etag, before.etag);
	assert.equal((after.text.match(/BEGIN:VEVENT/g) ?? []).length, 1);
	const valid = app.updateStoredBodyPartstat(body, { guest: GUEST, status: "accepted", recurrenceId: new Date("2026-11-09T09:00:00Z"), timeZone: "UTC" });
	assert.ok(valid);
	assert.match(valid, /RECURRENCE-ID:20261109T090000Z/);
	const oneOff = ics(vevent(
		"UID:one-off-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Once",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	assert.equal(app.updateStoredBodyPartstat(oneOff, { guest: GUEST, status: "accepted", recurrenceId: new Date("20261109T090000Z"), timeZone: "UTC" }), null);
	const huge = ics(vevent(
		"UID:huge-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=DAILY",
		`DESCRIPTION:${"x".repeat(1_100_000)}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	assert.equal(app.updateStoredBodyPartstat(huge, { guest: GUEST, status: "accepted", timeZone: "UTC" }), null);
});

test("the Apple relay cannot update or cancel a CalDAV event the user organizes", async (t) => {
	const { sqlite, deliver, dav, event } = await fixture(t);
	const body = ics(vevent(
		"UID:user-series-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Original",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${GUEST}`,
	));
	const put = await dav("PUT", "user-series.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	const id = sqlite.prepare("SELECT id FROM calendar_events WHERE title = 'Original'").get().id;
	const update = itip("REQUEST", vevent(
		"UID:user-series-1", "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:1", "SUMMARY:Changed",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${GUEST}`,
	));
	await deliver({ from: RELAY, method: "REQUEST", icsText: update, headers: dmarcPass, subject: "Relay update" });
	assert.equal(event(id).title, "Original");
	const cancel = itip("CANCEL", vevent(
		"UID:user-series-1", "DTSTAMP:20261231T110000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:2", "STATUS:CANCELLED", "SUMMARY:Original",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${GUEST}`,
	));
	await deliver({ from: RELAY, method: "CANCEL", icsText: cancel, headers: dmarcPass, subject: "Relay cancel" });
	assert.ok(event(id), "user-organized event stays after relay cancel");
});

test("a new CalDAV override row copies responseStatus, and a CANCEL before its REQUEST leaves a sender-scoped tombstone", async (t) => {
	const { sqlite, deliver, dav, countEvents } = await fixture(t);
	const body = ics(vevent(
		"UID:override-status-1", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Sync",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	));
	const put = await dav("PUT", "override-status.ics", { body, headers: { "If-None-Match": "*" } });
	assert.equal(put.status, 201, await put.text());
	sqlite.prepare("UPDATE calendar_events SET response_status = 'declined' WHERE id = (SELECT id FROM calendar_events WHERE title = 'Sync')").run();
	const occurrenceRequest = itip("REQUEST", vevent(
		"UID:override-status-1", "DTSTAMP:20261231T100000Z", "DTSTART:20261109T090000Z", "DTEND:20261109T100000Z", "RECURRENCE-ID:20261109T090000Z", "SEQUENCE:1", "SUMMARY:Sync",
		`ORGANIZER:mailto:${ICAL_UID}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
	));
	await deliver({ from: RELAY, method: "REQUEST", icsText: occurrenceRequest, headers: dmarcPass, subject: "Moved occurrence" });
	const override = sqlite.prepare("SELECT response_status FROM calendar_events WHERE recurrence_id IS NOT NULL").get();
	assert.equal(override.response_status, "declined");

	const cancelFirst = itip("CANCEL", vevent(
		"UID:cancel-first-1", "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "STATUS:CANCELLED", "SUMMARY:Cancelled",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	await deliver({ from: OWNER, method: "CANCEL", icsText: cancelFirst, subject: "Cancel first" });
	assert.equal(countEvents(), 2, "existing master and override rows stay");
	assert.ok(sqlite.prepare("SELECT count(*) AS n FROM calendar_invite_tombstones").get().n >= 1);
	const lateRequest = itip("REQUEST", vevent(
		"UID:cancel-first-1", "DTSTAMP:20261231T110000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Cancelled",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	await deliver({ from: OWNER, method: "REQUEST", icsText: lateRequest, subject: "Late request" });
	assert.equal(countEvents(), 2, "the late request with the same SEQUENCE does not recreate the cancelled event");

	const strangerCancel = itip("CANCEL", vevent(
		"UID:cancel-stranger-1", "DTSTAMP:20261231T100000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "STATUS:CANCELLED", "SUMMARY:Cancelled",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	await deliver({ from: "stranger@evil.test", method: "CANCEL", icsText: strangerCancel, subject: "Stranger cancel" });
	const realRequest = itip("REQUEST", vevent(
		"UID:cancel-stranger-1", "DTSTAMP:20261231T110000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:0", "SUMMARY:Real invitation",
		`ORGANIZER:mailto:${OWNER}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${GUEST}`,
	));
	await deliver({ from: OWNER, method: "REQUEST", icsText: realRequest, subject: "Real request" });
	assert.equal(countEvents(), 3, "a stranger's cancel does not block the real sender's invitation");
	assert.equal(sqlite.prepare("SELECT title FROM calendar_events WHERE title = 'Real invitation'").get().title, "Real invitation");
});

test("a crafted future DTSTAMP does not lock out the guest's later answers", async (t) => {
	const { sqlite, deliver, event } = await fixture(t);
	const start = Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, event_sequence, created_at, updated_at) VALUES ('evt_web', 'u1', 'mb1', 'Planning', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 0, 1, 1)")
		.run(JSON.stringify([GUEST]), start, start + 3600);
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", partstat: "ACCEPTED", dtstamp: "20990101T000000Z" }), subject: "Future accepted" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "accepted" });
	const laterStamp = new Date(Date.now() + 3_600_000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
	await deliver({ from: GUEST, method: "REPLY", icsText: replyIcs({ uid: "evt_web@mailflare", partstat: "DECLINED", dtstamp: laterStamp }), subject: "Declined later" });
	assert.deepEqual(JSON.parse(event("evt_web").attendee_responses), { [GUEST]: "declined" }, "the later answer is not blocked by the future stamp");
});

test("an invited series keeps its last date, with COUNT and with UNTIL on that date", async (t) => {
	const { sqlite, deliver } = await fixture(t);
	for (const [uid, rule] of [["count-3", "FREQ=WEEKLY;COUNT=3"], ["until-last", "FREQ=WEEKLY;UNTIL=20270223T100000Z"]]) {
		await deliver({ from: "boss@example.com", method: "REQUEST", subject: uid, icsText: itip("REQUEST", vevent(
			`UID:${uid}`, "DTSTAMP:20261101T000000Z", "DTSTART:20270209T100000Z", "DTEND:20270209T110000Z", `RRULE:${rule}`, `SUMMARY:${uid}`,
			"ORGANIZER:mailto:boss@example.com", `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${OWNER}`,
		)) });
		const row = sqlite.prepare("SELECT repeat, repeat_until FROM calendar_events WHERE title = ?").get(uid);
		assert.equal(row?.repeat, "weekly", uid);
		assert.ok(row.repeat_until > Date.parse("2027-02-23T10:00:00Z") / 1000, `${uid}: the bound is exclusive, the third date must lie before it`);
		assert.ok(row.repeat_until <= Date.parse("2027-02-23T10:01:00Z") / 1000, uid);
	}
});
