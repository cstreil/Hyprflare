import { inArray, notInArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { labels, messageLabels, messages } from "@/db/schema";

/**
 * Selects `columns` for every message carrying a label of its own mailbox.
 * The query starts from the label rows and joins the messages by primary key.
 */
export function labelledMessages(columns: SQL, labelFilter?: SQL, _union: SQL = sql`UNION ALL`): SQL {
	return sql`SELECT ${columns} FROM ${messageLabels} JOIN ${messages} ON ${messages.id} = ${messageLabels.messageId} AND ${messages.mailboxId} = ${messageLabels.mailboxId}${labelFilter ? sql` WHERE ${labelFilter}` : sql``}`;
}

function hasLabel(labelFilter: SQL): SQL {
	return inArray(messages.id, sql`(SELECT ${messageLabels.messageId} FROM ${messageLabels} WHERE ${messageLabels.mailboxId} = ${messages.mailboxId} AND ${labelFilter})`);
}

export const hasLabelId = (labelId: string) => hasLabel(sql`${messageLabels.labelId} = ${labelId}`);

/** What the page of a label lists: its mail wherever it is filed, but not what was thrown out or never sent. */
export const inLabelView = notInArray(messages.status, ["trash", "spam", "draft", "template"]);

/** `label:name` in search: names match without regard to case. */
export const hasLabelNamed = (name: string) =>
	hasLabel(sql`${messageLabels.labelId} IN (SELECT ${labels.id} FROM ${labels} WHERE lower(${labels.name}) = ${name.toLowerCase()})`);
