"use client";

import { useLanguage } from "@/components/language-provider";
import { EyeOff } from "@/components/icons";
import { useEffect, useRef, useState } from "react";
import { prepareReaderEmailHtml } from "@/lib/remote-images/reader";
import { collapseQuotedEmailHtml } from "@/lib/email/reader/quote-collapse-utils";
import { cn } from "@/lib/utils";

const BASE_STYLE = `
:host { display:block; min-width:0; isolation:isolate; contain:paint; }
:host(.mf-dark) { filter:invert(1) hue-rotate(180deg); }
:host(.mf-dark) img, :host(.mf-dark) video, :host(.mf-dark) picture { filter:invert(1) hue-rotate(180deg); }
.email-quote-toggle { margin-top:1.4em; }
.email-quote-toggle > summary { cursor:pointer; list-style:none; width:26px; border-radius:20px; background:#ececec; text-align:center; }
.email-quote-toggle > summary::-webkit-details-marker { display:none; }
.email-quote-toggle > summary::before { content:'•••'; }
.email-quote-content { display:flow-root; }
:host(.mf-dense) p { margin-top:0; }
`;

export function EmailHtmlRenderer({ html, className, dense = false, preserveLeadingQuote = false, fitColumn = false, autoAllowRemote = false, onAllowRemote }: {
	html: string; className?: string;
	/** Tighter block spacing for short internal text such as notes. */
	dense?: boolean;
	preserveLeadingQuote?: boolean;
	/** Start at the reading column and grow to the full width when the mail needs more room. */
	fitColumn?: boolean;
	/** Load remote content without a click; the reader can still block it. */
	autoAllowRemote?: boolean;
	/** Called when the reader chooses to load remote content. */
	onAllowRemote?: () => void;
}) {
	const { t } = useLanguage();
	const quoteToggleLabel = t("message.quote.toggle");
	const host = useRef<HTMLDivElement>(null);
	const [choice, setChoice] = useState<{ source: string; allow: boolean } | null>(null);
	const [hasRemote, setHasRemote] = useState(false);
	// Widened once for this source when its content is wider than the reading column.
	const [wideSource, setWideSource] = useState<string | null>(null);
	const wide = fitColumn && wideSource === html;
	const allowRemote = choice?.source === html ? choice.allow : autoAllowRemote;
	// Mail is authored for white paper. Under the dark theme it is inverted
	// (images inverted back) instead of glaring as a white slab.
	useEffect(() => {
		const root = document.documentElement;
		const sync = () => host.current?.classList.toggle("mf-dark", root.classList.contains("dark"));
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(root, { attributes: true, attributeFilter: ["class"] });
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (!host.current) return;
		host.current.dir = document.documentElement.dir || "ltr";
		const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" });
		const prepared = prepareReaderEmailHtml(html, {
			reader: true,
			allowRemote,
			proxyRemote: document.documentElement.dataset.remoteImageProxy !== "disabled",
		});
		setHasRemote(prepared.hasRemote);
		const base = document.createElement("style");
		base.textContent = `${BASE_STYLE}\n${prepared.rootTag} { display:block; font:14px/1.5 Arial,sans-serif; color:#202124; background:#fff; color-scheme:light; }\n${prepared.bodyTag} { display:block; }\n:host(.mf-dark) ${prepared.rootTag} { background:transparent; }\n:host(.mf-dense) ${prepared.rootTag} { background:transparent; }`;
		const content = document.createElement("template");
		content.innerHTML = collapseQuotedEmailHtml(prepared.html, preserveLeadingQuote, quoteToggleLabel) ?? "";
		root.replaceChildren(base, content.content);
		const mailBody = root.querySelector(prepared.bodyTag);
		// An LTR scroller cannot reach left-side overflow from an RTL email.
		if (mailBody) host.current.dir = window.getComputedStyle(mailBody).direction;
		// Document fragment navigation does not automatically find IDs inside a shadow tree.
		const navigate = (event: Event) => {
			const target = event.target as Element | null;
			const anchor = target?.closest("a[href]");
			const href = anchor?.getAttribute("href");
			if (!href?.startsWith("#")) return;
			event.preventDefault();
			try {
				const id = decodeURIComponent(href.slice(1));
				const destination = root.getElementById(id) ?? Array.from(root.querySelectorAll("a[name]")).find(node => node.getAttribute("name") === id);
				destination?.scrollIntoView({ block: "start" });
			} catch { /* Ignore malformed fragments. */ }
		};
		root.addEventListener("click", navigate);
		// In the reader the column is 640 px wide; an email that needs more may use the panel width.
		let observer: ResizeObserver | undefined;
		const checkFit = () => {
			const element = host.current;
			if (!fitColumn || !element) return;
			if (element.scrollWidth > element.clientWidth + 1) setWideSource(html);
		};
		if (fitColumn) {
			checkFit();
			const rootTag = root.querySelector(prepared.rootTag);
			if (rootTag && typeof ResizeObserver !== "undefined") {
				observer = new ResizeObserver(checkFit);
				observer.observe(rootTag);
			}
			root.addEventListener("load", checkFit, true);
		}
		return () => {
			root.removeEventListener("click", navigate);
			root.removeEventListener("load", checkFit, true);
			observer?.disconnect();
		};
	}, [html, allowRemote, preserveLeadingQuote, quoteToggleLabel, fitColumn]);
	return (
		<div
			className={cn(
				"min-w-0",
				fitColumn ? (wide ? "w-full max-w-none" : "mx-auto w-full max-w-[640px]") : "max-w-full",
				className,
			)}
		>
			{hasRemote && !allowRemote && (
				<div className="mb-2.5 flex items-center justify-between gap-3 rounded-[10px] bg-field px-3 py-2 text-xs leading-4 text-fg-secondary">
					<span className="flex min-w-0 items-center gap-2">
						<EyeOff className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
						<span className="min-w-0">{t("message.blockRemote")}</span>
					</span>
					<button
						type="button"
						aria-pressed={allowRemote}
						className="shrink-0 rounded-lg px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent-selected"
						onClick={() => {
							if (!allowRemote) onAllowRemote?.();
							setChoice({ source: html, allow: !allowRemote });
						}}
					>
						{t("message.allowRemote")}
					</button>
				</div>
			)}
			<div className={`max-w-full overflow-x-auto${dense ? " mf-dense" : ""}`} ref={host} />
		</div>
	);
}
