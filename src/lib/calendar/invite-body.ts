import { formatIcsUtc, isIcsAddress, joinIcsLines } from "./ics";
import { parseIcsDate, parseIcsDuration } from "./invite";
import { expandRrule, parseRrule } from "./rrule";
import { readComponent, firstProp, type Component, type ContentLine } from "../dav/content-lines";
import { normalizeTimeZone, zonedDateFields } from "../time/utils";

/** The same 1 MiB cap a CalDAV PUT has; a stored body must stay writable by the client that owns it. */
const MAX_STORED_BODY_BYTES = 1_048_576;

const localDateTime = (value: Date, zone: string) => {
	const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(value);
	const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
	return `${get("year")}${get("month")}${get("day")}T${get("hour")}${get("minute")}${get("second")}`;
};
function line(name: string, params: Record<string, string>, value: string): ContentLine {
	const parameters = Object.entries(params).map(([key, param]) => `;${key}=${/[;:,]/.test(param) ? `"${param.replace(/"/g, "")}"` : param}`).join("");
	return { name, params, value, raw: `${name}${parameters}:${value}` };
}

function dateLine(name: string, value: Date, zone: string, allDay: boolean, base: Record<string, string> = {}): ContentLine {
	const params = { ...base };
	delete params.VALUE;
	delete params.TZID;
	if (allDay) return line(name, { ...params, VALUE: "DATE" }, zonedDateFields(value, zone).toISOString().slice(0, 10).replace(/-/g, ""));
	const valid = normalizeTimeZone(zone);
	if (valid && valid !== "UTC") return line(name, { ...params, TZID: valid }, localDateTime(value, valid));
	return line(name, params, formatIcsUtc(value));
}

function cloneComponent(component: Component): Component {
	return { name: component.name, props: component.props.map((property) => ({ ...property, params: { ...property.params } })), children: component.children.map(cloneComponent) };
}

const serialize = (component: Component): string[] => [`BEGIN:${component.name}`, ...component.props.map((property) => property.raw), ...component.children.flatMap(serialize), `END:${component.name}`];

function updateAttendee(event: Component, guest: string, status: string): void {
	const wanted = guest.trim().toLowerCase();
	for (const property of event.props) {
		if (property.name !== "ATTENDEE" || property.value.trim().replace(/^mailto:/i, "").trim().toLowerCase() !== wanted) continue;
		const params = { ...property.params, PARTSTAT: status.toUpperCase() };
		Object.assign(property, line("ATTENDEE", params, property.value));
		return;
	}
	event.props.push(line("ATTENDEE", { PARTSTAT: status.toUpperCase() }, `mailto:${guest}`));
}

/** The ORGANIZER address of a stored calendar body's master VEVENT, lower case, or null. */
export function readEventOrganizer(body: string | null | undefined): string | null {
	if (!body) return null;
	const calendar = readComponent(body, "VCALENDAR");
	if (!calendar) return null;
	const events = calendar.children.filter((child) => child.name === "VEVENT");
	const master = events.find((event) => !firstProp(event, "RECURRENCE-ID")) ?? events[0];
	const raw = firstProp(master ?? { name: "", props: [], children: [] }, "ORGANIZER")?.value ?? "";
	const address = raw.trim().replace(/^mailto:/i, "").trim().toLowerCase();
	return address && isIcsAddress(address) ? address : null;
}

/** True when `at` is an occurrence of the master series (RRULE or RDATE), not an excluded date. */
function isOccurrence(master: Component, at: Date, eventZone: string): boolean {
	const startProperty = firstProp(master, "DTSTART");
	if (!startProperty) return false;
	const start = parseIcsDate(startProperty, eventZone);
	if (!start) return false;
	const atMs = at.getTime();
	let inRdate = false;
	for (const property of master.props) {
		if (property.name !== "EXDATE" && property.name !== "RDATE") continue;
		for (const value of property.value.split(",")) {
			if (parseIcsDate({ ...property, value }, eventZone)?.date.getTime() !== atMs) continue;
			if (property.name === "EXDATE") return false;
			inRdate = true;
		}
	}
	if (inRdate) return true;
	const ruleProperty = firstProp(master, "RRULE");
	if (!ruleProperty) return false;
	const rule = parseRrule(ruleProperty.value.trim().replace(/^RRULE:/i, ""), eventZone);
	if (!rule) return false;
	return expandRrule(rule, start.date, eventZone, new Date(atMs), new Date(atMs + 1), 1).some((date) => date.getTime() === atMs);
}

/**
 * Rewrites one guest's ATTENDEE PARTSTAT in a stored CalDAV body: in the master VEVENT for a whole-series
 * answer, or in the VEVENT carrying that RECURRENCE-ID. A series answer about one occurrence that has no
 * override VEVENT yet gets one made from the master (same UID, SUMMARY, ORGANIZER and ATTENDEEs) so CalDAV
 * clients can see the answer for that occurrence. Only real occurrences are cloned, and the result must
 * stay under the calendar resource limit. Returns null when the body cannot be read or the change is refused.
 */
export function updateStoredBodyPartstat(body: string, input: { guest: string; status: string; recurrenceId?: Date | null; timeZone?: string | null }): string | null {
	const calendar = readComponent(body, "VCALENDAR");
	if (!calendar) return null;
	const events = calendar.children.filter((child) => child.name === "VEVENT");
	if (!events.length) return null;
	const masterIndex = events.findIndex((event) => !firstProp(event, "RECURRENCE-ID"));
	const master = events[masterIndex >= 0 ? masterIndex : 0];
	const zone = normalizeTimeZone(input.timeZone) ?? "UTC";
	let target = master;
	if (input.recurrenceId) {
		const at = input.recurrenceId.getTime();
		const found = events.find((event) => {
			const property = firstProp(event, "RECURRENCE-ID");
			return property ? parseIcsDate(property, zone)?.date.getTime() === at : false;
		});
		if (found) target = found;
		else {
			const startProperty = firstProp(master, "DTSTART");
			const eventZone = normalizeTimeZone(startProperty?.params.TZID) ?? zone;
			if (!isOccurrence(master, input.recurrenceId, eventZone)) return null;
			const clone = cloneComponent(master);
			const allDay = (startProperty?.params.VALUE ?? "").toUpperCase() === "DATE";
			const start = startProperty ? parseIcsDate(startProperty, eventZone)?.date : null;
			const endProperty = firstProp(master, "DTEND");
			const end = endProperty ? parseIcsDate(endProperty, eventZone)?.date : null;
			const duration = end && start ? Math.max(0, end.getTime() - start.getTime()) : (() => {
				const parsed = parseIcsDuration(firstProp(master, "DURATION")?.value);
				return parsed ? parsed.days * 86_400_000 + parsed.ms : allDay ? 86_400_000 : 3_600_000;
			})();
			clone.props = clone.props.filter((property) => !["RRULE", "EXDATE", "RDATE", "RECURRENCE-ID"].includes(property.name));
			const setDate = (name: string, value: Date) => {
				const current = clone.props.find((property) => property.name === name);
				const next = dateLine(name, value, eventZone, allDay, current?.params);
				if (current) Object.assign(current, next);
				else clone.props.push(next);
			};
			setDate("DTSTART", input.recurrenceId);
			if (clone.props.some((property) => property.name === "DTEND")) setDate("DTEND", new Date(input.recurrenceId.getTime() + duration));
			const recurrence = dateLine("RECURRENCE-ID", input.recurrenceId, eventZone, allDay);
			const afterStamp = clone.props.findIndex((property) => property.name === "DTSTAMP");
			if (afterStamp >= 0) clone.props.splice(afterStamp + 1, 0, recurrence);
			else clone.props.unshift(recurrence);
			calendar.children.push(clone);
			target = clone;
		}
	}
	updateAttendee(target, input.guest, input.status);
	const next = joinIcsLines(serialize(calendar));
	return new TextEncoder().encode(next).byteLength <= MAX_STORED_BODY_BYTES ? next : null;
}
