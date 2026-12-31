import { getEmailAddress, parseEmailAddressParts, splitEmailAddressList } from "@/lib/email/address";
import { isBulkMail, type MailHeaders } from "@/lib/email/bulk-mail";
import { MAIL_TYPE_BULK } from "@/lib/email/mail-type-rule";
import { isBacktrackingRisk, MAX_REGEX_INPUT } from "@/lib/email/rule-regex-utils";

/** What a mailbox rule condition can look at. Domain rules keep their own smaller set. */
export type RuleField =
	| "email"
	| "sender"
	| "sender_name"
	| "recipient"
	| "title"
	| "content"
	| "attachment"
	| "size"
	| "mail_type";

/** Text operators, plus the operators for attachment, size and mail type. `regex` only lives on old rows. */
export type RuleOperator =
	| "contains"
	| "not_contains"
	| "exact"
	| "not_exact"
	| "starts_with"
	| "ends_with"
	| "is"
	| "is_not"
	| "greater"
	| "less"
	| "regex";

export type RuleTextOperator = "contains" | "not_contains" | "exact" | "not_exact" | "starts_with" | "ends_with";
export type RuleMatchMode = "all" | "any";

export type RuleCondition = { field: RuleField; operator: RuleOperator; value: string };
export type RuleConditions = { match: RuleMatchMode; items: RuleCondition[] };

export type RulePlace = "inbox" | "archive" | "spam" | "trash" | `folder:${string}` | null;

export type RuleActions = {
	place: RulePlace;
	labelIds: string[];
	markRead: boolean;
	star: boolean;
	forwardTo: string | null;
	keepCopy: boolean;
};

/** The API shape for a mailbox rule, as described in implementations/RULES.md. */
export type RuleDefinition = {
	mailboxId: string;
	name?: string | null;
	enabled?: boolean;
	match: RuleMatchMode;
	conditions: RuleCondition[];
	actions: RuleActions;
	continueRules: boolean;
	stepUpToken?: string;
};

/** Stored `options` JSON: only true values, null when none. */
export type RuleOptions = { archive?: true; markRead?: true; star?: true; continue?: true };

export type RuleFieldKind = "text" | "attachment" | "size" | "mail_type";

export const RULE_TEXT_OPERATORS: RuleTextOperator[] = [
	"contains",
	"not_contains",
	"exact",
	"not_exact",
	"starts_with",
	"ends_with",
];

export const RULE_FIELDS: RuleField[] = [
	"email",
	"sender",
	"sender_name",
	"recipient",
	"title",
	"content",
	"attachment",
	"size",
	"mail_type",
];

export const RULE_FIELD_KINDS: Record<RuleField, RuleFieldKind> = {
	email: "text",
	sender: "text",
	sender_name: "text",
	recipient: "text",
	title: "text",
	content: "text",
	attachment: "attachment",
	size: "size",
	mail_type: "mail_type",
};

/** The operators the dialog offers for each field. Old `regex` rows are read, never newly created. */
export const RULE_FIELD_OPERATORS: Record<RuleField, RuleOperator[]> = {
	email: [...RULE_TEXT_OPERATORS],
	sender: [...RULE_TEXT_OPERATORS],
	sender_name: [...RULE_TEXT_OPERATORS],
	recipient: [...RULE_TEXT_OPERATORS],
	title: [...RULE_TEXT_OPERATORS],
	content: [...RULE_TEXT_OPERATORS],
	attachment: ["is", "is_not"],
	size: ["greater", "less"],
	mail_type: ["is", "is_not"],
};

/** Bounds the API, the dialog and stored definitions rely on. */
export const RULE_LIMITS = {
	minConditions: 1,
	maxConditions: 10,
	maxConditionValueLength: 500,
	maxNameLength: 120,
	maxRulesPerMailbox: 100,
	maxLabelIds: 50,
	maxForwardToLength: 320,
	maxRuleIdLength: 160,
} as const;

/** What a rule is matched against, for arriving mail and for stored messages through Apply. */
export type RuleMatchContext = {
	/** Envelope sender (MAIL FROM). Only considered for the sender/email fields when `includeEnvelopeSender` is set. */
	envelopeFrom?: string | null;
	/** From header, possibly with a display name. */
	fromAddress?: string | null;
	/** Display name of the From header, when parsed separately. */
	fromName?: string | null;
	/** Envelope recipient. */
	envelopeTo?: string | null;
	/** Full To header (one or several addresses). */
	headerTo?: string | null;
	/** Full Cc header (one or several addresses). */
	headerCc?: string | null;
	subject?: string | null;
	/** undefined means "not available in this phase", so a content rule never matches. */
	content?: string | null;
	headers?: MailHeaders | null;
	/** undefined means "not available in this phase"; false means no real attachment. */
	hasAttachment?: boolean;
	/** Whole message size in KB; null/undefined means unknown. */
	sizeKb?: number | null;
	/** Forward matching considers the envelope sender as well as the From header, as it always did. */
	includeEnvelopeSender?: boolean;
	/** Forward phase fail-safe: negative conditions on missing or undecodable values never match. */
	forwardSafe?: boolean;
	subjectDecodeFailed?: boolean;
	senderNameDecodeFailed?: boolean;
};

export type StoredRuleColumns = {
	pattern: string;
	matchField: string;
	matchOperator: string;
	matchValue: string;
	action: "store" | "forward" | "spam" | "trash";
	folderId: string | null;
	labelIds: string;
	forwardTo: string | null;
	keepCopy: boolean;
	conditions: string | null;
	options: string | null;
};

export type RuleRowLike = {
	pattern?: string | null;
	matchField?: string | null;
	matchOperator?: string | null;
	matchValue?: string | null;
	action?: string | null;
	folderId?: string | null;
	labelIds?: string | null;
	forwardTo?: string | null;
	keepCopy?: boolean | null;
	conditions?: string | null;
	options?: string | null;
};

export type NormalizedRuleView = {
	match: RuleMatchMode;
	conditions: RuleCondition[];
	actions: RuleActions;
	continueRules: boolean;
};

export class RuleDefinitionError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "RuleDefinitionError";
	}
}

// The old mailbox-rule API never accepted "recipient"; its old matcher sees only the envelope recipient.
const LEGACY_FIELDS = new Set<RuleField>(["email", "content", "title", "sender", "mail_type"]);
const LEGACY_OPERATORS = new Set<RuleOperator>(["contains", "exact", "starts_with", "ends_with"]);
const NEGATIVE_OPERATORS = new Set<RuleOperator>(["not_contains", "not_exact", "is_not"]);

export function isRuleField(value: unknown): value is RuleField {
	return typeof value === "string" && (RULE_FIELDS as string[]).includes(value);
}

export function isRuleOperator(value: unknown): value is RuleOperator {
	if (typeof value !== "string") return false;
	if (value === "regex") return true;
	return RULE_TEXT_OPERATORS.includes(value as RuleTextOperator)
		|| value === "is" || value === "is_not" || value === "greater" || value === "less";
}

export function isRuleOperatorForField(field: RuleField, operator: RuleOperator): boolean {
	return RULE_FIELD_OPERATORS[field].includes(operator);
}

function parseStoredLabelIds(value: string | null | undefined): string[] {
	if (!value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];
	} catch {
		return [];
	}
}

export function parseRuleOptionsColumn(value: string | null | undefined): RuleOptions {
	if (!value) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const source = parsed as Record<string, unknown>;
		const options: RuleOptions = {};
		if (source.archive === true) options.archive = true;
		if (source.markRead === true) options.markRead = true;
		if (source.star === true) options.star = true;
		if (source.continue === true) options.continue = true;
		return options;
	} catch {
		return {};
	}
}

function legacyCondition(row: RuleRowLike): RuleCondition | null {
	const field = isRuleField(row.matchField) ? row.matchField : "email";
	let operator: RuleOperator = isRuleOperator(row.matchOperator) ? row.matchOperator : "contains";
	const value = String(row.matchValue ?? row.pattern ?? "").trim();
	if (field === "mail_type") {
		// Mail-type rows always mean "is bulk", whatever old operator they carry.
		operator = "is";
	}
	return { field, operator, value };
}

/** The condition set of a row, from `conditions` when present and from the old columns otherwise. */
export function conditionsFromRow(row: RuleRowLike): RuleConditions {
	if (row.conditions && row.conditions.trim()) {
		try {
			const parsed: unknown = JSON.parse(row.conditions);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const source = parsed as { match?: unknown; items?: unknown };
				const match: RuleMatchMode = source.match === "any" ? "any" : "all";
				const items = Array.isArray(source.items)
					? source.items
						.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
						.map((item) => ({
							field: typeof item.field === "string" ? (item.field as RuleField) : ("" as RuleField),
							operator: typeof item.operator === "string" ? (item.operator as RuleOperator) : ("" as RuleOperator),
							value: typeof item.value === "string" ? item.value : String(item.value ?? ""),
						}))
					: [];
				return { match, items };
			}
		} catch {
			return { match: "all", items: [] };
		}
		return { match: "all", items: [] };
	}
	const condition = legacyCondition(row);
	return { match: "all", items: condition ? [condition] : [] };
}

/** Actions of a row, normalized to the definition's shape. */
export function actionsFromRow(row: RuleRowLike): RuleActions {
	const action = row.action === "forward" || row.action === "spam" || row.action === "trash" ? row.action : "store";
	const options = parseRuleOptionsColumn(row.options);
	if (action === "spam" || action === "trash") {
		return { place: action, labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false };
	}
	const forwardTo = action === "forward" && row.forwardTo?.trim() ? row.forwardTo.trim() : null;
	if (forwardTo && !row.keepCopy) {
		// A forward without a copy acts on the forwarded mail only; there is no copy to file or flag.
		return { place: null, labelIds: [], markRead: false, star: false, forwardTo, keepCopy: false };
	}
	let place: RulePlace = null;
	if (row.folderId) place = `folder:${row.folderId}`;
	else if (options.archive) place = "archive";
	return {
		place,
		labelIds: parseStoredLabelIds(row.labelIds),
		markRead: options.markRead === true,
		star: options.star === true,
		forwardTo,
		keepCopy: forwardTo ? true : false,
	};
}

/** Row fields plus the normalized definition fields the rule list returns. */
export function normalizeRuleRow<T extends RuleRowLike>(row: T): T & NormalizedRuleView & { labelIds: string[] } {
	const conditions = conditionsFromRow(row);
	const options = parseRuleOptionsColumn(row.options);
	return {
		...row,
		labelIds: parseStoredLabelIds(row.labelIds),
		match: conditions.match,
		conditions: conditions.items,
		actions: actionsFromRow(row),
		continueRules: options.continue === true,
	};
}

export function normalizeConditionValue(field: RuleField, operator: RuleOperator, value: string): string {
	const trimmed = typeof value === "string" ? value.trim() : "";
	if (field === "attachment") return "";
	if (field === "mail_type") return trimmed.toLowerCase();
	if (field === "size") {
		const number = Number(trimmed);
		return trimmed !== "" && Number.isFinite(number) ? String(number) : trimmed;
	}
	void operator;
	return trimmed;
}

function canonicalLabelIds(ids: unknown): string[] {
	if (!Array.isArray(ids)) return [];
	const result: string[] = [];
	for (const id of ids) {
		if (typeof id !== "string") continue;
		const trimmed = id.trim();
		if (!trimmed || result.includes(trimmed)) continue;
		result.push(trimmed);
	}
	return result;
}

/**
 * Checks and canonicalizes a definition. Spam and Trash drop every other action, a forward
 * without a copy drops the actions that only make sense on the copy, and "inbox" becomes null.
 * `allowRegex` keeps a regular expression that an existing rule already stores (for example a
 * generated domain block rule); new rules and edited patterns are still refused.
 */
export function normalizeRuleDefinition(definition: RuleDefinition, options: { allowRegex?: boolean } = {}): RuleDefinition {
	const name = definition.name === undefined || definition.name === null ? null : String(definition.name).trim();
	if (name && name.length > RULE_LIMITS.maxNameLength) {
		throw new RuleDefinitionError("name_too_long", `A rule name can be at most ${RULE_LIMITS.maxNameLength} characters`);
	}
	if (definition.match !== "all" && definition.match !== "any") {
		throw new RuleDefinitionError("invalid_match", 'Match must be "all" or "any"');
	}
	if (!Array.isArray(definition.conditions) || definition.conditions.length < RULE_LIMITS.minConditions || definition.conditions.length > RULE_LIMITS.maxConditions) {
		throw new RuleDefinitionError("conditions_count", `A rule needs 1 to ${RULE_LIMITS.maxConditions} conditions`);
	}
	const conditions: RuleCondition[] = [];
	for (const raw of definition.conditions) {
		const field = raw?.field;
		const operator = raw?.operator;
		if (!isRuleField(field)) throw new RuleDefinitionError("invalid_field", "Unknown condition field");
		const regexAllowed = operator === "regex" && options.allowRegex === true && RULE_FIELD_KINDS[field] === "text";
		if (!isRuleOperator(operator) || (operator === "regex" && !regexAllowed) || (operator !== "regex" && !isRuleOperatorForField(field, operator))) {
			throw new RuleDefinitionError("invalid_operator", "That operator does not fit the field");
		}
		if (typeof raw.value !== "string" && typeof raw.value !== "number") {
			throw new RuleDefinitionError("invalid_value", "Condition value is required");
		}
		const value = normalizeConditionValue(field, operator, String(raw.value));
		if (value.length > RULE_LIMITS.maxConditionValueLength) {
			throw new RuleDefinitionError("value_too_long", `A condition value can be at most ${RULE_LIMITS.maxConditionValueLength} characters`);
		}
		if (field === "mail_type") {
			if (value !== MAIL_TYPE_BULK) throw new RuleDefinitionError("invalid_value", 'Mail type must be "bulk"');
		} else if (field === "size") {
			if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
				throw new RuleDefinitionError("invalid_value", "Message size must be a number in KB");
			}
		} else if (field !== "attachment" && !value) {
			throw new RuleDefinitionError("invalid_value", "Condition value is required");
		}
		conditions.push({ field, operator, value });
	}

	const rawActions = definition.actions ?? ({} as RuleActions);
	const forwardTo = typeof rawActions.forwardTo === "string" && rawActions.forwardTo.trim() ? rawActions.forwardTo.trim() : null;
	if (forwardTo && forwardTo.length > RULE_LIMITS.maxForwardToLength) {
		throw new RuleDefinitionError("invalid_forward", "Forwarding address is too long");
	}
	if (forwardTo && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(forwardTo)) {
		throw new RuleDefinitionError("invalid_forward", "Enter a valid forwarding address");
	}
	let place: RulePlace = rawActions.place === "inbox" || rawActions.place === undefined ? null : rawActions.place;
	if (typeof place === "string" && place.startsWith("folder:")) {
		if (!place.slice("folder:".length)) place = null;
	} else if (place !== null && place !== "archive" && place !== "spam" && place !== "trash") {
		throw new RuleDefinitionError("invalid_place", "Unknown destination");
	}
	let labelIds = canonicalLabelIds(rawActions.labelIds);
	if (labelIds.length > RULE_LIMITS.maxLabelIds) {
		throw new RuleDefinitionError("too_many_labels", `A rule can add at most ${RULE_LIMITS.maxLabelIds} labels`);
	}
	let markRead = rawActions.markRead === true;
	let star = rawActions.star === true;
	let keepCopy = rawActions.keepCopy === true && forwardTo !== null;
	let continueRules = definition.continueRules === true;

	if (place === "spam" || place === "trash") {
		// Spam and Trash exclude every other action.
		labelIds = [];
		markRead = false;
		star = false;
		keepCopy = false;
		continueRules = false;
		return finish({ ...definition, name, conditions, actions: { place, labelIds, markRead, star, forwardTo: null, keepCopy: false }, continueRules });
	}
	if (forwardTo && !keepCopy) {
		place = null;
		labelIds = [];
		markRead = false;
		star = false;
	}
	if (forwardTo) {
		const forwardFields = new Set(["content", "attachment", "size"]);
		const unsupported = conditions.some((condition) => forwardFields.has(condition.field));
		if (unsupported) {
			throw new RuleDefinitionError("forward_condition_unsupported", "Forwarding rules cannot match on message content, attachments or size");
		}
		if (!keepCopy && conditions.some((condition) => condition.field === "mail_type")) {
			throw new RuleDefinitionError("mail_type_unsafe_action", 'A mail type rule must keep a copy when forwarding');
		}
	}
	const hasAction = place !== null || labelIds.length > 0 || markRead || star || forwardTo !== null;
	if (!hasAction) throw new RuleDefinitionError("action_required", "A rule needs at least one action");
	return finish({
		...definition,
		name,
		conditions,
		actions: { place, labelIds, markRead, star, forwardTo, keepCopy: forwardTo ? keepCopy : false },
		continueRules,
	});
}

function finish(definition: RuleDefinition): RuleDefinition {
	const result: RuleDefinition = {
		mailboxId: definition.mailboxId,
		name: definition.name ?? null,
		enabled: definition.enabled !== false,
		match: definition.match,
		conditions: definition.conditions,
		actions: definition.actions,
		continueRules: definition.continueRules,
	};
	if (definition.stepUpToken !== undefined) result.stepUpToken = definition.stepUpToken;
	return result;
}

function legacyExpressible(definition: RuleDefinition): boolean {
	// "any" with one condition matches the same, but the old columns cannot record the choice.
	if (definition.match !== "all") return false;
	if (definition.conditions.length !== 1) return false;
	const [condition] = definition.conditions;
	if (!LEGACY_FIELDS.has(condition.field)) return false;
	if (condition.field === "mail_type") {
		if (condition.operator !== "is" || condition.value.toLowerCase() !== MAIL_TYPE_BULK) return false;
	} else if (condition.operator !== "regex" && !LEGACY_OPERATORS.has(condition.operator)) {
		return false;
	}
	const { actions } = definition;
	if (definition.continueRules || actions.markRead || actions.star || actions.place === "archive") return false;
	if (actions.forwardTo) {
		// The old server ignores filing, labels and flags on a forward copy, so only a plain forward is safe.
		return actions.place === null && actions.labelIds.length === 0;
	}
	return true;
}

/** The `routing_rules` columns for a definition, including the legacy-safe form for old servers. */
export function toStoredRuleColumns(definition: RuleDefinition): StoredRuleColumns {
	const { conditions, actions } = definition;
	const [first] = conditions;
	const legacy = legacyExpressible(definition);
	const forwardTo = actions.forwardTo;
	let action: StoredRuleColumns["action"];
	if (forwardTo) action = "forward";
	else if (actions.place === "spam" || actions.place === "trash") action = actions.place;
	else action = "store";
	const folderId = typeof actions.place === "string" && actions.place.startsWith("folder:")
		? actions.place.slice("folder:".length)
		: null;
	const options: RuleOptions = {};
	if (actions.place === "archive") options.archive = true;
	if (actions.markRead) options.markRead = true;
	if (actions.star) options.star = true;
	if (definition.continueRules) options.continue = true;
	const optionsJson = Object.keys(options).length > 0 ? JSON.stringify(options) : null;

	if (legacy) {
		const isMailType = first.field === "mail_type";
		const value = isMailType ? MAIL_TYPE_BULK : first.value.trim();
		return {
			pattern: value,
			matchField: first.field,
			matchOperator: isMailType ? "contains" : first.operator,
			matchValue: value,
			action,
			folderId: action === "forward" ? null : folderId,
			labelIds: JSON.stringify(action === "forward" ? [] : actions.labelIds),
			forwardTo: action === "forward" ? forwardTo : null,
			keepCopy: action === "forward" ? actions.keepCopy : false,
			conditions: null,
			options: null,
		};
	}

	const firstField = isRuleField(first.field) ? first.field : "email";
	const firstOperator = isRuleOperator(first.operator) ? first.operator : "contains";
	return {
		pattern: "",
		matchField: firstField,
		matchOperator: firstOperator,
		matchValue: "",
		action,
		folderId: action === "forward" && !actions.keepCopy ? null : folderId,
		labelIds: JSON.stringify(actions.labelIds),
		forwardTo: action === "forward" ? forwardTo : null,
		keepCopy: action === "forward" ? actions.keepCopy : false,
		conditions: JSON.stringify({ match: definition.match, items: conditions }),
		options: optionsJson,
	};
}

function fieldValues(field: RuleField, context: RuleMatchContext): string[] | null {
	const addresses = (value: string | null | undefined) => splitEmailAddressList(value)
		.map((entry) => getEmailAddress(entry).trim().toLowerCase())
		.filter(Boolean);
	switch (field) {
		case "sender": {
			const sender = addresses(context.fromAddress ?? null);
			if (context.includeEnvelopeSender) sender.push(...addresses(context.envelopeFrom ?? null));
			if (sender.length === 0 && !context.includeEnvelopeSender) sender.push(...addresses(context.envelopeFrom ?? null));
			return [...new Set(sender)];
		}
		case "recipient": {
			const values = [
				...addresses(context.envelopeTo ?? null),
				...addresses(context.headerTo ?? null),
				...addresses(context.headerCc ?? null),
			];
			return [...new Set(values)];
		}
		case "email": {
			// As today: sender or the address the mail was delivered to, not the whole To/Cc headers.
			const values = [...(fieldValues("sender", context) ?? []), ...addresses(context.envelopeTo ?? null)];
			return [...new Set(values)];
		}
		case "sender_name": {
			const name = context.fromName ?? parseEmailAddressParts(context.fromAddress ?? "").name ?? "";
			return name ? [name.trim().toLowerCase()] : [];
		}
		case "title":
			return [String(context.subject ?? "").toLowerCase()];
		case "content":
			if (context.content === undefined) return null;
			return [String(context.content ?? "").toLowerCase()];
		case "attachment":
			return context.hasAttachment === undefined ? null : [context.hasAttachment ? "1" : "0"];
		case "size":
			if (context.sizeKb === undefined || context.sizeKb === null || !Number.isFinite(context.sizeKb)) return null;
			return [String(context.sizeKb)];
		case "mail_type":
			if (context.headers === undefined) return null;
			return [isBulkMail(context.headers).bulk ? "1" : "0"];
	}
}

function normalizeTextValue(field: RuleField, value: string): string {
	const trimmed = value.trim();
	if (field === "email" || field === "sender" || field === "recipient") {
		return getEmailAddress(trimmed).trim().toLowerCase();
	}
	return trimmed.toLowerCase();
}

function matchesRegex(value: string, pattern: string): boolean {
	if (isBacktrackingRisk(pattern)) {
		console.warn("Routing rule skipped: its pattern can backtrack catastrophically");
		return false;
	}
	try {
		return new RegExp(pattern, "i").test(value.slice(0, MAX_REGEX_INPUT));
	} catch {
		return false;
	}
}

function compareText(operator: RuleOperator, value: string, ruleValue: string, rawValue: string): boolean {
	switch (operator) {
		case "exact":
		case "not_exact":
			return value === ruleValue;
		case "starts_with":
			return value.startsWith(ruleValue);
		case "ends_with":
			return value.endsWith(ruleValue);
		case "regex":
			return matchesRegex(value, rawValue);
		default:
			return value.includes(ruleValue);
	}
}

export function matchesCondition(condition: RuleCondition, context: RuleMatchContext): boolean {
	if (!condition || !isRuleField(condition.field) || !isRuleOperator(condition.operator)) return false;
	const { field, operator } = condition;
	if (operator === "regex") {
		if (RULE_FIELD_KINDS[field] !== "text") return false;
	} else if (!isRuleOperatorForField(field, operator)) {
		return false;
	}
	const rawValue = String(condition.value ?? "").trim();
	const kind = RULE_FIELD_KINDS[field];
	if (kind === "attachment") {
		if (context.hasAttachment === undefined) return false;
		if (operator === "is") return context.hasAttachment;
		if (operator === "is_not") return !context.hasAttachment;
		return false;
	}
	if (kind === "size") {
		if (context.sizeKb === undefined || context.sizeKb === null || !Number.isFinite(context.sizeKb)) return false;
		const limit = Number(rawValue);
		if (rawValue === "" || !Number.isFinite(limit)) return false;
		if (operator === "greater") return context.sizeKb > limit;
		if (operator === "less") return context.sizeKb < limit;
		return false;
	}
	if (kind === "mail_type") {
		if (operator !== "is" && operator !== "is_not") return false;
		const wanted = rawValue.toLowerCase();
		if (wanted !== MAIL_TYPE_BULK) return false;
		// A stored message whose raw headers are unavailable cannot answer this condition, negated or not.
		if (context.headers === undefined) return false;
		const bulk = isBulkMail(context.headers).bulk;
		return operator === "is" ? bulk : !bulk;
	}
	// Catch-all "*" on old and new positive text rules.
	if (rawValue === "*" && !NEGATIVE_OPERATORS.has(operator)) return true;
	if (rawValue === "") return false;
	const normalizedRuleValue = normalizeTextValue(field, rawValue);
	if (!normalizedRuleValue) return false;
	const values = fieldValues(field, context);
	if (values === null) return false;
	const negative = NEGATIVE_OPERATORS.has(operator);
	if (negative && context.forwardSafe) {
		// In the forward phase a negative condition must not send mail outside when the header is
		// missing or an encoded word could not be decoded: that could forward exactly what should stay.
		if (field === "title" && (!context.subject || !context.subject.trim() || context.subjectDecodeFailed)) return false;
		if (field === "sender_name") {
			const name = context.fromName ?? parseEmailAddressParts(context.fromAddress ?? "").name ?? "";
			if (!name.trim() || context.senderNameDecodeFailed) return false;
		}
		if (values.length === 0 || values.every((value) => !value)) return false;
	}
	const positiveOperator: RuleOperator = operator === "not_contains" ? "contains"
		: operator === "not_exact" ? "exact"
			: operator;
	const anyMatch = values.some((value) => {
		if (!value) return false;
		const normalizedValue = normalizeTextValue(field, value);
		if (!normalizedValue) return false;
		return compareText(positiveOperator, normalizedValue, normalizedRuleValue, rawValue);
	});
	return negative ? !anyMatch : anyMatch;
}

/** True when the whole condition set matches. An unknown condition never matches, even negated. */
export function matchesConditions(conditions: RuleConditions, context: RuleMatchContext): boolean {
	if (!conditions || !Array.isArray(conditions.items) || conditions.items.length === 0) return false;
	if (conditions.match === "any") return conditions.items.some((condition) => matchesCondition(condition, context));
	if (conditions.match === "all") return conditions.items.every((condition) => matchesCondition(condition, context));
	return false;
}

/** Conditions of a stored row (new `conditions` or the old columns), evaluated against a match context. */
export function matchesRuleRow(row: RuleRowLike, context: RuleMatchContext): boolean {
	const stored = conditionsFromRow(row);
	if (row.conditions && row.conditions.trim()) return matchesConditions(stored, context);
	// Old columns: one condition; keep the exact old semantics, including old operators.
	const condition = stored.items[0];
	return condition ? matchesCondition(condition, context) : false;
}

/** Builds the definition shape from a stored row (for the rules list and the Apply preview). */
export function definitionFromRow(row: RuleRowLike & { mailboxId?: string | null; name?: string | null; enabled?: boolean | null }): RuleDefinition {
	const conditions = conditionsFromRow(row);
	const actions = actionsFromRow(row);
	const options = parseRuleOptionsColumn(row.options);
	return {
		mailboxId: row.mailboxId ?? "",
		name: row.name ?? null,
		enabled: row.enabled !== false,
		match: conditions.match,
		conditions: conditions.items,
		actions,
		continueRules: options.continue === true,
	};
}

/** A "real attachment" is not an inline image; disposition is how the parser and storage tell them apart. */
export function hasRealAttachment(attachments: Array<{ disposition?: string | null }> | null | undefined): boolean {
	return (attachments ?? []).some((attachment) => attachment.disposition !== "inline");
}

/** Whole message size in KB, rounded up so even small mail is at least 1 KB. */
export function messageSizeKb(bytes: number): number {
	return Math.ceil(Math.max(0, bytes) / 1024);
}

/** Human-readable summary of the limits, for API error answers and tool descriptions. */
export function describeRuleLimits(): string {
	return `${RULE_LIMITS.minConditions}-${RULE_LIMITS.maxConditions} conditions, values up to ${RULE_LIMITS.maxConditionValueLength} characters, ${RULE_LIMITS.maxRulesPerMailbox} rules per mailbox, ${RULE_LIMITS.maxLabelIds} labels per rule`;
}
