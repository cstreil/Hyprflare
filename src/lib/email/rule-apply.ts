import { and, desc, eq, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { folders, messageAttachments, messages } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { labelsForMessages } from "@/lib/labels/service";
import { applyRuleBatchForUser } from "@/lib/messages/actions/service";
import { getChangedStateFields, getMessageActionPatch, snapshotMessageState } from "@/lib/messages/actions/definitions";
import type { MessageActionTarget } from "@/lib/messages/actions/definitions";
import type { MessageStateSnapshot } from "@/lib/messages/actions/types";
import {
	RuleDefinitionError,
	actionsFromRow,
	conditionsFromRow,
	matchesCondition,
	messageSizeKb,
	toStoredRuleColumns,
	type RuleCondition,
	type RuleDefinition,
	type RuleMatchContext,
} from "@/lib/email/rule-definition";
import { evaluateMailboxRules, listMailboxRules, loadValidRuleTargets, matchesRule } from "@/lib/email/routing";
import { hasRegexConditions, parseRuleDefinitionBody, unchangedRegexConditions, validateRuleTargets } from "@/lib/email/rule-service";
import { readHeaderMap } from "@/lib/email/provider-trace";

/** Messages one Apply call looks at; keeps CPU, D1 parameters and R2 lookups well under Worker limits. */
export const APPLY_BATCH_SIZE = 15;
const HEADER_RANGE_BYTES = 64 * 1024;
const EXCLUDED_STATUSES = ["sent", "queued", "failed", "draft", "template", "spam", "trash"];
const SAMPLE_LIMIT = 20;

export class RuleApplyError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
	) {
		super(message);
		this.name = "RuleApplyError";
	}
}

export type ApplyRulesInput = {
	ruleIds?: string[];
	definition?: unknown;
	scope: string;
	dryRun?: boolean;
	cursor?: string | null;
};

export type ApplySampleActions = {
	place: "archive" | "spam" | "trash" | `folder:${string}` | null;
	labelIds: string[];
	markRead: boolean;
	star: boolean;
};

export type ApplySampleItem = {
	id: string;
	from: string;
	subject: string | null;
	date: string;
	actions: ApplySampleActions;
};

export type ApplyRulesResult = {
	checked: number;
	matched: number;
	changed: number;
	sample: ApplySampleItem[];
	undoToken?: string;
	nextCursor: string | null;
	forwardsSkipped: boolean;
};

type StoredMessageRow = {
	id: string;
	mailboxId: string | null;
	direction: string;
	status: string;
	read: boolean;
	starred: boolean;
	folderId: string | null;
	snoozedUntil: Date | string | null;
	privateDraft: boolean;
	fromAddr: string;
	toAddr: string;
	ccAddr: string | null;
	subject: string | null;
	rawR2Key: string | null;
	createdAt: Date | string;
	snippet?: string | null;
	textBody?: string | null;
	htmlBody?: string | null;
};

type RuleLike = Parameters<typeof actionsFromRow>[0] & {
	id: string;
	mailboxId?: string | null;
	action?: string | null;
	folderId?: string | null;
	labelIds?: string | null;
	forwardTo?: string | null;
	keepCopy?: boolean | null;
	conditions?: string | null;
	options?: string | null;
	pattern?: string | null;
	matchField?: string | null;
	matchOperator?: string | null;
	matchValue?: string | null;
};

function encodeCursor(row: { createdAt: Date | string; id: string }): string {
	const seconds = Math.floor(new Date(row.createdAt).getTime() / 1000);
	const body = JSON.stringify({ v: 1, t: seconds, i: row.id });
	const bytes = new TextEncoder().encode(body);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeCursor(value: string): { t: number; i: string } {
	try {
		if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("bad cursor");
		const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
		const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
		const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { v?: unknown; t?: unknown; i?: unknown };
		if (parsed.v !== 1 || typeof parsed.t !== "number" || !Number.isFinite(parsed.t) || typeof parsed.i !== "string" || !parsed.i) {
			throw new Error("bad cursor");
		}
		return { t: parsed.t, i: parsed.i };
	} catch {
		throw new RuleApplyError("invalid_cursor", "This cursor is not valid", 400);
	}
}

function conditionCost(condition: RuleCondition): number {
	if (condition.field === "mail_type") return 4;
	if (condition.field === "size") return 3;
	if (condition.field === "attachment") return 2;
	if (condition.field === "content") return 1;
	return 0;
}

function placeFromOutcome(outcome: { status: string; folderId: string | null }): ApplySampleActions["place"] {
	if (outcome.status === "spam" || outcome.status === "trash") return outcome.status;
	if (outcome.folderId) return `folder:${outcome.folderId}`;
	if (outcome.status === "archived") return "archive";
	return null;
}

/** Computes the combined next state for one message, through the normal message action patches. */
function nextStateFor(
	row: StoredMessageRow,
	labels: string[] | undefined,
	outcome: { status: string; folderId: string | null; labelIds: string[]; markRead: boolean; star: boolean },
): { previous: MessageStateSnapshot; next: MessageStateSnapshot } {
	const target: MessageActionTarget = {
		id: row.id,
		mailboxId: row.mailboxId,
		direction: row.direction,
		status: row.status,
		read: row.read,
		starred: row.starred,
		folderId: row.folderId,
		snoozedUntil: row.snoozedUntil,
		privateDraft: row.privateDraft,
		...(labels !== undefined ? { labels: [...labels].sort() } : {}),
	};
	const previous = snapshotMessageState(target);
	const state: MessageStateSnapshot = { ...previous };
	const applyPatch = (
		action: Parameters<typeof getMessageActionPatch>[0],
		input: Parameters<typeof getMessageActionPatch>[1],
	) => {
		const result = getMessageActionPatch(action, input, { ...target, ...state });
		if (result.patch) Object.assign(state, result.patch);
	};
	if (outcome.status === "spam") applyPatch("spam", {});
	else if (outcome.status === "trash") applyPatch("trash", {});
	else if (outcome.status === "archived") applyPatch("archive", {});
	else if (outcome.folderId) applyPatch("folder", { folderId: outcome.folderId });
	if (outcome.labelIds.length > 0 && labels !== undefined) applyPatch("label", { add: outcome.labelIds, remove: [] });
	if (outcome.markRead) applyPatch("read", {});
	if (outcome.star) applyPatch("star", {});
	const next = snapshotMessageState({
		...target,
		status: state.status,
		read: state.read,
		starred: state.starred,
		folderId: state.folderId,
		snoozedUntil: state.snoozedUntil,
		labels: state.labels,
	});
	return { previous, next };
}

export async function applyRoutingRules(
	env: CloudflareEnv,
	user: SessionUser,
	mailboxId: string,
	input: ApplyRulesInput,
): Promise<ApplyRulesResult> {
	const db = getDb(env);
	const scope = typeof input.scope === "string" ? input.scope.trim() : "";
	let scopeFolderId: string | null = null;
	if (scope.startsWith("folder:")) {
		scopeFolderId = scope.slice("folder:".length);
		if (!scopeFolderId) throw new RuleApplyError("invalid_scope", "Scope is not valid", 400);
		const [folder] = await db
			.select({ id: folders.id })
			.from(folders)
			.where(and(eq(folders.id, scopeFolderId), eq(folders.mailboxId, mailboxId)))
			.limit(1);
		if (!folder) throw new RuleApplyError("folder_not_found", "Folder not found", 404);
	} else if (scope !== "inbox" && scope !== "archive" && scope !== "all") {
		throw new RuleApplyError("invalid_scope", "Scope is not valid", 400);
	}

	const hasDefinition = input.definition !== undefined && input.definition !== null;
	let rules: RuleLike[];
	let validFolderIds: Set<string>;
	let validLabelIds: Set<string>;
	let forwardsSkipped = false;

	if (hasDefinition) {
		if (input.ruleIds !== undefined) throw new RuleApplyError("invalid_request", "Give saved rule ids or one definition, not both", 400);
		let definition: RuleDefinition;
		try {
			const source = input.definition && typeof input.definition === "object" && !Array.isArray(input.definition)
				? input.definition as Record<string, unknown>
				: null;
			if (source && typeof source.mailboxId === "string" && source.mailboxId !== mailboxId) {
				throw new RuleDefinitionError("invalid_request", "The rule definition belongs to another mailbox");
			}
			const raw = source ? { ...source, mailboxId } : input.definition;
			const rawRecord = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
			const rawConditions = rawRecord?.conditions;
			let allowRegex = false;
			if (hasRegexConditions(rawConditions)) {
				const existing = await listMailboxRules(db, mailboxId);
				const existingConditions = existing.flatMap((rule) => conditionsFromRow(rule).items);
				if (!unchangedRegexConditions(rawConditions, existingConditions)) {
					throw new RuleDefinitionError("invalid_operator", "Regular expressions are only kept from an existing rule");
				}
				allowRegex = true;
			}
			definition = parseRuleDefinitionBody(raw, mailboxId, { allowRegex });
		} catch (error) {
			if (error instanceof RuleDefinitionError) throw new RuleApplyError(error.code, error.message, 400);
			throw error;
		}
		const invalidTarget = await validateRuleTargets(db, mailboxId, definition);
		if (invalidTarget) throw new RuleApplyError(invalidTarget.code, invalidTarget.error, invalidTarget.status);
		const columns = toStoredRuleColumns(definition);
		rules = [{
			id: "definition",
			mailboxId,
			action: columns.action,
			folderId: columns.folderId,
			labelIds: columns.labelIds,
			forwardTo: columns.forwardTo,
			keepCopy: columns.keepCopy,
			conditions: columns.conditions,
			options: columns.options,
			pattern: columns.pattern,
			matchField: columns.matchField,
			matchOperator: columns.matchOperator,
			matchValue: columns.matchValue,
		}];
		validFolderIds = new Set(columns.folderId ? [columns.folderId] : []);
		validLabelIds = new Set(definition.actions.labelIds);
		forwardsSkipped = definition.actions.forwardTo !== null;
	} else {
		const all = await listMailboxRules(db, mailboxId);
		let selected;
		if (input.ruleIds !== undefined) {
			if (!Array.isArray(input.ruleIds) || input.ruleIds.some((id) => typeof id !== "string" || !id)) {
				throw new RuleApplyError("invalid_request", "Rule ids are not valid", 400);
			}
			const selectedIds = new Set(input.ruleIds as string[]);
			const known = new Set(all.map((rule) => rule.id));
			if ([...selectedIds].some((id) => !known.has(id))) throw new RuleApplyError("rule_not_found", "Rule not found", 404);
			selected = all.filter((rule) => selectedIds.has(rule.id));
		} else {
			selected = all.filter((rule) => rule.enabled);
		}
		rules = selected as unknown as RuleLike[];
		const targets = await loadValidRuleTargets(db, mailboxId, selected);
		validFolderIds = targets.validFolderIds;
		validLabelIds = targets.validLabelIds;
		forwardsSkipped = rules.some((rule) => actionsFromRow(rule).forwardTo !== null);
	}

	const needsContent = rules.some((rule) => {
		if (rule.conditions && rule.conditions.trim()) {
			return conditionsFromRow(rule).items.some((condition) => condition.field === "content");
		}
		return rule.matchField === "content";
	});

	const cursor = typeof input.cursor === "string" && input.cursor ? decodeCursor(input.cursor) : null;
	let scopeCondition: SQL | undefined;
	if (scope === "inbox") scopeCondition = and(isNull(messages.folderId), eq(messages.status, "received"));
	else if (scope === "archive") scopeCondition = and(isNull(messages.folderId), eq(messages.status, "archived"));
	else if (scope === "all") scopeCondition = or(and(isNull(messages.folderId), inArray(messages.status, ["received", "archived"])), isNotNull(messages.folderId));
	else scopeCondition = eq(messages.folderId, scopeFolderId as string);

	const cursorCondition = cursor
		? (() => {
			const date = new Date(cursor.t * 1000);
			return or(lt(messages.createdAt, date), and(eq(messages.createdAt, date), lt(messages.id, cursor.i)));
		})()
		: undefined;

	const baseColumns = {
		id: messages.id,
		mailboxId: messages.mailboxId,
		direction: messages.direction,
		status: messages.status,
		read: messages.read,
		starred: messages.starred,
		folderId: messages.folderId,
		snoozedUntil: messages.snoozedUntil,
		privateDraft: messages.privateDraft,
		fromAddr: messages.fromAddr,
		toAddr: messages.toAddr,
		ccAddr: messages.ccAddr,
		subject: messages.subject,
		rawR2Key: messages.rawR2Key,
		createdAt: messages.createdAt,
	};
	const columns = needsContent
		? { ...baseColumns, snippet: messages.snippet, textBody: messages.textBody, htmlBody: messages.htmlBody }
		: baseColumns;
	const rows = await db
		.select(columns)
		.from(messages)
		.where(and(
			eq(messages.mailboxId, mailboxId),
			// Apply changes received mail only: sent mail (even archived) is never moved or changed.
			eq(messages.direction, "inbound"),
			// A past snooze is woken mail and counts as normal; one still in the future is left alone.
			or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date())),
			eq(messages.privateDraft, false),
			notInArray(messages.status, EXCLUDED_STATUSES),
			scopeCondition,
			cursorCondition,
		))
		.orderBy(desc(messages.createdAt), desc(messages.id))
		.limit(APPLY_BATCH_SIZE) as unknown as StoredMessageRow[];

	if (rows.length === 0) {
		return { checked: 0, matched: 0, changed: 0, sample: [], nextCursor: null, forwardsSkipped };
	}

	let attachmentMapPromise: Promise<Map<string, boolean>> | null = null;
	const loadAttachmentMap = () => {
		if (!attachmentMapPromise) {
			attachmentMapPromise = (async () => {
				const map = new Map<string, boolean>();
				const ids = rows.map((row) => row.id);
				const found = await db
					.select({ messageId: messageAttachments.messageId })
					.from(messageAttachments)
					.where(and(
						inArray(messageAttachments.messageId, ids),
						ne(messageAttachments.disposition, "inline"),
						isNull(messageAttachments.trashedAt),
					));
				for (const item of found) map.set(item.messageId, true);
				return map;
			})();
		}
		return attachmentMapPromise;
	};

	const headerCache = new Map<string, Promise<Record<string, string> | undefined>>();
	const loadHeaders = (rawR2Key: string | null) => {
		if (!rawR2Key) return Promise.resolve(undefined);
		const cached = headerCache.get(rawR2Key);
		if (cached) return cached;
		const promise = (async () => {
			try {
				const object = await env.BUCKET.get(rawR2Key, { range: { offset: 0, length: HEADER_RANGE_BYTES } });
				if (!object) return undefined;
				return readHeaderMap(await object.arrayBuffer());
			} catch {
				return undefined;
			}
		})();
		headerCache.set(rawR2Key, promise);
		return promise;
	};

	const sizeCache = new Map<string, Promise<number | null>>();
	const loadSize = (rawR2Key: string | null) => {
		if (!rawR2Key) return Promise.resolve(null);
		const cached = sizeCache.get(rawR2Key);
		if (cached) return cached;
		const promise = (async () => {
			try {
				const bucket = env.BUCKET as unknown as {
					head?: (key: string) => Promise<{ size?: number } | null>;
					get: (key: string) => Promise<{ size?: number; arrayBuffer?: () => Promise<ArrayBuffer> } | null>;
				};
				if (typeof bucket.head === "function") {
					const head = await bucket.head(rawR2Key);
					if (!head || typeof head.size !== "number") return null;
					return messageSizeKb(head.size);
				}
				const object = await bucket.get(rawR2Key);
				if (!object) return null;
				if (typeof object.size === "number") return messageSizeKb(object.size);
				if (object.arrayBuffer) return messageSizeKb((await object.arrayBuffer()).byteLength);
				return null;
			} catch {
				return null;
			}
		})();
		sizeCache.set(rawR2Key, promise);
		return promise;
	};

	type MatchedPlan = {
		row: StoredMessageRow;
		outcome: Awaited<ReturnType<typeof evaluateMailboxRules>>;
	};

	const matchedPlans: MatchedPlan[] = [];
	const sample: ApplySampleItem[] = [];

	for (const row of rows) {
		const contentValue = needsContent
			? [row.textBody, row.htmlBody, row.snippet].filter(Boolean).join(" ")
			: undefined;
		const baseContext: RuleMatchContext = {
			envelopeFrom: row.fromAddr,
			fromAddress: row.fromAddr,
			envelopeTo: row.toAddr,
			headerTo: row.toAddr,
			headerCc: row.ccAddr,
			subject: row.subject,
			content: contentValue,
			headers: undefined,
			hasAttachment: undefined,
			sizeKb: undefined,
			includeEnvelopeSender: false,
		};
		const legacyInput = {
			toAddress: row.toAddr,
			fromAddress: row.fromAddr,
			subject: row.subject,
			content: contentValue,
			headers: undefined as Record<string, string> | undefined,
		};
		const matchesStoredRule = async (rule: RuleLike): Promise<boolean> => {
			if (rule.conditions && rule.conditions.trim()) {
				const stored = conditionsFromRow(rule);
				if (stored.items.length === 0) return false;
				const sorted = [...stored.items].sort((left, right) => conditionCost(left) - conditionCost(right));
				const evaluate = async (condition: RuleCondition): Promise<boolean> => {
					let context = baseContext;
					if (condition.field === "content") {
						context = { ...baseContext, content: contentValue ?? "" };
					} else if (condition.field === "attachment") {
						const map = await loadAttachmentMap();
						context = { ...baseContext, hasAttachment: map.get(row.id) === true };
					} else if (condition.field === "size") {
						context = { ...baseContext, sizeKb: await loadSize(row.rawR2Key) };
					} else if (condition.field === "mail_type") {
						const headers = await loadHeaders(row.rawR2Key);
						context = { ...baseContext, headers };
					}
					return matchesCondition(condition, context);
				};
				if (stored.match === "all") {
					for (const condition of sorted) if (!(await evaluate(condition))) return false;
					return true;
				}
				if (stored.match === "any") {
					for (const condition of sorted) if (await evaluate(condition)) return true;
					return false;
				}
				return false;
			}
			if (rule.matchField === "mail_type") {
				const headers = await loadHeaders(row.rawR2Key);
				if (headers === undefined) return false;
				return matchesRule(rule as unknown as Parameters<typeof matchesRule>[0], { ...legacyInput, headers });
			}
			if (rule.matchField === "content") {
				if (contentValue === undefined) return false;
				return matchesRule(rule as unknown as Parameters<typeof matchesRule>[0], { ...legacyInput, content: contentValue });
			}
			return matchesRule(rule as unknown as Parameters<typeof matchesRule>[0], legacyInput);
		};
		const outcome = await evaluateMailboxRules(rules as unknown as Parameters<typeof evaluateMailboxRules>[0], {
			matches: (rule) => matchesStoredRule(rule as unknown as RuleLike),
			validFolderIds,
			validLabelIds,
			applyForwardCopyActions: true,
		});
		if (!outcome.matched) continue;
		matchedPlans.push({ row, outcome });
		if (sample.length < SAMPLE_LIMIT) {
			sample.push({
				id: row.id,
				from: row.fromAddr,
				subject: row.subject,
				date: new Date(row.createdAt).toISOString(),
				actions: {
					place: placeFromOutcome(outcome),
					labelIds: outcome.labelIds,
					markRead: outcome.markRead,
					star: outcome.star,
				},
			});
		}
	}

	const labelPlanIds = matchedPlans.filter((plan) => plan.outcome.labelIds.length > 0).map((plan) => plan.row.id);
	const currentLabels = labelPlanIds.length > 0 ? await labelsForMessages(db, labelPlanIds) : new Map();
	const changes: Array<{ id: string; previous: MessageStateSnapshot; next: MessageStateSnapshot }> = [];
	for (const plan of matchedPlans) {
		if (!plan.row.mailboxId) continue;
		const labels = plan.outcome.labelIds.length > 0
			? (currentLabels.get(plan.row.id) ?? []).map((label: { id: string }) => label.id)
			: undefined;
		const { previous, next } = nextStateFor(plan.row, labels, plan.outcome);
		if (getChangedStateFields(previous, next).length === 0) continue;
		changes.push({ id: plan.row.id, previous, next });
	}

	let appliedCount = 0;
	let undoToken: string | undefined;
	if (!input.dryRun && changes.length > 0) {
		const result = await applyRuleBatchForUser(env, user, mailboxId, changes);
		appliedCount = result.applied.length;
		undoToken = result.undoToken;
	}

	const last = rows[rows.length - 1];
	const nextCursor = rows.length === APPLY_BATCH_SIZE ? encodeCursor(last) : null;
	return {
		checked: rows.length,
		matched: matchedPlans.length,
		changed: input.dryRun ? changes.length : appliedCount,
		sample,
		...(undoToken ? { undoToken } : {}),
		nextCursor,
		forwardsSkipped,
	};
}
