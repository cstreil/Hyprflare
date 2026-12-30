import { sql, type SQL } from "drizzle-orm";

/** The system folder of a message that has no user folder. */
export type SystemFolder = "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash";

/** Where one message is: exactly one system folder or one folder the person made. */
export type MessagePlace =
	| { kind: "system"; folder: SystemFolder }
	| { kind: "folder"; folderId: string };

export type PlaceRow = {
	folderId?: string | null;
	status: string;
	direction?: string | null;
};

/** The SQL condition of a message in a system folder (no user folder, matching status). */
export function inSystemFolder(folder: SystemFolder): SQL {
	switch (folder) {
		case "inbox":
			return sql`folder_id is null and status = 'received'`;
		case "sent":
			return sql`folder_id is null and status in ('sent', 'queued', 'failed')`;
		case "drafts":
			return sql`folder_id is null and status in ('draft', 'template')`;
		case "archive":
			return sql`folder_id is null and status = 'archived'`;
		case "spam":
			return sql`folder_id is null and status = 'spam'`;
		case "trash":
			return sql`folder_id is null and status = 'trash'`;
	}
}

/** The SQL condition of a message filed in one user folder. */
export function inFolder(folderId: string): SQL {
	return sql`folder_id is not null and folder_id = ${folderId}`;
}

/** Where a loaded message row is. `folder_id` decides first, then the system status. */
export function placeOf(row: PlaceRow): MessagePlace {
	if (row.folderId) return { kind: "folder", folderId: row.folderId };
	switch (row.status) {
		case "received":
			return { kind: "system", folder: "inbox" };
		case "sent":
		case "queued":
		case "failed":
			return { kind: "system", folder: "sent" };
		case "draft":
		case "template":
			return { kind: "system", folder: "drafts" };
		case "archived":
			return { kind: "system", folder: "archive" };
		case "spam":
			return { kind: "system", folder: "spam" };
		case "trash":
			return { kind: "system", folder: "trash" };
		default:
			return { kind: "system", folder: row.direction === "outbound" ? "sent" : "inbox" };
	}
}

/** Whether a loaded row is in the given system folder. */
export function isInSystemFolder(row: PlaceRow, folder: SystemFolder): boolean {
	const place = placeOf(row);
	return place.kind === "system" && place.folder === folder;
}

/** Whether a loaded row is in the given user folder. */
export function isInFolder(row: PlaceRow, folderId: string): boolean {
	const place = placeOf(row);
	return place.kind === "folder" && place.folderId === folderId;
}
