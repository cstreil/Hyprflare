import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { routingRules } from "@/db/schema";
import { requireUser } from "@/lib/auth/cookies";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { routingRuleSchema } from "@/lib/validators";
import { resolveRuleTarget, selectRoutingRules, listMailboxRules } from "@/lib/email/routing";
import { readJsonObject } from "@/lib/http/request";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { authorizeSecurityChange } from "@/lib/auth/webauthn/authorize";
import { authError } from "@/lib/http/auth-error";
import { forwardTargetChanged, isExternalForwardTarget } from "@/lib/routing/forward-proof";
import { recordActivity } from "@/lib/activity/record";
import { isMissingColumnError } from "@/lib/database-errors";
import { normalizeRuleRow, RuleDefinitionError, toStoredRuleColumns } from "@/lib/email/rule-definition";
import {
	createRuleFromDefinition,
	ensureRuleRoom,
	insertRuleRowCompatible,
	isRuleDefinitionBody,
	parseRuleDefinitionBody,
	validateRuleTargets,
} from "@/lib/email/rule-service";

function proofFromBody(body: Record<string, unknown>, stepUpToken?: string) {
	return {
		password: typeof body.password === "string" ? body.password : undefined,
		stepUpToken: stepUpToken ?? (typeof body.stepUpToken === "string" ? body.stepUpToken : undefined),
		code: typeof body.code === "string" ? body.code : undefined,
	};
}

export async function GET(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	if (!mailboxId) {
		return NextResponse.json({ rules: [] });
	}

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}

	const rows = await listMailboxRules(db, mailboxId);
	return NextResponse.json({ rules: rows.map((row) => normalizeRuleRow(row)) });
}

export async function POST(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const raw = await readJsonObject(request).catch(() => null);
	if (!raw || typeof raw !== "object") {
		return NextResponse.json({ error: "Invalid request", code: "invalid_request" }, { status: 400 });
	}
	if (isRuleDefinitionBody(raw)) {
		const body = raw as Record<string, unknown>;
		const mailboxId = typeof body.mailboxId === "string" ? body.mailboxId : "";
		if (!mailboxId) return NextResponse.json({ error: "mailboxId is required", code: "invalid_request" }, { status: 400 });
		const db = getDb(env);
		const access = await getMailboxAccessLevel(db, user, mailboxId);
		if (!access?.canManage) {
			return NextResponse.json({ error: "Mailbox not found", code: "mailbox_not_found" }, { status: 404 });
		}
		const mailbox = access.mailbox;
		let definition;
		try {
			definition = parseRuleDefinitionBody(body, mailbox.id);
		} catch (error) {
			if (error instanceof RuleDefinitionError) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
			throw error;
		}
		const invalidTarget = await validateRuleTargets(db, mailbox.id, definition);
		if (invalidTarget) return NextResponse.json({ error: invalidTarget.error, code: invalidTarget.code }, { status: invalidTarget.status });
		const room = await ensureRuleRoom(db, mailbox.id);
		if (room) return NextResponse.json({ error: room.error, code: room.code }, { status: room.status });
		const columns = toStoredRuleColumns(definition);
		const next = {
			action: columns.action,
			forwardTo: columns.forwardTo,
			mailboxId: mailbox.id,
			enabled: definition.enabled !== false,
			conditions: columns.conditions,
			options: columns.options,
			matchField: columns.matchField,
			matchOperator: columns.matchOperator,
			matchValue: columns.matchValue,
		};
		if (forwardTargetChanged(null, next) && definition.actions.forwardTo
			&& await isExternalForwardTarget(db, user, definition.actions.forwardTo)
			&& !(await authorizeSecurityChange(env, user, getSessionTokenFromRequestHeaders(request), proofFromBody(body, definition.stepUpToken), "routing.forward"))) {
			return authError("verification_failed", 401);
		}
		let id: string;
		try {
			id = await createRuleFromDefinition(db, {
				userId: user.id,
				domainId: mailbox.domainId,
				mailboxId: mailbox.id,
				definition,
			});
		} catch (error) {
			if (isMissingColumnError(error)) {
				return NextResponse.json({ error: "Update the database before saving rules with several conditions or options", code: "rules_schema_missing" }, { status: 409 });
			}
			throw error;
		}
		await recordActivity(env, { type: "routing_rule.created", actorUserId: user.id, mailboxId: mailbox.id, metadata: { ruleId: id }, request });
		const [created] = await selectRoutingRules(db, eq(routingRules.id, id), [], 1);
		return NextResponse.json(normalizeRuleRow(created));
	}

	const parsed = routingRuleSchema.safeParse(raw);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, parsed.data.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}
	const mailbox = access.mailbox;
	const room = await ensureRuleRoom(db, mailbox.id);
	if (room) return NextResponse.json({ error: room.error, code: room.code }, { status: room.status });

	const target = await resolveRuleTarget(db, mailbox.id, parsed.data);
	if ("error" in target) {
		return NextResponse.json({ error: target.error }, { status: target.status });
	}

	// A forward to an outside address copies all matching mail there: it needs fresh proof.
	if (forwardTargetChanged(null, target) && await isExternalForwardTarget(db, user, target.forwardTo!)
		&& !(await authorizeSecurityChange(env, user, getSessionTokenFromRequestHeaders(request), parsed.data, "routing.forward"))) {
		return authError("verification_failed", 401);
	}

	const id = newId("rule");
	await insertRuleRowCompatible(db, {
		id,
		userId: user.id,
		domainId: mailbox.domainId,
		scope: "mailbox",
		pattern: parsed.data.matchValue.trim(),
		matchField: parsed.data.matchField,
		matchOperator: parsed.data.matchOperator,
		matchValue: parsed.data.matchValue.trim(),
		action: target.action,
		mailboxId: mailbox.id,
		folderId: target.folderId,
		labelIds: JSON.stringify(target.labelIds),
		forwardTo: target.forwardTo,
		keepCopy: target.keepCopy,
		priority: parsed.data.priority,
	});

	await recordActivity(env, { type: "routing_rule.created", actorUserId: user.id, mailboxId: mailbox.id, metadata: { ruleId: id }, request });

	return NextResponse.json({ id, ...parsed.data, folderId: target.folderId, labelIds: target.labelIds });
}
