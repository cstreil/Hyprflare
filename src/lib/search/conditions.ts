import { and, eq, exists, gte, inArray, isNull, lt, ne, not, or, sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { folders, messageAttachments, messages } from "@/db/schema";
import { matchNothing } from "@/db/sql";
import { hasLabelNamed } from "@/lib/labels/conditions";
import { folderPathText, subtreeIds } from "@/lib/folders/tree";
import { inSystemFolder, type SystemFolder } from "@/lib/messages/place";
import { schemaDialect } from "@/db/dialect";
import { buildFtsMatch, parseSearchQuery, tokenizeSearchText } from "./query-utils";
import type { ParsedSearchQuery } from "./types";

/** `!` is the escape character because it needs no escaping itself in either SQL string syntax. */
const likePattern = (term: string) => `%${term.toLowerCase().replace(/[!%_]/g, "!$&")}%`;
/** A NULL column counts as empty text: otherwise `NOT (a OR b)` is NULL and a negated term hides the row. */
const contains = (column: SQL | AnyColumn, term: string) => sql`coalesce(lower(${column}), '') like ${likePattern(term)} escape '!'`;

const SYSTEM_IN: Record<string, SystemFolder> = {
	inbox: "inbox",
	archive: "archive",
	archived: "archive",
	sent: "sent",
	drafts: "drafts",
	draft: "drafts",
	spam: "spam",
	trash: "trash",
};

function systemFolderOf(value: string): SystemFolder | null {
	return SYSTEM_IN[value.trim().toLowerCase()] ?? null;
}

/**
 * Text search for databases without FTS5 (PostgreSQL, MySQL): every term must appear as a substring of the
 * subject, an address or the body. It scans the mailbox's messages instead of using an index, which is the
 * documented trade-off of those dialects.
 */
function buildLikeConditions(parsed: ParsedSearchQuery): SQL[] {
	const conditions: SQL[] = [];
	for (const token of tokenizeSearchText(parsed.text)) {
		const match = or(
			contains(messages.subject, token.term),
			contains(messages.fromAddr, token.term),
			contains(messages.toAddr, token.term),
			contains(messages.ccAddr, token.term),
			contains(messages.textBody, token.term),
			and(sql`${messages.textBody} is null`, contains(messages.htmlBody, token.term)),
		)!;
		conditions.push(token.negate ? not(match) : match);
	}
	const column = (columns: Array<SQL | AnyColumn>, value: string | undefined) => {
		if (!value) return;
		for (const token of tokenizeSearchText(value)) conditions.push(or(...columns.map((c) => contains(c, token.term)))!);
	};
	column([messages.subject], parsed.subject);
	column([messages.fromAddr], parsed.from);
	column([messages.toAddr, messages.ccAddr], parsed.to);
	return conditions;
}

function conditionsForParsed(parsed: ParsedSearchQuery): SQL[] {
	const conditions: SQL[] = [];

	if (schemaDialect() === "sqlite") {
		const { match, exclude } = buildFtsMatch(parsed);
		if (match) {
			conditions.push(sql`${messages}.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${match})`);
		} else if (exclude) {
			conditions.push(sql`${messages}.rowid NOT IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${exclude})`);
		}
	} else {
		conditions.push(...buildLikeConditions(parsed));
	}
	if (parsed.hasAttachment) {
		conditions.push(
			exists(
				sql`(SELECT 1 FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id} AND ${messageAttachments.disposition} = 'attachment')`,
			),
		);
	}
	if (parsed.read === "read") conditions.push(eq(messages.read, true));
	if (parsed.read === "unread") conditions.push(eq(messages.read, false));
	if (parsed.starred) conditions.push(eq(messages.starred, true));
	if (parsed.category === "promotions") conditions.push(eq(messages.category, "promotions"));
	if (parsed.category === "primary") conditions.push(or(isNull(messages.category), ne(messages.category, "promotions"))!);
	if (parsed.label) conditions.push(hasLabelNamed(parsed.label));
	if (parsed.in) {
		const systemFolder = systemFolderOf(parsed.in);
		if (systemFolder) conditions.push(inSystemFolder(systemFolder));
	}
	if (parsed.after) conditions.push(gte(messages.createdAt, parsed.after));
	if (parsed.before) conditions.push(lt(messages.createdAt, parsed.before));

	return conditions;
}

async function folderPathCondition(db: AppDatabase, value: string, mailboxIds: string[]): Promise<SQL> {
	if (mailboxIds.length === 0) return matchNothing;
	const rows = await db
		.select({
			id: folders.id,
			mailboxId: folders.mailboxId,
			name: folders.name,
			parentId: folders.parentId,
			sortOrder: folders.sortOrder,
		})
		.from(folders)
		.where(inArray(folders.mailboxId, mailboxIds));
	const wanted = value.trim().toLowerCase();
	const matched = rows.filter((row) => folderPathText(rows, row.id).toLowerCase() === wanted);
	const ids = [...new Set(matched.flatMap((row) => subtreeIds(rows, row.id)))];
	return ids.length > 0 ? inArray(messages.folderId, ids) : matchNothing;
}

/**
 * Translate a search string into WHERE conditions on `messages`. Text goes to
 * the FTS5 index by rowid; everything else is a plain column predicate, so the
 * caller ANDs these with its own scope (mailbox access, folder, status).
 * Folder paths in `in:` need the folders of the mailboxes in scope; callers that
 * allow `in:"Folder/Sub"` use `buildSearchConditionsForScope`.
 */
export function buildSearchConditions(raw: string, timeZone = "UTC"): SQL[] {
	const parsed = parseSearchQuery(raw, timeZone);
	const conditions = conditionsForParsed(parsed);
	if (parsed.in && !systemFolderOf(parsed.in)) conditions.push(matchNothing);
	return conditions.length ? [and(...conditions)!] : [];
}

/** Like `buildSearchConditions`, resolving `in:"Folder/Sub"` against the folders of `mailboxIds`. */
export async function buildSearchConditionsForScope(
	db: AppDatabase,
	raw: string,
	options: { timeZone?: string; mailboxIds?: string[] } = {},
): Promise<SQL[]> {
	const parsed = parseSearchQuery(raw, options.timeZone ?? "UTC");
	const conditions = conditionsForParsed(parsed);
	if (parsed.in && !systemFolderOf(parsed.in)) {
		conditions.push(await folderPathCondition(db, parsed.in, options.mailboxIds ?? []));
	}
	return conditions.length ? [and(...conditions)!] : [];
}
