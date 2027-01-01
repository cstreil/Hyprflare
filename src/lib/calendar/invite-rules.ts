import { getEmailAddress } from "@/lib/email/address";
import { isValidTimeZone, normalizeTimeZone } from "@/lib/time/utils";
import { parseExcludedOccurrences } from "./recurrence";
import { isIcsAddress, MAX_ICS_ADDRESS } from "./ics";
import type { ParsedInvite } from "./invite";

/**
 * Calendar services that send replies, cancellations and updated invitations for their users from one fixed
 * address instead of the organizer's or guest's own. A message from one of these is trusted only when the
 * receiving side verified DMARC and its ORGANIZER / ATTENDEE fields prove which event and person it is about.
 * iCloud sends every invitation, reply and cancellation from noreply@email.apple.com.
 */
export const CALENDAR_RELAY_ADDRESSES: readonly string[] = ["noreply@email.apple.com"];

export function isKnownCalendarRelay(address: string | null | undefined): boolean {
	const normalized = normalizeInviteSender(address);
	return !!normalized && CALENDAR_RELAY_ADDRESSES.includes(normalized);
}

/**
 * The form `invite_sender` is stored in: the bare address, lower case.
 */
export function normalizeInviteSender(address: string | null | undefined): string {
	return getEmailAddress(address ?? "").trim().toLowerCase();
}

/** One plain mailto address for a REPLY/COUNTER, or null when it is missing or not a single clean address. */
export function singleCalendarAddress(value: string | null | undefined): string | null {
	const address = (value ?? "").trim().replace(/^mailto:/i, "");
	if (!address || address.length > MAX_ICS_ADDRESS || /[\u0000-\u001f\u007f()\\]/.test(address) || !isIcsAddress(address)) return null;
	return address;
}

/**
 * One recipient normaliser shared by web routes and the scheduling planner. A single angle address without
 * spaces (accepted by the old web pattern) is unwrapped and validated by the same ICS address rule as the planner.
 */
export function normalizeCalendarRecipient(value: unknown): string | null {
	if (typeof value !== "string") return null;
	let address = value.trim();
	if (!address) return null;
	if (/^<[^<>\s]+>$/.test(address)) address = address.slice(1, -1);
	return singleCalendarAddress(address);
}

/** Split a list of attendee inputs into sendable addresses; invalid entries are dropped, as the web routes did. */
export function normalizeCalendarRecipients(values: readonly unknown[] | null | undefined): string[] {
	if (!Array.isArray(values)) return [];
	const seen = new Set<string>();
	const recipients: string[] = [];
	for (const value of values) {
		const address = normalizeCalendarRecipient(value);
		if (!address) continue;
		const key = address.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		recipients.push(address);
	}
	return recipients;
}

/**
 * Whether a guest REPLY may be applied to an event. A guest's own address must match the sender, unless the
 * message came from a known calendar relay: then the receiving side must have passed DMARC and the event's
 * organizer must be the user (a reply from a relay for someone else's event is not the user's to record).
 */
export function replyMayAnswer(input: { sender: string; dmarcPassed: boolean; organizerIsUser: boolean; guests: readonly string[]; attendee: string }): boolean {
	const sender = normalizeInviteSender(input.sender);
	const guest = normalizeInviteSender(input.attendee);
	if (!sender || !guest || !input.guests.some((address) => normalizeInviteSender(address) === guest)) return false;
	if (isKnownCalendarRelay(sender)) return input.dmarcPassed && input.organizerIsUser;
	return guest === sender;
}

/**
 * Whether a REQUEST or CANCEL may change an existing event: the stored invitation sender, the stored
 * organizer itself, or a known relay whose DMARC passed, whose message ORGANIZER equals the stored one
 * and whose event the user does not organize. An explicit DMARC failure is refused before this rule.
 */
export function senderMayChangeInviteEvent(input: {
	sender: string;
	messageOrganizer: string | null | undefined;
	dmarcPassed: boolean;
	inviteSender: string | null | undefined;
	organizer: string | null | undefined;
	organizerIsUser: boolean;
	ownAddresses: readonly string[];
}): boolean {
	const sender = normalizeInviteSender(input.sender);
	if (!sender) return false;
	const organizer = normalizeInviteSender(input.organizer);
	if (isKnownCalendarRelay(sender)) {
		if (!input.dmarcPassed || input.organizerIsUser) return false;
		const messageOrganizer = normalizeInviteSender(input.messageOrganizer);
		if (!messageOrganizer || !organizer) return false;
		return messageOrganizer === organizer;
	}
	if (inviteSenderMatches({ inviteSender: input.inviteSender }, sender)) return true;
	if (organizer && sender === organizer) return true;
	return input.organizerIsUser && !organizer && input.ownAddresses.some((address) => normalizeInviteSender(address) === sender);
}

/**
 * Whether `senderAddress` may change an existing invitation event: only the sender stored in `inviteSender` when the
 * row was created. A row without one has no known sender and is never changed by mail (fails closed).
 */
export function inviteSenderMatches(existing: { inviteSender?: string | null }, senderAddress: string): boolean {
	const sender = normalizeInviteSender(senderAddress);
	return !!sender && !!existing.inviteSender && normalizeInviteSender(existing.inviteSender) === sender;
}

/**
 * The recipient's zone for reading all-day, floating and unresolvable-TZID times: the account's saved zone, else the
 * zone of their most recently updated calendar event that has one, else null (unknown). Invalid names are skipped.
 */
export function chooseRecipientZone(userZone: string | null | undefined, latestEventZone: string | null | undefined): string | null {
	for (const zone of [userZone, latestEventZone]) {
		if (zone && isValidTimeZone(zone)) return normalizeTimeZone(zone);
	}
	return null;
}

/**
 * True when an inbound invitation cannot be applied without knowing the recipient's zone: some time in it was read in
 * the fallback zone. Cancelling a whole series and recording a reply use no times, so they never need it.
 */
export function inboundNeedsRecipientZone(invite: Pick<ParsedInvite, "method" | "recurrenceId" | "usedFallbackZone">): boolean {
	if (!invite.usedFallbackZone || invite.method === "REPLY") return false;
	return !(invite.method === "CANCEL" && !invite.recurrenceId);
}

/** Adds one occurrence start (epoch ms, the unit expandCalendarEvents compares) to an excluded_occurrences JSON array. */
export function addExcludedOccurrence(excludedOccurrences: string | null | undefined, occurrence: Date): string {
	const excluded = parseExcludedOccurrences(excludedOccurrences ?? "[]");
	const at = occurrence.getTime();
	return JSON.stringify(excluded.includes(at) ? excluded : [...excluded, at].sort((a, b) => a - b));
}

/** Existing exclusions plus the invitation's EXDATEs, so refreshing a series never brings a cancelled occurrence back. */
export function mergeExcludedOccurrences(excludedOccurrences: string | null | undefined, dates: Date[]): string {
	// One pass: parse once, add everything to a set, sort and stringify once. Folding addExcludedOccurrence over a long
	// EXDATE list would parse and sort the whole array for every date.
	const merged = new Set(parseExcludedOccurrences(excludedOccurrences ?? "[]"));
	for (const date of dates) merged.add(date.getTime());
	return JSON.stringify([...merged].sort((a, b) => a - b));
}

export type InboundInvitePlan =
	| { action: "ignore"; reason: string }
	| { action: "insert" }
	| { action: "update" }
	| { action: "upsert-override"; occurrence: Date }
	| { action: "delete" }
	| { action: "exclude"; occurrence: Date };

type ExistingInviteEvent = { inviteSequence?: number | null };

/**
 * What an incoming REQUEST or CANCEL does to the recipient's calendar, once the sender check has passed.
 * A cancel of one occurrence excludes it; a request about one occurrence upserts an override for it.
 * Anything older than the stored revision (lower SEQUENCE) arrived out of order and is ignored.
 */
export function planInboundInvite(invite: Pick<ParsedInvite, "method" | "recurrenceId" | "sequence">, existing: ExistingInviteEvent | null | undefined): InboundInvitePlan {
	if (invite.method === "CANCEL") {
		if (!existing) return { action: "ignore", reason: "no event" };
		if (existing.inviteSequence != null && invite.sequence < existing.inviteSequence) return { action: "ignore", reason: "stale" };
		return invite.recurrenceId ? { action: "exclude", occurrence: invite.recurrenceId } : { action: "delete" };
	}
	if (invite.method !== "REQUEST") return { action: "ignore", reason: "method" };
	if (invite.recurrenceId) {
		if (!existing) return { action: "ignore", reason: "no event" };
		if (existing.inviteSequence != null && invite.sequence < existing.inviteSequence) return { action: "ignore", reason: "stale" };
		return { action: "upsert-override", occurrence: invite.recurrenceId };
	}
	if (!existing) return { action: "insert" };
	if (existing.inviteSequence != null && invite.sequence < existing.inviteSequence) return { action: "ignore", reason: "stale" };
	return { action: "update" };
}

export type InviteAnswerPlan =
	| { action: "none" }
	| { action: "delete" }
	| { action: "exclude"; occurrence: Date }
	| { action: "upsert-override"; occurrence: Date }
	| { action: "status" }
	| { action: "upsert" };

/**
 * What answering an invitation from the message (Accept, Maybe, Decline, or Remove on a cancellation) does to the
 * calendar. One occurrence: Decline or a cancel excludes it, Accept and Maybe upsert an override for it. The whole
 * series: Decline or a cancel deletes it; Accept and Maybe write the invitation, or only the answer when the calendar
 * already holds a newer revision (higher SEQUENCE) than this message.
 */
export function planInviteAnswer(invite: Pick<ParsedInvite, "method" | "recurrenceId" | "sequence">, response: "accepted" | "tentative" | "declined", existing: ExistingInviteEvent | null | undefined): InviteAnswerPlan {
	const removing = invite.method === "CANCEL" || response === "declined";
	if (invite.recurrenceId) {
		if (!existing) return { action: "none" };
		if (removing) return { action: "exclude", occurrence: invite.recurrenceId };
		// The calendar already holds a newer revision of this series: record the answer without reverting it.
		if (existing.inviteSequence != null && existing.inviteSequence > invite.sequence) return { action: "status" };
		return { action: "upsert-override", occurrence: invite.recurrenceId };
	}
	if (removing) return existing ? { action: "delete" } : { action: "none" };
	if (existing?.inviteSequence != null && existing.inviteSequence > invite.sequence) return { action: "status" };
	return { action: "upsert" };
}
