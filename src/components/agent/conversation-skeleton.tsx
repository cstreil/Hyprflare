"use client";

import { useLanguage } from "@/components/language-provider";

import { Skeleton } from "@/components/ui/skeleton";

export function ConversationSkeleton() {
	const { t } = useLanguage();
	return <div role="status" aria-label={t("agent.loadingConversation")} className="space-y-4 py-2">
		<div className="flex justify-end"><Skeleton className="h-11 w-3/5 max-w-72 rounded-xl rounded-ee-[4px] bg-accent-surface" /></div>
		<div className="max-w-[94%] space-y-3 rounded-xl bg-field p-3">
			<Skeleton className="h-3 w-20" />
			<Skeleton className="h-3.5 w-full" />
			<Skeleton className="h-3.5 w-11/12" />
			<Skeleton className="h-3.5 w-3/4" />
		</div>
		<div className="flex justify-end"><Skeleton className="h-11 w-1/2 max-w-60 rounded-xl rounded-ee-[4px] bg-accent-surface" /></div>
		<div className="max-w-[94%] space-y-3 rounded-xl bg-field p-3">
			<Skeleton className="h-3 w-20" />
			<Skeleton className="h-3.5 w-5/6" />
			<Skeleton className="h-3.5 w-2/3" />
		</div>
	</div>;
}
