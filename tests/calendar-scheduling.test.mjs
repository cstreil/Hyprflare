import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "..");
const ORIGIN = "https://mail.example.test";
const LONG_ORGANIZER = `2_${"b".repeat(77)}@imip.me.com`;
const ICLOUD_TOKEN = `2_${"A".repeat(77)}`;
const ICLOUD_UID = "ical-invite-1";
const ICLOUD_PARTITION = "p148";
const ICLOUD_ORGANIZER = `${ICLOUD_TOKEN}@imip.me.com`;
const ICLOUD_LINK = `https://www.icloud.com/calendar/event/#t=${ICLOUD_TOKEN}&p=${ICLOUD_PARTITION}&uid=${ICLOUD_UID}&reply=accept`;

const appMigration = (name) => readFileSync(join(root, `extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`), "utf8")
	.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);

const { app, newDatabase } = await loadApp("calendar-scheduling", `
	export { planScheduling, deliverScheduling, commitSchedulingPlan, deliverPendingOutbox } from "./extensions/plugin-app-calendar/src/system/lib/calendar/scheduling.ts";
	export { CLAIM_LEASE_MS, IMMEDIATE_DELIVERY_ROWS, JOB_DELIVERY_ROWS } from "./extensions/plugin-app-calendar/src/system/lib/calendar/outbox.ts";
	export { GET as eventsGet, POST as eventsPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/route.ts";
	export { PATCH as eventPatch, DELETE as eventDelete } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/route.ts";
	export { POST as videoPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/video/route.ts";
	export { POST as resendPost } from "./extensions/plugin-app-calendar/src/routes/calendar/events/[eventId]/resend/route.ts";
	export { GET as feedGet } from "./extensions/plugin-app-calendar/src/routes/calendar/feed/route.ts";
	export { GET as outboxFailuresGet, POST as outboxFailuresPost } from "./extensions/plugin-app-calendar/src/routes/calendar/outbox/failures/route.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateApiKey, generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { expandCalendarEvents, toCalendarOverrides } from "./extensions/plugin-app-calendar/src/pages/(calendar)/calendar/utils.ts";
	export { backfillCalendarUids } from "./src/lib/calendar/uid.ts";
	export { createSession } from "./src/lib/auth/session.ts";
	export { buildMime } from "./src/plugins/sdk/mime.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__schedEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/apps/mail-app": "export const isEmailAppOn = async () => globalThis.__schedEmailOn !== false; export const EMAIL_APP_OFF_REASON = 'Email app off';",
		"@mailflare/plugin-sdk/host/lib/email/send": "export async function sendEmail(_env, input) { globalThis.__schedSent.push(input); if (await globalThis.__schedFail?.(input)) throw new Error('provider refused'); return { messageId: `sent-${globalThis.__schedSent.length}@example.test` }; }",
		"@mailflare/plugin-sdk/host/lib/meetings/service": "export class MeetingError extends Error { constructor(message, code) { super(message); this.code = code; } } export const ensureMeetingLink = async () => { if (globalThis.__schedMeeting) return globalThis.__schedMeeting; throw new Error('unused'); }; export const findMeetingByRequest = async () => null; export const holdMeetingInvites = async (_env, _userId, _requestId, held) => { (globalThis.__schedHolds ??= []).push(held); }; export const cancelMeetingForEvent = async () => {};",
	},
});

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
		('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('mb1', 'u1', 'd1', 'owner', 'personal', 1);
	UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default';
`;

function migrate(sqlite) {
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox"]) {
		for (const statement of appMigration(name)) sqlite.exec(statement);
	}
}

async function fixture(t, { migrated = true } = {}) {
	const created = await newDatabase(t, SEED);
	if (migrated) migrate(created.sqlite);
	created.env.BUCKET = memoryBucket();
	created.env.MAILFLARE_RUNTIME = "node";
	globalThis.__schedEnv = created.env;
	globalThis.__schedSent = [];
	globalThis.__schedEmailOn = true;
	globalThis.__schedFail = null;
	globalThis.__schedMeeting = null;
	globalThis.__schedHolds = [];
	t.after(() => {
		delete globalThis.__schedEnv;
		delete globalThis.__schedSent;
		delete globalThis.__schedEmailOn;
		delete globalThis.__schedFail;
		delete globalThis.__schedMeeting;
		delete globalThis.__schedHolds;
		delete globalThis.fetch;
	});
	const session = await app.createSession(created.env, "u1");
	const auth = { Authorization: `Bearer ${session}`, "Content-Type": "application/json" };
	const outbox = () => created.sqlite.prepare("SELECT * FROM calendar_itip_outbox ORDER BY created_at, id").all();
	const event = (id) => created.sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id);
	return { ...created, auth, outbox, event, sent: globalThis.__schedSent };
}

const participant = (email, extra = {}) => ({ "@type": "Participant", email, calendarAddress: `mailto:${email}`, isOwner: false, participationStatus: "needs-action", ...extra });
const owner = (email = "owner@example.test") => ({ "@type": "Participant", email, calendarAddress: `mailto:${email}`, isOwner: true, participationStatus: "accepted", role: "chair" });

function state(extra = {}) {
	return {
		id: "evt_1", uid: "evt_1@mailflare", title: "Design review", description: "Agenda", location: "Room 1",
		startsAt: new Date("2030-01-07T10:00:00Z"), endsAt: new Date("2030-01-07T11:00:00Z"),
		allDay: false, timeZone: "Europe/Berlin", repeat: "none", repeatDays: [], repeatAnchorDay: null, repeatUntil: null,
		repeatInterval: 1, repeatWeekday: null, repeatWeek: null, rrule: null, reminderMinutes: null,
		excludedOccurrences: [], overrides: [], organizer: "owner@example.test",
		participants: { p1: owner(), p2: participant("guest@example.test") },
		attendees: JSON.stringify(["guest@example.test"]), attendeeResponses: null, responseStatus: null,
		eventSequence: 0, isDraft: false, mailboxId: "mb1", fromAddress: "owner@example.test", ...extra,
	};
}

const planAndCommit = async (f, input) => {
	const plan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, ...input });
	assert.equal(plan.ok, true, plan.ok ? "" : JSON.stringify(plan.setError));
	if (plan.statements.length) await app.getDb(f.env).batch(plan.statements);
	const result = plan.messageCount ? await app.deliverScheduling(f.env, plan.planId) : { delivered: [], failed: [] };
	return { plan, result };
};

const planOnly = async (f, input) => {
	const plan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, ...input });
	assert.equal(plan.ok, true, plan.ok ? "" : JSON.stringify(plan.setError));
	if (plan.statements.length) await app.getDb(f.env).batch(plan.statements);
	return plan;
};

const icsText = (input) => {
	const attachment = input.attachments?.[0];
	return attachment ? new TextDecoder().decode(attachment.content) : "";
};
const unfoldedIcs = (input) => icsText(input).replace(/\r\n[ \t]/g, "");

test("create, update, delete and split send REQUEST/REQUEST/CANCEL with sequence, uid and exact texts", async (t) => {
	const f = await fixture(t);
	const before = state();
	const { plan: created, result: createdResult } = await planAndCommit(f, {
		changes: [{ action: "create", eventId: "evt_1", before: null, after: before }],
	});
	assert.equal(created.messageCount, 1);
	assert.deepEqual(createdResult.delivered, ["guest@example.test"]);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].to, "guest@example.test");
	assert.equal(f.sent[0].subject, "Invitation: Design review");
	assert.equal(f.sent[0].text, "Agenda");
	assert.equal(f.sent[0].attachments[0].type, "text/calendar; charset=utf-8");
	const initialIcs = icsText(f.sent[0]);
	assert.match(initialIcs, /\r\nMETHOD:REQUEST\r\n/);
	assert.match(initialIcs, /\r\nUID:evt_1@mailflare\r\n/);
	assert.match(initialIcs, /\r\nSEQUENCE:0\r\n/);
	assert.match(initialIcs, /\r\nORGANIZER:mailto:owner@example\.test\r\n/);
	assert.match(unfoldedIcs(f.sent[0]), /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:guest@example\.test/);

	const updated = state({ title: "Design review 2", startsAt: new Date("2030-01-07T11:00:00Z"), endsAt: new Date("2030-01-07T12:00:00Z") });
	const { plan: updatePlan } = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "evt_1", before, after: updated }],
	});
	assert.equal(updatePlan.sequences.evt_1, 1);
	assert.equal(f.sent.length, 2);
	assert.equal(f.sent[1].subject, "Updated invitation: Design review 2");
	assert.equal(f.sent[1].text, "Agenda");
	assert.match(icsText(f.sent[1]), /\r\nSEQUENCE:1\r\n/);
	assert.match(icsText(f.sent[1]), /\r\nMETHOD:REQUEST\r\n/);

	const { plan: deletePlan } = await planAndCommit(f, {
		changes: [{ action: "destroy", eventId: "evt_1", before: { ...updated, eventSequence: 1 }, after: null }],
	});
	assert.equal(deletePlan.sequences.evt_1, 2);
	assert.equal(f.sent.length, 3);
	assert.equal(f.sent[2].subject, "Cancelled: Design review 2");
	assert.equal(f.sent[2].text, "This event has been cancelled: Design review 2.");
	const cancelIcs = icsText(f.sent[2]);
	assert.match(cancelIcs, /\r\nMETHOD:CANCEL\r\n/);
	assert.match(cancelIcs, /\r\nSEQUENCE:2\r\n/);
	assert.match(cancelIcs, /\r\nSTATUS:CANCELLED\r\n/);

	// Split in one set call: old uid shortened + new fork uid invited, one mail per object.
	const series = state({ id: "evt_series", uid: "evt_series@mailflare", repeat: "weekly", repeatUntil: new Date("2030-02-01T10:00:00Z") });
	const fork = state({ id: "evt_fork", uid: "evt_fork@mailflare", startsAt: new Date("2030-01-21T10:00:00Z"), endsAt: new Date("2030-01-21T11:00:00Z") });
	const shortened = state({ ...series, repeatUntil: new Date("2030-01-21T10:00:00Z") });
	const sentBefore = f.sent.length;
	const { plan: splitPlan, result: splitResult } = await planAndCommit(f, {
		changes: [
			{ action: "update", eventId: "evt_series", before: series, after: shortened },
			{ action: "create", eventId: "evt_fork", before: null, after: fork },
		],
	});
	assert.equal(splitPlan.messageCount, 2);
	assert.deepEqual(splitResult.delivered, ["guest@example.test", "guest@example.test"]);
	assert.equal(f.sent.length, sentBefore + 2);
	const truncation = icsText(f.sent[sentBefore]);
	const forkIcs = icsText(f.sent[sentBefore + 1]);
	assert.match(truncation, /\r\nUID:evt_series@mailflare\r\n/);
	assert.match(truncation, /\r\nSEQUENCE:1\r\n/);
	assert.match(truncation, /RRULE:FREQ=WEEKLY;UNTIL=20300121T100000Z/);
	assert.match(forkIcs, /\r\nUID:evt_fork@mailflare\r\n/);
	assert.match(forkIcs, /\r\nSEQUENCE:0\r\n/);
	assert.equal(f.sent[sentBefore].subject, "Updated invitation: Design review");
	assert.equal(f.sent[sentBefore + 1].subject, "Invitation: Design review");

	// If only one half of the split succeeds, only that half's mail is planned.
	const fork2 = state({ ...fork, id: "evt_fork2", uid: "evt_fork2@mailflare" });
	const onlyFork = await planAndCommit(f, {
		changes: [{ action: "create", eventId: "evt_fork2", before: null, after: fork2 }],
	});
	assert.equal(onlyFork.plan.messageCount, 1);
	assert.equal(f.sent.at(-1).subject, "Invitation: Design review");
	assert.match(icsText(f.sent.at(-1)), /\r\nUID:evt_fork2@mailflare\r\n/);
	const series2 = state({ ...series, id: "evt_series2", uid: "evt_series2@mailflare" });
	const shortened2 = state({ ...series2, repeatUntil: new Date("2030-01-21T10:00:00Z") });
	const onlyTruncation = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "evt_series2", before: series2, after: shortened2 }],
	});
	assert.equal(onlyTruncation.plan.messageCount, 1);
	assert.equal(f.sent.at(-1).subject, "Updated invitation: Design review");
	assert.match(icsText(f.sent.at(-1)), /\r\nUID:evt_series2@mailflare\r\n/);
});

test("occurrence exclusion, added/moved occurrence and removed/added guests send the right messages", async (t) => {
	const f = await fixture(t);
	const before = state({ id: "evt_series", uid: "evt_series@mailflare", repeat: "weekly", repeatUntil: new Date("2030-02-01T10:00:00Z") });
	const occurrence = Date.parse("2030-01-14T10:00:00Z");
	const excluded = state({ ...before, excludedOccurrences: [occurrence] });
	const { plan: excludePlan } = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "evt_series", before, after: excluded }],
	});
	assert.equal(excludePlan.sequences.evt_series, 1);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].subject, "Cancelled: Design review");
	const cancel = icsText(f.sent[0]);
	assert.match(cancel, /\r\nMETHOD:CANCEL\r\n/);
	assert.match(cancel, /\r\nSEQUENCE:1\r\n/);
	assert.match(cancel, /\r\nRECURRENCE-ID:20300114T100000Z\r\n/);

	const moved = state({
		...before,
		overrides: [{ recurrenceId: new Date(occurrence), startsAt: new Date("2030-01-14T12:00:00Z"), endsAt: new Date("2030-01-14T13:00:00Z") }],
	});
	const sentBeforeMove = f.sent.length;
	const { plan: movePlan } = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "evt_series", before, after: moved }],
	});
	assert.equal(movePlan.sequences.evt_series, 1);
	assert.equal(f.sent.length, sentBeforeMove + 1);
	assert.equal(f.sent.at(-1).subject, "Updated invitation: Design review");
	const movedIcs = icsText(f.sent.at(-1));
	assert.match(movedIcs, /\r\nMETHOD:REQUEST\r\n/);
	assert.match(movedIcs, /RECURRENCE-ID:20300114T100000Z/);
	assert.match(movedIcs, /DTSTART:20300114T120000Z/);

	// An added instance (not a rule occurrence) is invited; removing it again sends a CANCEL with RECURRENCE-ID.
	const extraKey = Date.parse("2030-01-16T10:00:00Z");
	const addedBase = state({ ...before, id: "evt_added", uid: "evt_added@mailflare" });
	const extra = state({
		...addedBase,
		overrides: [{ recurrenceId: new Date(extraKey), startsAt: new Date(extraKey), endsAt: new Date(extraKey + 3_600_000) }],
	});
	const sentBeforeExtra = f.sent.length;
	await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_added", before: addedBase, after: extra }] });
	assert.equal(f.sent.length, sentBeforeExtra + 1);
	assert.match(icsText(f.sent.at(-1)), /RECURRENCE-ID:20300116T100000Z/);
	const sentBeforeRemovedExtra = f.sent.length;
	await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_added", before: extra, after: addedBase }] });
	assert.equal(f.sent.length, sentBeforeRemovedExtra + 1);
	assert.equal(f.sent.at(-1).subject, "Cancelled: Design review");
	const removedExtraIcs = icsText(f.sent.at(-1));
	assert.match(removedExtraIcs, /\r\nMETHOD:CANCEL\r\n/);
	assert.match(removedExtraIcs, /RECURRENCE-ID:20300116T100000Z/);

	// Removed guest gets one CANCEL; remaining guest gets nothing.
	const twoGuests = state({ id: "evt_2", uid: "evt_2@mailflare", participants: { p1: owner(), p2: participant("guest@example.test"), p3: participant("second@example.test") } });
	const oneGuest = state({ id: "evt_2", uid: "evt_2@mailflare", participants: { p1: owner(), p2: participant("guest@example.test") } });
	const sentBeforeRemove = f.sent.length;
	await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_2", before: twoGuests, after: oneGuest }] });
	assert.equal(f.sent.length, sentBeforeRemove + 1);
	assert.equal(f.sent.at(-1).to, "second@example.test");
	assert.equal(f.sent.at(-1).subject, "Cancelled: Design review");
	assert.match(icsText(f.sent.at(-1)), /\r\nMETHOD:CANCEL\r\n/);

	// Added guest gets one REQUEST with the bumped sequence.
	const sentBeforeAdd = f.sent.length;
	await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_2", before: oneGuest, after: twoGuests }] });
	assert.equal(f.sent.length, sentBeforeAdd + 1);
	assert.equal(f.sent.at(-1).to, "second@example.test");
	assert.equal(f.sent.at(-1).subject, "Invitation: Design review");
	assert.match(icsText(f.sent.at(-1)), /\r\nSEQUENCE:1\r\n/);
});

test("no mail when false, drafts suppress, no-op updates and explicit sequence rules", async (t) => {
	const f = await fixture(t);
	const event = state();
	const forbidden = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: false, changes: [{ action: "create", eventId: "evt_1", before: null, after: event }] });
	assert.equal(forbidden.ok, true);
	assert.equal(forbidden.messageCount, 0);
	assert.equal(forbidden.statements.length, 0);
	assert.deepEqual(forbidden.sequences, { evt_1: 0 });
	await app.commitSchedulingPlan(f.env, forbidden);
	assert.equal(f.sent.length, 0);

	// A draft sends nothing; flipping it false sends one Invitation REQUEST.
	const draft = state({ isDraft: true });
	const draftPlan = await planAndCommit(f, { changes: [{ action: "create", eventId: "evt_1", before: null, after: draft }] });
	assert.equal(draftPlan.plan.messageCount, 0);
	assert.equal(f.sent.length, 0);
	const flipped = state({ isDraft: false });
	const flipPlan = await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_1", before: draft, after: flipped }] });
	assert.equal(flipPlan.plan.messageCount, 1);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].subject, "Invitation: Design review");
	assert.match(icsText(f.sent[0]), /\r\nSEQUENCE:0\r\n/);
	const redrafted = state({ isDraft: true, title: "Hidden change" });
	const redraft = await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_1", before: flipped, after: redrafted }] });
	assert.equal(redraft.plan.messageCount, 0);
	assert.equal(f.sent.length, 1);

	// No-op update neither bumps sequence nor sends.
	const before = state({ eventSequence: 2 });
	const noop = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, changes: [{ action: "update", eventId: "evt_1", before, after: { ...before } }] });
	assert.equal(noop.ok, true);
	assert.equal(noop.messageCount, 0);
	assert.equal(noop.sequences.evt_1, 2);
	assert.equal(noop.statements.length, 0);

	// Explicit lower sequence is replaced by current+1; explicit greater is accepted.
	const lower = state({ eventSequence: 1, title: "Changed" });
	const { plan: lowerPlan } = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "evt_1", before, after: lower }],
	});
	assert.equal(lowerPlan.sequences.evt_1, 3);
	assert.match(icsText(f.sent.at(-1)), /\r\nSEQUENCE:3\r\n/);
	const greater = state({ eventSequence: 9, title: "Changed again" });
	const { plan: greaterPlan } = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "evt_1", before: { ...before, eventSequence: 3 }, after: greater }],
	});
	assert.equal(greaterPlan.ok, true);
	assert.equal(greaterPlan.sequences.evt_1, 9);
	assert.match(icsText(f.sent.at(-1)), /\r\nSEQUENCE:9\r\n/);
});

test("one message per recipient, own addresses skipped and retry/crash/parallel delivery never send twice", async (t) => {
	const f = await fixture(t);
	const event = state({
		participants: {
			p1: owner(), p2: owner("alias@example.test"), p3: participant("guest@example.test"), p4: participant("second@example.test"),
		},
	});
	const { plan, result } = await planAndCommit(f, {
		ownAddresses: ["owner@example.test", "alias@example.test"],
		changes: [{ action: "create", eventId: "evt_1", before: null, after: event }],
	});
	assert.equal(plan.messageCount, 2);
	assert.deepEqual(result.delivered.sort(), ["guest@example.test", "second@example.test"]);
	assert.deepEqual(f.sent.map((entry) => entry.to).sort(), ["guest@example.test", "second@example.test"]);

	// Delivering the same plan again is a no-op.
	const again = await app.deliverScheduling(f.env, plan.planId);
	assert.deepEqual(again.delivered, []);
	assert.equal(f.sent.length, 2);
	assert.equal(f.outbox().every((row) => row.status === "sent" && row.attempts === 1), true);

	// Parallel deliveries of a pending plan send each row once.
	const beforeSent = f.sent.length;
	const secondPlan = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "create", eventId: "evt_2", before: null, after: state({ id: "evt_2", uid: "evt_2@mailflare" }) }],
	});
	assert.equal(secondPlan.ok, true);
	await app.getDb(f.env).batch(secondPlan.statements);
	await Promise.all([app.deliverScheduling(f.env, secondPlan.planId), app.deliverScheduling(f.env, secondPlan.planId)]);
	assert.equal(f.sent.length, beforeSent + 1);

	// Crash between the write batch and delivery: the pending row is finished by the retry job once.
	const crashPlan = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "create", eventId: "evt_3", before: null, after: state({ id: "evt_3", uid: "evt_3@mailflare" }) }],
	});
	assert.equal(crashPlan.ok, true);
	await app.getDb(f.env).batch(crashPlan.statements);
	const pending = f.outbox().filter((row) => row.status === "pending");
	assert.equal(pending.length, 1);
	const crashedSent = f.sent.length;
	const retried = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(retried.delivered, 1);
	assert.equal(f.sent.length, crashedSent + 1);
	assert.equal(f.outbox().filter((row) => row.status === "pending").length, 0);
	assert.equal((await app.deliverPendingOutbox(f.env, new Date())).delivered, 0);
	assert.equal(f.sent.length, crashedSent + 1);

	// Provider refusal leaves the change standing, reports the failed recipient and retries later.
	const beforeRefusal = f.sent.length;
	globalThis.__schedFail = (input) => input.to === "second@example.test";
	const refused = await planAndCommit(f, {
		changes: [{ action: "create", eventId: "evt_4", before: null, after: state({ id: "evt_4", uid: "evt_4@mailflare", participants: { p1: owner(), p2: participant("guest@example.test"), p3: participant("second@example.test") } }) }],
	});
	assert.deepEqual(refused.result.failed.map((entry) => entry.recipient), ["second@example.test"]);
	assert.equal(f.sent.length, beforeRefusal + 2);
	const failedRow = f.outbox().find((row) => row.recipient === "second@example.test" && row.status === "pending");
	assert.ok(failedRow);
	assert.match(failedRow.last_error, /provider refused/);
	assert.equal(failedRow.attempts, 1);
	assert.ok(failedRow.next_attempt_at > Math.floor(Date.now() / 1000), "definite temporary failure backs off instead of retrying at once");
	assert.equal(f.sent.every((entry) => entry.discardFailedCopy === "always"), true);
	globalThis.__schedFail = null;
	// Not due yet: the job leaves it pending; once the backoff elapsed, it sends once.
	assert.equal((await app.deliverPendingOutbox(f.env, new Date())).delivered, 0);
	const retryRefused = await app.deliverPendingOutbox(f.env, new Date((failedRow.next_attempt_at + 1) * 1000));
	assert.equal(retryRefused.delivered, 1);
	assert.equal(f.outbox().find((row) => row.id === failedRow.id).status, "sent");
});

test("non-origin answers send one REPLY to the stored organizer with exact MIME and sequence, or refuse without one", async (t) => {
	const f = await fixture(t);
	const receivedFor = (id) => state({
		id, uid: "received-uid@example.test", organizer: "organizer@example.test", eventSequence: 0, inviteSequence: 5,
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify(["organizer@example.test", "owner@example.test"]), responseStatus: "needs-action", mailboxId: "mb1",
	});
	const acceptedFor = (id) => state({
		...receivedFor(id), responseStatus: "accepted",
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test", { participationStatus: "accepted" }) },
	});
	const baseReceived = receivedFor("inv_reply");
	// Seed the original invitation message so the reply carries In-Reply-To/References.
	f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, thread_id, created_at) VALUES ('msg-inv', 'u1', 'mb1', 'inbound', '<invite-1@example.test>', 'organizer@example.test', 'owner@example.test', 'Invitation: Design review', 'received', 1, 'thr-1', 1)").run();
	const { plan, result } = await planAndCommit(f, {
		changes: [{ action: "update", eventId: "inv_reply", before: { ...baseReceived, inviteMessageId: "msg-inv" }, after: { ...acceptedFor("inv_reply"), inviteMessageId: "msg-inv" } }],
	});
	assert.equal(plan.messageCount, 1);
	assert.equal(plan.sequences.inv_reply, 0);
	assert.deepEqual(result.delivered, ["organizer@example.test"]);
	assert.equal(f.sent.length, 1);
	const sent = f.sent[0];
	assert.equal(sent.from, "owner@example.test");
	assert.deepEqual(sent.to, ["organizer@example.test"]);
	assert.equal(sent.subject, "Accepted: Design review");
	assert.equal(sent.text, "owner@example.test accepted: Design review");
	assert.equal(sent.inReplyTo, "<invite-1@example.test>");
	assert.deepEqual(sent.references, ["<invite-1@example.test>"]);
	assert.equal(sent.attachments[0].type, "text/calendar; method=REPLY; charset=utf-8");
	const replyIcs = icsText(sent);
	assert.match(replyIcs, /\r\nMETHOD:REPLY\r\n/);
	assert.match(replyIcs, /\r\nUID:received-uid@example\.test\r\n/);
	assert.match(replyIcs, /\r\nSEQUENCE:5\r\n/);
	assert.match(replyIcs, /\r\nORGANIZER:mailto:organizer@example\.test\r\n/);
	assert.match(replyIcs, /\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:owner@example\.test\r\n/);
	assert.doesNotMatch(replyIcs, /@mailflare/);
	const mime = app.buildMime({
		from: sent.from,
		to: sent.to,
		subject: sent.subject,
		text: sent.text,
		attachments: sent.attachments.map((file) => ({ ...file, disposition: "attachment" })),
	}, sent.messageId ?? "<reply@example.test>");
	assert.match(mime, /Content-Type: multipart\/mixed; boundary=/);
	assert.match(mime, /Content-Type: multipart\/alternative; boundary=/);
	assert.match(mime, /Content-Type: text\/calendar; method=REPLY; charset=utf-8/);

	// Destroying an answered received event sends a declined REPLY; needs-action sends nothing.
	const declineSent = f.sent.length;
	const acceptedDecline = acceptedFor("inv_decline");
	await planAndCommit(f, { changes: [{ action: "destroy", eventId: "inv_decline", before: { ...acceptedDecline, inviteSequence: 5 }, after: null }] });
	assert.equal(f.sent.length, declineSent + 1);
	assert.equal(f.sent.at(-1).subject, "Declined: Design review");
	assert.match(icsText(f.sent.at(-1)), /ATTENDEE;PARTSTAT=DECLINED:mailto:owner@example\.test/);
	const noneBefore = f.sent.length;
	await planAndCommit(f, { changes: [{ action: "destroy", eventId: "inv_none", before: { ...receivedFor("inv_none"), responseStatus: "needs-action" }, after: null }] });
	assert.equal(f.sent.length, noneBefore);

	// Missing/invalid ORGANIZER refuses the object with noSupportedScheduleMethods and no mail.
	const noOrganizer = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "update", eventId: "inv_2", before: { ...receivedFor("inv_2"), organizer: null }, after: { ...acceptedFor("inv_2"), organizer: null } }],
	});
	assert.equal(noOrganizer.ok, false);
	assert.equal(noOrganizer.setError.type, "noSupportedScheduleMethods");
	assert.equal(f.sent.length, noneBefore);
});

test("JMAP iCloud answers use Apple's endpoint, never mail, and keep the token out of outbox rows and errors", async (t) => {
	const f = await fixture(t);
	const requestIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 26//EN", "METHOD:REQUEST", "BEGIN:VEVENT",
		`UID:${ICLOUD_UID}`, "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:2", "SUMMARY:Design review",
		`ORGANIZER;CN=Apple Calendar:mailto:${ICLOUD_ORGANIZER}`, "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
	const bytes = new TextEncoder().encode(requestIcs);
	await f.env.BUCKET.put("attachments/msg-cloud/invite.ics", bytes);
	f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, html_body, spam_signals, thread_id, created_at) VALUES ('msg-cloud', 'u1', 'mb1', 'inbound', '<cloud-1@email.apple.com>', 'noreply@email.apple.com', 'owner@example.test', 'Invitation: Design review', 'received', 1, ?, ?, 'thr-cloud', 1)")
		.run(`<a href="${ICLOUD_LINK.replaceAll("&", "&amp;")}">Accept</a>`, JSON.stringify([{ id: "dmarc_passed" }]));
	f.sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('att-cloud', 'msg-cloud', 'invite.ics', 'text/calendar', ?, 'attachment', 'attachments/msg-cloud/invite.ics', 1)").run(bytes.byteLength);
	const received = state({
		id: "inv_cloud", uid: ICLOUD_UID, title: "Design review", description: "", location: "", organizer: ICLOUD_ORGANIZER,
		eventSequence: 0, inviteSequence: 2, inviteMessageId: "msg-cloud", responseStatus: "needs-action",
		participants: { p1: participant(ICLOUD_ORGANIZER, { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify([ICLOUD_ORGANIZER, "owner@example.test"]),
	});
	const accepted = state({
		...received, responseStatus: "accepted",
		participants: { p1: participant(ICLOUD_ORGANIZER, { isOwner: true, role: "chair" }), p2: participant("owner@example.test", { participationStatus: "accepted" }) },
	});
	// Without sendSchedulingMessages nothing happens at all.
	const fetchCalls = [];
	globalThis.fetch = async (url, init) => {
		fetchCalls.push({ url: String(url), init });
		if (init.method === "POST") return new Response(null, { status: 200 });
		return new Response(JSON.stringify({ Event: { Invitee: { isMe: true, inviteeStatus: "ACCEPTED" } } }), { status: 200 });
	};
	const noSend = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: false, changes: [{ action: "update", eventId: "inv_cloud", before: received, after: accepted }] });
	assert.equal(noSend.ok, true);
	assert.equal(noSend.messageCount, 0);
	assert.equal(fetchCalls.length, 0);
	assert.equal(f.outbox().length, 0);

	const logs = [];
	t.mock.method(console, "error", (...args) => { logs.push(args.map(String).join(" ")); });
	const { plan, result } = await planAndCommit(f, {
		locale: "de",
		changes: [{ action: "update", eventId: "inv_cloud", before: received, after: accepted }],
	});
	assert.equal(plan.messageCount, 1);
	assert.equal(f.sent.length, 0, "no REPLY mail for an iCloud organizer");
	assert.equal(fetchCalls.length, 2);
	assert.equal(fetchCalls[0].url, `https://${ICLOUD_PARTITION}-calendarws.icloud.com/ca/invitereply/${ICLOUD_TOKEN}?usertz=Europe%2FBerlin&lang=de-de`);
	assert.equal(fetchCalls[0].init.method, "POST");
	assert.equal(fetchCalls[1].init.method, "GET");
	assert.deepEqual(result.delivered, ["[masked]@imip.me.com"]);
	assert.equal(f.outbox().some((row) => JSON.stringify(row).includes(ICLOUD_TOKEN)), false, "outbox rows never carry the token");
	assert.equal(JSON.stringify(result).includes(ICLOUD_TOKEN), false);
	assert.equal(logs.join("\n").includes(ICLOUD_TOKEN), false);

	// An unconfirmed iCloud answer keeps its event change, reports no mail fallback and never leaks the token.
	const failBefore = f.outbox().length;
	globalThis.fetch = async () => new Response(null, { status: 421 });
	const unconfirmedPlan = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "update", eventId: "inv_cloud_fail", before: accepted, after: { ...accepted, responseStatus: "declined", participants: { p1: received.participants.p1, p2: participant("owner@example.test", { participationStatus: "declined" }) } } }],
	});
	assert.equal(unconfirmedPlan.ok, true);
	await app.getDb(f.env).batch(unconfirmedPlan.statements);
	const unconfirmed = await app.deliverScheduling(f.env, unconfirmedPlan.planId);
	assert.equal(f.sent.length, 0);
	assert.equal(unconfirmed.failed.length, 0);
	assert.equal(unconfirmed.unconfirmed.length, 1);
	assert.equal(JSON.stringify(unconfirmed).includes(ICLOUD_TOKEN), false);
	assert.equal(logs.join("\n").includes(ICLOUD_TOKEN), false);
	assert.equal(f.outbox().some((row) => JSON.stringify(row).includes(ICLOUD_TOKEN)), false);
	assert.equal(f.outbox().length, failBefore + 1);
});

test("web routes on the migrated schema use the outbox for create, update, cancellation, split and occurrence move", async (t) => {
	const f = await fixture(t);
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Review", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", repeat: "weekly", repeatUntil: "2030-12-31T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com", "owner@example.test"], timeZone: "Europe/Berlin" }),
	}));
	const created = await post.json();
	assert.equal(post.status, 200, JSON.stringify(created));
	const id = created.event.id;
	assert.equal(f.sent.length, 1, "the owner address is never mailed");
	assert.equal(f.sent[0].to, "guest@example.com");
	assert.equal(f.sent[0].subject, "Invitation: Review");
	const row = f.event(id);
	assert.equal(row.uid, `${id}@mailflare`);
	assert.equal(row.event_sequence, 0);
	assert.equal(f.outbox().filter((entry) => entry.event_id === id && entry.status === "sent").length, 1);

	const patch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Review 2", startsAt: "2030-11-02T11:00:00.000Z", endsAt: "2030-11-02T12:00:00.000Z", repeat: "weekly", repeatUntil: "2030-12-31T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}), { params: Promise.resolve({ eventId: id }) });
	assert.equal(patch.status, 200, await patch.text());
	assert.equal(f.sent.length, 2);
	assert.equal(f.sent[1].subject, "Updated invitation: Review 2");
	assert.match(icsText(f.sent[1]), /\r\nSEQUENCE:1\r\n/);
	assert.equal(f.event(id).event_sequence, 1);

	// Split: truncation + fork mail.
	const splitPatch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Review split", startsAt: "2030-11-16T09:00:00.000Z", endsAt: "2030-11-16T10:00:00.000Z", repeat: "weekly", repeatUntil: "2030-12-31T10:00:00.000Z", effectiveFrom: "2030-11-16T09:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}), { params: Promise.resolve({ eventId: id }) });
	assert.equal(splitPatch.status, 200, await splitPatch.text());
	assert.equal(f.sent.length, 4);
	assert.equal(f.sent[2].subject, "Updated invitation: Review 2");
	assert.equal(f.sent[3].subject, "Invitation: Review split");
	assert.match(icsText(f.sent[2]), /\r\nUID:(\S+@mailflare)\r\n/);
	assert.match(icsText(f.sent[3]), /\r\nUID:(\S+@mailflare)\r\n/);
	assert.notEqual(icsText(f.sent[2]).match(/UID:(\S+)/)[1], icsText(f.sent[3]).match(/UID:(\S+)/)[1]);

	// Move one occurrence to the past: two updated-invitation mails as before (one-off + adjusted series).
	const repeating = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Standup", startsAt: "2030-11-03T09:00:00.000Z", endsAt: "2030-11-03T09:30:00.000Z", repeat: "weekly", repeatUntil: "2030-12-01T09:30:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}));
	const repeatingBody = await repeating.json();
	assert.equal(repeating.status, 200, JSON.stringify(repeatingBody));
	const repeatId = repeatingBody.event.id;
	const beforeMove = f.sent.length;
	const moved = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${repeatId}@${Date.parse("2030-11-10T09:00:00Z")}`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Standup moved", startsAt: "2020-01-01T09:00:00.000Z", endsAt: "2020-01-01T09:30:00.000Z", repeat: "weekly", moveOccurrenceToPast: true, mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}), { params: Promise.resolve({ eventId: `${repeatId}@${Date.parse("2030-11-10T09:00:00Z")}` }) });
	assert.equal(moved.status, 200, await moved.text());
	assert.equal(f.sent.length, beforeMove + 2, "moved one-off + adjusted series, as before");
	assert.match(icsText(f.sent.at(-2)), /UID:(\S+@mailflare)/);
	assert.match(icsText(f.sent.at(-1)), /EXDATE:20301110T090000Z/);

	const del = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${repeatId}`, {
		method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: repeatId }) });
	assert.equal(del.status, 200, await del.text());
	assert.equal(f.sent.at(-1).subject, "Cancelled: Standup");
});

test("mailbox-scoped scheduling refuses other mailboxes in planning and delivery", async (t) => {
	const f = await fixture(t);
	const otherMailbox = state({ id: "evt_scope", uid: "evt_scope@mailflare", mailboxId: "mb2" });
	const refused = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true, allowedMailboxIds: ["mb1"],
		changes: [{ action: "create", eventId: "evt_scope", before: null, after: otherMailbox }],
	});
	assert.equal(refused.ok, false);
	assert.equal(refused.setError.type, "forbidden");
	assert.equal(f.outbox().length, 0);
	assert.equal(f.sent.length, 0);

	// Defense in depth: even a plan built without the scope cannot deliver from a disallowed mailbox.
	const unscoped = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "create", eventId: "evt_scope", before: null, after: otherMailbox }],
	});
	assert.equal(unscoped.ok, true);
	await app.getDb(f.env).batch(unscoped.statements);
	const blocked = await app.deliverScheduling(f.env, unscoped.planId, { allowedMailboxIds: ["mb1"] });
	assert.equal(f.sent.length, 0);
	assert.equal(blocked.delivered.length, 0);
	assert.equal(blocked.failed.length, 1);
	assert.match(blocked.failed[0].error, /not allowed/);
	const row = f.outbox().find((entry) => entry.event_id === "evt_scope");
	assert.equal(row.status, "pending", "a scoped refusal never permanently deletes or skips the owner's row");
	assert.equal(row.last_error, null);
	// Retries honor the same scope; the owner's unscoped job can still deliver it later.
	const scopedRetry = await app.deliverPendingOutbox(f.env, new Date(), { allowedMailboxIds: ["mb1"] });
	assert.equal(scopedRetry.delivered, 0);
	assert.equal(f.sent.length, 0);
	assert.equal(f.outbox().find((entry) => entry.event_id === "evt_scope").status, "pending");
	assert.equal((await app.deliverPendingOutbox(f.env)).delivered, 1);
	assert.equal(f.sent.length, 1);

	// The allowed mailbox still delivers.
	const allowedEvent = state({ id: "evt_scope_ok", uid: "evt_scope_ok@mailflare", mailboxId: "mb1" });
	const allowed = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true, allowedMailboxIds: ["mb1"],
		changes: [{ action: "create", eventId: "evt_scope_ok", before: null, after: allowedEvent }],
	});
	assert.equal(allowed.ok, true);
	await app.getDb(f.env).batch(allowed.statements);
	const delivered = await app.deliverScheduling(f.env, allowed.planId, { allowedMailboxIds: ["mb1"] });
	assert.deepEqual(delivered.delivered, ["guest@example.test"]);
	assert.equal(f.sent.length, 2);
});

test("old schema fallback still delivers invitations and cancellations without the outbox table", async (t) => {
	const f = await fixture(t, { migrated: false });
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Legacy", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}));
	const created = await post.json();
	assert.equal(post.status, 200, JSON.stringify(created));
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].subject, "Invitation: Legacy");
	const del = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${created.event.id}`, {
		method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: created.event.id }) });
	assert.equal(del.status, 200, await del.text());
	assert.equal(f.sent.length, 2);
	assert.equal(f.sent[1].subject, "Cancelled: Legacy");
	assert.match(icsText(f.sent[1]), /\r\nMETHOD:CANCEL\r\n/);
});

test("outbox rows are facts: newer pending states supersede older ones and changed replies replace the old answer", async (t) => {
	const f = await fixture(t);
	const before = state({ id: "evt_super", uid: "evt_super@mailflare" });
	const first = await planOnly(f, { changes: [{ action: "create", eventId: "evt_super", before: null, after: before }] });
	assert.equal(first.messageCount, 1);
	assert.equal(f.outbox().filter((row) => row.event_id === "evt_super" && row.status === "pending").length, 1);

	const updated = state({ ...before, title: "Latest state" });
	const second = await planOnly(f, { changes: [{ action: "update", eventId: "evt_super", before, after: { ...updated, eventSequence: 0 } }] });
	assert.equal(second.sequences.evt_super, 1);
	const pending = f.outbox().filter((row) => row.event_id === "evt_super" && row.status === "pending");
	assert.equal(pending.length, 1, "the older pending REQUEST is replaced, not sent alongside the newer state");
	assert.equal(f.sqlite.prepare("SELECT subject FROM calendar_itip_outbox_content WHERE id = ?").get(pending[0].content_id).subject, "Updated invitation: Latest state");
	assert.equal((await app.deliverPendingOutbox(f.env)).delivered, 1);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].subject, "Updated invitation: Latest state");

	// A pending REQUEST followed by a CANCEL sends only the cancellation.
	const created = state({ id: "evt_cancel_late", uid: "evt_cancel_late@mailflare" });
	await planOnly(f, { changes: [{ action: "create", eventId: "evt_cancel_late", before: null, after: created }] });
	await planOnly(f, { changes: [{ action: "destroy", eventId: "evt_cancel_late", before: created, after: null }] });
	const cancelledPending = f.outbox().filter((row) => row.event_id === "evt_cancel_late" && row.status === "pending");
	assert.equal(cancelledPending.length, 1);
	assert.equal(cancelledPending[0].method, "CANCEL");
	assert.equal((await app.deliverPendingOutbox(f.env)).delivered, 1);
	assert.equal(f.sent.length, 2);
	assert.equal(f.sent[1].subject, "Cancelled: Design review");

	// Received invitation: accepted then declined while the first reply is still pending sends only Declined.
	const received = (id) => state({
		id, uid: "received-uid@example.test", organizer: "organizer@example.test", eventSequence: 0, inviteSequence: 5,
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify(["organizer@example.test", "owner@example.test"]), responseStatus: "needs-action", mailboxId: "mb1",
	});
	const accepted = (id) => state({
		...received(id), responseStatus: "accepted",
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test", { participationStatus: "accepted" }) },
	});
	const declined = (id) => state({
		...received(id), responseStatus: "declined",
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test", { participationStatus: "declined" }) },
	});
	await planOnly(f, { changes: [{ action: "update", eventId: "inv_yes_no", before: received("inv_yes_no"), after: accepted("inv_yes_no") }] });
	await planOnly(f, { changes: [{ action: "update", eventId: "inv_yes_no", before: accepted("inv_yes_no"), after: declined("inv_yes_no") }] });
	const replyRows = f.outbox().filter((row) => row.event_id === "inv_yes_no" && row.status === "pending");
	assert.equal(replyRows.length, 1, "yes then no replaces the first answer");
	assert.equal(replyRows[0].method, "REPLY");
	assert.match(f.sqlite.prepare("SELECT ics_body FROM calendar_itip_outbox_content WHERE id = ?").get(replyRows[0].content_id).ics_body, /PARTSTAT=DECLINED/);
	assert.equal((await app.deliverPendingOutbox(f.env)).delivered, 1);
	assert.equal(f.sent.length, 3);
	assert.equal(f.sent.at(-1).subject, "Declined: Design review");
});

test("pending rows expire after 48h, finished rows purge after 7 days with addresses and ICS, and the retry index exists", async (t) => {
	const f = await fixture(t);
	const index = f.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'calendar_itip_outbox_pending_idx'").get();
	assert.ok(index?.sql);
	assert.match(index.sql, /status/);
	assert.match(index.sql, /next_attempt_at/);

	const old = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true, now: new Date(Date.now() - 49 * 3_600_000),
		changes: [{ action: "create", eventId: "evt_old", before: null, after: state({ id: "evt_old", uid: "evt_old@mailflare" }) }],
	});
	assert.equal(old.ok, true);
	await app.getDb(f.env).batch(old.statements);
	const expiredJob = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(expiredJob.expired, 1);
	assert.equal(f.sent.length, 0);
	assert.equal(f.outbox().find((row) => row.event_id === "evt_old").status, "expired");

	await planAndCommit(f, { changes: [{ action: "create", eventId: "evt_fresh", before: null, after: state({ id: "evt_fresh", uid: "evt_fresh@mailflare" }) }] });
	assert.equal(f.sent.length, 1);
	const purged = await app.deliverPendingOutbox(f.env, new Date(Date.now() + 8 * 24 * 3_600_000));
	assert.equal(purged.purged, 2);
	assert.equal(f.outbox().length, 0, "finished rows are deleted with their addresses and ICS");
});

test("definite temporary failures back off over about 24h, become refused and are reported when replanned", async (t) => {
	const f = await fixture(t);
	globalThis.__schedFail = () => true;
	const event = state({ id: "evt_backoff", uid: "evt_backoff@mailflare" });
	const first = await planAndCommit(f, { changes: [{ action: "create", eventId: "evt_backoff", before: null, after: event }] });
	assert.deepEqual(first.result.failed.map((entry) => entry.recipient), ["guest@example.test"]);
	let row = f.outbox().find((entry) => entry.event_id === "evt_backoff");
	assert.equal(row.status, "pending");
	assert.equal(row.attempts, 1);
	assert.match(row.last_error, /provider refused/);
	assert.equal(f.sent.every((entry) => entry.discardFailedCopy === "always"), true);
	const firstAttempt = Date.now();
	let previousNext = 0;
	let lastStep = null;
	for (let round = 0; round < 10 && row.status === "pending"; round++) {
		assert.ok(row.next_attempt_at > previousNext, "each retry backs off further");
		previousNext = row.next_attempt_at;
		const step = new Date((row.next_attempt_at + 1) * 1000);
		lastStep = step;
		const job = await app.deliverPendingOutbox(f.env, step);
		assert.equal(job.delivered, 0);
		row = f.outbox().find((entry) => entry.event_id === "evt_backoff");
	}
	assert.equal(row.status, "refused", "temporary failures become definite final after about 24h");
	assert.equal(row.attempts, 7);
	assert.ok(lastStep.getTime() - firstAttempt >= 20 * 3_600_000, "retries span about 24h, not minutes");
	assert.ok(lastStep.getTime() - firstAttempt <= 25 * 3_600_000);
	const attemptsAtFinal = f.sent.length;
	globalThis.__schedFail = null;
	const after = await app.deliverPendingOutbox(f.env, new Date(lastStep.getTime() + 3_600_000));
	assert.equal(after.delivered, 0);
	assert.equal(f.sent.length, attemptsAtFinal, "refused rows are never sent automatically again");
	const replan = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "create", eventId: "evt_backoff", before: null, after: event }],
	});
	assert.equal(replan.ok, true);
	await app.getDb(f.env).batch(replan.statements);
	const redelivered = await app.deliverScheduling(f.env, replan.planId);
	assert.deepEqual(redelivered.failed.map((entry) => entry.recipient), ["guest@example.test"], "an exhausted row is reported so a video hold is not released");
});

test("an unclear handover becomes unknown and is never resent; a crashed worker's stale claim is unknown too", async (t) => {
	const f = await fixture(t);
	globalThis.__schedFail = () => { throw new Error("request timed out"); };
	const timed = await planAndCommit(f, {
		changes: [{ action: "create", eventId: "evt_timeout", before: null, after: state({ id: "evt_timeout", uid: "evt_timeout@mailflare" }) }],
	});
	assert.deepEqual(timed.result.failed.map((entry) => entry.recipient), ["guest@example.test"]);
	let row = f.outbox().find((entry) => entry.event_id === "evt_timeout");
	assert.equal(row.status, "unknown");
	assert.equal(row.attempts, 1);
	const afterTimeout = f.sent.length;
	globalThis.__schedFail = null;
	assert.equal((await app.deliverPendingOutbox(f.env, new Date(Date.now() + 3_600_000))).delivered, 0);
	assert.equal(f.sent.length, afterTimeout);
	assert.equal(f.outbox().find((entry) => entry.id === row.id).status, "unknown");

	// Crash after the provider took the mail, before the row was marked: an expired sending lease is unknown.
	const crashPlan = await planOnly(f, {
		changes: [{ action: "create", eventId: "evt_crash_handover", before: null, after: state({ id: "evt_crash_handover", uid: "evt_crash_handover@mailflare" }) }],
	});
	const crashRow = f.outbox().find((entry) => entry.event_id === "evt_crash_handover");
	assert.ok(crashPlan.messageCount >= 1);
	assert.ok(app.CLAIM_LEASE_MS >= 15 * 60_000, "lease is longer than the longest delivery");
	const staleSeconds = Math.floor((Date.now() - app.CLAIM_LEASE_MS - 60_000) / 1000);
	f.sqlite.prepare("UPDATE calendar_itip_outbox SET status = 'sending', attempts = 1, claimed_at = ?, updated_at = ? WHERE id = ?").run(staleSeconds, staleSeconds, crashRow.id);
	const beforeRecovery = f.sent.length;
	const recovered = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(recovered.delivered, 0);
	assert.equal(recovered.unknown, 1);
	assert.equal(f.sent.length, beforeRecovery, "a stale sending row is never sent again automatically");
	assert.equal(f.outbox().find((entry) => entry.id === crashRow.id).status, "unknown");
	assert.match(f.outbox().find((entry) => entry.id === crashRow.id).last_error, /worker stopped|could not be confirmed/);
	const later = await app.deliverPendingOutbox(f.env, new Date(Date.now() + 3_600_000));
	assert.equal(later.delivered, 0);
	assert.equal(f.sent.length, beforeRecovery);
});

test("each claim and mark uses fresh time, not the cron run start; parallel job runs send each row once", async (t) => {
	const f = await fixture(t);
	await planOnly(f, { changes: [{ action: "create", eventId: "evt_slow_cron", before: null, after: state({ id: "evt_slow_cron", uid: "evt_slow_cron@mailflare" }) }] });
	const started = Date.now();
	const oldRunStart = new Date(started - 10 * 60_000);
	const job = await app.deliverPendingOutbox(f.env, oldRunStart);
	assert.equal(job.delivered, 1);
	const row = f.outbox().find((entry) => entry.event_id === "evt_slow_cron");
	assert.equal(row.status, "sent");
	assert.ok(row.sent_at * 1000 >= started - 2000, "claim/sent time is fresh, not the run start");
	assert.ok(row.updated_at * 1000 >= started - 2000);

	await planOnly(f, { changes: [
		{ action: "create", eventId: "evt_par_1", before: null, after: state({ id: "evt_par_1", uid: "evt_par_1@mailflare", participants: { p1: owner(), p2: participant("one@example.test") } }) },
		{ action: "create", eventId: "evt_par_2", before: null, after: state({ id: "evt_par_2", uid: "evt_par_2@mailflare", participants: { p1: owner(), p2: participant("two@example.test") } }) },
	] });
	const beforeParallel = f.sent.length;
	await Promise.all([app.deliverPendingOutbox(f.env), app.deliverPendingOutbox(f.env)]);
	assert.equal(f.sent.length, beforeParallel + 2);
	assert.deepEqual(f.sent.slice(beforeParallel).map((entry) => entry.to).sort(), ["one@example.test", "two@example.test"]);
});

test("plans stay in memory after 0001, 0002, 0003 and a failed 0004 until 0004 is complete", async (t) => {
	const f = await fixture(t, { migrated: false });
	const stateFor = (index) => state({ id: `evt_partial_${index}`, uid: `evt_partial_${index}@mailflare`, title: `Partial ${index}` });
	const deliverAt = async (index) => {
		const event = stateFor(index);
		const plan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, changes: [{ action: "create", eventId: event.id, before: null, after: event }] });
		assert.equal(plan.ok, true);
		assert.equal(plan.statements.length, 0, `no outbox statements before 0004 is complete (state ${index})`);
		await app.getDb(f.env).batch(plan.statements);
		const delivered = await app.deliverScheduling(f.env, plan.planId);
		assert.deepEqual(delivered.delivered, ["guest@example.test"]);
		assert.equal(f.outbox().filter((row) => row.event_id === event.id).length, 0, `in-memory delivery leaves no row (state ${index})`);
	};
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages"]) {
		for (const statement of appMigration(name)) f.sqlite.exec(statement);
		await deliverAt(f.sent.length + 1);
	}
	// A 0004 run that failed after adding the outbox columns but before creating the shared content table.
	const statements0004 = appMigration("0004_calendar_itip_outbox");
	const failedAt = statements0004.findIndex((statement) => statement.includes("CREATE TABLE"));
	assert.ok(failedAt > 0);
	for (const statement of statements0004.slice(0, failedAt)) f.sqlite.exec(statement);
	await deliverAt(f.sent.length + 1);
	assert.equal(f.sent.length, 4);
});

test("REPLY and CANCEL notices still go out after their event row is deleted", async (t) => {
	const f = await fixture(t);
	const accepted = state({
		id: "inv_destroy_reply", uid: "received-reply-uid@example.test", title: "Design review", description: "", location: "",
		organizer: "organizer@example.test",
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test", { participationStatus: "accepted" }) },
		attendees: JSON.stringify(["organizer@example.test", "owner@example.test"]),
		responseStatus: "accepted", inviteSequence: 5, eventSequence: 0, mailboxId: "mb1",
	});
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_interval, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, response_status, invite_message_id, invite_sender, invite_sequence, uid, organizer, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES ('inv_destroy_reply', 'u1', 'mb1', 'Design review', '', '', '["organizer@example.test","owner@example.test"]', 'blue', 'none', '[]', 1, '[]', 'Europe/Berlin', 1893456000, 1893459600, 0, 'accepted', NULL, 'noreply@example.test', 5, 'received-reply-uid@example.test', 'organizer@example.test', ?, 0, 0, 1, 1)`)
		.run(buildParticipantsForTest([participant("organizer@example.test", { isOwner: true, role: "chair" }), participant("owner@example.test", { participationStatus: "accepted" })]));
	const replyPlan = await planOnly(f, { changes: [{ action: "destroy", eventId: "inv_destroy_reply", before: accepted, after: null }] });
	const replyRow = f.outbox().find((row) => row.event_id === "inv_destroy_reply");
	assert.equal(replyRow.method, "REPLY");
	f.sqlite.prepare("DELETE FROM calendar_events WHERE id = 'inv_destroy_reply'").run();
	const replyJob = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(replyJob.delivered, 1, "a declined REPLY goes out after the received event row is gone");
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].subject, "Declined: Design review");
	assert.match(icsText(f.sent[0]), /ATTENDEE;PARTSTAT=DECLINED:mailto:owner@example\.test/);
	assert.ok(replyPlan.messageCount >= 1);

	// Web delete still sends CANCEL after the event row is gone.
	const created = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Delete me", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
	}));
	assert.equal(created.status, 200, await created.clone().text());
	const webId = (await created.json()).event.id;
	const sentBeforeDelete = f.sent.length;
	const removed = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${webId}`, { method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }) }), { params: Promise.resolve({ eventId: webId }) });
	assert.equal(removed.status, 200, await removed.clone().text());
	assert.equal(f.event(webId), undefined);
	assert.equal(f.sent.length, sentBeforeDelete + 1);
	assert.match(icsText(f.sent.at(-1)), /\r\nMETHOD:CANCEL\r\n/);
});

test("pending rows for a deleted event are never sent unless they are CANCEL", async (t) => {
	const f = await fixture(t);
	const vanished = state({ id: "evt_vanished", uid: "evt_vanished@mailflare", title: "Vanished" });
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_interval, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, uid, organizer, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES ('evt_vanished', 'u1', 'mb1', 'Vanished', '', '', '["guest@example.test"]', 'blue', 'none', '[]', 1, '[]', 'UTC', 1893456000, 1893459600, 0, 'evt_vanished@mailflare', 'owner@example.test', ?, 0, 0, 1, 1)`).run(buildParticipantsForTest([owner(), participant("guest@example.test")]));
	const pendingPlan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, changes: [{ action: "create", eventId: "evt_vanished", before: null, after: vanished }] });
	assert.equal(pendingPlan.ok, true);
	await app.getDb(f.env).batch(pendingPlan.statements);
	assert.equal(f.outbox().filter((row) => row.event_id === "evt_vanished" && row.status === "pending").length, 1);
	f.sqlite.prepare("DELETE FROM calendar_events WHERE id = 'evt_vanished'").run();
	const sentBefore = f.sent.length;
	const job = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(f.sent.length, sentBefore, "a REQUEST for a deleted event is not sent");
	assert.equal(job.expired, 1);
	assert.equal(f.outbox().find((row) => row.event_id === "evt_vanished").status, "expired");
	// A pending CANCEL for a deleted event is still allowed and sendable.
	const cancelled = state({ id: "evt_cancel_missing", uid: "evt_cancel_missing@mailflare", title: "Cancel missing" });
	const cancelPlan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, changes: [{ action: "destroy", eventId: "evt_cancel_missing", before: cancelled, after: null }] });
	assert.equal(cancelPlan.ok, true);
	await app.getDb(f.env).batch(cancelPlan.statements);
	const cancelJob = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(cancelJob.delivered, 1);
	assert.equal(f.sent.length, sentBefore + 1);
});

test("a plan made before the migration still delivers after the migration is applied", async (t) => {
	const f = await fixture(t, { migrated: false });
	const plan = await app.planScheduling({
		userId: "u1", env: f.env, sendSchedulingMessages: true,
		changes: [{ action: "create", eventId: "evt_pre_migration", before: null, after: state({ id: "evt_pre_migration", uid: "evt_pre_migration@mailflare" }) }],
	});
	assert.equal(plan.ok, true);
	assert.equal(plan.statements.length, 0);
	assert.equal(plan.messageCount, 1);
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox"]) {
		for (const statement of appMigration(name)) f.sqlite.exec(statement);
	}
	const delivered = await app.deliverScheduling(f.env, plan.planId);
	assert.deepEqual(delivered.delivered, ["guest@example.test"]);
	assert.equal(f.sent.length, 1);
});

test("iCloud token never appears in any database table or log (20-character scan)", async (t) => {
	const f = await fixture(t);
	const rawMime = `From: noreply@email.apple.com\r\nTo: owner@example.test\r\nSubject: Invitation: Design review\r\n\r\n<a href="${ICLOUD_LINK.replaceAll("&", "&amp;")}">Accept</a>`;
	await f.env.BUCKET.put("inbound/cloud-clean.eml", new TextEncoder().encode(rawMime));
	const requestIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 26//EN", "METHOD:REQUEST", "BEGIN:VEVENT",
		`UID:${ICLOUD_UID}`, "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:2", "SUMMARY:Design review",
		`ORGANIZER;CN=Apple Calendar:mailto:${ICLOUD_ORGANIZER}`, "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
	const attachmentBytes = new TextEncoder().encode(requestIcs);
	await f.env.BUCKET.put("attachments/clean/invite.ics", attachmentBytes);
	f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, raw_r2_key, spam_signals, thread_id, created_at) VALUES ('msg-clean', 'u1', 'mb1', 'inbound', '<cloud-clean@email.apple.com>', 'noreply@email.apple.com', 'owner@example.test', 'Invitation: Design review', 'received', 1, 'inbound/cloud-clean.eml', ?, 'thr-clean', 1)")
		.run(JSON.stringify([{ id: "dmarc_passed" }]));
	f.sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('att-clean', 'msg-clean', 'invite.ics', 'text/calendar', ?, 'attachment', 'attachments/clean/invite.ics', 1)").run(attachmentBytes.byteLength);
	const logs = [];
	for (const method of ["error", "warn", "log", "info"]) {
		t.mock.method(console, method, (...args) => {
			logs.push(args.map((arg) => {
				if (typeof arg === "string") return arg;
				try { return JSON.stringify(arg); } catch { return String(arg); }
			}).join(" "));
		});
	}
	globalThis.fetch = async (_url, init) => {
		if (init?.method === "POST") return new Response(null, { status: 200 });
		return new Response(JSON.stringify({ Event: { Invitee: { isMe: true, inviteeStatus: "ACCEPTED" } } }), { status: 200 });
	};
	const received = state({
		id: "inv_cloud_clean", uid: ICLOUD_UID, title: "Design review", description: "", location: "", organizer: ICLOUD_ORGANIZER,
		eventSequence: 0, inviteSequence: 2, inviteMessageId: "msg-clean", responseStatus: "needs-action",
		participants: { p1: participant(ICLOUD_ORGANIZER, { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify([ICLOUD_ORGANIZER, "owner@example.test"]),
	});
	const accepted = state({
		...received, responseStatus: "accepted",
		participants: { p1: participant(ICLOUD_ORGANIZER, { isOwner: true, role: "chair" }), p2: participant("owner@example.test", { participationStatus: "accepted" }) },
	});
	const result = await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cloud_clean", before: received, after: accepted }] });
	assert.deepEqual(result.result.delivered, ["[masked]@imip.me.com"]);
	assert.equal(f.sent.length, 0);
	const windows = [];
	for (let index = 0; index <= ICLOUD_TOKEN.length - 20; index++) windows.push(ICLOUD_TOKEN.slice(index, index + 20));
	const tables = f.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
	let dump = "";
	for (const table of tables) dump += JSON.stringify(f.sqlite.prepare(`SELECT * FROM "${table.name}"`).all());
	assert.equal(windows.some((window) => dump.includes(window)), false, "no 20-character slice of the iCloud token in the database dump");
	assert.equal(logs.some((line) => windows.some((window) => line.includes(window))), false, "no 20-character slice of the iCloud token in logs");
});

test("JMAP occurrence title/location appear in override VEVENTs", async (t) => {
	const f = await fixture(t);
	const before = state({ id: "evt_rep_title", uid: "evt_rep_title@mailflare", repeat: "weekly", repeatUntil: new Date("2030-02-01T10:00:00Z") });
	const occurrence = Date.parse("2030-01-14T10:00:00Z");
	const after = state({
		...before,
		overrides: [{ recurrenceId: new Date(occurrence), startsAt: new Date("2030-01-14T12:00:00Z"), endsAt: new Date("2030-01-14T13:00:00Z"), title: "Moved title", location: "Room 9" }],
	});
	await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_rep_title", before, after }] });
	const ics = unfoldedIcs(f.sent.at(-1));
	const blocks = ics.split("BEGIN:VEVENT").slice(1);
	assert.equal(blocks.length, 2);
	assert.match(blocks[0], /SUMMARY:Design review/);
	assert.match(blocks[1], /RECURRENCE-ID:20300114T100000Z/);
	assert.match(blocks[1], /SUMMARY:Moved title/);
	assert.match(blocks[1], /LOCATION:Room 9/);
});

test("JMAP occurrence exclusion plus guest changes: added guest gets the series invitation, removed guest CANCEL, existing guest occurrence CANCEL", async (t) => {
	const f = await fixture(t);
	const occurrence = Date.parse("2030-01-14T10:00:00Z");
	const before = state({
		id: "evt_occ_guest", uid: "evt_occ_guest@mailflare", repeat: "weekly", repeatUntil: new Date("2030-02-01T10:00:00Z"),
		participants: { p1: owner(), p2: participant("removed@example.test"), p3: participant("staying@example.test") },
		attendees: JSON.stringify(["removed@example.test", "staying@example.test"]),
	});
	const after = state({
		...before,
		excludedOccurrences: [occurrence],
		participants: { p1: owner(), p3: participant("staying@example.test"), p4: participant("added@example.test") },
		attendees: JSON.stringify(["staying@example.test", "added@example.test"]),
	});
	const { plan, result } = await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_occ_guest", before, after }] });
	assert.equal(plan.sequences.evt_occ_guest, 1);
	assert.deepEqual(result.delivered.sort(), ["added@example.test", "removed@example.test", "staying@example.test"]);
	const byRecipient = Object.fromEntries(f.sent.map((mail) => [mail.to, mail]));
	const added = byRecipient["added@example.test"];
	assert.equal(added.subject, "Invitation: Design review");
	assert.match(icsText(added), /\r\nMETHOD:REQUEST\r\n/);
	assert.match(unfoldedIcs(added), /EXDATE:20300114T100000Z/);
	const removed = byRecipient["removed@example.test"];
	assert.equal(removed.subject, "Cancelled: Design review");
	assert.match(icsText(removed), /\r\nMETHOD:CANCEL\r\n/);
	assert.doesNotMatch(unfoldedIcs(removed), /RECURRENCE-ID/);
	const staying = byRecipient["staying@example.test"];
	assert.equal(staying.subject, "Cancelled: Design review");
	assert.match(icsText(staying), /\r\nRECURRENCE-ID:20300114T100000Z/);
});

test("event writes and outbox rows are one batch; a lost sequence race answers 409 and never sends a second mail", async (t) => {
	const f = await fixture(t);
	const beforeEvents = f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n;
	f.sqlite.exec("CREATE TRIGGER block_outbox BEFORE INSERT ON calendar_itip_outbox BEGIN SELECT RAISE(ABORT, 'outbox blocked'); END;");
	await assert.rejects(() => app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Review", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	})), /outbox blocked|constraint/i);
	assert.equal(f.sent.length, 0);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, beforeEvents, "the event insert rolls back with the failed outbox insert");
	assert.equal(f.outbox().length, 0);
	f.sqlite.exec("DROP TRIGGER block_outbox");

	const createdResponse = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Review", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
	}));
	assert.equal(createdResponse.status, 200);
	const created = await createdResponse.json();
	assert.equal(f.sent.length, 1);
	const originalBatch = f.env.DB.batch.bind(f.env.DB);
	let raced = false;
	f.env.DB.batch = async (statements) => {
		if (!raced) {
			raced = true;
			f.sqlite.prepare("UPDATE calendar_events SET event_sequence = 99 WHERE id = ?").run(created.event.id);
		}
		return originalBatch(statements);
	};
	try {
		const stalePatch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${created.event.id}`, {
			method: "PATCH", headers: f.auth,
			body: JSON.stringify({ title: "Stale wrote this", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.com"], timeZone: "Europe/Berlin" }),
		}), { params: Promise.resolve({ eventId: created.event.id }) });
		assert.equal(stalePatch.status, 409, await stalePatch.text());
	} finally {
		f.env.DB.batch = originalBatch;
	}
	assert.equal(f.event(created.event.id).title, "Review");
	assert.equal(f.sent.length, 1, "a lost sequence race never sends a second mail with the same sequence");
	assert.equal(f.outbox().filter((row) => row.event_id === created.event.id && row.status === "pending").length, 0);
});

test("bad addresses are normalised with the planner normaliser, and planner refusals write nothing and answer 422", async (t) => {
	const f = await fixture(t);
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Angle", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["<bob@x.com>"], timeZone: "Europe/Berlin" }),
	}));
	const created = await post.json();
	assert.equal(post.status, 200, JSON.stringify(created));
	assert.deepEqual(JSON.parse(f.event(created.event.id).attendees), ["bob@x.com"]);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].to, "bob@x.com");
	const removed = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${created.event.id}`, {
		method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: created.event.id }) });
	assert.equal(removed.status, 200, await removed.text());
	assert.equal(f.sent.at(-1).to, "bob@x.com");
	assert.match(icsText(f.sent.at(-1)), /\r\nMETHOD:CANCEL\r\n/);

	const participants = JSON.stringify({
		p1: owner(),
		p2: { "@type": "Participant", email: "bad", calendarAddress: "not-an-address", isOwner: false, participationStatus: "needs-action" },
		p3: participant("guest@example.test"),
	});
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_anchor_day, repeat_until, repeat_interval, repeat_weekday, repeat_week, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, reminder_minutes, response_status, invite_message_id, invite_sender, invite_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
		VALUES ('evt_bad_addr', 'u1', 'mb1', 'Keep me', '', '', '["guest@example.test"]', 'blue', 'none', '[]', NULL, NULL, 1, NULL, NULL, '[]', 'UTC', 1893456000, 1893459600, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 'evt_bad_addr@mailflare', 'owner@example.test', ?, 1, 1)`).run(participants);
	const sentBeforeRefusal = f.sent.length;
	const refused = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/evt_bad_addr`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Should not save", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", attendees: ["second@example.test"], mailboxId: "mb1", from: "owner@example.test", timeZone: "Europe/Berlin" }),
	}), { params: Promise.resolve({ eventId: "evt_bad_addr" }) });
	const refusalBody = await refused.json();
	assert.equal(refused.status, 422, JSON.stringify(refusalBody));
	assert.ok(typeof refusalBody.error === "string" && refusalBody.error.length > 0);
	assert.equal(f.event("evt_bad_addr").title, "Keep me");
	assert.equal(f.sent.length, sentBeforeRefusal);
	assert.equal(f.outbox().filter((row) => row.event_id === "evt_bad_addr").length, 0);
});

test("origin edits mail for imported and shared-mailbox events and all later mails keep the sent UID", async (t) => {
	const f = await fixture(t);
	const importedParticipants = buildParticipantsForTest([owner(), participant("guest@example.test")]);
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_anchor_day, repeat_until, repeat_interval, repeat_weekday, repeat_week, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, reminder_minutes, response_status, invite_message_id, invite_sender, invite_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
		VALUES ('ics_imported', 'u1', 'mb1', 'Imported', '', '', '["guest@example.test"]', 'blue', 'none', '[]', NULL, NULL, 1, NULL, NULL, '[]', 'UTC', 1893456000, 1893459600, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 'imported-uid@example.test', 'external@example.test', ?, 1, 1)`).run(importedParticipants);
	const importedEdit = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/ics_imported`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Imported changed", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", attendees: ["guest@example.test"], mailboxId: "mb1", from: "owner@example.test", timeZone: "UTC" }),
	}), { params: Promise.resolve({ eventId: "ics_imported" }) });
	assert.equal(importedEdit.status, 200, await importedEdit.text());
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].subject, "Updated invitation: Imported changed");
	assert.match(icsText(f.sent[0]), /\r\nUID:imported-uid@example\.test\r\n/);
	assert.match(icsText(f.sent[0]), /\r\nORGANIZER:mailto:external@example\.test\r\n/);
	const importedDelete = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/ics_imported`, {
		method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: "ics_imported" }) });
	assert.equal(importedDelete.status, 200, await importedDelete.text());
	assert.equal(f.sent.length, 2);
	assert.match(icsText(f.sent[1]), /\r\nMETHOD:CANCEL\r\n/);
	assert.match(icsText(f.sent[1]), /\r\nUID:imported-uid@example\.test\r\n/);

	// Shared mailbox event owned by a delegate with send permission: organizer is the shared address.
	f.sqlite.exec(`
		INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES ('u2', 'admin@example.test', 'h', 'Admin', 'admin', 1, 'UTC', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb_shared', 'u2', 'd1', 'team', 'shared', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc_team', 'mb_shared', 'u1', 'send_on_behalf', 1);
	`);
	const sharedPost = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Team call", startsAt: "2030-12-02T09:00:00.000Z", endsAt: "2030-12-02T10:00:00.000Z", mailboxId: "mb_shared", from: "team@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
	}));
	const sharedBody = await sharedPost.json();
	assert.equal(sharedPost.status, 200, JSON.stringify(sharedBody));
	assert.equal(f.sent.length, 3, "a shared-mailbox own event keeps mailing as on main");
	assert.equal(f.sent[2].to, "guest@example.test");
	assert.equal(f.sent[2].from, "team@example.test");
	assert.match(icsText(f.sent[2]), /\r\nMETHOD:REQUEST\r\n/);
	assert.match(icsText(f.sent[2]), /\r\nORGANIZER:mailto:team@example\.test\r\n/);
});

test("a UID guests already received stays the UID in later mails even after the stored UID changes", async (t) => {
	const f = await fixture(t);
	const participants = buildParticipantsForTest([owner(), participant("guest@example.test")]);
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_anchor_day, repeat_until, repeat_interval, repeat_weekday, repeat_week, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, reminder_minutes, response_status, invite_message_id, invite_sender, invite_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
		VALUES ('evt_prior_uid', 'u1', 'mb1', 'Prior UID', '', '', '["guest@example.test"]', 'blue', 'none', '[]', NULL, NULL, 1, NULL, NULL, '[]', 'UTC', 1893456000, 1893459600, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 'imported-uid@example.test', 'owner@example.test', ?, 1, 1)`).run(participants);
	f.sqlite.prepare(`INSERT INTO calendar_itip_outbox (id, user_id, event_id, uid, method, recipient, recurrence_id, sequence, mailbox_id, from_address, subject, text_body, ics_body, status, attempts, last_error, created_at, updated_at, sent_at)
		VALUES ('obx_prior_sent', 'u1', 'evt_prior_uid', 'evt_prior_uid@mailflare', 'REQUEST', 'guest@example.test', '', 0, 'mb1', 'owner@example.test', 'Invitation: Prior UID', 'old', 'UID:evt_prior_uid@mailflare', 'sent', 1, NULL, 1, 1, 1)`).run();
	const updated = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/evt_prior_uid`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Prior UID changed", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", attendees: ["guest@example.test"], mailboxId: "mb1", from: "owner@example.test", timeZone: "UTC" }),
	}), { params: Promise.resolve({ eventId: "evt_prior_uid" }) });
	assert.equal(updated.status, 200, await updated.text());
	assert.equal(f.sent.length, 1);
	assert.match(icsText(f.sent[0]), /\r\nUID:evt_prior_uid@mailflare\r\n/);
	assert.doesNotMatch(icsText(f.sent[0]), /\r\nUID:imported-uid@example\.test\r\n/);
	const removed = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/evt_prior_uid`, {
		method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: "evt_prior_uid" }) });
	assert.equal(removed.status, 200, await removed.text());
	assert.equal(f.sent.length, 2);
	assert.match(icsText(f.sent[1]), /\r\nMETHOD:CANCEL\r\n/);
	assert.match(icsText(f.sent[1]), /\r\nUID:evt_prior_uid@mailflare\r\n/);
});

test("web actions send the exact expected mail list (no change silent, added guest only, removed and last guest CANCEL)", async (t) => {
	const f = await fixture(t);
	const body = (overrides = {}) => JSON.stringify({
		title: "Review", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z",
		mailboxId: "mb1", from: "owner@example.test", timeZone: "Europe/Berlin", ...overrides,
	});
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, { method: "POST", headers: f.auth, body: body({ attendees: ["guest.a@example.test"] }) }));
	const created = await post.json();
	assert.equal(post.status, 200, JSON.stringify(created));
	const id = created.event.id;
	assert.deepEqual(f.sent.map((mail) => [mail.to, mail.subject]), [["guest.a@example.test", "Invitation: Review"]]);
	assert.match(icsText(f.sent[0]), /\r\nUID:([^@\r\n]+@mailflare)\r\n/);
	assert.match(icsText(f.sent[0]), /\r\nSEQUENCE:0\r\n/);
	assert.equal(f.sent[0].attachments[0].type, "text/calendar; charset=utf-8");

	const noChange = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, { method: "PATCH", headers: f.auth, body: body({ attendees: ["guest.a@example.test"] }) }), { params: Promise.resolve({ eventId: id }) });
	assert.equal(noChange.status, 200);
	assert.equal(f.sent.length, 1, "no mail without a change");

	const added = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, { method: "PATCH", headers: f.auth, body: body({ attendees: ["guest.a@example.test", "guest.b@example.test"] }) }), { params: Promise.resolve({ eventId: id }) });
	assert.equal(added.status, 200);
	assert.equal(f.sent.length, 2, "only the new guest gets a mail");
	assert.equal(f.sent[1].to, "guest.b@example.test");
	assert.equal(f.sent[1].subject, "Invitation: Review");
	assert.match(icsText(f.sent[1]), /\r\nSEQUENCE:1\r\n/);

	const removed = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, { method: "PATCH", headers: f.auth, body: body({ attendees: ["guest.a@example.test"] }) }), { params: Promise.resolve({ eventId: id }) });
	assert.equal(removed.status, 200);
	assert.equal(f.sent.length, 3, "the removed guest gets a CANCEL");
	assert.equal(f.sent[2].to, "guest.b@example.test");
	assert.equal(f.sent[2].subject, "Cancelled: Review");
	assert.match(icsText(f.sent[2]), /\r\nMETHOD:CANCEL\r\n/);
	assert.match(icsText(f.sent[2]), /\r\nSEQUENCE:2\r\n/);

	const deleted = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${id}`, { method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }) }), { params: Promise.resolve({ eventId: id }) });
	assert.equal(deleted.status, 200);
	assert.equal(f.sent.length, 4);
	assert.deepEqual([f.sent[3].to, f.sent[3].subject], ["guest.a@example.test", "Cancelled: Review"]);
	assert.match(icsText(f.sent[3]), /\r\nSEQUENCE:3\r\n/);

	// Removing the last guest sends that guest a CANCEL.
	const soloPost = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, { method: "POST", headers: f.auth, body: body({ title: "Solo guests", attendees: ["last@example.test"] }) }));
	const solo = await soloPost.json();
	assert.equal(soloPost.status, 200, JSON.stringify(solo));
	assert.equal(f.sent.length, 5);
	const lastRemoved = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${solo.event.id}`, { method: "PATCH", headers: f.auth, body: body({ title: "Solo guests", attendees: [] }) }), { params: Promise.resolve({ eventId: solo.event.id }) });
	assert.equal(lastRemoved.status, 200, await lastRemoved.text());
	assert.equal(f.sent.length, 6, "removing the last guest sends a CANCEL");
	assert.deepEqual([f.sent[5].to, f.sent[5].subject], ["last@example.test", "Cancelled: Solo guests"]);
	assert.match(icsText(f.sent[5]), /\r\nSEQUENCE:1\r\n/);

	// "Delete from date" stays silent.
	const seriesPost = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, { method: "POST", headers: f.auth, body: body({ title: "Series", repeat: "weekly", repeatUntil: "2030-12-31T10:00:00.000Z", attendees: ["series@example.test"] }) }));
	const series = await seriesPost.json();
	assert.equal(seriesPost.status, 200, JSON.stringify(series));
	const sentBeforeTruncate = f.sent.length;
	const truncate = await app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${series.event.id}`, { method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test", effectiveFrom: "2030-11-16T09:00:00.000Z" }) }), { params: Promise.resolve({ eventId: series.event.id }) });
	assert.equal(truncate.status, 200, await truncate.text());
	assert.equal(f.sent.length, sentBeforeTruncate, "delete from date stays silent");
});

test("100 guests: first few sent right away, each invocation stays under 1,000 statements and the job drains the rest", async (t) => {
	const f = await fixture(t);
	const guests = Array.from({ length: 100 }, (_, index) => `guest${index}@example.test`);
	let statements = 0;
	const originalPrepare = f.env.DB.prepare.bind(f.env.DB);
	const originalBatch = f.env.DB.batch.bind(f.env.DB);
	f.env.DB.prepare = (sql) => { statements++; return originalPrepare(sql); };
	f.env.DB.batch = async (items) => { statements += items.length; return originalBatch(items); };
	t.after(() => { f.env.DB.prepare = originalPrepare; f.env.DB.batch = originalBatch; });
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Town hall", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: guests, timeZone: "Europe/Berlin" }),
	}));
	assert.equal(post.status, 200, await post.text());
	assert.ok(statements < 1000, `create invocation used ${statements} statements`);
	assert.equal(f.sent.length, app.IMMEDIATE_DELIVERY_ROWS, "first few are sent right away");
	assert.equal(f.outbox().filter((row) => row.status === "pending").length, 100 - app.IMMEDIATE_DELIVERY_ROWS);
	let runs = 0;
	while (f.outbox().some((row) => row.status === "pending") && runs < 10) {
		statements = 0;
		const job = await app.deliverPendingOutbox(f.env);
		assert.ok(statements < 1000, `job run ${runs} used ${statements} statements`);
		assert.ok(job.delivered <= app.JOB_DELIVERY_ROWS);
		runs++;
	}
	assert.equal(f.sent.length, 100);
	assert.equal(f.outbox().filter((row) => row.status === "sent").length, 100);
	assert.ok(runs <= 6, `drained in ${runs} job runs`);
});

test("video retry sends the exact invitation and an exhausted row keeps the hold instead of releasing it", async (t) => {
	const f = await fixture(t);
	const participants = buildParticipantsForTest([owner(), participant("guest@example.test")]);
	const seedVideo = (id, meetingId, requestId) => {
		f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_anchor_day, repeat_until, repeat_interval, repeat_weekday, repeat_week, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, reminder_minutes, response_status, invite_message_id, invite_sender, invite_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
			VALUES (?, 'u1', 'mb1', 'Video call', '', '', '["guest@example.test"]', 'blue', 'none', '[]', NULL, NULL, 1, NULL, NULL, '[]', 'UTC', 1893456000, 1893459600, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, ?, 'owner@example.test', ?, 1, 1)`).run(id, `${id}@mailflare`, participants);
		f.sqlite.prepare("INSERT INTO meeting_links (id, user_id, event_id, request_id, provider, status, invites_held, starts_at, ends_at, created_at, updated_at) VALUES (?, 'u1', ?, ?, 'jitsi', 'pending', 1, 1893456000, 1893459600, 1, 1)").run(meetingId, id, requestId);
	};
	seedVideo("evt_video_ok", "meet_ok", "req-ok");
	globalThis.__schedMeeting = { eventId: "evt_video_ok", joinUrl: "https://meet.example/room-ok" };
	const okResponse = await app.videoPost(new Request(`${ORIGIN}/api/calendar/events/evt_video_ok/video`, {
		method: "POST", headers: f.auth, body: JSON.stringify({ mailboxId: "mb1", from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: "evt_video_ok" }) });
	const okBody = await okResponse.json();
	assert.equal(okResponse.status, 200, JSON.stringify(okBody));
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].to, "guest@example.test");
	assert.equal(f.sent[0].subject, "Invitation: Video call");
	assert.match(icsText(f.sent[0]), /\r\nMETHOD:REQUEST\r\n/);
	assert.match(icsText(f.sent[0]), /\r\nUID:evt_video_ok@mailflare\r\n/);
	assert.match(icsText(f.sent[0]), /https:\/\/meet\.example\/room-ok/);
	assert.deepEqual(globalThis.__schedHolds, [false]);

	seedVideo("evt_video_fail", "meet_fail", "req-fail");
	globalThis.__schedMeeting = { eventId: "evt_video_fail", joinUrl: "https://meet.example/room-fail" };
	const holdsBeforeFailure = globalThis.__schedHolds.length;
	globalThis.__schedFail = () => true;
	const failedResponse = await app.videoPost(new Request(`${ORIGIN}/api/calendar/events/evt_video_fail/video`, {
		method: "POST", headers: f.auth, body: JSON.stringify({ mailboxId: "mb1", from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: "evt_video_fail" }) });
	const failedBody = await failedResponse.json();
	assert.equal(failedResponse.status, 200, JSON.stringify(failedBody));
	assert.deepEqual(failedBody.inviteErrors, ["guest@example.test"]);
	assert.equal(globalThis.__schedHolds.length, holdsBeforeFailure, "a failed retry keeps invitations held");
	let row = f.outbox().find((entry) => entry.event_id === "evt_video_fail");
	let previousNext = 0;
	for (let round = 0; round < 10 && row.status === "pending"; round++) {
		previousNext = row.next_attempt_at;
		await app.deliverPendingOutbox(f.env, new Date((previousNext + 1) * 1000));
		row = f.outbox().find((entry) => entry.event_id === "evt_video_fail");
	}
	assert.equal(row.status, "refused");
	globalThis.__schedFail = null;
	const sentBeforeSecondRetry = f.sent.length;
	const retryResponse = await app.videoPost(new Request(`${ORIGIN}/api/calendar/events/evt_video_fail/video`, {
		method: "POST", headers: f.auth, body: JSON.stringify({ mailboxId: "mb1", from: "owner@example.test" }),
	}), { params: Promise.resolve({ eventId: "evt_video_fail" }) });
	const retryBody = await retryResponse.json();
	assert.equal(retryResponse.status, 200, JSON.stringify(retryBody));
	assert.deepEqual(retryBody.inviteErrors, ["guest@example.test"], "an exhausted row is reported, not silently treated as sent");
	assert.equal(f.sent.length, sentBeforeSecondRetry, "the refused row is not sent again");
	assert.equal(globalThis.__schedHolds.length, holdsBeforeFailure, "the hold stays when the exhausted row prevents delivery");
});

test("answers send yes -> no -> yes three times and duplicate planning stays one idempotent row", async (t) => {
	const f = await fixture(t);
	const received = state({
		id: "inv_cycle", uid: "cycle@example.test", title: "Cycle", description: "", location: "",
		organizer: "organizer@example.test", eventSequence: 0, inviteSequence: 3, responseStatus: "needs-action",
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify(["organizer@example.test", "owner@example.test"]),
	});
	const answered = (status) => state({
		...received, responseStatus: status,
		participants: { p1: received.participants.p1, p2: participant("owner@example.test", { participationStatus: status }) },
	});
	await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cycle", before: received, after: answered("accepted") }] });
	assert.equal(f.sent.length, 1);
	await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cycle", before: answered("accepted"), after: answered("declined") }] });
	assert.equal(f.sent.length, 2);
	await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cycle", before: answered("declined"), after: answered("accepted") }] });
	assert.equal(f.sent.length, 3, "yes -> no -> yes sends three answers");
	assert.deepEqual(f.sent.map((mail) => mail.subject), ["Accepted: Cycle", "Declined: Cycle", "Accepted: Cycle"]);
	const replies = f.outbox().filter((row) => row.event_id === "inv_cycle" && row.method === "REPLY");
	assert.equal(replies.length, 3);
	assert.equal(new Set(replies.map((row) => row.revision)).size, 3, "each answer has its own revision");
	const duplicate = await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cycle", before: received, after: answered("accepted") }] });
	assert.equal(duplicate.result.delivered.length, 0, "re-planning the same answer is idempotent");
	assert.equal(f.sent.length, 3);
});

test("a series REPLY never removes pending occurrence REPLYs", async (t) => {
	const f = await fixture(t);
	const base = state({
		id: "inv_occ_reply", uid: "occ-reply@example.test", title: "Occ", description: "", location: "",
		organizer: "organizer@example.test", eventSequence: 0, inviteSequence: 1, responseStatus: "needs-action",
		participants: { p1: participant("organizer@example.test", { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify(["organizer@example.test", "owner@example.test"]),
	});
	const occurrenceMs = Date.parse("2030-01-07T10:00:00Z");
	const withOverride = (status) => ({
		...base,
		overrides: [{
			recurrenceId: new Date(occurrenceMs), startsAt: new Date(occurrenceMs), endsAt: new Date(occurrenceMs + 3_600_000),
			participants: { p1: base.participants.p1, p2: participant("owner@example.test", status ? { participationStatus: status } : {}) },
		}],
	});
	await planOnly(f, { changes: [{ action: "update", eventId: "inv_occ_reply", before: withOverride(null), after: withOverride("accepted") }] });
	const seriesBefore = { ...base };
	const seriesAfter = { ...base, responseStatus: "tentative", participants: { p1: base.participants.p1, p2: participant("owner@example.test", { participationStatus: "tentative" }) } };
	await planOnly(f, { changes: [{ action: "update", eventId: "inv_occ_reply", before: seriesBefore, after: seriesAfter }] });
	const pending = f.outbox().filter((row) => row.event_id === "inv_occ_reply" && row.method === "REPLY" && row.status === "pending");
	assert.equal(pending.length, 2, "occurrence and series REPLY both stay pending");
	assert.ok(pending.some((row) => row.recurrence_id === String(occurrenceMs)));
	assert.ok(pending.some((row) => row.recurrence_id === ""));
});

test("stale rows expire before claiming and before requeueing when a newer row exists", async (t) => {
	const f = await fixture(t);
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	globalThis.__schedFail = async (input) => {
		if (String(input.subject ?? "").startsWith("Invitation:")) { await gate; return true; }
		return false;
	};
	const before = state({ id: "evt_stale_inflight", uid: "evt_stale_inflight@mailflare" });
	const firstPlan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, changes: [{ action: "create", eventId: "evt_stale_inflight", before: null, after: before }] });
	assert.equal(firstPlan.ok, true);
	await app.getDb(f.env).batch(firstPlan.statements);
	const oldDelivery = app.deliverScheduling(f.env, firstPlan.planId);
	for (let tick = 0; tick < 40; tick++) {
		if (f.outbox().find((row) => row.event_id === "evt_stale_inflight")?.status === "sending") break;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.equal(f.outbox().find((row) => row.event_id === "evt_stale_inflight").status, "sending");
	const updated = state({ ...before, title: "Newer state", eventSequence: 1 });
	await planAndCommit(f, { changes: [{ action: "update", eventId: "evt_stale_inflight", before, after: updated }] });
	assert.equal(f.sent.at(-1).subject, "Updated invitation: Newer state", "the newer update was delivered");
	release();
	const oldResult = await oldDelivery;
	assert.deepEqual(oldResult.delivered, []);
	const oldRow = f.outbox().find((row) => row.event_id === "evt_stale_inflight" && row.sequence === 0);
	assert.equal(oldRow.status, "expired", "a temporary failure after a newer row exists expires instead of requeueing");

	// An old pending row is expired before claiming when a newer row exists for the same recipient/occurrence.
	const fresh = state({ id: "evt_stale_pending", uid: "evt_stale_pending@mailflare" });
	const pendingPlan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, changes: [{ action: "create", eventId: "evt_stale_pending", before: null, after: fresh }] });
	assert.equal(pendingPlan.ok, true);
	await app.getDb(f.env).batch(pendingPlan.statements);
	const pendingRow = f.outbox().find((row) => row.event_id === "evt_stale_pending");
	const nowSec = Math.floor(Date.now() / 1000);
	f.sqlite.prepare(`INSERT INTO calendar_itip_outbox (id, user_id, event_id, uid, method, recipient, recurrence_id, sequence, revision, content_id, status, attempts, created_at, updated_at)
		VALUES ('obx_newer_pending', 'u1', 'evt_stale_pending', ?, 'REQUEST', 'guest@example.test', '', 1, 1, ?, 'pending', 0, ?, ?)`)
		.run(fresh.uid, pendingRow.content_id, nowSec, nowSec);
	const sentBefore = f.sent.length;
	const staleResult = await app.deliverScheduling(f.env, pendingPlan.planId);
	assert.deepEqual(staleResult.delivered, []);
	assert.equal(f.sent.length, sentBefore);
	assert.equal(f.outbox().find((row) => row.id === pendingRow.id).status, "expired");
	assert.equal(f.outbox().find((row) => row.id === "obx_newer_pending").status, "pending");
});

test("delivery failures stay on the event, show in GET and survive purge; retry asks for unknown", async (t) => {
	const f = await fixture(t);
	const create = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Review", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
	}));
	assert.equal(create.status, 200, await create.clone().text());
	const id = (await create.json()).event.id;
	assert.equal(f.sent.length, 1);
	const list = async () => (await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?start=2030-01-01T00:00:00.000Z&end=2031-01-01T00:00:00.000Z`, { headers: f.auth }))).json();
	let data = await list();
	assert.equal(data.inviteStatuses[id]["guest@example.test"].state, "sent");
	assert.equal(data.events.find((event) => event.id === id).inviteStatuses["guest@example.test"].state, "sent");

	globalThis.__schedFail = () => { throw new Error("request timed out"); };
	const patch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Review 2", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
	}), { params: Promise.resolve({ eventId: id }) });
	assert.equal(patch.status, 200, await patch.text());
	assert.equal(f.outbox().find((row) => row.event_id === id && row.status === "unknown").status, "unknown");
	data = await list();
	assert.equal(data.inviteStatuses[id]["guest@example.test"].state, "unknown");
	assert.equal(data.events.find((event) => event.id === id).inviteStatuses["guest@example.test"].state, "unknown");

	const purge = await app.deliverPendingOutbox(f.env, new Date(Date.now() + 8 * 86_400_000));
	assert.ok(purge.purged >= 1);
	assert.equal(f.outbox().filter((row) => row.event_id === id).length, 0, "outbox rows purged");
	data = await list();
	assert.equal(data.inviteStatuses[id]["guest@example.test"].state, "unknown", "state survives outbox purge");

	const sendAgain = (body) => app.resendPost(new Request(`${ORIGIN}/api/calendar/events/${id}/resend`, { method: "POST", headers: f.auth, body: JSON.stringify({ recipient: "guest@example.test", from: "owner@example.test", mailboxId: "mb1", ...body }) }), { params: Promise.resolve({ eventId: id }) });
	const attemptsBeforeUnknownRetry = f.sent.length;
	const unconfirmedRetry = await sendAgain({});
	assert.equal(unconfirmedRetry.status, 409);
	assert.equal((await unconfirmedRetry.json()).code, "confirmUnknown");
	assert.equal(f.sent.length, attemptsBeforeUnknownRetry, "unknown delivery needs an explicit confirmation");
	globalThis.__schedFail = null;
	const retry = await sendAgain({ confirmUnknown: true });
	assert.equal(retry.status, 200, await retry.clone().text());
	const retryBody = await retry.json();
	assert.deepEqual(retryBody.delivered, ["guest@example.test"]);
	assert.equal(f.sent.length, attemptsBeforeUnknownRetry + 1);
	assert.match(icsText(f.sent.at(-1)), /\r\nUID:evt_[^\r\n]+@mailflare\r\n/);
	data = await list();
	assert.equal(data.inviteStatuses[id]["guest@example.test"].state, "sent", "successful retry clears the failure");

	// Refused/expired rows show as not delivered and can be retried without confirmation.
	const second = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Second", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
	}));
	const secondId = (await second.json()).event.id;
	const oldSec = Math.floor(Date.now() / 1000) - 50 * 3_600;
	f.sqlite.prepare("UPDATE calendar_itip_outbox SET status = 'pending', created_at = ?, updated_at = ? WHERE event_id = ?").run(oldSec, oldSec, secondId);
	const expiredJob = await app.deliverPendingOutbox(f.env, new Date());
	assert.ok(expiredJob.expired >= 1);
	data = await list();
	assert.equal(data.inviteStatuses[secondId]["guest@example.test"].state, "expired");
	const sentBeforeExpiredRetry = f.sent.length;
	const expiredRetry = await app.resendPost(new Request(`${ORIGIN}/api/calendar/events/${secondId}/resend`, { method: "POST", headers: f.auth, body: JSON.stringify({ recipient: "guest@example.test", from: "owner@example.test", mailboxId: "mb1" }) }), { params: Promise.resolve({ eventId: secondId }) });
	assert.equal(expiredRetry.status, 200, await expiredRetry.clone().text());
	assert.equal(f.sent.length, sentBeforeExpiredRetry + 1);
	data = await list();
	assert.equal(data.inviteStatuses[secondId]["guest@example.test"].state, "sent");

	// A later sequence failure is newer than a resend's higher revision at the old sequence.
	globalThis.__schedFail = () => { throw new Error("request timed out"); };
	const laterPatch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Review 3", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
	}), { params: Promise.resolve({ eventId: id }) });
	assert.equal(laterPatch.status, 200, await laterPatch.text());
	globalThis.__schedFail = null;
	data = await list();
	assert.equal(data.inviteStatuses[id]["guest@example.test"].state, "unknown", "higher sequence beats higher revision at the old sequence");
});

test("failed cancellations of deleted events stay findable, resend from the stored row, dismiss and live 30 days", async (t) => {
	const f = await fixture(t);
	const createWithGuest = async (title) => {
		const response = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
			method: "POST", headers: f.auth,
			body: JSON.stringify({ title, startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: ["guest@example.test"], timeZone: "UTC" }),
		}));
		return (await response.json()).event.id;
	};
	const deleteEvent = (id) => app.eventDelete(new Request(`${ORIGIN}/api/calendar/events/${id}`, { method: "DELETE", headers: f.auth, body: JSON.stringify({ from: "owner@example.test" }) }), { params: Promise.resolve({ eventId: id }) });
	const firstId = await createWithGuest("First");
	globalThis.__schedFail = () => { throw new Error("request timed out"); };
	assert.equal((await deleteEvent(firstId)).status, 200);
	globalThis.__schedFail = null;
	let failures = (await (await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }))).json()).failures;
	assert.equal(failures.length, 1);
	assert.equal(failures[0].eventId, firstId);
	assert.equal(failures[0].status, "unknown");
	assert.equal(failures[0].title, "First");
	const listed = await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }));
	assert.equal(listed.status, 200);
	assert.equal((await listed.json()).failures.length, 1, "the calendar page receives failed cancellations");
	const unconfirmed = await app.outboxFailuresPost(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { method: "POST", headers: f.auth, body: JSON.stringify({ action: "resend", eventId: firstId }) }));
	assert.equal(unconfirmed.status, 409);
	const sentBefore = f.sent.length;
	const resent = await app.outboxFailuresPost(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { method: "POST", headers: f.auth, body: JSON.stringify({ action: "resend", eventId: firstId, confirmUnknown: true }) }));
	assert.equal(resent.status, 200, await resent.clone().text());
	assert.equal(f.sent.length, sentBefore + 1);
	assert.match(icsText(f.sent.at(-1)), /\r\nMETHOD:CANCEL\r\n/);
	failures = (await (await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }))).json()).failures;
	assert.equal(failures.length, 0, "a successful resent cancellation clears the notice");

	const secondId = await createWithGuest("Second");
	globalThis.__schedFail = () => true;
	await deleteEvent(secondId);
	// Exhaust the retry window so the stored CANCEL becomes refused.
	let row = f.outbox().find((entry) => entry.event_id === secondId && entry.method === "CANCEL");
	for (let round = 0; round < 10 && row.status === "pending"; round++) {
		await app.deliverPendingOutbox(f.env, new Date((row.next_attempt_at + 1) * 1000));
		row = f.outbox().find((entry) => entry.id === row.id);
	}
	globalThis.__schedFail = null;
	assert.equal(row.status, "refused");
	failures = (await (await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }))).json()).failures;
	assert.equal(failures.some((entry) => entry.eventId === secondId), true);
	f.sqlite.prepare("UPDATE calendar_itip_outbox SET updated_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 8 * 86_400, row.id);
	const job8 = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(job8.purged, 0, "failed cancellations are kept past 7 days");
	assert.equal((await (await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }))).json()).failures.length, 1);
	const dismissed = await app.outboxFailuresPost(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { method: "POST", headers: f.auth, body: JSON.stringify({ action: "dismiss", eventId: secondId }) }));
	assert.equal(dismissed.status, 200);
	assert.equal((await (await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }))).json()).failures.length, 0, "dismiss hides the notice");
	assert.equal(f.outbox().find((entry) => entry.id === row.id), undefined, "dismiss removes the stored failed row");

	const thirdId = await createWithGuest("Third");
	globalThis.__schedFail = () => true;
	await deleteEvent(thirdId);
	globalThis.__schedFail = null;
	row = f.outbox().find((entry) => entry.event_id === thirdId && entry.method === "CANCEL");
	f.sqlite.prepare("UPDATE calendar_itip_outbox SET status = 'refused', updated_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 31 * 86_400, row.id);
	const job31 = await app.deliverPendingOutbox(f.env, new Date());
	assert.equal(job31.purged, 1, "failed cancellations purge after 30 days");

	// A key with calendar write/read but no send scope cannot resend a failed cancellation.
	const scopeId = await createWithGuest("Scope");
	globalThis.__schedFail = () => { throw new Error("request timed out"); };
	await deleteEvent(scopeId);
	globalThis.__schedFail = null;
	const sentBeforeScope = f.sent.length;
	const limitedKey = await issueSchedulingKey(f, ["calendar:read", "calendar:write"]);
	const limited = await app.outboxFailuresPost(new Request(`${ORIGIN}/api/calendar/outbox/failures`, {
		method: "POST", headers: { Authorization: `Bearer ${limitedKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ action: "resend", eventId: scopeId, confirmUnknown: true }),
	}));
	assert.equal(limited.status, 403, "resending a cancellation requires the send scope for its mailbox");
	assert.equal(f.sent.length, sentBeforeScope, "no mail is sent without the send scope");
	assert.equal((await (await app.outboxFailuresGet(new Request(`${ORIGIN}/api/calendar/outbox/failures`, { headers: f.auth }))).json()).failures.some((entry) => entry.eventId === scopeId), true);
});

test("iCloud gone is final: declined is done, accepted/tentative is refused with reason gone and no mail", async (t) => {
	const f = await fixture(t);
	const requestIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 26//EN", "METHOD:REQUEST", "BEGIN:VEVENT",
		`UID:${ICLOUD_UID}`, "DTSTAMP:20261231T090000Z", "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SEQUENCE:2", "SUMMARY:Design review",
		`ORGANIZER;CN=Apple Calendar:mailto:${ICLOUD_ORGANIZER}`, "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
	const bytes = new TextEncoder().encode(requestIcs);
	await f.env.BUCKET.put("attachments/msg-cloud-gone/invite.ics", bytes);
	f.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, html_body, spam_signals, thread_id, created_at) VALUES ('msg-cloud-gone', 'u1', 'mb1', 'inbound', '<cloud-gone@email.apple.com>', 'noreply@email.apple.com', 'owner@example.test', 'Invitation: Design review', 'received', 1, ?, ?, 'thr-cloud-gone', 1)")
		.run(`<a href="${ICLOUD_LINK.replaceAll("&", "&amp;")}">Accept</a>`, JSON.stringify([{ id: "dmarc_passed" }]));
	f.sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('att-cloud-gone', 'msg-cloud-gone', 'invite.ics', 'text/calendar', ?, 'attachment', 'attachments/msg-cloud-gone/invite.ics', 1)").run(bytes.byteLength);
	const participantMap = buildParticipantsForTest([participant(ICLOUD_ORGANIZER, { isOwner: true, role: "chair" }), participant("owner@example.test")]);
	const insertReceived = (id, eventUid) => f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_interval, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, response_status, invite_message_id, invite_sender, invite_sequence, uid, organizer, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES (?, 'u1', 'mb1', 'Design review', '', '', ?, 'blue', 'none', '[]', 1, '[]', 'Europe/Berlin', 1893456000, 1893459600, 0, 'needs-action', 'msg-cloud-gone', 'noreply@email.apple.com', 2, ?, ?, ?, 0, 0, 1, 1)`)
		.run(id, JSON.stringify([ICLOUD_ORGANIZER, "owner@example.test"]), eventUid, ICLOUD_ORGANIZER, participantMap);
	insertReceived("inv_cloud_gone_no", ICLOUD_UID);
	insertReceived("inv_cloud_gone_yes", null);
	const received = state({
		id: "inv_cloud_gone_no", uid: ICLOUD_UID, title: "Design review", description: "", location: "", organizer: ICLOUD_ORGANIZER,
		eventSequence: 0, inviteSequence: 2, inviteMessageId: "msg-cloud-gone", responseStatus: "needs-action",
		participants: { p1: participant(ICLOUD_ORGANIZER, { isOwner: true, role: "chair" }), p2: participant("owner@example.test") },
		attendees: JSON.stringify([ICLOUD_ORGANIZER, "owner@example.test"]),
	});
	const answered = (id, status) => state({
		...received, id, responseStatus: status,
		participants: { p1: received.participants.p1, p2: participant("owner@example.test", { participationStatus: status }) },
	});
	let fetchCalls = 0;
	globalThis.fetch = async () => { fetchCalls++; return new Response(null, { status: 404 }); };
	const declined = await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cloud_gone_no", before: received, after: answered("inv_cloud_gone_no", "declined") }] });
	assert.deepEqual(declined.result.delivered, ["[masked]@imip.me.com"]);
	assert.equal(declined.result.failed.length, 0);
	assert.equal(declined.result.unconfirmed, undefined);
	assert.equal(f.sent.length, 0, "no REPLY mail fallback");
	const declinedRow = f.outbox().find((row) => row.event_id === "inv_cloud_gone_no" && row.method === "REPLY");
	assert.equal(declinedRow.status, "sent");
	const accepted = await planAndCommit(f, { changes: [{ action: "update", eventId: "inv_cloud_gone_yes", before: { ...received, id: "inv_cloud_gone_yes" }, after: answered("inv_cloud_gone_yes", "accepted") }] });
	assert.equal(accepted.result.failed.length, 0);
	assert.deepEqual(accepted.result.unconfirmed, [{ recipient: "[masked]@imip.me.com", reason: "gone" }]);
	assert.equal(f.sent.length, 0, "no REPLY mail for a gone event");
	const acceptedRow = f.outbox().find((row) => row.event_id === "inv_cloud_gone_yes" && row.method === "REPLY");
	assert.equal(acceptedRow.status, "refused", "gone is final refused");
	const extra = JSON.parse(f.event("inv_cloud_gone_yes").extra);
	assert.equal(extra.inviteStatus["[masked]@imip.me.com"].state, "refused");
	assert.equal(extra.inviteStatus["[masked]@imip.me.com"].reason, "gone");
	const callsAfter = fetchCalls;
	const job = await app.deliverPendingOutbox(f.env, new Date(Date.now() + 3_600_000));
	assert.equal(job.delivered, 0);
	assert.equal(fetchCalls, callsAfter, "gone is never retried automatically");
	assert.equal(f.outbox().find((row) => row.id === acceptedRow.id).status, "refused");
});

test("100 guests with 50 moved occurrences share one ICS content row and stay under 100 statements and 1 MB", async (t) => {
	const f = await fixture(t);
	const guests = Array.from({ length: 100 }, (_, index) => `guest${index}@example.test`);
	const participants = { p1: owner(), ...Object.fromEntries(guests.map((email, index) => [`p${index + 2}`, participant(email)])) };
	const baseStart = Date.parse("2030-01-07T10:00:00Z");
	const overrides = Array.from({ length: 50 }, (_, index) => {
		const day = baseStart + index * 86_400_000;
		return { recurrenceId: new Date(day), startsAt: new Date(day + 4 * 3_600_000), endsAt: new Date(day + 5 * 3_600_000), title: `Moved ${index}` };
	});
	const event = state({
		id: "evt_batch", uid: "evt_batch@mailflare", title: "Large series", description: "Agenda ".repeat(700),
		repeat: "daily", repeatInterval: 1, startsAt: new Date(baseStart), endsAt: new Date(baseStart + 3_600_000),
		participants, attendees: JSON.stringify(guests), overrides, excludedOccurrences: [],
	});
	const plan = await app.planScheduling({ userId: "u1", env: f.env, sendSchedulingMessages: true, allowedMailboxIds: ["mb1"], changes: [{ action: "create", eventId: "evt_batch", before: null, after: event }] });
	assert.equal(plan.ok, true, plan.ok ? "" : JSON.stringify(plan.setError));
	assert.equal(plan.messageCount, 100);
	assert.ok(plan.statements.length < 100, `plan used ${plan.statements.length} statements`);
	let maxParams = 0;
	let bytes = 0;
	for (const statement of plan.statements) {
		const sql = statement.toSQL?.();
		if (!sql) continue;
		maxParams = Math.max(maxParams, sql.params?.length ?? 0);
		bytes += JSON.stringify(sql).length;
	}
	assert.ok(maxParams <= 100, `statement used ${maxParams} bound params`);
	assert.ok(bytes > 0 && bytes < 1_000_000, `plan payload was ${bytes} bytes`);
	await app.getDb(f.env).batch(plan.statements);
	const rows = f.outbox().filter((row) => row.event_id === "evt_batch");
	assert.equal(rows.length, 100);
	const contents = f.sqlite.prepare("SELECT * FROM calendar_itip_outbox_content WHERE event_id = 'evt_batch'").all();
	assert.equal(contents.length, 1, "ICS stored once per change");
	assert.equal(new Set(rows.map((row) => row.content_id)).size, 1);
	assert.ok(rows.every((row) => row.content_id === contents[0].id && row.ics_body == null && row.text_body == null && row.subject == null));
	assert.ok(contents[0].ics_body.includes("RECURRENCE-ID"));
	f.sqlite.prepare("UPDATE calendar_itip_outbox SET status = 'sent', updated_at = 1 WHERE event_id = 'evt_batch'").run();
	const purge = await app.deliverPendingOutbox(f.env, new Date(Date.now() + 8 * 86_400_000));
	assert.equal(purge.purged, 100);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox_content WHERE event_id = 'evt_batch'").get().n, 0, "content purged together with rows");
});

test("video retry uses the real event sequence and never supersedes a higher-sequence pending row", async (t) => {
	const f = await fixture(t);
	const participants = buildParticipantsForTest([owner(), participant("guest@example.test")]);
	const seedVideo = (id, meetingId, requestId, sequence) => {
		f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_anchor_day, repeat_until, repeat_interval, repeat_weekday, repeat_week, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, reminder_minutes, response_status, invite_message_id, invite_sender, invite_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
			VALUES (?, 'u1', 'mb1', 'Video call', '', '', '["guest@example.test"]', 'blue', 'none', '[]', NULL, NULL, 1, NULL, NULL, '[]', 'UTC', 1893456000, 1893459600, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, ?, 'owner@example.test', ?, 1, 1)`).run(id, sequence, `${id}@mailflare`, participants);
		f.sqlite.prepare("INSERT INTO meeting_links (id, user_id, event_id, request_id, provider, status, invites_held, starts_at, ends_at, created_at, updated_at) VALUES (?, 'u1', ?, ?, 'jitsi', 'pending', 1, 1893456000, 1893459600, 1, 1)").run(meetingId, id, requestId);
	};
	seedVideo("evt_video_seq", "meet_seq", "req-seq", 2);
	globalThis.__schedMeeting = { eventId: "evt_video_seq", joinUrl: "https://meet.example/room-seq" };
	const first = await app.videoPost(new Request(`${ORIGIN}/api/calendar/events/evt_video_seq/video`, { method: "POST", headers: f.auth, body: JSON.stringify({ mailboxId: "mb1", from: "owner@example.test" }) }), { params: Promise.resolve({ eventId: "evt_video_seq" }) });
	assert.equal(first.status, 200, await first.clone().text());
	assert.match(icsText(f.sent[0]), /\r\nSEQUENCE:2\r\n/);
	assert.equal(f.outbox().find((row) => row.event_id === "evt_video_seq").sequence, 2);

	seedVideo("evt_video_low", "meet_low", "req-low", 1);
	const nowSec = Math.floor(Date.now() / 1000);
	f.sqlite.prepare(`INSERT INTO calendar_itip_outbox (id, user_id, event_id, uid, method, recipient, recurrence_id, sequence, revision, status, attempts, created_at, updated_at)
		VALUES ('obx_higher_seq', 'u1', 'evt_video_low', 'evt_video_low@mailflare', 'REQUEST', 'guest@example.test', '', 5, 0, 'pending', 0, ?, ?)`).run(nowSec, nowSec);
	globalThis.__schedMeeting = { eventId: "evt_video_low", joinUrl: "https://meet.example/room-low" };
	const low = await app.videoPost(new Request(`${ORIGIN}/api/calendar/events/evt_video_low/video`, { method: "POST", headers: f.auth, body: JSON.stringify({ mailboxId: "mb1", from: "owner@example.test" }) }), { params: Promise.resolve({ eventId: "evt_video_low" }) });
	assert.equal(low.status, 200, await low.clone().text());
	assert.equal(f.sent.length, 1, "the lower sequence is not sent while a higher pending row exists");
	assert.equal(f.outbox().find((row) => row.id === "obx_higher_seq").status, "pending", "lower sequence never deletes a higher pending row");
	assert.equal(f.outbox().find((row) => row.event_id === "evt_video_low" && row.sequence === 1).status, "expired");
});

test("queue continuation drains 100 guests in portions under 3 minutes", async (t) => {
	const f = await fixture(t);
	const queued = [];
	const originalQueue = f.env.OUTBOUND_QUEUE;
	f.env.OUTBOUND_QUEUE = { send: async (message) => { queued.push(message); } };
	t.after(() => { if (originalQueue === undefined) delete f.env.OUTBOUND_QUEUE; else f.env.OUTBOUND_QUEUE = originalQueue; });
	const guests = Array.from({ length: 100 }, (_, index) => `guest${index}@example.test`);
	const post = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Town hall", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: guests, timeZone: "Europe/Berlin" }),
	}));
	assert.equal(post.status, 200, await post.text());
	assert.equal(f.sent.length, app.IMMEDIATE_DELIVERY_ROWS);
	assert.equal(queued.length, 1, "one continuation message is queued");
	assert.deepEqual({ kind: queued[0].kind, pluginId: queued[0].pluginId, job: queued[0].job }, { kind: "plugin.job", pluginId: "app-calendar", job: "calendar-itip-outbox" });
	let runs = 1;
	while (queued.length && runs <= 8) {
		const message = queued.shift();
		const allowed = Array.isArray(message.payload?.allowedMailboxIds) ? message.payload.allowedMailboxIds : null;
		const job = await app.deliverPendingOutbox(f.env, new Date(), allowed ? { allowedMailboxIds: allowed } : {});
		assert.ok(job.delivered <= app.JOB_DELIVERY_ROWS);
		runs++;
	}
	assert.equal(f.sent.length, 100);
	assert.ok(runs <= 6, `delivered in ${runs} portions`);
});

test("legacy invited events get the main-sent UID in sent_uid backfill and later mails keep it", async (t) => {
	const f = await fixture(t);
	const participants = buildParticipantsForTest([owner(), participant("guest@example.test")]);
	const raw = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:FOREIGN-UID\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20300107T100000Z\r\nDTEND:20300107T110000Z\r\nSUMMARY:Imported\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_interval, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
		VALUES ('ics_backfill', 'u1', 'mb1', 'Imported', '', '', '["guest@example.test"]', 'blue', 'none', '[]', 1, '[]', 'UTC', 1893456000, 1893459600, 0, NULL, NULL, 0, 0, NULL, NULL, ?, 1, 1)`).run(participants);
	f.sqlite.prepare("INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, body, rows_hash, size, created_at, updated_at) VALUES ('ics_backfill', 'u1', 'cal:u1', 'ics_backfill.ics', 'FOREIGN-UID', ?, NULL, ?, 1, 1)").run(raw, new TextEncoder().encode(raw).byteLength);
	const result = await app.backfillCalendarUids(f.env, { pageSize: 500 });
	assert.equal(result.updated, 1);
	const row = f.event("ics_backfill");
	assert.equal(row.uid, "FOREIGN-UID");
	assert.equal(row.sent_uid, "ics_backfill@mailflare", "main had invited with <id>@mailflare");
	const edit = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/ics_backfill`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Imported changed", startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T11:00:00.000Z", attendees: ["guest@example.test"], mailboxId: "mb1", from: "owner@example.test", timeZone: "UTC" }),
	}), { params: Promise.resolve({ eventId: "ics_backfill" }) });
	assert.equal(edit.status, 200, await edit.text());
	assert.match(icsText(f.sent[0]), /\r\nUID:ics_backfill@mailflare\r\n/);
	assert.equal(f.event("ics_backfill").sent_uid, "ics_backfill@mailflare");

	// A new CalDAV row with a client uid and a guest but no ORGANIZER keeps its client uid, not <id>@mailflare.
	const newParticipants = buildParticipantsForTest([participant("guest@example.test")]);
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days, repeat_interval, excluded_occurrences, time_zone, starts_at, ends_at, event_sequence, attendee_responses, rrule, is_draft, use_default_alerts, uid, organizer, participants, created_at, updated_at)
		VALUES ('new_caldav', 'u1', 'mb1', 'New CalDAV', '', '', '["guest@example.test"]', 'blue', 'none', '[]', 1, '[]', 'UTC', 1893456000, 1893459600, 0, NULL, NULL, 0, 0, 'client-uid@example.test', NULL, ?, 1, 1)`).run(newParticipants);
	await app.backfillCalendarUids(f.env, { pageSize: 500 });
	const newRow = f.event("new_caldav");
	assert.equal(newRow.uid, "client-uid@example.test");
	assert.equal(newRow.sent_uid, null, "new rows are not backfilled as legacy invitations");
});

test("one Worker queue invocation shares one statement budget across continuation messages", async (t) => {
	const f = await fixture(t);
	const guests = Array.from({ length: 30 }, (_, index) => `guest${index}@example.test`);
	const response = await app.eventsPost(new Request(`${ORIGIN}/api/calendar/events`, {
		method: "POST", headers: f.auth,
		body: JSON.stringify({ title: "Budget", startsAt: "2030-11-02T09:00:00.000Z", endsAt: "2030-11-02T10:00:00.000Z", mailboxId: "mb1", from: "owner@example.test", attendees: guests, timeZone: "Europe/Berlin" }),
	}));
	assert.equal(response.status, 200);
	assert.equal(f.sent.length, 5);
	const budget = { statements: 0, maxStatements: 1000, deferred: false };
	const first = await app.deliverPendingOutbox(f.env, new Date(), { statementBudget: budget });
	assert.equal(first.delivered, 20, "first message uses the shared invocation budget");
	assert.equal(budget.statements, 1000);
	const second = await app.deliverPendingOutbox(f.env, new Date(), { statementBudget: budget });
	assert.equal(second.delivered, 0);
	assert.equal(budget.deferred, true, "a second message in the same invocation defers instead of exceeding 1,000 statements");
	const nextInvocation = { statements: 0, maxStatements: 1000, deferred: false };
	const rest = await app.deliverPendingOutbox(f.env, new Date(), { statementBudget: nextInvocation });
	assert.equal(rest.delivered, 5);
	assert.equal(f.sent.length, 30);
});

test("changing an ordinary repeating series time shifts overrides and exclusions for web, feed and CalDAV", async (t) => {
	const f = await fixture(t);
	app.clearDavEnabledCache();
	app.clearApiKeyVerificationCache();
	const davKey = await app.generateAppPassword();
	const feedKey = await issueSchedulingKey(f, ["calendar:read"]);
	const davKeyId = `k_${crypto.randomUUID()}`;
	f.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, 'u1', 'phone', ?, ?, ?, 'app', ?, 1)")
		.run(davKeyId, davKey.prefix, davKey.hash, davKey.sha256, JSON.stringify(["dav"]));
	const basic = `Basic ${Buffer.from(`owner@example.test:${davKey.fullKey}`).toString("base64")}`;
	const davEnv = { ...f.env, MAILFLARE_RUNTIME: undefined };
	const dav = (method, name, options = {}) => app.handleDavRequest(new Request(`${ORIGIN}/dav/calendars/u1/default/${name}`, {
		method, body: options.body, headers: { Authorization: basic, ...(options.body ? { "Content-Type": "text/calendar; charset=utf-8" } : {}), ...(options.headers ?? {}) },
	}), davEnv);
	const series = [
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:shift-series@example.test", "DTSTAMP:20261101T000000Z", "DTSTART:20261102T100000Z", "DTEND:20261102T110000Z", "RRULE:FREQ=DAILY;UNTIL=20261107T100000Z", "EXDATE:20261104T100000Z", "SUMMARY:Series", "END:VEVENT",
		"BEGIN:VEVENT", "UID:shift-series@example.test", "DTSTAMP:20261101T000000Z", "RECURRENCE-ID:20261103T100000Z", "DTSTART:20261103T140000Z", "DTEND:20261103T150000Z", "SUMMARY:Moved", "END:VEVENT",
		"END:VCALENDAR",
	].join("\r\n");
	const put = await dav("PUT", "shift-series.ics", { body: series });
	assert.equal(put.status, 201, await put.clone().text());
	const master = f.sqlite.prepare("SELECT id FROM calendar_events WHERE dav_object_id = (SELECT id FROM calendar_events WHERE uid = 'shift-series@example.test' AND dav_object_id IS NOT NULL LIMIT 1) OR uid = 'shift-series@example.test'").get();
	const id = master.id;
	const patch = await app.eventPatch(new Request(`${ORIGIN}/api/calendar/events/${id}`, {
		method: "PATCH", headers: f.auth,
		body: JSON.stringify({ title: "Series", startsAt: "2026-11-02T11:00:00.000Z", endsAt: "2026-11-02T12:00:00.000Z", repeat: "daily", repeatUntil: "2026-11-08T11:00:00.000Z", attendees: [], timeZone: "UTC" }),
	}), { params: Promise.resolve({ eventId: id }) });
	assert.equal(patch.status, 200, await patch.text());
	const shifted = f.event(id);
	assert.equal(new Date(shifted.starts_at * 1000).toISOString(), "2026-11-02T11:00:00.000Z");
	assert.deepEqual([...new Set(JSON.parse(shifted.excluded_occurrences))].sort(), [Date.parse("2026-11-03T11:00:00Z"), Date.parse("2026-11-04T11:00:00Z")].sort());
	const overrides = f.sqlite.prepare("SELECT recurrence_id, starts_at FROM calendar_events WHERE user_id = 'u1' AND recurrence_id IS NOT NULL").all();
	assert.equal(overrides.length, 1);
	assert.equal(overrides[0].recurrence_id * 1000, Date.parse("2026-11-03T11:00:00Z"));
	assert.equal(new Date(overrides[0].starts_at * 1000).toISOString(), "2026-11-03T14:00:00.000Z");

	const range = "start=2026-11-01T00:00:00.000Z&end=2026-11-10T00:00:00.000Z";
	const listed = await app.eventsGet(new Request(`${ORIGIN}/api/calendar/events?${range}`, { headers: f.auth }));
	assert.equal(listed.status, 200);
	const data = await listed.json();
	const occurrences = app.expandCalendarEvents(data.events, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-10T00:00:00Z"), app.toCalendarOverrides(data.overrides));
	const byDay = new Map();
	for (const occurrence of occurrences) {
		const day = occurrence.startsAt.slice(0, 10);
		byDay.set(day, (byDay.get(day) ?? 0) + 1);
	}
	assert.deepEqual([...byDay.entries()], [["2026-11-02", 1], ["2026-11-03", 1], ["2026-11-05", 1], ["2026-11-06", 1], ["2026-11-07", 1]], "web GET expands each day once");

	const feed = await app.feedGet(new Request(`${ORIGIN}/api/calendar/feed?key=${encodeURIComponent(feedKey)}`));
	assert.equal(feed.status, 200);
	const feedBody = await feed.text();
	assert.match(feedBody, /RECURRENCE-ID[^:]*:20261103T110000Z?/);
	assert.match(feedBody, /DTSTART[^:]*:20261103T140000Z?/);
	assert.match(feedBody, /EXDATE[^:]*:20261104T110000Z?/);
	assert.ok(!/RECURRENCE-ID[^:]*:20261103T100000/.test(feedBody));
	const davResource = await dav("GET", "shift-series.ics");
	assert.equal(davResource.status, 200, await davResource.clone().text());
	const davBody = await davResource.text();
	assert.match(davBody, /RECURRENCE-ID[^:]*:20261103T110000Z?/);
	assert.match(davBody, /DTSTART[^:]*:20261103T140000Z?/);
	assert.match(davBody, /EXDATE[^:]*:20261104T110000Z?/);
	assert.ok(!/RECURRENCE-ID[^:]*:20261103T100000/.test(davBody));
});

async function issueSchedulingKey(f, scopes) {
	const key = await app.generateApiKey();
	f.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, 'u1', 'test', ?, ?, ?, 'app', ?, 1)")
		.run(`k_${crypto.randomUUID()}`, key.prefix, key.hash, key.sha256, JSON.stringify(scopes));
	app.clearApiKeyVerificationCache();
	return key.fullKey;
}

function buildParticipantsForTest(entries) {
	const result = {};
	for (const [index, entry] of entries.entries()) result[`p${index + 1}`] = entry;
	return JSON.stringify(result);
}
