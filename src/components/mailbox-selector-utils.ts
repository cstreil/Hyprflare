import type { MailboxOption } from "./mailbox-provider";

export function getMailboxAddress(mailbox: MailboxOption): string {
	return `${mailbox.localPart}@${mailbox.hostname}`;
}

export function getMailboxName(mailbox: MailboxOption): string {
	return mailbox.displayName ?? mailbox.localPart;
}

export function getAccountInitial(value: string): string {
	const words = value.trim().split(/\s+/).filter(Boolean);
	if (words.length >= 2) return (words[0][0] + words[words.length - 1][0]).toUpperCase();
	return words[0]?.slice(0, 1).toUpperCase() || "M";
}

export function isAdminPath(pathname: string): boolean {
	return (
		pathname === "/admin" ||
		pathname.startsWith("/mailboxes") ||
		pathname.startsWith("/domains") ||
		pathname.startsWith("/api-keys") ||
		pathname.startsWith("/webhooks") ||
		pathname.startsWith("/activity") ||
		pathname.startsWith("/backups")
	);
}
