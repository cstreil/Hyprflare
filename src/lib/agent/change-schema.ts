import { z } from "zod";

const id = z.string().min(1).max(160);
const emailIds = z.array(id).min(1).max(20);

/** What each change tool takes. The stored proposal is checked against these again when approved. */
export const changeToolSchemas = {
	star_emails: z.object({ emailIds, starred: z.boolean() }),
	snooze_emails: z.object({ emailIds, until: z.string().max(40).nullable().describe("ISO 8601 time with a timezone offset, in the future. null ends a snooze.") }),
	move_to_folder: z.object({ emailIds, folderId: id.describe("An id from list_folders.") }),
	label_emails: z.object({
		emailIds,
		add: z.array(id).max(20).optional().describe("Label ids from list_labels to add."),
		remove: z.array(id).max(20).optional().describe("Label ids from list_labels to remove."),
	}),
	set_follow_up: z.object({ emailId: id.describe("A sent email."), days: z.number().int().min(1).max(30).nullable().describe("Remind after this many days without a reply. null removes the reminder.") }),
	create_inbox_rule: z.object({
		// Old single-condition form.
		matchField: z.enum(["email", "title", "content"]).optional().describe("email is the sender address, title the subject."),
		matchOperator: z.enum(["contains", "exact"]).optional(),
		matchValue: z.string().trim().min(1).max(500).optional(),
		destination: z.string().min(1).max(200).optional().describe('"spam", "trash" or "folder:<id from list_folders>". Omit when only adding labels.'),
		folderId: id.optional().describe("An id from list_folders."),
		labelIds: z.array(id).max(20).optional().describe("Label ids from list_labels to add."),
		// New conditions and actions, without forwarding.
		name: z.string().trim().max(120).optional(),
		match: z.enum(["all", "any"]).optional().describe("Join conditions with all or any."),
		conditions: z.array(z.object({
			field: z.string().min(1).max(40),
			operator: z.string().min(1).max(40),
			value: z.string().max(500),
		})).min(1).max(10).optional().describe("Fields: email, sender, sender_name, recipient, title, content, attachment, size, mail_type."),
		actions: z.object({
			place: z.string().max(200).nullish().describe('"inbox", "archive", "spam", "trash" or "folder:<id>".'),
			labelIds: z.array(id).max(20).optional(),
			markRead: z.boolean().optional(),
			star: z.boolean().optional(),
			forwardTo: z.string().max(320).nullish().describe("Not allowed here."),
			keepCopy: z.boolean().optional(),
		}).optional(),
		continueRules: z.boolean().optional().describe("Let later rules add labels and flags."),
	}),
	unsubscribe_sender: z.object({ emailId: id.describe("An email from the mailing list.") }),
	save_template: z.object({ title: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(20_000).describe("Ordinary prose, not Markdown or HTML.") }),
	add_note: z.object({ emailId: id, text: z.string().trim().min(1).max(5_000).describe("A private note on the conversation. It is never sent.") }),
} as const;
