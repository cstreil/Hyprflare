// The explicit extension lets the node:test suite load this file directly.
// @ts-expect-error TS5097: allowImportingTsExtensions is off
import { mapGmailLabels, parseGmailLabels } from "./gmail-takeout-utils.ts";
import type { ImportDestination, ImportSystemSection } from "./destination-types";

export type ImportMessageHints = {
	read?: boolean;
	starred?: boolean;
	answered?: boolean;
	forwarded?: boolean;
	/** Set only when the message itself says it belongs in spam or trash. */
	section?: "spam" | "trash";
	/** System folder named by an exported status header. */
	status?: ImportSystemSection | "sent" | "drafts";
	direction?: "inbound" | "outbound";
	/** Folder path from `X-Hyprflare-Folder` or Gmail's first custom label. */
	folderPath?: string[];
	/** Labels to add from `X-Hyprflare-Labels` or Gmail's other custom labels. */
	labels?: string[];
};

function readHeaders(raw: ArrayBuffer): string {
	const bytes = new Uint8Array(raw);
	let end = Math.min(bytes.length, 64 * 1024);
	for (let index = 0; index < end - 1; index += 1) {
		if (bytes[index] === 10 && (bytes[index + 1] === 10 || (bytes[index + 1] === 13 && bytes[index + 2] === 10))) {
			end = index;
			break;
		}
	}
	return new TextDecoder().decode(bytes.subarray(0, end)).replace(/\r?\n[ \t]+/g, " ");
}

/** Parses a comma-separated header list with optional quoted entries (`A, "B, C"`). */
function parseHeaderList(value: string): string[] {
	const items: string[] = [];
	let current = "";
	let quoted = false;
	for (let index = 0; index < value.length; index += 1) {
		const char = value[index];
		if (char === "\\" && quoted && index + 1 < value.length) {
			current += value[index + 1];
			index += 1;
		} else if (char === '"') {
			quoted = !quoted;
		} else if (char === "," && !quoted) {
			if (current.trim()) items.push(current.trim());
			current = "";
		} else {
			current += char;
		}
	}
	if (current.trim()) items.push(current.trim());
	return items;
}

function headerValue(headers: string, name: string): string | undefined {
	const match = headers.match(new RegExp(`^${name}:[ \\t]*(.*)$`, "im"));
	return match?.[1]?.trim();
}

function folderSegments(path: string): string[] {
	return path.split("/").map((segment) => segment.trim()).filter(Boolean);
}

const STATUS_SECTIONS: Record<string, ImportSystemSection | "drafts"> = {
	received: "inbox",
	sent: "sent",
	queued: "sent",
	failed: "sent",
	draft: "drafts",
	template: "drafts",
	archived: "archived",
	spam: "spam",
	trash: "trash",
};

/**
 * Exports carry their own state: mbox `Status`, Gmail labels, Hyprflare folder and label headers,
 * spam-filter verdicts. Used where the upload gave no per-message flags.
 */
export function getImportMessageHints(raw: ArrayBuffer): ImportMessageHints {
	const hints: ImportMessageHints = {};
	const headers = readHeaders(raw);

	const statusHeader = headers.match(/^Status:[ \t]*(.*)$/im);
	if (statusHeader) hints.read = statusHeader[1].toUpperCase().includes("R");
	const starredHeader = headerValue(headers, "X-Hyprflare-Starred");
	if (starredHeader) hints.starred = /^(true|yes|1)$/i.test(starredHeader) || starredHeader.includes("$starred");
	// mbox X-Status uses A for answered; X-Hyprflare carries both flags explicitly.
	const xStatus = headerValue(headers, "X-Status");
	if (xStatus) hints.answered = xStatus.toUpperCase().includes("A");
	const answeredHeader = headerValue(headers, "X-Hyprflare-Answered");
	if (answeredHeader) hints.answered = /^(true|yes|1)$/i.test(answeredHeader) || answeredHeader.includes("$answered");
	const forwardedHeader = headerValue(headers, "X-Hyprflare-Forwarded");
	if (forwardedHeader) hints.forwarded = /^(true|yes|1)$/i.test(forwardedHeader) || forwardedHeader.includes("$forwarded");

	const direction = headerValue(headers, "X-Mailflare-Direction");
	if (direction === "inbound" || direction === "outbound") hints.direction = direction;
	const status = headerValue(headers, "X-Mailflare-Status");
	if (status && STATUS_SECTIONS[status]) hints.status = STATUS_SECTIONS[status];

	const hyprflareFolder = headerValue(headers, "X-Hyprflare-Folder");
	if (hyprflareFolder) hints.folderPath = folderSegments(hyprflareFolder);
	const hyprflareLabels = headerValue(headers, "X-Hyprflare-Labels");
	if (hyprflareLabels) hints.labels = parseHeaderList(hyprflareLabels);

	const labels = parseGmailLabels(new Uint8Array(raw));
	if (labels.length && !hyprflareLabels && !hyprflareFolder) {
		const placement = mapGmailLabels(labels, { folders: true });
		hints.read = placement.read;
		hints.starred = placement.starred;
		hints.labels = placement.labels;
		const destination = placement.destination;
		if (destination.type === "folder") {
			hints.folderPath = folderSegments(destination.name);
		} else if (destination.section === "spam" || destination.section === "trash") {
			hints.section = destination.section;
			hints.status = destination.section;
		} else {
			hints.status = destination.section;
		}
	}

	if (!hints.section && !hints.status && /^X-Spam-Flag:[ \t]*yes\b/im.test(headers)) {
		hints.section = "spam";
		hints.status = "spam";
	}
	return hints;
}

/** A hint only refines the default inbox destination; a section or folder the user picked is kept. */
export function applyImportHints(destination: ImportDestination, hints: ImportMessageHints): ImportDestination {
	if (destination.type !== "system" || destination.section !== "inbox") return destination;
	if (hints.section) return { type: "system", section: hints.section };
	if (hints.status && hints.status !== "inbox") return { type: "system", section: hints.status };
	return destination;
}
