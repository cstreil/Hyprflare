/** A label of one mailbox. Its keyword is what JMAP exposes. */
export type Label = {
	id: string;
	userId: string;
	mailboxId: string;
	name: string;
	color: string;
	keyword: string;
	sortOrder: number;
	createdAt: Date;
};

/** A label on a row or an open message. */
export type LabelChip = { id: string; name: string; color: string };

export type LabelErrorCode = "name_taken" | "name_invalid" | "keyword_taken" | "not_found" | "too_many";

export type NewLabel = {
	mailboxId: string;
	userId: string;
	name: string;
	color?: string;
	keyword?: string;
};

export type LabelUpdate = {
	name?: string;
	color?: string;
	sortOrder?: number;
	keyword?: string;
};

export type LabelCount = { total: number; unread: number };
