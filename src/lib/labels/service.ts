import { and, asc, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { emailClientAccounts, emailClientFolders, emailClientMessages, folders, labels, messageLabels, messages, routingRules } from "@/db/schema";
import { isMissingTableError, isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { selectInBatches } from "@/lib/db-params";
import { inLabelView } from "./conditions";
import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_VALUES } from "@/lib/folders/colors";
import { parseRuleLabelIds } from "@/lib/folders/service";
import { actionsFromRow } from "@/lib/email/rule-definition";
import { selectRoutingRules } from "@/lib/email/routing";
import type { RuleUse } from "@/lib/folders/service";
import type { Label, LabelChip, LabelCount, LabelErrorCode, LabelUpdate, NewLabel } from "./types";

export const MAX_LABEL_COUNT = 500;
const MAX_LABEL_NAME = 80;
const MAX_KEYWORD_LENGTH = 255;
const FORBIDDEN_KEYWORD_CHARS = /[()\{\]%*"\\]/;

export class LabelError extends Error {
	constructor(
		readonly code: LabelErrorCode,
		message: string = code,
		readonly status = code === "not_found" ? 404 : code === "name_taken" || code === "keyword_taken" ? 409 : 400,
	) {
		super(message);
		this.name = "LabelError";
	}
}

const selectLabel = {
	id: labels.id,
	userId: labels.userId,
	mailboxId: labels.mailboxId,
	name: labels.name,
	color: labels.color,
	keyword: labels.keyword,
	sortOrder: labels.sortOrder,
	createdAt: labels.createdAt,
};

/** The JMAP keyword a label name gives: `Rechnungen 2026` becomes `rechnungen-2026`. */
export function labelKeyword(name: string): string {
	const base = String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
	return base || "label";
}

function normalizeLabelName(value: unknown): string {
	if (typeof value !== "string") throw new LabelError("name_invalid", "Label name is required");
	const name = value.trim();
	if (!name || name.length > MAX_LABEL_NAME) throw new LabelError("name_invalid", `Label name must be 1 to ${MAX_LABEL_NAME} characters`);
	return name;
}

function normalizeColor(value: unknown): string {
	if (value === undefined || value === null || value === "") return DEFAULT_FOLDER_COLOR;
	if (typeof value !== "string" || !FOLDER_COLOR_VALUES.includes(value as (typeof FOLDER_COLOR_VALUES)[number])) {
		throw new LabelError("name_invalid", "Invalid label color");
	}
	return value;
}

function normalizeKeyword(value: unknown): string {
	if (typeof value !== "string") throw new LabelError("name_invalid", "Label keyword is required");
	const keyword = value.trim().toLowerCase();
	if (!keyword || keyword.startsWith("$") || keyword.length > MAX_KEYWORD_LENGTH || FORBIDDEN_KEYWORD_CHARS.test(keyword)) {
		throw new LabelError("name_invalid", "Invalid label keyword");
	}
	for (let index = 0; index < keyword.length; index += 1) {
		const code = keyword.charCodeAt(index);
		if (code < 0x21 || code > 0x7e) throw new LabelError("name_invalid", "Invalid label keyword");
	}
	return keyword;
}

function sameName(left: string, right: string): boolean {
	return left.trim().toLowerCase() === right.trim().toLowerCase();
}

async function mailboxLabels(db: AppDatabase, mailboxId: string): Promise<Label[]> {
	return db.select(selectLabel).from(labels).where(eq(labels.mailboxId, mailboxId)).orderBy(asc(labels.sortOrder), asc(labels.name));
}

function uniqueKeyword(base: string, taken: Set<string>): string {
	if (!taken.has(base)) return base;
	for (let index = 2; ; index += 1) {
		const candidate = `${base}-${index}`;
		if (!taken.has(candidate)) return candidate;
		if (candidate.length > MAX_KEYWORD_LENGTH) throw new LabelError("name_invalid", "Label keyword is too long");
	}
}

/** The labels of a mailbox, in their order. */
export async function listLabels(db: AppDatabase, mailboxId: string): Promise<Label[]> {
	return mailboxLabels(db, mailboxId);
}

export async function createLabel(db: AppDatabase, input: NewLabel): Promise<Label> {
	const name = normalizeLabelName(input.name);
	const color = normalizeColor(input.color);
	const rows = await mailboxLabels(db, input.mailboxId);
	if (rows.length >= MAX_LABEL_COUNT) throw new LabelError("too_many", `A mailbox can have at most ${MAX_LABEL_COUNT} labels`);
	if (rows.some((row) => sameName(row.name, name))) throw new LabelError("name_taken", "A label with that name already exists");
	const takenKeywords = new Set(rows.map((row) => row.keyword));
	let keyword: string;
	if (input.keyword !== undefined) {
		keyword = normalizeKeyword(input.keyword);
		if (takenKeywords.has(keyword)) throw new LabelError("keyword_taken", "That label keyword is already in use");
	} else {
		keyword = uniqueKeyword(labelKeyword(name), takenKeywords);
	}
	const sortOrder = rows.reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
	const id = newId("lbl");
	try {
		await db.insert(labels).values({ id, userId: input.userId, mailboxId: input.mailboxId, name, color, keyword, sortOrder });
	} catch (error) {
		if (isUniqueConstraintError(error)) throw new LabelError("keyword_taken", "That label keyword is already in use");
		throw error;
	}
	const [created] = await db.select(selectLabel).from(labels).where(eq(labels.id, id)).limit(1);
	return created;
}

export async function updateLabel(db: AppDatabase, id: string, patch: LabelUpdate): Promise<Label> {
	const [existing] = await db.select(selectLabel).from(labels).where(eq(labels.id, id)).limit(1);
	if (!existing) throw new LabelError("not_found", "Label not found");
	const rows = await mailboxLabels(db, existing.mailboxId);
	const name = patch.name === undefined ? existing.name : normalizeLabelName(patch.name);
	const color = patch.color === undefined ? existing.color : normalizeColor(patch.color);
	const sortOrder = patch.sortOrder === undefined ? existing.sortOrder : Math.trunc(Number(patch.sortOrder));
	if (!Number.isFinite(sortOrder)) throw new LabelError("name_invalid", "Invalid label order");
	if (rows.some((row) => row.id !== id && sameName(row.name, name))) throw new LabelError("name_taken", "A label with that name already exists");
	let keyword = existing.keyword;
	if (patch.keyword !== undefined) {
		keyword = normalizeKeyword(patch.keyword);
		if (rows.some((row) => row.id !== id && row.keyword === keyword)) throw new LabelError("keyword_taken", "That label keyword is already in use");
	}
	try {
		await db.update(labels).set({ name, color, keyword, sortOrder }).where(eq(labels.id, id));
	} catch (error) {
		if (isUniqueConstraintError(error)) throw new LabelError("keyword_taken", "That label keyword is already in use");
		throw error;
	}
	const [updated] = await db.select(selectLabel).from(labels).where(eq(labels.id, id)).limit(1);
	return updated;
}

/** Rules that add this label. */
export async function rulesUsingLabel(db: AppDatabase, labelId: string): Promise<RuleUse[]> {
	const rules = await selectRoutingRules(db, ne(routingRules.labelIds, "[]"));
	return rules.filter((rule) => parseRuleLabelIds(rule.labelIds).includes(labelId)).map(({ id, name }) => ({ id, name }));
}

/** Takes the label off every rule; a rule left without any action is switched off. */
export async function clearLabelFromRules(db: AppDatabase, labelId: string): Promise<{ rules: number; disabled: number }> {
	const rules = await selectRoutingRules(db, ne(routingRules.labelIds, "[]"));
	let rulesChanged = 0;
	let disabled = 0;
	for (const rule of rules) {
		const labelIds = parseRuleLabelIds(rule.labelIds);
		if (!labelIds.includes(labelId)) continue;
		const next = labelIds.filter((id) => id !== labelId);
		const actions = actionsFromRow({ ...rule, labelIds: JSON.stringify(next) });
		const hasAction = rule.action !== "store"
			|| actions.place !== null
			|| actions.labelIds.length > 0
			|| actions.markRead
			|| actions.star
			|| actions.forwardTo !== null;
		const disable = !hasAction;
		await db.update(routingRules).set({ labelIds: JSON.stringify(next), ...(disable ? { enabled: false } : {}) }).where(eq(routingRules.id, rule.id));
		rulesChanged += 1;
		if (disable && rule.enabled) disabled += 1;
	}
	return { rules: rulesChanged, disabled };
}

export async function deleteLabel(db: AppDatabase, id: string): Promise<{ rules: number; disabled: number }> {
	const [existing] = await db.select({ id: labels.id }).from(labels).where(eq(labels.id, id)).limit(1);
	if (!existing) throw new LabelError("not_found", "Label not found");
	await db.delete(labels).where(eq(labels.id, id));
	return clearLabelFromRules(db, id);
}

/** Adds and removes labels on messages. Labels of another mailbox are ignored; nothing moves. */
export async function setMessageLabels(
	db: AppDatabase,
	messageIds: string[],
	change: { add?: string[]; remove?: string[] },
): Promise<{ added: number; removed: number }> {
	const ids = [...new Set((messageIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
	const addIds = [...new Set((change?.add ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
	const removeIds = [...new Set((change?.remove ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
	if (ids.length === 0 || (addIds.length === 0 && removeIds.length === 0)) return { added: 0, removed: 0 };

	const messageRows: Array<{ id: string; mailboxId: string | null }> = [];
	for (let offset = 0; offset < ids.length; offset += 90) {
		messageRows.push(...await db.select({ id: messages.id, mailboxId: messages.mailboxId }).from(messages).where(inArray(messages.id, ids.slice(offset, offset + 90))));
	}
	const mailboxOf = new Map(messageRows.filter((row) => row.mailboxId).map((row) => [row.id, row.mailboxId!]));
	if (mailboxOf.size === 0) return { added: 0, removed: 0 };

	const labelIds = [...new Set([...addIds, ...removeIds])];
	const labelMailbox = new Map<string, string>();
	for (let offset = 0; offset < labelIds.length; offset += 90) {
		const found = await db.select({ id: labels.id, mailboxId: labels.mailboxId }).from(labels).where(inArray(labels.id, labelIds.slice(offset, offset + 90)));
		for (const row of found) labelMailbox.set(row.id, row.mailboxId);
	}

	let removed = 0;
	for (const labelId of removeIds) {
		if (!labelMailbox.has(labelId)) continue;
		const targetIds = ids.filter((id) => mailboxOf.get(id) === labelMailbox.get(labelId));
		for (let offset = 0; offset < targetIds.length; offset += 90) {
			const deleted = await db
				.delete(messageLabels)
				.where(and(eq(messageLabels.labelId, labelId), inArray(messageLabels.messageId, targetIds.slice(offset, offset + 90))))
				.returning({ messageId: messageLabels.messageId });
			removed += deleted.length;
		}
	}

	let added = 0;
	const now = new Date();
	for (const labelId of addIds) {
		const mailboxId = labelMailbox.get(labelId);
		if (!mailboxId) continue;
		const targetIds = ids.filter((id) => mailboxOf.get(id) === mailboxId);
		// 25 rows x 4 columns = exactly D1's 100 bound parameters.
		for (let offset = 0; offset < targetIds.length; offset += 25) {
			const rows = targetIds.slice(offset, offset + 25).map((messageId) => ({ labelId, messageId, mailboxId, createdAt: now }));
			const inserted = await db.insert(messageLabels).values(rows).onConflictDoNothing().returning({ messageId: messageLabels.messageId });
			added += inserted.length;
		}
	}
	return { added, removed };
}

/** The labels of each message, by message id. Messages without labels have no entry. */
export async function labelsForMessages(db: AppDatabase, messageIds: string[]): Promise<Map<string, LabelChip[]>> {
	const result = new Map<string, LabelChip[]>();
	const ids = [...new Set((messageIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
	if (ids.length === 0) return result;
	let found: Array<{ messageId: string; id: string; name: string; color: string }>;
	try {
		found = await selectInBatches(ids, (batch) => db
			.select({ messageId: messageLabels.messageId, id: labels.id, name: labels.name, color: labels.color })
			.from(messageLabels)
			.innerJoin(labels, eq(labels.id, messageLabels.labelId))
			.where(inArray(messageLabels.messageId, batch)));
	} catch (error) {
		if (isMissingTableError(error)) return result;
		throw error;
	}
	if (found.length === 0) return result;
	found.sort((a, b) => a.name.localeCompare(b.name));
	for (const row of found) {
		const chips = result.get(row.messageId) ?? [];
		if (!chips.some((chip) => chip.id === row.id)) chips.push({ id: row.id, name: row.name, color: row.color });
		result.set(row.messageId, chips);
	}
	return result;
}

/**
 * The labels of each list row. A grouped row stands for all messages in
 * `threadMessageIds`, so it shows the labels of every one of them; an
 * ungrouped row shows only its own labels.
 */
export async function labelsForRows(
	db: AppDatabase,
	rows: Array<{ id: string; mailboxId?: string | null; threadMessageIds?: string[] }>,
): Promise<Map<string, LabelChip[]>> {
	const result = new Map<string, LabelChip[]>();
	if (rows.length === 0) return result;
	const rowMemberIds = rows.map((row) => [...new Set([row.id, ...(row.threadMessageIds ?? [])])]);
	const allIds = [...new Set(rowMemberIds.flat())];
	let found: Array<{ messageId: string; mailboxId: string; id: string; name: string; color: string }>;
	try {
		found = await selectInBatches(allIds, (batch) => db
			.select({ messageId: messageLabels.messageId, mailboxId: messageLabels.mailboxId, id: labels.id, name: labels.name, color: labels.color })
			.from(messageLabels)
			.innerJoin(labels, eq(labels.id, messageLabels.labelId))
			.where(inArray(messageLabels.messageId, batch)));
	} catch (error) {
		if (isMissingTableError(error)) return result;
		throw error;
	}
	found.sort((a, b) => a.name.localeCompare(b.name));
	for (let index = 0; index < rows.length; index += 1) {
		const row = rows[index];
		const ids = new Set(rowMemberIds[index]);
		const chips = new Map<string, LabelChip>();
		for (const label of found) {
			if (!ids.has(label.messageId)) continue;
			if (row.mailboxId && label.mailboxId !== row.mailboxId) continue;
			chips.set(label.id, { id: label.id, name: label.name, color: label.color });
		}
		if (chips.size > 0) result.set(row.id, [...chips.values()]);
	}
	return result;
}

/** Unread and total messages carrying each label, within the caller's mailbox/draft scope. */
export async function countLabels(db: AppDatabase, scope?: SQL): Promise<Record<string, LabelCount>> {
	const counts: Record<string, LabelCount> = {};
	try {
		const rows = await db
			.select({
				labelId: messageLabels.labelId,
				direction: messages.direction,
				read: messages.read,
				total: count(),
			})
			.from(messageLabels)
			.innerJoin(messages, eq(messages.id, messageLabels.messageId))
			.where(and(
				...(scope ? [scope] : []),
				eq(messages.mailboxId, messageLabels.mailboxId),
				inLabelView,
			))
			.groupBy(messageLabels.labelId, messages.direction, messages.read);
		for (const row of rows) {
			const entry = counts[row.labelId] ?? { total: 0, unread: 0 };
			const weight = Number(row.total) || 0;
			entry.total += weight;
			if (!row.read && row.direction === "inbound") entry.unread += weight;
			counts[row.labelId] = entry;
		}
	} catch (error) {
		if (isMissingTableError(error)) return counts;
		throw error;
	}
	return counts;
}

// Older released plugins import this name through the SDK.
export const countInboxLabels = countLabels;

/**
 * Files mail that is waiting only in a custom folder into that folder. Older
 * published plugins (external accounts) call this to mean "put the mail in
 * this folder"; only archived mail without a folder qualifies, so a message
 * that is already in the inbox, a system folder or another folder never moves.
 *
 * Only messages the external accounts plugin itself filed into this folder's
 * IMAP path are touched, and they always become `received` in the folder. The
 * published push code sends `sent` mail to the server's Sent folder, so keeping
 * an outbound message `sent` here would move it away from its folder on the
 * server. A deleted folder is never recreated.
 */
export async function applyFolderLabel(db: AppDatabase, mailboxId: string, threadKey: string, folderId: string): Promise<void> {
	try {
		const [folder] = await db.select({ id: folders.id }).from(folders).where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailboxId))).limit(1);
		if (!folder) return;
		let folderPath: string | null = null;
		let pluginTables = false;
		try {
			const [mapping] = await db
				.select({ path: emailClientFolders.path })
				.from(emailClientFolders)
				.innerJoin(emailClientAccounts, eq(emailClientAccounts.id, emailClientFolders.accountId))
				.where(and(eq(emailClientFolders.folderId, folderId), eq(emailClientAccounts.mailboxId, mailboxId)))
				.limit(1);
			pluginTables = true;
			if (!mapping) return;
			folderPath = mapping.path;
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
		const conditions = [
			eq(messages.mailboxId, mailboxId),
			eq(messages.status, "archived"),
			isNull(messages.folderId),
			eq(messages.privateDraft, false),
			or(eq(messages.threadId, threadKey), eq(messages.id, threadKey))!,
		];
		if (pluginTables && folderPath !== null) {
			conditions.push(sql`exists (
				select 1 from ${emailClientMessages} em
				inner join ${emailClientAccounts} ea on ea.id = em.account_id
				where em.message_id = ${messages.id} and em.folder_path = ${folderPath} and ea.mailbox_id = ${mailboxId}
			)`);
		}
		const ids = await db.select({ id: messages.id }).from(messages).where(and(...conditions));
		for (let offset = 0; offset < ids.length; offset += 90) {
			const chunkIds = ids.slice(offset, offset + 90).map((row) => row.id);
			await db.update(messages)
				.set({ folderId, status: "received" })
				.where(and(
					inArray(messages.id, chunkIds),
					eq(messages.mailboxId, mailboxId),
					eq(messages.status, "archived"),
					isNull(messages.folderId),
				));
		}
	} catch (error) {
		if (isMissingTableError(error)) return;
		throw error;
	}
}
