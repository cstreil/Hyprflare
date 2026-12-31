import { and, asc, count, eq, inArray, notLike, sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { schemaDialect } from "@/db/dialect";
import { folders, labels, routingRules } from "@/db/schema";
import { newId } from "@/lib/ids";
import { isMissingColumnError } from "@/lib/database-errors";
import { selectInBatches } from "@/lib/db-params";
import {
	RuleDefinitionError,
	RULE_LIMITS,
	normalizeRuleDefinition,
	toStoredRuleColumns,
	type RuleCondition,
	type RuleDefinition,
} from "@/lib/email/rule-definition";

export type RuleWriteError = { error: string; code: string; status: number };

/** The body is a new definition, not the old matchField/action form. */
export function isRuleDefinitionBody(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const body = value as Record<string, unknown>;
	return "conditions" in body || "actions" in body || "match" in body || "continueRules" in body;
}

/** True when a raw conditions list contains a regular expression condition. */
export function hasRegexConditions(rawConditions: unknown): boolean {
	return Array.isArray(rawConditions) && rawConditions.some((item) => item && typeof item === "object" && !Array.isArray(item) && (item as Record<string, unknown>).operator === "regex");
}

/** A stored rule's regex only survives a save when the request keeps the same field and pattern. */
export function unchangedRegexConditions(rawConditions: unknown, existingConditions: RuleCondition[]): boolean {
	const items = Array.isArray(rawConditions) ? rawConditions : [];
	const stored = existingConditions.filter((condition) => condition.operator === "regex");
	let requested = 0;
	for (const item of items) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const source = item as Record<string, unknown>;
		if (source.operator !== "regex") continue;
		requested += 1;
		const field = typeof source.field === "string" ? source.field : "";
		const value = typeof source.value === "string" || typeof source.value === "number" ? String(source.value).trim() : "";
		if (!stored.some((condition) => condition.field === field && condition.value.trim() === value)) return false;
	}
	return requested <= stored.length;
}

/** Builds and validates a definition from a raw JSON object, with RuleDefinitionError codes. */
export function parseRuleDefinitionBody(raw: unknown, mailboxId: string, options: { allowRegex?: boolean } = {}): RuleDefinition {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new RuleDefinitionError("invalid_request", "Rule definition is required");
	}
	const body = raw as Record<string, unknown>;
	const actions = body.actions;
	if (!actions || typeof actions !== "object" || Array.isArray(actions)) {
		throw new RuleDefinitionError("action_required", "A rule needs at least one action");
	}
	if (!Array.isArray(body.conditions)) {
		throw new RuleDefinitionError("conditions_count", `A rule needs ${RULE_LIMITS.minConditions} to ${RULE_LIMITS.maxConditions} conditions`);
	}
	const actionSource = actions as Record<string, unknown>;
	const conditions = body.conditions.map((item) => {
		const source = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
		return {
			field: source.field as RuleDefinition["conditions"][number]["field"],
			operator: source.operator as RuleDefinition["conditions"][number]["operator"],
			value: source.value === undefined || source.value === null ? "" : String(source.value),
		};
	});
	const place = actionSource.place === undefined ? null : actionSource.place as RuleDefinition["actions"]["place"];
	const definition: RuleDefinition = {
		mailboxId,
		name: body.name === undefined || body.name === null ? null : String(body.name),
		enabled: body.enabled !== false,
		match: body.match as RuleDefinition["match"],
		conditions,
		actions: {
			place,
			labelIds: Array.isArray(actionSource.labelIds) ? actionSource.labelIds.map((id) => String(id)) : [],
			markRead: actionSource.markRead === true,
			star: actionSource.star === true,
			forwardTo: actionSource.forwardTo === undefined || actionSource.forwardTo === null || actionSource.forwardTo === "" ? null : String(actionSource.forwardTo),
			keepCopy: actionSource.keepCopy === true,
		},
		continueRules: body.continueRules === true,
	};
	if (typeof body.stepUpToken === "string") definition.stepUpToken = body.stepUpToken;
	return normalizeRuleDefinition(definition, options);
}

/** Checks that the rule's folder and label ids belong to the mailbox. Foreign ids are refused. */
export async function validateRuleTargets(db: AppDatabase, mailboxId: string, definition: RuleDefinition): Promise<RuleWriteError | null> {
	const place = definition.actions.place;
	const folderId = typeof place === "string" && place.startsWith("folder:") ? place.slice("folder:".length) : null;
	if (folderId) {
		const [folder] = await db
			.select({ id: folders.id })
			.from(folders)
			.where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailboxId)))
			.limit(1);
		if (!folder) return { error: "Folder not found", code: "folder_not_found", status: 404 };
	}
	const labelIds = definition.actions.labelIds;
	if (labelIds.length > 0) {
		const found = await selectInBatches(labelIds, (batch) => db
			.select({ id: labels.id })
			.from(labels)
			.where(and(eq(labels.mailboxId, mailboxId), inArray(labels.id, batch))));
		const available = new Set(found.map((row) => row.id));
		if (labelIds.some((id) => !available.has(id))) return { error: "Label not found", code: "label_not_found", status: 404 };
	}
	return null;
}

export function isBlockRuleId(id: string): boolean {
	return id.startsWith("block:") || id.startsWith("block-domain:");
}

/** Counts the rules that use one of the 100 slots; generated block rules do not. */
export async function countMailboxRules(db: AppDatabase, mailboxId: string): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(routingRules)
		.where(and(
			eq(routingRules.mailboxId, mailboxId),
			eq(routingRules.scope, "mailbox"),
			notLike(routingRules.id, "block:%"),
			notLike(routingRules.id, "block-domain:%"),
		));
	return Number(row?.value ?? 0);
}

export async function ensureRuleRoom(db: AppDatabase, mailboxId: string): Promise<RuleWriteError | null> {
	const total = await countMailboxRules(db, mailboxId);
	if (total >= RULE_LIMITS.maxRulesPerMailbox) {
		return { error: `A mailbox can have at most ${RULE_LIMITS.maxRulesPerMailbox} rules`, code: "too_many_rules", status: 400 };
	}
	return null;
}

export async function createRuleFromDefinition(
	db: AppDatabase,
	input: { userId: string; domainId: string; mailboxId: string; definition: RuleDefinition; priority?: number },
): Promise<string> {
	const columns = toStoredRuleColumns(input.definition);
	let priority = input.priority;
	if (priority === undefined) {
		// New rules go after the existing ones until the list is reordered.
		const [last] = await db
			.select({ priority: routingRules.priority })
			.from(routingRules)
			.where(and(eq(routingRules.mailboxId, input.mailboxId), eq(routingRules.scope, "mailbox")))
			.orderBy(asc(routingRules.priority))
			.limit(1);
		priority = last ? Number(last.priority) - 1 : 0;
	}
	const id = newId("rule");
	if (columns.conditions === null && columns.options === null) {
		// The old columns express this rule; store it the same way old servers do so old databases keep working.
		await insertRuleRowCompatible(db, {
			id,
			userId: input.userId,
			domainId: input.domainId,
			scope: "mailbox",
			name: input.definition.name ?? null,
			enabled: input.definition.enabled !== false,
			pattern: columns.pattern,
			matchField: columns.matchField,
			matchOperator: columns.matchOperator,
			matchValue: columns.matchValue,
			action: columns.action,
			mailboxId: input.mailboxId,
			folderId: columns.folderId,
			labelIds: columns.labelIds,
			forwardTo: columns.forwardTo,
			keepCopy: columns.keepCopy,
			priority: priority ?? 0,
		});
		return id;
	}
	await db.insert(routingRules).values({
		id,
		userId: input.userId,
		domainId: input.domainId,
		scope: "mailbox",
		name: input.definition.name ?? null,
		enabled: input.definition.enabled !== false,
		pattern: columns.pattern,
		matchField: columns.matchField as typeof routingRules.$inferInsert["matchField"],
		matchOperator: columns.matchOperator as typeof routingRules.$inferInsert["matchOperator"],
		matchValue: columns.matchValue,
		action: columns.action,
		mailboxId: input.mailboxId,
		folderId: columns.folderId,
		labelIds: columns.labelIds,
		forwardTo: columns.forwardTo,
		keepCopy: columns.keepCopy,
		priority,
		conditions: columns.conditions,
		options: columns.options,
	});
	return id;
}

export async function updateRuleFromDefinition(
	db: AppDatabase,
	id: string,
	definition: RuleDefinition,
): Promise<void> {
	const columns = toStoredRuleColumns(definition);
	await db
		.update(routingRules)
		.set({
			name: definition.name ?? null,
			enabled: definition.enabled !== false,
			pattern: columns.pattern,
			matchField: columns.matchField as typeof routingRules.$inferInsert["matchField"],
			matchOperator: columns.matchOperator as typeof routingRules.$inferInsert["matchOperator"],
			matchValue: columns.matchValue,
			action: columns.action,
			folderId: columns.folderId,
			labelIds: columns.labelIds,
			forwardTo: columns.forwardTo,
			keepCopy: columns.keepCopy,
			conditions: columns.conditions,
			options: columns.options,
		})
		.where(eq(routingRules.id, id));
}


export type LegacyRuleInsertValues = {
	id: string;
	userId: string;
	domainId: string;
	scope?: "mailbox" | "domain";
	name?: string | null;
	enabled?: boolean;
	pattern: string;
	matchField: string;
	matchOperator: string;
	matchValue: string;
	action: string;
	mailboxId: string | null;
	folderId: string | null;
	labelIds: string;
	forwardTo: string | null;
	keepCopy: boolean;
	rejectReason?: string | null;
	priority: number;
};

function rawBool(value: boolean): SQL {
	return sql.raw(schemaDialect() === "postgres" ? (value ? "true" : "false") : (value ? "1" : "0"));
}

/** The old-columns insert, for a database whose routing_rules lacks conditions/options. */
async function insertLegacyRuleRowRaw(db: AppDatabase, values: LegacyRuleInsertValues): Promise<void> {
	await db.run(sql`
		insert into routing_rules
			(id, user_id, domain_id, scope, name, enabled, pattern, match_field, match_operator, match_value,
			 action, mailbox_id, folder_id, label_ids, forward_to, keep_copy, reject_reason, priority, created_at)
		values
			(${values.id}, ${values.userId}, ${values.domainId}, ${values.scope ?? "mailbox"}, ${values.name ?? null}, ${rawBool(values.enabled !== false)},
			 ${values.pattern}, ${values.matchField}, ${values.matchOperator}, ${values.matchValue},
			 ${values.action}, ${values.mailboxId}, ${values.folderId}, ${values.labelIds}, ${values.forwardTo},
			 ${rawBool(values.keepCopy)}, ${values.rejectReason ?? null}, ${values.priority}, ${Math.floor(Date.now() / 1000)})
	`);
}

/**
 * Inserts a rule through Drizzle, and on a database without the new conditions/options
 * columns falls back to the old columns only, so old databases keep working.
 * Raw SQL binds only strings, numbers and null (works on D1).
 */
export async function insertRuleRowCompatible(db: AppDatabase, values: LegacyRuleInsertValues): Promise<void> {
	try {
		await db.insert(routingRules).values({
			id: values.id,
			userId: values.userId,
			domainId: values.domainId,
			scope: values.scope ?? "mailbox",
			name: values.name ?? null,
			enabled: values.enabled !== false,
			pattern: values.pattern,
			matchField: values.matchField as typeof routingRules.$inferInsert["matchField"],
			matchOperator: values.matchOperator as typeof routingRules.$inferInsert["matchOperator"],
			matchValue: values.matchValue,
			action: values.action as typeof routingRules.$inferInsert["action"],
			mailboxId: values.mailboxId,
			folderId: values.folderId,
			labelIds: values.labelIds,
			forwardTo: values.forwardTo,
			keepCopy: values.keepCopy,
			rejectReason: values.rejectReason ?? null,
			priority: values.priority,
		});
		return;
	} catch (error) {
		if (!isMissingColumnError(error)) throw error;
	}
	await insertLegacyRuleRowRaw(db, values);
}

/**
 * Inserts or rewrites a generated block rule (id `block:` or `block-domain:`) so it always
 * trashes its sender/domain again: conditions and options are cleared, enabled, action,
 * folder and labels are reset. Works on a database without the new columns.
 */
export async function upsertBlockRuleRowCompatible(db: AppDatabase, values: LegacyRuleInsertValues): Promise<void> {
	const reset = {
		enabled: true,
		pattern: values.pattern,
		matchField: values.matchField as typeof routingRules.$inferInsert["matchField"],
		matchOperator: values.matchOperator as typeof routingRules.$inferInsert["matchOperator"],
		matchValue: values.matchValue,
		action: "trash" as const,
		folderId: null,
		labelIds: "[]",
		forwardTo: null,
		keepCopy: false,
		rejectReason: null,
		conditions: null,
		options: null,
	};
	try {
		await db
			.insert(routingRules)
			.values({
				id: values.id,
				userId: values.userId,
				domainId: values.domainId,
				scope: values.scope ?? "mailbox",
				name: values.name ?? null,
				mailboxId: values.mailboxId,
				priority: values.priority,
				...reset,
			})
			.onConflictDoUpdate({ target: routingRules.id, set: reset });
		return;
	} catch (error) {
		if (!isMissingColumnError(error)) throw error;
	}
	const [existing] = await db
		.select({ id: routingRules.id })
		.from(routingRules)
		.where(eq(routingRules.id, values.id))
		.limit(1);
	if (existing) {
		await db.run(sql`
			update routing_rules set
				enabled = ${rawBool(true)},
				pattern = ${values.pattern},
				match_field = ${values.matchField},
				match_operator = ${values.matchOperator},
				match_value = ${values.matchValue},
				action = 'trash',
				folder_id = null,
				label_ids = '[]',
				forward_to = null,
				keep_copy = ${rawBool(false)},
				reject_reason = null
			where id = ${values.id}
		`);
		return;
	}
	await insertLegacyRuleRowRaw(db, {
		...values,
		enabled: true,
		action: "trash",
		folderId: null,
		labelIds: "[]",
		forwardTo: null,
		keepCopy: false,
		rejectReason: null,
	});
}

/** True when a blocking rule was changed away from what makes it block. */
export function blockFieldsChanged(existing: Record<string, unknown>, next: Record<string, unknown>): boolean {
	const text = (value: unknown, fallback = "") => (value === null || value === undefined ? fallback : String(value));
	const flag = (value: unknown) => value === true || value === 1;
	return text(existing.pattern) !== text(next.pattern)
		|| text(existing.matchField) !== text(next.matchField)
		|| text(existing.matchOperator) !== text(next.matchOperator)
		|| text(existing.matchValue) !== text(next.matchValue)
		|| text(existing.action) !== text(next.action)
		|| text(existing.folderId, "") !== text(next.folderId, "")
		|| text(existing.labelIds, "[]") !== text(next.labelIds, "[]")
		|| text(existing.forwardTo, "") !== text(next.forwardTo, "")
		|| flag(existing.keepCopy) !== flag(next.keepCopy)
		|| text(existing.conditions, "") !== text(next.conditions, "")
		|| text(existing.options, "") !== text(next.options, "");
}
