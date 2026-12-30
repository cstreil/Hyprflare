"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Edit04, Loader2 } from "@/components/icons";
import { usePathname, useRouter } from "next/navigation";
import { ComposeForm } from "@/components/compose/compose-form";
import { useCompose } from "@/components/compose/compose-context";
import type { ComposeNotice, ComposeNoticeAction } from "@/components/compose/compose-context";
import { useSidebar } from "@/components/sidebar-state";
import { useLanguage } from "@/components/language-provider";
import { authFetch } from "@/lib/auth/client";
import { cn } from "@/lib/utils";

const STATUS_POLL_MS = 1000;

function ComposeNoticeToast({ notice }: { notice: ComposeNotice }) {
	const [now, setNow] = useState(() => Date.now());
	const [pendingAction, setPendingAction] = useState<string | null>(null);
	const countdownEnded = useRef(false);
	const countdown = notice.countdown;
	const parts = notice.parts;
	useEffect(() => {
		if (!countdown) return;
		const timer = window.setInterval(() => setNow(Date.now()), 250);
		return () => window.clearInterval(timer);
	}, [countdown]);
	useEffect(() => {
		if (!countdown || !notice.onCountdownEnd || countdownEnded.current) return;
		if (now < countdown.endAt) return;
		countdownEnded.current = true;
		notice.onCountdownEnd();
	}, [countdown, notice, now]);

	// Delivery is asynchronous after the countdown; watch the persisted status instead of guessing.
	useEffect(() => {
		const poll = notice.poll;
		if (!poll) return;
		let cancelled = false;
		let timer: number | undefined;
		const check = async () => {
			if (cancelled) return;
			try {
				const response = await authFetch(`/api/messages/${poll.messageId}/send-status`);
				if (cancelled) return;
				if (response.ok) {
					const data = await response.json() as { status?: string };
					if (data.status === "sent") { poll.onStatus("sent"); return; }
					if (data.status === "failed") { poll.onStatus("failed"); return; }
					if (data.status === "draft") { poll.onStatus("cancelled"); return; }
				}
			} catch {
				// A transient poll failure keeps the toast waiting until the next attempt.
			}
			if (!cancelled) timer = window.setTimeout(() => void check(), STATUS_POLL_MS);
		};
		void check();
		return () => {
			cancelled = true;
			if (timer) window.clearTimeout(timer);
		};
	}, [notice.poll]);

	const secondsLeft = countdown ? Math.max(0, Math.ceil((countdown.endAt - now) / 1000)) : null;
	const ticker = parts?.ticker && secondsLeft !== null ? parts.ticker(secondsLeft) : null;

	async function runAction(action: ComposeNoticeAction) {
		if (pendingAction) return;
		const result = action.onClick();
		if (!(result instanceof Promise)) return;
		setPendingAction(action.label);
		try {
			await result;
		} finally {
			setPendingAction(null);
		}
	}

	return (
		<div
			role={notice.tone === "error" ? "alert" : "status"}
			aria-atomic="false"
			className={cn(
				"fixed z-[120] flex min-h-12 w-[calc(100vw-24px)] max-w-[26rem] items-center gap-4 rounded-xl bg-surface py-2 pe-2.5 ps-[18px] text-[13.5px] font-medium tracking-[-0.003em] text-fg shadow-toast",
				"inset-x-0 bottom-[calc(var(--app-bar-height,0px)+env(safe-area-inset-bottom,0px)+16px)] mx-auto max-md:z-[500]",
				"md:bottom-6 md:mx-0 md:w-[min(26rem,calc(100vw-3rem))] md:[inset-inline-end:auto] md:[inset-inline-start:calc(var(--app-rail-width,0px)+1.5rem)]",
				notice.tone === "error" && "text-danger-strong",
			)}
		>
			{notice.tone === "loading" && <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
			<span className="min-w-0 break-words">
				{parts ? (
					<>
						{parts.before}
						{parts.link && (
							// The underline follows the text colour so it stays legible on
							// both the success and the error toast, hover included.
							<Link href={parts.link.href} className="underline decoration-current underline-offset-2 hover:decoration-current">
								{parts.link.label}
							</Link>
						)}
						{parts.after}
						{/* The countdown changes every second; keep it out of the live region. */}
						{ticker !== null && <span aria-live="off">{ticker}</span>}
					</>
				) : notice.message}
			</span>
			{notice.actions.map((action) => (
				<button
					key={action.label}
					type="button"
					onClick={() => void runAction(action)}
					disabled={pendingAction !== null}
					className="shrink-0 rounded-control px-2.5 py-1.5 text-[13.5px] font-semibold text-accent transition-colors hover:bg-accent-selected disabled:cursor-wait disabled:opacity-60"
				>
					{action.label}
				</button>
			))}
		</div>
	);
}

/** `showButton` adds the phone Compose button; only the dashboard pages (mail) pass it. */
export function FloatingComposer({ showButton = false }: { showButton?: boolean }) {
	const { open, draftId, prepared, initialTo, openComposer, closeComposer, notice } = useCompose();
	const pathname = usePathname();
	const router = useRouter();
	const { t } = useLanguage();
	const { mobileOpen } = useSidebar();
	return (
		<>
			{showButton && !open && !mobileOpen && (
				<button
					type="button"
					onClick={() => openComposer()}
					aria-label={t("navigation.compose")}
					title={t("navigation.compose")}
					className="fixed end-4 bottom-[calc(var(--app-bar-height,0px)+env(safe-area-inset-bottom,0px)+1rem)] z-50 grid size-14 place-items-center rounded-[18px] bg-primary text-white shadow-[0_10px_24px_rgb(34_87_240/0.32),0_2px_6px_rgb(16_24_40/0.18)] transition-[transform,background-color] hover:bg-primary-hover active:scale-[0.97] md:hidden"
				>
					<Edit04 size={24} />
				</button>
			)}
			{notice && <ComposeNoticeToast key={notice.id} notice={notice} />}
			{open && <ComposeForm key={draftId ?? prepared?.key ?? "new"} mode="popup" draftIdToLoad={draftId} prepared={prepared} initialTo={initialTo} onClose={() => {
				closeComposer();
				if (/^\/drafts\/[^/]+\/?$/.test(pathname)) router.replace("/drafts");
			}} />}
		</>
	);
}
