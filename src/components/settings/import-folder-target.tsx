"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { FolderPlus } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { SettingRow, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label, Select } from "@/design-system";
import { ensureFolderPathViaApi, getMailboxFolders, invalidateFolderCache } from "@/lib/folders/client";
import { folderPathText } from "@/lib/folders/tree";
import type { TranslationKey } from "@/lib/i18n/types";

type FolderRow = { id: string; name: string; parentId?: string | null; color?: string; sortOrder?: number };

/**
 * Where an import files its mail: matching the source folder (default), an existing
 * folder, or a new folder named here. Returning `folder:<id>` is what the import API reads.
 */
export function ImportFolderTarget({
	mailboxId,
	value,
	onChange,
}: {
	mailboxId: string | undefined;
	value: string;
	onChange: (value: string) => void;
}) {
	const { t } = useLanguage();
	const [folders, setFolders] = useState<FolderRow[]>([]);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [name, setName] = useState("");
	const [creating, setCreating] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!mailboxId) {
			setFolders([]);
			return;
		}
		let cancelled = false;
		const load = () => {
			getMailboxFolders<{ folders?: FolderRow[] }>(mailboxId)
				.then((data) => { if (!cancelled) setFolders(data.folders ?? []); })
				.catch(() => undefined);
		};
		load();
		window.addEventListener("mailflare:folders-changed", load);
		return () => {
			cancelled = true;
			window.removeEventListener("mailflare:folders-changed", load);
		};
	}, [mailboxId]);

	const options = useMemo(
		() => folders
			.map((folder) => ({ id: folder.id, path: folderPathText(folders, folder.id, " / ") || folder.name }))
			.sort((a, b) => a.path.localeCompare(b.path)),
		[folders],
	);

	async function create(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		event.stopPropagation();
		const segments = name.split("/").map((segment) => segment.trim()).filter(Boolean);
		if (!mailboxId || segments.length === 0) return;
		setCreating(true);
		setError(null);
		try {
			const id = await ensureFolderPathViaApi(mailboxId, segments);
			invalidateFolderCache();
			window.dispatchEvent(new Event("mailflare:folders-changed"));
			onChange(`folder:${id}`);
			setName("");
			setDialogOpen(false);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : t("navigation.createFolderFailed"));
		} finally {
			setCreating(false);
		}
	}

	return (
		<>
			<SettingRow label={t("importPage.targetFolder" as TranslationKey)} htmlFor="import-target-folder">
				<div className="flex min-w-0 items-center gap-2">
					<Select
						id="import-target-folder"
						value={value}
						onChange={(event) => onChange(event.target.value)}
						disabled={!mailboxId}
						className="min-w-0 flex-1 text-sm"
					>
						<option value="">{t("importPage.sourceDestination" as TranslationKey)}</option>
						{options.map((folder) => (
							<option key={folder.id} value={`folder:${folder.id}`}>{folder.path}</option>
						))}
					</Select>
					<Button type="button" variant="outline" size="sm" disabled={!mailboxId} onClick={() => { setError(null); setDialogOpen(true); }}>
						<FolderPlus className="h-4 w-4" aria-hidden="true" />
						{t("navigation.createFolder")}
					</Button>
				</div>
			</SettingRow>
			<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
				<DialogContent className="sm:max-w-[420px]">
					<DialogHeader>
						<DialogTitle>{t("navigation.createFolder")}</DialogTitle>
						<DialogDescription>{t("navigation.folderDescription")}</DialogDescription>
					</DialogHeader>
					<form onSubmit={(event) => void create(event)} className="space-y-4">
						<div className="space-y-2">
							<Label htmlFor="import-new-folder">{t("navigation.folderName")}</Label>
							<Input
								id="import-new-folder"
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder={t("navigation.folderExample")}
								autoFocus
							/>
						</div>
						{error && <p role="alert" className="text-sm text-danger">{error}</p>}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={() => setDialogOpen(false)} disabled={creating}>{t("common.cancel")}</Button>
							<Button type="submit" disabled={creating || !name.trim()}>
								{creating ? t("navigation.creating") : t("navigation.createFolder")}
							</Button>
						</div>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
