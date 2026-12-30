/** Old folder rows become labels with a new id derived from the old folder id. */
export const MIGRATED_LABEL_PREFIX = "lbl_";

export function migratedLabelId(folderId: string): string {
	return `${MIGRATED_LABEL_PREFIX}${folderId}`;
}
