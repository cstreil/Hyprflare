"use client";
import { AppSlot } from "@/plugins/app-pages";
import { alertDialog, confirmDestructive } from "@/components/ui/confirm-dialog";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft, Check, ChevronDown, HelpCircle, Keyboard, LogOut, Palette, Settings, ShieldCheck, UserPlus, UserRound, UsersRound } from "@/components/icons";
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useDismissible } from "@/components/use-dismissible";
import { AppsMenu } from "@/components/apps-menu";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { ProgressiveAvatarImage } from "@/components/progressive-avatar-image";
import { isIdentityMailbox } from "@/components/mailbox-provider-utils";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { clearCurrentUserCache, fetchCurrentUser } from "@/hooks/use-current-user";
import { getAvatarColorStyle } from "@/lib/avatar-colors";
import { logoutClientSession } from "@/lib/auth/logout";
import { fetchBrowserAccounts, switchBrowserAccount, signOutBrowserAccount, type BrowserAccount } from "@/lib/auth/accounts-client";
import {
	PROFILE_AVATAR_CHANGED_EVENT,
	getProfileAvatarUrl,
} from "@/lib/profile/avatar-client";
import { PROFILE_NAME_CHANGED_EVENT } from "@/lib/profile/name-client";
import type { ProfileAvatarChangedDetail, ProfileNameChangedDetail } from "@/lib/profile/types";
import { MAILBOX_AVATAR_CHANGED_EVENT } from "@/lib/mailboxes/avatar-client";
import type { MailboxAvatarChangedDetail } from "@/lib/mailboxes/avatar-client-types";
import { useOptionalShortcuts } from "@/components/shortcuts";
import { useVisibleApps } from "@/plugins/use-visible-apps";
import { readThemePreference, saveThemePreference, THEME_CHANGED_EVENT, type ThemePreference } from "@/components/theme-utils";
import { getSettingsHref } from "@/components/settings/settings-modal-utils";
import { cn } from "@/lib/utils";
import { SegmentedControl, Skeleton, Tooltip } from "@/design-system";
import type {
	AccountAvatarProps,
	MailboxAccountRowProps,
	MailboxSelectorUser,
	MailboxSelectorProps,
} from "./mailbox-selector-types";
import {
	getAccountInitial,
	getMailboxAddress,
	getMailboxName,
	isAdminPath,
} from "./mailbox-selector-utils";

// A server-rendered trigger has no click handler until hydration. Keep it a
// real link for that window so the first click is never lost.
const subscribeNothing = () => () => {};
const hydratedOnClient = () => true;
const hydratedOnServer = () => false;

const subscribeTheme = (onChange: () => void) => {
	window.addEventListener(THEME_CHANGED_EVENT, onChange);
	return () => window.removeEventListener(THEME_CHANGED_EVENT, onChange);
};
const serverThemePreference = (): ThemePreference => "light";

const supportUrl = "https://github.com/coworkinc/mailflare/discussions";

function AccountAvatar({
	name,
	colorSeed = name,
	hasAvatar = false,
	avatarUrl = "/api/profile/avatar",
	size = "small",
	placeholder = false,
	onAvatarError,
}: AccountAvatarProps) {
	const { t } = useLanguage();
	const sizeClass = size === "large" ? "h-10 w-10 text-sm" : "h-8 w-8 text-xs";
	const iconClass = size === "large" ? "h-5 w-5" : "h-4 w-4";
	const [imageFailed, setImageFailed] = useState(false);
	const [prevImage, setPrevImage] = useState({ avatarUrl, hasAvatar });
	if (avatarUrl !== prevImage.avatarUrl || hasAvatar !== prevImage.hasAvatar) {
		setPrevImage({ avatarUrl, hasAvatar });
		setImageFailed(false);
	}

	if (hasAvatar && !imageFailed) {
		return (
			<ProgressiveAvatarImage
				src={avatarUrl}
				alt={t("account.profilePicture", { name })}
				className={`${sizeClass} shrink-0 rounded-full border border-line object-cover`}
				skipPreview={size === "small"}
				onError={() => {
					setImageFailed(true);
					onAvatarError?.();
				}}
			/>
		);
	}

	// The account name is not the mailbox identity; showing its initial first
	// makes the chip flip (D -> S). Until the mailbox loads, use a neutral icon.
	if (placeholder) {
		return (
			<div
				className={`${sizeClass} flex shrink-0 items-center justify-center rounded-full bg-surface-strong text-fg-muted`}
				aria-hidden="true"
			>
				<UserRound className={iconClass} />
			</div>
		);
	}

	return (
		<div
			className={`${sizeClass} flex shrink-0 items-center justify-center rounded-full font-semibold text-white`}
			style={getAvatarColorStyle(colorSeed)}
			aria-hidden="true"
		>
			{getAccountInitial(name)}
		</div>
	);
}

function MailboxAccountRow({ mailbox, unread, avatarUrl, onSelect }: MailboxAccountRowProps) {
	const { t } = useLanguage();
	const name = getMailboxName(mailbox);

	return (
		<button
			type="button"
			onClick={onSelect}
			className="flex min-h-10 w-full items-center gap-3 rounded-control px-2.5 text-left transition-colors hover:bg-surface-muted max-md:min-h-11"
		>
			<AccountAvatar
				name={name}
				colorSeed={getMailboxAddress(mailbox)}
				hasAvatar={!!mailbox.hasAvatar || !!avatarUrl}
				avatarUrl={avatarUrl ?? `/api/mailboxes/${mailbox.id}/avatar`}
			/>
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-1.5">
					<p className="truncate text-[13.5px] font-medium text-fg">{name}</p>
					{mailbox.type === "shared" && (
						<Tooltip label={t("account.sharedInbox")}>
							<span title={t("account.sharedInbox")} aria-label={t("account.sharedInbox")} className="shrink-0 text-fg-muted">
								<UsersRound className="h-3.5 w-3.5" />
							</span>
						</Tooltip>
					)}
				</div>
				<p className="truncate text-xs text-fg-muted">{getMailboxAddress(mailbox)}</p>
			</div>
			{unread > 0 && (
				<span className="shrink-0 text-xs font-semibold tabular-nums text-fg-secondary">
					{unread > 99 ? "99+" : unread}
				</span>
			)}
		</button>
	);
}

const accountItemClass = "flex min-h-10 w-full items-center gap-2.5 rounded-control px-2.5 text-left text-[13.5px] text-fg transition-colors hover:bg-surface-muted max-md:min-h-11";

/** The account menu: settings, appearance, shortcuts, support, mailboxes, other accounts and sign out. */
export function MailboxSelector({ initialUser, hideApps }: MailboxSelectorProps = {}) {
	const { t } = useLanguage();
	const { selectedMailbox, setSelectedMailbox, mailboxes, isLoading } = useSelectedMailbox();
	const pathname = usePathname();
	const router = useRouter();
	const shortcuts = useOptionalShortcuts();
	const [open, setOpen] = useState(false);
	const [user, setUser] = useState<MailboxSelectorUser | null>(initialUser ?? null);
	const [hasAvatar, setHasAvatar] = useState(!!initialUser?.hasAvatar);
	const [avatarUrl, setAvatarUrl] = useState("/api/profile/avatar");
	const [mailboxAvatarUrls, setMailboxAvatarUrls] = useState<Record<string, string>>({});
	const [inboxesOpen, setInboxesOpen] = useState(false);
	const [shortcutsOpen, setShortcutsOpen] = useState(false);
	const [browserAccounts, setBrowserAccounts] = useState<BrowserAccount[]>([]);
	const hydrated = useSyncExternalStore(subscribeNothing, hydratedOnClient, hydratedOnServer);
	const themePreference = useSyncExternalStore(subscribeTheme, readThemePreference, serverThemePreference);

	useEffect(() => {
		if (!open) return;
		let active = true;
		void fetchBrowserAccounts().then((accounts) => {
			if (active) setBrowserAccounts(accounts);
		});
		return () => {
			active = false;
		};
	}, [open]);
	const otherAccounts = browserAccounts.filter((account) => !account.active && account.userId !== user?.id);
	const ref = useRef<HTMLDivElement>(null);
	const visibleApps = useVisibleApps(user?.id);
	const hasEmailApp = visibleApps !== null && visibleApps.some((app) => app.id === "app-email");
	const { counts } = useMessageCounts(null, open && hasEmailApp);
	const shortcutsEntryVisible = !shortcuts || (!shortcuts.shortcutsPreferenceLoading && shortcuts.shortcutsEnabled);

	useDismissible(open, () => setOpen(false), ref);

	useEffect(() => {
		// The landing page passes the account the server already resolved; fetching
		// it again here would duplicate the same /api/auth/me request.
		if (initialUser) return;
		let active = true;
		void fetchCurrentUser()
			.then((user) => {
				if (!active) return;
				setUser(user);
				setHasAvatar(!!user?.hasAvatar);
			})
			.catch(() => { if (active) setUser(null); });
		return () => { active = false; };
	}, [initialUser]);

	useEffect(() => {
		function onAvatarChanged(event: Event) {
			clearCurrentUserCache();
			const detail = (event as CustomEvent<ProfileAvatarChangedDetail>).detail;
			setAvatarUrl(detail?.url ?? getProfileAvatarUrl());
			setHasAvatar(true);
			setMailboxAvatarUrls((current) => {
				const next = { ...current };
				const version = Date.now();
				for (const mailbox of mailboxes) {
					if (isIdentityMailbox(mailbox)) {
						next[mailbox.id] = `/api/mailboxes/${mailbox.id}/avatar?v=${version}`;
					}
				}
				return next;
			});
		}

		window.addEventListener(PROFILE_AVATAR_CHANGED_EVENT, onAvatarChanged);
		return () => window.removeEventListener(PROFILE_AVATAR_CHANGED_EVENT, onAvatarChanged);
	}, [mailboxes]);

	useEffect(() => {
		function onNameChanged(event: Event) {
			clearCurrentUserCache();
			const { name } = (event as CustomEvent<ProfileNameChangedDetail>).detail;
			setUser((current) => current ? { ...current, name } : current);
		}

		window.addEventListener(PROFILE_NAME_CHANGED_EVENT, onNameChanged);
		return () => window.removeEventListener(PROFILE_NAME_CHANGED_EVENT, onNameChanged);
	}, []);

	useEffect(() => {
		function onMailboxAvatarChanged(event: Event) {
			const detail = (event as CustomEvent<MailboxAvatarChangedDetail>).detail;
			if (!detail?.mailboxId || !detail.url) return;
			setMailboxAvatarUrls((current) => ({
				...current,
				[detail.mailboxId]: detail.url,
			}));
		}

		window.addEventListener(MAILBOX_AVATAR_CHANGED_EVENT, onMailboxAvatarChanged);
		return () => window.removeEventListener(MAILBOX_AVATAR_CHANGED_EVENT, onMailboxAvatarChanged);
	}, []);

	if (isLoading && !initialUser) {
		return <Skeleton className="h-10 w-10 rounded-full" />;
	}

	const selectedName = selectedMailbox ? getMailboxName(selectedMailbox) : user?.name ?? t("account.fallbackName");
	const selectedEmail = selectedMailbox ? getMailboxAddress(selectedMailbox) : user?.email ?? "";
	const selectedMailboxAvatarUrl = selectedMailbox
		? mailboxAvatarUrls[selectedMailbox.id]
		: undefined;
	const selectedHasAvatar = selectedMailbox
		? !!selectedMailbox.hasAvatar || !!selectedMailboxAvatarUrl
		: hasAvatar;
	const selectedAvatarUrl = selectedMailbox
		? selectedMailboxAvatarUrl ?? `/api/mailboxes/${selectedMailbox.id}/avatar`
		: avatarUrl;
	const identityPending = isLoading && !selectedMailbox;
	const otherMailboxes = mailboxes.filter((mailbox) => mailbox.id !== selectedMailbox?.id);
	const adminActive = isAdminPath(pathname);

	function closeMenu() {
		setOpen(false);
		setShortcutsOpen(false);
	}

	async function logout() {
		const switched = await logoutClientSession();
		closeMenu();
		router.replace(switched ? "/inbox" : "/login");
		router.refresh();
	}

	function openSettings() {
		closeMenu();
		// The landing page has no settings modal; open it inside the app shell that does.
		if (pathname === "/") {
			router.push(getSettingsHref("/inbox", "", "appearance"), { scroll: false });
			return;
		}
		router.push(getSettingsHref(pathname, window.location.search, "appearance"), { scroll: false });
	}

	function openShortcuts() {
		if (shortcuts) {
			if (shortcuts.shortcutsPreferenceLoading || !shortcuts.shortcutsEnabled) return;
			closeMenu();
			shortcuts.openHelpModal();
			return;
		}
		setShortcutsOpen(true);
	}

	// The popover holds links, buttons and the theme radiogroup, so it is a dialog rather than a menu;
	// arrow keys still move between its controls like a menu.
	function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
		if (!open || event.defaultPrevented) return;
		const { key } = event;
		if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
		const menu = ref.current?.querySelector<HTMLElement>("#account-menu");
		if (!menu) return;
		const items = Array.from(menu.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'))
			.filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
		if (items.length === 0) return;
		const current = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
		let next: number;
		if (key === "Home") next = 0;
		else if (key === "End") next = items.length - 1;
		else if (key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
		else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
		event.preventDefault();
		event.stopPropagation();
		items[next]?.focus();
	}

	async function signOutAccount(account: BrowserAccount) {
		if (!await confirmDestructive(t("account.signOutAccountConfirm", { name: account.name, email: account.email }))) return;
		const error = await signOutBrowserAccount(account.userId);
		if (error) {
			void alertDialog(error);
			return;
		}
		setBrowserAccounts((accounts) => accounts.filter((item) => item.userId !== account.userId));
	}

	async function switchAccount(userId: string) {
		const error = await switchBrowserAccount(userId);
		closeMenu();
		if (error) {
			router.push("/login?add=1");
			return;
		}
		router.replace("/inbox");
		router.refresh();
	}

	const triggerAvatar = (
		<AccountAvatar
			name={selectedName}
			colorSeed={selectedEmail || selectedName}
			hasAvatar={selectedHasAvatar}
			avatarUrl={selectedAvatarUrl}
			placeholder={identityPending}
			onAvatarError={() => {
				if (!selectedMailbox) setHasAvatar(false);
			}}
		/>
	);

	const shortcutRows = [
		{ label: t("shortcut.searchMail"), keys: ["/"] },
		{ label: t("shortcut.commandPalette"), keys: ["⌘", "K"] },
		{ label: t("shortcut.compose"), keys: ["c"] },
		{ label: t("shortcut.cheatSheet"), keys: ["?"] },
	];

	return (
		<div className="flex items-center gap-1">
		<AppSlot app="email-client" name="inbox-sync" mailboxId={selectedMailbox?.id ?? null} />
		{!hideApps && <AppsMenu user={user} />}
		<div ref={ref} className="relative" onKeyDownCapture={onMenuKeyDown}>
			{hydrated ? (
				<button
					type="button"
					onClick={() => { if (open) closeMenu(); else { setShortcutsOpen(false); setOpen(true); } }}
					className="flex h-10 w-10 items-center justify-center rounded-full transition-colors hover:bg-surface-muted"
					aria-label={t("account.openMenu")}
					aria-haspopup="dialog"
					aria-expanded={open}
					aria-controls="account-menu"
				>
					{triggerAvatar}
				</button>
			) : (
				<Link
					href="/inbox"
					className="inline-flex h-10 w-10 items-center justify-center rounded-full transition-colors hover:bg-surface-muted"
					aria-label={t("navigation.inbox")}
				>
					{triggerAvatar}
				</Link>
			)}

			{open && (
				<div
					id="account-menu"
					role="dialog"
					aria-label={t("account.openMenu")}
					className="absolute end-0 top-12 z-[170] flex max-h-[82vh] w-[min(300px,calc(100vw-16px))] flex-col gap-0.5 overflow-y-auto rounded-panel bg-surface p-2 shadow-flyout"
				>
					{shortcutsOpen ? (
						<>
							<div className="flex h-10 items-center gap-1.5 px-0.5 pb-1 pt-0.5">
								<button
									type="button"
									onClick={() => setShortcutsOpen(false)}
									aria-label={t("common.back")}
									className="flex h-8 w-8 items-center justify-center rounded-control text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg"
								>
									<ArrowLeft size={18} />
								</button>
								<span className="text-[13.5px] font-semibold text-fg">{t("navigation.shortcuts")}</span>
							</div>
							<div className="flex flex-col gap-0.5 px-1 pb-1">
								{shortcutRows.map((row) => (
									<div key={row.label} className="flex min-h-9 items-center justify-between gap-3 px-1.5 text-[13px] text-fg">
										<span>{row.label}</span>
										<span className="inline-flex gap-0.5">
											{row.keys.map((key) => (
												<kbd key={key} className="inline-grid h-[22px] min-w-6 place-items-center rounded-md bg-field px-1.5 text-[11.5px] font-medium text-fg-secondary">{key}</kbd>
											))}
										</span>
									</div>
								))}
							</div>
						</>
					) : (
						<>
							<Link
								href="/inbox"
								onClick={closeMenu}
								className="flex min-w-0 items-center gap-2.5 px-2.5 pb-2.5 pt-2"
							>
								<AccountAvatar
									name={selectedName}
									colorSeed={selectedEmail || selectedName}
									hasAvatar={selectedHasAvatar}
									avatarUrl={selectedAvatarUrl}
									size="large"
									placeholder={identityPending}
									onAvatarError={() => {
										if (!selectedMailbox) setHasAvatar(false);
									}}
								/>
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-1.5">
										<p className="truncate text-sm font-semibold text-fg">{selectedName}</p>
										{selectedMailbox?.type === "shared" && (
											<Tooltip label={t("account.sharedInbox")}>
												<span title={t("account.sharedInbox")} aria-label={t("account.sharedInbox")} className="shrink-0 text-fg-muted">
													<UsersRound className="h-4 w-4" />
												</span>
											</Tooltip>
										)}
									</div>
									<p className="truncate text-xs text-fg-secondary">{selectedEmail}</p>
								</div>
								<Check className="h-4 w-4 shrink-0 text-accent-strong" aria-hidden="true" />
							</Link>

							<button type="button" onClick={openSettings} className={accountItemClass}>
								<Settings size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
								<span>{t("account.settings")}</span>
							</button>

							<div role="group" aria-label={t("settings.nav.appearance")} className="flex flex-col gap-1.5 py-1">
								<div className="flex min-h-9 items-center gap-2.5 px-2.5">
									<Palette size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
									<span className="text-[13.5px] text-fg">{t("settings.nav.appearance")}</span>
								</div>
								<SegmentedControl
									label={t("settings.theme.label")}
									size="sm"
									fill
									value={themePreference}
									onChange={saveThemePreference}
									options={[
										{ value: "light", label: t("settings.theme.light") },
										{ value: "dark", label: t("settings.theme.dark") },
										{ value: "system", label: t("settings.theme.system") },
									]}
								/>
							</div>

							{shortcutsEntryVisible && (
								<button type="button" onClick={openShortcuts} className={accountItemClass}>
									<Keyboard size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
									<span>{t("navigation.shortcuts")}</span>
								</button>
							)}

							<a href={supportUrl} target="_blank" rel="noopener noreferrer" onClick={closeMenu} className={accountItemClass}>
								<HelpCircle size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
								<span>{t("account.support")}</span>
							</a>

							{otherMailboxes.length > 0 && (
								<div className="mt-1 border-t border-line-subtle pt-1">
									<button
										type="button"
										onClick={() => setInboxesOpen((value) => !value)}
										aria-expanded={inboxesOpen}
										className="flex min-h-9 w-full items-center justify-between rounded-control px-2.5 text-xs font-medium text-fg-secondary transition-colors hover:bg-surface-muted"
									>
										{t("account.inboxes", { count: otherMailboxes.length })}
										<ChevronDown size={16} className={cn("transition-transform", inboxesOpen && "rotate-180")} aria-hidden="true" />
									</button>
									{inboxesOpen && otherMailboxes.map((mailbox) => {
										const mailboxCount = counts.mailboxes.find((count) => count.mailboxId === mailbox.id);
										return (
											<MailboxAccountRow
												key={mailbox.id}
												mailbox={mailbox}
												unread={mailboxCount?.unread ?? 0}
												avatarUrl={mailboxAvatarUrls[mailbox.id]}
												onSelect={() => {
													setSelectedMailbox(mailbox);
													closeMenu();
													router.push("/inbox");
												}}
											/>
										);
									})}
								</div>
							)}

							{(otherAccounts.length > 0 || user?.role === "admin") && <div className="my-1 h-px bg-line-subtle" />}

							{otherAccounts.length > 0 && (
								<div className="flex flex-col gap-0.5">
									<p className="px-2.5 pb-0.5 pt-1 text-xs font-medium text-fg-muted">{t("account.otherAccounts")}</p>
									{otherAccounts.map((account) => (
										<div key={account.userId} className="group flex items-center rounded-control transition-colors hover:bg-surface-muted focus-within:bg-surface-muted">
											<button
												type="button"
												onClick={() => void switchAccount(account.userId)}
												className="flex min-h-10 min-w-0 flex-1 items-center gap-3 px-2.5 text-left max-md:min-h-11"
											>
												<AccountAvatar
													name={account.name}
													colorSeed={account.email}
													hasAvatar={account.hasAvatar}
													avatarUrl={`/api/auth/accounts/${account.userId}/avatar`}
												/>
												<div className="min-w-0 flex-1">
													<p className="truncate text-[13.5px] font-medium text-fg">{account.name}</p>
													<p className="truncate text-xs text-fg-secondary">{account.email}</p>
												</div>
											</button>
											<Tooltip label={t("account.signOut")}>
												<button
													type="button"
													onClick={() => void signOutAccount(account)}
													className="me-1.5 flex size-8 shrink-0 items-center justify-center rounded-control text-fg-secondary opacity-0 transition-opacity hover:bg-surface-muted hover:text-fg focus-visible:opacity-100 group-hover:opacity-100"
													aria-label={t("account.signOut")}
												>
													<LogOut size={16} />
												</button>
											</Tooltip>
										</div>
									))}
								</div>
							)}

							<Link href="/login?add=1" onClick={closeMenu} className={accountItemClass}>
								<UserPlus size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
								<span>{t("account.addAnother")}</span>
							</Link>

							{user?.role === "admin" && (
								<Link
									href="/admin"
									onClick={closeMenu}
									aria-current={adminActive ? "page" : undefined}
									className={cn(accountItemClass, adminActive && "bg-accent-selected font-semibold")}
								>
									<ShieldCheck size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
									<span>{t("account.admin")}</span>
									{adminActive && <Check className="ms-auto h-4 w-4 text-accent-strong" aria-hidden="true" />}
								</Link>
							)}

							<div className="my-1 h-px bg-line-subtle" />

							<button type="button" onClick={() => void logout()} className={accountItemClass}>
								<LogOut size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
								<span>{t("account.signOut")}</span>
							</button>
						</>
					)}
				</div>
			)}
		</div>
		</div>
	);
}
