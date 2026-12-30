import { eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { folders, mailboxes, messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_VALUES } from "./colors";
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

function normalizeColor(value: unknown): string {
	if (value === undefined || value === null || value === "") return DEFAULT_FOLDER_COLOR;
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
	await db.insert(folders).values({
		id,
		userId: input.userId,
		mailboxId: input.mailboxId,
		name,
		color,
		parentId,
		sortOrder,
	});
	const [created] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	return created;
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
	await db.update(folders).set({ name, color, parentId, sortOrder }).where(eq(folders.id, id));
	const [updated] = await db.select(selectFolder).from(folders).where(eq(folders.id, id)).limit(1);
	return updated;
}

/**
 * Deletes a folder and its subfolders. Their mail goes to the archive or the
 * trash, as chosen; no message is deleted and labels stay on the messages.
 */
export async function deleteFolder(db: AppDatabase, id: string, options: { mailTo?: "archive" | "trash" } = {}): Promise<{ deleted: string[]; moved: number }> {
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
	const status = options.mailTo === "trash" ? "trash" : "archived";
	let moved = 0;
	for (let offset = 0; offset < ids.length; offset += 90) {
		const chunk = ids.slice(offset, offset + 90);
		const updated = await db
			.update(messages)
			.set({ status, folderId: null })
			.where(inArray(messages.folderId, chunk))
			.returning({ id: messages.id });
		moved += updated.length;
	}
	for (let offset = 0; offset < ids.length; offset += 90) {
		await db.delete(folders).where(inArray(folders.id, ids.slice(offset, offset + 90)));
	}
	return { deleted: ids, moved };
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
			current = await createFolder(db, { mailboxId, userId: mailbox.userId, name, parentId });
		}
		parentId = current.id;
	}
	return current!;
}
