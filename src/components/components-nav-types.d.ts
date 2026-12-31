import type { LucideIcon } from "@/components/icons";

export type NavLink = {
	href?: string;
	label?: string;
	icon?: LucideIcon;
	iconColor?: string;
	/** Draw a coloured label dot in the icon slot instead of an icon. */
	dotColor?: string;
	/** A better accessible name than the visible label; falls back to `label`. */
	ariaLabel?: string;
	/** An app's logo, shown in place of `icon`. */
	image?: string;
	primary?: boolean;
	preloadMessages?: boolean;
	count?: number;
	onMessageDrop?: (messageIds: string[]) => void;
	/** A drag is in progress (messages or a folder): allowed targets stay lit, the rest dim. */
	dragActive?: boolean;
	/** This item accepts the current drag. */
	dropAllowed?: boolean;
	/** Small dark hint shown while a drop hovers this item. */
	dropHint?: string;
};
