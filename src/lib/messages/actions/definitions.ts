import type {
	MessageActionSkipReason,
	MessageStateField,
	MessageStateSnapshot,
	ReversibleMessageAction,
} from "./types";

const REVERSIBLE_MESSAGE_STATUSES = new Set(["received", "sent", "draft", "queued", "failed", "trash", "spam", "archived"]);

const reversibleActions = new Set<ReversibleMessageAction>([
	"archive",
	"trash",
	"spam",
	"inbox",
	"folder",
	"label",
	"read",
	"unread",
	"star",
	"unstar",
	"snooze",
	"unsnooze",
]);

export function isReversibleMessageAction(value: unknown): value is ReversibleMessageAction {
	return typeof value === "string" && reversibleActions.has(value as ReversibleMessageAction);
}

/** Status and folder changes need manage access; read and star need read access, as before. */
export function actionNeedsManage(action: ReversibleMessageAction): boolean {
	return action !== "read" && action !== "unread" && action !== "star" && action !== "unstar";
}

/** Types the server reads for an action target; no bodies or internal keys. */
export type MessageActionTarget = {
	id: string;
	mailboxId: string | null;
	direction: "inbound" | "outbound" | string;
	status: string;
	read: boolean;
	starred: boolean;
	folderId: string | null;
	snoozedUntil: Date | string | null;
	/** Never-sent draft: it stays private to its author and cannot become sent mail. */
	privateDraft?: boolean;
	labels?: string[];
};

export function toIsoOrNull(value: Date | string | null | undefined): string | null {
	if (!value) return null;
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	// Timestamps are stored as whole seconds in every dialect.
	return new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString();
}

const sortedLabels = (labels: string[] | undefined) => labels ? [...new Set(labels)].sort() : undefined;
const labelsKey = (labels: string[] | undefined) => JSON.stringify(sortedLabels(labels) ?? null);

export function snapshotMessageState(message: MessageActionTarget): MessageStateSnapshot {
	return {
		status: message.status,
		read: message.read,
		starred: message.starred,
		folderId: message.folderId,
		snoozedUntil: toIsoOrNull(message.snoozedUntil),
		...(message.labels !== undefined ? { labels: sortedLabels(message.labels) } : {}),
	};
}

export function getChangedStateFields(previous: MessageStateSnapshot, applied: MessageStateSnapshot): MessageStateField[] {
	const fields: MessageStateField[] = [];
	// Status and folder together say where a message is: checking or restoring one alone could leave it in two places.
	if (previous.status !== applied.status || previous.folderId !== applied.folderId) fields.push("status", "folderId");
	if (previous.read !== applied.read) fields.push("read");
	if (previous.starred !== applied.starred) fields.push("starred");
	if (previous.snoozedUntil !== applied.snoozedUntil) fields.push("snoozedUntil");
	if (labelsKey(previous.labels) !== labelsKey(applied.labels)) fields.push("labels");
	return fields;
}

export function recordHasChanges(record: { previous: MessageStateSnapshot; applied: MessageStateSnapshot }): boolean {
	return getChangedStateFields(record.previous, record.applied).length > 0;
}

export type MessageActionPatchResult =
	| { patch: Partial<MessageStateSnapshot>; reason?: never }
	| { patch?: never; reason: MessageActionSkipReason };

/** The reversible fields an action writes for one message; never ownership, bodies or attachments. */
export function getMessageActionPatch(
	action: ReversibleMessageAction,
	input: { folderId?: string | null; snoozedUntil?: string | null; add?: string[]; remove?: string[] },
	message: MessageActionTarget,
): MessageActionPatchResult {
	switch (action) {
		case "archive":
			return { patch: { status: "archived", folderId: null } };
		case "trash":
			return { patch: { status: "trash", folderId: null } };
		case "spam":
			return message.direction === "inbound"
				? { patch: { status: "spam", folderId: null } }
				: { reason: "not_applicable" };
		case "inbox":
			// A never-sent draft returns to Drafts; queued (scheduled) mail stays queued.
			if (message.privateDraft) return { patch: { status: "draft", folderId: null, snoozedUntil: null } };
			if (message.status === "queued") return { patch: { status: "queued", folderId: null, snoozedUntil: null } };
			// Outbound mail returns to Sent; marking it received would hide it from every list.
			return { patch: { status: message.direction === "outbound" ? "sent" : "received", folderId: null, snoozedUntil: null } };
		case "folder": {
			if (!input.folderId) return { reason: "invalid_target" };
			// Drafts are not mail yet; archive, spam and trash can be filed again. The status
			// follows the message's direction so sent mail does not land in the Inbox, and a
			// snooze is kept, as the folder action always did.
			if (message.privateDraft || message.status === "draft" || message.status === "template" || !["received", "sent", "archived", "spam", "trash"].includes(message.status)) {
				return { reason: "not_applicable" };
			}
			return { patch: { status: message.direction === "outbound" ? "sent" : "received", folderId: input.folderId } };
		}
		case "label": {
			const add = Array.isArray(input.add) ? input.add : [];
			const remove = Array.isArray(input.remove) ? input.remove : [];
			if (add.length === 0 && remove.length === 0) return { reason: "invalid_target" };
			const labels = new Set(message.labels ?? []);
			for (const id of remove) labels.delete(id);
			for (const id of add) labels.add(id);
			return { patch: { labels: [...labels].sort() } };
		}
		case "read":
			return { patch: { read: true } };
		case "unread":
			return { patch: { read: false } };
		case "star":
			return { patch: { starred: true } };
		case "unstar":
			return { patch: { starred: false } };
		case "snooze": {
			const snoozedUntil = parseFutureDate(input.snoozedUntil);
			if (!snoozedUntil || message.direction !== "inbound") return { reason: "invalid_target" };
			return { patch: { snoozedUntil } };
		}
		case "unsnooze":
			return message.direction === "inbound"
				? { patch: { snoozedUntil: null } }
				: { reason: "not_applicable" };
	}
}

function parseFutureDate(value: string | null | undefined): string | null {
	if (typeof value !== "string") return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime()) || date <= new Date()) return null;
	return new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString();
}

export function isValidReversibleStatus(status: unknown): status is string {
	return typeof status === "string" && REVERSIBLE_MESSAGE_STATUSES.has(status);
}

function isStateSnapshot(value: unknown): value is MessageStateSnapshot {
	if (!value || typeof value !== "object") return false;
	const state = value as Partial<MessageStateSnapshot>;
	return typeof state.status === "string"
		&& typeof state.read === "boolean"
		&& typeof state.starred === "boolean"
		&& (typeof state.folderId === "string" || state.folderId === null)
		&& (typeof state.snoozedUntil === "string" || state.snoozedUntil === null)
		&& (state.labels === undefined || (Array.isArray(state.labels) && state.labels.every((id) => typeof id === "string")));
}

function fieldsMatch(
	left: MessageStateSnapshot,
	right: MessageStateSnapshot,
	fields: MessageStateField[],
): boolean {
	return fields.every((field) => field === "labels" ? labelsKey(left.labels) === labelsKey(right.labels) : left[field] === right[field]);
}

export type UndoAccess = { canRead: boolean; canManage: boolean; /** May add and remove labels (send_on_behalf and above). */ canLabel?: boolean };

export type UndoRecordPlan =
	| { id: string; patch: Partial<MessageStateSnapshot>; fields: MessageStateField[] }
	| { id: string; reason: MessageActionSkipReason };

/**
 * Restores only the fields the action changed, and only while they still hold
 * its result, so a later action is never clobbered.
 */
export function planUndoRecord(
	record: { id: string; mailboxId: string | null; previous: MessageStateSnapshot; applied: MessageStateSnapshot },
	current: MessageActionTarget,
	access: UndoAccess,
	folderMailboxId: string | null | undefined,
): UndoRecordPlan {
	if (record.id !== current.id) return { id: record.id, reason: "not_found" };
	if (!record.mailboxId || record.mailboxId !== current.mailboxId) return { id: record.id, reason: "forbidden" };
	if (!isStateSnapshot(record.previous) || !isStateSnapshot(record.applied)) {
		return { id: record.id, reason: "invalid_target" };
	}

	const fields = getChangedStateFields(record.previous, record.applied);
	if (fields.length === 0) return { id: record.id, reason: "not_applicable" };

	const needsManage = fields.some((field) => field === "status" || field === "folderId" || field === "snoozedUntil");
	const needsLabels = fields.includes("labels");
	if (!access.canRead || (needsManage && !access.canManage) || (needsLabels && !(access.canManage || access.canLabel))) return { id: record.id, reason: "forbidden" };

	if (fields.includes("status") && !isValidReversibleStatus(record.previous.status)) {
		return { id: record.id, reason: "invalid_target" };
	}
	if (fields.includes("folderId") && record.previous.folderId !== null) {
		if (!folderMailboxId || folderMailboxId !== current.mailboxId) return { id: record.id, reason: "invalid_target" };
	}
	if (fields.includes("snoozedUntil") && record.previous.snoozedUntil !== null) {
		if (current.direction !== "inbound" || Number.isNaN(new Date(record.previous.snoozedUntil).getTime())) {
			return { id: record.id, reason: "invalid_target" };
		}
	}

	const currentState = snapshotMessageState(current);
	if (!fieldsMatch(currentState, record.applied, fields)) return { id: record.id, reason: "stale" };
	if (fields.includes("labels") && (!Array.isArray(record.previous.labels) || !Array.isArray(record.applied.labels))) {
		return { id: record.id, reason: "invalid_target" };
	}

	const patch: Partial<MessageStateSnapshot> = {};
	for (const field of fields) {
		patch[field] = record.previous[field] as never;
	}
	return { id: record.id, patch, fields };
}
