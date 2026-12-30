"use client";

import packageJson from "../../package.json";
import { useSidebar } from "./sidebar-state";
import { useShortcuts } from "./shortcuts";
import { Keyboard } from "@/components/icons";
import { useLanguage } from "./language-provider";

export function SidebarFooter() {
	const { t } = useLanguage();
	const { minimal } = useSidebar();
	const { openHelpModal, shortcutsEnabled, shortcutsPreferenceLoading } = useShortcuts();
	if (minimal) return null;

  return (
    <div className="px-3 pt-3 flex flex-col gap-2">
      {shortcutsEnabled && !shortcutsPreferenceLoading && (
        <button
          type="button"
          onClick={openHelpModal}
          className="flex h-9 w-full items-center justify-between rounded-control px-2.5 text-[13px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg"
        >
          <span className="flex items-center gap-2">
            <Keyboard className="h-4 w-4 text-fg-muted" />
            {t("navigation.shortcuts")}
          </span>
          <kbd className="inline-grid h-[22px] min-w-6 place-items-center rounded-md bg-field px-1.5 text-[11.5px] font-medium text-fg-secondary">
            ?
          </kbd>
        </button>
      )}
      <PoweredBy />
    </div>
  );
}

/** The "Powered by Mailflare vX" credit, shared by the mail and Drive sidebars. */
export function PoweredBy({ className = "px-1" }: { className?: string }) {
	const { t } = useLanguage();
	return (
      <p className={`${className} truncate whitespace-nowrap text-[11px] text-fg-muted`}>
        {t("navigation.poweredBy")}{" "}
        <a
          href={`https://cowork.inc/?ref=${typeof window !== "undefined" ? location.hostname : ""}&v=${packageJson.version}`}
          target="_blank"
          className="text-fg-muted hover:underline"
          rel="noreferrer"
        >
          Mailflare v{packageJson.version}
        </a>
      </p>
	);
}
