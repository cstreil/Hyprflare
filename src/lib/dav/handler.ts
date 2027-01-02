import { and, eq, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { davCollections, domains, mailboxAliases, mailboxes } from "@/db/schema";
import { authenticateAppPasswordRequest } from "@/lib/auth/app-passwords";
import { getSecurityHeaders } from "@/lib/security/headers";
import { createCalendar, getCalendarBySlug, listCalendars, MAX_CALENDAR_NAME_BYTES, updateCalendar, type Calendar, type UpdateCalendarInput } from "@/lib/calendar/calendars";
import { normalizeCalendarColorInput, parseDavColor } from "@/lib/calendar/colors";
import { davArea, loadDavArea } from "./area";
import { BASE_CALENDAR_SLUG, calendarCollectionId, calendarCollectionIdForSlug, isValidCalendarSlug } from "./changes";
import { collectionPathFor, collectionProperties, memberResponse, propfindCollection, type Area, type DavContext } from "./collections";
import { BASE_HEADERS, collection, el, etagListed, etagMatches, href, NS, precondition, readXmlBody, selectProps, text, wantedProps, XML_HEADERS, type Property } from "./common";
import { handleReport } from "./reports";
import { getDavSwitches } from "./settings";
import type { DavElement } from "./xml";
import { escapeXml, multistatus } from "./xml-writer";

const BASE_ALLOW = "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE";
// Clients read from a collection's Allow whether they may write into it, so every calendar path keeps the base list and only adds to it.
const CALENDAR_HOME_ALLOW = `${BASE_ALLOW}, MKCALENDAR`;
const CALENDAR_COLLECTION_ALLOW = `${BASE_ALLOW}, PROPPATCH`;
const CALENDAR_RESOURCE_ALLOW = `${BASE_ALLOW}, MOVE`;
const MAX_ADDRESSES = 50;
const MEMBER_NAME = /^[A-Za-z0-9._~@+=-]{1,200}$/;
const allowFor = (pathname: string) => {
	if (pathname !== "/dav/calendars" && !pathname.startsWith("/dav/calendars/")) return BASE_ALLOW;
	const parts = pathname.split("/").filter(Boolean);
	if (parts.length >= 5) return CALENDAR_RESOURCE_ALLOW;
	if (parts.length === 4) return `${CALENDAR_COLLECTION_ALLOW}, MKCALENDAR`;
	return CALENDAR_HOME_ALLOW;
};
async function davClasses(env: CloudflareEnv, switches: { calendar: boolean; contacts: boolean }): Promise<string> {
	const classes = ["1", "3"];
	if (switches.calendar && await loadDavArea(env, "calendars")) classes.push("calendar-access");
	if (switches.contacts && await loadDavArea(env, "addressbooks")) classes.push("addressbook");
	return classes.join(", ");
}

/** `/dav`, `/dav/*` and the two well-known discovery paths. */
export function isDavPath(pathname: string): boolean {
	return pathname === "/dav" || pathname.startsWith("/dav/") || pathname === "/.well-known/caldav" || pathname === "/.well-known/carddav";
}

type Target =
	| { kind: "root" | "principal" | "home"; area?: Area }
	| { kind: "collection"; area: Area; slug: string }
	| { kind: "resource"; area: Area; slug: string; name: string }
	| { kind: "bad-name" };

/**
 * Where a request path points: the root, a principal, a home set, a collection
 * under it or a resource of that collection. Anything else (including other
 * users' ids and unknown slugs, which must look the same as paths that do not
 * exist) is null.
 */
function locate(pathname: string, userId: string): Target | null {
	let segments: string[];
	try {
		segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return null;
	}
	if (segments[0] !== "dav") return null;
	if (segments.length === 1) return { kind: "root" };
	const [, area, id, slug, member] = segments;
	if (segments.length < 3 || segments.length > 5 || id !== userId) return null;
	if (area === "principals") return segments.length === 3 ? { kind: "principal" } : null;
	if (area !== "calendars" && area !== "addressbooks") return null;
	if (segments.length === 3) return { kind: "home", area };
	if (area === "addressbooks") {
		if (slug !== BASE_CALENDAR_SLUG) return null;
	} else if (slug !== BASE_CALENDAR_SLUG && !isValidCalendarSlug(slug, userId)) return null;
	if (segments.length === 4) return { kind: "collection", area, slug };
	const extension = area === "calendars" ? ".ics" : ".vcf";
	if (!member.endsWith(extension)) return { kind: "bad-name" };
	return MEMBER_NAME.test(member) ? { kind: "resource", area, slug, name: member } : { kind: "bad-name" };
}

type DavUser = { id: string; email: string; name: string };

async function userAddresses(env: CloudflareEnv, user: DavUser): Promise<string[]> {
	const owned = await getDb(env)
		.select({ localPart: mailboxes.localPart, hostname: domains.hostname })
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(eq(mailboxes.userId, user.id))
		.limit(MAX_ADDRESSES);
	const aliases = await getDb(env)
		.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname })
		.from(mailboxAliases)
		.innerJoin(mailboxes, eq(mailboxAliases.mailboxId, mailboxes.id))
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(eq(mailboxes.userId, user.id))
		.limit(MAX_ADDRESSES);
	return [...new Set([user.email, ...[...owned, ...aliases].map((row) => `${row.localPart}@${row.hostname}`)].map((address) => address.toLowerCase()))];
}

function properties(kind: "root" | "principal" | "home", area: Area | undefined, user: DavUser, addresses: string[]): { href: string; props: Property[] } {
	const principal = `/dav/principals/${user.id}/`;
	const currentUser: Property = { ns: NS.dav, name: "current-user-principal", value: () => el(NS.dav, "current-user-principal", href(principal)) };
	if (kind === "root") return { href: "/dav/", props: [{ ns: NS.dav, name: "resourcetype", value: () => collection() }, currentUser] };
	if (kind === "principal") {
		return {
			href: principal,
			props: [
				{ ns: NS.dav, name: "resourcetype", value: () => collection(el(NS.dav, "principal")) },
				{ ns: NS.dav, name: "displayname", value: () => el(NS.dav, "displayname", escapeXml(user.name || user.email)) },
				{ ns: NS.dav, name: "principal-URL", value: () => el(NS.dav, "principal-URL", href(principal)) },
				currentUser,
				{ ns: NS.caldav, name: "calendar-home-set", value: () => el(NS.caldav, "calendar-home-set", href(`/dav/calendars/${user.id}/`)) },
				{ ns: NS.carddav, name: "addressbook-home-set", value: () => el(NS.carddav, "addressbook-home-set", href(`/dav/addressbooks/${user.id}/`)) },
				{ ns: NS.caldav, name: "calendar-user-address-set", value: () => el(NS.caldav, "calendar-user-address-set", addresses.map((address) => href(`mailto:${address}`)).join("")) },
			],
		};
	}
	return {
		href: `/dav/${area}/${user.id}/`,
		props: [
			{ ns: NS.dav, name: "resourcetype", value: () => collection() },
			{ ns: NS.dav, name: "displayname", value: () => el(NS.dav, "displayname", area === "calendars" ? "Calendars" : "Contacts") },
			{ ns: NS.dav, name: "owner", value: () => el(NS.dav, "owner", href(principal)) },
			currentUser,
		],
	};
}

/** The PROPFIND body as a tree: null for an empty body (allprop), a response for a bad one. */
async function readPropfindBody(request: Request): Promise<DavElement | null | Response> {
	const root = await readXmlBody(request);
	if (root === null || root instanceof Response) return root;
	const choice = root.children.filter((child) => child.ns === NS.dav);
	if (root.ns !== NS.dav || root.name !== "propfind" || choice.length !== 1 || !["prop", "allprop", "propname"].includes(choice[0].name)) return text(400, "Not a PROPFIND request");
	return root;
}

function colorPropertyValue(property: DavElement): string | null {
	const raw = property.text.trim();
	const value = raw || property.attrs["symbolic-color"]?.trim() || "";
	if (!value) return null;
	const known = normalizeCalendarColorInput(value);
	if (known) return known;
	const css = parseDavColor(value);
	return css ? normalizeCalendarColorInput(css) : null;
}

function orderPropertyValue(property: DavElement): number | null {
	const raw = property.text.trim();
	if (!/^[0-9]{1,10}$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value < 2 ** 31 ? value : null;
}

type CalendarProperties = { name?: string; description?: string | null; color?: string | null; sortOrder?: number | null };

/** Properties of a `C:mkcalendar` body; unknown properties are ignored, a component set without VEVENT is refused. */
function parseMkcalendar(root: DavElement | null): CalendarProperties | Response {
	if (!root) return {};
	if (root.ns !== NS.caldav || root.name !== "mkcalendar") return text(400, "Not a MKCALENDAR request");
	const parsed: CalendarProperties = {};
	for (const set of root.children.filter((child) => child.ns === NS.dav && child.name === "set")) {
		for (const prop of set.children.filter((child) => child.ns === NS.dav && child.name === "prop")) {
			for (const property of prop.children) {
				if (property.ns === NS.dav && property.name === "displayname") {
					const name = property.text.trim();
					if (!name || new TextEncoder().encode(name).byteLength > MAX_CALENDAR_NAME_BYTES) return text(400, "Invalid calendar name");
					parsed.name = name;
				} else if (property.ns === NS.apple && property.name === "calendar-color") {
					const color = colorPropertyValue(property);
					if (!color) return text(400, "Invalid calendar colour");
					parsed.color = color;
				} else if (property.ns === NS.apple && property.name === "calendar-order") {
					const sortOrder = orderPropertyValue(property);
					if (sortOrder === null) return text(400, "Invalid calendar order");
					parsed.sortOrder = sortOrder;
				} else if (property.ns === NS.caldav && property.name === "calendar-description") {
					parsed.description = property.text;
				} else if (property.ns === NS.caldav && property.name === "supported-calendar-component-set") {
					const hasEvent = property.children.some((child) => child.ns === NS.caldav && child.name === "comp" && (child.attrs.name ?? "").toUpperCase() === "VEVENT");
					if (!hasEvent) return precondition(403, "supported-calendar-component", "C");
				}
			}
		}
	}
	return parsed;
}

type PropPatchAction = { action: "set" | "remove"; property: DavElement };
type PropPatchPlan = { action: PropPatchAction; status: 200 | 403; key?: keyof CalendarProperties };

function echoProperty(property: DavElement): string {
	if (property.ns === NS.dav || property.ns === NS.caldav || property.ns === NS.carddav || property.ns === NS.cs || property.ns === NS.apple) return el(property.ns, property.name);
	return `<${property.name} xmlns="${escapeXml(property.ns)}"/>`;
}

/** Parses a `D:propertyupdate` body and validates the four calendar properties without writing anything. */
function planPropPatch(root: DavElement): PropPatchPlan[] | Response {
	if (root.ns !== NS.dav || root.name !== "propertyupdate") return text(400, "Not a PROPPATCH request");
	const actions: PropPatchAction[] = [];
	for (const change of root.children) {
		if (change.ns !== NS.dav || (change.name !== "set" && change.name !== "remove")) continue;
		for (const prop of change.children.filter((child) => child.ns === NS.dav && child.name === "prop")) {
			for (const property of prop.children) actions.push({ action: change.name, property });
		}
	}
	if (!actions.length) return text(400, "No properties in PROPPATCH");
	return actions.map(({ action, property }) => {
		if (action === "remove") {
			if (property.ns === NS.caldav && property.name === "calendar-description") return { action: { action, property }, status: 200, key: "description" };
			return { action: { action, property }, status: 403 };
		}
		if (property.ns === NS.dav && property.name === "displayname") {
			const name = property.text.trim();
			const valid = !!name && new TextEncoder().encode(name).byteLength <= MAX_CALENDAR_NAME_BYTES;
			return { action: { action, property }, status: valid ? 200 : 403, ...(valid ? { key: "name" as const } : {}) };
		}
		if (property.ns === NS.apple && property.name === "calendar-color") return { action: { action, property }, status: colorPropertyValue(property) ? 200 : 403, key: "color" };
		if (property.ns === NS.apple && property.name === "calendar-order") return { action: { action, property }, status: orderPropertyValue(property) === null ? 403 : 200, key: "sortOrder" };
		if (property.ns === NS.caldav && property.name === "calendar-description") return { action: { action, property }, status: 200, key: "description" };
		return { action: { action, property }, status: 403 };
	});
}

function updateInputFromPlan(plan: PropPatchPlan[]): UpdateCalendarInput {
	const input: UpdateCalendarInput = {};
	for (const entry of plan) {
		const { property } = entry.action;
		if (entry.key === "name") input.name = property.text.trim();
		else if (entry.key === "color") input.color = colorPropertyValue(property);
		else if (entry.key === "sortOrder") input.sortOrder = orderPropertyValue(property);
		else if (entry.key === "description") input.description = entry.action.action === "remove" ? null : property.text;
	}
	return input;
}

async function patchCalendar(ctx: DavContext, calendar: Calendar, request: Request): Promise<Response> {
	const root = await readXmlBody(request);
	if (root instanceof Response) return root;
	if (!root) return text(400, "A PROPPATCH needs a request body");
	const plan = planPropPatch(root);
	if (plan instanceof Response) return plan;
	const path = collectionPathFor("calendars", ctx);
	if (plan.some((entry) => entry.status === 403)) {
		const failed = plan.filter((entry) => entry.status === 403).map((entry) => echoProperty(entry.action.property));
		const dependent = plan.filter((entry) => entry.status === 200).map((entry) => echoProperty(entry.action.property));
		const propstats = [{ status: 403, props: failed }, ...(dependent.length ? [{ status: 424, props: dependent }] : [])];
		return new Response(multistatus([{ href: path, propstats }]), { status: 207, headers: XML_HEADERS });
	}
	const result = await updateCalendar(getDb(ctx.env), ctx.userId, calendar.id, updateInputFromPlan(plan));
	if (!result.ok) {
		if (result.error === "notFound") return text(404, "Not found");
		if (result.error === "unavailable") return text(403, "Several calendars are not available yet");
		return new Response(multistatus([{ href: path, propstats: [{ status: 403, props: plan.map((entry) => echoProperty(entry.action.property)) }] }]), { status: 207, headers: XML_HEADERS });
	}
	return new Response(multistatus([{ href: path, propstats: [{ status: 200, props: plan.map((entry) => echoProperty(entry.action.property)) }] }]), { status: 207, headers: XML_HEADERS });
}

async function createCalendarFromRequest(env: CloudflareEnv, userId: string, slug: string, request: Request): Promise<Response> {
	const root = await readXmlBody(request);
	if (root instanceof Response) return root;
	const parsed = parseMkcalendar(root);
	if (parsed instanceof Response) return parsed;
	const result = await createCalendar(getDb(env), userId, {
		name: parsed.name ?? slug,
		slug,
		...(parsed.color !== undefined ? { color: parsed.color } : {}),
		...(parsed.description !== undefined ? { description: parsed.description } : {}),
		...(parsed.sortOrder !== undefined ? { sortOrder: parsed.sortOrder } : {}),
	});
	if (result.ok) return new Response(null, { status: 201, headers: BASE_HEADERS });
	if (result.error === "unavailable") return text(403, "Several calendars are not available yet");
	if (result.error === "limitReached") return precondition(507, "number-of-matches-within-limits");
	if (result.error === "slugTaken") return text(405, "Calendar already exists", { Allow: CALENDAR_COLLECTION_ALLOW });
	if (result.error === "invalidName") return text(400, "Invalid calendar name");
	if (result.error === "invalidSlug") return text(400, "Invalid calendar name");
	if (result.error === "invalidColor") return text(400, "Invalid calendar colour");
	if (result.error === "invalidSortOrder") return text(400, "Invalid calendar order");
	return text(400, "Invalid calendar");
}

function baseCalendar(userId: string): Calendar {
	return {
		id: calendarCollectionId(userId),
		slug: BASE_CALENDAR_SLUG,
		jmapId: `cal-${userId}`,
		name: "Mailflare",
		description: null,
		color: "#2563eb",
		sortOrder: 0,
		isVisible: true,
		inAvailability: true,
		isDefault: true,
		isBase: true,
	};
}

async function resolveMoveDestination(raw: string | null, env: CloudflareEnv, ctx: DavContext): Promise<{ ctx: DavContext; name: string } | Response> {
	if (!raw) return text(400, "Destination header is required");
	let url: URL;
	try {
		url = new URL(raw.trim(), ctx.origin);
	} catch {
		return text(400, "Invalid Destination header");
	}
	const requestHost = new URL(ctx.request?.url ?? ctx.origin).host;
	let configuredHost: string | null = null;
	try {
		configuredHost = env.APP_URL?.trim() ? new URL(env.APP_URL.trim()).host : null;
	} catch {
		configuredHost = null;
	}
	if (url.host !== new URL(ctx.origin).host && url.host !== requestHost && url.host !== configuredHost) return text(502, "Destination is not on this server");
	const target = locate(url.pathname, ctx.userId);
	if (!target || target.kind !== "resource" || target.area !== "calendars") return text(403, "Destination is not a calendar resource of this user");
	const resolved = await getCalendarBySlug(getDb(env), ctx.userId, target.slug);
	if (!resolved.ok) return text(409, "Destination calendar does not exist");
	return { ctx: { ...ctx, calendar: resolved.calendar }, name: target.name };
}

/** Spend one request from the key's budget. A missing or failing limiter lets the request through, like the other limiters. */
async function withinKeyBudget(env: CloudflareEnv, keyId: string): Promise<boolean> {
	if (!env.DAV_RATE_LIMIT) return true;
	try {
		return (await env.DAV_RATE_LIMIT.limit({ key: `dav:${keyId}` })).success;
	} catch (error) {
		console.warn("DAV rate limiter unavailable", error);
		return true;
	}
}

/** Spend one write from the user's budget (120 per minute on their own limiter, apart from the request limiter), so a client looping on PUT cannot fill the change log. */
async function withinWriteBudget(env: CloudflareEnv, userId: string): Promise<boolean> {
	if (!env.DAV_WRITE_RATE_LIMIT) return true;
	try {
		return (await env.DAV_WRITE_RATE_LIMIT.limit({ key: `dav-write:${userId}` })).success;
	} catch (error) {
		console.warn("DAV write limiter unavailable", error);
		return true;
	}
}

/** GET and HEAD of one resource: the stored body or its generated text, with its ETag. */
async function getResource(area: Area, ctx: DavContext, name: string, request: Request): Promise<Response> {
	const member = await davArea(area).load(ctx, name);
	if (!member) return text(404, "Not found");
	const body = member.body!();
	const headers = { ...BASE_HEADERS, ETag: member.etag, "Last-Modified": member.lastModified.toUTCString() };
	const ifMatch = request.headers.get("If-Match");
	if (ifMatch && !etagMatches(ifMatch, member.etag)) return text(412, "Precondition failed", headers);
	const ifNoneMatch = request.headers.get("If-None-Match");
	if (ifNoneMatch && etagListed(ifNoneMatch, member.etag)) return new Response(null, { status: 304, headers });
	const size = String(new TextEncoder().encode(body).byteLength);
	return new Response(request.method === "HEAD" ? null : body, { status: 200, headers: { ...headers, "Content-Type": member.contentType, "Content-Length": size } });
}

/**
 * Entry point for `/dav/*` and the well-known discovery paths, called before
 * the framework because route handlers cannot express PROPFIND. Returns null
 * for paths it does not own. Off until an administrator turns it on (404 for
 * everything); then only app passwords with the `dav` scope are accepted, and
 * only over HTTPS. It always reads the primary database: no D1 read session.
 */
export async function handleDavRequest(request: Request, env: CloudflareEnv): Promise<Response | null> {
	const response = await route(request, env);
	// The framework adds these to its own responses; this path runs before it.
	if (response) for (const { key, value } of getSecurityHeaders()) response.headers.set(key, value);
	return response;
}

async function route(request: Request, env: CloudflareEnv): Promise<Response | null> {
	const url = new URL(request.url);
	if (!isDavPath(url.pathname)) return null;
	const switches = await getDavSwitches(env);
	if (!switches.calendar && !switches.contacts) return text(404, "Not found");
	// Discovery paths name the protocol; a turned-off one answers as if it did not exist.
	if (url.pathname === "/.well-known/caldav" && !switches.calendar) return text(404, "Not found");
	if (url.pathname === "/.well-known/carddav" && !switches.contacts) return text(404, "Not found");
	if ((url.pathname === "/dav/calendars" || url.pathname.startsWith("/dav/calendars/")) && !switches.calendar) return text(404, "Not found");
	if ((url.pathname === "/dav/addressbooks" || url.pathname.startsWith("/dav/addressbooks/")) && !switches.contacts) return text(404, "Not found");

	if (request.method === "OPTIONS") {
		const area = url.pathname === "/.well-known/carddav" || url.pathname === "/dav/addressbooks" || url.pathname.startsWith("/dav/addressbooks/")
			? "addressbooks"
			: url.pathname === "/.well-known/caldav" || url.pathname === "/dav/calendars" || url.pathname.startsWith("/dav/calendars/")
				? "calendars"
				: null;
		if (area && !(await loadDavArea(env, area))) return text(404, "Not found");
		return new Response(null, { status: 200, headers: { ...BASE_HEADERS, DAV: await davClasses(env, switches), Allow: allowFor(url.pathname), "Content-Length": "0" } });
	}

	let pathname = url.pathname;
	if (pathname.startsWith("/.well-known/")) {
		// iOS drops Authorization when it follows a redirect, so answer in place when credentials came with the request.
		if (!request.headers.get("Authorization")) return new Response(null, { status: 301, headers: { ...BASE_HEADERS, Location: `${url.origin}/dav/` } });
		pathname = "/dav/";
	}

	const protocol = pathname.startsWith("/dav/addressbooks/") ? "carddav" : "caldav";
	const auth = await authenticateAppPasswordRequest(env, request, protocol);
	if (auth === "insecure") return text(403, "HTTPS is required for calendar and contacts sync. Behind a reverse proxy, set TRUST_PROXY so its X-Forwarded-Proto is believed.");
	if (auth === "throttled") return text(429, "Too many attempts", { "Retry-After": "60" });
	if (!auth) return text(401, "Unauthorized", { "WWW-Authenticate": 'Basic realm="Mailflare", charset="UTF-8"' });
	if (!(await withinKeyBudget(env, auth.keyId))) return text(503, "Too many requests", { "Retry-After": "30" });
	if (request.method === "MKCOL") return text(403, "Collections cannot be created");

	const target = locate(pathname, auth.userId);
	if (!target) return text(404, "Not found");
	// Phone sync follows the apps: a switched-off or missing Calendar or Contacts answers as if it did not exist.
	if ("area" in target && target.area) {
		const on = target.area === "calendars" ? switches.calendar : switches.contacts;
		if (!on || !(await loadDavArea(env, target.area))) return text(404, "Not found");
	}
	if ("area" in target && target.area === "calendars" && !auth.user.calendarEnabled) return text(403, "Calendar is turned off for this account");
	if (target.kind === "bad-name") return text(400, "Invalid resource name");

	let calendar: Calendar | undefined;
	if ((target.kind === "collection" || target.kind === "resource") && target.area === "calendars") {
		if (target.slug === BASE_CALENDAR_SLUG) calendar = baseCalendar(auth.userId);
		else {
			const calendarId = calendarCollectionIdForSlug(auth.userId, target.slug);
			const db = getDb(env);
			const [row] = calendarId
				? await db.select({ id: davCollections.id }).from(davCollections)
					.where(and(eq(davCollections.id, calendarId), eq(davCollections.userId, auth.userId), eq(davCollections.kind, "calendar"))).limit(1)
				: [];
			if (row) {
				const resolved = await getCalendarBySlug(db, auth.userId, target.slug);
				if (resolved.ok) calendar = resolved.calendar;
			}
			if (!calendar && !(request.method === "MKCALENDAR" && target.kind === "collection")) return text(404, "Not found");
		}
	}

	const user: DavUser = { id: auth.userId, email: auth.user.email, name: auth.user.name };
	const ctx: DavContext = { env, userId: auth.userId, email: auth.user.email, name: auth.user.name, timeZone: auth.user.timeZone ?? null, origin: url.origin, request, ...(calendar ? { calendar } : {}) };

	if (request.method === "MKCALENDAR") {
		if (target.kind !== "collection" || target.area !== "calendars") return text(403, "Collections cannot be created");
		if (calendar) return text(405, "Calendar already exists", { Allow: CALENDAR_COLLECTION_ALLOW });
		if (!(await withinWriteBudget(env, auth.userId))) return text(503, "Too many requests", { "Retry-After": "30" });
		return createCalendarFromRequest(env, auth.userId, target.slug, request);
	}

	// A read of the address book brings the user's manual contacts along as cards (spec 8.4): one bounded step, the cron continues. A PUT or DELETE seeds nothing.
	if ("area" in target && target.area && ["PROPFIND", "REPORT", "GET"].includes(request.method)) await davArea(target.area).beforeRead?.(env, auth.userId);

	if ((request.method === "GET" || request.method === "HEAD") && target.kind === "resource") return getResource(target.area, ctx, target.name, request);

	if (request.method === "REPORT" && target.kind === "collection") {
		const depth = request.headers.get("Depth")?.trim().toLowerCase();
		if (depth === "infinity") return precondition(403, "propfind-finite-depth");
		if (depth !== undefined && depth !== "0" && depth !== "1") return text(400, "Invalid Depth header");
		const root = await readXmlBody(request);
		if (root instanceof Response) return root;
		if (!root) return text(400, "A REPORT needs a request body");
		return handleReport(target.area, ctx, root);
	}

	if (request.method === "PROPPATCH") {
		if (target.kind !== "collection" || target.area !== "calendars" || !calendar) return text(405, "Method not allowed", { Allow: allowFor(pathname) });
		if (!(await withinWriteBudget(env, auth.userId))) return text(503, "Too many requests", { "Retry-After": "30" });
		return patchCalendar(ctx, calendar, request);
	}

	if (request.method === "MOVE") {
		if (target.kind !== "resource" || target.area !== "calendars" || !calendar) return text(405, "Method not allowed", { Allow: allowFor(pathname) });
		const adapter = davArea("calendars");
		if (!adapter.move) return text(405, "Method not allowed", { Allow: allowFor(pathname) });
		if (!(await withinWriteBudget(env, auth.userId))) return text(503, "Too many requests", { "Retry-After": "30" });
		const destination = await resolveMoveDestination(request.headers.get("Destination"), env, ctx);
		if (destination instanceof Response) return destination;
		if (destination.ctx.calendar!.id === calendar.id && destination.name === target.name) return text(403, "Source and destination are the same");
		return adapter.move(ctx, target.name, destination, request);
	}

	if (request.method === "PUT" || request.method === "DELETE") {
		if (target.kind === "collection" && request.method === "DELETE") {
			if (target.area === "calendars" && calendar) {
				if (calendar.isBase) return text(403, "The base calendar cannot be deleted");
				if (calendar.isDefault) return text(403, "The default calendar cannot be deleted");
				if (!(await withinWriteBudget(env, auth.userId))) return text(503, "Too many requests", { "Retry-After": "30" });
				const adapter = davArea(target.area);
				if (!adapter.removeCollection) return text(403, "A collection cannot be deleted");
				return adapter.removeCollection(ctx, request);
			}
			return text(403, "A collection cannot be deleted");
		}
		if (target.kind !== "resource") return text(405, "Method not allowed", { Allow: allowFor(pathname) });
		if (!(await withinWriteBudget(env, auth.userId))) return text(503, "Too many requests", { "Retry-After": "30" });
		const put = request.method === "PUT";
		const adapter = davArea(target.area);
		return put ? adapter.put(ctx, target.name, request, { addresses: () => userAddresses(env, user) }) : adapter.remove(ctx, target.name, request);
	}

	if (request.method !== "PROPFIND") return text(405, "Method not allowed", { Allow: allowFor(pathname) });

	const depth = request.headers.get("Depth")?.trim().toLowerCase();
	if (depth === undefined || depth === "infinity") return precondition(403, "propfind-finite-depth");
	if (depth !== "0" && depth !== "1") return text(400, "Invalid Depth header");
	const parsed = await readPropfindBody(request);
	if (parsed instanceof Response) return parsed;
	const wanted = parsed ? wantedProps(parsed) : undefined;

	if (target.kind === "collection") {
		return propfindCollection(target.area, ctx, wanted, depth);
	}
	if (target.kind === "resource") return propfindResource(ctx, target, wanted);

	const addresses = target.kind === "principal" ? await userAddresses(env, user) : [];
	const responses = [await selectProps(wanted, properties(target.kind, target.area, user, addresses))];
	if (target.kind === "home" && depth === "1") {
		if (target.area === "calendars") {
			const db = getDb(env);
			const baseId = calendarCollectionId(auth.userId);
			const further = await db.select({ id: davCollections.id }).from(davCollections)
				.where(and(eq(davCollections.userId, auth.userId), eq(davCollections.kind, "calendar"), ne(davCollections.id, baseId))).limit(1);
			const entries = further.length ? await listCalendars(db, auth.userId) : [baseCalendar(auth.userId)];
			for (const entry of entries) {
				const calendarCtx: DavContext = { ...ctx, calendar: entry };
				responses.push(await selectProps(wanted, { href: collectionPathFor("calendars", calendarCtx), props: collectionProperties("calendars", calendarCtx) }));
			}
		} else {
			responses.push(await selectProps(wanted, { href: collectionPathFor("addressbooks", ctx), props: collectionProperties("addressbooks", ctx) }));
		}
	}
	return new Response(multistatus(responses), { status: 207, headers: XML_HEADERS });
}

/** PROPFIND on one resource (Depth 0 or 1 alike: it has no children). */
async function propfindResource(ctx: DavContext, target: { area: Area; name: string }, wanted: DavElement | undefined): Promise<Response> {
	const member = await davArea(target.area).loadMeta(ctx, target.name);
	if (!member) return text(404, "Not found");
	return new Response(multistatus([await memberResponse(target.area, ctx, member, wanted)]), { status: 207, headers: XML_HEADERS });
}
