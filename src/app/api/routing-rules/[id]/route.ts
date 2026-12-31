import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { routingRules } from "@/db/schema";
import { requireUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { routingRuleSchema } from "@/lib/validators";
import { resolveRuleTarget, selectRoutingRules } from "@/lib/email/routing";
import type { RoutingRuleRouteParams } from "./types";
import { readJsonObject } from "@/lib/http/request";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { authorizeSecurityChange } from "@/lib/auth/webauthn/authorize";
import { authError } from "@/lib/http/auth-error";
import { forwardTargetChanged, isExternalForwardTarget } from "@/lib/routing/forward-proof";
import { recordActivity } from "@/lib/activity/record";
import { isMissingColumnError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { conditionsFromRow, normalizeRuleRow, RuleDefinitionError, toStoredRuleColumns } from "@/lib/email/rule-definition";
import {
	blockFieldsChanged,
	createRuleFromDefinition,
	hasRegexConditions,
	insertRuleRowCompatible,
	isBlockRuleId,
	isRuleDefinitionBody,
	parseRuleDefinitionBody,
	unchangedRegexConditions,
	updateRuleFromDefinition,
	validateRuleTargets,
} from "@/lib/email/rule-service";

export async function PATCH(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const raw = await readJsonObject(request).catch(() => null);
	if (!raw || typeof raw !== "object") {
		return NextResponse.json({ error: "Invalid request", code: "invalid_request" }, { status: 400 });
	}
	const db = getDb(env);

	if (isRuleDefinitionBody(raw)) {
		const body = raw as Record<string, unknown>;
		const [rule] = await selectRoutingRules(db, eq(routingRules.id, id), [], 1);
		const requestedMailbox = typeof body.mailboxId === "string" ? body.mailboxId : rule?.mailboxId;
		if (rule?.scope !== "mailbox" || !rule.mailboxId || rule.mailboxId !== requestedMailbox) {
			return NextResponse.json({ error: "Rule not found", code: "rule_not_found" }, { status: 404 });
		}
		const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
		if (!access?.canManage) {
			return NextResponse.json({ error: "Rule not found", code: "rule_not_found" }, { status: 404 });
		}
		let definition;
		try {
			const allowRegex = hasRegexConditions(body.conditions)
				&& unchangedRegexConditions(body.conditions, conditionsFromRow(rule).items);
			definition = parseRuleDefinitionBody({
				...body,
				mailboxId: rule.mailboxId,
				...(body.enabled === undefined ? { enabled: rule.enabled !== false } : {}),
				...(body.name === undefined ? { name: rule.name ?? null } : {}),
			}, rule.mailboxId, { allowRegex });
		} catch (error) {
			if (error instanceof RuleDefinitionError) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
			throw error;
		}
		const invalidTarget = await validateRuleTargets(db, rule.mailboxId, definition);
		if (invalidTarget) return NextResponse.json({ error: invalidTarget.error, code: invalidTarget.code }, { status: invalidTarget.status });
		const columns = toStoredRuleColumns(definition);
		const nextColumns = {
			pattern: columns.pattern,
			matchField: columns.matchField,
			matchOperator: columns.matchOperator,
			matchValue: columns.matchValue,
			action: columns.action,
			folderId: columns.folderId,
			labelIds: columns.labelIds,
			forwardTo: columns.forwardTo,
			keepCopy: columns.keepCopy,
			conditions: columns.conditions,
			options: columns.options,
		};
		const next = {
			...nextColumns,
			mailboxId: rule.mailboxId,
			enabled: definition.enabled !== false,
		};
		const proof = {
			password: typeof body.password === "string" ? body.password : undefined,
			stepUpToken: definition.stepUpToken ?? (typeof body.stepUpToken === "string" ? body.stepUpToken : undefined),
			code: typeof body.code === "string" ? body.code : undefined,
		};
		if (forwardTargetChanged(rule, next) && definition.actions.forwardTo
			&& await isExternalForwardTarget(db, user, definition.actions.forwardTo)
			&& !(await authorizeSecurityChange(env, user, getSessionTokenFromRequestHeaders(request), proof, "routing.forward"))) {
			return authError("verification_failed", 401);
		}
		// Editing a generated block rule into something else keeps the owner's rule under a new id,
		// so a later block can restore the generated rule instead of overwriting the edit.
		let targetId = id;
		const editingBlockRule = isBlockRuleId(id) && blockFieldsChanged(rule, nextColumns);
		try {
			if (editingBlockRule) {
				targetId = await createRuleFromDefinition(db, {
					userId: user.id,
					domainId: rule.domainId,
					mailboxId: rule.mailboxId,
					definition,
					priority: rule.priority,
				});
				await db.delete(routingRules).where(eq(routingRules.id, id));
			} else {
				await updateRuleFromDefinition(db, id, definition);
			}
		} catch (error) {
			if (isMissingColumnError(error)) {
				return NextResponse.json({ error: "Update the database before saving rules with several conditions or options", code: "rules_schema_missing" }, { status: 409 });
			}
			throw error;
		}
		await recordActivity(env, { type: "routing_rule.changed", actorUserId: user.id, mailboxId: rule.mailboxId, metadata: { ruleId: targetId }, request });
		const [updated] = await selectRoutingRules(db, eq(routingRules.id, targetId), [], 1);
		return NextResponse.json({
			ok: true,
			id: targetId,
			folderId: columns.folderId,
			labelIds: definition.actions.labelIds,
			rule: normalizeRuleRow(updated),
		});
	}

	const parsed = routingRuleSchema.safeParse(raw);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	const [rule] = await selectRoutingRules(db, eq(routingRules.id, id), [], 1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId || rule.mailboxId !== parsed.data.mailboxId) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}

	const target = await resolveRuleTarget(db, rule.mailboxId, parsed.data);
	if ("error" in target) {
		return NextResponse.json({ error: target.error }, { status: target.status });
	}

	if (forwardTargetChanged(rule, { ...target, matchField: parsed.data.matchField, matchOperator: parsed.data.matchOperator, matchValue: parsed.data.matchValue }) && await isExternalForwardTarget(db, user, target.forwardTo!)
		&& !(await authorizeSecurityChange(env, user, getSessionTokenFromRequestHeaders(request), parsed.data, "routing.forward"))) {
		return authError("verification_failed", 401);
	}

	const values = {
		pattern: parsed.data.matchValue.trim(),
		matchField: parsed.data.matchField,
		matchOperator: parsed.data.matchOperator,
		matchValue: parsed.data.matchValue.trim(),
		action: target.action,
		folderId: target.folderId,
		labelIds: JSON.stringify(target.labelIds),
		forwardTo: target.forwardTo,
		keepCopy: target.keepCopy,
		priority: parsed.data.priority,
	};
	if (isBlockRuleId(id) && blockFieldsChanged(rule, { ...values, conditions: null, options: null })) {
		const newRuleId = newId("rule");
		await insertRuleRowCompatible(db, {
			id: newRuleId,
			userId: user.id,
			domainId: rule.domainId,
			scope: "mailbox",
			name: rule.name ?? null,
			enabled: rule.enabled !== false,
			pattern: values.pattern,
			matchField: values.matchField,
			matchOperator: values.matchOperator,
			matchValue: values.matchValue,
			action: values.action,
			mailboxId: rule.mailboxId,
			folderId: values.folderId,
			labelIds: values.labelIds,
			forwardTo: values.forwardTo,
			keepCopy: values.keepCopy,
			priority: values.priority,
		});
		await db.delete(routingRules).where(eq(routingRules.id, id));
		await recordActivity(env, { type: "routing_rule.changed", actorUserId: user.id, mailboxId: rule.mailboxId, metadata: { ruleId: newRuleId }, request });
		return NextResponse.json({ ok: true, id: newRuleId, folderId: target.folderId, labelIds: target.labelIds });
	}
	try {
		await db.update(routingRules).set({ ...values, conditions: null, options: null }).where(eq(routingRules.id, id));
	} catch (error) {
		if (!isMissingColumnError(error)) throw error;
		await db.update(routingRules).set(values).where(eq(routingRules.id, id));
	}
	await recordActivity(env, { type: "routing_rule.changed", actorUserId: user.id, mailboxId: rule.mailboxId, metadata: { ruleId: id }, request });

	return NextResponse.json({ ok: true, folderId: target.folderId, labelIds: target.labelIds });
}

export async function DELETE(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const db = getDb(env);
	const [rule] = await selectRoutingRules(db, eq(routingRules.id, id), [], 1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Rule not found" }, { status: 404 });
	}

	await db.delete(routingRules).where(eq(routingRules.id, id));
	await recordActivity(env, { type: "routing_rule.deleted", actorUserId: user.id, mailboxId: rule.mailboxId, metadata: { ruleId: id }, request });

	return NextResponse.json({ ok: true });
}
