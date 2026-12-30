import type { MenuApp } from "@/lib/apps/availability-utils";

/** The main apps the bottom bar prefers, in order; apps beyond the bar open in the "More" sheet. */
export const PHONE_APP_IDS = ["app-email", "app-calendar", "app-contacts", "app-drive"] as const;

/** Bottom bar geometry: 56 px per item and 4 px padding on each side (`max-lg:px-1`). */
export const BAR_ITEM_MIN_WIDTH = 56;
export const BAR_HORIZONTAL_PADDING = 8;

export type PhoneBarLayout = {
	primary: MenuApp[];
	extra: MenuApp[];
	more: boolean;
};

/**
 * Which apps fit on the bottom bar at a viewport width. The assistant button takes one place and
 * the "More" item another whenever apps are left over. At 360 px six items still get at least
 * 56 px each, so Mail, Calendar, Contacts, Drive, More and the assistant fit; on narrower
 * screens Drive moves into "More".
 */
export function getPhoneBarApps(entries: MenuApp[], viewportWidth = 360): PhoneBarLayout {
	const totalSlots = Math.max(1, Math.floor((viewportWidth - BAR_HORIZONTAL_PADDING) / BAR_ITEM_MIN_WIDTH));
	const preferred = PHONE_APP_IDS.flatMap((id) => {
		const app = entries.find((entry) => entry.id === id);
		return app ? [app] : [];
	});
	for (const entry of entries) if (!preferred.includes(entry)) preferred.push(entry);

	let appSlots = Math.max(1, Math.min(PHONE_APP_IDS.length, totalSlots - 1));
	let primary = preferred.slice(0, appSlots);
	let extra = entries.filter((entry) => !primary.includes(entry));
	while (extra.length > 0 && primary.length + 2 > totalSlots && primary.length > 1) {
		appSlots -= 1;
		primary = preferred.slice(0, appSlots);
		extra = entries.filter((entry) => !primary.includes(entry));
	}
	return { primary, extra, more: extra.length > 0 };
}
