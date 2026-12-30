"use client";

import Link from "next/link";
import { useBranding } from "./branding-provider";
import { useSidebar } from "./sidebar-state";
import type { SidebarHeaderProps } from "./sidebar-state-types";

/** The app's brand link in a sidebar. The menu button lives in the shell's header (MobileMenuButton). */
export function SidebarHeader({ href, label }: SidebarHeaderProps) {
	const branding = useBranding();
	const { minimal } = useSidebar();
	if (minimal) {
		return <Link href={href} data-sidebar-header aria-label={label ?? branding.appName} className="flex h-8 w-8 items-center justify-center"><img src={branding.iconUrl} height={24} width={24} alt="" className="size-6 object-contain" /></Link>;
	}
	return (
		<div className="flex h-10 items-center px-1">
			<Link href={href} data-sidebar-header className="flex min-w-0 items-center gap-2.5"><img src={branding.iconUrl} height={28} width={28} alt="" className="size-7 shrink-0 object-contain" /><span className="truncate text-[18px] font-semibold tracking-[-0.025em] text-fg">{label ?? branding.appName}</span></Link>
		</div>
	);
}
