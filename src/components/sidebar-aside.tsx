"use client";

import clsx from "clsx";
import { Menu } from "@/components/icons";
import Link from "next/link";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { useSidebar } from "./sidebar-state";
import { useLanguage } from "./language-provider";
import { useBranding } from "./branding-provider";

export function SidebarAside({ children, className }: { children: ReactNode; className?: string }) {
	const { mobile, mobileOpen, toggle, minimal } = useSidebar();
	const hidden = mobile && !mobileOpen;
	// On desktop the navigation collapses to nothing now that the app rail carries the app icons.
	const collapsed = !mobile && minimal;

	useEffect(() => {
		if (!mobile || !mobileOpen) return;
		function onKeyDown(event: KeyboardEvent) {
			if (event.key !== "Escape") return;
			toggle();
			const buttons = Array.from(document.querySelectorAll<HTMLElement>("[data-mobile-menu]"));
			// The header also has a desktop-only menu button before the visible phone one.
			const visible = buttons.find((button) => button.getClientRects().length > 0 && !button.closest("[inert]"));
			(visible ?? buttons[0])?.focus();
		}
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [mobile, mobileOpen, toggle]);

	return (
		<>
			<div
				onClick={toggle}
				aria-hidden="true"
				className={clsx("fixed inset-0 z-[100] bg-black/40 transition-opacity duration-200 ease-out motion-reduce:transition-none md:hidden", mobileOpen ? "opacity-100" : "pointer-events-none opacity-0")}
			/>
			<aside
				aria-hidden={hidden || collapsed}
				inert={hidden || collapsed}
				className={clsx(
					"fixed inset-y-0 start-0 z-[110] w-[min(84vw,296px)] bg-canvas pb-[env(safe-area-inset-bottom)] md:pb-0 min-h-0 min-w-0 transition-transform duration-200 ease-out motion-reduce:transition-none",
					"md:relative md:z-30 md:w-[var(--sidebar-width)] md:translate-x-0 md:overflow-hidden md:shadow-none",
					mobileOpen ? "translate-x-0 shadow-flyout" : "max-md:-translate-x-full max-md:rtl:translate-x-full",
					collapsed && "md:pointer-events-none md:opacity-0",
					className,
				)}
			>
				{children}
			</aside>
		</>
	);
}

export function MobileMenuButton({ className, showBrand = true }: { className?: string; showBrand?: boolean }) {
	const { t } = useLanguage();
	const branding = useBranding();
	const { mobile, mobileOpen, minimal, toggle } = useSidebar();
	const label = mobile
		? mobileOpen ? t("navigation.close") : t("navigation.openMenu")
		: minimal ? t("navigation.expandMenu") : t("navigation.collapseMenu");
	return (
		<>
			<button
				type="button"
				data-mobile-menu
				onClick={toggle}
				aria-label={label}
				aria-expanded={mobile ? mobileOpen : !minimal}
				className={clsx("flex h-10 w-10 shrink-0 items-center justify-center rounded-control text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg", className)}
			>
				<Menu size={20} />
			</button>
			{showBrand && (
				<Link href="/inbox" aria-label={t("navigation.inbox")} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control hover:bg-surface-muted md:hidden">
					<img src={branding.iconUrl} height={28} width={28} alt="" className="-ms-2 size-7 object-contain" />
				</Link>
			)}
		</>
	);
}
