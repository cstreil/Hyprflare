import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { calendarEvents, calendarOptions, davCollections } from "@/db/schema";
import { isMissingTableError, isUniqueConstraintError } from "@/lib/database-errors";
import {
	BASE_CALENDAR_SLUG,
	calendarCollectionId,
	calendarCollectionIdForSlug,
	calendarSlugFromCollectionId,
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
export type CalendarDeleteOptions = { chunkSize?: number; maxEvents?: number };
export type CalendarDeleteResult =
	| { ok: true; done: boolean; deleted: number; moved: number }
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
		if (isValidCalendarSlug(candidate, userId) && !taken.has(candidate)) return candidate;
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

/** Creates a further calendar, making a slug from the name when none is given. At most 50 calendars per user. */
export async function createCalendar(db: AppDatabase, userId: string, input: CreateCalendarInput): Promise<CalendarActionResult> {
	const state = await loadState(db, userId);
	if (!state.multipleReady) return { ok: false, error: "unavailable" };
	if (!input || typeof input !== "object") return { ok: false, error: "invalidInput" };
	const name = validName(input.name);
	if (!name) return { ok: false, error: "invalidName" };
	if (state.calendars.length >= MAX_CALENDARS_PER_USER) return { ok: false, error: "limitReached" };
	const color = input.color === undefined || input.color === null ? DEFAULT_CALENDAR_COLOR : normalizeCalendarColorInput(input.color);
	if (!color) return { ok: false, error: "invalidColor" };
	const sortOrder = validSortOrder(input.sortOrder);
	if (sortOrder === null) return { ok: false, error: "invalidSortOrder" };
	if (input.isVisible !== undefined && typeof input.isVisible !== "boolean") return { ok: false, error: "invalidInput" };
	if (input.inAvailability !== undefined && typeof input.inAvailability !== "boolean") return { ok: false, error: "invalidInput" };
	if (input.description !== undefined && input.description !== null && typeof input.description !== "string") return { ok: false, error: "invalidInput" };
	const isVisible = input.isVisible ?? true;
	const inAvailability = input.inAvailability ?? true;
	let explicitSlug = false;
	let slug: string;
	const taken = new Set(state.calendars.map((calendar) => calendar.id));
	if (input.slug !== undefined && input.slug !== null) {
		if (typeof input.slug !== "string" || !isValidCalendarSlug(input.slug, userId)) return { ok: false, error: "invalidSlug" };
		explicitSlug = true;
		slug = input.slug;
		if (taken.has(calendarCollectionIdForSlug(userId, slug) ?? "")) return { ok: false, error: "slugTaken" };
	} else {
		const base = slugBaseFromName(name);
		const takenSlugs = new Set(state.calendars.map((calendar) => calendar.slug));
		slug = generatedSlug(base, userId, 1, takenSlugs);
	}
	const now = new Date();
	const maxAttempts = explicitSlug ? 1 : MAX_CALENDARS_PER_USER;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		const id = calendarCollectionIdForSlug(userId, slug);
		if (!id) return { ok: false, error: "invalidSlug" };
		const statements: unknown[] = [
			db.insert(davCollections).values({
				id,
				userId,
				kind: "calendar",
				displayName: name,
				description: typeof input.description === "string" ? input.description : null,
				color,
				sortOrder,
				createdAt: now,
				updatedAt: now,
			}),
		];
		if (!isVisible || !inAvailability) {
			statements.push(db.insert(calendarOptions).values({ collectionId: id, userId, isVisible, inAvailability, isDefault: false }));
		}
		try {
			await commit(db, statements);
				const calendar: Calendar = {
					id,
					slug,
					jmapId: furtherJmapId(slug),
					name,
					description: typeof input.description === "string" ? input.description : null,
					color: calendarVisibleColor(color),
					sortOrder,
					isVisible,
					inAvailability,
					isDefault: false,
					isBase: false,
				};
			return { ok: true, calendar };
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
			if (explicitSlug) return { ok: false, error: "slugTaken" };
			const takenSlugs = new Set([...state.calendars.map((calendar) => calendar.slug), slug]);
			slug = generatedSlug(slugBaseFromName(name), userId, attempt + 2, takenSlugs);
		}
	}
	return { ok: false, error: "slugTaken" };
}

/** Updates metadata and/or options of a calendar of this user. */
export async function updateCalendar(db: AppDatabase, userId: string, ref: string, input: UpdateCalendarInput): Promise<CalendarActionResult> {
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
	if (!metadataChanged && !optionsChanged) return { ok: true, calendar: current };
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
	await commit(db, statements);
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
	};
}

/** Makes one calendar of this user the default. Writes the old and the new default option rows in one batch. */
export async function setDefaultCalendar(db: AppDatabase, userId: string, ref: string): Promise<CalendarActionResult> {
	const state = await loadState(db, userId);
	const target = resolveInList(state.calendars, ref);
	if (!target) return { ok: false, error: "notFound" };
	if (target.isDefault) return { ok: true, calendar: target };
	if (!state.multipleReady) return { ok: false, error: "notFound" };
	const previous = state.calendars.find((calendar) => calendar.isDefault);
	const previousId = previous?.id ?? baseIdOf(userId);
	const previousOption = state.options.get(previousId);
	const targetOption = state.options.get(target.id);
	const statements: unknown[] = [
		db.insert(calendarOptions).values({
			collectionId: previousId,
			userId,
			isVisible: previousOption?.isVisible ?? true,
			inAvailability: previousOption?.inAvailability ?? true,
			isDefault: false,
		}).onConflictDoUpdate({ target: calendarOptions.collectionId, set: { isDefault: false } }),
		db.insert(calendarOptions).values({
			collectionId: target.id,
			userId,
			isVisible: targetOption?.isVisible ?? true,
			inAvailability: targetOption?.inAvailability ?? true,
			isDefault: true,
		}).onConflictDoUpdate({ target: calendarOptions.collectionId, set: { isDefault: true } }),
	];
	await commit(db, statements);
	return { ok: true, calendar: { ...target, isDefault: true } };
}

function eventRowsForCalendar(db: AppDatabase, userId: string, calendar: Calendar, furtherIds: string[], chunk: number): Promise<Array<{ id: string; calendarId: string | null }>> {
	const condition = calendar.isBase
		? (furtherIds.length ? or(isNull(calendarEvents.calendarId), notInArray(calendarEvents.calendarId, furtherIds)) : undefined)
		: eq(calendarEvents.calendarId, calendar.id);
	return db
		.select({ id: calendarEvents.id, calendarId: calendarEvents.calendarId })
		.from(calendarEvents)
		.where(and(eq(calendarEvents.userId, userId), condition))
		.orderBy(asc(calendarEvents.id))
		.limit(chunk);
}

function exactEventIds(rows: Array<{ id: string; calendarId: string | null }>, calendar: Calendar): string[] {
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
	for (;;) {
		if (processed >= maxEvents) {
			const more = await eventRowsForCalendar(db, userId, target, [], 1);
			if (!more.length) break;
			return { ok: true, done: false, deleted, moved };
		}
		const take = Math.min(chunkSize, maxEvents - processed);
		const rows = await eventRowsForCalendar(db, userId, target, [], take);
		const ids = exactEventIds(rows, target);
		if (!ids.length) break;
		if (destination) {
			await db.update(calendarEvents).set({ calendarId: destinationCalendarId, updatedAt: now }).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, ids)));
			moved += ids.length;
		} else {
			await db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, ids)));
			deleted += ids.length;
		}
		processed += ids.length;
	}
	const finalStatements: unknown[] = [];
	if (state.multipleReady) {
		finalStatements.push(db.delete(calendarOptions).where(and(eq(calendarOptions.collectionId, target.id), eq(calendarOptions.userId, userId))));
	}
	finalStatements.push(db.delete(davCollections).where(and(eq(davCollections.id, target.id), eq(davCollections.userId, userId))));
	await commit(db, finalStatements);
	return { ok: true, done: true, deleted, moved };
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
	const furtherIds = state.calendars.filter((calendar) => !calendar.isBase).map((calendar) => calendar.id);
	const destinationCalendarId = destination.isBase ? null : destination.id;
	const { chunkSize, maxEvents } = eventChunkOptions(options);
	const now = new Date();
	let moved = 0;
	let processed = 0;
	for (;;) {
		if (processed >= maxEvents) {
			const more = await eventRowsForCalendar(db, userId, source, furtherIds, 1);
			if (!more.length) break;
			return { ok: true, done: false, moved };
		}
		const take = Math.min(chunkSize, maxEvents - processed);
		const rows = await eventRowsForCalendar(db, userId, source, furtherIds, take);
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
	const furtherIds = state.calendars.filter((entry) => !entry.isBase).map((entry) => entry.id);
	const calendarCondition = calendar.isBase
		? (furtherIds.length ? or(isNull(calendarEvents.calendarId), notInArray(calendarEvents.calendarId, furtherIds)) : undefined)
		: eq(calendarEvents.calendarId, calendar.id);
	const [row] = await db
		.select({ count: sql<number>`count(*)` })
		.from(calendarEvents)
		.where(and(
			eq(calendarEvents.userId, userId),
			or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
			isNull(calendarEvents.recurrenceId),
			calendarCondition,
		));
	return { ok: true, count: Number(row?.count ?? 0) };
}

