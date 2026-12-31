import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ConnectorProvider, MailHost } from "@mailflare/plugin-sdk/mail";
import { getDb } from "@/db";
import { domains, mailboxes, messages } from "@/db/schema";
import { isEmailAppOn } from "@/lib/apps/mail-app";
import { getEmailAddressList } from "@/lib/email/address";
import { parseRawMime } from "@/lib/email/parse";
import { readHeaderMap } from "@/lib/email/provider-trace";
import { importMessagesToMailbox } from "@/lib/import/service";
import type { ImportDestination } from "@/lib/import/destination-types";
import { ensureFolderPath, FolderError } from "@/lib/folders/service";
import type { Folder } from "@/lib/folders/types";
import { createLabel, LabelError, listLabels, setMessageLabels } from "@/lib/labels/service";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";

type Input = Parameters<MailHost["importMessage"]>[0];

const DESTINATIONS: Record<Input["role"], ImportDestination> = {
	inbox: { type: "system", section: "inbox" },
	sent: { type: "system", section: "sent" },
	drafts: { type: "system", section: "drafts" },
	spam: { type: "system", section: "spam" },
	trash: { type: "system", section: "trash" },
	archive: { type: "system", section: "archived" },
	// A folder the user made becomes a label; the message stays out of the inbox.
	custom: { type: "system", section: "archived" },
};

/** `MailHost.importMessage`: see the contract in the plugin SDK. */
export async function importProviderMessage(env: CloudflareEnv, provider: ConnectorProvider, input: Input): Promise<boolean> {
	if (!(await isEmailAppOn(env))) return false;
	const db = getDb(env);
	const parsed = await parseRawMime(input.raw);
	const headers = Object.fromEntries(Object.entries(readHeaderMap(input.raw)).map(([name, value]) => [name.toLowerCase(), value]));
	const addresses = (...names: string[]) => names.flatMap((name) => getEmailAddressList(headers[name] ?? "")).map((address) => address.toLowerCase());
	const from = addresses("from");
	const recipients = addresses("x-original-to", "delivered-to", "to", "cc", "bcc");

	const owned = await db
		.select({ id: mailboxes.id, ownerId: mailboxes.userId, domainId: mailboxes.domainId, localPart: mailboxes.localPart, useAllDomains: mailboxes.useAllDomains })
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(eq(domains.receivingProvider, provider as "imap"));
	const byAddress = new Map<string, (typeof owned)[number]>();
	for (const mailbox of owned) {
		for (const address of await getMailboxDomainAddresses(db, mailbox)) byAddress.set(address, mailbox);
	}
	const sent = input.role === "sent" || input.role === "drafts";
	const ownSender = from.find((address) => byAddress.has(address));
	const match = sent ? ownSender : recipients.find((address) => byAddress.has(address)) ?? ownSender;
	const mailbox = match ? byAddress.get(match) : owned.length === 1 ? owned[0] : undefined;
	if (!mailbox) return false;

	// A copy of mail Mailflare sent is already here; outbound rows may hold the Message-ID without its angle brackets.
	const bare = parsed.messageId?.replace(/^<|>$/g, "");
	if (bare) {
		const [existing] = await db.select({ id: messages.id }).from(messages)
			.where(and(eq(messages.mailboxId, mailbox.id), inArray(messages.providerMessageId, [bare, `<${bare}>`])))
			.limit(1);
		if (existing) {
			// The same message filed in a second folder (a Gmail label) still gets that folder's label.
			if (input.role === "custom") await labelImported(env, mailbox, input.folder, parsed.messageId);
			return false;
		}
	}

	// Mail the mailbox sent, filed away in a custom folder, spam or trash, still reads as sent by it.
	const destination = !sent && ownSender && match === ownSender && input.role === "archive" ? DESTINATIONS.sent : DESTINATIONS[input.role];
	const result = await importMessagesToMailbox(env, {
		userId: mailbox.ownerId,
		mailboxId: mailbox.id,
		destination,
		messages: [{ filename: `${input.folder}.eml`, raw: input.raw, read: input.read, starred: input.starred }],
		trustHeaders: false,
	});
	if (result.errors.length) console.warn(`Importing from ${input.folder} failed`, result.errors.join("; "));
	if (!result.imported) return false;

	if (input.role === "custom") await labelImported(env, mailbox, input.folder, parsed.messageId);
	return true;
}

async function labelImported(env: CloudflareEnv, mailbox: { id: string; ownerId: string }, name: string, providerMessageId: string | null): Promise<void> {
	if (!providerMessageId) return;
	const db = getDb(env);
	// A provider folder path becomes nested folders; invalid names leave the message archived.
	const segments = name.split("/").map((segment) => segment.trim().slice(0, 80)).filter(Boolean);
	if (segments.length === 0) return;
	let folder: Folder | null = null;
	try {
		folder = await ensureFolderPath(db, mailbox.id, segments);
	} catch (error) {
		if (!(error instanceof FolderError)) throw error;
	}
	const [message] = await db.select({ id: messages.id, direction: messages.direction, status: messages.status, folderId: messages.folderId }).from(messages)
		.where(and(eq(messages.mailboxId, mailbox.id), eq(messages.providerMessageId, providerMessageId)))
		.limit(1);
	if (!message) return;
	if (folder) {
		// The connector import lands in Archive with no folder; file that row into the provider's folder
		// directly. Mail already in Sent, Inbox or another folder stays where it is.
		if (message.status === "archived" && !message.folderId) {
			await db.update(messages)
				.set({ folderId: folder.id, status: message.direction === "outbound" ? "sent" : "received" })
				.where(and(eq(messages.id, message.id), eq(messages.status, "archived"), isNull(messages.folderId)));
		}
		return;
	}
	// Too many or too deep folders: keep the message in the archive and add the path as a label.
	const labelName = name.trim().slice(0, 80);
	if (!labelName) return;
	let labelId = (await listLabels(db, mailbox.id)).find((label) => label.name.toLowerCase() === labelName.toLowerCase())?.id;
	if (!labelId) {
		try {
			labelId = (await createLabel(db, { mailboxId: mailbox.id, userId: mailbox.ownerId, name: labelName })).id;
		} catch (error) {
			if (!(error instanceof LabelError)) throw error;
		}
	}
	if (labelId) await setMessageLabels(db, [message.id], { add: [labelId], remove: [] });
}
