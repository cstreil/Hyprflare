import { normalizeInviteSender } from "./invite-rules";

/** The row fields that decide whether the user owns an event or merely received an invitation. */
export type CalendarOriginEvent = {
	id?: string | null;
	organizer?: string | null;
	inviteSender?: string | null;
	responseStatus?: string | null;
	inviteMessageId?: string | null;
	attendees?: string | readonly string[] | null;
};

export type CalendarOriginOptions = {
	/** Organizer read from a stored CalDAV body when the organizer column is empty. */
	organizerFromBody?: string | null;
	/** Explicit attendee addresses when the row carries a participants map instead of attendees. */
	attendees?: readonly string[] | null;
};

function attendeeAddresses(value: CalendarOriginEvent["attendees"]): string[] {
	if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
	if (typeof value !== "string" || !value.trim()) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
	} catch {
		return [];
	}
}

/**
 * One origin decision for web routes, JMAP, DELETE and account transfer (design section 5.9).
 * Received invitation rows carry a response status or invitation message id; an invitee copy stored by
 * CalDAV with someone else's organizer is not the user's event. An imported event (`ics_`) without those
 * markers and an event organized from a shared mailbox (whose address is in the user's own addresses)
 * remain the user's own event, so later edits and cancellations keep mailing as before.
 */
export function calendarEventIsOrigin(
	row: CalendarOriginEvent | null | undefined,
	ownAddresses: Iterable<string> | null | undefined,
	options: CalendarOriginOptions = {},
): boolean {
	if (!row) return true;
	const own = new Set<string>();
	for (const address of ownAddresses ?? []) {
		const normalized = normalizeInviteSender(address);
		if (normalized) own.add(normalized);
	}
	const organizer = normalizeInviteSender(row.organizer ?? "") || normalizeInviteSender(options.organizerFromBody ?? "");
	const hasInviteMarkers = row.responseStatus != null || row.inviteMessageId != null;
	if (organizer) {
		if (own.has(organizer)) return true;
		if (hasInviteMarkers) return false;
		// Imported events had no invitation markers on the web route, so main mailed them; changes inside the
		// same stored UID stay origin mails.
		if (typeof row.id === "string" && row.id.startsWith("ics_")) return true;
		return false;
	}
	if (hasInviteMarkers) {
		// Flat invitation rows keep the organizer first in their attendee list.
		const attendees = options.attendees ?? attendeeAddresses(row.attendees);
		const first = attendees.map((address) => normalizeInviteSender(address)).find((address) => !!address && address.includes("@"));
		return !!first && own.has(first);
	}
	// Plain web/booking/import rows without an organizer belong to their owner.
	return true;
}

export function calendarEventIsReceived(
	row: CalendarOriginEvent | null | undefined,
	ownAddresses: Iterable<string> | null | undefined,
	options: CalendarOriginOptions = {},
): boolean {
	return !calendarEventIsOrigin(row, ownAddresses, options);
}
