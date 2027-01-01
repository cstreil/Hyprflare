import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("calendar-invite-icloud", `
	export { GET as inviteGet, POST as invitePost } from "./extensions/plugin-app-email/src/routes/messages/[messageId]/invite/route.ts";
	export { createSession } from "./src/lib/auth/session.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__icloudEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/email/send": "export async function sendEmail(_env, input) { if (globalThis.__icloudSendFails) throw new Error('The mail provider refused the long address'); globalThis.__icloudSent.push(input); return { messageId: `sent-${globalThis.__icloudSent.length}@example.test` }; }",
		"@mailflare/plugin-sdk/host/lib/i18n/server": "export async function getRequestLocale() { return globalThis.__icloudLocale ?? 'de'; }",
	},
});

const ORIGIN = "https://mail.example.test";
const UID = "ical-uid-1";
const TOKEN = `2_${"A".repeat(77)}`;
const TOKEN_2 = `2_${"C".repeat(77)}`;
const PARTITION = "p148";
const ORGANIZER = `${TOKEN}@imip.me.com`;
const link = (token = TOKEN, uid = UID, reply = "accept") => `https://www.icloud.com/calendar/event/#t=${token}&p=${PARTITION}&uid=${uid}&reply=${reply}`;
const htmlLink = (token = TOKEN, uid = UID) => `<p>Invitation</p><a href="${link(token, uid).replaceAll("&", "&amp;")}">Accept</a>`;
const answerFetch = (status = "ACCEPTED") => async (_url, init) => {
	if (init.method === "POST") return new Response(null, { status: 200 });
	return new Response(JSON.stringify({ Event: { Invitee: { isMe: true, inviteeStatus: status } } }), { status: 200 });
};
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const requestIcs = (inviteUid, organizer, attendee) => ics(
	"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 26//EN", "METHOD:REQUEST",
	"BEGIN:VEVENT", `UID:${inviteUid}`, "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z",
	"SEQUENCE:0", "SUMMARY:Design review", `ORGANIZER;CN=Apple Calendar:mailto:${organizer}`,
	`ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${attendee}`,
	"END:VEVENT", "END:VCALENDAR",
);

async function fixture(t) {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
			('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
			('u2', 'delegate@example.test', 'h', 'Delegate', 'user', 1, 'Europe/Berlin', 1),
			('u3', 'reader@example.test', 'h', 'Reader', 'user', 1, 'Europe/Berlin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
			('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mb1', 'u1', 'd1', 'owner', 'personal', 1),
			('mb-team', 'u1', 'd1', 'team', 'shared', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
			('acc-1', 'mb-team', 'u2', 'send_on_behalf', 1),
			('acc-2', 'mb-team', 'u3', 'read_only', 1);
		UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default';
	`);
	env.BUCKET = memoryBucket();
	env.MAILFLARE_RUNTIME = undefined;
	globalThis.__icloudEnv = env;
	globalThis.__icloudSent = [];
	globalThis.__icloudSendFails = false;
	globalThis.__icloudLocale = "de";
	const fetchCalls = [];
	let fetchHandler = async () => { throw new Error("Unexpected iCloud request"); };
	globalThis.fetch = async (url, init) => {
		fetchCalls.push({ url: String(url), init });
		return fetchHandler(String(url), init);
	};
	t.after(() => {
		delete globalThis.__icloudEnv;
		delete globalThis.__icloudSent;
		delete globalThis.__icloudSendFails;
		delete globalThis.__icloudLocale;
		delete globalThis.fetch;
	});
	const session = async (userId) => `Bearer ${await app.createSession(env, userId)}`;
	const auth = { Authorization: await session("u1") };
	const seedInvite = async ({
		id,
		inviteUid = UID,
		organizer = ORGANIZER,
		from = "noreply@email.apple.com",
		to = "owner@example.test",
		attendee = "owner@example.test",
		mailboxId = "mb1",
		htmlBody = htmlLink(),
		textBody = null,
		rawMail = null,
		spamSignals = JSON.stringify([{ id: "dmarc_passed" }]),
	}) => {
		const body = requestIcs(inviteUid, organizer, attendee);
		const bytes = new TextEncoder().encode(body);
		const key = `attachments/${id}/invite.ics`;
		await env.BUCKET.put(key, bytes);
		let rawR2Key = null;
		if (rawMail !== null) {
			rawR2Key = `inbound/${id}.eml`;
			await env.BUCKET.put(rawR2Key, new TextEncoder().encode(rawMail));
		}
		sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, html_body, text_body, raw_r2_key, spam_signals, created_at) VALUES (?, 'u1', ?, 'inbound', ?, ?, ?, 'Invitation: Design review', 'received', 1, ?, ?, ?, ?, 1)")
			.run(id, mailboxId, `<${id}@email.apple.com>`, from, to, htmlBody, textBody, rawR2Key, spamSignals);
		sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, 'invite.ics', 'text/calendar', ?, 'attachment', ?, 1)")
			.run(`att-${id}`, id, bytes.byteLength, key);
	};
	const post = (messageId, payload, headers = auth) => app.invitePost(new Request(`${ORIGIN}/api/messages/${messageId}/invite`, {
		method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(payload),
	}), { params: Promise.resolve({ messageId }) });
	const get = (messageId, headers = auth) => app.inviteGet(new Request(`${ORIGIN}/api/messages/${messageId}/invite`, { headers }), { params: Promise.resolve({ messageId }) });
	const setFetch = (handler) => { fetchHandler = handler; };
	const failSend = () => { globalThis.__icloudSendFails = true; };
	const errors = [];
	t.mock.method(console, "error", (...args) => { errors.push(args.map(String).join(" ")); });
	const logs = () => errors.join("\n");
	return { env, sqlite, auth, session, seedInvite, post, get, setFetch, failSend, fetchCalls, logs };
}

test("accepting an iCloud invitation answers through Apple's fixed endpoint, updates the calendar, and sends no mail", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({
		id: "msg-ok",
		htmlBody: `<a href="https://evil.example/calendar/event/#t=x&p=p1&uid=x">bad</a><p>Invite</p>${htmlLink()}`,
	});
	f.setFetch(answerFetch("ACCEPTED"));
	const response = await f.post("msg-ok", { response: "accepted" });
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.equal(body.replySent, false, "no email reply is attempted");
	assert.equal(body.icloudReply, "confirmed");
	assert.equal(body.appleLink, undefined);
	assert.equal(globalThis.__icloudSent.length, 0, "no mail is sent on success");
	assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE title = 'Design review'").get().response_status, "accepted");
	assert.equal(f.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-ok'").get().invite_response, "accepted");
	assert.equal(f.fetchCalls.length, 2, "a POST is always followed by one read-back");
	const [call, read] = f.fetchCalls;
	assert.equal(call.url, `https://${PARTITION}-calendarws.icloud.com/ca/invitereply/${TOKEN}?usertz=Europe%2FBerlin&lang=de-de`);
	assert.equal(call.init.method, "POST");
	assert.equal(call.init.headers["Content-Type"], "text/plain;charset=UTF-8");
	assert.equal(call.init.headers.Referer, "https://www.icloud.com/");
	assert.equal(call.init.body, '{"inviteeStatus":"ACCEPTED"}');
	assert.equal(call.init.redirect, "manual");
	assert.equal(call.init.credentials, "omit");
	assert.equal(read.url, `https://${PARTITION}-calendarws.icloud.com/ca/inviterequest/${TOKEN}?usertz=Europe%2FBerlin&lang=de-de`);
	assert.equal(read.init.method, "GET");
	assert.equal(read.init.headers.Referer, "https://www.icloud.com/");
	assert.equal(JSON.stringify(body).includes(TOKEN), false, "the token stays out of the success answer");
	assert.equal(f.logs().includes(TOKEN), false);
});

test("a failed iCloud answer keeps the local answer and offers the matching Apple link", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-fail" });
	f.setFetch(async (_url, init) => {
		if (init.method === "POST") return new Response(null, { status: 500 });
		return new Response(JSON.stringify({ Event: { Invitees: [{ isMe: true, inviteeStatus: "ACCEPTED" }] } }), { status: 200 });
	});
	const response = await f.post("msg-fail", { response: "declined" });
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.equal(body.replySent, false);
	assert.equal(body.icloudReply, "unconfirmed");
	assert.equal(body.appleLink, link(TOKEN, UID, "decline"));
	assert.match(body.appleLink, /^https:\/\/www\.icloud\.com\/calendar\/event\/#/);
	assert.equal(JSON.stringify(body).split(TOKEN).length - 1, 1, "the token appears only in the offered link");
	assert.equal(f.fetchCalls.length, 2);
	assert.deepEqual(f.fetchCalls.map((call) => call.init.method), ["POST", "GET"]);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0, "a declined answer removes the event like a sent reply");
	assert.equal(f.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-fail'").get().invite_response, "unconfirmed:declined");
	assert.equal(globalThis.__icloudSent.length, 0);
	assert.equal(f.logs().includes(TOKEN), false, "logs never contain the token");

	const reload = await (await f.get("msg-fail")).json();
	assert.equal(reload.response, "declined");
	assert.equal(reload.icloudReply, "unconfirmed");
	assert.equal(reload.appleLink, link(TOKEN, UID, "decline"));
});

test("clicking again reads back first and reports success without posting when Apple already has the answer", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-retry" });
	let mode = "fail";
	f.setFetch(async (_url, init) => {
		if (init.method === "POST") return new Response(null, { status: 500 });
		if (mode === "fail") return new Response(JSON.stringify({ Event: { isMe: true, inviteeStatus: "DECLINED" } }), { status: 200 });
		return new Response(JSON.stringify({ Event: { isMe: true, inviteeStatus: "ACCEPTED" } }), { status: 200 });
	});
	const first = await (await f.post("msg-retry", { response: "accepted" })).json();
	assert.equal(first.icloudReply, "unconfirmed");
	const firstCalls = f.fetchCalls.length;
	assert.equal(firstCalls, 2);
	mode = "confirmed";
	const secondResponse = await f.post("msg-retry", { response: "accepted" });
	const second = await secondResponse.json();
	assert.equal(secondResponse.status, 200, JSON.stringify(second));
	assert.equal(second.icloudReply, "confirmed");
	assert.equal(second.appleLink, undefined);
	assert.equal(f.fetchCalls.length, firstCalls + 1, "only the read-back request runs on the second click");
	assert.equal(f.fetchCalls.at(-1).init.method, "GET");
	assert.equal(f.fetchCalls.filter((call) => call.init.method === "POST").length, 1, "no second POST");
	assert.equal(globalThis.__icloudSent.length, 0);
});

test("a 421 refusal offers the link without posting again", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-421" });
	f.setFetch(async () => new Response(null, { status: 421 }));
	const body = await (await f.post("msg-421", { response: "accepted" })).json();
	assert.equal(body.icloudReply, "unconfirmed");
	assert.equal(body.appleLink, link(TOKEN, UID, "accept"));
	assert.deepEqual(f.fetchCalls.map((call) => call.init.method), ["POST", "GET"]);
});

test("a forged Apple-looking link never reaches Apple and a wrong uid is not used", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-forged", from: "attacker@example.com" });
	const forged = await (await f.post("msg-forged", { response: "accepted" })).json();
	assert.equal(forged.icloudReply, "unconfirmed", "an ineligible Apple-looking invite is not reported as done");
	assert.equal(forged.appleLink, link(TOKEN, UID, "accept"), "a valid link is still offered");
	assert.equal(f.fetchCalls.length, 0);

	const wrong = await fixture(t);
	await wrong.seedInvite({ id: "msg-wrong-uid", htmlBody: htmlLink(TOKEN, "other-uid") });
	await (await wrong.post("msg-wrong-uid", { response: "accepted" })).json();
	assert.equal(wrong.fetchCalls.length, 0);

	const wrongToken = await fixture(t);
	await wrongToken.seedInvite({ id: "msg-wrong-token", htmlBody: htmlLink(TOKEN_2) });
	await (await wrongToken.post("msg-wrong-token", { response: "accepted" })).json();
	assert.equal(wrongToken.fetchCalls.length, 0, "the link token must equal the organizer token");

	const rawForged = await fixture(t);
	const raw = [
		"Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=email.apple.com; dmarc=pass header.from=evil.example",
		"From: noreply@email.apple.com",
		"To: owner@example.test",
		"Subject: Invitation",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		htmlLink(),
	].join("\r\n");
	await rawForged.seedInvite({ id: "msg-raw-forged", rawMail: raw, htmlBody: null, spamSignals: null });
	await (await rawForged.post("msg-raw-forged", { response: "accepted" })).json();
	assert.equal(rawForged.fetchCalls.length, 0, "a non-Apple DMARC domain is not trusted");
});

test("quoted-printable HTML entities and plain text links are found in the mail", async (t) => {
	const f = await fixture(t);
	const raw = [
		"Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=email.apple.com; dmarc=pass header.from=email.apple.com",
		"From: noreply@email.apple.com",
		"To: owner@example.test",
		"Subject: Invitation",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		`<a href=3D"https://www.icloud.com/calendar/event/#t=3D${TOKEN}&=\r\namp;p=${PARTITION}&amp;uid=3D${UID}&amp;reply=3Daccept">Accept</a>`,
	].join("\r\n");
	await f.seedInvite({ id: "msg-qp", rawMail: raw, htmlBody: null, spamSignals: null });
	f.setFetch(answerFetch("ACCEPTED"));
	const qp = await (await f.post("msg-qp", { response: "accepted" })).json();
	assert.equal(qp.icloudReply, "confirmed");
	assert.equal(f.fetchCalls.length, 2);
	assert.ok(f.fetchCalls[0].url.includes(`/invitereply/${TOKEN}?`));
	assert.ok(f.fetchCalls[1].url.includes(`/inviterequest/${TOKEN}?`));

	const plain = await fixture(t);
	await plain.seedInvite({ id: "msg-plain", htmlBody: null, textBody: `Answer here: ${link()}` });
	plain.setFetch(answerFetch("ACCEPTED"));
	const text = await (await plain.post("msg-plain", { response: "accepted" })).json();
	assert.equal(text.icloudReply, "confirmed");
	assert.equal(plain.fetchCalls.length, 2);
});

test("delegates with send rights can answer, read-only delegates cannot, and the newest mail's token is used", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-shared", mailboxId: "mb-team", to: "team@example.test", attendee: "team@example.test" });
	f.setFetch(answerFetch("ACCEPTED"));
	const delegate = { Authorization: await f.session("u2") };
	const allowed = await f.post("msg-shared", { response: "accepted" }, delegate);
	assert.equal((await allowed.json()).icloudReply, "confirmed");
	assert.equal(f.fetchCalls.length, 2);
	assert.equal(globalThis.__icloudSent.length, 0);

	const reader = { Authorization: await f.session("u3") };
	const denied = await f.post("msg-shared", { response: "tentative" }, reader);
	const deniedBody = await denied.json();
	assert.equal(deniedBody.icloudReply, "unconfirmed");
	assert.equal(f.fetchCalls.length, 2, "a read-only delegate never calls Apple");
	assert.equal(globalThis.__icloudSent.length, 0, "and sends no mail either");

	const newer = await fixture(t);
	await newer.seedInvite({ id: "msg-old-token", htmlBody: htmlLink(TOKEN) });
	await newer.seedInvite({ id: "msg-new-token", organizer: `${TOKEN_2}@imip.me.com`, htmlBody: htmlLink(TOKEN_2) });
	newer.setFetch(answerFetch("ACCEPTED"));
	await (await newer.post("msg-new-token", { response: "accepted" })).json();
	assert.equal(newer.fetchCalls.length, 2);
	assert.ok(newer.fetchCalls[0].url.includes(`/invitereply/${TOKEN_2}?`));
	assert.equal(newer.fetchCalls[0].url.includes(TOKEN), false);
});

test("an unconfirmed answer stays unconfirmed after reload and clears when the retry is confirmed", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-reload" });
	let mode = "fail";
	f.setFetch(async (_url, init) => {
		if (init.method === "POST") return new Response(null, { status: 500 });
		if (mode === "fail") return new Response(JSON.stringify({ Event: { isMe: true, inviteeStatus: "DECLINED" } }), { status: 200 });
		return new Response(JSON.stringify({ Event: { isMe: true, inviteeStatus: "ACCEPTED" } }), { status: 200 });
	});
	await (await f.post("msg-reload", { response: "accepted" })).json();
	const firstGet = await (await f.get("msg-reload")).json();
	assert.equal(firstGet.response, "accepted");
	assert.equal(firstGet.icloudReply, "unconfirmed");
	assert.equal(firstGet.appleLink, link(TOKEN, UID, "accept"));
	const callsBefore = f.fetchCalls.length;
	mode = "confirmed";
	const retry = await (await f.post("msg-reload", { response: "accepted" })).json();
	assert.equal(retry.icloudReply, "confirmed");
	assert.equal(f.fetchCalls.length, callsBefore + 1, "the retry uses the existing read-first path");
	assert.equal(f.fetchCalls.at(-1).init.method, "GET");
	assert.equal(f.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-reload'").get().invite_response, "accepted");
	const after = await (await f.get("msg-reload")).json();
	assert.equal(after.response, "accepted");
	assert.equal(after.icloudReply, undefined, "the notice disappears after confirmation");
	assert.equal(after.appleLink, undefined);
});

test("ineligible iCloud answers report that nothing was delivered, with a link only when valid", async (t) => {
	const noLink = await fixture(t);
	noLink.failSend();
	await noLink.seedInvite({ id: "msg-no-link", htmlBody: null, textBody: null });
	const noLinkBody = await (await noLink.post("msg-no-link", { response: "accepted" })).json();
	assert.equal(noLinkBody.replySent, false);
	assert.equal(noLinkBody.icloudReply, "unconfirmed");
	assert.equal(noLinkBody.appleLink, undefined);
	assert.equal(globalThis.__icloudSent.length, 0);
	const noLinkReload = await (await noLink.get("msg-no-link")).json();
	assert.equal(noLinkReload.icloudReply, "unconfirmed");
	assert.equal(noLinkReload.appleLink, undefined);

	const forged = await fixture(t);
	forged.failSend();
	await forged.seedInvite({ id: "msg-sender-bad", from: "attacker@example.com" });
	const forgedBody = await (await forged.post("msg-sender-bad", { response: "declined" })).json();
	assert.equal(forgedBody.replySent, false);
	assert.equal(forgedBody.icloudReply, "unconfirmed");
	assert.equal(forgedBody.appleLink, link(TOKEN, UID, "decline"));
	assert.equal(forged.fetchCalls.length, 0, "an unverified sender never reaches Apple's endpoint");

	const counter = await fixture(t);
	counter.failSend();
	await counter.seedInvite({ id: "msg-counter" });
	const counterBody = await (await counter.post("msg-counter", {
		action: "counter", rsvp: "tentative", startsAt: "2026-11-03T09:00:00.000Z", endsAt: "2026-11-03T10:00:00.000Z",
	})).json();
	assert.equal(counterBody.replySent, false);
	assert.equal(counterBody.icloudReply, "unconfirmed");
	assert.equal(counterBody.appleLink, undefined, "a counter proposal is not offered as an Apple link");
	assert.equal(counterBody.icloudCounter, true);
	assert.equal(counter.fetchCalls.length, 0);
	assert.equal(counter.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-counter'").get().invite_response, "unconfirmed-counter:tentative");
	const counterReload = await (await counter.get("msg-counter")).json();
	assert.equal(counterReload.icloudReply, "unconfirmed");
	assert.equal(counterReload.icloudCounter, true);
	assert.equal(counterReload.appleLink, undefined);
});

function seedPendingEvent(sqlite, messageId) {
	const digest = createHash("sha256").update(`u1\n${UID}`).digest("hex");
	const id = `inv_${digest.slice(0, 24)}`;
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, excluded_occurrences, starts_at, ends_at, time_zone, response_status, invite_message_id, invite_sender, created_at, updated_at) VALUES (?, 'u1', 'mb1', 'Design review', '', '', ?, 'blue', 'none', '[]', '[]', ?, ?, 'Europe/Berlin', 'needs-action', ?, 'noreply@email.apple.com', 1, 1)")
		.run(id, JSON.stringify([ORGANIZER, "owner@example.test"]), Date.parse("2026-11-02T09:00:00Z"), Date.parse("2026-11-02T10:00:00Z"), messageId);
	return id;
}

test("a gone iCloud event is done for No and shows the calm notice for Yes and Maybe", async (t) => {
	const accepted = await fixture(t);
	await accepted.seedInvite({ id: "msg-gone-yes" });
	accepted.setFetch(async () => new Response(null, { status: 404 }));
	const acceptedBody = await (await accepted.post("msg-gone-yes", { response: "accepted" })).json();
	assert.equal(acceptedBody.replySent, false);
	assert.equal(acceptedBody.icloudReply, "gone");
	assert.equal(acceptedBody.appleLink, undefined);
	assert.equal(acceptedBody.icloudCounter, undefined);
	assert.deepEqual(accepted.fetchCalls.map((call) => call.init.method), ["POST", "GET"]);
	assert.equal(accepted.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-gone-yes'").get().invite_response, "gone:accepted");
	assert.equal(accepted.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0, "a gone event is not put on the calendar as accepted");
	const acceptedGet = await (await accepted.get("msg-gone-yes")).json();
	assert.equal(acceptedGet.icloudReply, "gone");
	assert.equal(acceptedGet.appleLink, undefined);

	const tentative = await fixture(t);
	await tentative.seedInvite({ id: "msg-gone-maybe" });
	tentative.setFetch(async () => new Response(null, { status: 404 }));
	const tentativeBody = await (await tentative.post("msg-gone-maybe", { response: "tentative" })).json();
	assert.equal(tentativeBody.icloudReply, "gone");
	assert.equal(tentativeBody.appleLink, undefined);
	assert.equal(tentative.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0);
	assert.equal(tentative.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-gone-maybe'").get().invite_response, "gone:tentative");

	const pending = await fixture(t);
	await pending.seedInvite({ id: "msg-gone-pending" });
	const pendingId = seedPendingEvent(pending.sqlite, "msg-gone-pending");
	pending.setFetch(async () => new Response(null, { status: 404 }));
	const pendingBody = await (await pending.post("msg-gone-pending", { response: "accepted" })).json();
	assert.equal(pendingBody.icloudReply, "gone");
	assert.equal(pending.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(pendingId).response_status, "needs-action", "the pending row is not changed to accepted");
	const removed = await (await pending.post("msg-gone-pending", { response: "declined" })).json();
	assert.equal(removed.icloudReply, "confirmed");
	assert.equal(pending.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0, "Remove from calendar deletes the row");
	assert.equal(pending.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-gone-pending'").get().invite_response, "declined");

	const declined = await fixture(t);
	await declined.seedInvite({ id: "msg-gone-no" });
	seedPendingEvent(declined.sqlite, "msg-gone-no");
	declined.setFetch(async () => new Response(null, { status: 404 }));
	const declinedBody = await (await declined.post("msg-gone-no", { response: "declined" })).json();
	assert.equal(declinedBody.icloudReply, "confirmed");
	assert.equal(declined.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0);
	assert.equal(declined.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-gone-no'").get().invite_response, "declined");
	const declinedGet = await (await declined.get("msg-gone-no")).json();
	assert.equal(declinedGet.icloudReply, undefined, "No shows no notice");
	assert.equal(declinedGet.response, "declined");
});

test("a readFirst 404 alone still posts once and confirms from Apple's read-back", async (t) => {
	const f = await fixture(t);
	await f.seedInvite({ id: "msg-readfirst-404" });
	f.sqlite.prepare("UPDATE messages SET invite_response = 'accepted' WHERE id = 'msg-readfirst-404'").run();
	let reads = 0;
	f.setFetch(async (_url, init) => {
		if (init.method === "POST") return new Response(null, { status: 200 });
		reads += 1;
		if (reads === 1) return new Response(null, { status: 404 });
		return new Response(JSON.stringify({ Event: { isMe: true, inviteeStatus: "ACCEPTED" } }), { status: 200 });
	});
	const body = await (await f.post("msg-readfirst-404", { response: "accepted" })).json();
	assert.equal(body.icloudReply, "confirmed");
	assert.deepEqual(f.fetchCalls.map((call) => call.init.method), ["GET", "POST", "GET"]);
	assert.equal(f.sqlite.prepare("SELECT invite_response FROM messages WHERE id = 'msg-readfirst-404'").get().invite_response, "accepted");
});
