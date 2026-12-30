import type { MessageFolder } from "@/hooks/types";
import type { MessageStateSnapshot } from "./actions/types";
import { placeOf } from "./place";

/** The Alle / Ungelesen / Markiert filter that combines with every folder list. */
export type MessageListFilter = "unread" | "starred";

/** The fields that decide which folder lists still contain a message. */
export type MessageMembershipFields = Pick<
	MessageStateSnapshot,
	"status" | "folderId" | "snoozedUntil" | "starred"
> & {
	/** Optional: rows from servers or caches that predate promotions have none. */
	category?: string | null;
	/** Optional: pending read state for the Unread filter. */
	read?: boolean;
};

/** The lists a message can be in: the folders, and the page of a label. */
export type MessageListView = MessageFolder | "label";

function snoozedAt(value: string | null | undefined, now: number): boolean {
	if (!value) return false;
	const time = Date.parse(value);
	return Number.isFinite(time) && time > now;
}

/**
 * Mirrors the server's list filters in `src/app/api/messages/route.ts`.
 * A paginated list only contains rows whose current state matches its query.
 */
export function messageMatchesFolder(
	state: MessageMembershipFields,
	folder: MessageListView,
	folderId?: string | null,
	now = Date.now(),
	/** The Alle / Ungelesen / Markiert filter combined with the list. */
	filter?: MessageListFilter | "all",
): boolean {
	if (!matchesListFilter(state, filter)) return false;
	const place = placeOf(state);
	if (folderId) {
		// A real folder keeps snoozed mail; moving there keeps its snooze.
		return place.kind === "folder" && place.folderId === folderId;
	}
	if (folder === "label") return state.status !== "trash" && state.status !== "spam" && state.status !== "draft";
	if (folder === "starred") return state.starred && state.status !== "trash" && state.status !== "spam";
	if (folder === "inbox") {
		return place.kind === "system"
			&& place.folder === "inbox"
			&& !snoozedAt(state.snoozedUntil, now);
	}
	// Inbox membership above ignores the category on purpose: the mailbox's promotions mode is not known
	// here, so a promotion restored to Inbox in a "separate" mailbox may show in a cached Inbox list until
	// the next refetch.
	if (folder === "promotions") {
		return place.kind === "system"
			&& place.folder === "inbox"
			&& !snoozedAt(state.snoozedUntil, now)
			&& state.category === "promotions";
	}
	if (folder === "snoozed") {
		return place.kind === "system"
			&& place.folder === "inbox"
			&& snoozedAt(state.snoozedUntil, now);
	}
	if (folder === "sent") return place.kind === "system" && place.folder === "sent" && state.status === "sent";
	if (folder === "scheduled") return place.kind === "system" && state.status === "queued";
	if (folder === "drafts") return place.kind === "system" && place.folder === "drafts";
	if (folder === "archived") return place.kind === "system" && place.folder === "archive";
	if (folder === "trash") return place.kind === "system" && place.folder === "trash";
	if (folder === "spam") return place.kind === "system" && place.folder === "spam";
	return false;
}

/** An unknown read/star value keeps the row: only a known mismatch hides it. */
export function matchesListFilter(state: Pick<MessageMembershipFields, "read" | "starred">, filter?: MessageListFilter | "all"): boolean {
	if (filter === "unread") return state.read !== true;
	if (filter === "starred") return state.starred !== false;
	return true;
}

/**
 * Reads the list identity back from the request key so cache ingress can apply
 * membership without the hook passing folder/folderId through every call.
 */
export function getListMembershipContext(
	params: URLSearchParams | string,
): { folder: MessageListView; folderId?: string | null; filter?: MessageListFilter } | null {
	const search = typeof params === "string" ? new URLSearchParams(params) : params;
	const rawFilter = search.get("filter");
	const filter: MessageListFilter | undefined = rawFilter === "unread" || rawFilter === "starred" ? rawFilter : undefined;
	const withFilter = (context: { folder: MessageListView; folderId?: string | null }) => filter ? { ...context, filter } : context;
	const folderId = search.get("folderId");
	if (folderId) return withFilter({ folder: "inbox", folderId });
	if (search.get("labelId") && !search.get("status")) return withFilter({ folder: "label" });
	if (search.get("starred") === "true") return withFilter({ folder: "starred" });
	if (search.get("snoozed") === "true") return withFilter({ folder: "snoozed" });
	if (search.get("scheduled") === "true") return withFilter({ folder: "scheduled" });
	const status = search.get("status");
	const direction = search.get("direction");
	if (direction === "inbound" && status === "received" && search.get("category") === "promotions") return withFilter({ folder: "promotions" });
	if (direction === "inbound" && status === "received") return withFilter({ folder: "inbox" });
	if (direction === "outbound" && status === "sent") return withFilter({ folder: "sent" });
	if (direction === "outbound" && status === "draft") return withFilter({ folder: "drafts" });
	if (status === "archived" || status === "trash" || status === "spam") return withFilter({ folder: status });
	return null;
}

/**
 * Tombstones survive pagination: a row moved from page 2 should return to the
 * same list even if backfill changed the offset before the undo completes.
 */
export function getListMembershipKey(params: URLSearchParams | string): string {
	const search = new URLSearchParams(typeof params === "string" ? params : params.toString());
	search.delete("offset");
	search.delete("limit");
	return search.toString();
}
