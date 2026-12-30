import { authFetch, clearClientSessionToken, setClientSessionToken } from "@/lib/auth/client";
import { setAppBadgeCount } from "@/lib/push/app-badge";

const RECENT_SEARCHES_PREFIX = "mailflare:recent-searches:";

/** Forgets recent search terms stored in this browser, for every account or for one removed account. */
export function clearRecentSearchStorage(userId?: string): void {
	try {
		if (typeof localStorage === "undefined") return;
		if (userId !== undefined) {
			localStorage.removeItem(`${RECENT_SEARCHES_PREFIX}${userId || "anonymous"}`);
			return;
		}
		for (let index = localStorage.length - 1; index >= 0; index -= 1) {
			const key = localStorage.key(index);
			if (key?.startsWith(RECENT_SEARCHES_PREFIX)) localStorage.removeItem(key);
		}
	} catch {
		// Private windows can refuse storage; clearing is best effort.
	}
}

/** Returns true when another signed-in account on this browser took over. */
export async function logoutClientSession(): Promise<boolean> {
	let nextToken: string | undefined;
	try {
		const response = await authFetch("/api/auth/logout", {
			method: "POST",
			redirectOnUnauthorized: false,
		});
		nextToken = ((await response.json().catch(() => null)) as { token?: string } | null)?.token;
	} catch {
		// Local logout must complete even when the server request is unavailable.
	} finally {
		clearClientSessionToken();
		clearRecentSearchStorage();
		setAppBadgeCount(0);
	}
	if (!nextToken) return false;
	setClientSessionToken(nextToken);
	return true;
}
