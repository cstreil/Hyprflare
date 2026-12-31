import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { storeMessageAttachments } from "@/lib/email/attachments";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { buildSnippet, parseRawMime } from "@/lib/email/parse";
import { resolveThreadId } from "@/lib/email/threading";
import { loadMessageFlags, setMessageFlags } from "@/lib/email/message-flags";
import { upsertContactFromAddress } from "@/lib/contacts/service";
import { ensureFolderPath, FolderError } from "@/lib/folders/service";
import { newId } from "@/lib/ids";
import { createLabel, LabelError, listLabels, setMessageLabels } from "@/lib/labels/service";
import { getImportMessagePlacement } from "./destination";
import type { ImportDestination, ImportMessagePlacement } from "./destination-types";
import { applyImportHints, getImportMessageHints } from "./message-hints-utils";
import type { ImportMailboxResult, ImportMessageInput } from "./types";

export async function importMessagesToMailbox(
	env: CloudflareEnv,
	input: {
		userId: string;
		mailboxId: string;
		destination: ImportDestination;
		messages: ImportMessageInput[];
		/** Uploaded export files carry trusted folder, label and state headers; connectors and IMAP imports do not. */
		trustHeaders?: boolean;
	},
): Promise<ImportMailboxResult> {
	const result: ImportMailboxResult = { imported: 0, skipped: 0, errors: [] };
	for (const message of input.messages) {
		try {
			const imported = await importMessageToMailbox(env, {
				userId: input.userId,
				mailboxId: input.mailboxId,
				destination: input.destination,
				filename: message.filename,
				raw: message.raw,
				read: message.read,
				starred: message.starred,
				answered: message.answered,
				forwarded: message.forwarded,
				labels: message.labels,
				trustHeaders: input.trustHeaders,
			});
			if (imported) {
				result.imported += 1;
			} else {
				result.skipped += 1;
			}
		} catch (error) {
			result.skipped += 1;
			result.errors.push(`${message.filename}: ${describeImportError(error)}`);
		}
	}
	return result;
}

/** Finds or creates the named labels in the mailbox; system-like names that the service refuses are skipped. */
async function importLabelIds(db: AppDatabase, mailboxId: string, userId: string, names: string[]): Promise<string[]> {
	const wanted = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0 && name.length <= 80))];
	if (wanted.length === 0) return [];
	const rows = await listLabels(db, mailboxId);
	const byName = new Map(rows.map((label) => [label.name.toLowerCase(), label.id]));
	const ids: string[] = [];
	for (const name of wanted) {
		const key = name.toLowerCase();
		let id = byName.get(key);
		if (!id) {
			try {
				const created = await createLabel(db, { mailboxId, userId, name });
				id = created.id;
				byName.set(key, id);
			} catch (error) {
				if (error instanceof LabelError && (error.code === "name_taken" || error.code === "keyword_taken")) {
					const again = await listLabels(db, mailboxId);
					id = again.find((label) => label.name.toLowerCase() === key)?.id;
					if (id) byName.set(key, id);
				} else if (!(error instanceof LabelError && (error.code === "name_invalid" || error.code === "too_many"))) {
					throw error;
				}
			}
		}
		if (id) ids.push(id);
	}
	return ids;
}

async function importMessageToMailbox(
	env: CloudflareEnv,
	input: {
		userId: string;
		mailboxId: string;
		destination: ImportDestination;
		filename: string;
		raw: ArrayBuffer;
		read?: boolean;
		starred?: boolean;
		answered?: boolean;
		forwarded?: boolean;
		labels?: string[];
		trustHeaders?: boolean;
	},
): Promise<boolean> {
	const parsed = await parseRawMime(input.raw);
	const db = getDb(env);
	const providerMessageId = parsed.messageId ?? `import:${input.filename}:${input.raw.byteLength}`;
	const hints = input.trustHeaders === false ? {} : getImportMessageHints(input.raw);
	const headerLabels = input.labels ?? hints.labels ?? [];

	const [existing] = await db
		.select({ id: messages.id, read: messages.read, starred: messages.starred })
		.from(messages)
		.where(and(eq(messages.mailboxId, input.mailboxId), eq(messages.providerMessageId, providerMessageId)))
		.limit(1);
	if (existing) {
		const labelIds = await importLabelIds(db, input.mailboxId, input.userId, headerLabels);
		// Re-imports only add read, starred, answered, forwarded and label state, so local changes are never undone.
		const read = existing.read || input.read === true;
		const starred = existing.starred || input.starred === true;
		if (read !== existing.read || starred !== existing.starred) {
			await db.update(messages).set({ read, starred }).where(eq(messages.id, existing.id));
		}
		const currentFlags = await loadMessageFlags(db, [existing.id]);
		const current = currentFlags.get(existing.id) ?? { answered: false, forwarded: false };
		const answered = current.answered || input.answered === true;
		const forwarded = current.forwarded || input.forwarded === true;
		if (answered !== current.answered || forwarded !== current.forwarded) {
			await setMessageFlags(db, existing.id, { answered, forwarded }, current);
		}
		if (labelIds.length > 0) await setMessageLabels(db, [existing.id], { add: labelIds, remove: [] });
		return false;
	}

	const messageId = newId("msg");
	const rawR2Key = `imports/${messageId}.eml`;
	const fromAddr = parsed.fromAddr ?? "unknown";
	const toAddr = parsed.toAddr ?? "";
	const createdAt = parsed.date ?? new Date();
	let placement: ImportMessagePlacement;
	let fallbackLabel: string | null = null;
	const defaultInbox = input.destination.type === "system" && input.destination.section === "inbox";
	if (defaultInbox && hints.folderPath && hints.folderPath.length > 0) {
		const direction = hints.direction === "outbound" ? "outbound" : "inbound";
		try {
			const folder = await ensureFolderPath(db, input.mailboxId, hints.folderPath);
			placement = { direction, status: direction === "outbound" ? "sent" : "received", folderId: folder.id };
		} catch (error) {
			if (!(error instanceof FolderError)) throw error;
			// Limits or an invalid name must not lose the message: keep it in the archive and keep the path as a label.
			placement = { direction, status: "archived", folderId: null };
			fallbackLabel = hints.folderPath.join("/").slice(0, 80);
		}
	} else {
		placement = getImportMessagePlacement(applyImportHints(input.destination, hints));
	}
	const labelIds = await importLabelIds(db, input.mailboxId, input.userId, fallbackLabel ? [...headerLabels, fallbackLabel] : headerLabels);
	const read = input.read ?? hints.read ?? placement.direction === "outbound";
	const starred = input.starred ?? hints.starred ?? false;
	const answered = input.answered ?? hints.answered ?? false;
	const forwarded = input.forwarded ?? hints.forwarded ?? false;

	await db.insert(messages).values({
		id: messageId,
		userId: input.userId,
		mailboxId: input.mailboxId,
		folderId: placement.folderId,
		direction: placement.direction,
		providerMessageId,
		fromAddr,
		toAddr,
		ccAddr: parsed.ccAddr,
		replyTo: parsed.replyTo,
		subject: parsed.subject,
		snippet: buildSnippet(parsed.text, parsed.html),
		textBody: parsed.text,
		htmlBody: parsed.html,
		rawR2Key,
		status: placement.status,
		privateDraft: placement.status === "draft",
		read,
		starred,
		threadId: await resolveThreadId(db, {
			mailboxId: input.mailboxId,
			messageId: parsed.messageId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references,
		}),
		inReplyTo: parsed.inReplyTo,
		references: parsed.references.length ? parsed.references.join(" ") : null,
		createdAt,
	});
	if (answered || forwarded) await setMessageFlags(db, messageId, { answered, forwarded }, { answered: false, forwarded: false });

	try {
		await env.BUCKET.put(rawR2Key, input.raw, {
			httpMetadata: { contentType: "message/rfc822" },
		});
		await storeMessageAttachments(env, messageId, parsed.attachments, { validate: false });
		if (labelIds.length > 0) await setMessageLabels(db, [messageId], { add: labelIds, remove: [] });
	} catch (error) {
		await deleteMessageWithObjects(env, db, messageId, rawR2Key);
		throw error;
	}

	// The contact is a by-product: the message is already stored, so a failed update must not discard it.
	await upsertContactFromAddress(env, {
		userId: input.userId,
		address: placement.direction === "outbound" ? toAddr : fromAddr,
		source: placement.direction === "outbound" ? "outbound" : "inbound",
	}).catch((error) => console.error("Import contact update failed", input.filename, describeImportError(error)));

	return true;
}

/**
 * Drizzle wraps driver errors as "Failed query: <sql> params: <values>", which
 * hides the reason and repeats message data; the driver's own message is on `cause`.
 */
export function describeImportError(error: unknown): string {
	if (!(error instanceof Error)) return "Import failed";
	return error.cause instanceof Error && error.message.startsWith("Failed query") ? error.cause.message : error.message;
}
