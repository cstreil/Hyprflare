"use client";

import { useState } from "react";
import { CornerDownRight, Pencil, Trash2 } from "@/components/icons";
import { Tooltip } from "@/design-system";
import { useLanguage } from "@/components/language-provider";
import type { QueuedAgentMessagesProps } from "./types";
import { agentMessageText, withSheetsSelection } from "./utils";

export function QueuedAgentMessages({ messages, running, onRemove, onEdit, onSteer }: QueuedAgentMessagesProps) {
	const { t } = useLanguage();
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editText, setEditText] = useState("");
	if (!messages.length) return null;
	return <div className="mx-auto w-full max-w-3xl px-3" aria-label={t("agent.queue.label")}><div className="max-h-48 overflow-y-auto rounded-t-[12px] border border-b-0 border-line bg-field px-2 py-1">
		{messages.map((item) => <div key={item.id} className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-[13px] text-fg-secondary hover:bg-surface-muted">
			<CornerDownRight size={15} className="shrink-0 text-fg-muted" aria-hidden="true" />
			{editingId === item.id ? <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (!editText.trim()) return; onEdit(item.id, withSheetsSelection(editText, item.text)); setEditingId(null); }}><textarea autoFocus rows={2} className="min-w-0 flex-1 resize-y rounded-lg border border-line bg-surface px-2 py-1 text-fg outline-none focus:border-focus" value={editText} onChange={(event) => setEditText(event.target.value)} aria-label={t("agent.queue.edit")} /><button type="submit" className="shrink-0 font-medium text-accent" disabled={!editText.trim()}>{t("settings.autoReply.save")}</button><button type="button" className="shrink-0 text-fg-muted" onClick={() => setEditingId(null)}>{t("common.cancel")}</button></form> : <><span className="min-w-0 flex-1 truncate" title={agentMessageText(item.text)}>{agentMessageText(item.text)}</span><button type="button" className="shrink-0 rounded-lg px-2 py-1 text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg" onClick={() => onSteer(item.id)} title={running ? t("agent.queue.steerTitle") : t("agent.queue.sendNowTitle")}>{running ? t("agent.queue.steer") : t("agent.queue.sendNow")}</button><Tooltip label={t("agent.queue.edit")}><button type="button" className="shrink-0 rounded-lg p-1.5 text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg" aria-label={t("agent.queue.edit")} onClick={() => { setEditingId(item.id); setEditText(agentMessageText(item.text)); }}><Pencil size={15} /></button></Tooltip><Tooltip label={t("agent.queue.remove")}><button type="button" className="shrink-0 rounded-lg p-1.5 text-fg-muted transition-colors hover:bg-danger-tint hover:text-danger-strong" aria-label={t("agent.queue.remove")} onClick={() => onRemove(item.id)}><Trash2 size={15} /></button></Tooltip></>}
		</div>)}
	</div></div>;
}
