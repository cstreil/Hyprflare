import type { LucideIcon } from "@/components/icons";

export type NavLink = {
	href?: string;
	label?: string;
	icon?: LucideIcon;
	iconColor?: string;
	/** Draw a coloured label dot in the icon slot instead of an icon. */
	dotColor?: string;
	/** An app's logo, shown in place of `icon`. */
	image?: string;
	primary?: boolean;
	preloadMessages?: boolean;
	count?: number;
	onMessageDrop?: (messageIds: string[]) => void;
};
