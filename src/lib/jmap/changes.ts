import { and, asc, eq, gt, lte, ne, not, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import { getDb, type AppDatabase } from "@/db";
import { davChanges } from "@/db/schema";
import { ensureSyncState } from "@/lib/dav/changes";
import { isMissingTableError } from "@/lib/database-errors";
import type { JmapAreaName } from "./area";

/** Shared JMAP area change helpers over the DAV change log (`dav_changes` / `dav_sync_state`). */

export const DEFAULT_MAX_AREA_CHANGES = 500;
export const MAX_AREA_CHANGES = 5000;
/** Fallback epoch used when the DAV tables are not there yet. */
const FALLBACK_EPOCH = "0";

export type { JmapAreaName };
export type AreaState = { area: JmapAreaName; collectionId: string; epoch: string; floor: number; seq: number; state: string };
export type AreaChanges = { created: string[]; updated: string[]; destroyed: string[]; hasMoreChanges: boolean; newState: string };
export type AreaChangesResult = AreaChanges | "cannotCalculateChanges";
export type AreaChangesOptions = { kind: "collection" | "object" };

export const areaCollectionId = (area: JmapAreaName, userId: string): string => (area === "contacts" ? `card:${userId}` : `cal:${userId}`);

/** Whether a change-log key names a collection row: every `cal:<userId>` and `cal:<userId>:…` key for calendars. */
export function collectionKeyCondition(area: JmapAreaName, collectionId: string) {
	if (area === "contacts") return eq(davChanges.objectKey, collectionId);
	return or(
		eq(davChanges.objectKey, collectionId),
		sql`substr(${davChanges.objectKey}, 1, ${collectionId.length + 1}) = ${`${collectionId}:`}`,
	)!;
}

/** `j:<area>:<epoch>:<seq>`. */
export function formatAreaState(area: JmapAreaName, epoch: string, seq: number): string {
	return `j:${area}:${epoch}:${seq}`;
}

/** Null for anything that is not a token this module wrote. */
export function parseAreaState(value: unknown): { area: JmapAreaName; epoch: string; seq: number } | null {
	if (typeof value !== "string") return null;
	const parts = value.split(":");
	if (parts.length !== 4 || parts[0] !== "j") return null;
	const [, area, epoch, seqText] = parts;
	if ((area !== "contacts" && area !== "calendars") || !epoch || !/^(0|[1-9][0-9]*)$/.test(seqText)) return null;
	const seq = Number(seqText);
	if (!Number.isSafeInteger(seq)) return null;
	return { area, epoch, seq };
}

async function newestSeq(env: Pick<CloudflareEnv, "DB">, collectionId: string, floor: number): Promise<number> {
	const [row] = await getDb(env)
		.select({ seq: sql<number | null>`max(${davChanges.seq})` })
		.from(davChanges)
		.where(eq(davChanges.collectionId, collectionId));
	return Math.max(Number(row?.seq ?? 0), floor);
}

/** The collection's current area state. Creates the sync state on first use, like DAV does. */
export async function readAreaState(env: Pick<CloudflareEnv, "DB">, area: JmapAreaName, userId: string): Promise<AreaState> {
	const collectionId = areaCollectionId(area, userId);
	try {
		const { epoch, floor } = await ensureSyncState(env, collectionId);
		const seq = await newestSeq(env, collectionId, floor);
		return { area, collectionId, epoch, floor, seq, state: formatAreaState(area, epoch, seq) };
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
		return { area, collectionId, epoch: FALLBACK_EPOCH, floor: 0, seq: 0, state: formatAreaState(area, FALLBACK_EPOCH, 0) };
	}
}

/**
 * The query behind `probeAreaSeqs`: one indexed `max(seq)` subquery per
 * collection joined with `UNION ALL`. Each subquery seeks one row in
 * `dav_changes_collection_seq_idx`; it never scans the collection log.
 * Callers that batch it keep the query builder.
 */
export function areaProbeQuery(db: AppDatabase, collectionIds: string[]) {
	const oneRow = sql`(select 1) as one`;
	const branch = (id: string) =>
		db
			.select({
				collectionId: sql<string>`${id}`.as("collection_id"),
				seq: sql<number | null>`(select max(${davChanges.seq}) from ${davChanges} where ${davChanges.collectionId} = ${id})`.as("seq"),
			})
			.from(oneRow);
	if (collectionIds.length === 0) return branch("").where(sql`1 = 0`);
	const branches = collectionIds.map(branch);
	let query = branches[0];
	for (const next of branches.slice(1)) query = unionAll(query, next) as unknown as typeof query;
	return query;
}

/** Newest change sequence for all these collections in one grouped query, without writing anything. */
export async function probeAreaSeqs(env: Pick<CloudflareEnv, "DB">, collectionIds: string[], db: AppDatabase = getDb(env)): Promise<Map<string, number>> {
	const result = new Map<string, number>(collectionIds.map((id) => [id, 0]));
	if (collectionIds.length === 0) return result;
	try {
		const rows = await areaProbeQuery(db, collectionIds);
		for (const row of rows) result.set(row.collectionId, Number(row.seq ?? 0));
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return result;
}

type ChangeRow = { seq: number; objectKey: string; changeType: string };

/** Folds ordered log rows into JMAP's created/updated/destroyed sets (RFC 8620 §5.2). */
function coalesceRows(rows: ChangeRow[]): { created: string[]; updated: string[]; destroyed: string[] } {
	const created = new Set<string>();
	const updated = new Set<string>();
	const destroyed = new Set<string>();
	for (const { objectKey: id, changeType: change } of rows) {
		if (change === "created") {
			if (destroyed.delete(id)) updated.add(id);
			else created.add(id);
		} else if (change === "updated") {
			if (!created.has(id)) updated.add(id);
		} else if (change === "destroyed") {
			if (created.delete(id)) continue;
			updated.delete(id);
			destroyed.add(id);
		}
	}
	return { created: [...created], updated: [...updated], destroyed: [...destroyed] };
}

/**
 * Changes after `sinceState` from the area's collection log. Collection changes
 * use the collection-key rows (`object_key === collectionId`); object changes
 * use every other row. A foreign area or epoch, a seq below the pruning floor
 * or one ahead of the log answers `cannotCalculateChanges`.
 */
export async function areaChangesSince(
	env: Pick<CloudflareEnv, "DB">,
	area: JmapAreaName,
	userId: string,
	sinceState: unknown,
	limit: number,
	options: AreaChangesOptions,
): Promise<AreaChangesResult> {
	const parsed = parseAreaState(sinceState);
	if (!parsed || parsed.area !== area) return "cannotCalculateChanges";
	const collectionId = areaCollectionId(area, userId);
	const maxChanges = Math.max(1, Math.min(Math.floor(Number.isFinite(limit) ? limit : DEFAULT_MAX_AREA_CHANGES), MAX_AREA_CHANGES));
	try {
		const state = await ensureSyncState(env, collectionId);
		if (parsed.epoch !== state.epoch || parsed.seq < state.floor) return "cannotCalculateChanges";
		const db = getDb(env);
		const kind = options.kind === "collection"
			? collectionKeyCondition(area, collectionId)
			: area === "calendars"
				? and(not(collectionKeyCondition(area, collectionId)), sql`substr(${davChanges.objectKey}, 1, 4) not in ('ntf_', 'dav~')`)!
				: not(collectionKeyCondition(area, collectionId));
		// Read the newest seq before the rows and bound the row query by it: a write landing between the
		// two reads is then never hidden inside newState while missing from the lists.
		const latest = await newestSeq(env, collectionId, state.floor);
		if (parsed.seq > latest) return "cannotCalculateChanges";
		const rows = await db
			.select({ seq: davChanges.seq, objectKey: davChanges.objectKey, changeType: davChanges.changeType })
			.from(davChanges)
			.where(and(eq(davChanges.collectionId, collectionId), gt(davChanges.seq, parsed.seq), lte(davChanges.seq, latest), kind))
			.orderBy(asc(davChanges.seq))
			.limit(maxChanges + 1);
		if (!rows.length) {
			return { created: [], updated: [], destroyed: [], hasMoreChanges: false, newState: formatAreaState(area, state.epoch, latest) };
		}
		const hasMoreChanges = rows.length > maxChanges;
		const page = hasMoreChanges ? rows.slice(0, maxChanges) : rows;
		const changes = coalesceRows(page);
		const newState = hasMoreChanges
			? formatAreaState(area, state.epoch, page[page.length - 1].seq)
			: formatAreaState(area, state.epoch, latest);
		return { ...changes, hasMoreChanges, newState };
	} catch (error) {
		if (isMissingTableError(error)) return "cannotCalculateChanges";
		throw error;
	}
}
