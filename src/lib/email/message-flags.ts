import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { mailboxAccess, mailboxes, messageDraftOrigins, messageFlags, messages } from "@/db/schema";
import { isMissingTableError } from "@/lib/database-errors";
import { normalizeMessageId } from "@/lib/email/threading";

export type MessageFlags = { answered: boolean; forwarded: boolean };
export type MessageOriginKind = "reply" | "forward";
export type MessageOrigin = { messageId: string; kind: MessageOriginKind };

const NO_FLAGS: MessageFlags = { answered: false, forwarded: false };

/** Flags for many messages in one query; a database without the table has no flags yet. */
export async function loadMessageFlags(db: AppDatabase, messageIds: string[]): Promise<Map<string, MessageFlags>> {
	const result = new Map<string, MessageFlags>();
	const unique = [...new Set(messageIds)];
	if (unique.length === 0) return result;
	try {
		for (let offset = 0; offset < unique.length; offset += 90) {
			const rows = await db
				.select({ messageId: messageFlags.messageId, answered: messageFlags.answered, forwarded: messageFlags.forwarded })
				.from(messageFlags)
				.where(inArray(messageFlags.messageId, unique.slice(offset, offset + 90)));
			for (const row of rows) result.set(row.messageId, { answered: !!row.answered, forwarded: !!row.forwarded });
		}
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return result;
}

export async function loadMessageFlagsFor(db: AppDatabase, messageId: string): Promise<MessageFlags> {
	return (await loadMessageFlags(db, [messageId])).get(messageId) ?? NO_FLAGS;
}

/** Whether the flags table migration has run. Used before building SQL that names it. */
export async function messageFlagsAvailable(db: AppDatabase): Promise<boolean> {
	try {
		await db.select({ messageId: messageFlags.messageId }).from(messageFlags).limit(1);
		return true;
	} catch (error) {
		if (isMissingTableError(error)) return false;
		throw error;
	}
}

/**
 * Sets or clears flags on one message, writing only a real change so the JMAP
 * change log does not move for no-ops. A database without the table is left as is.
 */
export async function setMessageFlags(db: AppDatabase, messageId: string, patch: Partial<MessageFlags>, current?: MessageFlags): Promise<void> {
	try {
		let before = current;
		if (!before) {
			const [row] = await db
				.select({ answered: messageFlags.answered, forwarded: messageFlags.forwarded })
				.from(messageFlags)
				.where(eq(messageFlags.messageId, messageId))
				.limit(1);
			before = row ? { answered: !!row.answered, forwarded: !!row.forwarded } : NO_FLAGS;
		}
		const next: MessageFlags = {
			answered: patch.answered ?? before.answered,
			forwarded: patch.forwarded ?? before.forwarded,
		};
		if (next.answered === before.answered && next.forwarded === before.forwarded) return;
		if (!next.answered && !next.forwarded) {
			await db.delete(messageFlags).where(eq(messageFlags.messageId, messageId));
			return;
		}
		await db
			.insert(messageFlags)
			.values({ messageId, answered: next.answered, forwarded: next.forwarded })
			.onConflictDoUpdate({ target: messageFlags.messageId, set: { answered: next.answered, forwarded: next.forwarded } });
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
}

export async function loadDraftOrigin(db: AppDatabase, draftId: string): Promise<MessageOrigin | null> {
	try {
		const [row] = await db
			.select({ messageId: messageDraftOrigins.sourceMessageId, kind: messageDraftOrigins.kind })
			.from(messageDraftOrigins)
			.where(eq(messageDraftOrigins.draftId, draftId))
			.limit(1);
		return row?.messageId ? { messageId: row.messageId, kind: row.kind === "forward" ? "forward" : "reply" } : null;
	} catch (error) {
		if (isMissingTableError(error)) return null;
		throw error;
	}
}

export async function saveDraftOrigin(db: AppDatabase, draftId: string, sourceMessageId: string, kind: MessageOriginKind): Promise<void> {
	try {
		await db
			.insert(messageDraftOrigins)
			.values({ draftId, sourceMessageId, kind })
			.onConflictDoUpdate({ target: messageDraftOrigins.draftId, set: { sourceMessageId, kind } });
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
}

/** Mailboxes the sender may write to: owned ones and shared ones with send permission or more. */
async function usableMailboxIds(db: AppDatabase, userId: string): Promise<Set<string>> {
	const owned = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(and(eq(mailboxes.userId, userId), eq(mailboxes.disabled, false)));
	const shared = await db
		.select({ id: mailboxAccess.mailboxId })
		.from(mailboxAccess)
		.innerJoin(mailboxes, eq(mailboxes.id, mailboxAccess.mailboxId))
		.where(and(
			eq(mailboxAccess.userId, userId),
			eq(mailboxes.type, "shared"),
			eq(mailboxes.disabled, false),
			inArray(mailboxAccess.permission, ["send_on_behalf", "send_as", "full_access"]),
		));
	return new Set([...owned.map((row) => row.id), ...shared.map((row) => row.id)]);
}

/**
 * Marks the message a reply or forward came from as `$answered` or `$forwarded`.
 * The origin must belong to a mailbox the sender may use (and, for a scoped API
 * key, one the key may use); otherwise nothing is marked. Never throws for a
 * missing flags table; callers still guard so marking cannot break a send.
 */
export async function markOriginMessage(
	db: AppDatabase,
	input: {
		userId: string;
		sendingMailboxId?: string | null;
		origin?: MessageOrigin | null;
		inReplyTo?: string | null;
		allowedMailboxIds?: string[] | null;
	},
): Promise<void> {
	const hasOrigin = typeof input.origin?.messageId === "string" && input.origin.messageId.length > 0;
	const inReplyTo = hasOrigin ? null : normalizeMessageId(input.inReplyTo);
	if (!hasOrigin && !inReplyTo) return;
	let usable = await usableMailboxIds(db, input.userId);
	if (input.allowedMailboxIds) {
		const allowed = new Set(input.allowedMailboxIds);
		usable = new Set([...usable].filter((id) => allowed.has(id)));
	}
	if (usable.size === 0) return;

	let targetId: string | null = null;
	let flag: "answered" | "forwarded" = "answered";
	if (input.origin?.messageId) {
		const [row] = await db
			.select({ id: messages.id, mailboxId: messages.mailboxId })
			.from(messages)
			.where(eq(messages.id, input.origin.messageId))
			.limit(1);
		if (!row?.mailboxId || !usable.has(row.mailboxId)) return;
		targetId = row.id;
		flag = input.origin.kind === "forward" ? "forwarded" : "answered";
	} else if (inReplyTo) {
		const variants = [inReplyTo, `<${inReplyTo}>`];
		let chosen: { id: string; mailboxId: string } | null = null;
		// Prefer a copy in the sending mailbox, then look through the other usable mailboxes in chunks that fit D1's parameter limit.
		if (input.sendingMailboxId && usable.has(input.sendingMailboxId)) {
			const [row] = await db
				.select({ id: messages.id, mailboxId: messages.mailboxId })
				.from(messages)
				.where(and(eq(messages.mailboxId, input.sendingMailboxId), inArray(messages.providerMessageId, variants)))
				.orderBy(asc(messages.createdAt), asc(messages.id))
				.limit(1);
			if (row?.mailboxId) chosen = { id: row.id, mailboxId: row.mailboxId };
		}
		if (!chosen) {
			const mailboxIds = [...usable].sort();
			const chunkSize = 90;
			for (let offset = 0; offset < mailboxIds.length && !chosen; offset += chunkSize) {
				const [row] = await db
					.select({ id: messages.id, mailboxId: messages.mailboxId })
					.from(messages)
					.where(and(inArray(messages.mailboxId, mailboxIds.slice(offset, offset + chunkSize)), inArray(messages.providerMessageId, variants)))
					.orderBy(asc(messages.createdAt), asc(messages.id))
					.limit(1);
				if (row?.mailboxId) chosen = { id: row.id, mailboxId: row.mailboxId };
			}
		}
		if (!chosen) return;
		targetId = chosen.id;
		flag = "answered";
	}
	if (!targetId) return;
	await setMessageFlags(db, targetId, { [flag]: true });
}
