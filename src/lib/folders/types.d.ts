export type FolderColor =
	| "#2563eb"
	| "#7c3aed"
	| "#db2777"
	| "#dc2626"
	| "#ea580c"
	| "#d97706"
	| "#16a34a"
	| "#0d9488";

export type FolderColorOption = {
	value: FolderColor;
	label: string;
};

/** A real folder of a mailbox. */
export type Folder = {
	id: string;
	userId: string;
	mailboxId: string;
	name: string;
	color: string;
	parentId: string | null;
	sortOrder: number;
	createdAt: Date;
};

export type NewFolder = {
	mailboxId: string;
	userId: string;
	name: string;
	parentId?: string | null;
	color?: string;
};

export type FolderUpdate = {
	name?: string;
	parentId?: string | null;
	color?: string;
	sortOrder?: number;
};

export type FolderErrorCode = "name_taken" | "name_invalid" | "too_deep" | "too_many" | "loop" | "not_found";

/** A folder as a tree node, with its children in display order. */
export type FolderTreeNode<T extends { id: string } = Folder> = T & {
	children: FolderTreeNode<T>[];
	depth: number;
};

export type FolderCount = { total?: number; unread?: number };
export type FolderCountsMap = Record<string, FolderCount> | Map<string, FolderCount>;
