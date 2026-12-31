"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Field, Label, ProgressBar, Select, Spinner } from "@/design-system";
import { useLanguage } from "@/components/language-provider";
import { dispatchMessagesChanged } from "@/lib/messages/change-events";
import { ruleErrorText, applyProgressPercent, emptyApplySummary, folderPickerItems, runRuleApplyBatches, undoRuleApplyBatches, type RuleApplyScope, type RuleApplySummary } from "./inbox-rules-ui";
import { fetchRuleFolders, fetchRuleLabels, applyInboxRules, undoRuleApplyToken } from "./inbox-rules-utils";
import { RuleSampleList } from "./inbox-rule-samples";

type ApplyStep = "scope" | "preview" | "apply" | "result";

export type InboxRuleApplyDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	mailboxId?: string;
	/** The rules to apply; empty or missing applies every enabled rule of the mailbox. */
	ruleIds?: string[];
	title?: string;
};

/** Scope, preview, progress with stop, result and undo for applying rules to stored mail. */
export function InboxRuleApplyDialog({ open, onOpenChange, mailboxId, ruleIds, title }: InboxRuleApplyDialogProps) {
	const { t } = useLanguage();
	const scopeId = useId();
	const [step, setStep] = useState<ApplyStep>("scope");
	const [scope, setScope] = useState<RuleApplyScope>("inbox");
	const [previewing, setPreviewing] = useState(false);
	const [preview, setPreview] = useState<RuleApplySummary | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [applying, setApplying] = useState(false);
	const [stopRequested, setStopRequested] = useState(false);
	const [applySummary, setApplySummary] = useState<RuleApplySummary>(emptyApplySummary);
	const [applyError, setApplyError] = useState<string | null>(null);
	const [stopped, setStopped] = useState(false);
	const [undoing, setUndoing] = useState(false);
	const [undone, setUndone] = useState(false);
	const [restored, setRestored] = useState(0);
	const [undoError, setUndoError] = useState<string | null>(null);
	const runIdRef = useRef(0);
	const stopRef = useRef(false);
	const previewingRef = useRef(false);
	const applyingRef = useRef(false);
	const undoingRef = useRef(false);
	const scopeRef = useRef<HTMLButtonElement | null>(null);
	const summaryRef = useRef<RuleApplySummary>(emptyApplySummary());
	const ruleIdsKey = (ruleIds ?? []).join("\u0000");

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
	const folderRows = folders.data?.folders ?? [];
	const labelRows = labels.data?.labels ?? [];

	useEffect(() => () => {
		runIdRef.current += 1;
		stopRef.current = true;
		previewingRef.current = false;
		applyingRef.current = false;
	}, []);

	useEffect(() => {
		if (!open || step !== "scope") return;
		if (typeof window === "undefined") return;
		if (!window.matchMedia("(min-width: 768px)").matches || window.matchMedia("(pointer: coarse)").matches) return;
		const frame = requestAnimationFrame(() => scopeRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [open, step]);

	useEffect(() => {
		if (!open) return;
		runIdRef.current += 1;
		stopRef.current = false;
		previewingRef.current = false;
		applyingRef.current = false;
		undoingRef.current = false;
		summaryRef.current = emptyApplySummary();
		setStep("scope");
		setScope("inbox");
		setPreviewing(false);
		setPreview(null);
		setPreviewError(null);
		setApplying(false);
		setStopRequested(false);
		setApplySummary(emptyApplySummary());
		setApplyError(null);
		setStopped(false);
		setUndoing(false);
		setUndone(false);
		setRestored(0);
		setUndoError(null);
	}, [open, mailboxId, ruleIdsKey]);

	function close() {
		runIdRef.current += 1;
		stopRef.current = true;
		previewingRef.current = false;
		applyingRef.current = false;
		onOpenChange(false);
	}

	function handleOpenChange(next: boolean) {
		if (next) {
			onOpenChange(true);
			return;
		}
		// Let the batch in flight finish so its undo token is kept; Stop asks to end after it.
		if (applyingRef.current) {
			stopRef.current = true;
			setStopRequested(true);
			return;
		}
		close();
	}

	const inputBase = {
		mailboxId: mailboxId ?? "",
		...(ruleIds && ruleIds.length > 0 ? { ruleIds } : {}),
		scope,
	};

	async function startPreview() {
		if (!mailboxId || previewingRef.current) return;
		previewingRef.current = true;
		stopRef.current = false;
		setPreviewing(true);
		setPreviewError(null);
		setPreview(null);
		const runId = runIdRef.current;
		try {
			const result = await runRuleApplyBatches({
				input: inputBase,
				dryRun: true,
				runBatch: applyInboxRules,
				shouldStop: () => stopRef.current || runIdRef.current !== runId,
			});
			if (runIdRef.current !== runId) return;
			if (!result.stopped) {
				setPreview(result.summary);
				setStep("preview");
			}
		} catch (error) {
			if (runIdRef.current !== runId) return;
			setPreviewError(ruleErrorText(t, error, "rules.error.apply"));
		} finally {
			if (runIdRef.current === runId) {
				previewingRef.current = false;
				setPreviewing(false);
				setStopRequested(false);
			}
		}
	}

	async function startApply() {
		if (!mailboxId || !preview || applyingRef.current) return;
		applyingRef.current = true;
		stopRef.current = false;
		setApplying(true);
		setStopRequested(false);
		setApplyError(null);
		setStopped(false);
		setUndone(false);
		setRestored(0);
		setUndoError(null);
		const initial = emptyApplySummary();
		summaryRef.current = initial;
		setApplySummary(initial);
		setStep("apply");
		const runId = runIdRef.current;
		try {
			const result = await runRuleApplyBatches({
				input: inputBase,
				dryRun: false,
				runBatch: applyInboxRules,
				shouldStop: () => stopRef.current || runIdRef.current !== runId,
				onProgress: (summary) => {
					summaryRef.current = summary;
					setApplySummary(summary);
				},
			});
			if (runIdRef.current !== runId) return;
			setStopped(result.stopped);
			summaryRef.current = result.summary;
			setApplySummary(result.summary);
			setStep("result");
			if (result.summary.undoTokens.length > 0 || result.summary.changed > 0) dispatchMessagesChanged();
		} catch (error) {
			if (runIdRef.current !== runId) return;
			setApplyError(ruleErrorText(t, error, "rules.error.apply"));
			setStep("result");
			if (summaryRef.current.undoTokens.length > 0 || summaryRef.current.changed > 0) dispatchMessagesChanged();
		} finally {
			applyingRef.current = false;
			if (runIdRef.current === runId) {
				setApplying(false);
				setStopRequested(false);
			}
		}
	}

	async function undoApply() {
		const tokens = applySummary.undoTokens;
		if (tokens.length === 0 || undoingRef.current) return;
		undoingRef.current = true;
		setUndoing(true);
		setUndoError(null);
		try {
			const result = await undoRuleApplyBatches(tokens, undoRuleApplyToken);
			setRestored((current) => current + result.restored);
			setApplySummary((current) => ({ ...current, undoTokens: result.failedTokens }));
			if (result.failed > 0) {
				setUndoError(t(result.restored > 0 || result.skipped > 0 ? "rules.error.undoPartial" : "rules.error.undo"));
				setUndone(false);
			} else {
				setUndone(true);
			}
			if (result.restored > 0 || result.skipped > 0) dispatchMessagesChanged();
		} catch {
			setUndoError(t("rules.error.undo"));
		} finally {
			undoingRef.current = false;
			setUndoing(false);
		}
	}

	const scopeValue = scope;
	const folderOptions = folderPickerItems(folderRows, "");
	const titleText = title ?? t(ruleIds && ruleIds.length > 0 ? "rules.applyTitle" : "rules.applyAllTitle");

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent className="sm:max-w-[560px]">
				<DialogHeader>
					<DialogTitle>{titleText}</DialogTitle>
					<DialogDescription>{t("rules.applyDescription")}</DialogDescription>
				</DialogHeader>

				{step === "scope" && (
					<div className="space-y-4">
						<Field label={t("rules.applyScope")} htmlFor={scopeId}>
							<Select
								ref={scopeRef}
								id={scopeId}
								containerClassName="h-10 w-full max-md:h-11"
								className="h-full"
								value={scopeValue}
								onChange={(event) => {
									setScope(event.target.value as RuleApplyScope);
									setPreview(null);
									setPreviewError(null);
									window.setTimeout(() => scopeRef.current?.focus(), 0);
								}}
								disabled={previewing}
							>
								<option value="inbox">{t("rules.scope.inbox")}</option>
								<option value="archive">{t("rules.scope.archive")}</option>
								<option value="all">{t("rules.scope.all")}</option>
								{folderOptions.map((folder) => (
									<option key={folder.id} value={`folder:${folder.id}`}>{folder.path}</option>
								))}
							</Select>
						</Field>
						{previewError && <Alert tone="danger" role="alert">{previewError}</Alert>}
						{previewing && (
							<div className="flex items-center justify-between gap-3 rounded-field border border-line bg-surface-subtle px-3 py-2.5 text-sm text-fg-secondary" role="status" aria-live="polite">
								<span className="flex min-w-0 items-center gap-2">
									<Spinner />
									<span className="truncate">{t("rules.applyPreviewing")}</span>
								</span>
								<Button
									type="button"
									variant="outline"
									size="sm"
									onClick={() => {
										stopRef.current = true;
										setStopRequested(true);
									}}
									disabled={stopRequested}
								>
									{stopRequested ? t("rules.applyStopping") : t("rules.applyStop")}
								</Button>
							</div>
						)}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={close} disabled={previewing}>
								{t("common.cancel")}
							</Button>
							<Button type="button" onClick={() => void startPreview()} disabled={!mailboxId || previewing}>
								{previewing ? t("rules.applyPreviewing") : t("rules.applyPreview")}
							</Button>
						</div>
					</div>
				)}

				{step === "preview" && preview && (
					<div className="space-y-4">
						<div className="space-y-1 text-sm">
							<p className="font-medium text-fg">{t("rules.applyCounts", { checked: preview.checked, matched: preview.matched })}</p>
							{preview.matched > 0 && <p className="text-fg-secondary">{t("rules.applyChanges", { changed: preview.changed })}</p>}
							{preview.forwardsSkipped && <p className="text-fg-muted">{t("rules.forwardSkipped")}</p>}
							{preview.matched === 0 && <p className="text-fg-muted">{t("rules.testNone")}</p>}
							{preview.matched > 0 && preview.changed === 0 && <p className="text-fg-muted">{t("rules.applyNothing")}</p>}
						</div>
						{preview.samples.length > 0 && (
							<div className="space-y-2">
								<h3 className="text-sm font-medium text-fg">{t("rules.testSampleTitle")}</h3>
								<RuleSampleList samples={preview.samples} folders={folderRows} labels={labelRows} />
							</div>
						)}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={() => { setStep("scope"); setPreview(null); }}>
								{t("common.back")}
							</Button>
							<Button type="button" onClick={() => void startApply()} disabled={!mailboxId || preview.matched === 0 || preview.changed === 0}>
								{t("rules.applyStart")}
							</Button>
						</div>
					</div>
				)}

				{step === "apply" && (
					<div className="space-y-4" aria-live="polite">
						<div className="flex items-center gap-2 text-sm text-fg-secondary" role="status">
							<Spinner />
							<span>{t("rules.applyRunning", { checked: applySummary.checked, changed: applySummary.changed })}</span>
						</div>
						<ProgressBar value={applyProgressPercent(applySummary.checked, preview?.checked ?? 0)} aria-label={t("rules.applyTitle")} />
						{preview && preview.checked > 0 && (
							<p className="text-xs text-fg-muted">{t("rules.applyProgress", { checked: applySummary.checked, total: preview.checked })}</p>
						)}
						<div className="flex justify-end">
							<Button
								type="button"
								variant="outline"
								onClick={() => {
									stopRef.current = true;
									setStopRequested(true);
								}}
								disabled={stopRequested}
							>
								{stopRequested ? t("rules.applyStopping") : t("rules.applyStop")}
							</Button>
						</div>
					</div>
				)}

				{step === "result" && (
					<div className="space-y-4">
						{applyError ? (
							<Alert tone="danger" role="alert">{applyError}</Alert>
						) : (
							<p className="text-sm font-medium text-fg" role="status">
								{t(stopped ? "rules.applyStopped" : "rules.applyDone", { changed: applySummary.changed })}
							</p>
						)}
						<p className="text-sm text-fg-secondary">{t("rules.applyCounts", { checked: applySummary.checked, matched: applySummary.matched })}</p>
						{applySummary.forwardsSkipped && <p className="text-sm text-fg-muted">{t("rules.forwardSkipped")}</p>}
						{undone && (
							<Alert tone="success" role="status">
								{t("rules.applyUndone", { restored })}
							</Alert>
						)}
						{undoError && <Alert tone="danger" role="alert">{undoError}</Alert>}
						{applySummary.undoTokens.length > 0 && !undone && (
							<p className="text-xs text-fg-muted">{t("rules.applyUndoExpiry")}</p>
						)}
						<div className="flex justify-end gap-2">
							{applySummary.undoTokens.length > 0 && !undone && (
								<Button type="button" variant="outline" onClick={() => void undoApply()} disabled={undoing}>
									{undoing ? t("rules.applyUndoing") : t("rules.applyUndo")}
								</Button>
							)}
							<Button type="button" onClick={close} disabled={undone && undoing}>
								{t("common.done")}
							</Button>
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
