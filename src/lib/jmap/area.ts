import type { AppDatabase } from "@/db";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { isAppAvailable } from "@/lib/apps/availability";
import { buildPlugins } from "@/lib/plugins/host";

/*
 * Shared JMAP area contract: the Email app hosts JMAP and asks each app's
 * `jmap.areas` register entry for its objects and methods. Calendar and
 * Contacts each provide one adapter.
 */

export type JmapAreaName = "contacts" | "calendars";
export type JmapMethodError = { type: string; description?: string; [key: string]: unknown };
export type JmapMethodResult = Record<string, unknown> | JmapMethodError;
export type JmapBlob = { body: ReadableStream | ArrayBuffer; type: string; name: string | null; size: number };
export type JmapAreaContext = {
  env: CloudflareEnv; db: AppDatabase; auth: ApiAuthResult;
  accountId: string; userId: string; origin: string;
  using: readonly string[]; createdIds: Record<string, string>;
  /** Per (request, area); shared by read-only calls, null while a write runs. */
  memo: Record<string, unknown> | null;
};
export type JmapAreaMethod = (ctx: JmapAreaContext, args: Record<string, unknown>) => Promise<JmapMethodResult>;
/** Extra standard capability URNs an area advertises beside `capability` while it is visible (e.g. calendars:parse). */
export type JmapAreaExtraCapability = {
	capability: string;
	sessionCapability?: Record<string, unknown>;
	accountCapability?: Record<string, unknown>;
	/** Advertise the capability in primaryAccounts too (for account-bound vendor capabilities). */
	primaryAccount?: boolean;
};
export type JmapAreaAdapter = {
	area: JmapAreaName;
	capability: string;                         // standard URN, no custom capability
	sessionCapability?: Record<string, unknown>;// default {}
	extraCapabilities?: readonly JmapAreaExtraCapability[];
	eventTypes: readonly string[];              // e.g. AddressBook, ContactCard
  accountCapability(ctx: JmapAreaContext): Promise<Record<string, unknown> | null>; // null hides area
  methods: Record<string, JmapAreaMethod>;    // standard names only
  collectionId(ctx: JmapAreaContext): string; // card:<userId> / cal:<userId> for the shared probe
  states(ctx: JmapAreaContext): Promise<Record<string, string>>;
  beforeRead?(ctx: JmapAreaContext): Promise<void>;
  readBlob?(ctx: JmapAreaContext, blobId: string): Promise<JmapBlob | null>;
};
export type JmapAreaEntry = { area: JmapAreaName; load: () => Promise<JmapAreaAdapter> };

const APP_OF: Record<JmapAreaName, string> = { contacts: "app-contacts", calendars: "app-calendar" };
const loaded = new Map<JmapAreaName, JmapAreaAdapter>();

/** The adapter of an area whose app is built and on, else null. */
export async function loadJmapArea(
	env: CloudflareEnv,
	area: JmapAreaName,
	user?: { id?: string; calendarEnabled?: boolean | null },
): Promise<JmapAreaAdapter | null> {
	// `user` is part of the shared signature; app visibility for the account is
	// decided by accountCapability(ctx), so hidden areas still expose their
	// method names for accountNotSupportedByMethod.
	void user;
	if (!(await isAppAvailable(env, APP_OF[area]))) return null;
	const entry = buildPlugins().find((plugin) => plugin.id === APP_OF[area])?.registers?.["jmap.areas"]?.find((item) => item.area === area);
	if (!entry) return null;
	let adapter = loaded.get(area);
	if (!adapter) {
		adapter = await entry.load();
		loaded.set(area, adapter);
	}
	return adapter;
}

/** For tests that swap an app's register entry between cases. */
export function clearJmapAreaCache(): void {
	loaded.clear();
}
