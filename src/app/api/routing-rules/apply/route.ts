import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { requireUser } from "@/lib/auth/cookies";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { readJsonObject } from "@/lib/http/request";
import { RuleApplyError, applyRoutingRules } from "@/lib/email/rule-apply";

export async function POST(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject(request).catch(() => null);
	const mailboxId = typeof body?.mailboxId === "string" ? body.mailboxId : "";
	if (!mailboxId) {
		return NextResponse.json({ error: "mailboxId is required", code: "invalid_request" }, { status: 400 });
	}
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Mailbox not found", code: "mailbox_not_found" }, { status: 404 });
	}
	try {
		const result = await applyRoutingRules(env, user, mailboxId, {
			ruleIds: Array.isArray(body?.ruleIds) ? body.ruleIds : undefined,
			definition: body?.definition,
			scope: typeof body?.scope === "string" ? body.scope : "",
			dryRun: body?.dryRun === true,
			cursor: typeof body?.cursor === "string" ? body.cursor : null,
		});
		return NextResponse.json(result);
	} catch (error) {
		if (error instanceof RuleApplyError) {
			return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
		}
		throw error;
	}
}
