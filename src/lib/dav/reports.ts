import { davArea } from "./area";
import { CALENDAR_TOMBSTONE_PREFIX, changesSinceInStream, currentSyncState, ensureSyncState, etagSeqs, formatSyncToken, isCalendarCollectionKey, isCalendarObjectKey, isCalendarTombstoneKey, type DavChange } from "./changes";
import { collectionIdOf, collectionPathFor, etagOf, listMembers, memberResponse, streamIdOf, type Area, type DavContext, type Member } from "./collections";
import { inChunks, NS, precondition, streamMultistatus, text, wantedProps } from "./common";
import type { DavElement } from "./xml";
import type { DavResponse } from "./xml-writer";

/** Hrefs one multiget may name; more is 403 `number-of-matches-within-limits`. */
export const MAX_MULTIGET_HREFS = 200;
/** Resources a query report returns; the rest is cut with a 507 for the collection (RFC 4791 section 9 / RFC 6578 section 3.6). */
export const MAX_REPORT_RESULTS = 1000;
const MEMBER_NAME = /^[A-Za-z0-9._~@+=-]{1,200}$/;

export const children = (element: DavElement, ns: string, name: string) => element.children.filter((child) => child.ns === ns && child.name === name);
export const tooMany = () => precondition(403, "number-of-matches-within-limits");

/** The collection-relative resource name an href points at, or null for anything that is not a resource of this collection on this origin. */
export function memberNameFromHref(raw: string, area: Area, ctx: DavContext): string | null {
	const value = raw.trim();
	if (!value || value.length > 2048) return null;
	let url: URL;
	try {
		url = new URL(value, ctx.origin);
	} catch {
		return null;
	}
	const base = collectionPathFor(area, ctx);
	// Same host, any scheme: behind a TLS proxy the request URL may say http while the client addresses https.
	if (url.host !== new URL(ctx.origin).host || !url.pathname.startsWith(base)) return null;
	let name: string;
	try {
		name = decodeURIComponent(url.pathname.slice(base.length));
	} catch {
		return null;
	}
	return MEMBER_NAME.test(name) && name.endsWith(davArea(area).suffix) ? name : null;
}

/** A `calendar-data` or `address-data` request this server cannot honour: expansion, recurrence limiting, another media type or version. */
function unsupportedData(wanted: DavElement | undefined, area: Area): boolean {
	const adapter = davArea(area);
	const data = wanted?.children.find((child) => child.ns === adapter.reportNs && child.name === adapter.dataElement);
	if (!data) return false;
	if (data.children.some((child) => ["expand", "limit-recurrence-set"].includes(child.name))) return true;
	return adapter.unsupportedData(data);
}

const notFound = (area: Area, ctx: DavContext, name: string): DavResponse => ({ href: collectionPathFor(area, ctx) + name, status: 404 });

export const invalidFilter = (area: Area) => precondition(403, "valid-filter", davArea(area).dataPrecondition.prefix);
export const unsupportedFilter = (area: Area) => precondition(403, "supported-filter", davArea(area).dataPrecondition.prefix);

/** Wrap members already in memory as response chunks of 90, rendering each only when its turn comes. */
export async function* respond(area: Area, ctx: DavContext, members: Member[], wanted: DavElement | undefined): AsyncGenerator<DavResponse[]> {
	yield* inChunks(members, 90, (chunk) => Promise.all(chunk.map((member) => memberResponse(area, ctx, member, wanted))));
}

async function multiget(area: Area, ctx: DavContext, root: DavElement, wanted: DavElement | undefined): Promise<Response> {
	const hrefs = children(root, NS.dav, "href");
	if (hrefs.length > MAX_MULTIGET_HREFS) return tooMany();
	const names = new Set<string>();
	const invalid: string[] = [];
	for (const element of hrefs) {
		const name = memberNameFromHref(element.text, area, ctx);
		if (name) names.add(name);
		else invalid.push(element.text.trim());
	}
	const requested = [...names];
	const found = new Set<string>();
	async function* chunks(): AsyncGenerator<DavResponse[]> {
		const adapter = davArea(area);
		if (!requested.length) yield [];
		for (let i = 0; i < requested.length; i += adapter.multigetSize) yield* adapter.multiget(ctx, requested.slice(i, i + adapter.multigetSize), wanted, found);
	}
	// Hrefs that are not this user's resources, are not there or are hidden all look the same: a 404 of their own.
	const trailer = () => [...requested.filter((name) => !found.has(name)).map((name) => notFound(area, ctx, name)), ...invalid.map((href): DavResponse => ({ href, status: 404 }))];
	return streamMultistatus(chunks(), { href: collectionPathFor(area, ctx), trailer });
}

async function syncCollection(area: Area, ctx: DavContext, root: DavElement, wanted: DavElement | undefined): Promise<Response> {
	const level = children(root, NS.dav, "sync-level")[0]?.text.trim();
	if (level === "infinite" || level === "infinity") return precondition(403, "sync-traversal-supported");
	if (level !== "1") return text(400, "sync-level must be 1");
	const tokenElement = children(root, NS.dav, "sync-token")[0];
	if (!tokenElement || !wanted || wanted.name !== "prop") return text(400, "sync-token and prop are required");
	const token = tokenElement.text.trim();
	const cid = collectionIdOf(area, ctx);
	const stream = streamIdOf(area, ctx.userId);
	const path = collectionPathFor(area, ctx);
	const lightWanted = wanted;
	const live = (member: Omit<Member, "body">) => memberResponse(area, ctx, member, lightWanted);

	if (!token) {
		// First sync: the position is read before the listing, so a change made meanwhile is reported again next time.
		const { epoch, seq } = await currentSyncState(ctx.env, stream);
		const members = await listMembers(area, ctx);
		if (members === "truncated") return precondition(507, "number-of-matches-within-limits");
		const pages = (async function* (): AsyncGenerator<DavResponse[]> {
			for await (const page of members) yield await Promise.all(page.map(live));
		})();
		return streamMultistatus(pages, { href: path, syncToken: formatSyncToken(ctx.origin, cid, epoch, seq) });
	}
	const result = await changesSinceInStream(ctx.env, stream, cid, token);
	if (result === "invalid") return precondition(403, "valid-sync-token");
	const adapter = davArea(area);
	const calendarArea = area === "calendars";
	type Entry = { change: (typeof result.changes)[number]; kind: "event" | "tombstone" };
	const entries: Entry[] = [];
	for (const change of result.changes) {
		if (calendarArea) {
			// Collection rows and notification rows are not resources of a calendar; a move tombstone is a 404 for its old name.
			if (isCalendarCollectionKey(stream, change.objectKey) || change.objectKey.startsWith("ntf_")) continue;
			if (isCalendarTombstoneKey(change.objectKey)) {
				entries.push({ change, kind: "tombstone" });
				continue;
			}
			if (!isCalendarObjectKey(stream, change.objectKey)) continue;
		}
		entries.push({ change, kind: "event" });
	}
	const eventKeys = entries.filter((entry) => entry.kind === "event").map((entry) => entry.change.objectKey);
	const names = await adapter.liveNames(ctx.env, ctx.userId, eventKeys, calendarArea ? ctx.calendar : undefined);
	const seqs = await etagSeqs(ctx.env, stream, [...names.keys()]);
	const suffix = adapter.suffix;
	// Gone or hidden: a destroyed resource carries the name it had in the change log, a hidden one still has its row.
	const gone = entries.filter((entry) => entry.kind === "event" && !names.has(entry.change.objectKey)).map((entry) => entry.change);
	const hidden = await adapter.hiddenNames(ctx.env, ctx.userId, gone.filter((change) => change.type !== "destroyed").map((change) => change.objectKey), calendarArea ? ctx.calendar : undefined);
	const nameOfGone = new Map(gone.map((change) => [change.objectKey, change.name ?? hidden.get(change.objectKey) ?? `${change.objectKey}${suffix}`]));
	const tombstoneName = (change: DavChange) => change.name ?? change.objectKey.slice(CALENDAR_TOMBSTONE_PREFIX.length);
	const goneCandidates = new Set<string>();
	for (const entry of entries) {
		if (entry.kind === "tombstone") goneCandidates.add(tombstoneName(entry.change));
		else if (!names.has(entry.change.objectKey)) goneCandidates.add(nameOfGone.get(entry.change.objectKey)!);
	}
	const liveCurrently = goneCandidates.size && adapter.liveNamed
		? await adapter.liveNamed(ctx.env, ctx.userId, calendarArea ? ctx.calendar : undefined, [...goneCandidates])
		: new Set<string>();
	const liveInAnswer = new Set([...names.values()].map((row) => path + row.name));
	const goneResponses: DavResponse[] = [];
	const presentResponses: DavResponse[] = [];
	const seenGone = new Set<string>();
	for (const entry of entries) {
		const { change } = entry;
		if (entry.kind === "tombstone") {
			const name = tombstoneName(change);
			const href = path + name;
			if (liveCurrently.has(name) || liveInAnswer.has(href) || seenGone.has(href)) continue;
			seenGone.add(href);
			goneResponses.push({ href, status: 404 });
			continue;
		}
		const row = names.get(change.objectKey);
		if (row) {
			presentResponses.push(await live({ name: row.name, etag: etagOf(seqs, change.objectKey, row.updatedAt), lastModified: row.updatedAt, contentType: adapter.contentType }));
			continue;
		}
		const name = nameOfGone.get(change.objectKey)!;
		const href = path + name;
		if (liveCurrently.has(name) || liveInAnswer.has(href) || seenGone.has(href)) continue;
		seenGone.add(href);
		goneResponses.push({ href, status: 404 });
	}
	const responses: DavResponse[] = [...goneResponses, ...presentResponses];
	const { epoch } = await ensureSyncState(ctx.env, stream);
	const trailer = () => (result.hasMore ? [{ href: path, status: 507, error: "<D:number-of-matches-within-limits/>" }] : []);
	return streamMultistatus(inChunks(responses, 90, (chunk) => chunk), { href: path, trailer, syncToken: formatSyncToken(ctx.origin, cid, epoch, result.seq) });
}

/** REPORT on a calendar or address book collection. The body has been size-checked and parsed already. */
export async function handleReport(area: Area, ctx: DavContext, root: DavElement): Promise<Response> {
	const adapter = davArea(area);
	const wanted = wantedProps(root);
	const inArea = root.ns === adapter.reportNs && adapter.reportNames.includes(root.name);
	const sync = root.ns === NS.dav && root.name === "sync-collection";
	if (!inArea && !sync) return precondition(403, "supported-report");
	if (!sync && unsupportedData(wanted, area)) return precondition(403, adapter.dataPrecondition.name, adapter.dataPrecondition.prefix);
	if (sync) return syncCollection(area, ctx, root, wanted);
	if (root.name.endsWith("multiget")) return multiget(area, ctx, root, wanted);
	return adapter.query(ctx, root, wanted);
}
