"use client";

import { useState, type DragEvent as ReactDragEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Archive, ArrowDown, ArrowUp, Ban, Folder, Forward, Inbox, MoreHorizontal, MoreVertical, Pencil, Plus, ShieldAlert, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { SettingsPage, SettingsSection, type SettingsCrumb } from "@/components/settings/settings-page";
import { Alert, Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Panel, Select, Skeleton, Switch, Table, TableAction, Tooltip } from "@/design-system";
import { useDomainRouting } from "@/components/settings/domain-routing/domain-routing";
import { describeRule, formatLastMatched } from "@/components/settings/domain-routing/utils";
import { useCurrentUser } from "@/hooks/use-current-user";
import { canManageDomains } from "@/lib/auth/admin";
import { RULE_LIMITS } from "@/lib/email/rule-definition";
import { cn } from "@/lib/utils";
import { fetchAdminRoutingDomains } from "../../app/(admin)/routing/utils";
import { useInboxRules } from "./inbox-rules";
import { dropRuleIds, isBlockRuleId, moveRuleIds, ruleSentence } from "./inbox-rules-ui";
import type { InboxRule } from "./inbox-rules-types";

type RuleRow = {
	key: string;
	source: "domain" | "inbox";
	icon: typeof Inbox;
	name: string;
	detail?: string;
	when: string;
	disabled?: boolean;
	enabled?: boolean;
	onToggle?: () => void;
	toggleDisabled?: boolean;
	onEdit: () => void;
	onDelete: () => void;
	ruleId?: string;
	dragLabel?: string;
	onMoveUp?: () => void;
	onMoveDown?: () => void;
	canMoveUp?: boolean;
	canMoveDown?: boolean;
	deleteDisabled?: boolean;
};

/**
 * Every rule in one table: domain rules (block, then catch-all and forwarding) and the selected inbox's rules,
 * for one domain at a time. Inbox rules run in the order shown and can be reordered by dragging or with the
 * move buttons; Spam and Trash rules always run first.
 */
export function RulesTable({ crumbs }: { crumbs: SettingsCrumb[] }) {
	const { t } = useLanguage();
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	const currentUser = useCurrentUser();
	const [pickedDomainId, setPickedDomainId] = useState("");
	const [draggingRuleId, setDraggingRuleId] = useState<string | null>(null);
	const [dropTargetId, setDropTargetId] = useState<string | null>(null);
	// Someone who manages domains may pick any of them; everyone else picks among the domains of their inboxes.
	const managed = useQuery({
		queryKey: ["admin-routing-domains"],
		queryFn: fetchAdminRoutingDomains,
		enabled: !!currentUser && canManageDomains(currentUser),
	});
	const domains = [...new Map([...mailboxes.map((mailbox) => ({ id: mailbox.domainId, hostname: mailbox.hostname })), ...(managed.data?.domains ?? [])].map((item) => [item.id, item])).values()];
	const selectedDomain = domains.find((item) => item.id === (pickedDomainId || selectedMailbox?.domainId)) ?? domains[0];
	const domain = useDomainRouting(selectedDomain);
	const inbox = useInboxRules();

	const inboxAddress = selectedMailbox ? `${selectedMailbox.localPart}@${selectedMailbox.hostname}` : "";
	// Inbox rules belong to the selected inbox, so they show only under its domain and only with full access.
	const showInbox = !!selectedDomain && selectedMailbox?.domainId === selectedDomain.id && inbox.canManage;
	const loading = domain.loading || (showInbox && inbox.rules.isLoading);
	const domainError = domain.remove.error ?? domain.toggle.error;
	const inboxIds = inbox.ruleList.map((rule) => rule.id);

	const ICONS = { store: Inbox, forward: Forward, reject: Ban } as const;
	const domainRow = (rule: (typeof domain.blockRules)[number]): RuleRow => {
		const description = describeRule(rule, domain.mailboxes, domain.hostname, t);
		return {
			key: `domain:${rule.id}`,
			source: "domain",
			icon: ICONS[rule.action],
			name: rule.name || description,
			detail: [rule.name ? description : "", t("routing.activity", { count: rule.matchCount, last: formatLastMatched(rule.lastMatchedAt, t) })].filter(Boolean).join(" · "),
			when: t("rules.whenArrival"),
			disabled: !rule.enabled,
			enabled: rule.enabled,
			onToggle: () => domain.toggle.mutate({ rule }),
			onEdit: () => domain.openEdit(rule),
			onDelete: () => domain.remove.mutate(rule.id),
		};
	};
	const inboxRow = (rule: InboxRule, index: number): RuleRow => {
		const sentence = ruleSentence({
			match: rule.match,
			conditions: rule.conditions ?? [],
			actions: rule.actions,
			continueRules: rule.continueRules === true,
		}, inbox.folderRows, inbox.labelRows, t);
		const named = rule.name?.trim() ?? "";
		const name = named || sentence;
		const place = rule.actions.place;
		const icon = rule.actions.forwardTo
			? Forward
			: place === "spam"
				? ShieldAlert
				: place === "trash"
					? Trash2
					: place === "archive"
						? Archive
						: Folder;
		return {
			key: `inbox:${rule.id}`,
			source: "inbox",
			icon,
			name,
			detail: named ? sentence : undefined,
			when: t(rule.actions.forwardTo ? "rules.whenArrival" : "rules.whenAfter"),
			disabled: rule.enabled === false,
			enabled: rule.enabled !== false,
			onToggle: () => inbox.toggle.mutate({ ruleId: rule.id, enabled: rule.enabled === false }),
			toggleDisabled: inbox.toggle.isPending || inbox.reorder.isPending,
			onEdit: () => inbox.openEditDialog(rule),
			onDelete: () => inbox.remove.mutate(rule.id),
			deleteDisabled: inbox.remove.isPending,
			ruleId: rule.id,
			dragLabel: t("rules.dragHandle", { name }),
			onMoveUp: () => inbox.reorder.mutate(moveRuleIds(inboxIds, rule.id, -1)),
			onMoveDown: () => inbox.reorder.mutate(moveRuleIds(inboxIds, rule.id, 1)),
			canMoveUp: index > 0,
			canMoveDown: index < inboxIds.length - 1,
		};
	};

	const rows: RuleRow[] = [
		...(domain.canManage ? [...domain.blockRules, ...domain.fallbackRules].map(domainRow) : []),
		...(showInbox ? inbox.ruleList.map(inboxRow) : []),
	];
	const liveRuleCount = inbox.ruleList.filter((rule) => !isBlockRuleId(rule.id)).length;
	const atRuleLimit = showInbox && liveRuleCount >= RULE_LIMITS.maxRulesPerMailbox;
	// Spam and Trash rules must stay usable even when the rule list did not load.
	const canApplyAll = showInbox && !!inbox.mailboxId && inbox.ruleList.some((rule) => rule.enabled !== false);

	function onDragStart(event: ReactDragEvent<HTMLTableRowElement>, ruleId: string) {
		event.dataTransfer.effectAllowed = "move";
		event.dataTransfer.setData("text/plain", ruleId);
		setDraggingRuleId(ruleId);
		setDropTargetId(null);
	}

	function onDragOver(event: ReactDragEvent<HTMLTableRowElement>, ruleId: string) {
		if (!draggingRuleId || draggingRuleId === ruleId) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		if (dropTargetId !== ruleId) setDropTargetId(ruleId);
	}

	function onDrop(event: ReactDragEvent<HTMLTableRowElement>, ruleId: string) {
		event.preventDefault();
		const dragged = draggingRuleId ?? event.dataTransfer.getData("text/plain");
		if (dragged && dragged !== ruleId && inboxIds.includes(dragged) && inboxIds.includes(ruleId)) {
			const next = dropRuleIds(inboxIds, dragged, ruleId);
			if (next.join("\u0000") !== inboxIds.join("\u0000")) inbox.reorder.mutate(next);
		}
		setDraggingRuleId(null);
		setDropTargetId(null);
	}

	function endDrag() {
		setDraggingRuleId(null);
		setDropTargetId(null);
	}

	const actions = domain.canManage || showInbox ? (
		<div className="flex items-center gap-2">
			{showInbox && (
				<Button type="button" variant="outline" disabled={!canApplyAll} onClick={inbox.openApplyAll}>
					{t("rules.applyAll")}
				</Button>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button type="button" disabled={!domain.domainId && !showInbox}>
						<Plus className="h-4 w-4" />
						{t("rules.add")}
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent variant="raised" align="end">
					{domain.canManage && <DropdownMenuItem disabled={!domain.domainId} onSelect={domain.openCreate}>{t("rules.addDomainRule", { host: domain.hostname })}</DropdownMenuItem>}
					{showInbox && (
						<DropdownMenuItem disabled={!inbox.mailboxId || atRuleLimit} onSelect={() => inbox.openCreateDialog()}>
							{t("rules.addInboxRule", { address: inboxAddress })}
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	) : undefined;

	return (
		<SettingsPage
			sections
			crumbs={crumbs}
			actions={actions}
			headerActions={selectedDomain && (
				<Select variant="pill" aria-label={t("routingAdmin.domain")} value={selectedDomain.id} onChange={(event) => setPickedDomainId(event.target.value)}>
					{domains.map((item) => <option key={item.id} value={item.id}>{item.hostname}</option>)}
				</Select>
			)}
		>
		<SettingsSection bare>
		<section className="space-y-4 pb-24">
			{domainError && <Alert tone="danger" role="alert">{domainError.message}</Alert>}
			{showInbox && inbox.error && <Alert tone="danger" role="alert">{inbox.error}</Alert>}
			{showInbox && inbox.ruleList.length > 0 && <p className="text-xs text-fg-muted">{t("rules.orderHint")}</p>}
			{atRuleLimit && <p className="text-xs text-fg-muted">{t("rules.limitReached", { max: RULE_LIMITS.maxRulesPerMailbox })}</p>}
			{loading ? (
				<Panel><Skeleton className="h-14 w-full rounded-xl" /></Panel>
			) : rows.length === 0 ? (
				<Panel><p className="text-sm text-fg-muted">{t("rules.none")}</p></Panel>
			) : (
				<Table>
					<thead>
						<tr>
							<th className="w-px"><span className="sr-only">{t("rules.column.action")}</span></th>
							<th>{t("rules.column.rule")}</th>
							<th className="hidden md:table-cell">{t("rules.column.when")}</th>
							<th><span className="sr-only">{t("common.actions")}</span></th>
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => {
							const Icon = row.icon;
							const summary = `${row.name} · ${row.when}`;
							const draggable = row.source === "inbox" && showInbox && !inbox.reorder.isPending;
							const dragging = row.ruleId !== undefined && draggingRuleId === row.ruleId;
							const dropTarget = row.ruleId !== undefined && dropTargetId === row.ruleId && !dragging;
							return (
								<tr
									key={row.key}
									className={cn("group", row.disabled && "text-fg-muted", dragging && "opacity-50", dropTarget && "[&>td]:bg-accent-selected")}
									draggable={draggable}
									onDragStart={draggable && row.ruleId ? (event) => onDragStart(event, row.ruleId!) : undefined}
									onDragOver={showInbox && row.ruleId ? (event) => onDragOver(event, row.ruleId!) : undefined}
									onDrop={showInbox && row.ruleId ? (event) => onDrop(event, row.ruleId!) : undefined}
									onDragEnd={draggable ? endDrag : undefined}
								>
									<td className="w-px">
										{row.source === "inbox" && row.ruleId ? (
											<>
												<Tooltip label={row.dragLabel ?? row.name}>
													<span role="img" aria-label={row.dragLabel ?? row.name} className="hidden cursor-grab text-fg-muted active:cursor-grabbing md:flex">
														<MoreVertical className="h-4 w-4" aria-hidden="true" />
													</span>
												</Tooltip>
												<span className="flex md:hidden">
													<Icon className="h-4 w-4 text-fg-muted" aria-hidden="true" />
												</span>
											</>
										) : (
											<Tooltip label={summary}>
												<span role="img" tabIndex={0} aria-label={summary} className="flex">
													<Icon className="h-4 w-4 text-fg-muted" aria-hidden="true" />
												</span>
											</Tooltip>
										)}
									</td>
									<td>
										<span className="flex flex-wrap items-center gap-2 break-words font-medium text-fg">
											<span className="line-clamp-3" title={row.name}>{row.name}</span>
											{row.disabled && <Badge variant="secondary">{t("routing.disabled")}</Badge>}
										</span>
										{row.detail && <span className="line-clamp-3 text-xs text-fg-muted" title={row.detail}>{row.detail}</span>}
									</td>
									<td className="hidden text-fg-muted md:table-cell">{row.when}</td>
									<td className="w-px whitespace-nowrap text-right">
										<span className="inline-flex items-center gap-2">
											{row.source === "inbox" && (
												<span className="hidden items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 md:inline-flex">
													<TableAction label={t("labels.moveUp")} name={row.name} disabled={!row.canMoveUp || inbox.reorder.isPending} onClick={row.onMoveUp}>
														<ArrowUp className="h-4 w-4" />
													</TableAction>
													<TableAction label={t("labels.moveDown")} name={row.name} disabled={!row.canMoveDown || inbox.reorder.isPending} onClick={row.onMoveDown}>
														<ArrowDown className="h-4 w-4" />
													</TableAction>
												</span>
											)}
											{/* Hidden until the row is hovered or focused; always shown on touch screens. */}
											<span className="hidden items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 md:inline-flex">
												<TableAction label={t("rules.edit")} name={row.name} onClick={row.onEdit}><Pencil className="h-4 w-4" /></TableAction>
												<TableAction label={t("rules.delete")} name={row.name} disabled={row.deleteDisabled} onClick={row.onDelete}><Trash2 className="h-4 w-4" /></TableAction>
											</span>
											<span className="inline-flex md:hidden">
												<DropdownMenu>
													<DropdownMenuTrigger asChild>
														<Button type="button" variant="ghost" size="icon" className="size-7 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" aria-label={`${t("common.moreActions")}: ${row.name}`}>
															<MoreHorizontal className="h-4 w-4" />
														</Button>
													</DropdownMenuTrigger>
													<DropdownMenuContent variant="raised" align="end" className="w-44">
														{row.source === "inbox" && (
															<>
																<DropdownMenuItem disabled={!row.canMoveUp || inbox.reorder.isPending} onSelect={row.onMoveUp}>{t("labels.moveUp")}</DropdownMenuItem>
																<DropdownMenuItem disabled={!row.canMoveDown || inbox.reorder.isPending} onSelect={row.onMoveDown}>{t("labels.moveDown")}</DropdownMenuItem>
																<DropdownMenuSeparator />
															</>
														)}
														<DropdownMenuItem icon={<Pencil className="h-4 w-4" />} onSelect={row.onEdit}>{t("rules.edit")}</DropdownMenuItem>
														<DropdownMenuItem icon={<Trash2 className="h-4 w-4" />} destructive disabled={row.deleteDisabled} onSelect={row.onDelete}>{t("rules.delete")}</DropdownMenuItem>
													</DropdownMenuContent>
												</DropdownMenu>
											</span>
											{row.onToggle ? (
												<Switch
													size="sm"
													checked={!!row.enabled}
													onCheckedChange={row.onToggle}
													disabled={row.toggleDisabled}
													aria-label={`${t("routing.enableRule")}: ${row.name}`}
												/>
											) : <span aria-hidden="true" className="w-7" />}
										</span>
									</td>
								</tr>
							);
						})}
					</tbody>
				</Table>
			)}
			{domain.dialogs}
			{inbox.dialogs}
		</section>
		</SettingsSection>
		</SettingsPage>
	);
}
