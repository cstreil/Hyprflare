import { requireSessionUser } from "@/lib/api/auth";
import { getOnApps, getVisibleApps } from "@/lib/apps/availability";
import { getEnv } from "@/lib/cloudflare";
import { forgetPluginStates } from "@/lib/plugins/state";

/** `apps`: what this account can open (what the installation has on, narrowed by its own switches). `on`: the ids the installation has on. */
export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	// Browsers ask at most every 30 seconds, and right after an app was switched; that answer must not be an old one.
	forgetPluginStates(env);
	const apps = await getVisibleApps(env, auth.user);
	return Response.json({ apps, on: await getOnApps(env) }, { headers: { "Cache-Control": "no-store" } });
}
