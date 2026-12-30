"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { Calendar04, CalendarClock, GridFour, HardDrive, Mail, Phone, Users } from "@/components/icons";
import type { LucideIcon } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useBranding } from "@/components/branding-provider";
import { AppIcon, Dialog, DialogContent, DialogTitle } from "@/design-system";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { cn } from "@/lib/utils";
import type { MenuApp } from "@/lib/apps/availability-utils";
import type { TranslationKey } from "@/lib/i18n/types";
import { builtApps } from "@/plugins/generated-apps";
import { refreshVisibleApps, useMenuApps } from "@/plugins/use-visible-apps";
import { getPhoneBarApps } from "./app-rail-utils";

type AppRailContextValue = {
	/** Whether the rail is drawn on this address (signed in, inside an app shell). */
	active: boolean;
	/** Where An `AssistantButton` portals its rail button. */
	slot: HTMLElement | null;
	registerSlot: (node: HTMLElement | null) => void;
};

const AppRailContext = createContext<AppRailContextValue>({ active: false, slot: null, registerSlot: () => undefined });

const subscribeViewport = (onChange: () => void) => {
	window.addEventListener("resize", onChange);
	return () => window.removeEventListener("resize", onChange);
};
const viewportWidthSnapshot = () => window.innerWidth;
const viewportWidthServer = () => 1440;

function useViewportWidth() {
	return useSyncExternalStore(subscribeViewport, viewportWidthSnapshot, viewportWidthServer);
}

export function useAppRail() {
	return useContext(AppRailContext);
}

/** The apps of this build, shown until the installation says which of them this account can open. */
const FIRST_APPS: MenuApp[] = builtApps.map(({ id, href, labelKey, name, icon, menu, order }) => ({ id, href, labelKey: labelKey ?? name, icon, menu, order }));

/** Phosphor icons for the apps of this build; an app from another package keeps its own image icon. */
const APP_ICONS: Record<string, LucideIcon> = {
	"app-email": Mail,
	"app-calendar": Calendar04,
	"app-contacts": Users,
	"app-drive": HardDrive,
	"app-booking": CalendarClock,
	"app-calls": Phone,
	"app-launcher": GridFour,
};

const ADMIN_ROOTS = ["admin", "general", "accounts", "domains", "api-keys", "webhooks", "deliverability", "routing", "spam-filter", "activity", "backups", "branding", "licenses", "updates", "agent", "ai-usage", "audit-logs", "mailboxes"];
const EXTRA_APP_PATHS = ["/email-accounts", "/import-export", "/compose"];
const AUTH_PREFIXES = ["/login", "/register", "/forgot-password", "/reset-password", "/setup", "/onboarding", "/welcome", "/sso-setup", "/backup-recovery"];
const PUBLIC_PREFIXES = ["/book", "/c", "/d", "/settings", "/design", "/system", "/update"];

function matches(pathname: string, prefix: string): boolean {
	return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Addresses that belong to an app shell: signed-in apps and the admin, not auth pages or public links. */
export function isAppShellPath(pathname: string): boolean {
	if (!pathname || pathname === "/") return false;
	if (AUTH_PREFIXES.some((prefix) => matches(pathname, prefix))) return false;
	if (PUBLIC_PREFIXES.some((prefix) => matches(pathname, prefix))) return false;
	// /calls/<id> is the guest page of a video call.
	if (pathname.startsWith("/calls/")) return false;
	if (builtApps.some((app) => app.paths.some((path) => matches(pathname, path)))) return true;
	if (EXTRA_APP_PATHS.some((prefix) => matches(pathname, prefix))) return true;
	if (matches(pathname, "/calls")) return true;
	return ADMIN_ROOTS.some((root) => matches(pathname, `/${root}`));
}

function activeAppId(pathname: string): string | null {
	let best: { id: string; length: number } | null = null;
	for (const app of builtApps) {
		for (const path of app.paths) {
			if (matches(pathname, path) && (!best || path.length > best.length)) best = { id: app.id, length: path.length };
		}
	}
	return best?.id ?? null;
}

function RailGlyph({ app, active, size = 22 }: { app: MenuApp; active: boolean; size?: number }) {
	const Glyph = APP_ICONS[app.id];
	if (Glyph) return <Glyph size={size} weight={active ? "fill" : undefined} aria-hidden="true" />;
	return <AppIcon src={app.icon} className="size-[22px] md:size-[22px]" />;
}

/**
 * Core frame around every app shell: the 72 px app rail on desktop, the 56 px bottom bar on phones.
 * Mounted once in the root providers; shells reserve its space through the `safe-area` utility.
 */
export function AppFrame({ children, initialSignedIn = false }: { children: ReactNode; initialSignedIn?: boolean }) {
	const pathname = usePathname();
	const user = useCurrentUser();
	// The server knows from the session cookie whether to paint the rail, so neither the rail nor the
	// 72 px it reserves appear only after hydration. A stale cookie is hidden again once the session check runs.
	const [optimisticSignedIn, setOptimisticSignedIn] = useState(initialSignedIn);
	useEffect(() => {
		function onSessionChanged() {
			setOptimisticSignedIn(false);
		}
		window.addEventListener(AUTH_SESSION_CHANGED_EVENT, onSessionChanged);
		return () => window.removeEventListener(AUTH_SESSION_CHANGED_EVENT, onSessionChanged);
	}, []);
	const signedIn = !!user || optimisticSignedIn;
	const active = signedIn && isAppShellPath(pathname);
	const [slot, setSlot] = useState<HTMLElement | null>(null);
	// The rail renders right after the active shell's skip link, so it is the first stop in the tab
	// order after that link; a portal keeps it out of every shell's own markup.
	const [railHost, setRailHost] = useState<HTMLElement | null>(null);
	useLayoutEffect(() => {
		if (!active) {
			setRailHost(null);
			return;
		}
		const host = document.createElement("div");
		host.className = "contents";
		host.setAttribute("data-app-rail-host", "");
		setRailHost(host);
		return () => { host.parentNode?.removeChild(host); };
	}, [active]);
	useLayoutEffect(() => {
		if (!railHost) return;
		const skipLink = document.querySelector<HTMLAnchorElement>('a[href="#main-content"]');
		if (skipLink?.parentNode) {
			if (railHost.parentNode !== skipLink.parentNode || railHost.previousSibling !== skipLink) skipLink.parentNode.insertBefore(railHost, skipLink.nextSibling);
		} else {
			const wrapper = document.querySelector<HTMLElement>("[data-app-rail]");
			if (wrapper && railHost.parentNode !== wrapper) wrapper.insertBefore(railHost, wrapper.firstChild);
		}
	}, [railHost, pathname]);

	const value = useMemo(() => ({ active, slot, registerSlot: setSlot }), [active, slot]);

	return (
		<AppRailContext.Provider value={value}>
			<div data-app-rail={active ? "true" : undefined} className="contents">
				{children}
				{active && railHost && createPortal(<AppRail />, railHost)}
			</div>
		</AppRailContext.Provider>
	);
}

function AppRail() {
	const { t } = useLanguage();
	const branding = useBranding();
	const pathname = usePathname();
	const user = useCurrentUser();
	const entries = useMenuApps(FIRST_APPS, user?.id);
	const viewportWidth = useViewportWidth();
	const { registerSlot } = useAppRail();
	const [moreOpen, setMoreOpen] = useState(false);
	// The rail stays mounted while people move between apps, so it asks again on the way.
	useEffect(refreshVisibleApps, [pathname]);
	useEffect(() => {
		document.addEventListener("visibilitychange", refreshVisibleApps);
		return () => document.removeEventListener("visibilitychange", refreshVisibleApps);
	}, []);
	const activeId = activeAppId(pathname);
	// Without the Email app there is no mailbox to count.
	const hasEmailApp = entries.some((app) => app.id === "app-email");
	const { counts } = useMessageCounts(null, hasEmailApp);
	const unread = counts.folders.inbox.unread;
	const { primary, extra, more } = getPhoneBarApps(entries, viewportWidth);
	useEffect(() => {
		if (!more) setMoreOpen(false);
	}, [more]);
	const railLabel = t("account.apps");
	const PHONE_ORDER = ["max-lg:order-1", "max-lg:order-2", "max-lg:order-3", "max-lg:order-4"];
	const itemClass = "relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-fg-muted transition-colors hover:text-fg lg:flex-none lg:rounded-[10px]";
	const iconBoxClass = "relative grid h-7 w-12 place-items-center rounded-lg transition-colors lg:h-8 lg:rounded-[10px]";

	return (
		<>
			<aside
				aria-label={railLabel}
				className={cn(
					"fixed z-[60] flex",
					"max-lg:inset-x-0 max-lg:bottom-0 max-lg:h-[calc(56px+env(safe-area-inset-bottom))] max-lg:w-auto max-lg:flex-row max-lg:items-stretch max-lg:border-t max-lg:border-line max-lg:bg-surface max-lg:px-1 max-lg:pb-[env(safe-area-inset-bottom)] max-lg:pt-0",
					"lg:inset-y-0 lg:start-0 lg:w-[72px] lg:flex-col lg:items-center lg:gap-2.5 lg:bg-rail lg:px-0 lg:pb-3 lg:pt-[18px]",
				)}
			>
				<Link href="/inbox" aria-label={`${branding.appName} – ${t("navigation.inbox")}`} title={branding.appName} className="hidden size-8 shrink-0 place-items-center lg:grid">
					<img src={branding.iconUrl} alt="" className="size-7 object-contain" />
				</Link>
				<nav className="max-lg:contents lg:mt-2 lg:flex lg:flex-none lg:flex-col lg:items-center lg:gap-1">
					{entries.map((app) => {
						const isActive = activeId === app.id;
						const label = t(app.labelKey as TranslationKey);
						const showDot = app.id === "app-email" && activeId !== "app-email" && unread > 0;
						const isExtra = extra.includes(app);
						const phoneIndex = primary.indexOf(app);
						return (
							<Link
								key={app.id}
								href={app.href}
								title={label}
								aria-current={isActive ? "page" : undefined}
								className={cn(itemClass, phoneIndex >= 0 && PHONE_ORDER[phoneIndex], isActive && "text-fg", isExtra && "max-lg:hidden")}
							>
								<span className={cn(iconBoxClass, isActive ? "bg-accent-selected text-fg" : "lg:hover:bg-surface-muted")}>
									<RailGlyph app={app} active={isActive} />
									{showDot && <span aria-hidden="true" className="absolute end-2 top-0 size-[7px] rounded-full bg-accent ring-2 ring-surface lg:top-0.5 lg:ring-rail" />}
								</span>
								<span className={cn("max-w-full truncate text-[11px] font-medium leading-3.5", isActive && "font-semibold")}>{label}</span>
							</Link>
						);
					})}
					{more && (
						<button
							type="button"
							onClick={() => setMoreOpen(true)}
							aria-haspopup="dialog"
							aria-expanded={moreOpen}
							title={t("common.more")}
							className={cn(itemClass, "max-lg:order-5 lg:hidden")}
						>
							<span className={cn(iconBoxClass, moreOpen && "bg-accent-selected text-fg")}>
								<GridFour size={22} aria-hidden="true" />
							</span>
							<span className="max-w-full truncate text-[11px] font-medium leading-3.5">{t("common.more")}</span>
						</button>
					)}
				</nav>
				<div className="flex items-center max-lg:contents lg:mt-auto lg:w-full lg:flex-col lg:pt-2">
					<div ref={registerSlot} id="app-rail-assistant-slot" className="contents" />
				</div>
			</aside>

			{more && (
				<Dialog open={moreOpen} onOpenChange={setMoreOpen}>
					<DialogContent
						showCloseButton={false}
						aria-describedby={undefined}
						overlayClassName="z-[70]"
						className="fixed inset-x-0 bottom-0 left-0 top-auto z-[80] max-h-[70dvh] w-full max-w-none translate-x-0 translate-y-0 rounded-b-none rounded-t-panel p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
					>
						<DialogTitle className="px-2.5 pb-2 text-base">{t("account.apps")}</DialogTitle>
						<div className="flex flex-col gap-0.5">
							{extra.map((app) => {
								const isActive = activeId === app.id;
								const label = t(app.labelKey as TranslationKey);
								return (
									<Link
										key={app.id}
										href={app.href}
										onClick={() => setMoreOpen(false)}
										aria-current={isActive ? "page" : undefined}
										className={cn("flex h-11 items-center gap-3 rounded-control px-2.5 text-sm text-fg transition-colors hover:bg-surface-muted", isActive && "bg-accent-selected font-semibold")}
									>
										<span className="grid size-8 shrink-0 place-items-center rounded-lg bg-field text-fg">
											<RailGlyph app={app} active={isActive} size={20} />
										</span>
										{label}
									</Link>
								);
							})}
						</div>
					</DialogContent>
				</Dialog>
			)}
		</>
	);
}
