import type { RuleActions, RuleCondition, RuleMatchMode, RuleOperator } from "@/lib/email/rule-definition";

export type RuleFolder = {
	id: string;
	name: string;
	parentId?: string | null;
	color?: string;
	sortOrder?: number;
};

export type RuleLabel = {
	id: string;
	name: string;
	color: string;
};

/** A mailbox rule row with the normalized fields `GET /api/routing-rules` returns. */
export type InboxRule = {
	id: string;
	/** The old columns stay for compatibility; new rules may have empty strings here. */
	pattern: string;
	matchField: string;
	matchOperator: RuleOperator;
	matchValue: string;
	action: "store" | "forward" | "reject" | "spam" | "trash";
	folderId: string | null;
	labelIds: string[];
	enabled?: boolean;
	forwardTo: string | null;
	keepCopy: boolean;
	priority: number;
	name?: string | null;
	/** Normalized definition fields. */
	match: RuleMatchMode;
	conditions: RuleCondition[];
	actions: RuleActions;
	continueRules: boolean;
};

/** Old API body; kept so existing callers and the legacy dialog keep working. */
export type InboxRuleInput = {
	mailboxId: string;
	matchField: "email" | "content" | "title" | "mail_type";
	matchOperator: "contains" | "exact";
	matchValue: string;
	destination: string;
	/** Labels to add; may be set together with a folder destination. */
	labelIds?: string[];
	forwardTo?: string;
	keepCopy?: boolean;
	priority: number;
	/** Step-up grant, sent when the server asks to confirm a forward to an outside address. */
	stepUpToken?: string;
};

export type InboxRulesResponse = {
	rules: InboxRule[];
	error?: string;
};

export type RuleFoldersResponse = {
	folders: RuleFolder[];
	error?: string;
};

export type RuleLabelsResponse = {
	labels: RuleLabel[];
	error?: string;
};
