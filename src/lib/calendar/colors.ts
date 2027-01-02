import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_VALUES } from "@/lib/folders/colors";
import type { FolderColor } from "@/lib/folders/types";

const LEGACY_CALENDAR_COLORS: Record<string, FolderColor> = {
  blue: "#2563eb",
  violet: "#7c3aed",
  rose: "#db2777",
  orange: "#ea580c",
  emerald: "#16a34a",
};

export function normalizeCalendarColor(value: string | undefined): FolderColor {
  return FOLDER_COLOR_VALUES.find((color) => color === value)
    ?? LEGACY_CALENDAR_COLORS[value ?? ""]
    ?? DEFAULT_FOLDER_COLOR;
}

export const DEFAULT_CALENDAR_COLOR = "#2563eb";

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
