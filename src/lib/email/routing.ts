import { eq, and, asc, desc, getTableColumns, inArray, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains, folders, labels, mailboxAliases, mailboxes, routingRules, users } from "@/db/schema";
import { isMissingColumnError } from "@/lib/database-errors";
import { selectInBatches } from "@/lib/db-params";
import { getEmailAddress } from "@/lib/email/address";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { getMailHeader, isBulkMail, type MailHeaders } from "@/lib/email/bulk-mail";
import { MAIL_TYPE_BULK } from "@/lib/email/mail-type-rule";
import { normalizeRecipientLocalPart, parseRecipientAddress } from "@/lib/email/recipient-address";
import { isBacktrackingRisk, MAX_REGEX_INPUT } from "@/lib/email/rule-regex-utils";
import { decodeEncodedWordsWithStatus } from "@/lib/email/encoded-words";
import {
	actionsFromRow,
	conditionsFromRow,
	matchesCondition,
	matchesConditions,
	parseRuleOptionsColumn,
	type RuleCondition,
	type RuleMatchContext,
} from "@/lib/email/rule-definition";

export type ResolvedMailbox = {
	mailboxId: string;
	folderId: string | null;
	userId: string;
	domainId: string;
	localPart: string;
	hostname: string;
	displayName: string | null;
};

export type RoutingDecision = {
	action: "store" | "forward" | "reject";
	mailbox?: ResolvedMailbox;
	forwardTo?: string;
	/** Forward rules drop the message unless the rule also keeps a copy in the mailbox. */
	keepCopy?: boolean;
	rejectReason?: string;
	/** Set when a domain-scope rule produced this decision, so the caller can record a match. */
	ruleId?: string;
};

export type InboxRuleDestination = {
	status: "received" | "archived" | "spam" | "trash";
	folderId: string | null;
	/** Labels the rule adds to the delivered message. */
	labelIds: string[];
	markRead?: boolean;
	star?: boolean;
};

export type MailboxRuleTarget = {
	action: "store" | "forward" | "spam" | "trash";
	folderId: string | null;
	labelIds: string[];
	forwardTo: string | null;
	keepCopy: boolean;
};

export type RuleTargetInput = {
	destination?: string;
	folderId?: string;
	labelIds?: string[];
	labelId?: string;
	forwardTo?: string;
	keepCopy?: boolean;
	matchField?: string;
};

/** Rules may store several label ids as a JSON text array; older rows may be empty. */
export function parseRuleLabelIds(value: string | null | undefined): string[] {
	if (!value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];
	} catch {
		return [];
	}
}

type RuleRow = typeof routingRules.$inferSelect;

const routingRuleColumns = getTableColumns(routingRules);
const { labelIds: _routingRuleLabelIds, conditions: _routingRuleConditions, options: _routingRuleOptions, ...routingRuleBaseColumns } = routingRuleColumns;
const routingRuleColumnsWithoutNewOptions = { ...routingRuleColumns };
delete (routingRuleColumnsWithoutNewOptions as Record<string, unknown>).conditions;
delete (routingRuleColumnsWithoutNewOptions as Record<string, unknown>).options;
const routingRuleColumnsWithoutLabels = routingRuleBaseColumns;

/**
 * Routing-rule rows with `label_ids`, `conditions` and `options`, or the same rows with
 * empty values for whichever of those columns a database has not got yet. A missing
 * column must never skip block, forward, filing, label or spam rules or break the rule pages.
 */
export async function selectRoutingRules(
	db: AppDatabase,
	where: SQL | undefined,
	orderBy: SQL[] = [],
	limit?: number,
): Promise<RuleRow[]> {
	const run = async (columns: Record<string, unknown>, defaults: Partial<RuleRow>) => {
		const query = db.select(columns as typeof routingRuleColumns).from(routingRules).where(where);
		const ordered = orderBy.length ? query.orderBy(...orderBy) : query;
		const rows = await (limit === undefined ? ordered : ordered.limit(limit));
		return rows.map((row) => ({ ...row, ...defaults } as RuleRow));
	};
	const variants: Array<{ columns: Record<string, unknown>; defaults: Partial<RuleRow> }> = [
		{ columns: routingRuleColumns, defaults: {} },
		{ columns: routingRuleColumnsWithoutNewOptions, defaults: { conditions: null, options: null } },
		{ columns: routingRuleColumnsWithoutLabels, defaults: { labelIds: "[]", conditions: null, options: null } },
	];
	for (let index = 0; index < variants.length; index += 1) {
		try {
			return await run(variants[index].columns, variants[index].defaults);
		} catch (error) {
			if (!isMissingColumnError(error) || index === variants.length - 1) throw error;
		}
	}
	return [];
}

/** The running order of a mailbox's rules: priority first, then the oldest rule. */
export const MAILBOX_RULE_ORDER = [desc(routingRules.priority), asc(routingRules.createdAt)] as const;

export async function listMailboxRules(db: AppDatabase, mailboxId: string): Promise<RuleRow[]> {
	return selectRoutingRules(
		db,
		and(eq(routingRules.mailboxId, mailboxId), eq(routingRules.scope, "mailbox")),
		[...MAILBOX_RULE_ORDER],
	);
}

export type RuleMatchInput = {
	toAddress: string;
	fromAddress?: string | null;
	fromName?: string | null;
	/** Envelope sender, when it differs from the From header. */
	envelopeFrom?: string | null;
	headerTo?: string | null;
	headerCc?: string | null;
	subject?: string | null;
	content?: string | null;
	/** Message headers, for rules on the `mail_type` field. Without them such a rule never matches. */
	headers?: MailHeaders | null;
	hasAttachment?: boolean;
	sizeKb?: number | null;
	includeEnvelopeSender?: boolean;
	forwardSafe?: boolean;
	subjectDecodeFailed?: boolean;
	senderNameDecodeFailed?: boolean;
};

export type ResolveInboundOptions = {
	/** Message headers, so domain and mailbox-forward rules can match `mail_type`. */
	headers?: MailHeaders | null;
	/** The message carries our forward marker: no rule forwards it again. */
	alreadyForwarded?: boolean;
	/**
	 * Apply the mailbox owner's own forwarding rules. Only the receiving handlers set this:
	 * they can still forward the live message, and they know the subject.
	 *
	 * `from` is the From header. Folder, spam and trash rules match the From header, so a
	 * forward rule on the same sender field must match it too, not only the envelope
	 * sender, which bulk senders set to a bounce address the user never sees.
	 */
	mailboxForwards?: { subject?: string | null; from?: string | null };
};

/**
 * Resolves what should happen to an inbound message addressed to `toAddress`.
 *
 * Domain-scope rules are evaluated in three phases so that a broad catch-all can never
 * shadow a real mailbox:
 *   1. `reject` rules (block lists) — highest precedence, evaluated before delivery.
 *   2. exact mailbox, then multi-domain mailbox aliases.
 *   3. remaining `forward` / `store` rules — the catch-all fallback.
 * Within each phase rules run by descending priority, then oldest first.
 */
export async function resolveInboundAddress(
	db: AppDatabase,
	toAddress: string,
	fromAddress?: string | null,
	options: ResolveInboundOptions = {},
): Promise<RoutingDecision | null> {
	const parsed = parseRecipientAddress(toAddress);
	if (!parsed) return null;

	const [domain] = await db
		.select()
		.from(domains)
		.where(and(eq(domains.hostname, parsed.domain), eq(domains.status, "active")))
		.limit(1);

	if (!domain) return null;

	const domainRules = await listDomainRules(db, domain.id);
	const matchInput: RuleMatchInput = { toAddress, fromAddress, headers: options.headers };
	if (options.headers) {
		matchInput.headerTo = getMailHeader(options.headers, "to") || null;
		matchInput.headerCc = getMailHeader(options.headers, "cc") || null;
	}

	// Phase 1 — block rules run before any mailbox lookup so they can block a sender
	// even when the recipient is a real mailbox.
	for (const rule of domainRules) {
		if (rule.action !== "reject") continue;
		// Backstop: the API refuses this combination; a stored row must never bounce bulk-matched mail.
		if (rule.matchField === "mail_type") continue;
		if (!matchesRule(rule, matchInput)) continue;
		return {
			action: "reject",
			rejectReason: rule.rejectReason?.trim() || "Message rejected by routing rule",
			ruleId: rule.id,
		};
	}

	// Phase 2 — a real mailbox always wins over a catch-all.
	const exactMailboxes = await db
		.select()
		.from(mailboxes)
		.where(and(eq(mailboxes.domainId, domain.id), eq(mailboxes.disabled, false)));
	const exactMailbox = exactMailboxes.find(
		(mailbox) => normalizeRecipientLocalPart(mailbox.localPart) === parsed.localPart,
	);
	let mailbox = exactMailbox ?? await resolveMailboxAlias(db, domain.id, parsed.localPart);
	// A disabled alias keeps owning its address: reject instead of letting a
	// use-all-domains mailbox or a catch-all rule deliver its mail elsewhere.
	if (!mailbox && await findDisabledAlias(db, domain.id, parsed.localPart)) {
		return { action: "reject", rejectReason: "Mailbox unavailable" };
	}
	mailbox ??= await resolveMailboxDomainAlias(db, parsed.localPart, parsed.normalizedAddress);

	if (mailbox) {
		const resolved = toResolvedMailbox(mailbox, domain.id, domain.hostname);
		const matched = options.mailboxForwards
			? await findMailboxForward(
				db,
				mailbox.id,
				{ ...matchInput, subject: options.mailboxForwards.subject },
				options.mailboxForwards.from,
			)
			: null;
		// A disabled or deleted owner's own rules stop applying; the mail is still stored.
		const forward = matched && await isActiveUser(db, mailbox.userId) ? matched : null;
		if (forward?.forwardTo) {
			return {
				action: "forward",
				forwardTo: forward.forwardTo,
				keepCopy: forward.keepCopy || ruleConditionsIncludeMailType(forward),
				mailbox: resolved,
				ruleId: forward.id,
			};
		}
		return { action: "store", mailbox: resolved };
	}

	// Phase 3 — catch-all and forwarding fallbacks.
	for (const rule of domainRules) {
		if (rule.action !== "forward" && rule.action !== "store") continue;
		if (!matchesRule(rule, matchInput)) continue;

		if (rule.action === "forward") {
			const forwardTo = rule.forwardTo?.trim();
			if (!forwardTo) continue;
			const catchAll = rule.mailboxId ? await getRuleMailbox(db, rule.mailboxId, domain.id) : null;
			// Mail that was already forwarded is not sent on again; it stays in the rule's copy mailbox.
			if (options.alreadyForwarded) {
				if (catchAll) return { action: "store", mailbox: catchAll, ruleId: rule.id };
				continue;
			}
			const bulkRule = rule.matchField === "mail_type";
			// Backstop: a mail_type forward always keeps a copy; without a copy target it is skipped.
			if (bulkRule && !catchAll) continue;
			return {
				action: "forward",
				forwardTo,
				keepCopy: (rule.keepCopy || bulkRule) && !!catchAll,
				mailbox: catchAll ?? undefined,
				ruleId: rule.id,
			};
		}

		if (!rule.mailboxId) continue;
		const catchAll = await getRuleMailbox(db, rule.mailboxId, domain.id);
		if (!catchAll) continue;
		return { action: "store", mailbox: catchAll, ruleId: rule.id };
	}

	return null;
}

function ruleConditionsIncludeMailType(rule: RuleRow): boolean {
	if (rule.conditions && rule.conditions.trim()) {
		try {
			const parsed = JSON.parse(rule.conditions) as { items?: Array<{ field?: unknown }> };
			return Array.isArray(parsed.items) && parsed.items.some((item) => item?.field === "mail_type");
		} catch {
			return false;
		}
	}
	return rule.matchField === "mail_type";
}

async function isActiveUser(db: AppDatabase, userId: string): Promise<boolean> {
	const [user] = await db.select({ disabled: users.disabled, deletedAt: users.deletedAt }).from(users).where(eq(users.id, userId)).limit(1);
	return !!user && !user.disabled && !user.deletedAt;
}

/**
 * The first enabled forward rule of a mailbox that matches, by descending priority.
 * Old rules match a sender condition against either the envelope sender or the From header;
 * new rules see both at once for `sender`/`email`.
 */
async function findMailboxForward(
	db: AppDatabase,
	mailboxId: string,
	input: RuleMatchInput,
	headerFrom?: string | null,
): Promise<RuleRow | null> {
	const rules = await selectRoutingRules(
		db,
		and(
			eq(routingRules.mailboxId, mailboxId),
			eq(routingRules.scope, "mailbox"),
			eq(routingRules.action, "forward"),
			eq(routingRules.enabled, true),
		),
		[desc(routingRules.priority), asc(routingRules.createdAt)],
	);
	// Decode encoded subjects and display names once before matching, like the MIME parser does
	// for arrival, so both phases see the same text for every connector.
	const decodedSubject = typeof input.subject === "string"
		? decodeEncodedWordsWithStatus(input.subject)
		: { value: input.subject ?? null, failed: false };
	const decodedFrom = typeof headerFrom === "string"
		? decodeEncodedWordsWithStatus(headerFrom)
		: { value: headerFrom ?? null, failed: false };
	const forwardInput: RuleMatchInput = {
		...input,
		subject: decodedSubject.value,
		forwardSafe: true,
		subjectDecodeFailed: decodedSubject.failed,
		senderNameDecodeFailed: decodedFrom.failed,
	};
	return rules.find((rule) => rule.forwardTo?.trim() && matchesForwardRule(rule, forwardInput, decodedFrom.value)) ?? null;
}

function matchesForwardRule(
	rule: MatchableRule & { conditions?: string | null },
	input: RuleMatchInput,
	headerFrom?: string | null,
): boolean {
	if (rule.conditions && rule.conditions.trim()) {
		const context: RuleMatchContext = {
			envelopeFrom: input.fromAddress ?? input.envelopeFrom ?? null,
			fromAddress: headerFrom ?? input.fromAddress ?? null,
			fromName: input.fromName,
			envelopeTo: input.toAddress,
			headerTo: input.headerTo ?? null,
			headerCc: input.headerCc ?? null,
			subject: input.subject,
			content: undefined,
			headers: input.headers ?? {},
			includeEnvelopeSender: true,
			forwardSafe: input.forwardSafe === true,
			subjectDecodeFailed: input.subjectDecodeFailed === true,
			senderNameDecodeFailed: input.senderNameDecodeFailed === true,
		};
		return matchesConditions(conditionsFromRow(rule), context);
	}
	if (matchesRule(rule, input)) return true;
	if (!headerFrom?.trim()) return false;
	return matchesRule(rule, { ...input, fromAddress: headerFrom });
}

async function listDomainRules(db: AppDatabase, domainId: string): Promise<RuleRow[]> {
	return selectRoutingRules(
		db,
		and(
			eq(routingRules.domainId, domainId),
			eq(routingRules.scope, "domain"),
			eq(routingRules.enabled, true),
		),
		[desc(routingRules.priority), asc(routingRules.createdAt)],
	);
}

async function getRuleMailbox(
	db: AppDatabase,
	mailboxId: string,
	domainId: string,
): Promise<ResolvedMailbox | null> {
	const [mailbox] = await db
		.select()
		.from(mailboxes)
		.where(and(eq(mailboxes.id, mailboxId), eq(mailboxes.disabled, false)))
		.limit(1);
	if (!mailbox) return null;

	const [domain] = await db
		.select({ hostname: domains.hostname })
		.from(domains)
		.where(eq(domains.id, domainId))
		.limit(1);
	if (!domain) return null;

	return toResolvedMailbox(mailbox, domainId, domain.hostname);
}

function toResolvedMailbox(
	mailbox: typeof mailboxes.$inferSelect,
	domainId: string,
	hostname: string,
): ResolvedMailbox {
	return {
		mailboxId: mailbox.id,
		folderId: null,
		userId: mailbox.userId,
		domainId,
		localPart: mailbox.localPart,
		hostname,
		displayName: mailbox.displayName,
	};
}

/** Records that a domain rule fired, for the "last matched" column in the routing UI. */
export async function recordRuleMatch(db: AppDatabase, ruleId: string): Promise<void> {
	const [rule] = await db
		.select({ matchCount: routingRules.matchCount })
		.from(routingRules)
		.where(eq(routingRules.id, ruleId))
		.limit(1);
	if (!rule) return;
	await db
		.update(routingRules)
		.set({ matchCount: rule.matchCount + 1, lastMatchedAt: new Date() })
		.where(eq(routingRules.id, ruleId));
}

async function resolveMailboxAlias(db: AppDatabase, domainId: string, localPart: string) {
	const rows = await db
		.select({ mailbox: mailboxes, aliasLocalPart: mailboxAliases.localPart })
		.from(mailboxAliases)
		.innerJoin(mailboxes, eq(mailboxAliases.mailboxId, mailboxes.id))
		.where(and(
			eq(mailboxAliases.domainId, domainId),
			eq(mailboxAliases.enabled, true),
			eq(mailboxes.disabled, false),
		));
	const row = rows.find(
		(item) => normalizeRecipientLocalPart(item.aliasLocalPart) === localPart,
	);
	return row?.mailbox ?? null;
}

async function findDisabledAlias(db: AppDatabase, domainId: string, localPart: string): Promise<boolean> {
	const rows = await db
		.select({ localPart: mailboxAliases.localPart })
		.from(mailboxAliases)
		.where(and(eq(mailboxAliases.domainId, domainId), eq(mailboxAliases.enabled, false)));
	return rows.some((row) => normalizeRecipientLocalPart(row.localPart) === localPart);
}

async function resolveMailboxDomainAlias(
	db: AppDatabase,
	localPart: string,
	normalizedAddress: string,
) {
	const candidates = await db
		.select()
		.from(mailboxes)
		.where(and(eq(mailboxes.useAllDomains, true), eq(mailboxes.disabled, false)));

	for (const mailbox of candidates) {
		if (normalizeRecipientLocalPart(mailbox.localPart) !== localPart) continue;
		const addresses = await getMailboxDomainAddresses(db, mailbox);
		if (addresses.some((address) => parseRecipientAddress(address)?.normalizedAddress === normalizedAddress)) {
			return mailbox;
		}
	}
	return null;
}

export type InputInboxRules = {
	mailboxId: string;
	toAddress: string;
	fromAddress?: string | null;
	fromName?: string | null;
	envelopeFrom?: string | null;
	headerTo?: string | null;
	headerCc?: string | null;
	subject?: string | null;
	content?: string | null;
	headers?: MailHeaders | null;
	hasAttachment?: boolean;
	sizeKb?: number | null;
	/** The forward rule that kept a copy; its other actions apply to the stored copy. */
	forwardCopyRuleId?: string | null;
	forwardKeepCopy?: boolean;
};

export type InboxRuleEvaluation = {
	status: "received" | "archived" | "spam" | "trash";
	folderId: string | null;
	labelIds: string[];
	markRead: boolean;
	star: boolean;
	/** At least one rule's conditions matched, even when the rule changed nothing. */
	matched: boolean;
};

/**
 * Runs an ordered rule list against a match test. Spam and Trash rules come first and win;
 * among the rest the first matching rule decides, unless it says to continue; later rules
 * add labels and flags, and the first rule that names a place decides it.
 */
export async function evaluateMailboxRules(
	rules: RuleRow[],
	options: {
		matches: (rule: RuleRow) => boolean | Promise<boolean>;
		validFolderIds: Set<string>;
		validLabelIds: Set<string>;
		forwardCopyRuleId?: string | null;
		forwardKeepCopy?: boolean;
		/** Apply the other actions of every matched forward that keeps a copy (Apply to stored mail). */
		applyForwardCopyActions?: boolean;
	},
): Promise<InboxRuleEvaluation> {
	const ordered = [
		...rules.filter((rule) => rule.action === "spam" || rule.action === "trash"),
		...rules.filter((rule) => rule.action !== "spam" && rule.action !== "trash"),
	];
	let status: "received" | "archived" = "received";
	let folderId: string | null = null;
	let placeDecided = false;
	const labelIds: string[] = [];
	let markRead = false;
	let star = false;
	let matched = false;

	for (const rule of ordered) {
		if (!(await options.matches(rule))) continue;
		matched = true;

		if (rule.action === "spam" || rule.action === "trash") {
			// Spam and Trash exclude every other action and outrank every other rule.
			return { status: rule.action, folderId: null, labelIds: [], markRead: false, star: false, matched: true };
		}
		const actions = actionsFromRow(rule);
		if (rule.action === "forward") {
			const isCopyRule = options.applyForwardCopyActions === true
				? actions.keepCopy
				: !!options.forwardCopyRuleId
					&& options.forwardKeepCopy === true
					&& rule.id === options.forwardCopyRuleId;
			// A forward without a copy has no stored copy; a forward with one applies its actions to it.
			if (!isCopyRule) continue;
		}

		let rulePlace: { status: "received" | "archived"; folderId: string | null } | null = null;
		if (typeof actions.place === "string" && actions.place.startsWith("folder:")) {
			const id = actions.place.slice("folder:".length);
			if (options.validFolderIds.has(id)) rulePlace = { status: "received", folderId: id };
		} else if (actions.place === "archive") {
			rulePlace = { status: "archived", folderId: null };
		}
		const ruleLabels = actions.labelIds.filter((id) => options.validLabelIds.has(id));
		const contributes = rulePlace !== null || ruleLabels.length > 0 || actions.markRead || actions.star;
		// An old-style forward copy with no other actions lets a later non-forward rule behave as today.
		if (!contributes) continue;

		if (rulePlace && !placeDecided) {
			placeDecided = true;
			status = rulePlace.status;
			folderId = rulePlace.folderId;
		}
		for (const id of ruleLabels) if (!labelIds.includes(id)) labelIds.push(id);
		if (actions.markRead) markRead = true;
		if (actions.star) star = true;
		if (!parseRuleOptionsColumn(rule.options).continue) break;
	}

	return { status, folderId, labelIds, markRead, star, matched };
}

export async function loadValidRuleTargets(db: AppDatabase, mailboxId: string, rules: RuleRow[]) {
	const folderIds = new Set<string>();
	const labelIds = new Set<string>();
	for (const rule of rules) {
		const actions = actionsFromRow(rule);
		if (typeof actions.place === "string" && actions.place.startsWith("folder:")) {
			folderIds.add(actions.place.slice("folder:".length));
		}
		for (const id of actions.labelIds) labelIds.add(id);
	}
	const validFolderIds = new Set<string>();
	const validLabelIds = new Set<string>();
	if (folderIds.size > 0) {
		const rows = await selectInBatches([...folderIds], (batch) => db
			.select({ id: folders.id })
			.from(folders)
			.where(and(eq(folders.mailboxId, mailboxId), inArray(folders.id, batch))));
		for (const row of rows) validFolderIds.add(row.id);
	}
	if (labelIds.size > 0) {
		const rows = await selectInBatches([...labelIds], (batch) => db
			.select({ id: labels.id })
			.from(labels)
			.where(and(eq(labels.mailboxId, mailboxId), inArray(labels.id, batch))));
		for (const row of rows) validLabelIds.add(row.id);
	}
	return { validFolderIds, validLabelIds };
}

function legacyMatchInput(input: InputInboxRules): RuleMatchInput {
	return {
		toAddress: input.toAddress,
		fromAddress: input.fromAddress,
		subject: input.subject,
		content: input.content,
		headers: input.headers,
	};
}

function conditionContext(input: InputInboxRules): RuleMatchContext {
	return {
		envelopeFrom: input.envelopeFrom ?? null,
		fromAddress: input.fromAddress ?? null,
		fromName: input.fromName ?? null,
		envelopeTo: input.toAddress,
		headerTo: input.headerTo ?? null,
		headerCc: input.headerCc ?? null,
		subject: input.subject,
		content: input.content === undefined ? undefined : input.content,
		headers: input.headers === undefined ? undefined : (input.headers ?? {}),
		hasAttachment: input.hasAttachment,
		sizeKb: input.sizeKb,
		includeEnvelopeSender: false,
	};
}

/** The full delivery outcome of the mailbox rules, including read and star flags. */
export async function resolveInboxRuleActions(
	db: AppDatabase,
	input: InputInboxRules,
): Promise<InboxRuleEvaluation> {
	const rules = await listMailboxRules(db, input.mailboxId);
	const enabled = rules.filter((rule) => rule.enabled);
	const targets = await loadValidRuleTargets(db, input.mailboxId, enabled);
	const legacy = legacyMatchInput(input);
	const context = conditionContext(input);
	return await evaluateMailboxRules(enabled, {
		// The forward rule that kept this copy already matched in the forward phase (where the
		// envelope sender also counts); its other actions apply to the copy.
		matches: (rule) => (input.forwardKeepCopy === true && input.forwardCopyRuleId === rule.id)
			|| (rule.conditions && rule.conditions.trim()
				? matchesConditions(conditionsFromRow(rule), context)
				: matchesRule(rule, legacy)),
		validFolderIds: targets.validFolderIds,
		validLabelIds: targets.validLabelIds,
		forwardCopyRuleId: input.forwardCopyRuleId,
		forwardKeepCopy: input.forwardKeepCopy,
	});
}

/** The old delivery answer (status, folder and labels only) for callers that do not need the flags. */
export async function resolveInboxRuleDestination(
	db: AppDatabase,
	input: {
		mailboxId: string;
		toAddress: string;
		fromAddress?: string | null;
		subject?: string | null;
		content?: string | null;
		headers?: MailHeaders | null;
		fromName?: string | null;
		envelopeFrom?: string | null;
		headerTo?: string | null;
		headerCc?: string | null;
		hasAttachment?: boolean;
		sizeKb?: number | null;
		forwardCopyRuleId?: string | null;
		forwardKeepCopy?: boolean;
	},
): Promise<InboxRuleDestination> {
	const result = await resolveInboxRuleActions(db, input);
	return { status: result.status, folderId: result.folderId, labelIds: result.labelIds };
}

/**
 * Turns a mailbox rule's destination into the columns that store it. Returns an
 * `error` and `status` instead when the destination is missing or not usable.
 */
export async function resolveRuleTarget(
	db: AppDatabase,
	mailboxId: string,
	input: RuleTargetInput,
): Promise<MailboxRuleTarget | { error: string; status: number }> {
	const destination = input.destination || (input.folderId ? `folder:${input.folderId}` : "");

	if (destination === "forward") {
		// Forwards are actioned while the message is still being received, before its body is
		// available, so a rule that matches on content can never fire.
		if (input.matchField === "content") {
			return { error: "Forwarding rules cannot match on message content", status: 400 };
		}
		if (!input.forwardTo) return { error: "A forwarding address is required", status: 400 };
		return {
			action: "forward",
			folderId: null,
			labelIds: [],
			forwardTo: input.forwardTo,
			keepCopy: input.keepCopy ?? false,
		};
	}

	if (destination === "spam" || destination === "trash") {
		return { action: destination, folderId: null, labelIds: [], forwardTo: null, keepCopy: false };
	}

	const folderId = destination.startsWith("folder:") ? destination.slice("folder:".length) : (input.folderId ?? null);
	const requestedLabels = input.labelIds ?? (input.labelId ? [input.labelId] : []);
	const labelIds = [...new Set(requestedLabels.filter((id) => typeof id === "string" && id.length > 0))];
	if (!folderId && labelIds.length === 0) return { error: "Destination is required", status: 400 };
	if (folderId) {
		const [folder] = await db
			.select({ id: folders.id })
			.from(folders)
			.where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailboxId)))
			.limit(1);
		if (!folder) return { error: "Folder not found", status: 404 };
	}
	if (labelIds.length > 0) {
		const found = await db
			.select({ id: labels.id })
			.from(labels)
			.where(and(eq(labels.mailboxId, mailboxId), inArray(labels.id, labelIds)));
		if (found.length !== labelIds.length) return { error: "Label not found", status: 404 };
	}

	return { action: "store", folderId: folderId || null, labelIds, forwardTo: null, keepCopy: false };
}

type MatchableRule = {
	pattern: string;
	matchField?: string | null;
	matchOperator?: string | null;
	matchValue?: string | null;
	conditions?: string | null;
};

export function matchesRule(rule: MatchableRule, input: RuleMatchInput): boolean {
	if (rule.conditions && rule.conditions.trim()) return matchesConditions(conditionsFromRow(rule), conditionContextFromInput(input));
	// The condition is the field itself ("is bulk mail"); operator and "*" do not apply.
	if (rule.matchField === "mail_type") {
		return (rule.matchValue || rule.pattern).trim().toLowerCase() === MAIL_TYPE_BULK && isBulkMail(input.headers).bulk;
	}
	const rawValue = (rule.matchValue || rule.pattern).trim();
	// "*" is the catch-all pattern used by catch-all and block-everything rules.
	if (rawValue === "*") return true;
	const normalizedRuleValue = normalizeRuleComparisonValue(rule.matchField, rawValue);
	if (!normalizedRuleValue) return false;

	const values = getRuleFieldValues(rule.matchField, input);
	return values.some((value) => {
		if (!value) return false;
		const normalizedValue = normalizeRuleComparisonValue(rule.matchField, value);
		if (!normalizedValue) return false;
		return compareRuleValue(rule.matchOperator, normalizedValue, normalizedRuleValue, rawValue);
	});
}

function conditionContextFromInput(input: RuleMatchInput): RuleMatchContext {
	return {
		envelopeFrom: input.envelopeFrom ?? (input.includeEnvelopeSender ? input.fromAddress ?? null : null),
		fromAddress: input.fromAddress ?? null,
		fromName: input.fromName,
		envelopeTo: input.toAddress,
		headerTo: input.headerTo ?? null,
		headerCc: input.headerCc ?? null,
		subject: input.subject,
		content: input.content,
		headers: input.headers === undefined ? undefined : (input.headers ?? {}),
		hasAttachment: input.hasAttachment,
		sizeKb: input.sizeKb,
		includeEnvelopeSender: input.includeEnvelopeSender,
		forwardSafe: input.forwardSafe,
		subjectDecodeFailed: input.subjectDecodeFailed,
		senderNameDecodeFailed: input.senderNameDecodeFailed,
	};
}

export { matchesCondition };

function compareRuleValue(
	operator: string | null | undefined,
	value: string,
	ruleValue: string,
	rawRuleValue: string,
): boolean {
	switch (operator) {
		case "exact":
			return value === ruleValue;
		case "starts_with":
			return value.startsWith(ruleValue);
		case "ends_with":
			return value.endsWith(ruleValue);
		case "regex":
			return matchesRegex(value, rawRuleValue);
		default:
			return value.includes(ruleValue);
	}
}

/**
 * Rule patterns are operator-authored but still untrusted enough to warrant guarding:
 * an invalid pattern must not throw and take down inbound processing.
 */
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

function normalizeRuleComparisonValue(field: string | null | undefined, value: string | null | undefined): string {
	if (!value) return "";
	if (field === "email" || field === "sender" || field === "recipient") {
		return getEmailAddress(value).trim().toLowerCase();
	}
	return value.toLowerCase();
}

function getRuleFieldValues(field: string | null | undefined, input: RuleMatchInput) {
	if (field === "content") return [input.content];
	if (field === "title") return [input.subject];
	if (field === "sender") return [input.fromAddress];
	if (field === "recipient") return [input.toAddress];
	return [input.fromAddress, input.toAddress];
}
