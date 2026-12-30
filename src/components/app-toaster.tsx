"use client";

import { Toaster } from "react-hot-toast";
import { useIsMobile } from "./sidebar-mobile-utils";

/** The app's react-hot-toast outlet: themed for light and dark, at the top on phones. */
export function AppToaster() {
	const mobile = useIsMobile();
	return (
		<Toaster
			position={mobile ? "bottom-center" : "bottom-left"}
			containerClassName="text-sm"
			containerStyle={mobile
				? { bottom: "calc(var(--app-bar-height, 0px) + env(safe-area-inset-bottom, 0px) + 12px)" }
				: { bottom: "24px", left: "calc(var(--app-rail-width, 0px) + 24px)" }}
			toastOptions={{
				style: {
					background: "var(--color-surface)",
					color: "var(--color-fg)",
					borderRadius: "12px",
					boxShadow: "var(--shadow-toast)",
					fontSize: "13.5px",
					fontWeight: 500,
					minHeight: "48px",
					padding: "8px 10px 8px 18px",
					maxWidth: mobile ? "calc(100vw - 24px)" : "calc(100vw - var(--app-rail-width, 0px) - 48px)",
				},
			}}
		/>
	);
}
