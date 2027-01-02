import { and, asc, eq, inArray, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { schemaDialect } from "@/db/dialect";
import { calendarEvents, calendarOptions, davChanges, davCollections, davSyncState, users } from "@/db/schema";
import { isMissingTableError, isUniqueConstraintError } from "@/lib/database-errors";
import {
	BASE_CALENDAR_SLUG,
	calendarCollectionId,
	calendarCollectionIdForSlug,
	calendarSlugFromCollectionId,
	calendarStreamId,
	calendarTombstoneKey,
	isValidCalendarSlug,
} from "@/lib/dav/changes";
import { calendarMultipleReady, calendarSchemaReady } from "./uid";

/**
 * Several calendars per person: the base calendar (collection id `cal:<userId>`, JMAP id `cal-<userId>`, DAV slug
 * `default`) plus rows of `dav_collections` with `kind = 'calendar'` whose collection id is `cal:<userId>:<slug>`.
 * All functions return typed results, not HTTP responses, and work before the migrations ran: before them there is
 * only the base calendar and operations that need the new table answer `unavailable`.
 */

export const MAX_CALENDARS_PER_USER = 50;
export const MAX_CALENDAR_NAME_BYTES = 255;
export const DEFAULT_CALENDAR_NAME = "Mailflare";
export const DEFAULT_CALENDAR_COLOR = "#2563eb";
export const DEFAULT_CALENDAR_EVENT_CHUNK = 50;

const CALENDAR_COLOR_NAMES: Record<string, string> = {
	black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", yellow: "#ffff00",
	orange: "#f97316", purple: "#800080", violet: "#7c3aed", rose: "#db2777", emerald: "#16a34a",
	gray: "#808080", grey: "#808080", silver: "#c0c0c0", maroon: "#800000", olive: "#808000",
	lime: "#00ff00", aqua: "#00ffff", cyan: "#00ffff", teal: "#0d9488", navy: "#000080",
	fuchsia: "#ff00ff", magenta: "#ff00ff", pink: "#ffc0cb", brown: "#a52a2a", gold: "#ffd700",
	indigo: "#4b0082", coral: "#ff7f50", crimson: "#dc143c", turquoise: "#40e0d0", salmon: "#fa8072",
	amber: "#d97706", slate: "#64748b", sky: "#0ea5e9",
};

/** The CSS3 colour names RFC 7986 allows for iCalendar COLOR, mapped to `#rrggbb`. */
export const CSS3_COLORS: Record<string, string> = {
	aliceblue: "#f0f8ff", antiquewhite: "#faebd7", aqua: "#00ffff", aquamarine: "#7fffd4", azure: "#f0ffff",
	beige: "#f5f5dc", bisque: "#ffe4c4", black: "#000000", blanchedalmond: "#ffebcd", blue: "#0000ff",
	blueviolet: "#8a2be2", brown: "#a52a2a", burlywood: "#deb887", cadetblue: "#5f9ea0", chartreuse: "#7fff00",
	chocolate: "#d2691e", coral: "#ff7f50", cornflowerblue: "#6495ed", cornsilk: "#fff8dc", crimson: "#dc143c",
	cyan: "#00ffff", darkblue: "#00008b", darkcyan: "#008b8b", darkgoldenrod: "#b8860b", darkgray: "#a9a9a9",
	darkgreen: "#006400", darkgrey: "#a9a9a9", darkkhaki: "#bdb76b", darkmagenta: "#8b008b", darkolivegreen: "#556b2f",
	darkorange: "#ff8c00", darkorchid: "#9932cc", darkred: "#8b0000", darksalmon: "#e9967a", darkseagreen: "#8fbc8f",
	darkslateblue: "#483d8b", darkslategray: "#2f4f4f", darkslategrey: "#2f4f4f", darkturquoise: "#00ced1", darkviolet: "#9400d3",
	deeppink: "#ff1493", deepskyblue: "#00bfff", dimgray: "#696969", dimgrey: "#696969", dodgerblue: "#1e90ff",
	firebrick: "#b22222", floralwhite: "#fffaf0", forestgreen: "#228b22", fuchsia: "#ff00ff", gainsboro: "#dcdcdc",
	ghostwhite: "#f8f8ff", gold: "#ffd700", goldenrod: "#daa520", gray: "#808080", green: "#008000",
	greenyellow: "#adff2f", grey: "#808080", honeydew: "#f0fff0", hotpink: "#ff69b4", indianred: "#cd5c5c",
	indigo: "#4b0082", ivory: "#fffff0", khaki: "#f0e68c", lavender: "#e6e6fa", lavenderblush: "#fff0f5",
	lawngreen: "#7cfc00", lemonchiffon: "#fffacd", lightblue: "#add8e6", lightcoral: "#f08080", lightcyan: "#e0ffff",
	lightgoldenrodyellow: "#fafad2", lightgray: "#d3d3d3", lightgreen: "#90ee90", lightgrey: "#d3d3d3", lightpink: "#ffb6c1",
	lightsalmon: "#ffa07a", lightseagreen: "#20b2aa", lightskyblue: "#87cefa", lightslategray: "#778899", lightslategrey: "#778899",
	lightsteelblue: "#b0c4de", lightyellow: "#ffffe0", lime: "#00ff00", limegreen: "#32cd32", linen: "#faf0e6",
	magenta: "#ff00ff", maroon: "#800000", mediumaquamarine: "#66cdaa", mediumblue: "#0000cd", mediumorchid: "#ba55d3",
	mediumpurple: "#9370db", mediumseagreen: "#3cb371", mediumslateblue: "#7b68ee", mediumspringgreen: "#00fa9a", mediumturquoise: "#48d1cc",
	mediumvioletred: "#c71585", midnightblue: "#191970", mintcream: "#f5fffa", mistyrose: "#ffe4e1", moccasin: "#ffe4b5",
	navajowhite: "#ffdead", navy: "#000080", oldlace: "#fdf5e6", olive: "#808000", olivedrab: "#6b8e23",
	orange: "#ffa500", orangered: "#ff4500", orchid: "#da70d6", palegoldenrod: "#eee8aa", palegreen: "#98fb98",
	paleturquoise: "#afeeee", palevioletred: "#db7093", papayawhip: "#ffefd5", peachpuff: "#ffdab9", peru: "#cd853f",
	pink: "#ffc0cb", plum: "#dda0dd", powderblue: "#b0e0e6", purple: "#800080", red: "#ff0000",
	rosybrown: "#bc8f8f", royalblue: "#4169e1", saddlebrown: "#8b4513", salmon: "#fa8072", sandybrown: "#f4a460",
	seagreen: "#2e8b57", seashell: "#fff5ee", sienna: "#a0522d", silver: "#c0c0c0", skyblue: "#87ceeb",
	slateblue: "#6a5acd", slategray: "#708090", slategrey: "#708090", snow: "#fffafa", springgreen: "#00ff7f",
	steelblue: "#4682b4", tan: "#d2b48c", teal: "#008080", thistle: "#d8bfd8", tomato: "#ff6347",
	turquoise: "#40e0d0", violet: "#ee82ee", wheat: "#f5deb3", white: "#ffffff", whitesmoke: "#f5f5f5",
	yellow: "#ffff00", yellowgreen: "#9acd32",
};

const rgbOfHex = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** Parses a CSS3 colour name or `#rgb`/`#rrggbb`/`#rrggbbaa` into lower-case visible hex, else null. */
export function parseDavColor(value: string | null | undefined): string | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (!raw) return null;
	if (/^#[0-9a-f]{3}$/.test(raw)) return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
	if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
	if (/^#[0-9a-f]{8}$/.test(raw)) return raw.endsWith("ff") ? raw.slice(0, 7) : raw;
	return CSS3_COLORS[raw] ?? null;
}

/** Whether two colour values name the same RGB colour (ignoring opacity). */
export function sameDavColor(left: string | null | undefined, right: string | null | undefined): boolean {
	const a = parseDavColor(left);
	const b = parseDavColor(right);
	return !!a && !!b && a.slice(0, 7) === b.slice(0, 7);
}

/** The nearest CSS3 name for a colour value (RGB distance, deterministic tie-break), or null when unreadable. */
export function davColorNameFor(value: string | null | undefined): string | null {
	const parsed = parseDavColor(value);
	if (!parsed) return null;
	const [r, g, b] = rgbOfHex(parsed);
	let best: string | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const [name, hex] of Object.entries(CSS3_COLORS)) {
		const [nr, ng, nb] = rgbOfHex(hex);
		const distance = (r - nr) ** 2 + (g - ng) ** 2 + (b - nb) ** 2;
		if (distance < bestDistance || (distance === bestDistance && best !== null && (name.length < best.length || (name.length === best.length && name < best)))) {
			best = name;
			bestDistance = distance;
		}
	}
	return best;
}

/** The colour a client sees: lower-case `#rrggbb`, or `#rrggbbaa` when it has alpha; the default when unset. */
export function calendarVisibleColor(stored: string | null | undefined): string {
	const raw = (stored ?? "").trim().toLowerCase();
	if (!raw) return DEFAULT_CALENDAR_COLOR;
	if (raw === "blue") return DEFAULT_CALENDAR_COLOR;
	if (/^#[0-9a-f]{3}$/.test(raw)) return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
	if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
	if (/^#[0-9a-f]{8}$/.test(raw)) return raw.endsWith("ff") ? raw.slice(0, 7) : raw;
	const named = CALENDAR_COLOR_NAMES[raw];
	return named ?? DEFAULT_CALENDAR_COLOR;
}

/** The stored `#rrggbbaa` form of a colour a caller sent, or null when it is not a colour. */
export function normalizeCalendarColorInput(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (!raw) return null;
	if (raw === "blue") return `${DEFAULT_CALENDAR_COLOR}ff`;
	if (/^#[0-9a-f]{3}$/.test(raw)) return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}ff`;
	if (/^#[0-9a-f]{6}$/.test(raw)) return `${raw}ff`;
	if (/^#[0-9a-f]{8}$/.test(raw)) return raw;
	const named = CALENDAR_COLOR_NAMES[raw];
	return named ? `${named}ff` : null;
}

function storedColor(value: unknown): string | null {
	const visible = typeof value === "string" ? calendarVisibleColor(value) : DEFAULT_CALENDAR_COLOR;
	return visible.length === 7 ? `${visible}ff` : visible;
}

export type Calendar = {
	/** Collection id: `cal:<userId>` for the base calendar, `cal:<userId>:<slug>` for a further one. */
	id: string;
	slug: string;
	/** JMAP Calendar id: `cal-<userId>` for the base calendar, `cal-<slug>` for a further one. */
	jmapId: string;
	name: string;
	description: string | null;
	color: string;
	sortOrder: number;
	isVisible: boolean;
	inAvailability: boolean;
	isDefault: boolean;
	isBase: boolean;
};

export type CalendarError =
	| "unavailable"
	| "notFound"
	| "destinationNotFound"
	| "invalidInput"
	| "invalidName"
	| "invalidSlug"
	| "slugTaken"
	| "limitReached"
	| "invalidColor"
	| "invalidSortOrder"
	| "cannotDeleteBase"
	| "cannotDeleteDefault"
	| "sameCalendar";

export type ResolveCalendarResult = { ok: true; calendar: Calendar } | { ok: false; error: "notFound" };
export type CalendarActionResult = { ok: true; calendar: Calendar } | { ok: false; error: CalendarError };

export type CreateCalendarInput = {
	name: string;
	slug?: string | null;
	color?: string | null;
	description?: string | null;
	sortOrder?: number | null;
	isVisible?: boolean;
	inAvailability?: boolean;
};

export type UpdateCalendarInput = {
	name?: string;
	description?: string | null;
	color?: string | null;
	sortOrder?: number | null;
	isVisible?: boolean;
	inAvailability?: boolean;
};

export type CalendarDeleteMode = { mode: "delete-events" } | { mode: "move"; toCalendarId: string };
export type CalendarDeleteOptions = {
	chunkSize?: number;
	maxEvents?: number;
	/** Runs for each page's deleted events before their rows are removed, so activity and rooms survive an interrupted request. */
	beforeDelete?: (events: CalendarDeletedEvent[]) => Promise<void> | void;
};
export type CalendarDeletedEvent = { id: string; title: string; attendees: string };
export type CalendarDeleteResult =
	| { ok: true; done: boolean; deleted: number; moved: number; deletedEvents: CalendarDeletedEvent[] }
	| { ok: false; error: CalendarError };
export type CalendarStatementsResult =
	| { ok: true; calendar: Calendar; statements: unknown[] }
	| { ok: false; error: CalendarError };

export type MoveCalendarEventsOptions = { chunkSize?: number; maxEvents?: number };
export type MoveCalendarEventsResult =
	| { ok: true; done: boolean; moved: number }
	| { ok: false; error: CalendarError };

export type CountCalendarEventsResult = { ok: true; count: number } | { ok: false; error: CalendarError };

export type CalendarAvailability = {
	/** Every calendar collection id of each user, including the base calendar. */
	calendars: Map<string, Set<string>>;
	/** Calendar collection ids whose `calendar_options.in_availability` is false. */
	unavailable: Map<string, Set<string>>;
};

/** Thrown by writers (shared insert, import) when an explicit calendar id is not one of the user's calendars. */
export class CalendarNotFoundError extends Error {
	constructor(readonly calendarId: string) {
		super(`Calendar not found: ${calendarId}`);
		this.name = "CalendarNotFoundError";
	}
}

type CollectionRow = {
	id: string;
	userId: string;
	displayName: string | null;
	description: string | null;
	color: string | null;
	sortOrder: number | null;
};
type OptionRow = { collectionId: string; userId: string; isVisible: boolean; inAvailability: boolean; isDefault: boolean };
type CalendarState = {
	schemaReady: boolean;
	multipleReady: boolean;
	calendars: Calendar[];
	collections: Map<string, CollectionRow>;
	options: Map<string, OptionRow>;
};

const baseIdOf = (userId: string) => calendarCollectionId(userId);
const baseJmapId = (userId: string) => `cal-${userId}`;
const furtherJmapId = (slug: string) => `cal-${slug}`;

function calendarNameBytes(name: string): number {
	return new TextEncoder().encode(name).byteLength;
}

function calendarFrom(row: CollectionRow | undefined, userId: string, slug: string, option: OptionRow | undefined, isDefault: boolean): Calendar {
	const isBase = slug === BASE_CALENDAR_SLUG;
	const id = row?.id ?? calendarCollectionIdForSlug(userId, slug) ?? baseIdOf(userId);
	return {
		id,
		slug,
		jmapId: isBase ? baseJmapId(userId) : furtherJmapId(slug),
		name: row?.displayName?.trim() ? row.displayName : DEFAULT_CALENDAR_NAME,
		description: row?.description ?? null,
		color: calendarVisibleColor(row?.color),
		sortOrder: row?.sortOrder ?? 0,
		isVisible: option?.isVisible ?? true,
		inAvailability: option?.inAvailability ?? true,
		isDefault,
		isBase,
	};
}

async function loadState(db: AppDatabase, userId: string): Promise<CalendarState> {
	const schemaReady = await calendarSchemaReady(db);
	const multipleReady = schemaReady && await calendarMultipleReady(db);
	let rows: CollectionRow[] = [];
	try {
		rows = await db
			.select({
				id: davCollections.id,
				userId: davCollections.userId,
				displayName: davCollections.displayName,
				description: davCollections.description,
				color: davCollections.color,
				sortOrder: davCollections.sortOrder,
			})
			.from(davCollections)
			.where(and(eq(davCollections.userId, userId), eq(davCollections.kind, "calendar")))
			.orderBy(asc(davCollections.id));
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	const collections = new Map<string, CollectionRow>();
	for (const row of rows) {
		if (calendarSlugFromCollectionId(userId, row.id) === null) continue;
		collections.set(row.id, { ...row });
	}
	const baseId = baseIdOf(userId);
	const baseSlug = BASE_CALENDAR_SLUG;
	const slugged: Array<{ id: string; slug: string; row: CollectionRow | undefined }> = [
		{ id: baseId, slug: baseSlug, row: collections.get(baseId) },
	];
	for (const row of [...collections.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		if (row.id === baseId) continue;
		const slug = calendarSlugFromCollectionId(userId, row.id);
		if (slug && slug !== BASE_CALENDAR_SLUG) slugged.push({ id: row.id, slug, row });
	}
	const options = new Map<string, OptionRow>();
	if (multipleReady) {
		const optionRows = await db
			.select({
				collectionId: calendarOptions.collectionId,
				userId: calendarOptions.userId,
				isVisible: calendarOptions.isVisible,
				inAvailability: calendarOptions.inAvailability,
				isDefault: calendarOptions.isDefault,
			})
			.from(calendarOptions)
			.where(eq(calendarOptions.userId, userId));
		for (const row of optionRows) {
			if (!slugged.some((entry) => entry.id === row.collectionId)) continue;
			options.set(row.collectionId, row);
		}
	}
	const defaultId = [...options.values()]
		.filter((row) => row.isDefault)
		.map((row) => row.collectionId)
		.sort()[0] ?? baseId;
	const calendars = slugged.map((entry) => calendarFrom(entry.row, userId, entry.slug, options.get(entry.id), entry.id === defaultId));
	calendars.sort((a, b) => (a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { schemaReady, multipleReady, calendars, collections, options };
}

/**
 * JMAP Calendar id of a stored `calendar_events.calendar_id`: the base id for null, foreign, malformed or unknown
 * ids. With `calendars` loaded the lookup is exact; without it only the slug syntax is checked.
 */
export function calendarJmapIdForStored(
	userId: string,
	storedCalendarId: string | null | undefined,
	calendars?: readonly Pick<Calendar, "id" | "jmapId" | "isBase">[],
): string {
	const base = baseJmapId(userId);
	if (!storedCalendarId) return base;
	if (calendars) return (calendars.find((calendar) => calendar.id === storedCalendarId) ?? calendars.find((calendar) => calendar.isBase))?.jmapId ?? base;
	const slug = calendarSlugFromCollectionId(userId, storedCalendarId);
	return slug && slug !== BASE_CALENDAR_SLUG ? furtherJmapId(slug) : base;
}

/** One user's calendars in display order, with options and defaults resolved; the base calendar is always present. */
export async function listCalendars(db: AppDatabase, userId: string): Promise<Calendar[]> {
	return (await loadState(db, userId)).calendars;
}

function resolveInList(calendars: Calendar[], ref: string): Calendar | null {
	if (!ref) return null;
	return calendars.find((calendar) => calendar.id === ref)
		?? calendars.find((calendar) => calendar.jmapId === ref)
		?? calendars.find((calendar) => calendar.slug === ref)
		?? null;
}

/** Resolves a collection id (`cal:<user>[:<slug>]`), JMAP id (`cal-<user>`/`cal-<slug>`) or slug of this user. */
export async function resolveCalendar(db: AppDatabase, userId: string, ref: string): Promise<ResolveCalendarResult> {
	const referee = resolveInList((await loadState(db, userId)).calendars, ref);
	return referee ? { ok: true, calendar: referee } : { ok: false, error: "notFound" };
}

/** Exact slug lookup for CalDAV paths: never falls back to a JMAP id, and compares case-sensitively. */
export async function getCalendarBySlug(db: AppDatabase, userId: string, slug: string): Promise<ResolveCalendarResult> {
	const calendar = (await loadState(db, userId)).calendars.find((entry) => entry.slug === slug);
	return calendar ? { ok: true, calendar } : { ok: false, error: "notFound" };
}

/** Exact JMAP id lookup: never falls back to a slug, and compares case-sensitively. */
export async function getCalendarByJmapId(db: AppDatabase, userId: string, jmapId: string): Promise<ResolveCalendarResult> {
	const calendar = (await loadState(db, userId)).calendars.find((entry) => entry.jmapId === jmapId);
	return calendar ? { ok: true, calendar } : { ok: false, error: "notFound" };
}

/** Reads one calendar of this user; any other user's id is `notFound`. */
export async function getCalendar(db: AppDatabase, userId: string, ref: string): Promise<ResolveCalendarResult> {
	return resolveCalendar(db, userId, ref);
}

/** The default calendar: the one with `is_default`, else the base calendar. Always exists. */
export async function getDefaultCalendar(db: AppDatabase, userId: string): Promise<Calendar> {
	const calendars = (await loadState(db, userId)).calendars;
	return calendars.find((calendar) => calendar.isDefault) ?? calendars[0]!;
}

/** Stored `calendar_events.calendar_id` of each user's default calendar: null for the base calendar. */
export async function defaultCalendarIdsForUsers(db: AppDatabase, userIds: string[]): Promise<Map<string, string | null>> {
	const unique = [...new Set(userIds)];
	const result = new Map<string, string | null>(unique.map((userId) => [userId, null]));
	if (!unique.length) return result;
	const schemaReady = await calendarSchemaReady(db);
	const multipleReady = schemaReady && await calendarMultipleReady(db);
	if (!multipleReady) return result;
	const defaults = await db
		.select({ collectionId: calendarOptions.collectionId, userId: calendarOptions.userId })
		.from(calendarOptions)
		.where(and(inArray(calendarOptions.userId, unique), eq(calendarOptions.isDefault, true)))
		.orderBy(asc(calendarOptions.collectionId));
	if (!defaults.length) return result;
	const candidateIds = [...new Set(defaults.map((row) => row.collectionId))];
	const collections = await db
		.select({ id: davCollections.id, userId: davCollections.userId })
		.from(davCollections)
		.where(and(inArray(davCollections.id, candidateIds), eq(davCollections.kind, "calendar")));
	const valid = new Set(collections.map((row) => `${row.userId}\u0000${row.id}`));
	const chosen = new Set<string>();
	for (const row of defaults) {
		if (chosen.has(row.userId) || !valid.has(`${row.userId}\u0000${row.collectionId}`)) continue;
		chosen.add(row.userId);
		const slug = calendarSlugFromCollectionId(row.userId, row.collectionId);
		result.set(row.userId, slug && slug !== BASE_CALENDAR_SLUG ? row.collectionId : null);
	}
	return result;
}

export async function defaultCalendarIdForUser(db: AppDatabase, userId: string): Promise<string | null> {
	return (await defaultCalendarIdsForUsers(db, [userId])).get(userId) ?? null;
}

/**
 * Stored `calendar_id` for a write: undefined = the user's default calendar, null = the base calendar, a string =
 * one of the user's calendars (checked against their own rows, case-sensitively).
 */
export async function storedCalendarIdForWrite(db: AppDatabase, userId: string, calendarId: string | null | undefined): Promise<string | null> {
	if (calendarId === null) return null;
	if (calendarId === undefined) return defaultCalendarIdForUser(db, userId);
	const resolved = await resolveCalendar(db, userId, calendarId);
	if (!resolved.ok) throw new CalendarNotFoundError(calendarId);
	return resolved.calendar.isBase ? null : resolved.calendar.id;
}

/** Stored calendar id for a value copied from an existing row: a dangling or foreign id counts as the base calendar. */
export async function effectiveCalendarId(db: AppDatabase, userId: string, calendarId: string | null | undefined): Promise<string | null> {
	if (!calendarId || calendarId === baseIdOf(userId)) return null;
	const slug = calendarSlugFromCollectionId(userId, calendarId);
	if (!slug || slug === BASE_CALENDAR_SLUG) return null;
	const [row] = await db
		.select({ id: davCollections.id })
		.from(davCollections)
		.where(and(eq(davCollections.id, calendarId), eq(davCollections.userId, userId), eq(davCollections.kind, "calendar")))
		.limit(1);
	return row?.id === calendarId ? row.id : null;
}

/** SQL condition for rows that belong to `calendar`: the base calendar also covers null and dangling ids. */
export function calendarMembershipCondition(userId: string, calendar: Pick<Calendar, "id" | "isBase">): SQL {
	if (calendar.isBase) {
		const sameId = schemaDialect() === "mysql"
			? sql`cast(dc.${sql.identifier("id")} as binary) = cast(${calendarEvents.calendarId} as binary)`
			: sql`dc.${sql.identifier("id")} = ${calendarEvents.calendarId}`;
		return sql`not exists (select 1 from ${davCollections} dc where dc.${sql.identifier("user_id")} = ${calendarEvents.userId} and dc.${sql.identifier("kind")} = 'calendar' and dc.${sql.identifier("id")} <> ${baseIdOf(userId)} and ${sameId})`;
	}
	return schemaDialect() === "mysql"
		? sql`cast(${calendarEvents.calendarId} as binary) = cast(${calendar.id} as binary)`
		: sql`${calendarEvents.calendarId} = ${calendar.id}`;
}

/** Calendar ids and the ones excluded from busy checks, for a set of users (booking). Empty maps before migration. */
export async function calendarAvailabilityForUsers(db: AppDatabase, userIds: string[]): Promise<CalendarAvailability> {
	const unique = [...new Set(userIds)];
	const calendars = new Map<string, Set<string>>();
	const unavailable = new Map<string, Set<string>>();
	for (const userId of unique) {
		calendars.set(userId, new Set([baseIdOf(userId)]));
		unavailable.set(userId, new Set());
	}
	if (!unique.length) return { calendars, unavailable };
	const schemaReady = await calendarSchemaReady(db);
	const multipleReady = schemaReady && await calendarMultipleReady(db);
	if (!multipleReady) return { calendars, unavailable };
	const collections = await db
		.select({ id: davCollections.id, userId: davCollections.userId })
		.from(davCollections)
		.where(and(inArray(davCollections.userId, unique), eq(davCollections.kind, "calendar")));
	for (const row of collections) {
		if (calendarSlugFromCollectionId(row.userId, row.id) === null) continue;
		calendars.get(row.userId)?.add(row.id);
	}
	const options = await db
		.select({ collectionId: calendarOptions.collectionId, userId: calendarOptions.userId, inAvailability: calendarOptions.inAvailability })
		.from(calendarOptions)
		.where(inArray(calendarOptions.userId, unique));
	for (const row of options) {
		if (row.inAvailability) continue;
		if (!calendars.get(row.userId)?.has(row.collectionId)) continue;
		unavailable.get(row.userId)?.add(row.collectionId);
	}
	return { calendars, unavailable };
}

/** Whether an event of `userId` belongs to a calendar excluded from busy checks (a foreign id counts as base). */
export function eventIsInUnavailableCalendar(userId: string, calendarId: string | null | undefined, availability: CalendarAvailability): boolean {
	const baseId = baseIdOf(userId);
	const effective = calendarId && availability.calendars.get(userId)?.has(calendarId) ? calendarId : baseId;
	return availability.unavailable.get(userId)?.has(effective) ?? false;
}

function slugBaseFromName(name: string): string {
	const ascii = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
	const base = ascii.replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
	return base || "calendar";
}

function generatedSlug(base: string, userId: string, index: number, taken: Set<string>): string {
	let bump = Math.max(1, index);
	for (;;) {
		const suffix = bump > 1 ? `-${bump}` : "";
		const trimmed = base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/g, "") || "calendar";
		const candidate = `${trimmed}${suffix}`;
		if (isValidCalendarSlug(candidate, userId) && !taken.has(candidate.toLowerCase())) return candidate;
		bump += 1;
	}
}

function validName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.trim();
	if (!name || calendarNameBytes(name) > MAX_CALENDAR_NAME_BYTES) return null;
	return name;
}

function validSortOrder(value: unknown): number | null {
	if (value === null || value === undefined) return 0;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= 2 ** 31) return null;
	return value;
}

async function commit(db: AppDatabase, statements: unknown[]): Promise<void> {
	if (!statements.length) return;
	if (statements.length === 1) {
		await (statements[0] as PromiseLike<unknown>);
		return;
	}
	await db.batch(statements as never);
}

/** Serialises in-process calendar create/default batches on one database binding; the database guards stay the authority. */
const calendarWriteLocks = new WeakMap<object, Promise<unknown>>();
function withCalendarWriteLock<T>(db: object, run: () => Promise<T>): Promise<T> {
	const previous = calendarWriteLocks.get(db) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(run);
	calendarWriteLocks.set(db, next.catch(() => undefined));
	return next;
}

function calendarCreateInvalidSql(userId: string, id: string) {
	const baseId = baseIdOf(userId);
	// Inserting this row must not pass 49 further calendars or take a slug that differs only by case.
	return sql`((select count(*) from ${davCollections} dc
		where dc.${sql.identifier("user_id")} = ${userId} and dc.${sql.identifier("kind")} = 'calendar'
			and dc.${sql.identifier("id")} <> ${baseId}) > ${MAX_CALENDARS_PER_USER - 1})
		or exists (select 1 from ${davCollections} dup
			where dup.${sql.identifier("user_id")} = ${userId} and dup.${sql.identifier("kind")} = 'calendar'
				and lower(dup.${sql.identifier("id")}) = lower(${id}) and dup.${sql.identifier("id")} <> ${id})`;
}

function calendarCreateGuardStatements(db: AppDatabase, userId: string, id: string): unknown[] {
	const token = crypto.randomUUID();
	const first = `guard:${token}:a`;
	const second = `guard:${token}:b`;
	const invalid = calendarCreateInvalidSql(userId, id);
	return [
		db.insert(davSyncState).values([
			{ collectionId: first, epoch: "guard", floor: 0 },
			{ collectionId: sql`case when ${invalid} then ${first} else ${second} end` as unknown as string, epoch: "guard", floor: 0 },
		]),
		db.delete(davSyncState).where(inArray(davSyncState.collectionId, [first, second])),
	];
}

/**
 * Statements that create several calendars in one batch: one user lock, chunked collection and option inserts,
 * shared guards and one token cleanup. For callers that validated each calendar with createCalendarStatements.
 */
export function createCalendarsBatchStatements(db: AppDatabase, userId: string, calendars: readonly Calendar[], now = new Date()): unknown[] {
	if (!calendars.length) return [];
	const statements: unknown[] = [
		// Serialises concurrent creates for this user on every database before the count is read.
		db.update(users).set({ name: sql`name` } as never).where(eq(users.id, userId)),
	];
	for (let offset = 0; offset < calendars.length; offset += 10) {
		statements.push(db.insert(davCollections).values(calendars.slice(offset, offset + 10).map((calendar) => ({
			id: calendar.id,
			userId,
			kind: "calendar" as const,
			displayName: calendar.name,
			description: calendar.description,
			color: normalizeCalendarColorInput(calendar.color) ?? `${DEFAULT_CALENDAR_COLOR}ff`,
			sortOrder: calendar.sortOrder,
			createdAt: now,
			updatedAt: now,
		}))));
	}
	const withOptions = calendars.filter((calendar) => !calendar.isVisible || !calendar.inAvailability);
	for (let offset = 0; offset < withOptions.length; offset += 15) {
		statements.push(db.insert(calendarOptions).values(withOptions.slice(offset, offset + 15).map((calendar) => ({
			collectionId: calendar.id,
			userId,
			isVisible: calendar.isVisible,
			inAvailability: calendar.inAvailability,
			isDefault: false,
		}))));
	}
	const prefix = `guard:batch:${crypto.randomUUID()}:`;
	for (let offset = 0; offset < calendars.length; offset += 5) {
		const group = calendars.slice(offset, offset + 5);
		const rows: { collectionId: string; epoch: string; floor: number }[] = [];
		for (const [index, calendar] of group.entries()) {
			const first = `${prefix}${offset + index}:a`;
			const second = `${prefix}${offset + index}:b`;
			const invalid = calendarCreateInvalidSql(userId, calendar.id);
			rows.push(
				{ collectionId: first, epoch: "guard", floor: 0 },
				{ collectionId: sql`case when ${invalid} then ${first} else ${second} end` as unknown as string, epoch: "guard", floor: 0 },
			);
		}
		statements.push(db.insert(davSyncState).values(rows));
	}
	statements.push(db.delete(davSyncState).where(sql`${davSyncState.collectionId} like ${`${prefix}%`}`));
	return statements;
}

/**
 * Statements that create a further calendar, for callers that must put them in a batch next to their own guard
 * statements. The insert only writes while the user has fewer than 50 calendars, so parallel creates cannot pass
 * the limit; a unique guard aborts the batch when the insert did not happen.
 */
export async function createCalendarStatements(
	db: AppDatabase,
	userId: string,
	input: CreateCalendarInput,
	options: { reservedSlugs?: readonly string[]; reservedCount?: number } = {},
): Promise<CalendarStatementsResult> {
	const state = await loadState(db, userId);
	if (!state.multipleReady) return { ok: false, error: "unavailable" };
	if (!input || typeof input !== "object") return { ok: false, error: "invalidInput" };
	const name = validName(input.name);
	if (!name) return { ok: false, error: "invalidName" };
	if (state.calendars.length + (options.reservedCount ?? 0) >= MAX_CALENDARS_PER_USER) return { ok: false, error: "limitReached" };
	const color = input.color === undefined || input.color === null ? DEFAULT_CALENDAR_COLOR : normalizeCalendarColorInput(input.color);
	if (!color) return { ok: false, error: "invalidColor" };
	const sortOrder = validSortOrder(input.sortOrder);
	if (sortOrder === null) return { ok: false, error: "invalidSortOrder" };
	if (input.isVisible !== undefined && typeof input.isVisible !== "boolean") return { ok: false, error: "invalidInput" };
	if (input.inAvailability !== undefined && typeof input.inAvailability !== "boolean") return { ok: false, error: "invalidInput" };
	if (input.description !== undefined && input.description !== null && typeof input.description !== "string") return { ok: false, error: "invalidInput" };
	const isVisible = input.isVisible ?? true;
	const inAvailability = input.inAvailability ?? true;
	const takenSlugs = new Set([
		...state.calendars.map((calendar) => calendar.slug.toLowerCase()),
		...(options.reservedSlugs ?? []).map((slug) => slug.toLowerCase()),
	]);
	let slug: string;
	if (input.slug !== undefined && input.slug !== null) {
		if (typeof input.slug !== "string" || !isValidCalendarSlug(input.slug, userId)) return { ok: false, error: "invalidSlug" };
		slug = input.slug;
		if (takenSlugs.has(slug.toLowerCase())) return { ok: false, error: "slugTaken" };
	} else {
		slug = generatedSlug(slugBaseFromName(name), userId, 1, takenSlugs);
	}
	const id = calendarCollectionIdForSlug(userId, slug);
	if (!id) return { ok: false, error: "invalidSlug" };
	const description = typeof input.description === "string" ? input.description : null;
	const now = new Date();
	const statements: unknown[] = [
		// Serialises concurrent creates for this user on every database before the count is read.
		db.update(users).set({ name: sql`name` } as never).where(eq(users.id, userId)),
		db.insert(davCollections).values({
			id,
			userId,
			kind: "calendar",
			displayName: name,
			description,
			color,
			sortOrder,
			createdAt: now,
			updatedAt: now,
		}),
	];
	if (!isVisible || !inAvailability) {
		statements.push(db.insert(calendarOptions).values({ collectionId: id, userId, isVisible, inAvailability, isDefault: false }));
	}
	statements.push(...calendarCreateGuardStatements(db, userId, id));
	const calendar: Calendar = {
		id,
		slug,
		jmapId: furtherJmapId(slug),
		name,
		description,
		color: calendarVisibleColor(color),
		sortOrder,
		isVisible,
		inAvailability,
		isDefault: false,
		isBase: false,
	};
	return { ok: true, calendar, statements };
}

/** Creates a further calendar, making a slug from the name when none is given. At most 50 calendars per user. */
export async function createCalendar(db: AppDatabase, userId: string, input: CreateCalendarInput): Promise<CalendarActionResult> {
	return withCalendarWriteLock(db, async () => {
		for (let attempt = 0; attempt < MAX_CALENDARS_PER_USER; attempt += 1) {
			const built = await createCalendarStatements(db, userId, input);
			if (!built.ok) return built;
			try {
				await commit(db, built.statements);
				return { ok: true, calendar: built.calendar };
			} catch (error) {
				// The guarded insert refused: a parallel create took the slot or the slug, so read the new state again.
				if (!isUniqueConstraintError(error)) throw error;
			}
		}
		const last = await createCalendarStatements(db, userId, input);
		return last.ok ? { ok: false, error: "slugTaken" } : last;
	});
}

/** Statements that update a calendar's metadata and/or options, for callers that batch them with their own guards. */
export async function updateCalendarStatements(db: AppDatabase, userId: string, ref: string, input: UpdateCalendarInput): Promise<CalendarStatementsResult> {
	const state = await loadState(db, userId);
	const current = resolveInList(state.calendars, ref);
	if (!current) return { ok: false, error: "notFound" };
	if (!input || typeof input !== "object") return { ok: false, error: "invalidInput" };
	const wantsOptions = input.isVisible !== undefined || input.inAvailability !== undefined;
	if (wantsOptions && !state.multipleReady) return { ok: false, error: "unavailable" };
	let nextName = current.name;
	if (input.name !== undefined) {
		const name = validName(input.name);
		if (!name) return { ok: false, error: "invalidName" };
		nextName = name;
	}
	let nextDescription = current.description;
	if (input.description !== undefined) {
		if (input.description !== null && typeof input.description !== "string") return { ok: false, error: "invalidInput" };
		nextDescription = input.description;
	}
	let nextColor = current.color;
	if (input.color !== undefined) {
		const color = input.color === null ? DEFAULT_CALENDAR_COLOR : normalizeCalendarColorInput(input.color);
		if (!color) return { ok: false, error: "invalidColor" };
		nextColor = calendarVisibleColor(color);
	}
	let nextSortOrder = current.sortOrder;
	if (input.sortOrder !== undefined) {
		const sortOrder = validSortOrder(input.sortOrder);
		if (sortOrder === null) return { ok: false, error: "invalidSortOrder" };
		nextSortOrder = sortOrder;
	}
	if (input.isVisible !== undefined && typeof input.isVisible !== "boolean") return { ok: false, error: "invalidInput" };
	if (input.inAvailability !== undefined && typeof input.inAvailability !== "boolean") return { ok: false, error: "invalidInput" };
	const nextVisible = input.isVisible ?? current.isVisible;
	const nextAvailability = input.inAvailability ?? current.inAvailability;
	const metadataChanged = nextName !== current.name || nextDescription !== current.description || nextColor !== current.color || nextSortOrder !== current.sortOrder;
	const optionsChanged = state.multipleReady && (nextVisible !== current.isVisible || nextAvailability !== current.inAvailability);
	if (!metadataChanged && !optionsChanged) return { ok: true, calendar: current, statements: [] };
	const now = new Date();
	const statements: unknown[] = [];
	if (metadataChanged) {
		const row = state.collections.get(current.id);
		const color = storedColor(nextColor) ?? `${DEFAULT_CALENDAR_COLOR}ff`;
		if (row) {
			statements.push(db.update(davCollections).set({
				displayName: nextName,
				description: nextDescription,
				color,
				sortOrder: nextSortOrder,
				updatedAt: now,
			}).where(and(eq(davCollections.id, current.id), eq(davCollections.userId, userId))));
		} else {
			statements.push(db.insert(davCollections).values({
				id: current.id,
				userId,
				kind: "calendar",
				displayName: nextName,
				description: nextDescription,
				color,
				sortOrder: nextSortOrder,
				createdAt: now,
				updatedAt: now,
			}));
		}
	}
	if (optionsChanged) {
		const existing = state.options.get(current.id);
		const values = { collectionId: current.id, userId, isVisible: nextVisible, inAvailability: nextAvailability, isDefault: current.isDefault };
		if (existing) {
			statements.push(db.update(calendarOptions).set({ isVisible: nextVisible, inAvailability: nextAvailability }).where(eq(calendarOptions.collectionId, current.id)));
		} else {
			statements.push(db.insert(calendarOptions).values(values));
		}
	}
	return {
		ok: true,
		calendar: {
			...current,
			name: nextName,
			description: nextDescription,
			color: nextColor,
			sortOrder: nextSortOrder,
			isVisible: nextVisible,
			inAvailability: nextAvailability,
		},
		statements,
	};
}

/** Updates metadata and/or options of a calendar of this user. */
export async function updateCalendar(db: AppDatabase, userId: string, ref: string, input: UpdateCalendarInput): Promise<CalendarActionResult> {
	const built = await updateCalendarStatements(db, userId, ref, input);
	if (!built.ok) return built;
	if (built.statements.length) await commit(db, built.statements);
	return { ok: true, calendar: built.calendar };
}

/** Statements that make one calendar the default: clear every default, then the implicit base row, then the target. */
export async function setDefaultCalendarStatements(db: AppDatabase, userId: string, ref: string): Promise<CalendarStatementsResult> {
	const state = await loadState(db, userId);
	if (!state.multipleReady) return { ok: false, error: "unavailable" };
	const target = resolveInList(state.calendars, ref);
	if (!target) return { ok: false, error: "notFound" };
	if (target.isDefault) return { ok: true, calendar: target, statements: [] };
	const implicitBase = ![...state.options.values()].some((option) => option.isDefault);
	const statements: unknown[] = [
		// Serialises concurrent default switches for this user before the old default is cleared.
		db.update(users).set({ name: sql`name` } as never).where(eq(users.id, userId)),
		db.update(calendarOptions).set({ isDefault: false }).where(and(eq(calendarOptions.userId, userId), eq(calendarOptions.isDefault, true))),
	];
	if (implicitBase) {
		const baseOption = state.options.get(baseIdOf(userId));
		statements.push(db.insert(calendarOptions).values({
			collectionId: baseIdOf(userId),
			userId,
			isVisible: baseOption?.isVisible ?? true,
			inAvailability: baseOption?.inAvailability ?? true,
			isDefault: false,
		}).onConflictDoUpdate({ target: calendarOptions.collectionId, set: { isDefault: false } }));
	}
	const targetOption = state.options.get(target.id);
	statements.push(db.insert(calendarOptions).values({
		collectionId: target.id,
		userId,
		isVisible: targetOption?.isVisible ?? true,
		inAvailability: targetOption?.inAvailability ?? true,
		isDefault: true,
	}).onConflictDoUpdate({ target: calendarOptions.collectionId, set: { isDefault: true } }));
	return { ok: true, calendar: { ...target, isDefault: true }, statements };
}

/**
 * Default-switch statements for a calendar that may only exist in the caller's uncommitted batch (a calendar
 * created in the same JMAP request). Clears every default, writes the implicit base row when needed and upserts
 * the target row.
 */
export async function setDefaultCalendarStatementsForTarget(
	db: AppDatabase,
	userId: string,
	target: Pick<Calendar, "id" | "isDefault" | "isBase">,
): Promise<{ ok: true; statements: unknown[] } | { ok: false; error: CalendarError }> {
	const state = await loadState(db, userId);
	if (!state.multipleReady) return { ok: false, error: "unavailable" };
	if (target.isDefault) return { ok: true, statements: [] };
	const implicitBase = ![...state.options.values()].some((option) => option.isDefault);
	const statements: unknown[] = [
		db.update(users).set({ name: sql`name` } as never).where(eq(users.id, userId)),
		db.update(calendarOptions).set({ isDefault: false }).where(and(eq(calendarOptions.userId, userId), eq(calendarOptions.isDefault, true))),
	];
	if (implicitBase) {
		const baseOption = state.options.get(baseIdOf(userId));
		statements.push(db.insert(calendarOptions).values({
			collectionId: baseIdOf(userId),
			userId,
			isVisible: baseOption?.isVisible ?? true,
			inAvailability: baseOption?.inAvailability ?? true,
			isDefault: false,
		}).onConflictDoUpdate({ target: calendarOptions.collectionId, set: { isDefault: false } }));
	}
	const targetOption = state.options.get(target.id);
	statements.push(db.insert(calendarOptions).values({
		collectionId: target.id,
		userId,
		isVisible: targetOption?.isVisible ?? true,
		inAvailability: targetOption?.inAvailability ?? true,
		isDefault: true,
	}).onConflictDoUpdate({ target: calendarOptions.collectionId, set: { isDefault: true } }));
	return { ok: true, statements };
}

/** Makes one calendar of this user the default. Clears every old default and writes the target in one batch. */
export async function setDefaultCalendar(db: AppDatabase, userId: string, ref: string): Promise<CalendarActionResult> {
	return withCalendarWriteLock(db, async () => {
		const built = await setDefaultCalendarStatements(db, userId, ref);
		if (!built.ok) return built;
		if (built.statements.length) await commit(db, built.statements);
		return { ok: true, calendar: built.calendar };
	});
}

type CalendarEventRef = { id: string; calendarId: string | null; title: string; attendees: string };

function eventRowsForCalendar(db: AppDatabase, userId: string, calendar: Calendar, chunk: number): Promise<CalendarEventRef[]> {
	return db
		.select({ id: calendarEvents.id, calendarId: calendarEvents.calendarId, title: calendarEvents.title, attendees: calendarEvents.attendees })
		.from(calendarEvents)
		.where(and(eq(calendarEvents.userId, userId), calendarMembershipCondition(userId, calendar)))
		.orderBy(asc(calendarEvents.id))
		.limit(chunk);
}

function exactEventIds(rows: CalendarEventRef[], calendar: Calendar): string[] {
	if (calendar.isBase) return rows.map((row) => row.id);
	return rows.filter((row) => row.calendarId === calendar.id).map((row) => row.id);
}

function eventChunkOptions(options: { chunkSize?: number; maxEvents?: number } | undefined): { chunkSize: number; maxEvents: number } {
	const requestedChunk = Number.isInteger(options?.chunkSize) && (options?.chunkSize as number) > 0 ? options?.chunkSize as number : DEFAULT_CALENDAR_EVENT_CHUNK;
	const chunkSize = Math.max(1, Math.min(requestedChunk, 90));
	const rawMax = options?.maxEvents;
	const maxEvents = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : Number.POSITIVE_INFINITY;
	return { chunkSize, maxEvents };
}

/**
 * Deletes a further calendar: its events are moved to another calendar or deleted in chunks, and the calendar row
 * goes last so an interrupted delete can be repeated. `maxEvents` stops after that many rows (resumable).
 */
export async function deleteCalendar(
	db: AppDatabase,
	userId: string,
	ref: string,
	mode: CalendarDeleteMode,
	options: CalendarDeleteOptions = {},
): Promise<CalendarDeleteResult> {
	const state = await loadState(db, userId);
	const target = resolveInList(state.calendars, ref);
	if (!target) return { ok: false, error: "notFound" };
	if (target.isBase) return { ok: false, error: "cannotDeleteBase" };
	if (target.isDefault) return { ok: false, error: "cannotDeleteDefault" };
	if (!state.multipleReady) return { ok: false, error: "unavailable" };
	if (!mode || (mode.mode !== "delete-events" && mode.mode !== "move")) return { ok: false, error: "invalidInput" };
	let destination: Calendar | null = null;
	if (mode.mode === "move") {
		destination = resolveInList(state.calendars, mode.toCalendarId);
		if (!destination) return { ok: false, error: "destinationNotFound" };
		if (destination.id === target.id) return { ok: false, error: "sameCalendar" };
	}
	const destinationCalendarId = destination ? (destination.isBase ? null : destination.id) : null;
	const { chunkSize, maxEvents } = eventChunkOptions(options);
	const now = new Date();
	let deleted = 0;
	let moved = 0;
	let processed = 0;
	const deletedEvents: CalendarDeletedEvent[] = [];
	for (;;) {
		if (processed >= maxEvents) {
			const more = await eventRowsForCalendar(db, userId, target, 1);
			if (!more.length) break;
			return { ok: true, done: false, deleted, moved, deletedEvents };
		}
		const take = Math.min(chunkSize, maxEvents - processed);
		const rows = await eventRowsForCalendar(db, userId, target, take);
		const ids = exactEventIds(rows, target);
		if (!ids.length) break;
		if (destination) {
			await db.update(calendarEvents).set({ calendarId: destinationCalendarId, updatedAt: now }).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, ids)));
			moved += ids.length;
		} else {
			const gone = new Set(ids);
			const pageDeleted = rows.filter((row) => gone.has(row.id)).map((row) => ({ id: row.id, title: row.title, attendees: row.attendees }));
			// Side effects first: if the request dies after this, the rows remain and a retry repeats the idempotent work.
			if (pageDeleted.length) await options.beforeDelete?.(pageDeleted);
			await db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, ids)));
			deleted += ids.length;
			deletedEvents.push(...pageDeleted);
		}
		processed += ids.length;
	}
	await commit(db, finalDeleteCalendarStatements(db, userId, target));
	const [remaining] = await db.select({ id: davCollections.id }).from(davCollections).where(and(eq(davCollections.id, target.id), eq(davCollections.userId, userId))).limit(1);
	if (remaining) {
		const fresh = resolveInList((await loadState(db, userId)).calendars, target.id);
		if (fresh?.isDefault) return { ok: false, error: "cannotDeleteDefault" };
		return { ok: true, done: false, deleted, moved, deletedEvents };
	}
	return { ok: true, done: true, deleted, moved, deletedEvents };
}

/**
 * Statements that delete a further calendar row after its events are gone. Both deletes refuse while an event still
 * names this calendar or an option row still marks it as the default, so a race inside the final batch deletes nothing.
 */
export function finalDeleteCalendarStatements(db: AppDatabase, userId: string, target: Pick<Calendar, "id" | "isBase">): unknown[] {
	if (target.isBase) return [];
	const eventInTarget = (alias: string) => schemaDialect() === "mysql"
		? sql`cast(${sql.identifier(alias)}.${sql.identifier("calendar_id")} as binary) = cast(${target.id} as binary)`
		: sql`${sql.identifier(alias)}.${sql.identifier("calendar_id")} = ${target.id}`;
	const noEvents = () => sql`not exists (select 1 from ${calendarEvents} ev where ev.${sql.identifier("user_id")} = ${userId} and ${eventInTarget("ev")})`;
	const noDefault = () => sql`not exists (select 1 from ${calendarOptions} opt where opt.${sql.identifier("collection_id")} = ${target.id} and opt.${sql.identifier("user_id")} = ${userId} and opt.${sql.identifier("is_default")} = ${true})`;
	return [
		db.delete(calendarOptions).where(and(
			eq(calendarOptions.collectionId, target.id),
			eq(calendarOptions.userId, userId),
			eq(calendarOptions.isDefault, false),
			noEvents(),
		)),
		db.delete(davCollections).where(and(
			eq(davCollections.id, target.id),
			eq(davCollections.userId, userId),
			eq(davCollections.kind, "calendar"),
			noEvents(),
			noDefault(),
		)),
	];
}

/** The most event rows one atomic calendar destroy may remove in a single request (JMAP and CalDAV share it). */
export const MAX_CALENDAR_DESTROY_EVENTS = 5000;

/**
 * Statements that delete a further calendar with all its events in one batch: the guarded event delete by calendar
 * membership (a concurrent default switch leaves both untouched), then the guarded calendar row delete. Callers
 * check the bound and read the affected event rows for activity/meeting cleanup before running the batch.
 */
export function deleteCalendarWithEventsStatements(
	db: AppDatabase,
	userId: string,
	target: Pick<Calendar, "id" | "isBase">,
): unknown[] {
	if (target.isBase) return [];
	return [
		db.delete(calendarEvents).where(and(
			eq(calendarEvents.userId, userId),
			calendarMembershipCondition(userId, target),
			notExists(db.select({ one: calendarOptions.collectionId }).from(calendarOptions).where(and(
				eq(calendarOptions.collectionId, target.id),
				eq(calendarOptions.userId, userId),
				eq(calendarOptions.isDefault, true),
			)).limit(1)),
		)),
		...finalDeleteCalendarStatements(db, userId, target),
	];
}

/** Moves all events of one calendar of this user to another in chunks. `maxEvents` makes it resumable. */
export async function moveCalendarEvents(
	db: AppDatabase,
	userId: string,
	fromRef: string,
	toRef: string,
	options: MoveCalendarEventsOptions = {},
): Promise<MoveCalendarEventsResult> {
	const state = await loadState(db, userId);
	const source = resolveInList(state.calendars, fromRef);
	if (!source) return { ok: false, error: "notFound" };
	const destination = resolveInList(state.calendars, toRef);
	if (!destination) return { ok: false, error: "destinationNotFound" };
	if (source.id === destination.id) return { ok: false, error: "sameCalendar" };
	if (!state.multipleReady) return { ok: false, error: "unavailable" };
	const destinationCalendarId = destination.isBase ? null : destination.id;
	const { chunkSize, maxEvents } = eventChunkOptions(options);
	const now = new Date();
	let moved = 0;
	let processed = 0;
	for (;;) {
		if (processed >= maxEvents) {
			const more = await eventRowsForCalendar(db, userId, source, 1);
			if (!more.length) break;
			return { ok: true, done: false, moved };
		}
		const take = Math.min(chunkSize, maxEvents - processed);
		const rows = await eventRowsForCalendar(db, userId, source, take);
		const ids = exactEventIds(rows, source);
		if (!ids.length) break;
		await db.update(calendarEvents).set({ calendarId: destinationCalendarId, updatedAt: now }).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, ids)));
		moved += ids.length;
		processed += ids.length;
	}
	return { ok: true, done: true, moved };
}

/** Counts master events (not per-occurrence or DAV override rows) whose effective calendar is this one. */
export async function countCalendarEvents(db: AppDatabase, userId: string, ref: string): Promise<CountCalendarEventsResult> {
	const state = await loadState(db, userId);
	const calendar = resolveInList(state.calendars, ref);
	if (!calendar) return { ok: false, error: "notFound" };
	const [row] = await db
		.select({ count: sql<number>`count(*)` })
		.from(calendarEvents)
		.where(and(
			eq(calendarEvents.userId, userId),
			or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
			isNull(calendarEvents.recurrenceId),
			calendarMembershipCondition(userId, calendar),
		));
	return { ok: true, count: Number(row?.count ?? 0) };
}

/**
 * Statements that move one event resource (master and its DAV override rows) to another calendar. The caller checks
 * the target and writes the calendar membership update together with its guards in one batch.
 */
export function moveCalendarEventStatements(
	db: AppDatabase,
	userId: string,
	eventId: string,
	calendarId: string | null,
	options: { now?: Date } = {},
): unknown[] {
	const now = options.now ?? new Date();
	return [db.update(calendarEvents).set({ calendarId, updatedAt: now }).where(and(
		eq(calendarEvents.userId, userId),
		or(eq(calendarEvents.id, eventId), eq(calendarEvents.davObjectId, eventId)),
	))];
}

/** Statement that writes the `dav~<old name>` destroyed row when a move gives a DAV resource a new name. */
export function calendarMoveTombstoneStatement(db: AppDatabase, userId: string, oldName: string): unknown {
	return db.insert(davChanges).values({
		collectionId: calendarStreamId(userId),
		objectKey: calendarTombstoneKey(oldName),
		changeType: "destroyed",
		resourceName: oldName,
	});
}

