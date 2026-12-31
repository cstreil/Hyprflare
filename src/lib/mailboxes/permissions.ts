import type { MailboxPermission } from "./types";

/** Missing permission means an owned mailbox in older responses. */
export function canManageMailbox(permission: MailboxPermission | undefined): boolean {
	return permission === undefined || permission === "full_access";
}

/** Adding and removing labels (and starring) needs send_on_behalf or more. */
export function canLabelMailbox(permission: MailboxPermission | undefined): boolean {
	return permission === undefined || permission !== "read_only";
}
