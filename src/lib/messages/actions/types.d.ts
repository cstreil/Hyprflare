/** The synthetic action a rule batch carries; its records may mix place, labels, read and star. */
export type RuleBatchMessageAction = "rule-apply";

export type UndoableMessageAction = ReversibleMessageAction | RuleBatchMessageAction;

/** Explicit message actions whose effect can be reverted from the undo toast. */
export type ReversibleMessageAction =
	| "archive"
	| "trash"
	| "spam"
	| "inbox"
	| "folder"
	| "label"
	| "read"
	| "unread"
	| "star"
	| "unstar"
	| "snooze"
	| "unsnooze";

/** The message fields an action may change. Undo restores only the fields it changed. */
export type MessageStateSnapshot = {
	status: string;
	read: boolean;
	starred: boolean;
	folderId: string | null;
	snoozedUntil: string | null;
	/** Present on label action records: the message's label ids, sorted. */
	labels?: string[];
};

export type MessageStateField = keyof MessageStateSnapshot;

/** One successfully applied message, with the server-confirmed before and after states. */
export type MessageActionRecord = {
	id: string;
	mailboxId: string | null;
	previous: MessageStateSnapshot;
	applied: MessageStateSnapshot;
};

export type MessageActionSkipReason =
	| "not_found"
	| "forbidden"
	| "not_applicable"
	| "invalid_target"
	| "stale"
	| "failed";

export type MessageActionSkipped = {
	id: string;
	reason: MessageActionSkipReason;
};

export type MessageActionInput = {
	action: ReversibleMessageAction;
	messageIds: string[];
	folderId?: string | null;
	snoozedUntil?: string | null;
	/** Label action: labels to put on, and take off. */
	add?: string[];
	remove?: string[];
};

export type MessageActionResponse = {
	ok: true;
	action: ReversibleMessageAction;
	applied: MessageActionRecord[];
	skipped: MessageActionSkipped[];
	/** Signed, short-lived proof of the server-confirmed previous states. */
	undoToken?: string;
};

export type UndoMessageActionResponse = {
	ok: true;
	action: UndoableMessageAction;
	restored: string[];
	skipped: MessageActionSkipped[];
};

/** Payload carried by the signed undo token; never trusted from the request body directly. */
export type MessageUndoTokenPayload = {
	v: 2;
	issuedAt: number;
	action: UndoableMessageAction;
	/** The session user who received the token; another user cannot redeem it. */
	userId: string;
	/** Single-use claim key. */
	nonce: string;
	records: MessageActionRecord[];
};

export type MessageActionRequestOptions = {
	/** Show the independent undo toast. Defaults to true for explicit actions. */
	undo?: boolean;
	/** Suppress the global cache/change event; the caller owns optimistic state. */
	notify?: boolean;
};

export type MessageActionTransportBody =
	| ({
			op: "apply";
	  } & MessageActionInput)
	| {
			op: "undo";
			token: string;
	  };
