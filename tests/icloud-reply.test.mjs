import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app } = await loadApp("icloud-reply", `
	export * from "./src/lib/calendar/icloud-reply.ts";
`, {});

const TOKEN = `2_${"A".repeat(77)}`;
const UID = "ical-uid-1";
const PARTITION = "p148";
const LINK = `https://www.icloud.com/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=${UID}&reply=accept`;
const LINK_OBJECT = { token: TOKEN, partition: PARTITION, uid: UID, reply: "accept" };

function jsonResponse(value, status = 200) {
	return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function assertRequest(url, init, { method, path, zone = "Europe/Berlin", body } = {}) {
	assert.equal(url, `https://${PARTITION}-calendarws.icloud.com${path}?usertz=${encodeURIComponent(zone)}&lang=en-us`);
	assert.equal(init.method, method);
	assert.equal(init.redirect, "manual");
	assert.equal(init.credentials, "omit");
	assert.equal(init.headers.Referer, "https://www.icloud.com/");
	assert.ok(init.signal instanceof AbortSignal);
	if (body !== undefined) {
		assert.equal(init.headers["Content-Type"], "text/plain;charset=UTF-8");
		assert.equal(init.body, JSON.stringify(body));
	}
}

test("extracts Apple's link from HTML entities, quoted-printable and plain text, and refuses foreign links", () => {
	const html = `<p>Answer: <a href="https://www.icloud.com/calendar/event/#t=${TOKEN}&amp;p=${PARTITION}&amp;uid=${UID}&amp;reply=accept">Accept</a></p>`;
	assert.deepEqual(app.extractICloudInvitationLink({ html }, UID, TOKEN), LINK_OBJECT);
	const qp = `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<a href=3D"https://www.icloud.com/calendar/event/#t=3D${TOKEN}&=\r\namp;p=${PARTITION}&amp;uid=${UID}&reply=accept">x</a>`;
	assert.deepEqual(app.extractICloudInvitationLink({ raw: qp }, UID, TOKEN), LINK_OBJECT);
	const entities = `<a href="https://www.icloud.com/calendar/event/#t=${TOKEN}&#38;p=${PARTITION}&#x26;uid=${UID}&reply=accept">x</a>`;
	assert.deepEqual(app.extractICloudInvitationLink({ html: entities }, UID, TOKEN), LINK_OBJECT);
	assert.deepEqual(app.extractICloudInvitationLink({ text: `Open ${LINK} to answer.` }, UID, TOKEN), LINK_OBJECT);
	assert.deepEqual(app.extractICloudInvitationLink({
		html: `<a href="https://evil.example/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=${UID}">evil</a><a href="${LINK}">good</a>`,
	}, UID, TOKEN), LINK_OBJECT);
	assert.equal(app.extractICloudInvitationLink({ html: `<a href="${LINK}">x</a>` }, UID, TOKEN.toLowerCase()), null, "the link token must equal the organizer token exactly");
	assert.equal(app.extractICloudInvitationLink({ html: `<a href="${LINK}">x</a>` }, UID, `2_${"D".repeat(77)}`), null, "a different organizer token is rejected");
	for (const bad of [
		`https://evil.example/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=${UID}`,
		`https://www.icloud.com@evil.example/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=${UID}`,
		`https://user:pass@www.icloud.com/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=${UID}`,
		`http://www.icloud.com/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=${UID}`,
		`https://www.icloud.com/calendar/event/extra/#t=${TOKEN}&p=${PARTITION}&uid=${UID}`,
		`https://www.icloud.com/calendar/event/#t=${TOKEN}&p=p1.evil.com/&uid=${UID}`,
		`https://www.icloud.com/calendar/event/#t=${TOKEN}&p=p148%2F&uid=${UID}`,
		`https://www.icloud.com/calendar/event/#t=${TOKEN}%2F&p=${PARTITION}&uid=${UID}`,
		`https://www.icloud.com/calendar/event/#t=${TOKEN}&p=${PARTITION}&uid=other-uid`,
		`https://www.icloud.com/calendar/event/#t=${TOKEN}&p=${PARTITION}`,
	]) assert.equal(app.extractICloudInvitationLink({ html: `<a href="${bad}">x</a>` }, UID, TOKEN), null, bad);
	assert.equal(app.extractICloudInvitationLink({ html: `<a href="${LINK}">x</a>`, text: "nothing" }, "different-uid", TOKEN), null);
	assert.equal(app.maskICloudSecret(`failed for ${TOKEN}@imip.me.com and ${TOKEN}`, TOKEN), "failed for [masked]@imip.me.com and [masked]");
});

test("real mails from Apple carry the uid Base64-encoded in the link", () => {
	const uid = "0A1B2C3D4E5F60718293A4B5C6D7E8F9";
	const encoded = Buffer.from(uid).toString("base64");
	assert.match(encoded, /=$/);
	const link = (value) => `https://www.icloud.com/calendar/event/#t=${TOKEN}&p=p68&uid=${value}&reply=accept`;
	const raw = `Content-Transfer-Encoding: quoted-printable\r\n\r\n${link(encoded).replace(/=/g, "=3D").replace("&uid", "&=\r\nuid")}\r\n`;
	for (const input of [
		{ text: `Annehmen: ${link(encoded)}\n` },
		{ html: `<a href="${link(encoded).replace(/&/g, "&amp;")}">Annehmen</a>` },
		{ raw },
		{ text: link(encodeURIComponent(encoded)) },
		{ text: link(encoded.replace(/=+$/, "")) },
	]) {
		const found = app.extractICloudInvitationLink(input, uid, TOKEN);
		assert.equal(found?.token, TOKEN, JSON.stringify(input));
		assert.equal(new URL(app.icloudReplyLinkFor(found, "declined")).hash.endsWith("&reply=decline"), true);
	}
	assert.match(app.icloudReplyLinkFor(app.extractICloudInvitationLink({ text: link(encoded) }, uid, TOKEN), "accepted"), new RegExp(`uid=${encoded}&reply=accept$`));
	const other = Buffer.from("0A1B2C3D4E5F60718293A4B5C6D7E8F0").toString("base64");
	assert.equal(app.extractICloudInvitationLink({ text: link(other) }, uid, TOKEN), null, "the uid of another event is refused");
	assert.equal(app.extractICloudInvitationLink({ text: link(encoded.toLowerCase()) }, uid, TOKEN), null);
});

test("only an authenticated Apple sender can use the iCloud link", () => {
	assert.equal(app.isAppleAuthenticatedSender({ from: "noreply@email.apple.com", dmarc: "pass", dmarcDomain: "email.apple.com", signedBy: "email.apple.com" }), true);
	assert.equal(app.isAppleAuthenticatedSender({ from: "noreply@email.apple.com", dmarc: "pass" }), true);
	assert.equal(app.isAppleAuthenticatedSender({ from: "calendar@icloud.com", dmarc: "pass", dmarcDomain: "icloud.com" }), true);
	assert.equal(app.isAppleAuthenticatedSender({ from: "attacker@example.com", dmarc: "pass", dmarcDomain: "example.com" }), false);
	assert.equal(app.isAppleAuthenticatedSender({ from: "noreply@email.apple.com", dmarc: "fail" }), false);
	assert.equal(app.isAppleAuthenticatedSender({ from: "noreply@email.apple.com", dmarc: "pass", dmarcDomain: "evil.example" }), false);
	assert.equal(app.isAppleAuthenticatedSender({ from: "noreply@email.apple.com", dmarc: "pass", dmarcDomain: "email.apple.com", signedBy: "evil.example" }), false);
	assert.equal(app.isAppleAuthenticatedSender({ from: "noreply@apple.com.evil.example", dmarc: "pass" }), false);
});

test("the link offered for another answer changes only the reply value", () => {
	assert.match(app.icloudReplyLinkFor(LINK_OBJECT, "accepted"), /reply=accept$/);
	assert.match(app.icloudReplyLinkFor(LINK_OBJECT, "declined"), /reply=decline$/);
	assert.match(app.icloudReplyLinkFor(LINK_OBJECT, "tentative"), /reply=maybe$/);
	assert.ok(app.icloudReplyLinkFor(LINK_OBJECT, "declined").startsWith("https://www.icloud.com/calendar/event/#"));
});

test("all three answers POST the expected text and status to the fixed partition host, then read back", async () => {
	for (const [response, status] of [["accepted", "ACCEPTED"], ["tentative", "TENTATIVE"], ["declined", "DECLINED"]]) {
		const calls = [];
		const outcome = await app.answerICloudInvitation({
			link: LINK_OBJECT,
			response,
			timeZone: "Europe/Berlin",
			locale: "en",
			fetch: async (url, init) => {
				calls.push({ url, init });
				if (init.method === "POST") return new Response(null, { status: 200 });
				return jsonResponse({ Event: { Invitee: { isMe: true, inviteeStatus: status.toLowerCase() } } });
			},
		});
		assert.equal(outcome.confirmed, true);
		assert.equal(outcome.how, "readback");
		assert.equal(outcome.host, `${PARTITION}-calendarws.icloud.com`);
		assert.equal(calls.length, 2);
		assertRequest(calls[0].url, calls[0].init, { method: "POST", path: `/ca/invitereply/${TOKEN}`, body: { inviteeStatus: status } });
		assertRequest(calls[1].url, calls[1].init, { method: "GET", path: `/ca/inviterequest/${TOKEN}` });
	}
});

test("a post body is unserializable nowhere: German locale uses de-de", async () => {
	const calls = [];
	await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "de",
		fetch: async (url, init) => {
			calls.push({ url, init });
			if (init.method === "POST") return new Response(null, { status: 200 });
			return jsonResponse({ Event: { isMe: true, inviteeStatus: "accepted" } });
		},
	});
	assert.ok(calls[0].url.includes("usertz=Europe%2FBerlin&lang=de-de"));
});

test("a provider refusal 421, a redirect and a mismatch fail without a second attempt", async () => {
	const calls421 = [];
	const refused = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (url, init) => {
			calls421.push({ url, init });
			return new Response(null, { status: 421 });
		},
	});
	assert.deepEqual({ confirmed: refused.confirmed, reason: refused.reason, status: refused.status }, { confirmed: false, reason: "post-status", status: 421 });
	assert.deepEqual(calls421.map((call) => call.init.method), ["POST", "GET"]);

	const callsRedirect = [];
	const redirected = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (url, init) => {
			callsRedirect.push({ url, init });
			return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
		},
	});
	assert.deepEqual({ confirmed: redirected.confirmed, reason: redirected.reason, status: redirected.status }, { confirmed: false, reason: "redirect", status: 302 });
	assert.deepEqual(callsRedirect.map((call) => call.init.method), ["POST", "GET"]);

	const callsMismatch = [];
	const mismatched = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (url, init) => {
			callsMismatch.push({ url, init });
			if (init.method === "POST") return new Response(null, { status: 500 });
			return jsonResponse({ Event: { Invitees: [{ isMe: true, inviteeStatus: "DECLINED" }] } });
		},
	});
	assert.deepEqual({ confirmed: mismatched.confirmed, reason: mismatched.reason, status: mismatched.status }, { confirmed: false, reason: "readback-mismatch", status: 500 });
	assert.deepEqual(callsMismatch.map((call) => call.init.method), ["POST", "GET"]);
	assertRequest(callsMismatch[1].url, callsMismatch[1].init, { method: "GET", path: `/ca/inviterequest/${TOKEN}` });
});

test("a timeout reads back once; a confirmed read-back succeeds, an unconfirmed one fails", async () => {
	const confirmedCalls = [];
	const confirmed = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "tentative",
		timeZone: "Europe/Berlin",
		locale: "en",
		timeoutMs: 20,
		fetch: async (url, init) => {
			confirmedCalls.push({ url, init });
			if (init.method === "POST") throw new Error("timeout");
			return jsonResponse({ Event: { Invitee: { isMe: true, inviteeStatus: "tentative" } } });
		},
	});
	assert.equal(confirmed.confirmed, true);
	assert.equal(confirmed.how, "readback");
	assert.deepEqual(confirmedCalls.map((call) => call.init.method), ["POST", "GET"]);

	const unconfirmedCalls = [];
	const unconfirmed = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (url, init) => {
			unconfirmedCalls.push({ url, init });
			if (init.method === "POST") throw new Error("network down");
			return jsonResponse({ Event: { isMe: true, inviteeStatus: "TENTATIVE" } });
		},
	});
	assert.equal(unconfirmed.confirmed, false);
	assert.deepEqual(unconfirmedCalls.map((call) => call.init.method), ["POST", "GET"]);
});

test("a real hanging fetch is cut off at the timeout and then read back once", async () => {
	let calls = 0;
	const outcome = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		timeoutMs: 20,
		fetch: async (_url, init) => {
			calls += 1;
			if (init.method === "POST") return new Promise(() => {});
			return jsonResponse({ Event: { isMe: true, inviteeStatus: "ACCEPTED" } });
		},
	});
	assert.equal(outcome.confirmed, true);
	assert.equal(outcome.how, "readback");
	assert.equal(calls, 2);
});

test("a second click reads back first and confirms without posting when it already matches", async () => {
	const calls = [];
	const outcome = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "declined",
		timeZone: "Europe/Berlin",
		locale: "en",
		readFirst: true,
		fetch: async (url, init) => {
			calls.push({ url, init });
			return jsonResponse({ Event: { EventInfo: { isMe: true, inviteeStatus: "declined" } } });
		},
	});
	assert.equal(outcome.confirmed, true);
	assert.equal(outcome.how, "already");
	assert.equal(calls.length, 1);
	assertRequest(calls[0].url, calls[0].init, { method: "GET", path: `/ca/inviterequest/${TOKEN}` });

	const mismatchCalls = [];
	let reads = 0;
	const posted = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		readFirst: true,
		fetch: async (url, init) => {
			mismatchCalls.push({ url, init });
			if (init.method === "GET") {
				reads += 1;
				return jsonResponse({ Event: { isMe: true, inviteeStatus: reads === 1 ? "DECLINED" : "ACCEPTED" } });
			}
			return new Response(null, { status: 200 });
		},
	});
	assert.equal(posted.confirmed, true);
	assert.equal(posted.how, "readback");
	assert.deepEqual(mismatchCalls.map((call) => call.init.method), ["GET", "POST", "GET"]);
});

test("a POST 200 alone is not confirmation; the read-back decides", async () => {
	const outcome = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (_url, init) => init.method === "POST"
			? new Response(null, { status: 200 })
			: jsonResponse({ Event: { isMe: true, inviteeStatus: "DECLINED" } }),
	});
	assert.equal(outcome.confirmed, false);
	assert.equal(outcome.reason, "readback-mismatch");
});

test("stored invite answers keep an unconfirmed prefix until confirmed", () => {
	assert.deepEqual(app.parseStoredInviteAnswer("accepted"), { response: "accepted", unconfirmed: false });
	assert.deepEqual(app.parseStoredInviteAnswer("unconfirmed:declined"), { response: "declined", unconfirmed: true });
	assert.deepEqual(app.parseStoredInviteAnswer("unconfirmed-counter:tentative"), { response: "tentative", unconfirmed: true, counter: true });
	assert.deepEqual(app.parseStoredInviteAnswer("gone:accepted"), { response: "accepted", unconfirmed: false, gone: true });
	assert.equal(app.storedInviteAnswer("accepted", false, false, true), "gone:accepted");
	assert.equal(app.parseStoredInviteAnswer("unconfirmed:bogus"), null);
	assert.equal(app.storedInviteAnswer("tentative", true), "unconfirmed:tentative");
	assert.equal(app.storedInviteAnswer("tentative", true, true), "unconfirmed-counter:tentative");
	assert.equal(app.storedInviteAnswer("tentative", false), "tentative");
});

test("a stalled read-back body is cut off by the same timeout", async () => {
	let cancelled = false;
	const stream = new ReadableStream({
		start() { /* never sends a byte */ },
		cancel() { cancelled = true; },
	});
	const started = Date.now();
	const outcome = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		timeoutMs: 30,
		fetch: async (_url, init) => init.method === "POST"
			? new Response(null, { status: 200 })
			: new Response(stream, { status: 200 }),
	});
	assert.equal(outcome.confirmed, false);
	assert.equal(cancelled, true, "the stalled body reader is cancelled");
	assert.ok(Date.now() - started < 1000, "the body timeout finishes well before a test timeout");
});

test("gone needs 404 from both invitereply and inviterequest, also after readFirst", async () => {
	const calls = [];
	const gone = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (url, init) => {
			calls.push({ url, init });
			return new Response(null, { status: 404 });
		},
	});
	assert.deepEqual({ confirmed: gone.confirmed, reason: gone.reason, status: gone.status }, { confirmed: false, reason: "gone", status: 404 });
	assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET"]);

	const readCalls = [];
	const readGone = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "tentative",
		timeZone: "Europe/Berlin",
		locale: "en",
		readFirst: true,
		fetch: async (url, init) => {
			readCalls.push({ url, init });
			return new Response(null, { status: 404 });
		},
	});
	assert.equal(readGone.reason, "gone");
	assert.deepEqual(readCalls.map((call) => call.init.method), ["GET", "POST", "GET"], "readFirst 404 still posts once");

	const retryCalls = [];
	const retry = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		readFirst: true,
		fetch: async (url, init) => {
			retryCalls.push({ url, init });
			if (init.method === "POST") return new Response(null, { status: 200 });
			if (retryCalls.length === 1) return new Response(null, { status: 404 });
			return jsonResponse({ Event: { isMe: true, inviteeStatus: "ACCEPTED" } });
		},
	});
	assert.equal(retry.confirmed, true);
	assert.equal(retry.how, "readback");
	assert.deepEqual(retryCalls.map((call) => call.init.method), ["GET", "POST", "GET"]);
});

test("one 404, a 403, or a 200 is not gone", async () => {
	const post404get500 = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (_url, init) => new Response(null, { status: init.method === "POST" ? 404 : 500 }),
	});
	assert.notEqual(post404get500.reason, "gone");
	assert.equal(post404get500.confirmed, false);

	const post403get403 = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async () => new Response(null, { status: 403 }),
	});
	assert.deepEqual({ confirmed: post403get403.confirmed, reason: post403get403.reason, status: post403get403.status }, { confirmed: false, reason: "post-status", status: 403 });

	const post200get404 = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (_url, init) => new Response(null, { status: init.method === "POST" ? 200 : 404 }),
	});
	assert.equal(post200get404.confirmed, false);
	assert.notEqual(post200get404.reason, "gone");
});

test("unreadable, huge or empty read-back answers are not confirmation", async () => {
	const invalid = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (_url, init) => init.method === "POST" ? new Response(null, { status: 503 }) : new Response("not json", { status: 200 }),
	});
	assert.equal(invalid.confirmed, false);
	const huge = await app.answerICloudInvitation({
		link: LINK_OBJECT,
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async (_url, init) => init.method === "POST" ? new Response(null, { status: 503 }) : new Response(`{"isMe":true,"inviteeStatus":"ACCEPTED","x":"${"a".repeat(app.ICLOUD_MAX_RESPONSE_BYTES)}"}`, { status: 200 }),
	});
	assert.equal(huge.confirmed, false);
	assert.equal(huge.reason, "readback-size");
	const invalidLink = await app.answerICloudInvitation({
		link: { token: "bad/token", partition: "p1.evil.com/", uid: UID, reply: null },
		response: "accepted",
		timeZone: "Europe/Berlin",
		locale: "en",
		fetch: async () => { throw new Error("must not fetch"); },
	});
	assert.deepEqual({ confirmed: invalidLink.confirmed, reason: invalidLink.reason, host: invalidLink.host }, { confirmed: false, reason: "invalid-link", host: "invalid" });
});
