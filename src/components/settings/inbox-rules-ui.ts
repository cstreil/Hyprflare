import {
	RULE_FIELD_KINDS,
	RULE_FIELD_OPERATORS,
	RULE_LIMITS,
	normalizeRuleDefinition,
	RuleDefinitionError,
	type RuleActions,
	type RuleCondition,
	type RuleDefinition,
	type RuleField,
	type RuleOperator,
	type RulePlace,
} from "@/lib/email/rule-definition";
import { buildFolderTree, folderPathSegments, orderFolders } from "@/lib/folders/tree";
import { ClientRequestError } from "@/lib/http/client-error";
import type { TranslationKey } from "@/lib/i18n/types";
import type { Translator } from "@/lib/i18n/utils";

export type RuleFolderOption = {
	id: string;
	name: string;
	parentId?: string | null;
	color?: string;
	sortOrder?: number | null;
};

export type RuleLabelOption = {
	id: string;
	name: string;
	color: string;
};

export type RuleApplySample = {
	id: string;
	from?: string | null;
	subject?: string | null;
	date?: string | null;
	actions?: Pick<RuleActions, "place" | "labelIds" | "markRead" | "star">;
	what?: string | null;
	description?: string | null;
};

export type RuleApplyScope = "inbox" | "archive" | "all" | `folder:${string}`;

export type RuleApplyRequest = {
	mailboxId: string;
	ruleIds?: string[];
	definition?: RuleDefinition;
	scope: RuleApplyScope;
	dryRun: boolean;
	cursor?: string | null;
};

export type RuleApplyBatch = {
	checked: number;
	matched: number;
	changed: number;
	sample?: RuleApplySample[];
	undoToken?: string;
	nextCursor?: string | null;
	forwardsSkipped?: boolean | string;
};

export type RuleApplySummary = {
	checked: number;
	matched: number;
	changed: number;
	samples: RuleApplySample[];
	undoTokens: string[];
	forwardsSkipped: boolean;
	batches: number;
};

export type RuleTextVars = Record<string, string | number>;

export type RuleValidationResult =
	| { ok: true; definition: RuleDefinition }
	| { ok: false; key: TranslationKey; vars?: RuleTextVars };

export type RuleErrorInfo = { key: TranslationKey; vars?: RuleTextVars };

/** Fields a forwarding rule cannot look at: forwarding decides while the mail arrives. */
export const FORWARD_UNSUPPORTED_FIELDS: RuleField[] = ["content", "attachment", "size"];

export function emptyRuleActions(): RuleActions {
	return { place: null, labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false };
}

/** A fresh rule. A message menu passes the sender so the first condition is ready. */
export function newRuleDefinition(mailboxId: string, options: { sender?: string } = {}): RuleDefinition {
	const sender = options.sender?.trim() ?? "";
	const condition: RuleCondition = sender
		? { field: "sender", operator: "exact", value: sender }
		: { field: "email", operator: "contains", value: "" };
	return {
		mailboxId,
		name: null,
		enabled: true,
		match: "all",
		conditions: [condition],
		actions: emptyRuleActions(),
		continueRules: false,
	};
}

export function defaultConditionForField(field: RuleField): RuleCondition {
	const operator = RULE_FIELD_OPERATORS[field][0] ?? "contains";
	if (field === "mail_type") return { field, operator, value: "bulk" };
	return { field, operator, value: "" };
}

/** Switching the field keeps the operator and value only when they still fit. */
export function changeConditionField(condition: RuleCondition, field: RuleField): RuleCondition {
	if (condition.field === field) return condition;
	const operators = RULE_FIELD_OPERATORS[field];
	const keepOperator = operators.includes(condition.operator);
	const previousKind = RULE_FIELD_KINDS[condition.field];
	const nextKind = RULE_FIELD_KINDS[field];
	if (field === "mail_type") return { field, operator: keepOperator ? condition.operator : operators[0], value: "bulk" };
	if (field === "attachment") return { field, operator: keepOperator ? condition.operator : operators[0], value: "" };
	if (field === "size") {
		const keepValue = previousKind === "size" ? condition.value : "";
		return { field, operator: keepOperator && operators.includes(condition.operator) ? condition.operator : operators[0], value: keepValue };
	}
	return { field, operator: keepOperator ? condition.operator : operators[0], value: previousKind === "text" ? condition.value : "" };
}

export function changeConditionOperator(condition: RuleCondition, operator: RuleOperator): RuleCondition {
	if (!RULE_FIELD_OPERATORS[condition.field]?.includes(operator)) return condition;
	return { ...condition, operator };
}

export function formatSizeNumber(valueKb: string, t: Translator): string {
	const number = Number(valueKb);
	if (!Number.isFinite(number)) return `${valueKb} ${t("rules.sizeUnitKb")}`;
	const megabytes = number / 1024;
	if (number >= 1024 && Math.abs(megabytes * 10 - Math.round(megabytes * 10)) < 1e-6) {
		return t("rules.sizeDisplayMb", { value: Number(megabytes.toFixed(1)) });
	}
	return t("rules.sizeDisplayKb", { value: number });
}

/** Shows a size in MB when it is a clean tenth (2 MB, 1.5 MB), else in KB. */
export function sizeInputFromValue(value: string): { amount: string; unit: "kb" | "mb" } {
	const number = Number(value);
	if (Number.isFinite(number)) {
		const megabytes = number / 1024;
		if (number >= 1024 && Math.abs(megabytes * 10 - Math.round(megabytes * 10)) < 1e-6) {
			return { amount: String(Number(megabytes.toFixed(1))), unit: "mb" };
		}
		return { amount: value.trim(), unit: "kb" };
	}
	return { amount: value.trim(), unit: "kb" };
}

/** Converts the size input to the stored KB value; null when it is not a positive number. */
export function sizeValueFromInput(amount: string, unit: "kb" | "mb"): string | null {
	const trimmed = amount.trim().replace(",", ".");
	if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
	const number = Number(trimmed);
	if (!Number.isFinite(number) || number <= 0) return null;
	const kb = unit === "mb" ? number * 1024 : number;
	return String(Number(kb.toFixed(3)));
}

export function quoteName(name: string, t: Translator): string {
	return t("rules.quote", { name });
}

export function joinRuleText(items: string[], word: string, separator: string): string {
	if (items.length === 0) return "";
	if (items.length === 1) return items[0];
	if (items.length === 2) return `${items[0]} ${word} ${items[1]}`;
	return `${items.slice(0, -1).join(separator)} ${word} ${items[items.length - 1]}`;
}

const CLAUSE_FIELD_KEYS: Record<RuleField, string> = {
	email: "email",
	sender: "sender",
	sender_name: "senderName",
	recipient: "recipient",
	title: "subject",
	content: "content",
	attachment: "attachment",
	size: "size",
	mail_type: "mailType",
};

const CLAUSE_OPERATOR_KEYS: Record<RuleOperator, string> = {
	contains: "contains",
	not_contains: "notContains",
	exact: "exact",
	not_exact: "notExact",
	starts_with: "startsWith",
	ends_with: "endsWith",
	regex: "regex",
	is: "is",
	is_not: "isNot",
	greater: "greater",
	less: "less",
};

export function fieldLabelKey(field: RuleField): TranslationKey {
	switch (field) {
		case "sender": return "rules.field.sender";
		case "sender_name": return "rules.field.senderName";
		case "recipient": return "rules.field.recipient";
		case "title": return "rules.field.subject";
		case "content": return "rules.field.content";
		case "attachment": return "rules.field.attachment";
		case "size": return "rules.field.size";
		case "mail_type": return "rules.field.mailType";
		default: return "rules.field.email";
	}
}

export function operatorOptionLabelKey(operator: RuleOperator): TranslationKey {
	switch (operator) {
		case "contains": return "rules.operatorOption.contains";
		case "not_contains": return "rules.operatorOption.notContains";
		case "exact": return "rules.operatorOption.exact";
		case "not_exact": return "rules.operatorOption.notExact";
		case "starts_with": return "rules.operatorOption.startsWith";
		case "ends_with": return "rules.operatorOption.endsWith";
		case "is": return "rules.operatorOption.is";
		case "is_not": return "rules.operatorOption.is_not";
		case "greater": return "rules.operatorOption.greater";
		case "less": return "rules.operatorOption.less";
		case "regex": return "rules.operatorOption.regex";
	}
}

/** A whole clause for one condition, so each language can put its words in its own order. */
export function conditionText(condition: RuleCondition, t: Translator): string {
	const kind = RULE_FIELD_KINDS[condition.field];
	const fieldKey = CLAUSE_FIELD_KEYS[condition.field];
	const operatorKey = CLAUSE_OPERATOR_KEYS[condition.operator];
	if (!kind || !fieldKey || !operatorKey) return t("rules.condition.unknown");
	const key = `rules.clause.${fieldKey}.${operatorKey}` as TranslationKey;
	if (kind === "attachment" || kind === "mail_type") return t(key);
	const value = condition.value.trim();
	if (!value) return t("rules.condition.unknown");
	if (kind === "size") return t(key, { value: formatSizeNumber(value, t) });
	return t(key, { value: quoteName(value, t) });
}

export function conditionsSentence(conditions: RuleCondition[], match: "all" | "any", t: Translator): string {
	const parts = conditions.map((condition) => conditionText(condition, t));
	const word = match === "any" ? t("rules.joinOr") : t("rules.joinAnd");
	return joinRuleText(parts, word, t("rules.listSeparator"));
}

export function placeLabel(place: RulePlace, folders: RuleFolderOption[], t: Translator): string {
	if (place === null || place === "inbox") return t("rules.place.inbox");
	if (place === "archive") return t("rules.place.archive");
	if (place === "spam") return t("navigation.spam");
	if (place === "trash") return t("navigation.trash");
	const folderId = place.slice("folder:".length);
	const path = folders.length > 0 ? folderPathSegments(folders, folderId).join(" / ") : "";
	return path || t("rules.unknownFolder");
}

/** The actions written as short phrases, in a natural order. */
export function actionParts(actions: RuleActions, folders: RuleFolderOption[], labels: RuleLabelOption[], t: Translator): string[] {
	const parts: string[] = [];
	if (actions.forwardTo) {
		parts.push(t(actions.keepCopy ? "rules.action.forwardKeepCopy" : "rules.action.forward", { address: actions.forwardTo }));
	}
	// Spam and Trash exclude every other action; without a copy only forwarding applies.
	if (!actions.forwardTo || actions.keepCopy) {
		if (actions.place && actions.place !== "inbox") {
			if (actions.place.startsWith("folder:")) {
				const folderId = actions.place.slice("folder:".length);
				const path = folderPathSegments(folders, folderId).join(" / ");
				parts.push(t("rules.action.moveToFolder", { folder: quoteName(path || t("rules.unknownFolder"), t) }));
			} else if (actions.place === "archive") parts.push(t("rules.action.moveToArchive"));
			else if (actions.place === "spam") parts.push(t("rules.action.moveToSpam"));
			else if (actions.place === "trash") parts.push(t("rules.action.moveToTrash"));
		}
		const names = actions.labelIds
			.map((id) => labels.find((label) => label.id === id)?.name)
			.filter((name): name is string => !!name);
		if (names.length === 1) parts.push(t("rules.action.addLabel", { name: quoteName(names[0], t) }));
		else if (names.length > 1) {
			parts.push(t("rules.action.addLabels", {
				names: names.map((name) => quoteName(name, t)).join(t("rules.listSeparator")),
			}));
		}
		if (actions.markRead) parts.push(t("rules.action.markRead"));
		if (actions.star) parts.push(t("rules.action.star"));
	}
	return parts;
}

export function actionsSentence(actions: RuleActions, continueRules: boolean, folders: RuleFolderOption[], labels: RuleLabelOption[], t: Translator): string {
	const parts = actionParts(actions, folders, labels, t);
	if (continueRules) parts.push(t("rules.action.continue"));
	return joinRuleText(parts, t("rules.joinAnd"), t("rules.listSeparator"));
}

/** One readable sentence for the list and for the preview, e.g. "When sender is exactly “a@b”, move to Archive." */
export function ruleSentence(definition: Pick<RuleDefinition, "match" | "conditions" | "actions" | "continueRules">, folders: RuleFolderOption[], labels: RuleLabelOption[], t: Translator): string {
	const conditions = conditionsSentence(definition.conditions, definition.match, t);
	const actions = actionsSentence(definition.actions, definition.continueRules, folders, labels, t);
	if (!conditions) return actions;
	if (!actions) return conditions;
	if (definition.conditions.length === 1) return t("rules.sentence.one", { conditions, actions });
	return t(definition.match === "any" ? "rules.sentence.any" : "rules.sentence.all", { conditions, actions });
}

export function sampleActionText(sample: RuleApplySample, folders: RuleFolderOption[], labels: RuleLabelOption[], t: Translator): string {
	if (sample.actions) {
		const text = actionsSentence({ ...emptyRuleActions(), ...sample.actions, forwardTo: null, keepCopy: false }, false, folders, labels, t);
		if (text) return text.charAt(0).toUpperCase() + text.slice(1);
	}
	const fallback = sample.what ?? sample.description ?? "";
	return fallback ? fallback.charAt(0).toUpperCase() + fallback.slice(1) : "";
}

export type FolderPickerItem = RuleFolderOption & { depth: number; path: string; parentPath: string };

/** Folders in tree order (with depth for indentation) or the ones whose path matches a search. */
export function folderPickerItems(folders: RuleFolderOption[], query: string): FolderPickerItem[] {
	const ordered = orderFolders(folders);
	const nodes = buildFolderTree(ordered);
	const items: FolderPickerItem[] = [];
	const visit = (node: (typeof nodes)[number]) => {
		const segments = folderPathSegments(ordered, node.id);
		items.push({
			id: node.id,
			name: node.name,
			parentId: node.parentId ?? null,
			color: node.color,
			sortOrder: node.sortOrder ?? null,
			depth: node.depth,
			path: segments.join(" / "),
			parentPath: segments.slice(0, -1).join(" / "),
		});
		for (const child of node.children as typeof nodes) visit(child);
	};
	for (const node of nodes) visit(node);
	const needle = query.trim().toLowerCase();
	if (!needle) return items;
	return items
		.filter((item) => item.path.toLowerCase().includes(needle))
		.map((item) => ({ ...item, depth: 1 }));
}

export function isSpamOrTrash(place: RulePlace): boolean {
	return place === "spam" || place === "trash";
}

/** Changing the place clears every other action for Spam and Trash, as the server does. */
export function withPlace(definition: RuleDefinition, place: RulePlace): RuleDefinition {
	const normalizedPlace = place === "inbox" ? null : place;
	if (isSpamOrTrash(normalizedPlace)) {
		return {
			...definition,
			continueRules: false,
			actions: { ...emptyRuleActions(), place: normalizedPlace },
		};
	}
	return { ...definition, actions: { ...definition.actions, place: normalizedPlace } };
}

/** Turning forwarding on or off (or changing keep copy) respects the mail-type keep-copy rule. */
export function withForward(definition: RuleDefinition, patch: { forwardTo?: string | null; keepCopy?: boolean }): RuleDefinition {
	const actions = { ...definition.actions };
	if (patch.forwardTo !== undefined) actions.forwardTo = patch.forwardTo;
	if (patch.keepCopy !== undefined) actions.keepCopy = patch.keepCopy;
	const hasForward = actions.forwardTo !== null;
	if (!hasForward) {
		actions.forwardTo = null;
		actions.keepCopy = false;
		return { ...definition, actions };
	}
	// Forwarding and Spam/Trash exclude each other; choosing forwarding clears the place.
	if (isSpamOrTrash(actions.place)) actions.place = null;
	return ensureMailTypeKeepCopy({ ...definition, actions });
}

/** A mail-type condition and a forward always keep a copy, also when the condition is added after the forward. */
export function ensureMailTypeKeepCopy(definition: RuleDefinition): RuleDefinition {
	if (definition.actions.forwardTo === null || definition.actions.keepCopy) return definition;
	if (!definition.conditions.some((condition) => condition.field === "mail_type")) return definition;
	return { ...definition, actions: { ...definition.actions, keepCopy: true } };
}

/** Generated address and domain block rules do not use the 100 rule slots. */
export function isBlockRuleId(id: string): boolean {
	return id.startsWith("block:") || id.startsWith("block-domain:");
}

export function withLabel(definition: RuleDefinition, labelId: string, on: boolean): RuleDefinition {
	const ids = new Set(definition.actions.labelIds);
	if (on) ids.add(labelId);
	else ids.delete(labelId);
	return { ...definition, actions: { ...definition.actions, labelIds: [...ids] } };
}

/** Browser-side checks before the request; the server checks again. */
export function validateRuleDefinition(
	definition: RuleDefinition,
	options: { ruleCount?: number; isNew?: boolean; originalConditions?: RuleCondition[] } = {},
): RuleValidationResult {
	if (options.isNew && options.ruleCount !== undefined && options.ruleCount >= RULE_LIMITS.maxRulesPerMailbox) {
		return { ok: false, key: "rules.error.tooManyRules", vars: { max: RULE_LIMITS.maxRulesPerMailbox } };
	}
	const name = definition.name?.trim() ?? "";
	if (name.length > RULE_LIMITS.maxNameLength) {
		return { ok: false, key: "rules.error.nameTooLong", vars: { max: RULE_LIMITS.maxNameLength } };
	}
	if (definition.conditions.length < RULE_LIMITS.minConditions || definition.conditions.length > RULE_LIMITS.maxConditions) {
		return { ok: false, key: "rules.error.conditionsCount", vars: { max: RULE_LIMITS.maxConditions } };
	}
	const hasForward = definition.actions.forwardTo !== null;
	const originalRegex = (options.originalConditions ?? []).filter((condition) => condition.operator === "regex");
	for (const condition of definition.conditions) {
		const field = condition.field;
		const operators = RULE_FIELD_OPERATORS[field];
		const unchangedRegex = condition.operator === "regex"
			&& RULE_FIELD_KINDS[field] === "text"
			&& originalRegex.some((original) => original.field === field && original.value.trim() === condition.value.trim());
		if (!operators || (!operators.includes(condition.operator) && !unchangedRegex)) {
			return { ok: false, key: "rules.error.valueInvalid" };
		}
		if (hasForward && FORWARD_UNSUPPORTED_FIELDS.includes(field)) {
			return { ok: false, key: "rules.error.forwardCondition" };
		}
		const kind = RULE_FIELD_KINDS[field];
		const value = condition.value.trim();
		if (kind === "size") {
			if (sizeValueFromInput(value, "kb") === null) return { ok: false, key: "rules.sizeInvalid" };
		} else if (kind === "text") {
			if (!value) return { ok: false, key: "rules.error.valueRequired" };
			if (value.length > RULE_LIMITS.maxConditionValueLength) {
				return { ok: false, key: "rules.error.valueTooLong", vars: { max: RULE_LIMITS.maxConditionValueLength } };
			}
		}
	}
	const forwardTo = definition.actions.forwardTo;
	if (forwardTo !== null) {
		const trimmed = forwardTo.trim();
		if (!trimmed) return { ok: false, key: "rules.error.forwardRequired" };
		if (trimmed.length > RULE_LIMITS.maxForwardToLength) {
			return { ok: false, key: "rules.error.forwardTooLong" };
		}
		if (!/^[^\s@]+@[^\s@]+$/.test(trimmed)) return { ok: false, key: "rules.error.forwardInvalid" };
	}
	if (definition.actions.labelIds.length > RULE_LIMITS.maxLabelIds) {
		return { ok: false, key: "rules.error.tooManyLabels", vars: { max: RULE_LIMITS.maxLabelIds } };
	}
	const actionsPresent = definition.actions.place !== null
		|| definition.actions.labelIds.length > 0
		|| definition.actions.markRead
		|| definition.actions.star
		|| !!definition.actions.forwardTo?.trim();
	if (!actionsPresent) return { ok: false, key: "rules.error.actionRequired" };
	if (hasForward && definition.conditions.some((condition) => condition.field === "mail_type") && !definition.actions.keepCopy) {
		return { ok: false, key: "rules.error.mailTypeKeepCopy" };
	}
	try {
		const normalized = normalizeRuleDefinition({
			...definition,
			name: name || null,
			conditions: definition.conditions.map((condition) => ({
				...condition,
				value: condition.field === "mail_type" ? "bulk" : condition.field === "attachment" ? "" : condition.value.trim(),
			})),
			actions: {
				...definition.actions,
				forwardTo: definition.actions.forwardTo === null ? null : definition.actions.forwardTo.trim(),
				labelIds: definition.actions.labelIds,
			},
		}, { allowRegex: definition.conditions.some((condition) => condition.operator === "regex") });
		return { ok: true, definition: normalized };
	} catch (error) {
		if (error instanceof RuleDefinitionError) return { ok: false, ...ruleErrorInfo(error.code) };
		throw error;
	}
}

/** Translates a failed rule request from its API error code, falling back to a screen-specific message. */
export function ruleErrorText(t: Translator, error: unknown, fallbackKey: TranslationKey): string {
	if (error instanceof ClientRequestError && error.code) {
		const info = ruleErrorInfo(error.code);
		if (info.key !== "rules.error.unknown") return t(info.key, info.vars);
	}
	return t(fallbackKey);
}

export function ruleErrorInfo(code: string | undefined): RuleErrorInfo {
	switch (code) {
		case "name_too_long": return { key: "rules.error.nameTooLong", vars: { max: RULE_LIMITS.maxNameLength } };
		case "conditions_count": return { key: "rules.error.conditionsCount", vars: { max: RULE_LIMITS.maxConditions } };
		case "value_too_long": return { key: "rules.error.valueTooLong", vars: { max: RULE_LIMITS.maxConditionValueLength } };
		case "conditions_invalid":
		case "invalid_field":
		case "invalid_operator":
		case "invalid_match":
		case "invalid_value": return { key: "rules.error.valueInvalid" };
		case "invalid_forward": return { key: "rules.error.forwardTooLong" };
		case "too_many_labels": return { key: "rules.error.tooManyLabels", vars: { max: RULE_LIMITS.maxLabelIds } };
		case "action_required": return { key: "rules.error.actionRequired" };
		case "forward_condition_unsupported": return { key: "rules.error.forwardCondition" };
		case "mail_type_unsafe_action": return { key: "rules.error.mailTypeKeepCopy" };
		case "too_many_rules": return { key: "rules.error.tooManyRules", vars: { max: RULE_LIMITS.maxRulesPerMailbox } };
		case "folder_not_found": return { key: "rules.error.folderMissing" };
		case "label_not_found": return { key: "rules.error.labelMissing" };
		case "invalid_place":
		case "invalid_destination": return { key: "rules.error.placeInvalid" };
		case "rule_not_found": return { key: "rules.error.ruleMissing" };
		case "order_conflict": return { key: "rules.error.orderConflict" };
		case "rules_schema_missing":
		case "MIGRATION_REQUIRED":
		case "migration_required": return { key: "rules.error.migrationRequired" };
		default: return { key: "rules.error.unknown" };
	}
}

/** Reorders by dragging one rule onto another: the dragged rule takes the target's slot. */
export function dropRuleIds(ids: string[], draggedId: string, targetId: string): string[] {
	const from = ids.indexOf(draggedId);
	const to = ids.indexOf(targetId);
	if (from < 0 || to < 0 || from === to) return ids;
	const next = [...ids];
	next.splice(from, 1);
	next.splice(to, 0, draggedId);
	return next;
}

/** Moves one rule one step up (-1) or down (+1); returns the same array when it cannot move. */
export function moveRuleIds(ids: string[], ruleId: string, delta: -1 | 1): string[] {
	const from = ids.indexOf(ruleId);
	const to = from + delta;
	if (from < 0 || to < 0 || to >= ids.length) return ids;
	const next = [...ids];
	[next[from], next[to]] = [next[to], next[from]];
	return next;
}

export function emptyApplySummary(): RuleApplySummary {
	return { checked: 0, matched: 0, changed: 0, samples: [], undoTokens: [], forwardsSkipped: false, batches: 0 };
}

/** Folds one batch answer into the running totals; samples stop at 20. */
export function mergeApplyBatch(summary: RuleApplySummary, batch: RuleApplyBatch, dryRun: boolean): RuleApplySummary {
	const samples = [...summary.samples];
	for (const item of batch.sample ?? []) {
		if (samples.length >= 20) break;
		samples.push(item);
	}
	const undoTokens = !dryRun && batch.undoToken ? [...summary.undoTokens, batch.undoToken] : summary.undoTokens;
	return {
		checked: summary.checked + (Number(batch.checked) || 0),
		matched: summary.matched + (Number(batch.matched) || 0),
		changed: summary.changed + (Number(batch.changed) || 0),
		samples,
		undoTokens,
		forwardsSkipped: summary.forwardsSkipped || !!batch.forwardsSkipped,
		batches: summary.batches + 1,
	};
}

export function applyProgressPercent(checked: number, total: number): number {
	if (!Number.isFinite(total) || total <= 0) return 0;
	return Math.max(0, Math.min(100, Math.round((checked / total) * 100)));
}

/**
 * Repeats the apply call with the cursor until the server says there is nothing left.
 * Stopping between batches keeps the batches finished so far (and their undo tokens).
 */
export async function runRuleApplyBatches(options: {
	input: Omit<RuleApplyRequest, "dryRun" | "cursor">;
	dryRun: boolean;
	runBatch: (request: RuleApplyRequest) => Promise<RuleApplyBatch>;
	shouldStop?: () => boolean;
	onProgress?: (summary: RuleApplySummary, batch: RuleApplyBatch) => void;
}): Promise<{ stopped: boolean; summary: RuleApplySummary }> {
	let summary = emptyApplySummary();
	let cursor: string | null | undefined;
	let stopped = false;
	// A broken server that keeps returning cursors must not loop forever.
	for (let batches = 0; batches < 5000; batches += 1) {
		if (options.shouldStop?.()) {
			stopped = true;
			break;
		}
		const batch = await options.runBatch({ ...options.input, dryRun: options.dryRun, cursor: cursor ?? undefined });
		summary = mergeApplyBatch(summary, batch, options.dryRun);
		options.onProgress?.(summary, batch);
		if (!batch.nextCursor) break;
		cursor = batch.nextCursor;
	}
	return { stopped, summary };
}

/** Undoes finished apply batches one after the other. */
export async function undoRuleApplyBatches(
	tokens: string[],
	undo: (token: string) => Promise<{ restored: string[]; skipped: unknown[] }>,
): Promise<{ restored: number; skipped: number; failed: number; failedTokens: string[] }> {
	let restored = 0;
	let skipped = 0;
	const failedTokens: string[] = [];
	for (const token of tokens) {
		try {
			const result = await undo(token);
			restored += result.restored.length;
			skipped += result.skipped.length;
		} catch {
			failedTokens.push(token);
		}
	}
	return { restored, skipped, failed: failedTokens.length, failedTokens };
}
