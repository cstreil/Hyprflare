import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { routingRules } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { requireUser } from "@/lib/auth/cookies";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { selectRoutingRules } from "@/lib/email/routing";
import { readJsonObject } from "@/lib/http/request";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { authorizeSecurityChange } from "@/lib/auth/webauthn/authorize";
import { authError } from "@/lib/http/auth-error";
import { forwardTargetChanged, isExternalForwardTarget } from "@/lib/routing/forward-proof";
import { recordActivity } from "@/lib/activity/record";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject(request).catch(() => null);
	if (!body || typeof body.enabled !== "boolean") {
		return NextResponse.json({ error: "enabled must be true or false", code: "invalid_request" }, { status: 400 });
	}
	const db = getDb(env);
	const [rule] = await selectRoutingRules(db, eq(routingRules.id, id), [], 1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId) {
		return NextResponse.json({ error: "Rule not found", code: "rule_not_found" }, { status: 404 });
	}
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Rule not found", code: "rule_not_found" }, { status: 404 });
	}
	// Turning on a forward to an outside address opens a way out of the account again: fresh proof.
	const enabling = body.enabled === true && rule.enabled === false;
	if (enabling && rule.action === "forward" && rule.forwardTo?.trim()
		&& forwardTargetChanged(rule, { ...rule, enabled: true, action: rule.action, forwardTo: rule.forwardTo })
		&& await isExternalForwardTarget(db, user, rule.forwardTo)
		&& !(await authorizeSecurityChange(
			env,
			user,
			getSessionTokenFromRequestHeaders(request),
			{ password: typeof body.password === "string" ? body.password : undefined, stepUpToken: typeof body.stepUpToken === "string" ? body.stepUpToken : undefined, code: typeof body.code === "string" ? body.code : undefined },
			"routing.forward",
		))) {
		return authError("verification_failed", 401);
	}
	await db.update(routingRules).set({ enabled: body.enabled }).where(eq(routingRules.id, id));
	await recordActivity(env, { type: "routing_rule.changed", actorUserId: user.id, mailboxId: rule.mailboxId, metadata: { ruleId: id, enabled: body.enabled }, request });
	return NextResponse.json({ ok: true, enabled: body.enabled });
}
