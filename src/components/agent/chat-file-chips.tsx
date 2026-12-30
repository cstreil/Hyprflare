"use client";

import { FileText, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { IconButton, Tooltip } from "@/design-system";
import type { ChatFileChipsProps } from "./types";

/** The files that go with every message of the open chat. */
export function ChatFileChips({ files, onRemove }: ChatFileChipsProps) {
	const { t } = useLanguage();
	if (!files.length) return null;
	return <div className="mx-auto flex w-full max-w-3xl flex-wrap gap-1.5 px-4 pb-1.5">
		{files.map((file) => <span key={file.name} className="inline-flex max-w-full items-center gap-1.5 rounded-[7px] bg-field py-1 ps-2.5 pe-1 text-[12px] text-fg-muted max-md:h-11 max-md:rounded-[10px] max-md:ps-3">
			<FileText size={12} className="shrink-0" aria-hidden="true" />
			<span className="truncate">{file.name}</span>
			<Tooltip label={t("agent.files.remove", { name: file.name })}><IconButton className="grid size-6 place-items-center rounded-md p-0 text-fg-muted hover:bg-field-hover hover:text-fg max-md:size-9" aria-label={t("agent.files.remove", { name: file.name })} onClick={() => onRemove(file.name)}><X size={12} aria-hidden="true" /></IconButton></Tooltip>
		</span>)}
	</div>;
}
