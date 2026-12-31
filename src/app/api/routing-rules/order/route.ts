import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { requireUser } from "@/lib/auth/cookies";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { listMailboxRules } from "@/lib/email/routing";
import { readJsonObject } from "@/lib/http/request";

export async function PUT(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject(request).catch(() => null) as Record<string, unknown> | null;
	const mailboxId = typeof body?.mailboxId === "string" ? body.mailboxId : "";
	const rawRuleIds = Array.isArray(body?.ruleIds) ? body.ruleIds : null;
	const ruleIds = rawRuleIds ? rawRuleIds.filter((id): id is string => typeof id === "string" && id.length > 0) : null;
	if (!mailboxId || !ruleIds || !rawRuleIds || ruleIds.length !== rawRuleIds.length) {
		return NextResponse.json({ error: "mailboxId and ruleIds are required", code: "invalid_request" }, { status: 400 });
	}
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Mailbox not found", code: "mailbox_not_found" }, { status: 404 });
	}
	const rules = await listMailboxRules(db, mailboxId);
	const byId = new Map(rules.map((rule) => [rule.id, rule]));
	const unique = new Set(ruleIds);
	if (unique.size !== rules.length || ruleIds.length !== rules.length || [...unique].some((id) => !byId.has(id))) {
		return NextResponse.json({ error: "The order must list every rule of this mailbox once", code: "order_conflict" }, { status: 409 });
	}
	// Running order is priority descending; first in the list gets the highest priority.
	const priorities = ruleIds.map((id, index) => ({ id, priority: ruleIds.length - index }));
	// Two parameters per row plus the mailbox id: 45 rows stay under D1's 100 bound parameters.
	for (let offset = 0; offset < priorities.length; offset += 45) {
		const chunk = priorities.slice(offset, offset + 45);
		const branches = sql.join(chunk.map((entry) => sql`when ${entry.id} then ${entry.priority}`), sql` `);
		await db.run(sql`update routing_rules set priority = case id ${branches} else priority end where mailbox_id = ${mailboxId}`);
	}
	return NextResponse.json({ ok: true });
}
