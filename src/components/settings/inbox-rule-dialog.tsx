"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Alert,
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	IconButton,
	Input,
	Label,
	SegmentedControl,
	Select,
	Switch,
} from "@/design-system";
import { Archive, Check, ChevronDown, Folder, FolderMove, Forward, Inbox, MailOpen, Play, Plus, Repeat2, Search, ShieldAlert, Star, Tag, Trash2, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSecurityStatus } from "@/components/settings/security-status-store";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { ClientRequestError } from "@/lib/http/client-error";
import { RULE_FIELD_KINDS, RULE_FIELD_OPERATORS, RULE_FIELDS, RULE_LIMITS, type RuleCondition, type RuleDefinition, type RuleField, type RuleMatchMode, type RuleOperator, type RulePlace } from "@/lib/email/rule-definition";
import { cn } from "@/lib/utils";
import type { InboxRule } from "./inbox-rules-types";
import {
	FORWARD_UNSUPPORTED_FIELDS,
	changeConditionField,
	changeConditionOperator,
	defaultConditionForField,
	emptyRuleActions,
	ensureMailTypeKeepCopy,
	fieldLabelKey,
	folderPickerItems,
	isSpamOrTrash,
	newRuleDefinition,
	operatorOptionLabelKey,
	placeLabel,
	ruleErrorText,
	ruleErrorInfo,
	runRuleApplyBatches,
	sizeInputFromValue,
	sizeValueFromInput,
	validateRuleDefinition,
	withForward,
	withLabel,
	withPlace,
	type RuleApplyScope,
	type RuleApplySummary,
	type RuleFolderOption,
	type RuleLabelOption,
} from "./inbox-rules-ui";
import { applyInboxRules, fetchRuleFolders, fetchRuleLabels, saveInboxRule } from "./inbox-rules-utils";
import { RuleSampleList } from "./inbox-rule-samples";
import { InboxRuleApplyDialog } from "./inbox-rule-apply-dialog";

export type InboxRuleDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	mailboxId?: string;
	/** The rule to edit; omitted for a new rule. */
	rule?: InboxRule | null;
	/** Fills the first condition with this sender address (used by the message menus). */
	initialSender?: string;
	/** Existing rule count, so the dialog can explain the per-mailbox limit before saving. */
	ruleCount?: number;
	onSaved?: (result: { id?: string; definition: RuleDefinition; created: boolean }) => void;
};

function definitionOfRule(rule: InboxRule, mailboxId: string): RuleDefinition {
	return {
		mailboxId,
		name: rule.name ?? null,
		enabled: rule.enabled !== false,
		match: rule.match,
		conditions: (rule.conditions ?? []).map((condition) => ({ ...condition })),
		actions: { ...emptyRuleActions(), ...rule.actions, labelIds: [...(rule.actions?.labelIds ?? rule.labelIds ?? [])] },
		continueRules: rule.continueRules === true,
	};
}

const TEXT_PLACEHOLDERS: Partial<Record<RuleField, "rules.valuePlaceholderEmail" | "rules.valuePlaceholderSender" | "rules.valuePlaceholderSenderName" | "rules.valuePlaceholderRecipient" | "rules.valuePlaceholderSubject" | "rules.valuePlaceholderContent">> = {
	email: "rules.valuePlaceholderEmail",
	sender: "rules.valuePlaceholderSender",
	sender_name: "rules.valuePlaceholderSenderName",
	recipient: "rules.valuePlaceholderRecipient",
	title: "rules.valuePlaceholderSubject",
	content: "rules.valuePlaceholderContent",
};

/** The size condition keeps the typed text locally so a partial value like "1." is not rewritten. */
function SizeConditionInput({
	condition,
	onChange,
	disabled,
	label,
}: {
	condition: RuleCondition;
	onChange: (condition: RuleCondition) => void;
	disabled: boolean;
	label: string;
}) {
	const { t } = useLanguage();
	const initial = sizeInputFromValue(condition.value);
	const [amount, setAmount] = useState(initial.amount);
	const [unit, setUnit] = useState<"kb" | "mb">(initial.unit);
	const lastValueRef = useRef(condition.value);

	useEffect(() => {
		if (lastValueRef.current === condition.value) return;
		lastValueRef.current = condition.value;
		// An empty value while the field still shows text means the text is not a valid number yet.
		if (condition.value === "" && amount !== "") return;
		const local = sizeValueFromInput(amount, unit);
		if (local !== condition.value) {
			const next = sizeInputFromValue(condition.value);
			setAmount(next.amount);
			setUnit(next.unit);
		}
	}, [amount, condition.value, unit]);

	function changeAmount(next: string) {
		setAmount(next);
		const kb = sizeValueFromInput(next, unit);
		lastValueRef.current = kb ?? "";
		onChange({ ...condition, value: kb ?? "" });
	}

	function changeUnit(next: "kb" | "mb") {
		const kb = sizeValueFromInput(amount, unit);
		setUnit(next);
		if (kb !== null) {
			const value = Number(kb);
			const nextAmount = next === "mb" ? String(Number((value / 1024).toFixed(3))) : String(value);
			setAmount(nextAmount);
			lastValueRef.current = kb;
			onChange({ ...condition, value: kb });
		} else {
			lastValueRef.current = "";
			onChange({ ...condition, value: "" });
		}
	}

	return (
		<div className="flex min-w-0 gap-2">
			<Input
				aria-label={label}
				inputMode="decimal"
				value={amount}
				placeholder={t("rules.valuePlaceholderSize")}
				onChange={(event) => changeAmount(event.target.value)}
				disabled={disabled}
				className="h-10 min-w-0 flex-1 max-md:h-11"
			/>
			<Select containerClassName="h-10 shrink-0 max-md:h-11" className="h-full" aria-label={t("rules.sizeUnitLabel")} value={unit} onChange={(event) => changeUnit(event.target.value as "kb" | "mb")} disabled={disabled}>
				<option value="kb">{t("rules.sizeUnitKb")}</option>
				<option value="mb">{t("rules.sizeUnitMb")}</option>
			</Select>
		</div>
	);
}

/** The rule editor: conditions, actions, test before saving and the offer to apply a new rule afterwards. */
export function InboxRuleDialog({ open, onOpenChange, mailboxId, rule, initialSender, ruleCount, onSaved }: InboxRuleDialogProps) {
	const { t } = useLanguage();
	const queryClient = useQueryClient();
	const { status: securityStatus } = useSecurityStatus();
	const nameId = useId();
	const forwardId = useId();
	const placePanelId = useId();
	const labelsPanelId = useId();
	const [definition, setDefinition] = useState<RuleDefinition>(() => newRuleDefinition(mailboxId ?? "", { sender: initialSender }));
	const [mode, setMode] = useState<"edit" | "saved" | "apply">("edit");
	const [savedRuleId, setSavedRuleId] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<"place" | "labels" | null>(null);
	const [folderQuery, setFolderQuery] = useState("");
	const [saving, setSaving] = useState(false);
	const [stepUpOpen, setStepUpOpen] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [testRunning, setTestRunning] = useState(false);
	const [test, setTest] = useState<RuleApplySummary | null>(null);
	const [testError, setTestError] = useState<string | null>(null);
	const savingRef = useRef(false);
	const testRunningRef = useRef(false);
	const testRunRef = useRef(0);
	const nameInputRef = useRef<HTMLInputElement | null>(null);
	const testResultRef = useRef<HTMLDivElement | null>(null);
	const formErrorRef = useRef<HTMLDivElement>(null);
	const placeRowRef = useRef<HTMLButtonElement | null>(null);
	const conditionFieldRefs = useRef<Record<number, HTMLButtonElement | null>>({});
	const conditionOperatorRefs = useRef<Record<number, HTMLButtonElement | null>>({});
	const openRef = useRef(open);
	const mailboxIdRef = useRef(mailboxId);
	const ruleRef = useRef(rule);
	const initialSenderRef = useRef(initialSender);
	openRef.current = open;
	mailboxIdRef.current = mailboxId;
	ruleRef.current = rule;
	initialSenderRef.current = initialSender;

	const folders = useQuery({
		queryKey: ["folders", mailboxId],
		enabled: open && !!mailboxId,
		queryFn: () => fetchRuleFolders(mailboxId ?? ""),
	});
	const labels = useQuery({
		queryKey: ["labels", mailboxId],
		enabled: open && !!mailboxId,
		queryFn: () => fetchRuleLabels(mailboxId ?? ""),
	});
	const folderRows: RuleFolderOption[] = folders.data?.folders ?? [];
	const labelRows: RuleLabelOption[] = labels.data?.labels ?? [];

	useEffect(() => {
		if (!open) return;
		testRunRef.current += 1;
		testRunningRef.current = false;
		savingRef.current = false;
		setTestRunning(false);
		setSaving(false);
		setStepUpOpen(false);
		setFormError(null);
		setTest(null);
		setTestError(null);
		setExpanded(null);
		setFolderQuery("");
		setMode("edit");
		setSavedRuleId(null);
		const currentRule = ruleRef.current;
		const currentMailbox = mailboxIdRef.current ?? "";
		setDefinition(currentRule ? definitionOfRule(currentRule, currentMailbox) : newRuleDefinition(currentMailbox, { sender: initialSenderRef.current }));
	}, [open, rule?.id, initialSender, mailboxId]);

	useEffect(() => {
		if (!open || mode !== "edit") return;
		if (typeof window === "undefined") return;
		// Only a desktop with a mouse gets the cursor in the name field; phones must not open the keyboard.
		if (!window.matchMedia("(min-width: 768px)").matches || window.matchMedia("(pointer: coarse)").matches) return;
		const frame = requestAnimationFrame(() => nameInputRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [open, mode, rule?.id, initialSender, mailboxId]);

	// The buttons stay at the bottom, so a new result would otherwise appear unseen behind them.
	useEffect(() => {
		if (test || testError) testResultRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
	}, [test, testError]);
	useEffect(() => {
		if (formError) formErrorRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
	}, [formError]);

	useEffect(() => () => {
		testRunRef.current += 1;
		testRunningRef.current = false;
	}, []);

	function update(next: RuleDefinition) {
		// Editing the input cancels a running Test so its old result cannot appear under the new input.
		testRunRef.current += 1;
		testRunningRef.current = false;
		setTestRunning(false);
		setTest(null);
		setTestError(null);
		setFormError(null);
		setDefinition(ensureMailTypeKeepCopy(next));
	}

	function updateCondition(index: number, condition: RuleCondition) {
		update({ ...definition, conditions: definition.conditions.map((item, itemIndex) => (itemIndex === index ? condition : item)) });
	}

	function removeCondition(index: number) {
		if (definition.conditions.length <= RULE_LIMITS.minConditions) return;
		update({ ...definition, conditions: definition.conditions.filter((_, itemIndex) => itemIndex !== index) });
	}

	function addCondition() {
		if (definition.conditions.length >= RULE_LIMITS.maxConditions) return;
		update({ ...definition, conditions: [...definition.conditions, defaultConditionForField("title")] });
	}

	function handleOpenChange(next: boolean) {
		if (!next) {
			if (savingRef.current) return;
			testRunRef.current += 1;
			testRunningRef.current = false;
			setTestRunning(false);
			setStepUpOpen(false);
			setMode("edit");
		}
		onOpenChange(next);
	}

	async function performSave(stepUpToken?: string) {
		if (savingRef.current || !mailboxId) return;
		const checked = validateRuleDefinition(definition, { isNew: !rule, ruleCount, originalConditions: rule?.conditions });
		if (!checked.ok) {
			setFormError(t(checked.key, checked.vars));
			return;
		}
		savingRef.current = true;
		setSaving(true);
		setFormError(null);
		setStepUpOpen(false);
		try {
			const payload: RuleDefinition = stepUpToken ? { ...checked.definition, stepUpToken } : checked.definition;
			const result = await saveInboxRule(rule?.id ?? null, payload);
			queryClient.invalidateQueries({ queryKey: ["routing-rules", mailboxId] });
			const id = result.id ?? result.rule?.id ?? rule?.id;
			if (rule) {
				onSaved?.({ id, definition: checked.definition, created: false });
				setMode("edit");
				onOpenChange(false);
			} else {
				setSavedRuleId(id ?? null);
				setDefinition(checked.definition);
				setMode("saved");
				onSaved?.({ id, definition: checked.definition, created: true });
			}
		} catch (error) {
			if (error instanceof ClientRequestError && error.code === "verification_failed") {
				setStepUpOpen(true);
				return;
			}
			const info = error instanceof ClientRequestError && error.code ? ruleErrorInfo(error.code) : ruleErrorInfo(undefined);
			setFormError(info.key === "rules.error.unknown" ? ruleErrorText(t, error, "rules.error.save") : t(info.key, info.vars));
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	}

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		void performSave();
	}

	async function runTest() {
		if (testRunningRef.current || savingRef.current || !mailboxId) return;
		const checked = validateRuleDefinition(definition, { isNew: !rule, ruleCount, originalConditions: rule?.conditions });
		if (!checked.ok) {
			setFormError(t(checked.key, checked.vars));
			return;
		}
		testRunningRef.current = true;
		setTestRunning(true);
		setTest(null);
		setTestError(null);
		setFormError(null);
		const runId = ++testRunRef.current;
		try {
			const result = await runRuleApplyBatches({
				input: { mailboxId, definition: { ...checked.definition, enabled: true }, scope: "all" satisfies RuleApplyScope },
				dryRun: true,
				runBatch: applyInboxRules,
				shouldStop: () => testRunRef.current !== runId || !openRef.current,
			});
			if (testRunRef.current !== runId || !openRef.current) return;
			setTest(result.summary);
		} catch (error) {
			if (testRunRef.current !== runId) return;
			setTestError(ruleErrorText(t, error, "rules.error.test"));
		} finally {
			if (testRunRef.current === runId) {
				testRunningRef.current = false;
				setTestRunning(false);
			}
		}
	}

	const actions = definition.actions;
	const hasForward = actions.forwardTo !== null;
	const hasMailType = definition.conditions.some((condition) => condition.field === "mail_type");
	const placeIsSpamTrash = isSpamOrTrash(actions.place);
	const hideOtherActions = placeIsSpamTrash || (hasForward && !actions.keepCopy);
	const placeOpen = expanded === "place";
	const labelsOpen = expanded === "labels";
	const query = folderQuery.trim().toLowerCase();
	const allSystemPlaces: Array<{ place: RulePlace; label: string; icon: typeof Inbox }> = [
		{ place: null, label: t("rules.place.inbox"), icon: Inbox },
		{ place: "archive", label: t("rules.place.archive"), icon: Archive },
		{ place: "spam", label: t("navigation.spam"), icon: ShieldAlert },
		{ place: "trash", label: t("navigation.trash"), icon: Trash2 },
	];
	const systemPlaces = allSystemPlaces.filter((item) => !query || item.label.toLowerCase().includes(query));
	const folderItems = folderPickerItems(folderRows, folderQuery);
	const selectedLabels = actions.labelIds
		.map((id) => labelRows.find((label) => label.id === id))
		.filter((label): label is RuleLabelOption => !!label);

	return (
		<>
			<Dialog open={open && mode !== "apply"} onOpenChange={handleOpenChange}>
				<DialogContent
					className="w-[min(620px,calc(100vw-32px))] outline-none"
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						const desktopPointer = typeof window !== "undefined"
							&& window.matchMedia("(min-width: 768px)").matches
							&& !window.matchMedia("(pointer: coarse)").matches;
						if (desktopPointer) requestAnimationFrame(() => nameInputRef.current?.focus());
						else (event.currentTarget as HTMLElement | null)?.focus();
					}}
				>
					{mode === "saved" ? (
						<>
							<DialogHeader>
								<DialogTitle>{t("rules.savedTitle")}</DialogTitle>
								<DialogDescription>{t("rules.savedOffer")}</DialogDescription>
							</DialogHeader>
							<div className="space-y-4">
								<p className="text-sm text-fg-secondary">{t("rules.savedOfferHint")}</p>
								<div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
									<Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
										{t("rules.applyLater")}
									</Button>
									<Button type="button" onClick={() => setMode("apply")}>
										{t("rules.applyExisting")}
									</Button>
								</div>
							</div>
						</>
					) : (
						<>
							<DialogHeader>
								<DialogTitle>{rule ? t("rules.edit") : t("rules.new")}</DialogTitle>
								<DialogDescription>{t("rules.dialogDescription")}</DialogDescription>
							</DialogHeader>
							<form onSubmit={onSubmit} className="space-y-5">
								<div className="space-y-1.5">
									<Label htmlFor={nameId}>{t("rules.nameLabel")}</Label>
									<Input
										ref={nameInputRef}
										id={nameId}
										value={definition.name ?? ""}
										maxLength={RULE_LIMITS.maxNameLength}
										placeholder={t("rules.namePlaceholder")}
										onChange={(event) => update({ ...definition, name: event.target.value || null })}
										disabled={saving}
									/>
								</div>

								<section className="space-y-3">
									<div className="flex flex-wrap items-center gap-2 text-sm text-fg">
										<h3 className="font-medium">{t("rules.whenHeading")}</h3>
										<SegmentedControl<RuleMatchMode>
											label={t("rules.matchMode")}
											size="sm"
											value={definition.match}
											onChange={(value) => update({ ...definition, match: value })}
											options={[
												{ value: "all", label: t("rules.matchAll") },
												{ value: "any", label: t("rules.matchAny") },
											]}
										/>
										<span>{t(definition.match === "any" ? "rules.matchSuffixAny" : "rules.matchSuffixAll")}</span>
									</div>
									{hasForward && <p className="text-xs leading-5 text-fg-muted">{t("rules.forwardConditionHint")}</p>}
									<div className="space-y-2">
										{definition.conditions.map((condition, index) => {
											const kind = RULE_FIELD_KINDS[condition.field];
											const forwardedOut = hasForward && FORWARD_UNSUPPORTED_FIELDS.includes(condition.field);
											const operators = RULE_FIELD_OPERATORS[condition.field] ?? [];
											const operatorList = condition.operator === "regex" && !operators.includes("regex") ? [...operators, "regex" as RuleOperator] : operators;
											const position = index + 1;
											const removable = definition.conditions.length > RULE_LIMITS.minConditions;
											const rowGridClass = removable
												? "grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(10rem,1.1fr)_minmax(8.5rem,1fr)_minmax(8rem,1.15fr)_auto] sm:items-center"
												: "grid grid-cols-1 gap-2 sm:grid-cols-[minmax(10rem,1.1fr)_minmax(8.5rem,1fr)_minmax(8rem,1.15fr)] sm:items-center";
											return (
												<div key={index} className={`${rowGridClass} max-sm:border-b max-sm:border-line max-sm:pb-3`}>
													<Select
														ref={(node) => { conditionFieldRefs.current[index] = node; }}
														containerClassName="order-1 h-10 w-full max-md:h-11"
														className="h-full"
														aria-label={`${t("rules.fieldLabel")} ${position}`}
														value={condition.field}
														onChange={(event) => {
															updateCondition(index, changeConditionField(condition, event.target.value as RuleField));
															window.setTimeout(() => conditionFieldRefs.current[index]?.focus(), 0);
														}}
														disabled={saving}
													>
														{RULE_FIELDS.map((field) => (
															<option key={field} value={field} disabled={hasForward && FORWARD_UNSUPPORTED_FIELDS.includes(field)}>
																{t(fieldLabelKey(field))}
															</option>
														))}
													</Select>
													{removable && (
														<div className="order-2 flex items-center justify-center sm:order-4 sm:col-start-4">
															<IconButton
																aria-label={t("rules.removeCondition", { index: position })}
																onClick={() => removeCondition(index)}
																disabled={saving}
																className="size-10 shrink-0 p-0 max-md:size-11"
															>
																<X className="h-4 w-4" />
															</IconButton>
														</div>
													)}
													<Select
														ref={(node) => { conditionOperatorRefs.current[index] = node; }}
														containerClassName={`h-10 w-full max-md:h-11 order-3 sm:order-2 ${removable ? "col-span-2 sm:col-span-1" : ""}`}
														className="h-full"
														aria-label={`${t("rules.matchLabel")} ${position}`}
														value={condition.operator}
														onChange={(event) => {
															updateCondition(index, changeConditionOperator(condition, event.target.value as RuleOperator));
															window.setTimeout(() => conditionOperatorRefs.current[index]?.focus(), 0);
														}}
														disabled={saving}
													>
														{operatorList.map((operator) => (
															<option key={operator} value={operator}>{t(operatorOptionLabelKey(operator))}</option>
														))}
													</Select>
													{kind === "text" && (
														<div className={`order-4 min-w-0 sm:order-3 ${removable ? "col-span-2 sm:col-span-1" : ""}`}>
															<Input
																aria-label={`${t("rules.valueLabel")} ${position}`}
																value={condition.value}
																maxLength={RULE_LIMITS.maxConditionValueLength}
																placeholder={t(TEXT_PLACEHOLDERS[condition.field] ?? "rules.valuePlaceholderOther")}
																onChange={(event) => updateCondition(index, { ...condition, value: event.target.value })}
																disabled={saving}
																className="h-10 max-md:h-11"
															/>
														</div>
													)}
													{kind === "size" && (
														<div className={`order-4 min-w-0 sm:order-3 ${removable ? "col-span-2 sm:col-span-1" : ""}`}>
															<SizeConditionInput
																key={`${index}:${condition.field}`}
																condition={condition}
																label={`${t("rules.valueLabel")} ${position}`}
																onChange={(next) => updateCondition(index, next)}
																disabled={saving}
															/>
														</div>
													)}
													{forwardedOut && (
														<p role="alert" className="order-5 col-span-full text-xs text-danger">{t("rules.error.forwardCondition")}</p>
													)}
												</div>
											);
										})}
									</div>
									<div className="flex flex-wrap items-center gap-2">
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={addCondition}
											disabled={saving || definition.conditions.length >= RULE_LIMITS.maxConditions}
										>
											<Plus className="h-4 w-4" />
											{t("rules.addCondition")}
										</Button>
										<span className="text-xs text-fg-muted">
											{t("rules.conditionsCount", { count: definition.conditions.length, max: RULE_LIMITS.maxConditions })}
										</span>
									</div>
									{definition.conditions.length >= RULE_LIMITS.maxConditions && (
										<p className="text-xs text-fg-muted">{t("rules.maxConditions", { max: RULE_LIMITS.maxConditions })}</p>
									)}
								</section>

								<section className="space-y-3">
									<h3 className="text-sm font-medium text-fg">{t("rules.then")}</h3>
									<div className="divide-y divide-line-subtle rounded-field border border-line">
										{!(hasForward && !actions.keepCopy) && (
											<>
										<Button
											ref={placeRowRef}
											type="button"
											variant="ghost"
											className="h-auto w-full justify-start gap-3 rounded-none px-3 py-2.5 text-start text-sm font-normal"
											aria-expanded={placeOpen}
											aria-controls={placePanelId}
											onClick={() => setExpanded((current) => (current === "place" ? null : "place"))}
											disabled={saving}
										>
											<FolderMove className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
											<span className="text-fg">{t("rules.placeLabel")}</span>
											<span className="ms-auto max-w-[55%] truncate text-fg-muted">{placeLabel(actions.place, folderRows, t)}</span>
											<ChevronDown className={cn("h-4 w-4 shrink-0 text-fg-muted transition-transform", placeOpen && "rotate-180")} aria-hidden="true" />
										</Button>
										{placeOpen && (
											<div id={placePanelId} className="space-y-2 px-3 pb-3 pt-1">
												<div className="relative">
													<span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-fg-muted">
														<Search size={16} aria-hidden="true" />
													</span>
													<Input
														aria-label={t("rules.place.search")}
														placeholder={t("rules.place.search")}
														value={folderQuery}
														onChange={(event) => setFolderQuery(event.target.value)}
														onKeyDown={(event) => {
															if (event.key === "Escape") {
																event.preventDefault();
																event.stopPropagation();
																setExpanded(null);
																setFolderQuery("");
																window.setTimeout(() => placeRowRef.current?.focus(), 0);
																return;
															}
															if (event.key !== "Enter") return;
															event.preventDefault();
															const first = folderItems[0];
															if (!query || !first) return;
															update(withPlace(definition, `folder:${first.id}`));
															setExpanded(null);
															setFolderQuery("");
															window.setTimeout(() => placeRowRef.current?.focus(), 0);
														}}
														className="h-10 ps-9 max-md:h-11"
														autoComplete="off"
													/>
												</div>
												{systemPlaces.length === 0 && folderItems.length === 0 ? (
													<p className="px-2 py-2 text-sm text-fg-muted">{t("rules.place.noMatches")}</p>
												) : (
													<ul role="listbox" aria-label={t("rules.place.choose")} className="max-h-60 space-y-0.5 overflow-y-auto">
														{systemPlaces.map((option) => {
															const Icon = option.icon;
															const selected = option.place === actions.place || (option.place === null && actions.place === null);
															return (
																<li key={option.place ?? "inbox"} role="presentation">
																<Button
																	type="button"
																	role="option"
																	aria-selected={selected}
																	variant="ghost"
																	className={cn("h-auto min-h-10 w-full justify-start gap-2.5 rounded-control px-2.5 py-2 text-start text-sm font-normal", selected && "bg-accent-selected text-accent-selected-fg hover:bg-accent-selected")}
																	onClick={() => {
																		update(withPlace(definition, option.place));
																		setExpanded(null);
																		setFolderQuery("");
																		window.setTimeout(() => placeRowRef.current?.focus(), 0);
																	}}
																>
																		<Icon className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
																		<span className="min-w-0 flex-1 truncate">{option.label}</span>
																		{selected && <Check className="h-4 w-4 shrink-0" aria-hidden="true" />}
																	</Button>
																</li>
															);
														})}
														{folderItems.map((folder) => {
															const place: RulePlace = `folder:${folder.id}`;
															const selected = actions.place === place;
															return (
																<li key={folder.id} role="presentation">
																	<Button
																		type="button"
																		role="option"
																		aria-selected={selected}
																		variant="ghost"
																		className={cn("h-auto min-h-10 w-full justify-start gap-2.5 rounded-control px-2.5 py-2 text-start text-sm font-normal", selected && "bg-accent-selected text-accent-selected-fg hover:bg-accent-selected")}
																		onClick={() => {
																			update(withPlace(definition, place));
																			setExpanded(null);
																			setFolderQuery("");
																			window.setTimeout(() => placeRowRef.current?.focus(), 0);
																		}}
																	>
																		{Array.from({ length: Math.max(0, folder.depth - 1) }).map((_, level) => (
																			<span key={level} aria-hidden="true" className="inline-block w-3 shrink-0" />
																		))}
																		<Folder className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
																		<span className="min-w-0 flex-1 truncate">
																			{folder.name}
																			{query && folder.parentPath && <span className="ms-2 text-xs text-fg-muted">{folder.parentPath}</span>}
																		</span>
																		{selected && <Check className="h-4 w-4 shrink-0" aria-hidden="true" />}
																	</Button>
																</li>
															);
														})}
													</ul>
												)}
												{!folderQuery.trim() && folderRows.length === 0 && <p className="px-2 text-xs text-fg-muted">{t("navigation.noFolders")}</p>}
											</div>
										)}
											</>
										)}

										{!hideOtherActions && (
											<>
												<Button
													type="button"
													variant="ghost"
													className="h-auto w-full justify-start gap-3 rounded-none px-3 py-2.5 text-start text-sm font-normal"
													aria-expanded={labelsOpen}
													aria-controls={labelsPanelId}
													onClick={() => setExpanded((current) => (current === "labels" ? null : "labels"))}
													disabled={saving}
												>
													<Tag className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
													<span className="shrink-0 text-fg">{t("rules.action.labels")}</span>
													<span className="ms-auto flex min-w-0 flex-wrap justify-end gap-1">
														{selectedLabels.length === 0 ? (
															<span className="truncate text-fg-muted">{t("rules.action.labelsNone")}</span>
														) : selectedLabels.map((label) => (
															<span key={label.id} className="inline-flex max-w-28 items-center gap-1 rounded-full bg-surface-muted px-2 py-0.5 text-xs text-fg">
																<span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} aria-hidden="true" />
																<span className="truncate">{label.name}</span>
															</span>
														))}
													</span>
													<ChevronDown className={cn("h-4 w-4 shrink-0 text-fg-muted transition-transform", labelsOpen && "rotate-180")} aria-hidden="true" />
												</Button>
												{labelsOpen && (
													<div id={labelsPanelId} className="px-3 pb-3 pt-1">
														{labelRows.length > 0 ? (
															<div role="group" aria-label={t("rules.action.labels")} className="flex flex-wrap gap-1.5">
																{labelRows.map((label) => {
																	const on = actions.labelIds.includes(label.id);
																	return (
																		<Button
																			key={label.id}
																			type="button"
																			variant="outline"
																			size="sm"
																			aria-pressed={on}
																			onClick={() => update(withLabel(definition, label.id, !on))}
																			disabled={saving}
																			className={cn("h-auto gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", on && "border-transparent bg-accent-selected text-accent-selected-fg hover:bg-accent-selected")}
																		>
																			<span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} aria-hidden="true" />
																			<span className="max-w-40 truncate">{label.name}</span>
																		</Button>
																	);
																})}
															</div>
														) : (
															<p className="text-xs text-fg-muted">{t("navigation.noLabels")}</p>
														)}
													</div>
												)}

												<label className="flex cursor-pointer items-center gap-3 px-3 py-2.5">
													<MailOpen className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
													<span className="min-w-0 flex-1 text-sm text-fg">{t("common.markRead")}</span>
													<Switch
														size="sm"
														checked={actions.markRead}
														onCheckedChange={(checked) => update({ ...definition, actions: { ...actions, markRead: checked } })}
														disabled={saving}
														aria-label={t("common.markRead")}
													/>
												</label>
												<label className="flex cursor-pointer items-center gap-3 px-3 py-2.5">
													<Star className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
													<span className="min-w-0 flex-1 text-sm text-fg">{t("rules.action.starRow")}</span>
													<Switch
														size="sm"
														checked={actions.star}
														onCheckedChange={(checked) => update({ ...definition, actions: { ...actions, star: checked } })}
														disabled={saving}
														aria-label={t("rules.action.starRow")}
													/>
												</label>
											</>
										)}

										<label className="flex cursor-pointer items-center gap-3 px-3 py-2.5">
											<Forward className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
											<span className="min-w-0 flex-1 text-sm text-fg">{t("rules.action.forwardRow")}</span>
											{hasForward && actions.forwardTo && <span className="max-w-[45%] truncate text-xs text-fg-muted">{actions.forwardTo}</span>}
											<Switch
												size="sm"
												checked={hasForward}
												onCheckedChange={(checked) => update(withForward(definition, { forwardTo: checked ? "" : null, ...(checked ? {} : { keepCopy: false }) }))}
												disabled={saving}
												aria-label={t("rules.action.forwardRow")}
											/>
										</label>
										{hasForward && (
											<div className="space-y-3 px-3 pb-3 pt-1">
												<div className="space-y-1.5">
													<Label htmlFor={forwardId}>{t("rules.forwardAddress")}</Label>
													<Input
														id={forwardId}
														type="email"
														autoComplete="email"
														value={actions.forwardTo ?? ""}
														placeholder={t("rules.valuePlaceholderForward")}
														onChange={(event) => update(withForward(definition, { forwardTo: event.target.value }))}
														disabled={saving}
													/>
												</div>
												<label className="flex items-start gap-2 text-sm text-fg">
													<Checkbox
														checked={actions.keepCopy || hasMailType}
														disabled={saving || hasMailType}
														onChange={(event) => update(withForward(definition, { keepCopy: event.target.checked }))}
													/>
													<span>{t("rules.forwardKeepCopy")}</span>
												</label>
												{hasMailType && <p className="text-xs leading-5 text-fg-muted">{t("rules.mailTypeKeepCopyHint")}</p>}
												{!actions.keepCopy && !hasMailType && <p className="text-xs leading-5 text-fg-muted">{t("rules.forwardCopyHint")}</p>}
												<p className="text-xs leading-5 text-fg-muted">{t("rules.forwardHint")}</p>
											</div>
										)}

										{placeIsSpamTrash && (
											<p className="px-3 pb-3 pt-1 text-xs leading-5 text-fg-muted">{t("rules.spamTrashNote")}</p>
										)}

										{!placeIsSpamTrash && (
											<label className="flex cursor-pointer items-center gap-3 px-3 py-2.5">
												<Repeat2 className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
												<span className="min-w-0 flex-1">
													<span className="block text-sm text-fg">{t("rules.action.continueRow")}</span>
													{definition.continueRules && <span className="block text-xs text-fg-muted">{t("rules.continueHint")}</span>}
												</span>
												<Switch
													size="sm"
													checked={definition.continueRules}
													onCheckedChange={(checked) => update({ ...definition, continueRules: checked })}
													disabled={saving}
													aria-label={t("rules.action.continueRow")}
												/>
											</label>
										)}
									</div>
								</section>

								{(test || testError) && (
									<div ref={testResultRef} className="space-y-2 scroll-mb-32 scroll-mt-16">
										{test && (
											<div className="space-y-2 rounded-field border border-line bg-surface-subtle p-3" aria-live="polite">
												<p className="text-sm text-fg-secondary">{t("rules.testSummary", { matched: test.matched, checked: test.checked })}</p>
												{test.matched === 0 && <p className="text-sm text-fg-muted">{t("rules.testNone")}</p>}
												{test.forwardsSkipped && <p className="text-sm text-fg-muted">{t("rules.forwardSkipped")}</p>}
												{test.samples.length > 0 && (
													<div className="space-y-1.5">
														<h4 className="text-xs font-medium text-fg-muted">{t("rules.testSampleTitle")}</h4>
														<RuleSampleList samples={test.samples} folders={folderRows} labels={labelRows} className="bg-surface" />
													</div>
												)}
											</div>
										)}
										{testError && <Alert tone="danger" role="alert">{testError}</Alert>}
									</div>
								)}
								{formError && <div ref={formErrorRef} className="scroll-mb-24"><Alert tone="danger" role="alert">{formError}</Alert></div>}

								{/* The panel's own padding lies below a sticky row; `after` covers it so no content shows there. */}
								<div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] after:absolute after:inset-x-0 after:top-full after:h-6 after:bg-surface">
									<Button type="button" variant="outline" onClick={() => void runTest()} disabled={!mailboxId || saving || testRunning}>
										<Play className="h-4 w-4 max-sm:hidden" />
										{testRunning ? t("rules.testing") : t("rules.test")}
									</Button>
									<div className="flex gap-2">
										<Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={saving}>
											{t("common.cancel")}
										</Button>
										<Button type="submit" disabled={!mailboxId || saving}>
											{saving ? t("common.saving") : rule ? t("rules.saveChanges") : t("rules.create")}
										</Button>
									</div>
								</div>
							</form>
						</>
					)}
				</DialogContent>
			</Dialog>
			<InboxRuleApplyDialog
				open={open && mode === "apply"}
				onOpenChange={(next) => {
					if (!next) {
						setMode("edit");
						onOpenChange(false);
					}
				}}
				mailboxId={mailboxId}
				ruleIds={savedRuleId ? [savedRuleId] : rule ? [rule.id] : undefined}
				title={t("rules.applyTitle")}
			/>
			<StepUpDialog
				open={stepUpOpen}
				hasPassword={securityStatus?.passwordSet ?? true}
				hasPasskey={(securityStatus?.passkeys.length ?? 0) > 0}
				requireSecondFactor={securityStatus?.requireSecondFactor ?? false}
				totpEnabled={securityStatus?.totpEnabled ?? false}
				action="routing.forward"
				onOpenChange={setStepUpOpen}
				onAuthorized={(token) => performSave(token)}
			/>
		</>
	);
}
