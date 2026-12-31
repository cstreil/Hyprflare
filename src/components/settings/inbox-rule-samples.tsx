"use client";

import { useLanguage } from "@/components/language-provider";
import { parseEmailAddressParts } from "@/lib/email/address";
import { formatUserDate } from "@/lib/time/utils";
import { cn } from "@/lib/utils";
import type { RuleFolderOption, RuleLabelOption, RuleApplySample } from "./inbox-rules-ui";
import { sampleActionText } from "./inbox-rules-ui";

function sampleDate(date: string | null | undefined): string {
	if (!date) return "";
	const parsed = new Date(date);
	if (Number.isNaN(parsed.getTime())) return "";
	return formatUserDate(parsed, { dateStyle: "medium" });
}

/** Up to 20 matching messages, with what a rule would do to each. Used by Test and the Apply preview. */
export function RuleSampleList({
	samples,
	folders,
	labels,
	className,
}: {
	samples: RuleApplySample[];
	folders: RuleFolderOption[];
	labels: RuleLabelOption[];
	className?: string;
}) {
	const { t } = useLanguage();
	if (samples.length === 0) return null;
	return (
		<ul className={cn("max-h-52 divide-y divide-line-subtle overflow-y-auto rounded-field border border-line", className)}>
			{samples.map((sample) => {
				const action = sampleActionText(sample, folders, labels, t);
				const date = sampleDate(sample.date);
				const from = sample.from?.trim() ?? "";
				const parts = parseEmailAddressParts(from);
				const senderName = parts.name?.trim() ?? "";
				const senderAddress = parts.address?.trim() || from;
				return (
					<li key={sample.id} className="space-y-1 px-3 py-2 text-sm">
						<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
							<span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
								<span className="min-w-0 truncate font-medium text-fg">{senderName || senderAddress || t("list.unknownSender")}</span>
								{senderName && senderAddress && senderName !== senderAddress && (
									<span className="min-w-0 truncate text-xs text-fg-muted">{senderAddress}</span>
								)}
							</span>
							{date && <time dateTime={sample.date ?? undefined} className="ms-auto shrink-0 text-xs text-fg-muted">{date}</time>}
						</div>
						<p className="truncate text-fg-secondary">{sample.subject || t("list.noSubject")}</p>
						{action && <p className="text-xs text-fg-muted">{action}</p>}
					</li>
				);
			})}
		</ul>
	);
}
