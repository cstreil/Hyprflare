"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useSecurityStatus } from "@/components/settings/security-status-store";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { ClientRequestError } from "@/lib/http/client-error";
import { canManageMailbox } from "@/lib/mailboxes/permissions";
import type { InboxRule, InboxRulesResponse } from "./inbox-rules-types";
import {
	deleteInboxRule,
	fetchInboxRules,
	fetchRuleFolders,
	fetchRuleLabels,
	reorderInboxRules,
	setInboxRuleEnabled,
} from "./inbox-rules-utils";
import { isBlockRuleId, ruleErrorText } from "./inbox-rules-ui";
import { InboxRuleDialog } from "./inbox-rule-dialog";
import { InboxRuleApplyDialog } from "./inbox-rule-apply-dialog";

/** State, queries and dialogs of the mailbox rules, shared by the rules table and the mailbox screens. */
export function useInboxRules(mailboxIdOverride?: string) {
	const { t } = useLanguage();
	const queryClient = useQueryClient();
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	const mailboxId = mailboxIdOverride ?? selectedMailbox?.id ?? "";
	const permission = mailboxes.find((mailbox) => mailbox.id === mailboxId)?.permission ?? selectedMailbox?.permission;
	const canManage = canManageMailbox(permission);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [editingRule, setEditingRule] = useState<InboxRule | null>(null);
	const [initialSender, setInitialSender] = useState<string | undefined>(undefined);
	const [applyOpen, setApplyOpen] = useState(false);
	const [applyRuleIds, setApplyRuleIds] = useState<string[] | undefined>(undefined);
	const [pendingEnableRuleId, setPendingEnableRuleId] = useState<string | null>(null);
	const { status: securityStatus } = useSecurityStatus();

	const folders = useQuery({
		queryKey: ["folders", mailboxId],
		enabled: !!mailboxId && canManage,
		queryFn: () => fetchRuleFolders(mailboxId),
	});
	const labels = useQuery({
		queryKey: ["labels", mailboxId],
		enabled: !!mailboxId && canManage,
		queryFn: () => fetchRuleLabels(mailboxId),
	});
	const rules = useQuery({
		queryKey: ["routing-rules", mailboxId],
		enabled: !!mailboxId && canManage,
		queryFn: () => fetchInboxRules(mailboxId),
	});

	function invalidateRules() {
		return queryClient.invalidateQueries({ queryKey: ["routing-rules", mailboxId] });
	}

	const remove = useMutation({
		mutationFn: deleteInboxRule,
		onSuccess: invalidateRules,
	});

	const toggle = useMutation({
		mutationFn: (input: { ruleId: string; enabled: boolean; stepUpToken?: string }) => setInboxRuleEnabled(input.ruleId, input.enabled, input.stepUpToken),
		onSuccess: invalidateRules,
		onError: (error, variables) => {
			if (variables.enabled && error instanceof ClientRequestError && error.code === "verification_failed") {
				setPendingEnableRuleId(variables.ruleId);
			}
		},
	});

	const reorder = useMutation({
		mutationFn: (ruleIds: string[]) => reorderInboxRules(mailboxId, ruleIds),
		onMutate: async (ruleIds) => {
			await queryClient.cancelQueries({ queryKey: ["routing-rules", mailboxId] });
			const previous = queryClient.getQueryData<InboxRulesResponse>(["routing-rules", mailboxId]);
			if (previous) {
				const byId = new Map(previous.rules.map((rule) => [rule.id, rule]));
				const ordered = ruleIds.map((id) => byId.get(id)).filter((rule): rule is InboxRule => !!rule);
				const rest = previous.rules.filter((rule) => !ruleIds.includes(rule.id));
				queryClient.setQueryData<InboxRulesResponse>(["routing-rules", mailboxId], { ...previous, rules: [...ordered, ...rest] });
			}
			return { previous };
		},
		onError: (_error, _ruleIds, context) => {
			if (context?.previous) queryClient.setQueryData(["routing-rules", mailboxId], context.previous);
		},
		onSettled: invalidateRules,
	});

	function openCreateDialog(sender?: string) {
		setEditingRule(null);
		setInitialSender(sender);
		setDialogOpen(true);
	}

	function openEditDialog(rule: InboxRule) {
		setEditingRule(rule);
		setInitialSender(undefined);
		setDialogOpen(true);
	}

	function openApplyAll() {
		setApplyRuleIds(undefined);
		setApplyOpen(true);
	}

	function openApplyRule(rule: InboxRule) {
		setApplyRuleIds([rule.id]);
		setApplyOpen(true);
	}

	const ruleList = rules.data?.rules ?? [];
	const folderRows = folders.data?.folders ?? [];
	const labelRows = labels.data?.labels ?? [];
	const removeError = remove.isError ? ruleErrorText(t, remove.error, "rules.error.delete") : null;
	const toggleFailed = toggle.isError && !(toggle.error instanceof ClientRequestError && toggle.error.code === "verification_failed");
	const toggleError = toggleFailed ? ruleErrorText(t, toggle.error, "rules.error.toggle") : null;
	const orderError = reorder.isError ? ruleErrorText(t, reorder.error, "rules.error.order") : null;
	const error = removeError ?? toggleError ?? orderError;

	const dialogs = (
		<>
			<InboxRuleDialog
				open={dialogOpen}
				onOpenChange={(next) => {
					setDialogOpen(next);
					if (!next) {
						setEditingRule(null);
						setInitialSender(undefined);
					}
				}}
				mailboxId={mailboxId}
				rule={editingRule}
				initialSender={initialSender}
				ruleCount={ruleList.filter((rule) => !isBlockRuleId(rule.id)).length}
				onSaved={() => void invalidateRules()}
			/>
			<InboxRuleApplyDialog
				open={applyOpen}
				onOpenChange={(next) => {
					setApplyOpen(next);
					if (!next) setApplyRuleIds(undefined);
				}}
				mailboxId={mailboxId}
				ruleIds={applyRuleIds}
				title={applyRuleIds && applyRuleIds.length > 0 ? t("rules.applyTitle") : t("rules.applyAllTitle")}
			/>
			<StepUpDialog
				open={pendingEnableRuleId !== null}
				hasPassword={securityStatus?.passwordSet ?? true}
				hasPasskey={(securityStatus?.passkeys.length ?? 0) > 0}
				requireSecondFactor={securityStatus?.requireSecondFactor ?? false}
				totpEnabled={securityStatus?.totpEnabled ?? false}
				action="routing.forward"
				onOpenChange={(next) => { if (!next) setPendingEnableRuleId(null); }}
				onAuthorized={(token) => {
					const ruleId = pendingEnableRuleId;
					setPendingEnableRuleId(null);
					if (ruleId) toggle.mutate({ ruleId, enabled: true, stepUpToken: token });
				}}
			/>
		</>
	);

	return {
		mailboxId,
		canManage,
		rules,
		ruleList,
		folderRows,
		labelRows,
		remove,
		toggle,
		reorder,
		error,
		openCreateDialog,
		openEditDialog,
		openApplyAll,
		openApplyRule,
		dialogs,
	};
}
