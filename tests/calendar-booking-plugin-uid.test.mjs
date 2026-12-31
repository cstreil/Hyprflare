import assert from "node:assert/strict";
import test from "node:test";
import { publicBookingFixture } from "../extensions/plugin-app-booking/tests/public-booking-fixture.mjs";

test("the unchanged booking 1.1.0 public route accepts a bookEvents uid string", async (t) => {
	const fixture = await publicBookingFixture(t);
	// A newer Calendar service returns the shared uid string; the released route only checks truthiness and must keep working.
	globalThis.publicBookingFixture.calendar.bookEvents = async () => "bkg_shared@mailflare";
	const listing = await fixture.list();
	assert.equal(listing.status, 200);
	const [slot] = (await listing.json()).slots;
	assert.ok(slot);
	const booked = await fixture.book(slot.startsAt);
	assert.equal(booked.status, 200);
	assert.deepEqual(await booked.json(), { booked: true, startsAt: slot.startsAt, endsAt: slot.endsAt });
	assert.deepEqual(await fixture.rows("SELECT guest_email, status FROM bookings"), [{ guest_email: "guest@example.net", status: "confirmed" }]);
	const confirmation = fixture.messages.find((message) => message.to === "guest@example.net");
	assert.ok(confirmation?.attachments?.[0]?.content, "confirmation still carries an invite.ics");
	const ics = new TextDecoder().decode(confirmation.attachments[0].content);
	assert.match(ics, /\r?\nUID:/);
});
