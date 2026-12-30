import type { FolderCountsMap, FolderTreeNode } from "./types";

/** The fields the tree needs from a folder row. */
export type FolderLike = {
	id: string;
	name: string;
	parentId?: string | null;
	sortOrder?: number | null;
	mailboxId?: string;
};

/** Stable key of a folder among its siblings; the folder service keeps it in `folders.sibling_key`. */
export function folderSiblingKey(parentId: string | null | undefined, name: string): string {
	return `${parentId ?? ""}/${String(name).trim().toLowerCase()}`;
}

const textCompare = (a: string, b: string) => {
	const left = a.toLowerCase();
	const right = b.toLowerCase();
	if (left < right) return -1;
	if (left > right) return 1;
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
};

export function compareFolders(
	left: Pick<FolderLike, "name" | "sortOrder" | "id">,
	right: Pick<FolderLike, "name" | "sortOrder" | "id">,
): number {
	const order = (left.sortOrder ?? 0) - (right.sortOrder ?? 0);
	if (order !== 0) return order;
	return textCompare(left.name, right.name) || textCompare(left.id, right.id);
}

/** Orders folder rows by their own sort order, then by name, then by id. */
export function orderFolders<T extends FolderLike>(rows: T[]): T[] {
	return [...rows].sort(compareFolders);
}

/**
 * Builds the folder tree of one mailbox. Children are in display order; a
 * folder whose parent is missing (or part of a loop) is shown at the top, and
 * every row appears exactly once. Rows of several mailboxes are kept apart:
 * a parent in another mailbox counts as missing.
 */
export function buildFolderTree<T extends FolderLike>(rows: T[]): FolderTreeNode<T>[] {
	const byId = new Map<string, T>();
	for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
	const parentOf = (row: T): string | null => {
		const parentId = row.parentId ?? null;
		if (!parentId || parentId === row.id) return null;
		const parent = byId.get(parentId);
		if (!parent) return null;
		if (row.mailboxId !== undefined && parent.mailboxId !== undefined && row.mailboxId !== parent.mailboxId) return null;
		return parentId;
	};
	const children = new Map<string | null, T[]>();
	for (const row of byId.values()) {
		const key = parentOf(row);
		const list = children.get(key) ?? [];
		list.push(row);
		children.set(key, list);
	}
	for (const list of children.values()) list.sort(compareFolders);

	const placed = new Set<string>();
	const result: FolderTreeNode<T>[] = [];
	const attach = (row: T, depth: number, target: FolderTreeNode<T>[]) => {
		if (placed.has(row.id)) return;
		placed.add(row.id);
		const node = { ...row, depth, children: [] } as FolderTreeNode<T>;
		target.push(node);
		for (const child of children.get(row.id) ?? []) attach(child, depth + 1, node.children);
	};

	// Roots: no parent, a missing parent, or a parent in another mailbox.
	const roots = [...byId.values()].filter((row) => parentOf(row) === null).sort(compareFolders);
	for (const root of roots) attach(root, 1, result);
	// A loop has no root above it: show its members at the top too, never losing a folder.
	const leftovers = [...byId.values()].filter((row) => !placed.has(row.id)).sort(compareFolders);
	for (const row of leftovers) attach(row, 1, result);
	return result;
}

/** Folder ids from a node down to its children, the node first. */
export function subtreeIds<T extends Pick<FolderLike, "id" | "parentId" | "mailboxId">>(rows: T[], folderId: string): string[] {
	const children = new Map<string | null, T[]>();
	const byId = new Map<string, T>();
	for (const row of rows) byId.set(row.id, row);
	for (const row of byId.values()) {
		const parent = row.parentId ?? null;
		const valid = parent && parent !== row.id && byId.has(parent) && (row.mailboxId === undefined || byId.get(parent)?.mailboxId === undefined || row.mailboxId === byId.get(parent)?.mailboxId) ? parent : null;
		const list = children.get(valid) ?? [];
		list.push(row);
		children.set(valid, list);
	}
	for (const list of children.values()) {
		list.sort((left, right) => {
			const l = left as T & Partial<Pick<FolderLike, "name" | "sortOrder">>;
			const r = right as T & Partial<Pick<FolderLike, "name" | "sortOrder">>;
			return ((l.sortOrder ?? 0) - (r.sortOrder ?? 0)) || textCompare(l.name ?? l.id, r.name ?? r.id) || textCompare(l.id, r.id);
		});
	}
	const result: string[] = [];
	const seen = new Set<string>();
	const visit = (id: string) => {
		if (seen.has(id)) return;
		seen.add(id);
		result.push(id);
		for (const child of children.get(id) ?? []) visit(child.id);
	};
	if (byId.has(folderId)) visit(folderId);
	return result;
}

/** The names from the top-level folder down to `folderId`, empty when it is unknown. */
export function folderPathSegments<T extends Pick<FolderLike, "id" | "name" | "parentId" | "mailboxId">>(rows: T[], folderId: string): string[] {
	const byId = new Map(rows.map((row) => [row.id, row]));
	const names: string[] = [];
	const seen = new Set<string>();
	let current = byId.get(folderId);
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		names.push(current.name);
		const parentId = current.parentId ?? null;
		if (!parentId) break;
		const parent = byId.get(parentId);
		if (!parent || (current.mailboxId !== undefined && parent.mailboxId !== undefined && parent.mailboxId !== current.mailboxId)) break;
		current = parent;
	}
	return names.reverse();
}

/** Full path of a folder, as shown in search (`Finanzen/Steuer`). */
export function folderPathText<T extends Pick<FolderLike, "id" | "name" | "parentId" | "mailboxId">>(rows: T[], folderId: string, separator = "/"): string {
	return folderPathSegments(rows, folderId).join(separator);
}

/** Depth of a folder, 1 for a top-level folder; 0 when it is unknown. */
export function folderDepth<T extends Pick<FolderLike, "id" | "parentId" | "mailboxId">>(rows: T[], folderId: string): number {
	return folderPathSegments(rows.map((row) => ({ ...row, name: row.id })), folderId).length;
}

/** The deepest folder in the tree, 0 when there are none. */
export function maxFolderDepth<T extends Pick<FolderLike, "id" | "name" | "parentId" | "mailboxId">>(rows: T[]): number {
	let deepest = 0;
	for (const row of rows) deepest = Math.max(deepest, folderDepth(rows, row.id));
	return deepest;
}

function unreadOf(counts: FolderCountsMap | undefined, id: string): number {
	if (!counts) return 0;
	const entry = counts instanceof Map ? counts.get(id) : counts[id];
	return Number(entry?.unread ?? 0) || 0;
}

/** Unread mail in a folder and all folders below it. */
export function unreadInSubtree<T extends Pick<FolderLike, "id" | "parentId" | "mailboxId">>(rows: T[], folderId: string, counts: FolderCountsMap): number {
	let total = 0;
	for (const id of subtreeIds(rows, folderId)) total += unreadOf(counts, id);
	return total;
}

/** Total and unread mail in a folder and all folders below it. */
export function countsInSubtree<T extends Pick<FolderLike, "id" | "parentId" | "mailboxId">>(rows: T[], folderId: string, counts: FolderCountsMap): { total: number; unread: number } {
	let total = 0;
	let unread = 0;
	for (const id of subtreeIds(rows, folderId)) {
		const entry = counts instanceof Map ? counts.get(id) : counts[id];
		total += Number(entry?.total ?? 0) || 0;
		unread += Number(entry?.unread ?? 0) || 0;
	}
	return { total, unread };
}

/** Whether `targetId` can receive `movingId`: not itself and not inside its subtree. */
export function canDropFolder<T extends Pick<FolderLike, "id" | "mailboxId">>(rows: T[], movingId: string, targetId: string | null): boolean {
	if (targetId === null) return true;
	if (targetId === movingId) return false;
	const moving = rows.find((row) => row.id === movingId);
	const target = rows.find((row) => row.id === targetId);
	if (!moving || !target) return false;
	if (moving.mailboxId !== undefined && target.mailboxId !== undefined && moving.mailboxId !== target.mailboxId) return false;
	return !subtreeIds(rows, movingId).includes(targetId);
}

/** Folders a folder may be dropped on, in tree order: not itself, not its descendants, same mailbox. */
export function allowedDropTargets<T extends Pick<FolderLike, "id" | "name" | "parentId" | "sortOrder" | "mailboxId">>(rows: T[], movingId: string | null): T[] {
	const blocked = movingId ? new Set(subtreeIds(rows, movingId)) : new Set<string>();
	const mailboxId = movingId ? rows.find((row) => row.id === movingId)?.mailboxId : undefined;
	const candidates = rows.filter((row) => !blocked.has(row.id) && (mailboxId === undefined || row.mailboxId === undefined || row.mailboxId === mailboxId));
	return orderFolders(candidates);
}

// Short names used by the browser tree.
export const buildTree = buildFolderTree;
export const pathText = folderPathText;
export const getSubtreeIds = subtreeIds;
export const subtreeUnread = unreadInSubtree;
