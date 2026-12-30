"use client";

import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { agentDraftIdFromHref } from "./utils";

/** Text the assistant wrote: the answer, or a note between its steps. */
export function AgentMarkdown({ content }: { content: string }) {
	return <div className="break-words text-[13.5px] leading-[1.52] tracking-[-0.002em] text-fg [&_a]:text-accent [&_a]:underline [&_li]:ms-4 [&_li]:list-disc [&_p]:mb-2.5 [&_p:last-child]:mb-0 [&_strong]:font-medium [&_b]:font-medium message-content"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null, a: ({ href, children }) => { const draftId = agentDraftIdFromHref(href); return draftId ? <Link href={`/drafts/${encodeURIComponent(draftId)}`}>{children}</Link> : href?.startsWith("/") && !href.startsWith("//") ? <Link href={href}>{children}</Link> : <a href={href}>{children}</a>; } }}>{content}</ReactMarkdown></div>;
}
