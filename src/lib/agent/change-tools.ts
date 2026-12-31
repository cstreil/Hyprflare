import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { textToHtml } from "@/components/compose/rich-text-utils";
import { getDb } from "@/db";
import { folders, labels, messages } from "@/db/schema";
import { buildSnippet } from "@/lib/email/parse";
import { normalizeRuleDefinition, RuleDefinitionError, toStoredRuleColumns, type RuleDefinition, type RulePlace } from "@/lib/email/rule-definition";
import { createRuleFromDefinition, ensureRuleRoom, validateRuleTargets } from "@/lib/email/rule-service";
import { getMessageFollowUp, setFollowUp, updateFollowUp } from "@/lib/follow-ups/service";
import { folderPathText } from "@/lib/folders/tree";
import { newId } from "@/lib/ids";
import { applyMessageActionForUser } from "@/lib/messages/actions/service";
import type { MessageActionInput } from "@/lib/messages/actions/types";
import { addConversationNote, conversationForUser } from "@/lib/notes/service";
import { changeToolSchemas } from "./change-schema";
import { formatAgentDraftBody } from "./draft-format";
import { mailboxSender, ownMessage, publicMessage, requireAccess } from "./tools";
import type { AgentChangeToolName, AgentToolContext } from "./types";
import { recordActivity } from "@/lib/activity/record";

export const CHANGE_TOOL_NAMES = Object.keys(changeToolSchemas) as AgentChangeToolName[];

const descriptions: Record<AgentChangeToolName, string> = {
	star_emails: "Star or unstar up to 20 emails.",
	snooze_emails: "Snooze up to 20 received inbox emails until a time, or end their snooze.",
	move_to_folder: "Move up to 20 emails into a custom folder.",
	label_emails: "Add or remove labels on up to 20 emails. The mail stays where it is.",
	set_follow_up: "Set or remove a reminder on a sent email that fires if nobody replies.",
	create_inbox_rule: "Create a rule that files future mail of this mailbox into a folder and/or adds labels, or moves it to spam or trash. It cannot forward or reject.",
	unsubscribe_sender: "Unsubscribe from the mailing list that sent an email, using the list's own unsubscribe details.",
	save_template: "Save a new email template the user can reuse in the composer.",
	add_note: "Add a note to an email's conversation. Everyone who can read the mailbox sees it.",
};

type Input<Name extends AgentChangeToolName> = z.infer<(typeof changeToolSchemas)[Name]>;

async function loadEmails(context: AgentToolContext, ids: string[]) {
	return Promise.all([...new Set(ids)].map((emailId) => ownMessage(context, emailId)));
}

async function folderPath(context: AgentToolContext, folderId: string) {
	const db = getDb(context.env);
	const rows = await db
		.select({ id: folders.id, mailboxId: folders.mailboxId, name: folders.name, parentId: folders.parentId, sortOrder: folders.sortOrder })
		.from(folders)
		.where(eq(folders.mailboxId, context.mailboxId));
	const found = rows.find((row) => row.id === folderId);
	if (!found) throw new Error("Folder not found. Use an id from list_folders.");
	return folderPathText(rows, found.id);
}

async function labelNames(context: AgentToolContext, labelIds: string[]) {
	const ids = [...new Set(labelIds)];
	if (ids.length === 0) return [];
	const rows = await getDb(context.env).select({ id: labels.id, name: labels.name }).from(labels).where(and(eq(labels.mailboxId, context.mailboxId), inArray(labels.id, ids)));
	if (rows.length !== ids.length) throw new Error("Label not found. Use an id from list_labels.");
	const names = new Map(rows.map((row) => [row.id, row.name]));
	return ids.map((id) => names.get(id)!);
}

/** Checks a request and describes it for the user, without changing anything. */
async function preview(context: AgentToolContext, name: AgentChangeToolName, input: unknown): Promise<{ changes: Record<string, unknown>; emails?: (typeof messages.$inferSelect)[] }> {
	if (name === "star_emails") {
		const { emailIds, starred } = input as Input<"star_emails">;
		await requireAccess(context, true);
		return { changes: { starred }, emails: await loadEmails(context, emailIds) };
	}
	if (name === "snooze_emails") {
		const { emailIds, until } = input as Input<"snooze_emails">;
		await requireAccess(context, false, true);
		if (until !== null && !(Date.parse(until) > Date.now())) throw new Error("Choose a future snooze time");
		const emails = await loadEmails(context, emailIds);
		if (emails.some((email) => email.direction !== "inbound" || email.status !== "received")) throw new Error("Only received inbox emails can be snoozed");
		return { changes: { until }, emails };
	}
	if (name === "move_to_folder") {
		const { emailIds, folderId } = input as Input<"move_to_folder">;
		await requireAccess(context, false, true);
		const emails = await loadEmails(context, emailIds);
		if (emails.some((email) => email.privateDraft || !["received", "sent", "archived", "spam", "trash"].includes(email.status))) {
			throw new Error("Drafts and unsent email cannot be moved to a folder");
		}
		return { changes: { folder: await folderPath(context, folderId) }, emails };
	}
	if (name === "label_emails") {
		const { emailIds, add = [], remove = [] } = input as Input<"label_emails">;
		await requireAccess(context, true);
		if (add.length === 0 && remove.length === 0) throw new Error("Choose a label to add or remove");
		const emails = await loadEmails(context, emailIds);
		return { changes: { add: await labelNames(context, add), remove: await labelNames(context, remove) }, emails };
	}
	if (name === "set_follow_up") {
		const { emailId, days } = input as Input<"set_follow_up">;
		const email = await ownMessage(context, emailId);
		if (email.direction !== "outbound" || email.status === "draft") throw new Error("Only sent emails can have a reminder");
		return { changes: { days }, emails: [email] };
	}
	if (name === "create_inbox_rule") {
		const raw = input as Input<"create_inbox_rule">;
		await requireAccess(context, false, true);
		const { definition, legacy } = inboxRuleDefinition(context.mailboxId, raw);
		const changes: Record<string, unknown> = {};
		if (legacy) {
			changes.matchField = raw.matchField;
			changes.matchOperator = raw.matchOperator;
			changes.matchValue = raw.matchValue;
		} else {
			if (definition.name) changes.name = definition.name;
			changes.match = definition.match;
			changes.conditions = definition.conditions;
			changes.continueRules = definition.continueRules;
		}
		const { actions } = definition;
		if (actions.place === "spam" || actions.place === "trash") changes.destination = actions.place;
		else {
			if (typeof actions.place === "string" && actions.place.startsWith("folder:")) {
				changes.folder = await folderPath(context, actions.place.slice("folder:".length));
			} else if (actions.place === "archive") {
				changes.place = "archive";
			}
			if (actions.labelIds.length > 0) changes.labels = await labelNames(context, actions.labelIds);
		}
		if (!legacy) {
			if (actions.markRead) changes.markRead = true;
			if (actions.star) changes.star = true;
		}
		return { changes };
	}
	if (name === "unsubscribe_sender") {
		const email = await ownMessage(context, (input as Input<"unsubscribe_sender">).emailId);
		if (email.direction !== "inbound" || email.status === "spam") throw new Error("This email cannot be unsubscribed from");
		return { changes: { sender: email.fromAddr }, emails: [email] };
	}
	if (name === "save_template") {
		await requireAccess(context, true);
		return { changes: input as Input<"save_template"> };
	}
	const { emailId, text } = input as Input<"add_note">;
	return { changes: { note: text }, emails: [await ownMessage(context, emailId)] };
}

type InboxRuleToolInput = Input<"create_inbox_rule">;

/** Converts the old single-condition form or the new conditions/actions form into a definition. */
function inboxRuleDefinition(mailboxId: string, raw: InboxRuleToolInput): { definition: RuleDefinition; legacy: boolean } {
	const legacy = raw.conditions === undefined && raw.actions === undefined && raw.match === undefined && raw.continueRules === undefined;
	let candidate: RuleDefinition;
	if (legacy) {
		if (!raw.matchField || !raw.matchValue) throw new Error("matchField and matchValue are required");
		if (raw.destination === "forward" || raw.destination === "reject") throw new Error("Rules created here cannot forward or reject");
		let place: RulePlace = null;
		if (raw.destination === "spam" || raw.destination === "trash") place = raw.destination;
		else if (typeof raw.destination === "string" && raw.destination.startsWith("folder:")) place = raw.destination as `folder:${string}`;
		else if (raw.folderId) place = `folder:${raw.folderId}`;
		else if (raw.destination) throw new Error("Unknown destination");
		candidate = {
			mailboxId,
			name: null,
			enabled: true,
			match: "all",
			conditions: [{ field: raw.matchField, operator: raw.matchOperator ?? "contains", value: raw.matchValue }],
			actions: { place, labelIds: raw.labelIds ?? [], markRead: false, star: false, forwardTo: null, keepCopy: false },
			continueRules: false,
		};
	} else {
		if (raw.actions?.forwardTo) throw new Error("Rules created here cannot forward");
		if (!Array.isArray(raw.conditions) || raw.conditions.length === 0) throw new Error("A rule needs at least one condition");
		if (!raw.actions) throw new Error("A rule needs at least one action");
		candidate = {
			mailboxId,
			name: raw.name ?? null,
			enabled: true,
			match: raw.match ?? "all",
			conditions: raw.conditions.map((condition) => ({
				field: condition.field as RuleDefinition["conditions"][number]["field"],
				operator: condition.operator as RuleDefinition["conditions"][number]["operator"],
				value: condition.value,
			})),
			actions: {
				place: (raw.actions.place === undefined ? null : raw.actions.place) as RulePlace,
				labelIds: raw.actions.labelIds ?? [],
				markRead: raw.actions.markRead === true,
				star: raw.actions.star === true,
				forwardTo: null,
				keepCopy: false,
			},
			continueRules: raw.continueRules === true,
		};
	}
	try {
		return { definition: normalizeRuleDefinition(candidate), legacy };
	} catch (error) {
		if (error instanceof RuleDefinitionError) throw new Error(error.message);
		throw error;
	}
}

/** Validates and stores one mailbox rule; used by the approved change and the MCP tool. */
export async function createInboxRule(context: AgentToolContext, rawInput: unknown): Promise<{ id: string; folderId: string | null; labelIds: string[]; match: string; conditions: RuleDefinition["conditions"]; actions: RuleDefinition["actions"]; continueRules: boolean }> {
	const input = changeToolSchemas.create_inbox_rule.parse(rawInput) as InboxRuleToolInput;
	await preview(context, "create_inbox_rule", input);
	const db = getDb(context.env);
	const { mailbox } = await requireAccess(context, false, true);
	const { definition } = inboxRuleDefinition(mailbox.id, input);
	const invalidTarget = await validateRuleTargets(db, mailbox.id, definition);
	if (invalidTarget) throw new Error(invalidTarget.error);
	const room = await ensureRuleRoom(db, mailbox.id);
	if (room) throw new Error(room.error);
	const ruleId = await createRuleFromDefinition(db, {
		userId: context.user.id,
		domainId: mailbox.domainId,
		mailboxId: mailbox.id,
		definition,
	});
	const columns = toStoredRuleColumns(definition);
	await recordActivity(context.env, { type: "routing_rule.created", actorUserId: context.user.id, mailboxId: mailbox.id, metadata: { ruleId } });
	return {
		id: ruleId,
		folderId: columns.folderId,
		labelIds: definition.actions.labelIds,
		match: definition.match,
		conditions: definition.conditions,
		actions: definition.actions,
		continueRules: definition.continueRules,
	};
}

async function runMessageAction(context: AgentToolContext, emailIds: string[], change: Omit<MessageActionInput, "messageIds">) {
	const result = await applyMessageActionForUser(context.env, context.user, { ...change, messageIds: emailIds });
	if (result.skipped.length) throw new Error(`${result.skipped.length} of ${emailIds.length} emails could not be changed`);
}

/** Applies an approved proposal. Every permission is checked again, since time has passed. */
export async function applyChange(context: AgentToolContext, name: AgentChangeToolName, rawInput: unknown): Promise<void> {
	const input = changeToolSchemas[name].parse(rawInput) as unknown;
	await preview(context, name, input);
	const db = getDb(context.env);
	if (name === "star_emails") {
		const { emailIds, starred } = input as Input<"star_emails">;
		return runMessageAction(context, emailIds, { action: starred ? "star" : "unstar" });
	}
	if (name === "snooze_emails") {
		const { emailIds, until } = input as Input<"snooze_emails">;
		return runMessageAction(context, emailIds, until === null ? { action: "unsnooze" } : { action: "snooze", snoozedUntil: until });
	}
	if (name === "move_to_folder") {
		const { emailIds, folderId } = input as Input<"move_to_folder">;
		return runMessageAction(context, emailIds, { action: "folder", folderId });
	}
	if (name === "label_emails") {
		const { emailIds, add = [], remove = [] } = input as Input<"label_emails">;
		return runMessageAction(context, emailIds, { action: "label", add, remove });
	}
	if (name === "set_follow_up") {
		const { emailId, days } = input as Input<"set_follow_up">;
		if (days !== null) { await setFollowUp(context.env, { messageId: emailId, userId: context.user.id, days }); return; }
		const current = await getMessageFollowUp(context.env, context.user.id, emailId);
		if (current) await updateFollowUp(context.env, context.user.id, current.id, { action: "dismiss" });
		return;
	}
	if (name === "create_inbox_rule") {
		await createInboxRule(context, input);
		return;
	}
	if (name === "save_template") {
		const { title, body } = input as Input<"save_template">;
		const sender = await mailboxSender(context);
		const { text, html } = formatAgentDraftBody(body);
		// The same shape the templates route stores: private to its author, even in a shared mailbox.
		await db.insert(messages).values({
			id: newId("msg"), userId: context.user.id, mailboxId: sender.mailboxId, direction: "outbound", fromAddr: sender.fromAddr, toAddr: "",
			subject: title, snippet: buildSnippet(text, html), textBody: text, htmlBody: html, status: "template", privateDraft: true, read: true,
		});
		return;
	}
	if (name === "add_note") {
		const { emailId, text } = input as Input<"add_note">;
		const conversation = await conversationForUser(db, context.user, emailId);
		if (!conversation) throw new Error("Email not found");
		await addConversationNote(db, conversation, context.user.id, { html: textToHtml(text) });
		return;
	}
	// Unsubscribing runs in the browser through the unsubscribe route; there is nothing to do here.
}

/** Chat only. Each call is a proposal: nothing changes until the user approves it in the panel. */
export function changeTools(context: AgentToolContext) {
	return Object.fromEntries(CHANGE_TOOL_NAMES.map((name) => [name, {
		description: `${descriptions[name]} The change is only proposed and applies after the user approves it.`,
		inputSchema: changeToolSchemas[name],
		execute: async (input: unknown) => {
			const parsed = changeToolSchemas[name].parse(input) as unknown;
			const { changes, emails } = await preview(context, name, parsed);
			return { action: name, status: "pending_approval", input: parsed, changes, ...(emails ? { emails: emails.map(publicMessage) } : {}) };
		},
	}]));
}
