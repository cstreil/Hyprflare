import { cookies } from "next/headers";

const SESSION_COOKIE = "ep_session";

/**
 * Whether the request carries a session cookie, so the app rail and the space it reserves are in the
 * server HTML already. The session is still verified by the auth guard; a stale cookie only shows the
 * rail behind the loading splash until that check finishes.
 */
export async function getInitialSignedIn(): Promise<boolean> {
	try {
		const jar = await cookies();
		return !!jar.get(SESSION_COOKIE)?.value;
	} catch {
		return false;
	}
}
