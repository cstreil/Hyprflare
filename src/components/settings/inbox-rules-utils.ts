import { defaultTranslator, type Translator } from "@/lib/i18n/utils";
import { authFetch } from "@/lib/auth/client";
import { ClientRequestError, requestError } from "@/lib/http/client-error";
import { getMailboxFolders } from "@/lib/folders/client";
import { ruleErrorMessage } from "@/lib/email/mail-type-rule";
import type { RuleDefinition } from "@/lib/email/rule-definition";
import type { RuleApplyBatch, RuleApplyRequest } from "./inbox-rules-ui";
import type { InboxRule, InboxRuleInput, InboxRulesResponse, RuleFoldersResponse, RuleLabelsResponse } from "./inbox-rules-types";

export async function fetchInboxRules(mailboxId: string): Promise<InboxRulesResponse> {
	const params = new URLSearchParams({ mailboxId });
	const response = await authFetch(`/api/routing-rules?${params.toString()}`);
	return (await response.json()) as InboxRulesResponse;
}

export async function fetchRuleFolders(mailboxId: string): Promise<RuleFoldersResponse> {
	return getMailboxFolders<RuleFoldersResponse>(mailboxId);
}

export async function fetchRuleLabels(mailboxId: string): Promise<RuleLabelsResponse> {
	const params = new URLSearchParams({ mailboxId });
	const response = await authFetch(`/api/labels?${params.toString()}`, { cache: "no-store" });
	if (!response.ok) return { labels: [] };
	return (await response.json()) as RuleLabelsResponse;
}

async function ruleRequest<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
	const response = await authFetch(url, {
		...init,
		// A 401 here means "confirm it is you", not "signed out": the rule screen opens the step-up dialog.
		redirectOnUnauthorized: false,
	});
	const data = (await response.json().catch(() => ({}))) as T & { error?: unknown; code?: unknown };
	if (!response.ok) throw requestError({ error: ruleErrorMessage(data.error, fallback), code: data.code }, fallback);
	return data;
}

export async function createInboxRule(input: InboxRuleInput) {
	return ruleRequest<{ error?: unknown; code?: string }>("/api/routing-rules", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	}, defaultTranslator("rules.error.save"));
}

export async function updateInboxRule(ruleId: string, input: InboxRuleInput) {
	return ruleRequest<{ error?: unknown; code?: string }>(`/api/routing-rules/${ruleId}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	}, defaultTranslator("rules.error.save"));
}

/** Creates a rule (no rule id) or updates one, sending the full definition. */
export async function saveInboxRule(ruleId: string | null, definition: RuleDefinition): Promise<{ id?: string; rule?: InboxRule }> {
	return ruleRequest<{ id?: string; rule?: InboxRule }>(
		ruleId ? `/api/routing-rules/${ruleId}` : "/api/routing-rules",
		{
			method: ruleId ? "PATCH" : "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(definition),
		},
		defaultTranslator("rules.error.save"),
	);
}

export async function deleteInboxRule(ruleId: string) {
	const response = await authFetch(`/api/routing-rules/${ruleId}`, { method: "DELETE" });
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
		throw requestError(data, defaultTranslator("rules.error.delete"));
	}
}

export async function setInboxRuleEnabled(ruleId: string, enabled: boolean, stepUpToken?: string) {
	return ruleRequest<{ ok: true; enabled: boolean }>(`/api/routing-rules/${ruleId}/enabled`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ enabled, ...(stepUpToken ? { stepUpToken } : {}) }),
	}, defaultTranslator("rules.error.toggle"));
}

export async function reorderInboxRules(mailboxId: string, ruleIds: string[]) {
	return ruleRequest<{ ok: true }>("/api/routing-rules/order", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId, ruleIds }),
	}, defaultTranslator("rules.error.order"));
}

export async function applyInboxRules(input: RuleApplyRequest): Promise<RuleApplyBatch> {
	return ruleRequest<RuleApplyBatch>("/api/routing-rules/apply", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	}, defaultTranslator("rules.error.apply"));
}

/** Undoes one finished apply batch through the message-action undo route. */
export async function undoRuleApplyToken(token: string): Promise<{ restored: string[]; skipped: unknown[] }> {
	return ruleRequest<{ restored: string[]; skipped: unknown[] }>("/api/messages/actions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op: "undo", token }),
	}, defaultTranslator("rules.error.undo"));
}

/** Maps a request error to a translation key and its variables. */
export function ruleRequestErrorInfo(error: unknown, fallbackKey: "rules.error.save" | "rules.error.delete" | "rules.error.toggle" | "rules.error.order" | "rules.error.test" | "rules.error.apply" | "rules.error.undo") {
	if (error instanceof ClientRequestError) {
		const code = error.code;
		if (!code) return { key: fallbackKey, message: error.message };
		return { key: null, code, message: error.message };
	}
	return { key: fallbackKey, message: error instanceof Error ? error.message : "" };
}

export function getRuleFieldLabel(field: string, t: Translator = defaultTranslator): string {
	if (field === "content") return t("rules.field.content");
	if (field === "title") return t("rules.field.subject");
	if (field === "mail_type") return t("rules.field.mailType");
	if (field === "sender") return t("rules.field.sender");
	if (field === "sender_name") return t("rules.field.senderName");
	if (field === "recipient") return t("rules.field.recipient");
	if (field === "attachment") return t("rules.field.attachment");
	if (field === "size") return t("rules.field.size");
	return t("rules.field.email");
}

export function getRuleOperatorLabel(operator: string, t: Translator = defaultTranslator): string {
	if (operator === "exact") return t("rules.operator.exact");
	if (operator === "not_contains") return t("rules.operator.notContains");
	if (operator === "not_exact") return t("rules.operator.notExact");
	if (operator === "starts_with") return t("rules.operator.starts_with");
	if (operator === "ends_with") return t("rules.operator.ends_with");
	if (operator === "is") return t("rules.operator.is");
	if (operator === "is_not") return t("rules.operator.is_not");
	if (operator === "greater") return t("rules.operator.greater");
	if (operator === "less") return t("rules.operator.less");
	return t("rules.operator.contains");
}

export function getInboxRuleDestination(rule: Pick<InboxRule, "action" | "folderId">): string {
	if (rule.action === "spam" || rule.action === "trash" || rule.action === "forward") return rule.action;
	return rule.folderId ? `folder:${rule.folderId}` : "";
}

export function getInboxRuleLabelIds(rule: Pick<InboxRule, "labelIds">): string[] {
	return Array.isArray(rule.labelIds) ? rule.labelIds : [];
}
