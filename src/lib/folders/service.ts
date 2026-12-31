import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { schemaDialect } from "@/db/dialect";
import { emailClientFolders, emailClientMessages, folders, mailboxes, messages, routingRules } from "@/db/schema";
import { isMissingTableError, isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { FOLDER_COLOR_VALUES } from "./colors";
import { folderSiblingKey, subtreeIds } from "./tree";
import { actionsFromRow } from "@/lib/email/rule-definition";
import { selectRoutingRules } from "@/lib/email/routing";
import type { Folder, FolderErrorCode, FolderUpdate, NewFolder } from "./types";

export const MAX_FOLDER_DEPTH = 10;
export const MAX_FOLDER_COUNT = 250;
export const MAX_FOLDER_NAME = 80;

export class FolderError extends Error {
	constructor(
		readonly code: FolderErrorCode,
		message: string = code,
		readonly status = code === "not_found" ? 404 : code === "name_taken" ? 409 : 400,
	) {
		super(message);
		this.name = "FolderError";
	}
}

/** A routing rule that names a folder or label. */
export type RuleUse = { id: string; name: string | null };

const selectFolder = {
	id: folders.id,
	userId: folders.userId,
	mailboxId: folders.mailboxId,
	name: folders.name,
	color: folders.color,
	parentId: folders.parentId,
	sortOrder: folders.sortOrder,
	createdAt: folders.createdAt,
};

function normalizeName(value: unknown): string {
	if (typeof value !== "string") throw new FolderError("name_invalid", "Folder name is required");
	const name = value.trim();
	if (!name || name.length > MAX_FOLDER_NAME) throw new FolderError("name_invalid", `Folder name must be 1 to ${MAX_FOLDER_NAME} characters`);
	return name;
}

/** A folder colour is optional: empty means the person chose none, so the icon keeps the navigation colour. */
function normalizeColor(value: unknown): string {
	if (value === undefined || value === null || value === "") return "";
	if (typeof value !== "string" || !FOLDER_COLOR_VALUES.includes(value as (typeof FOLDER_COLOR_VALUES)[number])) {
		throw new FolderError("name_invalid", "Invalid folder color");
	}
	return value;
}

async function mailboxFolders(db: AppDatabase, mailboxId: string): Promise<Folder[]> {
	return db.select(selectFolder).from(folders).where(eq(folders.mailboxId, mailboxId)).orderBy(folders.sortOrder, folders.name);
}

function ancestorChain(rows: Folder[], id: string): string[] {
	const byId = new Map(rows.map((row) => [row.id, row]));
	const chain: string[] = [];
	const seen = new Set<string>();
	let current = byId.get(id);
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		chain.push(current.id);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return chain;
}

function subtreeDepth(rows: Folder[], id: string): number {
	const children = new Map<string, Folder[]>();
	for (const row of rows) {
		if (!row.parentId) continue;
		const list = children.get(row.parentId) ?? [];
		list.push(row);
		children.set(row.parentId, list);
	}
	let deepest = 1;
	const seen = new Set<string>();
	const visit = (current: string, depth: number) => {
		if (seen.has(current)) return;
		seen.add(current);
		deepest = Math.max(deepest, depth);
		for (const child of children.get(current) ?? []) visit(child.id, depth + 1);
	};
	visit(id, 1);
	return deepest;
}

function sameName(left: string, right: string): boolean {
	return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function parseRuleLabelIds(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((id): id is string => typeof id === "string" && id.length > 0);
	if (typeof value !== "string" || !value.trim()) return [];
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
	} catch {
		return [];
	}
}

function ruleHasActionAfter(row: Parameters<typeof actionsFromRow>[0]): boolean {
	if (row.action && row.action !== "store") return true;
	const actions = actionsFromRow(row);
	return actions.place !== null
		|| actions.labelIds.length > 0
		|| actions.markRead
		|| actions.star
		|| actions.forwardTo !== null;
}

/** Rules whose folder destination is this folder or one of its subfolders. */
export async function rulesUsingFolder(db: AppDatabase, folderId: string): Promise<RuleUse[]> {
	const [folder] = await db.select({ id: folders.id, mailboxId: folders.mailboxId }).from(folders).where(eq(folders.id, folderId)).limit(1);
	if (!folder) return [];
	const rows = await mailboxFolders(db, folder.mailboxId);
	const ids = new Set(subtreeIds(rows, folderId));
	const rules = await selectRoutingRules(db, isNotNull(routingRules.folderId));
	return rules.filter((rule) => rule.folderId !== null && ids.has(rule.folderId)).map(({ id, name }) => ({ id, name }));
}

/** Clears folder destinations of this folder and its subfolders; a rule left without any action is switched off. */
export async function clearFolderFromRules(db: AppDatabase, folderId: string): Promise<{ rules: number; disabled: number }> {
	const [folder] = await db.select({ id: folders.id, mailboxId: folders.mailboxId }).from(folders).where(eq(folders.id, folderId)).limit(1);
	if (!folder) return { rules: 0, disabled: 0 };
	const rows = await mailboxFolders(db, folder.mailboxId);
	const ids = new Set(subtreeIds(rows, folderId));
	const candidates = await selectRoutingRules(db, isNotNull(routingRules.folderId));
	let rules = 0;
	let disabled = 0;
	for (const rule of candidates) {
		if (!rule.folderId || !ids.has(rule.folderId)) continue;
		const disable = !ruleHasActionAfter({ ...rule, folderId: null, labelIds: rule.labelIds ?? "[]" });
		await db.update(routingRules).set({ folderId: null, ...(disable ? { enabled: false } : {}) }).where(eq(routingRules.id, rule.id));
		rules += 1;
		if (disable && rule.enabled) disabled += 1;
	}
	return { rules, disabled };
}

/** All folders of a mailbox in display order. */
export async function listFolders(db: AppDatabase, mailboxId: string): Promise<Folder[]> {
	return mailboxFolders(db, mailboxId);
}

export async function createFolder(db: AppDatabase, input: NewFolder): Promise<Folder> {
	const name = normalizeName(input.name);
	const color = normalizeColor(input.color);
	const rows = await mailboxFolders(db, input.mailboxId);
	if (rows.length >= MAX_FOLDER_COUNT) throw new FolderError("too_many", `A mailbox can have at most ${MAX_FOLDER_COUNT} folders`);
	const parentId = input.parentId ?? null;
	if (parentId) {
		if (!rows.some((row) => row.id === parentId)) throw new FolderError("not_found", "Parent folder not found");
		if (ancestorChain(rows, parentId).length + 1 > MAX_FOLDER_DEPTH) throw new FolderError("too_deep", `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep`);
	}
	if (rows.some((row) => (row.parentId ?? null) === parentId && sameName(row.name, name))) {
		throw new FolderError("name_taken", "A folder with that name already exists here");
	}
	const siblings = rows.filter((row) => (row.parentId ?? null) === parentId);
	const sortOrder = siblings.reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
	const id = newId("fld");
	try {
		await db.insert(folders).values({
			id,
			userId: input.userId,
			mailboxId: input.mailboxId,
			name,
			color,
			parentId,
			siblingKey: folderSiblingKey(parentId, name),
			sortOrder,
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) throw new FolderError("name_taken", "A folder with that name already exists here");
		throw error;
	}
	const [created] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	return created;
}

/**
 * The update is one conditional statement: the new parent must exist in the mailbox,
 * must not be the folder or one of its descendants, the moved subtree must stay
 * within the depth limit, and no sibling may have the same name. The unique
 * sibling index settles any remaining race between concurrent requests.
 */
async function updateFolderRow(
	db: AppDatabase,
	id: string,
	mailboxId: string,
	values: { name: string; color: string; parentId: string | null; siblingKey: string; sortOrder: number },
): Promise<boolean> {
	const { name, color, parentId, siblingKey, sortOrder } = values;
	const depthCap = MAX_FOLDER_DEPTH + 1;
	if (schemaDialect() === "mysql") {
		// MySQL rejects a subquery that reads the updated table directly (error 1093), so every
		// read of `folders` goes through a derived table. MariaDB has the same syntax.
		const siblings = sql`NOT EXISTS (SELECT 1 FROM (SELECT id, mailbox_id, sibling_key FROM folders) f WHERE f.mailbox_id = ${mailboxId} AND f.id <> ${id} AND f.sibling_key = ${siblingKey})`;
		const parentExists = parentId === null ? sql`` : sql`AND EXISTS (SELECT 1 FROM (SELECT id, mailbox_id FROM folders) p WHERE p.id = ${parentId} AND p.mailbox_id = ${mailboxId})`;
		const checks = sql`EXISTS (
			SELECT 1 FROM (
				WITH RECURSIVE
					snap AS (SELECT id, parent_id, mailbox_id FROM folders),
					ancestors(id, depth) AS (
						SELECT id, 1 FROM snap WHERE id = ${parentId} AND mailbox_id = ${mailboxId}
						UNION ALL
						SELECT p.id, ancestors.depth + 1 FROM snap p JOIN ancestors ON p.id = (SELECT parent_id FROM snap WHERE id = ancestors.id)
						WHERE p.mailbox_id = ${mailboxId} AND ancestors.depth < ${depthCap}
					),
					descendants(id, depth) AS (
						SELECT id, 1 FROM snap WHERE id = ${id}
						UNION ALL
						SELECT c.id, descendants.depth + 1 FROM snap c JOIN descendants ON c.parent_id = descendants.id
						WHERE c.mailbox_id = ${mailboxId} AND descendants.depth < ${depthCap}
					)
				SELECT 1 AS ok
				WHERE NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ${id})
					AND (SELECT COALESCE(MAX(depth), 0) FROM ancestors) + (SELECT COALESCE(MAX(depth), 1) FROM descendants) <= ${MAX_FOLDER_DEPTH}
			) checks WHERE checks.ok = 1
		)`;
		const mysqlQuery = parentId === null
			? sql`
				UPDATE folders SET parent_id = NULL, name = ${name}, color = ${color}, sibling_key = ${siblingKey}, sort_order = ${sortOrder}
				WHERE id = ${id} AND mailbox_id = ${mailboxId}
					AND ${checks}
					AND ${siblings}
			`
			: sql`
				UPDATE folders SET parent_id = ${parentId}, name = ${name}, color = ${color}, sibling_key = ${siblingKey}, sort_order = ${sortOrder}
				WHERE id = ${id} AND mailbox_id = ${mailboxId}
					${parentExists}
					AND ${checks}
					AND ${siblings}
			`;
		const mysqlResult: unknown = await db.run(mysqlQuery);
		if (mysqlResult && typeof mysqlResult === "object") {
			if ("meta" in mysqlResult && mysqlResult.meta && typeof mysqlResult.meta === "object" && "changes" in mysqlResult.meta) return Number(mysqlResult.meta.changes) > 0;
			if ("rowsAffected" in mysqlResult) return Number(mysqlResult.rowsAffected) > 0;
		}
		return false;
	}
	const siblings = sql`NOT EXISTS (SELECT 1 FROM folders f WHERE f.mailbox_id = ${mailboxId} AND f.id <> ${id} AND f.sibling_key = ${siblingKey})`;
	const query = parentId === null
		? sql`
			UPDATE folders SET parent_id = NULL, name = ${name}, color = ${color}, sibling_key = ${siblingKey}, sort_order = ${sortOrder}
			WHERE id = ${id} AND mailbox_id = ${mailboxId}
				AND EXISTS (
					SELECT 1 FROM (
						WITH RECURSIVE descendants(id, depth) AS (
							SELECT id, 1 FROM folders WHERE id = ${id}
							UNION ALL
							SELECT c.id, descendants.depth + 1 FROM folders c JOIN descendants ON c.parent_id = descendants.id
							WHERE c.mailbox_id = ${mailboxId} AND descendants.depth < ${depthCap}
						)
						SELECT 1 AS ok WHERE (SELECT COALESCE(MAX(depth), 1) FROM descendants) <= ${MAX_FOLDER_DEPTH}
					) checks WHERE ok = 1
				)
				AND ${siblings}
		`
		: sql`
			UPDATE folders SET parent_id = ${parentId}, name = ${name}, color = ${color}, sibling_key = ${siblingKey}, sort_order = ${sortOrder}
			WHERE id = ${id} AND mailbox_id = ${mailboxId}
				AND EXISTS (SELECT 1 FROM folders p WHERE p.id = ${parentId} AND p.mailbox_id = ${mailboxId})
				AND EXISTS (
					SELECT 1 FROM (
						WITH RECURSIVE ancestors(id, depth) AS (
							SELECT id, 1 FROM folders WHERE id = ${parentId} AND mailbox_id = ${mailboxId}
							UNION ALL
							SELECT p.id, ancestors.depth + 1 FROM folders p JOIN ancestors ON p.id = (SELECT parent_id FROM folders WHERE id = ancestors.id)
							WHERE p.mailbox_id = ${mailboxId} AND ancestors.depth < ${depthCap}
						), descendants(id, depth) AS (
							SELECT id, 1 FROM folders WHERE id = ${id}
							UNION ALL
							SELECT c.id, descendants.depth + 1 FROM folders c JOIN descendants ON c.parent_id = descendants.id
							WHERE c.mailbox_id = ${mailboxId} AND descendants.depth < ${depthCap}
						)
						SELECT 1 AS ok
						WHERE NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ${id})
							AND (SELECT COALESCE(MAX(depth), 0) FROM ancestors) + (SELECT COALESCE(MAX(depth), 1) FROM descendants) <= ${MAX_FOLDER_DEPTH}
					) checks WHERE ok = 1
				)
				AND ${siblings}
		`;
	const result: unknown = await db.run(query);
	if (result && typeof result === "object") {
		if ("meta" in result && result.meta && typeof result.meta === "object" && "changes" in result.meta) return Number(result.meta.changes) > 0;
		if ("rowsAffected" in result) return Number(result.rowsAffected) > 0;
	}
	return false;
}

async function folderUpdateError(
	db: AppDatabase,
	id: string,
	parentId: string | null,
	name: string,
): Promise<FolderError> {
	const [existing] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	if (!existing) return new FolderError("not_found", "Folder not found");
	const rows = await mailboxFolders(db, existing.mailboxId);
	if (parentId !== null) {
		if (parentId === id) return new FolderError("loop", "A folder cannot be inside itself");
		if (!rows.some((row) => row.id === parentId)) return new FolderError("not_found", "Parent folder not found");
		if (ancestorChain(rows, parentId).includes(id)) return new FolderError("loop", "A folder cannot be moved into its own subtree");
		if (ancestorChain(rows, parentId).length + subtreeDepth(rows, id) > MAX_FOLDER_DEPTH) {
			return new FolderError("too_deep", `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep`);
		}
	} else if (subtreeDepth(rows, id) > MAX_FOLDER_DEPTH) {
		return new FolderError("too_deep", `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep`);
	}
	if (rows.some((row) => row.id !== id && (row.parentId ?? null) === parentId && sameName(row.name, name))) {
		return new FolderError("name_taken", "A folder with that name already exists here");
	}
	// The conditional update matched nothing for another race (for example a parent moved away).
	return new FolderError("not_found", "Folder not found");
}

export async function updateFolder(db: AppDatabase, id: string, patch: FolderUpdate): Promise<Folder> {
	const [existing] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	if (!existing) throw new FolderError("not_found", "Folder not found");
	const rows = await mailboxFolders(db, existing.mailboxId);
	const name = patch.name === undefined ? existing.name : normalizeName(patch.name);
	const color = patch.color === undefined ? existing.color : normalizeColor(patch.color);
	const parentId = patch.parentId === undefined ? existing.parentId : patch.parentId;
	const sortOrder = patch.sortOrder === undefined ? existing.sortOrder : Math.trunc(Number(patch.sortOrder));
	if (!Number.isFinite(sortOrder)) throw new FolderError("name_invalid", "Invalid folder order");

	if (parentId !== null) {
		if (parentId === id) throw new FolderError("loop", "A folder cannot be inside itself");
		if (!rows.some((row) => row.id === parentId)) throw new FolderError("not_found", "Parent folder not found");
		if (parentId !== existing.parentId) {
			if (ancestorChain(rows, parentId).includes(id)) throw new FolderError("loop", "A folder cannot be moved into its own subtree");
			const depth = ancestorChain(rows, parentId).length + subtreeDepth(rows, id);
			if (depth > MAX_FOLDER_DEPTH) throw new FolderError("too_deep", `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep`);
		}
	}
	if (rows.some((row) => row.id !== id && (row.parentId ?? null) === parentId && sameName(row.name, name))) {
		throw new FolderError("name_taken", "A folder with that name already exists here");
	}
	const siblingKey = folderSiblingKey(parentId, name);
	let changed: boolean;
	try {
		changed = await updateFolderRow(db, id, existing.mailboxId, {
			name,
			color,
			parentId,
			siblingKey,
			sortOrder,
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) throw new FolderError("name_taken", "A folder with that name already exists here");
		throw error;
	}
	if (!changed) throw await folderUpdateError(db, id, parentId, name);
	if (schemaDialect() === "postgres") {
		// Under read committed two moving statements can each see the old tree. Re-read after
		// the write and undo our move when the other transaction closed a loop or a path got too deep.
		const fresh = await mailboxFolders(db, existing.mailboxId);
		const seen = new Set<string>([id]);
		let parentCursor = fresh.find((row) => row.id === id)?.parentId ?? null;
		let ancestors = 0;
		let loop = false;
		while (parentCursor) {
			if (seen.has(parentCursor)) {
				loop = true;
				break;
			}
			const row = fresh.find((candidate) => candidate.id === parentCursor);
			if (!row) break;
			seen.add(row.id);
			ancestors += 1;
			parentCursor = row.parentId ?? null;
		}
		const problem = loop ? "loop" : ancestors + subtreeDepth(fresh, id) > MAX_FOLDER_DEPTH ? "too_deep" : null;
		if (problem) {
			await db.update(folders)
				.set({
					name: existing.name,
					color: existing.color,
					parentId: existing.parentId,
					siblingKey: folderSiblingKey(existing.parentId, existing.name),
					sortOrder: existing.sortOrder,
				})
				.where(and(
					eq(folders.id, id),
					eq(folders.mailboxId, existing.mailboxId),
					parentId === null ? isNull(folders.parentId) : eq(folders.parentId, parentId),
					eq(folders.siblingKey, siblingKey),
				));
			throw problem === "loop"
				? new FolderError("loop", "A folder cannot be moved into its own subtree")
				: new FolderError("too_deep", `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep`);
		}
	}
	const [updated] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	if (!updated) throw new FolderError("not_found", "Folder not found");
	return updated;
}

/**
 * Deletes a folder and its subfolders. Their mail goes to the archive or the
 * trash, as chosen; no message is deleted and labels stay on the messages.
 */
export async function deleteFolder(db: AppDatabase, id: string, options: { mailTo?: "archive" | "trash" } = {}): Promise<{ deleted: string[]; moved: number; rules: number; disabled: number }> {
	const [folder] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	if (!folder) throw new FolderError("not_found", "Folder not found");
	const rows = await mailboxFolders(db, folder.mailboxId);
	const ids = [id];
	const queue = [id];
	const seen = new Set(ids);
	while (queue.length) {
		const current = queue.shift()!;
		for (const row of rows) {
			if (row.parentId !== current || seen.has(row.id)) continue;
			seen.add(row.id);
			ids.push(row.id);
			queue.push(row.id);
		}
	}
	const clearedRules = await clearFolderFromRules(db, id);
	const status = options.mailTo === "trash" ? "trash" : "archived";
	let moved = 0;
	for (let offset = 0; offset < ids.length; offset += 90) {
		const chunk = ids.slice(offset, offset + 90);
		try {
			await db.update(emailClientFolders).set({ folderId: null }).where(inArray(emailClientFolders.folderId, chunk));
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
		try {
			await db.update(emailClientMessages).set({ folderId: null }).where(inArray(emailClientMessages.folderId, chunk));
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
		const updated = await db
			.update(messages)
			.set({ status, folderId: null })
			.where(inArray(messages.folderId, chunk))
			.returning({ id: messages.id });
		moved += updated.length;
	}
	for (let offset = 0; offset < ids.length; offset += 90) {
		const chunk = ids.slice(offset, offset + 90);
		await db.delete(folders).where(inArray(folders.id, chunk));
	}
	return { deleted: ids, moved, rules: clearedRules.rules, disabled: clearedRules.disabled };
}

/** Finds or creates every folder of the path, one sibling level at a time. */
export async function ensureFolderPath(db: AppDatabase, mailboxId: string, segments: string[]): Promise<Folder> {
	if (!Array.isArray(segments) || segments.length === 0) throw new FolderError("name_invalid", "Folder path is required");
	const names = segments.map(normalizeName);
	if (names.length > MAX_FOLDER_DEPTH) throw new FolderError("too_deep", `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep`);
	const [mailbox] = await db.select({ userId: mailboxes.userId }).from(mailboxes).where(eq(mailboxes.id, mailboxId)).limit(1);
	if (!mailbox) throw new FolderError("not_found", "Mailbox not found");
	let parentId: string | null = null;
	let current: Folder | null = null;
	for (const name of names) {
		const rows = await mailboxFolders(db, mailboxId);
		const found = rows.find((row) => (row.parentId ?? null) === parentId && sameName(row.name, name));
		if (found) {
			current = found;
		} else {
			try {
				current = await createFolder(db, { mailboxId, userId: mailbox.userId, name, parentId });
			} catch (error) {
				if (error instanceof FolderError && error.code === "name_taken") {
					const again = await mailboxFolders(db, mailboxId);
					const raced = again.find((row) => (row.parentId ?? null) === parentId && sameName(row.name, name));
					if (!raced) throw error;
					current = raced;
				} else {
					throw error;
				}
			}
		}
		parentId = current.id;
	}
	return current!;
}
