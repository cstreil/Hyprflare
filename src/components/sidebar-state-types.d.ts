import type { ReactNode } from "react";

export type SidebarState = {
	minimal: boolean;
	width: number;
	/** Desktop width of the collapsed navigation column (0 when fully hidden, 56 in the mail shell). */
	collapsedWidth: number;
	userId: string | null;
	toggle(): void;
	setWidth(width: number): void;
	setForcedMinimal(minimal: boolean): void;
	mobile: boolean;
	mobileOpen: boolean;
};

export type SidebarProviderProps = {
	children: ReactNode;
	expandedWidth?: number;
	/** Width left on desktop while collapsed; 0 hides the column, the mail shell keeps a 56 px gutter for its menu button. */
	collapsedWidth?: number;
	mobileOverlay?: boolean;
};

export type SidebarHeaderProps = {
	href: string;
	label?: string;
};

export type SidebarScaffoldProps = {
	header: import("react").ReactNode;
	footer?: import("react").ReactNode;
	children: import("react").ReactNode;
	className?: string;
};
