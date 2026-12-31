import Link from "next/link";
import type { DragEvent, ReactNode } from "react";
import { useRef, useState } from "react";

import { cn } from "@/lib/utils";
import { usePathname, useRouter } from "next/navigation";
import { getMessageDragData } from "@/lib/messages/drag-utils";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { useConversationView } from "@/components/messages/use-conversation-view";
import { useSelectedMailbox } from "./mailbox-provider";
import { useSidebar } from "./sidebar-state";
import { Edit02, MoreVerticalOutline } from "./icons";
import { AppIcon, DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, IconButton } from "@/design-system";
import { useCompose } from "./compose/compose-context";
import { Tooltip } from "./ui/tooltip";
import { FULL_ROUTE_PREFETCH } from "@/lib/navigation/prefetch";
import { preloadMailboxPage } from "./components-nav-utils";
import type { NavLink } from "./components-nav-types";

type Props = {
  link: NavLink,
  iconClassName?: string,
  labelClassName?: string,
  /** A long name: one line cut short with a mouse (full on hover), always full on touch. */
  wrap?: boolean,
  /** Shows an edit button on hover. */
  onEdit?: () => void,
  editLabel?: string,
  /** Items of a 3 dots menu shown on hover, in place of the edit button. */
  menu?: ReactNode,
  menuLabel?: string,
  boldActive?: boolean
}
export function NavItem({ link, iconClassName, labelClassName, wrap, onEdit, editLabel, menu, menuLabel, boldActive = true }: Props) {
  const pathname = usePathname();
  const router = useRouter();
  const { openComposer } = useCompose();
  const { selectedMailbox } = useSelectedMailbox();
  const { minimal } = useSidebar();
  const { query } = useMailSearch();
  const [conversationView] = useConversationView();
  const [dragOver, setDragOver] = useState(false);
  const prefetchedKey = useRef<string | null>(null);

  if (!link.href) {
    return <span className="flex-1" />;
  }

  const Icon = link.icon;
  if (!Icon && !link.image && !link.dotColor) return null;
  const active = pathname === link.href || pathname.startsWith(`${link.href}/`);
  const hasAction = !!(menu || onEdit);
  const count = typeof link.count === "number" && link.count > 0 ? link.count : null;
  const classes = cn(
    "relative flex h-9 min-w-0 shrink-0 items-center gap-3 rounded-control px-2.5 text-sm font-normal tracking-[-0.003em] text-fg transition-colors",
    !link.primary && "max-md:h-11",
    minimal && "relative mx-auto h-10 w-10 justify-center rounded-full px-0",
    active ? "bg-accent-selected font-medium" : "hover:bg-surface-muted",
    hasAction && "group-hover/nav:bg-surface-muted",
    hasAction && active && "group-hover/nav:bg-accent-selected",
    link.dragActive && !link.dropAllowed && "opacity-40",
    link.dragActive && link.dropAllowed && !dragOver && "bg-accent-tint",
    dragOver && "bg-accent-tint text-fg ring-1 ring-focus",
    link.primary && "mb-3 h-12 w-full rounded-field bg-primary px-4 text-[15px] font-semibold tracking-[-0.006em] text-white shadow-none hover:bg-primary-hover",
    link.primary && minimal && "h-11 w-11 rounded-field px-0",
    wrap && !minimal && "h-auto min-h-9 items-start py-2",
    boldActive && active && "font-semibold",
  );
  const dropProps = link.onMessageDrop
    ? {
      onDragEnter: (event: DragEvent) => {
        if (link.dropAllowed === false && !getMessageDragData(event.dataTransfer)) return;
        event.preventDefault();
        setDragOver(true);
      },
      onDragOver: (event: DragEvent) => {
        if (link.dropAllowed === false && !getMessageDragData(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDragOver(true);
      },
      onDragLeave: () => setDragOver(false),
      onDrop: (event: DragEvent) => {
        const payload = getMessageDragData(event.dataTransfer);
        setDragOver(false);
        if (!payload) return;
        event.preventDefault();
        link.onMessageDrop?.(payload.messageIds);
      },
    }
    : {};
  const iconNode = (size: number, extra?: string) => (link.dotColor ? (
    <span className={cn("grid size-[18px] shrink-0 place-items-center", extra)} aria-hidden="true">
      <span className="size-2.5 rounded-full" style={{ backgroundColor: link.dotColor }} />
    </span>
  ) : link.image ? (
    <AppIcon src={link.image} className={cn("size-5 shrink-0 md:size-4.5", extra)} />
  ) : Icon ? (
    <span className={cn("grid size-[18px] shrink-0 place-items-center", extra)}>
      <Icon
        style={link.primary ? undefined : { color: link.iconColor }}
        size={size}
        strokeWidth={1.9}
        weight={active && !link.primary ? "fill" : undefined}
        className={cn("shrink-0", link.primary ? "text-white" : active ? "text-fg" : "text-fg-muted", iconClassName)}
      />
    </span>
  ) : null);

  if (Icon && link.href === "/compose") {
    const composeButton = (
      <button
        type="button"
        onClick={() => openComposer()}
        className={cn(classes, !minimal && "px-4 text-left", minimal && "px-0")}
        aria-label={minimal ? link.label : undefined}
        {...dropProps}
      >
        {iconNode(20)}
        {!minimal && <span className={cn("flex-1 truncate", labelClassName)}>{link.label}</span>}
        {!minimal && count && (
          <span className={cn("ms-auto shrink-0 text-xs font-medium tabular-nums", link.primary ? "text-white/85" : "text-fg-secondary")}>
            {count > 99 ? "99+" : count}
          </span>
        )}
        {minimal && count && (
          <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold leading-4 text-white">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </button>
    );
    return minimal && link.label ? <Tooltip label={link.label} placement="right" className="mx-auto">{composeButton}</Tooltip> : composeButton;
  }

  function prefetch() {
    if (!link.preloadMessages || active || !link.href) return;
    const key = [link.href, selectedMailbox?.id ?? "", query, conversationView].join("\u0000");
    if (prefetchedKey.current === key) return;
    prefetchedKey.current = key;
    router.prefetch(link.href, FULL_ROUTE_PREFETCH);
    void preloadMailboxPage(link.href, selectedMailbox?.id, { query, grouped: conversationView })
      .catch(() => { prefetchedKey.current = null; });
  }

  const navLink = (
    <Link
      href={link.href}
      // The whole page ahead of the click: by default only an empty frame is fetched and the click waits for the rest.
      prefetch={true}
      onPointerEnter={prefetch}
      onFocus={prefetch}
      aria-current={active ? "page" : undefined}
      aria-label={minimal ? (count ? `${link.ariaLabel ?? link.label}, ${count}` : (link.ariaLabel ?? link.label)) : link.ariaLabel}
      className={cn(classes, hasAction && !minimal && !count && "[@media(hover:hover)]:pr-11")}
      {...dropProps}
    >
      {iconNode(18)}
      {dragOver && link.dropHint && (
        <span role="status" className="pointer-events-none absolute start-5 top-[calc(100%+2px)] z-50 max-w-[172px] truncate rounded-lg bg-fg px-2.5 py-1.5 text-xs font-medium text-canvas shadow-flyout">
          {link.dropHint}
        </span>
      )}
      {!minimal && <span className={cn("min-w-0 flex-1 truncate text-sm", wrap && "wrap-break-words leading-5 pointer-fine:truncate pointer-fine:group-hover/nav:whitespace-normal pointer-fine:group-focus-within/nav:whitespace-normal", labelClassName)}>{link.label}</span>}
      {!minimal && count && (
        <span className={cn("ms-auto shrink-0 text-xs font-medium tabular-nums text-fg-secondary", active && "font-semibold text-fg", wrap && "py-0 leading-5", hasAction && "[@media(hover:hover)]:group-focus-within/nav:invisible [@media(hover:hover)]:group-hover/nav:invisible")}>
          {count > 99 ? "99+" : count}
        </span>
      )}
      {minimal && count && (
        <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold leading-4 text-white">
          {count > 99 ? "99+" : count}
        </span>
      )}
    </Link>
  );

  if (hasAction && !minimal) {
    // The button sits beside the link, since a link cannot contain a button.
    return (
      <div className="group/nav relative">
        {navLink}
        {menu ? (
          // Portal events still bubble here, so this also keeps a press in the menu from dragging the row.
          <span onPointerDown={(event) => event.stopPropagation()}>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <IconButton
                  aria-label={menuLabel ?? link.label ?? ""}
                  title={menuLabel}
                  className="pointer-events-none absolute end-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center p-0 opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/nav:pointer-events-auto group-hover/nav:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 [@media(hover:none)]:hidden"
                >
                  <MoreVerticalOutline size={14} weight="fill" aria-hidden="true" />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right" align="start" className="min-w-40">{menu}</DropdownMenuContent>
            </DropdownMenu>
          </span>
        ) : (
          <button
            type="button"
            onClick={onEdit}
            aria-label={editLabel}
            title={editLabel}
            className="pointer-events-none absolute end-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-control text-fg-secondary opacity-0 hover:bg-surface hover:text-fg focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/nav:pointer-events-auto group-hover/nav:opacity-100 [@media(hover:none)]:hidden"
          >
            <Edit02 size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  return (
    <>
      {minimal && link.label ? <Tooltip label={link.label} placement="right" className="mx-auto">{navLink}</Tooltip> : navLink}
    </>
  );
}
