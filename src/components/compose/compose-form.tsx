"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import { AlertCircle, BellRing, ChevronUp, FileText, Link2, Loader2, Maximize2, Minimize2, Minus, Paperclip, Pencil, Trash2, X } from "@/components/icons";
import { useRouter } from "next/navigation";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Tooltip } from "@/components/ui/tooltip";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useMailboxSenderOptions } from "@/components/use-mailbox-sender-options";
import { authFetch, AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { formatEmailAddress, getEmailAddress } from "@/lib/email/address";
import { clearMessageDetailCache } from "@/lib/messages/detail-cache";
import { useCompose } from "@/components/compose/compose-context";
import { cn } from "@/lib/utils";
import { SendReview } from "@/components/agent/send-review";
import type { ReviewSnapshot } from "@/components/agent/send-review-types";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { useSheetViewport } from "./use-sheet-viewport";
import { ComposePluginToolbar } from "@/plugins/compose-toolbar";
import type { ComposePluginOptions } from "@/plugins/types";
import { FollowUpMenu } from "@/components/follow-ups/follow-up-menu";
import { followUpOptionKey } from "@/components/follow-ups/follow-up-client-utils";
import { formatScheduledSendTime } from "@/components/messages/scheduled-send-utils";
import { buildSendFormData, fetchDraft, formatAttachmentSize } from "./utils";
import { uploadDraftAttachmentFiles } from "./attachment-upload";
import { sniffMimeType } from "./file-type-utils";
import { planAttachmentDelivery } from "@/lib/email/attachment-limits";
import { prepareUpload } from "@/lib/uploads/client";
import { RecipientInput } from "./recipient-input";
import { RichTextEditor } from "./rich-text-editor";
import { ScheduleSendMenu } from "./schedule-send-menu";
import { isPastSchedule } from "./schedule-send-utils";
import { DELIVERY_WAIT_MS, SCHEDULED_NOTICE_MS, SENT_NOTICE_MS, resolveSendNotice, splitSendTemplate } from "./send-notice-utils";
import type { SendNoticeParts, SendResult } from "./send-notice-utils";
import {
	applyMailboxSignatureHtml,
	hasMeaningfulHtml,
	htmlToPlainText,
	joinQuotedHtml,
	splitQuotedHtml,
	textToHtml,
} from "./rich-text-utils";
import { headerToRecipients, isValidRecipient, mergeRecipients, recipientsToHeader } from "./recipient-utils";
import type { ComposeAttachment, ComposeStoredAttachment, ComposeThreading, ComposeDraft, ComposePreparedDraft } from "./types";
import type { ComposeAttachmentPolicy } from "./attachment-policy-types";

type Toast = { type: "success" | "error"; message: string } | null;

export function ComposeForm({
	mode = "page",
	draftIdToLoad,
	prepared,
	initialTo,
	onClose,
}: {
	mode?: "page" | "popup";
	draftIdToLoad?: string | null;
	/** A reply or forward whose draft is still being saved. */
	prepared?: ComposePreparedDraft | null;
	/** Recipients a fresh composer starts with, e.g. from the Contacts page. */
	initialTo?: string[] | null;
	onClose?: () => void;
}) {
	const { t } = useLanguage();
	const router = useRouter();
	const { showNotice, openDraftComposer, isCurrentNotice } = useCompose();
	const { selectedMailbox: activeMailbox, setSelectedMailbox, mailboxes: mailboxOptions } = useSelectedMailbox();
	const senderMailboxes = useMailboxSenderOptions(mailboxOptions, mailboxOptions.length > 0);
	// A read-only shared mailbox cannot send: write from a mailbox that can.
	const mailboxes = useMemo(() => senderMailboxes.filter((mailbox) => mailbox.permission !== "read_only"), [senderMailboxes]);
	// With all inboxes shown there is no active one: write from the primary inbox.
	const selectedMailbox = mailboxes.find((mailbox) => mailbox.id === activeMailbox?.id) ?? mailboxes.find((mailbox) => mailbox.isPrimary) ?? mailboxes[0] ?? null;
	const [draftId, setDraftId] = useState<string | null>(null);
	const [saveFailed, setSaveFailed] = useState(false);
	const [agentRevision, setAgentRevision] = useState<number | null>(null);
	const [agentReview, setAgentReview] = useState<{ approvalId: string; snapshot: ReviewSnapshot } | null>(null);
	// Recipients handed in by the caller (Contacts "Send email", etc.) seed a fresh composer.
	const [to, setTo] = useState<string[]>(() => (draftIdToLoad ? [] : mergeRecipients([], initialTo ?? [])));
	const [cc, setCc] = useState<string[]>([]);
	const [bcc, setBcc] = useState<string[]>([]);
	const [showCc, setShowCc] = useState(false);
	const [showBcc, setShowBcc] = useState(false);
	const [threading, setThreading] = useState<ComposeThreading | null>(null);
	const [subject, setSubject] = useState("");
	// A reply or forward shows its subject as the title, with the field hidden until asked for. Decided when the
	// draft loads, so typing "Fwd:" into a new email never hides the field.
	const [titleKind, setTitleKind] = useState<"reply" | "forward" | null>(null);
	const [editingSubject, setEditingSubject] = useState(false);
	// The body is HTML; quoted/forwarded content is kept aside and folded.
	const [html, setHtml] = useState("");
	const [quotedHtml, setQuotedHtml] = useState<string | null>(null);
	const [attachments, setAttachments] = useState<ComposeAttachment[]>([]);
	// Attachments the draft already holds server-side (a forwarded message's files).
	const [storedAttachments, setStoredAttachments] = useState<ComposeStoredAttachment[]>([]);
	const [attachmentPolicy, setAttachmentPolicy] = useState<ComposeAttachmentPolicy>({ maxMb: 100, multipartThresholdBytes: 1024 * 1024, mimeBudgetBytes: 14_936_000 });
	const [draggingFiles, setDraggingFiles] = useState(false);
	const [modalMode, setModalMode] = useState(false);
	const [minimized, setMinimized] = useState(false);
	const [toast, setToast] = useState<Toast>(null);
	const [loading, setLoading] = useState(false);
	const [loadingDraft, setLoadingDraft] = useState(false);
	const [deletingDraft, setDeletingDraft] = useState(false);
	const [scheduledAt, setScheduledAt] = useState<Date | null>(null);
	const [pluginOptions, setPluginOptions] = useState<ComposePluginOptions>({});
	const [followUpDays, setFollowUpDays] = useState<number | null>(null);
	const [loadedDraftMailboxId, setLoadedDraftMailboxId] = useState<string | null>(null);
	const [loadedDraftFrom, setLoadedDraftFrom] = useState<string | null>(null);
	const [selectedFrom, setSelectedFrom] = useState("");
	const formRef = useRef<HTMLFormElement>(null);
	useSheetViewport(formRef, mode === "popup");
	const isPhone = useIsMobile();
	const phoneSheet = mode === "popup" && isPhone;
	const [closing, setClosing] = useState(false);
	const dragStart = useRef<number | null>(null);
	const [dragY, setDragY] = useState(0);
	const noticeActionInFlight = useRef(false);

	// Phones: slide the sheet away and let the page behind grow back before unmounting.
	function dismiss() {
		if (!onClose) return;
		if (!phoneSheet || closing) { onClose(); return; }
		setClosing(true);
		window.setTimeout(onClose, 260);
	}

	const sheetDrag = phoneSheet ? {
		onTouchStart: (event: React.TouchEvent) => { dragStart.current = event.touches[0].clientY; },
		onTouchMove: (event: React.TouchEvent) => {
			if (dragStart.current !== null) setDragY(Math.max(0, event.touches[0].clientY - dragStart.current));
		},
		onTouchEnd: () => {
			dragStart.current = null;
			if (dragY > 110) dismiss();
			setDragY(0);
		},
	} : {};
	const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingSave = useRef<(() => Promise<void>) | null>(null);
	const draftGeneration = useRef(0);
	const draftIdRef = useRef<string | null>(null);
	const agentRevisionRef = useRef(agentRevision);
	useEffect(() => {
		agentRevisionRef.current = agentRevision;
	}, [agentRevision]);
	// A pending human send review owns this snapshot. Autosaving after creating
	// an approval increments its revision and makes confirmation impossible.
	const reviewInProgressRef = useRef(false);
	const saveQueue = useRef<Promise<void>>(Promise.resolve());
	const uploadedFiles = useRef(new WeakSet<File>());
	/** Upload progress (0 to 100) by attachment id, present only while that file is uploading. */
	/** Why an attachment did not upload, by attachment id. */
	const [uploadErrors, setUploadErrors] = useState<Record<string, string>>({});
	/** What each pending file really is, read from its first bytes, by attachment id. */
	const [detectedTypes, setDetectedTypes] = useState<Record<string, string>>({});
	const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
	const rejectedFiles = useRef(new WeakSet<File>());
	const attachmentInput = useRef<HTMLInputElement | null>(null);
	const fileDragDepth = useRef(0);
	const previousSignature = useRef("");

	useEffect(() => {
		if (!activeMailbox && mailboxes.length === 1) setSelectedMailbox(mailboxes[0]);
	}, [mailboxes, activeMailbox, setSelectedMailbox]);

	useEffect(() => {
		let active = true;
		void authFetch("/api/attachment-policy", { cache: "no-store" }).then(async (response) => {
			if (response.ok && active) setAttachmentPolicy((await response.json()) as ComposeAttachmentPolicy);
		}).catch(() => {});
		return () => { active = false; };
	}, []);

	const senderAddresses = useMemo(() => {
		if (!selectedMailbox) return [];
		return selectedMailbox.senderAddresses?.length
			? selectedMailbox.senderAddresses
			: [`${selectedMailbox.localPart}@${selectedMailbox.hostname}`];
	}, [selectedMailbox]);
	const senderOptions = useMemo(
		() => mailboxes.flatMap((mailbox) => {
			const addresses = mailbox.senderAddresses?.length
				? mailbox.senderAddresses
				: [`${mailbox.localPart}@${mailbox.hostname}`];
			return addresses.map((address) => ({ mailbox, address }));
		}),
		[mailboxes],
	);
	// Keep the sender on an address the mailbox can send as. A loaded draft's
	// sender wins whenever it or the mailbox's addresses change.
	const [prevSenderSync, setPrevSenderSync] = useState({ loadedDraftFrom, senderAddresses });
	let nextFrom = selectedFrom;
	if (loadedDraftFrom !== prevSenderSync.loadedDraftFrom || senderAddresses !== prevSenderSync.senderAddresses) {
		setPrevSenderSync({ loadedDraftFrom, senderAddresses });
		if (loadedDraftFrom && senderAddresses.includes(loadedDraftFrom)) nextFrom = loadedDraftFrom;
	}
	if (!senderAddresses.length) nextFrom = "";
	else if (!senderAddresses.includes(nextFrom)) nextFrom = senderAddresses[0];
	if (nextFrom !== selectedFrom) setSelectedFrom(nextFrom);
	const fromAddr = selectedMailbox && selectedFrom
		? formatEmailAddress(selectedFrom, selectedMailbox.displayName)
		: "";

	useEffect(() => {
		if (!toast) return;
		const timer = setTimeout(() => setToast(null), 3200);
		return () => clearTimeout(timer);
	}, [toast]);

	/** Fills the form from a draft, saved or about to be. */
	function applyDraft(draft: ComposeDraft) {
		setAgentRevision(draft.agent?.revision ?? null);
		setScheduledAt(draft.agent?.scheduledAt ? new Date(draft.agent.scheduledAt) : null);
		setTo(headerToRecipients(draft.toAddr));
		const draftCc = headerToRecipients(draft.ccAddr);
		const draftBcc = headerToRecipients(draft.bccAddr);
		setCc(draftCc);
		setBcc(draftBcc);
		setShowCc(draftCc.length > 0);
		setShowBcc(draftBcc.length > 0);
		setThreading(
			draft.inReplyTo || draft.threadId
				? {
					inReplyTo: draft.inReplyTo ?? null,
					references: draft.references ?? null,
					threadId: draft.threadId ?? null,
				}
				: null,
		);
		setSubject(draft.subject ?? "");
		setTitleKind(draft.inReplyTo ? "reply" : /^fwd?:/i.test(draft.subject ?? "") ? "forward" : null);
		setEditingSubject(false);
		const stored = splitQuotedHtml(draft.htmlBody || textToHtml(draft.textBody));
		setHtml(stored.body);
		setQuotedHtml(stored.quoted);
		setStoredAttachments(draft.attachments?.filter((item) => item.disposition === "attachment") ?? []);
		setLoadedDraftMailboxId(draft.mailboxId);
		setLoadedDraftFrom(getEmailAddress(draft.fromAddr).toLowerCase());
	}

	useEffect(() => {
		if (!draftIdToLoad) return;

		let cancelled = false;
		// eslint-disable-next-line react-hooks/set-state-in-effect -- flags the fetch below as in flight; the signature and autosave effects rely on it flipping after the first commit.
		setLoadingDraft(true);
		fetchDraft(draftIdToLoad)
			.then((draft) => {
				if (cancelled) return;

				draftIdRef.current = draft.id;
				setDraftId(draft.id);
				applyDraft(draft);
			})
			.catch((err) => {
				if (cancelled) return;
				const message = err instanceof Error ? err.message : t("compose.error.loadDraft");
				setToast({ type: "error", message });
			})
			.finally(() => {
				if (!cancelled) setLoadingDraft(false);
			});

		return () => {
			cancelled = true;
		};
	}, [draftIdToLoad]);

	useEffect(() => {
		if (!prepared) return;
		let cancelled = false;
		// eslint-disable-next-line react-hooks/set-state-in-effect -- the same fill a loaded draft gets, without the wait.
		applyDraft(prepared.draft);
		prepared.created
			.then(async (id) => {
				// Set even after unmount: the last save on close must update this draft, not make another.
				draftIdRef.current = id;
				if (cancelled) return;
				setDraftId(id);
				if (!prepared.needsServerDraft) return;
				const saved = await fetchDraft(id);
				if (cancelled) return;
				const copied = saved.attachments?.filter((item) => item.disposition === "attachment") ?? [];
				setStoredAttachments((current) => [...copied, ...current.filter((item) => !copied.some((other) => other.id === item.id))]);
			})
			.catch((err) => {
				if (!cancelled) setToast({ type: "error", message: err instanceof Error ? err.message : t("compose.error.loadDraft") });
			});
		return () => {
			cancelled = true;
		};
	}, [prepared]);

	useEffect(() => {
		if (!loadedDraftMailboxId) return;
		if (selectedMailbox?.id === loadedDraftMailboxId) return;

		const draftMailbox = mailboxes.find((mailbox) => mailbox.id === loadedDraftMailboxId);
		if (draftMailbox) setSelectedMailbox(draftMailbox);
	}, [loadedDraftMailboxId, mailboxes, selectedMailbox?.id, setSelectedMailbox]);

	useEffect(() => {
		if (loadingDraft) return;
		const nextSignature = selectedMailbox?.signature ?? "";
		setHtml((current) => applyMailboxSignatureHtml(current, previousSignature.current, nextSignature));
		previousSignature.current = nextSignature;
	}, [loadingDraft, selectedMailbox?.id, selectedMailbox?.signature]);

	useEffect(() => () => {
		void pendingSave.current?.();
	}, []);

	// The signed-in account changed under this form: nothing typed here may be saved as the new one.
	useEffect(() => {
		function dropUnsavedWork() {
			draftGeneration.current += 1;
			pendingSave.current = null;
			if (saveTimer.current) clearTimeout(saveTimer.current);
		}
		window.addEventListener(AUTH_SESSION_CHANGED_EVENT, dropUnsavedWork);
		return () => window.removeEventListener(AUTH_SESSION_CHANGED_EVENT, dropUnsavedWork);
	}, []);

	async function uploadAttachmentsToDraft(targetDraftId: string, files: ComposeAttachment[]) {
		const pending = files.filter((attachment) => !uploadedFiles.current.has(attachment.file) && !rejectedFiles.current.has(attachment.file));
		setUploadErrors((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !pending.some((attachment) => attachment.id === id))));
		try {
			for (const attachment of pending) {
				setUploadProgress((current) => ({ ...current, [attachment.id]: 0 }));
				// The stored type is what the file really is, not what its name claims.
				const detected = detectedTypes[attachment.id] ?? await sniffMimeType(attachment.file);
				const upload = detected === attachment.file.type ? attachment.file : new File([attachment.file], attachment.file.name, { type: detected });
				const stored = await uploadDraftAttachmentFiles(targetDraftId, [upload], attachmentPolicy.multipartThresholdBytes, (_file, percent) => setUploadProgress((current) => ({ ...current, [attachment.id]: percent })));
				uploadedFiles.current.add(attachment.file);
				setStoredAttachments((current) => [...current, ...stored]);
				setAttachments((current) => current.filter((item) => item.file !== attachment.file));
				setUploadProgress(({ [attachment.id]: _done, ...rest }) => rest);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : t("compose.error.draftAttachments");
			setUploadErrors((current) => ({ ...current, ...Object.fromEntries(pending.filter((attachment) => !uploadedFiles.current.has(attachment.file)).map((attachment) => [attachment.id, message])) }));
			setUploadProgress((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !pending.some((attachment) => attachment.id === id))));
			for (const attachment of pending) {
				if (!uploadedFiles.current.has(attachment.file)) rejectedFiles.current.add(attachment.file);
			}
			throw error;
		}
	}

	useEffect(() => {
		pendingSave.current = null;
		const bodyContent = htmlToPlainText(html).trim();
		// Compare text with text: an HTML signature is stored as markup.
		const signatureContent = htmlToPlainText(applyMailboxSignatureHtml("", "", selectedMailbox?.signature)).trim();
		const signatureOnly = bodyContent === signatureContent;
		const hasContent =
			to.length > 0 || cc.length > 0 || bcc.length > 0 || subject.trim() || quotedHtml || attachments.length > 0 || (bodyContent && !signatureOnly);
		if (!fromAddr || !hasContent || loadingDraft || reviewInProgressRef.current) return;
		if (saveTimer.current) clearTimeout(saveTimer.current);

		const generation = draftGeneration.current;
		const save = () => {
			const run = saveQueue.current.then(async () => {
				if (generation !== draftGeneration.current || reviewInProgressRef.current) return;
				const payload = {
					mailboxId: selectedMailbox?.id,
					from: fromAddr,
					to: recipientsToHeader(to),
					cc: recipientsToHeader(cc),
					bcc: recipientsToHeader(bcc),
					subject,
					html: joinQuotedHtml(html, quotedHtml),
					text: htmlToPlainText(joinQuotedHtml(html, quotedHtml)),
					inReplyTo: threading?.inReplyTo ?? null,
					references: threading?.references ?? null,
					threadId: threading?.threadId ?? null,
				};
				// A save made before the prepared draft exists would create a second one.
				await prepared?.created.catch(() => {});
				const existingId = draftIdRef.current;
				const res = await authFetch(existingId ? `/api/drafts/${existingId}` : "/api/drafts", {
					method: existingId ? "PATCH" : "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload),
				});
				const data = (await res.json()) as { draft?: { id: string } };
				if (!res.ok || !data.draft?.id) { setSaveFailed(true); return; }
				setSaveFailed(false);
				if (generation !== draftGeneration.current) {
					if (!existingId) void authFetch(`/api/drafts/${data.draft.id}`, { method: "DELETE" });
					return;
				}
				draftIdRef.current = data.draft.id;
				setDraftId(data.draft.id);
				const pending = attachments.filter((attachment) => !uploadedFiles.current.has(attachment.file) && !rejectedFiles.current.has(attachment.file));
				if (agentRevisionRef.current !== null || pending.length === 0) return;
				try {
					await uploadAttachmentsToDraft(data.draft.id, pending);
				} catch (error) {
					setToast({ type: "error", message: error instanceof Error ? error.message : t("compose.error.draftAttachments") });
				}
			}).catch(() => { setSaveFailed(true); });
			saveQueue.current = run;
			return run;
		};
		pendingSave.current = save;
		saveTimer.current = setTimeout(() => {
			pendingSave.current = null;
			void save();
		}, 900);

		return () => {
			if (saveTimer.current) clearTimeout(saveTimer.current);
		};
	}, [attachments, bcc, cc, fromAddr, html, loadingDraft, quotedHtml, selectedMailbox?.id, selectedMailbox?.signature, subject, threading, to]);

	useEffect(() => {
		if ((!draftIdToLoad && !prepared) || loadingDraft) return;
		formRef.current?.querySelector<HTMLElement>("[contenteditable='true']")?.focus();
	}, [draftIdToLoad, prepared, loadingDraft]);

	async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (to.length === 0) {
			setToast({ type: "error", message: t("compose.error.noRecipient") });
			return;
		}
		const invalid = [...to, ...cc, ...bcc].find((entry) => !isValidRecipient(entry));
		if (invalid) {
			setToast({ type: "error", message: t("compose.error.invalidAddress", { address: invalid }) });
			return;
		}
		if (!hasMeaningfulHtml(html) && !quotedHtml) {
			setToast({ type: "error", message: t("compose.error.emptyBody") });
			return;
		}
		if (scheduledAt && isPastSchedule(scheduledAt)) {
			setToast({ type: "error", message: t("schedule.pastTime") });
			return;
		}
		// Freeze autosave for an AI draft before waiting for any queued save.
		// Otherwise a debounced PATCH can invalidate the approval snapshot.
		if (draftId && agentRevision !== null) reviewInProgressRef.current = true;
		const flush = pendingSave.current;
		if (saveTimer.current) clearTimeout(saveTimer.current);
		pendingSave.current = null;
		setLoading(true);
		if (prepared) {
			try {
				await prepared.created;
			} catch (error) {
				if (prepared.needsServerDraft) {
					setLoading(false);
					setToast({ type: "error", message: error instanceof Error ? error.message : t("compose.error.sendFailed") });
					return;
				}
			}
		}
		await saveQueue.current;
		// A debounced save still waiting on its timer would leave this send's files behind.
		if (flush && !reviewInProgressRef.current) await flush();
		const currentDraftId = draftIdRef.current;
		const remaining = attachments.filter((attachment) => !uploadedFiles.current.has(attachment.file) && !rejectedFiles.current.has(attachment.file));
		if (remaining.length > 0) {
			try {
				if (!currentDraftId) throw new Error(t("compose.error.sendFailed"));
				await uploadAttachmentsToDraft(currentDraftId, remaining);
			} catch (error) {
				setLoading(false);
				setToast({ type: "error", message: error instanceof Error ? error.message : t("compose.error.sendFailed") });
				return;
			}
		}
		const unsentAttachments = attachments.filter((attachment) => !uploadedFiles.current.has(attachment.file));
		const fullHtml = joinQuotedHtml(html, quotedHtml);
		if (draftId && agentRevision !== null) {
			try {
				if (saveTimer.current) clearTimeout(saveTimer.current);
				const updated = await authFetch(`/api/drafts/${draftId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mailboxId: selectedMailbox?.id, from: fromAddr, to: recipientsToHeader(to), cc: recipientsToHeader(cc), bcc: recipientsToHeader(bcc), subject, html: fullHtml, text: htmlToPlainText(fullHtml), inReplyTo: threading?.inReplyTo ?? null, references: threading?.references ?? null, threadId: threading?.threadId ?? null, scheduledAt: scheduledAt?.toISOString() ?? null }) });
				if (!updated.ok) throw new Error(t("compose.error.saveForReview"));
				const current = await fetchDraft(draftId);
				if (!current.agent) throw new Error(t("compose.error.aiMetadata"));
				setAgentRevision(current.agent.revision);
				const response = await authFetch("/api/agent/approvals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draftId, expectedRevision: current.agent.revision }) });
				const result = await response.json() as { approvalId?: string; snapshot?: ReviewSnapshot; error?: string };
				if (!response.ok || !result.approvalId || !result.snapshot) throw new Error(result.error || t("compose.error.createReview"));
				setAgentReview({ approvalId: result.approvalId, snapshot: result.snapshot });
			} catch (cause) {
				reviewInProgressRef.current = false;
				setToast({ type: "error", message: cause instanceof Error ? cause.message : t("compose.error.reviewDraft") });
			}
			finally { setLoading(false); }
			return;
		}
		let res: Response;
		let data: SendResult & { error?: string; code?: string; addresses?: string[] };
		try {
			const prepared = await prepareUpload(buildSendFormData({
				attachments: unsentAttachments,
				from: fromAddr,
				to: recipientsToHeader(to),
				cc: recipientsToHeader(cc),
				bcc: recipientsToHeader(bcc),
				subject,
				text: htmlToPlainText(fullHtml),
				html: fullHtml,
				mailboxId: selectedMailbox?.id,
				threading: threading ?? undefined,
				draftId: currentDraftId,
				scheduledAt,
				undoSend: true,
				pluginOptions,
				followUpDays,
			}));
			res = await authFetch("/api/send", { method: "POST", ...prepared });
			data = (await res.json()) as SendResult & { error?: string; code?: string; addresses?: string[] };
		} catch {
			setLoading(false);
			setToast({ type: "error", message: t("compose.error.sendFailed") });
			return;
		}
		setLoading(false);

		if (!res.ok) {
			if (res.status >= 500) {
				clearMessageDetailCache();
				window.dispatchEvent(new Event("mailflare:messages-changed"));
			}
			// A suppressed recipient is the one send error with its own translated sentence.
			const message = data.code === "SUPPRESSED_RECIPIENT" && data.addresses?.length
				? t("compose.error.suppressed", { addresses: data.addresses.join(", ") })
				: data.error ?? t("compose.error.sendFailed");
			setToast({ type: "error", message });
			return;
		}

		// With a draft, refresh once it is gone so the lists reload a single time.
		const refreshLists = () => window.dispatchEvent(new Event("mailflare:messages-changed"));
		if (currentDraftId) void authFetch(`/api/drafts/${currentDraftId}`, { method: "DELETE" }).finally(refreshLists);
		draftGeneration.current += 1;
		draftIdRef.current = null;
		setDraftId(null);
		setTo([]);
		setCc([]);
		setBcc([]);
		setShowCc(false);
		setShowBcc(false);
		setThreading(null);
		setStoredAttachments([]);
		setSubject("");
		setTitleKind(null);
		setEditingSubject(false);
		setHtml(applyMailboxSignatureHtml("", "", selectedMailbox?.signature));
		setQuotedHtml(null);
		setAttachments([]);
		setScheduledAt(null);
		const notice = resolveSendNotice(data);
		const subjectLabel = subject.trim() || t("list.noSubject");
		if (notice.kind === "undo") {
			const content = buildSubjectNotice("compose.sendingIn", subjectLabel, notice.messageId, true);
			let undoNoticeId = 0;
			// The send is queued for the undo window; Undo returns it to Drafts and Send now skips the wait.
			undoNoticeId = showNotice(content.message, {
				parts: content.parts,
				durationMs: notice.durationMs,
				countdown: { endAt: notice.endAt },
				// Delivery starts after the window; keep watching until the queue reports a result.
				onCountdownEnd: () => {
					if (!isCurrentNotice(undoNoticeId) || noticeActionInFlight.current) return;
					showSendingNotice(notice.messageId, subjectLabel);
				},
				actions: [
					{ label: t("compose.undoSend"), onClick: () => cancelSend(notice.messageId, "undo", undoNoticeId) },
					{ label: t("compose.sendNow"), onClick: () => sendNow(notice.messageId, subjectLabel, undoNoticeId) },
				],
			}) ?? 0;
		} else if (notice.kind === "sending") {
			showSendingNotice(notice.messageId, subjectLabel);
		} else if (notice.kind === "scheduled") {
			const message = notice.scheduledAt
				? t("schedule.sendScheduledFor", { when: formatScheduledSendTime(notice.scheduledAt, t) })
				: t("compose.scheduled");
			let scheduledNoticeId = 0;
			scheduledNoticeId = showNotice(message, {
				durationMs: SCHEDULED_NOTICE_MS,
				actions: [{ label: t("schedule.cancelSend"), onClick: () => cancelSend(notice.messageId, "scheduled", scheduledNoticeId) }],
			}) ?? 0;
		} else {
			showNotice(t("compose.sent"));
		}
		if (!currentDraftId) refreshLists();

		if (onClose) {
			dismiss();
			return;
		}
		router.push("/sent");
	}

	/**
	 * Splits a translated template around {subject} so the subject can link to the
	 * message, and around {seconds} so only the ticking suffix changes. Passing the
	 * placeholders back as values leaves them intact for the split.
	 *
	 * A message that is still queued is listed under Scheduled; only a delivered one
	 * lives in Sent, so the link follows the message's state.
	 */
	function buildSubjectNotice(
		key: "compose.sendingIn" | "compose.sendingSubject" | "compose.sentSubject",
		subjectLabel: string,
		messageId: string,
		countdown: boolean,
	): { message: string; parts: SendNoticeParts } {
		const template = t(key, { subject: "{subject}", seconds: "{seconds}" });
		const href = key === "compose.sentSubject" ? `/sent/${messageId}` : `/scheduled/${messageId}`;
		const parts: SendNoticeParts = {
			...splitSendTemplate(template, countdown),
			link: { label: subjectLabel, href },
		};
		return { message: t(key, { subject: subjectLabel, seconds: 1 }), parts };
	}

	/** Shows the message while the queue delivers it and watches for the final status. */
	function showSendingNotice(messageId: string, subjectLabel: string): number {
		const content = buildSubjectNotice("compose.sendingSubject", subjectLabel, messageId, false);
		let noticeId = 0;
		noticeId = showNotice(content.message, {
			parts: content.parts,
			durationMs: DELIVERY_WAIT_MS,
			poll: {
				messageId,
				onStatus: (status) => {
					if (status === "sent") {
						// Delivered: refresh the lists even if a newer toast has taken over.
						showSentNotice(messageId, subjectLabel, noticeId);
						return;
					}
					if (status === "failed") {
						clearMessageDetailCache();
						window.dispatchEvent(new Event("mailflare:messages-changed"));
					}
					if (!isCurrentNotice(noticeId)) return;
					if (status === "failed") showNotice(t("compose.error.sendFailed"), { tone: "error" });
					else showNotice(null);
				},
			},
		}) ?? 0;
		return noticeId;
	}

	function showSentNotice(messageId: string, subjectLabel: string, sourceNoticeId: number) {
		// The message is delivered, so the lists and the cached detail are stale
		// whichever toast is on screen; refresh them before the notice check.
		clearMessageDetailCache();
		window.dispatchEvent(new Event("mailflare:messages-changed"));
		if (!isCurrentNotice(sourceNoticeId)) return;
		const content = buildSubjectNotice("compose.sentSubject", subjectLabel, messageId, false);
		showNotice(content.message, { parts: content.parts, durationMs: SENT_NOTICE_MS });
	}

	async function sendNow(messageId: string, subjectLabel: string, sourceNoticeId: number) {
		if (noticeActionInFlight.current) return;
		noticeActionInFlight.current = true;
		try {
			const response = await authFetch(`/api/messages/${messageId}/send-now`, { method: "POST" });
			if (response.ok) {
				// The message is on its way: refresh the lists even if a newer toast has taken over.
				showSentNotice(messageId, subjectLabel, sourceNoticeId);
				return;
			}
			if (!isCurrentNotice(sourceNoticeId)) return;
			if (response.status === 409) {
				// The queued delivery claimed the message first; watch it instead of failing.
				showSendingNotice(messageId, subjectLabel);
				return;
			}
			if (response.status >= 500) {
				// The request may have failed before claiming the job; the scheduled send can
				// still deliver later, so let the status poll decide instead of reporting failure.
				showSendingNotice(messageId, subjectLabel);
				return;
			}
			const result = await response.json().catch(() => ({})) as { error?: string };
			if (!isCurrentNotice(sourceNoticeId)) return;
			showNotice(result.error ?? t("compose.error.sendFailed"), { tone: "error" });
		} catch {
			// A dropped response is ambiguous: the message may still be on its way.
			if (isCurrentNotice(sourceNoticeId)) showSendingNotice(messageId, subjectLabel);
		} finally {
			noticeActionInFlight.current = false;
		}
	}

	async function cancelSend(messageId: string, source: "undo" | "scheduled", sourceNoticeId: number) {
		if (noticeActionInFlight.current) return;
		noticeActionInFlight.current = true;
		try {
			const res = await authFetch(`/api/messages/${messageId}/cancel-schedule`, { method: "POST" });
			if (!res.ok) {
				if (!isCurrentNotice(sourceNoticeId)) return;
				// A 409 on the undo toast means the queue claimed it; a scheduled send can also fail for other reasons.
				showNotice(source === "undo" && res.status === 409 ? t("compose.cancelTooLate") : t("schedule.cancelFailed"), {
					tone: "error",
				});
				return;
			}
			// The message is back in Drafts, so the lists and the cached detail are
			// stale whichever toast is on screen; refresh them before the notice check.
			clearMessageDetailCache();
			window.dispatchEvent(new Event("mailflare:messages-changed"));
			if (!isCurrentNotice(sourceNoticeId)) return;
			showNotice(t("compose.sendCancelled"));
			openDraftComposer(messageId);
		} catch {
			if (isCurrentNotice(sourceNoticeId)) showNotice(t("schedule.cancelFailed"), { tone: "error" });
		} finally {
			noticeActionInFlight.current = false;
		}
	}

	async function deleteDraftAndClose() {
		if (saveTimer.current) clearTimeout(saveTimer.current);
		pendingSave.current = null;
		draftGeneration.current += 1;
		setDeletingDraft(true);
		await prepared?.created.catch(() => {});
		await saveQueue.current;

		if (draftIdRef.current) {
			let deleted = false;
			try {
				const res = await authFetch(`/api/drafts/${draftIdRef.current}`, { method: "DELETE" });
				deleted = res.ok || res.status === 404;
			} catch {
				deleted = false;
			}
			if (!deleted) {
				setDeletingDraft(false);
				setToast({ type: "error", message: t("compose.error.deleteDraft") });
				return;
			}
		}

		draftIdRef.current = null;
		setDraftId(null);
		setTo([]);
		setCc([]);
		setBcc([]);
		setShowCc(false);
		setShowBcc(false);
		setThreading(null);
		setStoredAttachments([]);
		setSubject("");
		setTitleKind(null);
		setEditingSubject(false);
		setHtml(applyMailboxSignatureHtml("", "", selectedMailbox?.signature));
		setQuotedHtml(null);
		setAttachments([]);
		setScheduledAt(null);
		window.dispatchEvent(new Event("mailflare:messages-changed"));

		if (onClose) {
			dismiss();
			return;
		}
		setDeletingDraft(false);
		router.push("/inbox");
	}

	async function removeStoredAttachment(attachmentId: string) {
		const currentDraftId = draftIdRef.current;
		if (!currentDraftId) return;
		const res = await authFetch(`/api/drafts/${currentDraftId}/attachments/${attachmentId}`, { method: "DELETE" });
		if (!res.ok) {
			setToast({ type: "error", message: t("compose.error.removeAttachment") });
			return;
		}
		setStoredAttachments((current) => current.filter((item) => item.id !== attachmentId));
	}

	function addAttachments(files: FileList | null) {
		if (!files) return;
		const nextFiles = Array.from(files);
		const nextCount = storedAttachments.length + attachments.length + nextFiles.length;
		const totalSize =
			storedAttachments.reduce((total, item) => total + item.size, 0) +
			[...attachments.map((attachment) => attachment.file), ...nextFiles].reduce(
				(total, file) => total + file.size,
				0,
			);

		if (nextCount > 10) {
			setToast({ type: "error", message: t("compose.error.maxAttachments") });
			return;
		}
		if (nextFiles.some((file) => file.size > attachmentPolicy.maxMb * 1_000_000)) {
			setToast({ type: "error", message: t("compose.error.attachmentSize", { max: attachmentPolicy.maxMb }) });
			return;
		}
		if (totalSize > attachmentPolicy.maxMb * 1_000_000) {
			setToast({ type: "error", message: t("compose.error.totalSize", { max: attachmentPolicy.maxMb }) });
			return;
		}

		const added = nextFiles.map((file) => ({ id: crypto.randomUUID(), file }));
		setAttachments((current) => [...current, ...added]);
		for (const { id, file } of added) void sniffMimeType(file).then((type) => setDetectedTypes((current) => ({ ...current, [id]: type })));
		if (attachmentInput.current) attachmentInput.current.value = "";
	}

	function onFileDragEnter(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		fileDragDepth.current += 1;
		if (!loading && !loadingDraft) setDraggingFiles(true);
	}

	function onFileDragOver(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = loading || loadingDraft ? "none" : "copy";
	}

	function onFileDragLeave(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
		if (fileDragDepth.current === 0) setDraggingFiles(false);
	}

	function onFileDrop(event: DragEvent<HTMLFormElement>) {
		if (!event.dataTransfer.types.includes("Files")) return;
		event.preventDefault();
		fileDragDepth.current = 0;
		setDraggingFiles(false);
		if (!loading && !loadingDraft) addAttachments(event.dataTransfer.files);
	}

	function selectSender(value: string) {
		const option = senderOptions.find((item) => `${item.mailbox.id}|${item.address}` === value);
		if (!option) return;
		setSelectedFrom(option.address);
		if (selectedMailbox?.id !== option.mailbox.id) setSelectedMailbox(option.mailbox);
	}

	// Which files will go as download cards, using the same plan the send uses (the message text is not counted here).
	const linkedAttachmentIds = (() => {
		const items = [...storedAttachments.map((item) => ({ id: item.id, size: item.size })), ...attachments.map((item) => ({ id: item.id, size: item.file.size }))];
		const plan = planAttachmentDelivery("cloudflare", items.map((item) => item.size), 8192, attachmentPolicy.directMb);
		return new Set(items.filter((_, index) => plan[index]).map((item) => item.id));
	})();

	type AttachmentChipItem = { id: string; name: string; size: number; type: string; stored: boolean; onRemove: () => void };
	const chipItems: AttachmentChipItem[] = [
		...storedAttachments.map((item) => ({ id: item.id, name: item.filename, size: item.size, type: item.type, stored: true, onRemove: () => void removeStoredAttachment(item.id) })),
		...attachments.map((item) => ({ id: item.id, name: item.file.name, size: item.file.size, type: detectedTypes[item.id] ?? item.file.type, stored: false, onRemove: () => setAttachments((current) => current.filter((other) => other.id !== item.id)) })),
	];
	const renderAttachmentChip = (item: AttachmentChipItem, linked: boolean) => {
		const failed = item.id in uploadErrors;
		const uploading = item.id in uploadProgress;
		const chip = (
			<div
				key={linked ? undefined : item.id}
				title={item.stored && !linked ? t("compose.carriedOver") : undefined}
				className={cn(
					"relative flex h-7 max-w-full shrink-0 items-center gap-1.5 overflow-hidden rounded-[7px] ps-2 pe-0.5 text-[12px] text-fg-muted max-md:h-11 max-md:rounded-[10px] max-md:ps-3 max-md:pe-1",
					failed ? "bg-danger-tint text-danger-strong ring-1 ring-inset ring-danger-line" : "bg-field",
				)}
			>
				{uploading && !failed && (
					<span aria-hidden className="absolute inset-y-0 left-0 bg-accent-selected transition-[width] duration-300" style={{ width: `${uploadProgress[item.id]}%` }} />
				)}
				{failed ? (
					<Tooltip label={uploadErrors[item.id]} className="relative shrink-0">
						<AlertCircle aria-label={uploadErrors[item.id]} className="h-4 w-4 text-danger" />
					</Tooltip>
				) : uploading ? (
					<Loader2 aria-hidden className="relative h-4 w-4 shrink-0 animate-spin text-fg-muted" />
				) : linked ? (
					<Link2 aria-hidden className="relative h-4 w-4 shrink-0 text-fg-muted" />
				) : (
					<FileText className="relative h-4 w-4 shrink-0 text-fg-muted" />
				)}
				<span className={cn("relative max-w-48 truncate font-medium text-fg", failed && "text-fg-muted")}>{item.name}</span>
				<span className="relative text-[11px] tabular-nums text-fg-muted">{linked && item.type ? `${item.type} - ${formatAttachmentSize(item.size)}` : formatAttachmentSize(item.size)}</span>
				<button type="button" onClick={item.onRemove} className="relative grid size-7 shrink-0 place-items-center rounded-md text-fg-muted transition-colors hover:bg-field-hover hover:text-fg max-md:size-11">
					<X className="h-3.5 w-3.5" />
					<span className="sr-only">{t("compose.removeAttachment")}</span>
				</button>
			</div>
		);
		return linked ? <Tooltip key={item.id} label={t("compose.sentAsLink")} className="max-w-full shrink-0">{chip}</Tooltip> : chip;
	};

	const directChips = chipItems.filter((item) => !linkedAttachmentIds.has(item.id));
	const linkedChips = chipItems.filter((item) => linkedAttachmentIds.has(item.id));
	// Link files end up one under another at the end of the message, so they are drawn there, one per line.
	const linkedContent = linkedChips.length > 0 && (
		<div className="flex shrink-0 flex-col items-start gap-2 px-5 pb-3">{linkedChips.map((item) => renderAttachmentChip(item, true))}</div>
	);
	const attachmentContent = chipItems.length > 0 && (
		<div className="shrink-0">
			{directChips.length > 0 && <div className="flex min-w-0 flex-nowrap gap-1.5 overflow-x-auto overflow-y-hidden px-4 pb-1.5 pt-2 max-md:px-3">{directChips.map((item) => renderAttachmentChip(item, false))}</div>}
			<p className="px-4 pb-1.5 text-[11px] leading-4 text-warning max-md:px-3">{chipItems.some((item) => item.size > attachmentPolicy.mimeBudgetBytes) ? t("compose.cloudWarning.will") : t("compose.cloudWarning.may")}</p>
		</div>
	);

	// Below md the popup is a bottom sheet: full width, anchored to the visual viewport (so the keyboard never covers the toolbar) and padded by the bottom safe area.
	const sheetClass = "compose-sheet max-md:inset-x-0 max-md:bottom-[var(--sheet-bottom,0px)] max-md:left-0 max-md:right-0 max-md:top-auto max-md:z-[100] max-md:h-[var(--sheet-height,100dvh)] max-md:w-full max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:border-0 max-md:shadow-[0_100dvh_0_0_var(--color-surface)] max-md:pt-[env(safe-area-inset-top)] max-md:pb-[var(--sheet-pad,max(env(safe-area-inset-bottom),1rem))]";
	const frameClass =
		mode === "popup"
			? minimized
				? cn("fixed bottom-4 end-4 z-40 flex h-[52px] w-[min(260px,calc(100vw-32px))] flex-col overflow-hidden rounded-compose bg-surface shadow-compose", sheetClass)
				: modalMode
				? cn("fixed left-1/2 top-1/2 z-50 flex h-[86vh] w-[min(860px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-compose bg-surface shadow-compose", sheetClass)
				: cn("fixed bottom-4 end-4 z-40 flex h-[min(560px,calc(100dvh-96px))] w-[min(560px,calc(100vw-32px))] flex-col overflow-hidden rounded-compose bg-surface shadow-compose", sheetClass)
			: "relative flex h-full min-h-[720px] w-full max-w-4xl flex-col overflow-hidden rounded-panel border border-line bg-surface shadow-panel";

	return (
		<>
			{agentReview && <SendReview approvalId={agentReview.approvalId} snapshot={agentReview.snapshot} onClose={() => { reviewInProgressRef.current = false; setAgentReview(null); }} onSent={() => { reviewInProgressRef.current = false; setAgentReview(null); if (onClose) dismiss(); else router.push("/sent"); }} />}
			{mode === "popup" && modalMode && !minimized && <div className="fixed inset-0 z-40 bg-scrim" aria-hidden="true" />}
			{toast && (
				<div
					role={toast.type === "error" ? "alert" : "status"}
					className={cn(
						"fixed z-[120] max-w-[calc(100vw-24px)] rounded-xl bg-surface px-4 py-2.5 text-[13.5px] font-medium leading-5 tracking-[-0.003em] text-fg shadow-toast",
						"inset-x-0 bottom-[calc(var(--app-bar-height,0px)+env(safe-area-inset-bottom,0px)+16px)] mx-auto w-max max-md:z-[500] md:bottom-6 md:mx-0 md:w-auto md:[inset-inline-end:auto] md:[inset-inline-start:calc(var(--app-rail-width,0px)+1.5rem)]",
						toast.type === "success" ? "text-fg" : "text-danger-strong",
					)}
				>
					{toast.message}
				</div>
			)}
			<form onSubmit={onSubmit} className={cn(frameClass, closing && "compose-sheet-closing")} data-compose-surface={mode === "popup" ? "" : undefined} style={dragY ? { transform: `translateY(${dragY}px)`, transition: "none" } : undefined} ref={formRef} role={modalMode && !minimized ? "dialog" : mode === "popup" ? "region" : undefined} aria-modal={modalMode && !minimized || undefined} aria-label={mode === "popup" ? t("compose.dialogLabel") : undefined} onKeyDown={(event) => { if (modalMode && !minimized && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); setModalMode(false); } }} onDragEnterCapture={minimized ? undefined : onFileDragEnter} onDragOverCapture={minimized ? undefined : onFileDragOver} onDragLeaveCapture={minimized ? undefined : onFileDragLeave} onDropCapture={minimized ? undefined : onFileDrop}>
				{draggingFiles && !minimized && (
					<div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-dashed border-focus bg-accent-tint/90 text-sm font-medium text-accent-strong" aria-hidden="true">
						{t("compose.dropFiles")}
					</div>
				)}
				{/* While minimized the whole bar restores; its buttons keep their own action, and the chevron serves the keyboard. */}
				<div {...sheetDrag} onClick={minimized ? (event) => { if (!(event.target as HTMLElement).closest("button")) setMinimized(false); } : undefined} className={cn("flex h-[52px] shrink-0 items-center justify-between gap-2 bg-surface pe-2.5 ps-5 text-sm font-medium text-fg max-md:h-14 max-md:touch-none", minimized && "cursor-pointer")}>
					<span className="group/title me-3 flex min-w-0 flex-1 items-center gap-1">
						<span className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.006em] text-fg">
							{loadingDraft
								? t("compose.title.loading")
								: titleKind
									? subject || t(titleKind === "reply" ? "compose.title.reply" : "compose.title.forward")
									: draftId && !saveFailed
										? t("compose.title.saved")
										: t("compose.title.new")}
						</span>
						{titleKind && !editingSubject && !loadingDraft && !minimized && (
							// Touch screens have no hover, so the button stays visible there.
							<Tooltip label={t("compose.editTitle")} className="shrink-0">
								<Button type="button" variant="ghost" size="icon" onClick={() => setEditingSubject(true)} aria-label={t("compose.editTitle")} className="size-7 rounded-lg p-1 text-fg-muted hover:bg-field hover:text-fg focus-visible:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/title:opacity-100">
									<Pencil className="h-3.5 w-3.5" />
								</Button>
							</Tooltip>
						)}
					</span>
					{mode === "popup" && (
						<div className="flex shrink-0 items-center gap-0.5 text-fg-secondary">
							<Tooltip label={minimized ? t("compose.restore") : t("compose.minimize")} className="max-md:hidden">
								<Button type="button" variant="ghost" size="icon" onClick={() => { setMinimized((current) => !current); setDraggingFiles(false); }} aria-label={minimized ? t("compose.restore") : t("compose.minimize")} className="size-8 rounded-lg p-1 text-fg-muted hover:bg-field hover:text-fg max-md:hidden">
									{minimized ? <ChevronUp className="h-4 w-4" /> : <Minus className="h-4 w-4" />}
								</Button>
							</Tooltip>
							<Tooltip label={modalMode ? t("compose.restoreFloating") : t("compose.openModal")} className="max-md:hidden">
								<Button type="button" variant="ghost" size="icon" onClick={() => { if (minimized) setMinimized(false); setModalMode((current) => !current); }} aria-label={modalMode ? t("compose.restoreFloating") : t("compose.openModal")} className="size-8 rounded-lg p-1 text-fg-muted hover:bg-field hover:text-fg max-md:hidden">
									{modalMode ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
								</Button>
							</Tooltip>
							<Tooltip label={t("compose.close")}>
								<Button type="button" variant="ghost" size="icon" onClick={dismiss} aria-label={t("compose.close")} className="size-8 rounded-lg p-1 text-fg-muted hover:bg-field hover:text-fg max-md:size-11">
									<X className="h-4 w-4" />
								</Button>
							</Tooltip>
						</div>
					)}
				</div>
				<div className={cn("flex min-h-0 flex-1 flex-col", minimized && "hidden")}>
				<RecipientInput
					id={`${mode}-to`}
					label={t("compose.to")}
					value={to}
					onChange={setTo}
					placeholder={t("compose.toPlaceholder")}
					mailboxId={selectedMailbox?.id}
					required
					autoFocus={!draftIdToLoad && !prepared}
					disabled={loadingDraft}
					trailing={
						<>
							{!showCc && (
								<button type="button" className="rounded-md px-1.5 py-0.5 text-xs text-fg-muted transition-colors hover:bg-field hover:text-fg" onClick={() => setShowCc(true)}>
									{t("compose.cc")}
								</button>
							)}
							{!showBcc && (
								<button type="button" className="rounded-md px-1.5 py-0.5 text-xs text-fg-muted transition-colors hover:bg-field hover:text-fg" onClick={() => setShowBcc(true)}>
									{t("compose.bcc")}
								</button>
							)}
						</>
					}
				/>
				{showCc && (
					<RecipientInput
						id={`${mode}-cc`}
						label={t("compose.cc")}
						value={cc}
						onChange={setCc}
						placeholder={t("compose.ccPlaceholder")}
						mailboxId={selectedMailbox?.id}
						disabled={loadingDraft}
						autoFocus={!loadingDraft && cc.length === 0}
					/>
				)}
				{showBcc && (
					<RecipientInput
						id={`${mode}-bcc`}
						label={t("compose.bcc")}
						value={bcc}
						onChange={setBcc}
						placeholder={t("compose.bccPlaceholder")}
						mailboxId={selectedMailbox?.id}
						disabled={loadingDraft}
						autoFocus={!loadingDraft && bcc.length === 0}
					/>
				)}
				<div className="flex min-h-11 items-center gap-3 px-5 py-1.5 transition-colors focus-within:bg-field max-md:min-h-12">
					<Label htmlFor={`${mode}-from`} className="w-8 shrink-0 text-sm font-normal leading-5 text-fg-muted max-md:text-[15px]">{t("compose.from")}</Label>
					<Select
						id={`${mode}-from`}
						value={selectedMailbox && selectedFrom ? `${selectedMailbox.id}|${selectedFrom}` : ""}
						onChange={(event) => selectSender(event.target.value)}
						required
						disabled={loadingDraft || senderOptions.length === 0}
						className="h-7 min-w-0 flex-1 border-0 bg-transparent p-0 text-sm text-fg shadow-none focus-visible:outline-none focus-visible:ring-0 max-md:text-[15px]"
						containerClassName="flex min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none"
					>
						{senderOptions.length === 0 && <option value="">{t("compose.selectMailboxFirst")}</option>}
						{senderOptions.map(({ mailbox, address }) => (
							<option key={`${mailbox.id}|${address}`} value={`${mailbox.id}|${address}`}>{address}</option>
						))}
					</Select>
				</div>
				{(!titleKind || editingSubject) && (
					<div className="flex min-h-11 items-center border-b border-line px-5 transition-colors focus-within:bg-field max-md:min-h-12">
						<Label htmlFor={`${mode}-subject`} className="sr-only">{t("compose.subject")}</Label>
						<Input
							id={`${mode}-subject`}
							value={subject}
							onChange={(event) => setSubject(event.target.value)}
							placeholder={t("compose.subject")}
							required
							autoFocus={editingSubject}
							disabled={loadingDraft}
							className="h-11 border-0 bg-transparent px-0 py-2 text-sm text-fg shadow-none focus-visible:ring-0 max-md:text-[15px]"
						/>
					</div>
				)}
				<Label htmlFor={`${mode}-text`} className="sr-only">{t("compose.body")}</Label>
				<RichTextEditor
					id={`${mode}-text`}
					value={html}
					onChange={setHtml}
					quotedHtml={quotedHtml}
					disabled={loadingDraft}
					placeholder={t("compose.bodyPlaceholder")}
					footerContent={attachmentContent}
					bodyEndContent={linkedContent}
					editableClassName="px-5 py-3.5 text-[15px] leading-[1.6] tracking-[-0.002em] max-md:px-5 max-md:py-3.5 max-md:text-[15.5px]"
					toolbarStart={
						<div className="ms-auto flex shrink-0 items-center gap-1.5 max-md:gap-1">
							<Button
								type="submit"
								size="sm"
								disabled={loading || loadingDraft || !fromAddr}
								className="h-9 rounded-[9px] bg-primary px-4 text-[13.5px] font-semibold text-white hover:bg-primary-hover max-md:h-11 max-md:rounded-[10px] max-md:px-5 max-md:text-sm"
							>
								{loading ? t("compose.preparing") : scheduledAt ? t("compose.schedule") : agentRevision !== null ? t("compose.reviewSend") : t("compose.send")}
							</Button>
							<ScheduleSendMenu
								disabled={loading || loadingDraft || !fromAddr}
								value={scheduledAt}
								onChange={setScheduledAt}
								mailboxId={selectedMailbox?.id}
								from={fromAddr}
								onApplyTemplate={({ title, html: templateHtml }) => {
									setSubject((current) => current.trim() ? current : title);
									setHtml((current) => (hasMeaningfulHtml(current) ? `${current}${templateHtml}` : templateHtml));
								}}
							/>
						</div>
					}
					toolbarEnd={
						<>
							<Input
								ref={attachmentInput}
								type="file"
								multiple
								className="hidden"
								onChange={(event) => addAttachments(event.target.files)}
							/>
							<Tooltip label={t("compose.attachTooltip", { max: attachmentPolicy.maxMb })}>
								<button
									type="button"
									aria-label={t("compose.attachFiles")}
									onClick={() => attachmentInput.current?.click()}
									disabled={loading || loadingDraft}
									className="grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-field hover:text-fg disabled:pointer-events-none disabled:opacity-50 max-md:size-11"
								>
									<Paperclip className="h-4 w-4" />
								</button>
							</Tooltip>
							<ComposePluginToolbar options={pluginOptions} onChange={setPluginOptions} disabled={loading || loadingDraft} />
							<Tooltip label={followUpDays ? t("followUp.remindOn", { when: t(followUpOptionKey(followUpDays)) }) : t("followUp.remindMe")}>
								<FollowUpMenu
									disabled={loading || loadingDraft}
									onPick={setFollowUpDays}
									onClear={followUpDays ? () => setFollowUpDays(null) : undefined}
									trigger={
										<button
											type="button"
											aria-label={t("followUp.remindMe")}
											className={cn(
												"grid size-8 shrink-0 place-items-center rounded-lg transition-colors hover:bg-field disabled:pointer-events-none disabled:opacity-50 max-md:size-11",
												followUpDays ? "text-star hover:text-star" : "text-fg-muted hover:text-fg",
											)}
										>
											<BellRing className="h-4 w-4" />
										</button>
									}
								/>
							</Tooltip>
							<span className="flex-1" />
							<Tooltip label={t("compose.deleteDraft")}>
								<button
									type="button"
									aria-label={t("compose.deleteDraft")}
									onClick={() => void deleteDraftAndClose()}
									disabled={loading || loadingDraft || deletingDraft}
									className="grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-danger-tint hover:text-danger-strong disabled:pointer-events-none disabled:opacity-50 max-md:size-11"
								>
									<Trash2 className="h-4 w-4" />
								</button>
							</Tooltip>
						</>
					}
				/>
				</div>
			</form>
		</>
	);
}
