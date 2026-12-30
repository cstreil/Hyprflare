"use client";

import clsx from "clsx";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Sparkles } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { headerButtonClass } from "@/components/page-header-utils";
import { useAppRail } from "@/components/app-rail";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { useSidebar } from "@/components/sidebar-state";
import { ToolbarButton } from "@/design-system";
import { cn } from "@/lib/utils";
import { useDashboardState } from "@/app/(dashboard)/dashboard-state";
import { useAssistantAvailability } from "@/app/(dashboard)/use-assistant-availability";
import { AgentPanel } from "./agent-panel";
import type { AgentDraftPrompt, AgentPanelContext } from "./types";

/** Width of the assistant panel; the mock-up's 12 px panel beside the reader. */
export const ASSISTANT_PANEL_WIDTH = 380;
/** Below this reader width the assistant overlays the reader instead of squeezing it. */
export const ASSISTANT_OVERLAY_WIDTH = 440;
/** Below this reader width the shell should collapse its navigation while the assistant is open. */
export const ASSISTANT_NAV_COLLAPSE_WIDTH = 480;

export type AssistantLayoutInput = {
	viewportWidth: number;
	/** App rail column (0 on phones). */
	railWidth?: number;
	/** Expanded navigation column, or 0 when hidden. */
	navWidth?: number;
	/** Message list column (0 for shells without one). */
	listWidth?: number;
	assistantWidth?: number;
	/** Gap between the panels of the workspace. */
	gap?: number;
	/** Outer padding of the workspace. */
	padding?: number;
};

/**
 * How much room the reader keeps while the assistant is open, and whether the shell should overlay the assistant
 * or collapse its navigation to make room. Pure, so a shell can pass its own widths; the hook returns the defaults.
 */
export function getAssistantLayout({ viewportWidth, railWidth = 72, navWidth = 208, listWidth = 384, assistantWidth = ASSISTANT_PANEL_WIDTH, gap = 8, padding = 16 }: AssistantLayoutInput) {
	const readerWidth = viewportWidth - railWidth - navWidth - listWidth - assistantWidth - gap * 2 - padding;
	return {
		readerWidth,
		overlay: readerWidth < ASSISTANT_OVERLAY_WIDTH,
		collapseNav: readerWidth < ASSISTANT_NAV_COLLAPSE_WIDTH,
	};
}

// Mail search (or any other screen) can ask the mounted assistant panel to open with a prompt, without prop drilling.
const promptListeners = new Set<(text: string) => void>();

/** Opens the mounted assistant with a prepared prompt. Returns false when no assistant panel is mounted. */
export function promptAssistant(text: string): boolean {
	if (!text.trim() || promptListeners.size === 0) return false;
	for (const listener of promptListeners) listener(text);
	return true;
}

const subscribeResize = (onChange: () => void) => {
	window.addEventListener("resize", onChange);
	return () => window.removeEventListener("resize", onChange);
};
const viewportWidthSnapshot = () => window.innerWidth;
const viewportWidthServer = () => 1440;

function useViewportWidth() {
	return useSyncExternalStore(subscribeResize, viewportWidthSnapshot, viewportWidthServer);
}

/**
 * Header button that opens and closes the AI assistant. The state is passed in: every `useDashboardState` call keeps
 * its own copy, so the button must share the one that drives the panel.
 *
 * When the app rail is shown the button moves into the rail's assistant slot, so every shell gets it without
 * changing its header.
 */
export function AssistantButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
	const { t } = useLanguage();
	const rail = useAppRail();
	const label = open ? t("agent.assistant.close") : t("agent.assistant.open");
	if (rail.active) {
		if (!rail.slot) return null;
		return createPortal(
			<button
				type="button"
				onClick={onToggle}
				aria-label={label}
				aria-expanded={open}
				aria-controls="email-assistant-panel"
				title={label}
				className={cn(
					"relative flex flex-col items-center justify-center gap-0.5 text-fg-muted transition-colors hover:text-fg",
					"max-lg:order-6 max-lg:h-14 max-lg:min-w-0 max-lg:flex-1 lg:h-14 lg:w-16",
					open && "text-fg",
				)}
			>
				<span className={cn(
					"grid place-items-center rounded-[10px] transition-colors max-lg:h-7 max-lg:w-12 max-lg:rounded-lg lg:h-8 lg:w-12",
					open ? "bg-accent-selected text-accent" : "text-accent hover:bg-surface-muted",
				)}>
					<Sparkles size={22} weight={open ? "fill" : undefined} aria-hidden="true" />
				</span>
				<span className={cn("max-w-full truncate text-[11px] font-medium leading-3.5", open && "font-semibold")}>{t("agent.panel.assistant")}</span>
			</button>,
			rail.slot,
		);
	}
	return (
		<ToolbarButton label={label} icon={<Sparkles className="h-5 w-5" />} className={cn(headerButtonClass, open && "bg-accent-selected text-accent-strong")} onClick={onToggle} aria-expanded={open} aria-controls="email-assistant-panel" />
	);
}

/** Header button and side panel of the AI assistant, for layouts to place. */
export function useAssistantPanel(panelClassName?: string, context?: AgentPanelContext, options?: { flush?: boolean; width?: number; listWidth?: number }) {
	const { assistantOpen, setAssistantOpen, assistantFullSize, setAssistantFullSize } = useDashboardState();
	const [draftPrompt, setDraftPrompt] = useState<AgentDraftPrompt>();
	const enabled = useAssistantAvailability();
	const mobile = useIsMobile();
	const sidebar = useSidebar();
	const viewportWidth = useViewportWidth();
	const visible = enabled === true && assistantOpen;
	const covering = visible && assistantFullSize;
	const navWidth = mobile ? 0 : sidebar.minimal ? sidebar.collapsedWidth : sidebar.width;
	const fit = getAssistantLayout({ viewportWidth, navWidth, listWidth: options?.listWidth });
	// Auto-collapse and release look at the expanded navigation, so collapsing does not immediately release itself.
	const expandedFit = getAssistantLayout({ viewportWidth, navWidth: mobile ? 0 : sidebar.width, listWidth: options?.listWidth });
	const collapseNav = expandedFit.collapseNav && !mobile;

	useEffect(() => {
		if (enabled === false && (assistantOpen || assistantFullSize)) {
			setAssistantOpen(false);
			setAssistantFullSize(false);
		}
	}, [enabled, assistantOpen, assistantFullSize, setAssistantOpen, setAssistantFullSize]);

	const openWithPrompt = useCallback((text: string) => {
		if (enabled !== true) return;
		setDraftPrompt({ text });
		setAssistantFullSize(false);
		setAssistantOpen(true);
	}, [enabled, setAssistantFullSize, setAssistantOpen]);

	useEffect(() => {
		promptListeners.add(openWithPrompt);
		return () => { promptListeners.delete(openWithPrompt); };
	}, [openWithPrompt]);

	const exitFullSize = useCallback(() => setAssistantFullSize(false), [setAssistantFullSize]);
	const button = enabled && <AssistantButton open={assistantOpen} onToggle={() => { setAssistantOpen((current) => !current); setAssistantFullSize(false); }} />;
	const flush = options?.flush === true;
	const panelWidth = options?.width ?? ASSISTANT_PANEL_WIDTH;
	const overlay = flush && fit.overlay;

	const panel = (
		<aside
			className={clsx(
				"min-h-0 min-w-0 shrink-0 overflow-hidden",
				visible
					? mobile
						? "fixed inset-0 z-[95] h-dvh w-full p-0"
						: flush
							? assistantFullSize
								? "absolute top-0 end-4 bottom-4 start-0 z-40 p-0"
								: overlay
									? "absolute top-0 end-4 bottom-4 z-30 p-0 shadow-flyout"
									: "relative ms-2 p-0"
							: ["pr-2 pb-2", assistantFullSize ? "pl-0" : "pl-4"]
					: "p-0 opacity-0",
				panelClassName,
			)}
			style={{ width: visible ? (mobile ? "100%" : flush && assistantFullSize ? "auto" : flush && overlay ? `min(${panelWidth}px, calc(100% - 16px))` : `min(${panelWidth}px, 100%)`) : "0px" }}
			aria-hidden={!visible}
			inert={!visible}
		>
			{enabled && <AgentPanel open={visible} fullSize={assistantFullSize} onToggleFullSize={() => setAssistantFullSize((current) => !current)} onClose={() => { setAssistantOpen(false); setAssistantFullSize(false); }} context={context} draftPrompt={draftPrompt} />}
		</aside>
	);

	return { button, panel, enabled, visible, covering, openWithPrompt, exitFullSize, narrow: fit.overlay, collapseNav, fit };
}
