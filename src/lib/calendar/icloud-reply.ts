import { isSameOrSubdomain } from "@/lib/email/domain-match";
import { getEmailAddress } from "@/lib/email/address";
import type { InviteResponse } from "./invite";

/** Apple's web link and hidden endpoint, as of the invitation mail format observed in December 2026. */
export const ICLOUD_REQUEST_TIMEOUT_MS = 10_000;
export const ICLOUD_MAX_RESPONSE_BYTES = 64 * 1024;
const PARTITION_PATTERN = /^p\d{1,4}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const APPLE_DOMAINS = ["apple.com", "icloud.com", "me.com", "mac.com"];
const APPLE_REPLY_VALUES: Record<InviteResponse, string> = { accepted: "accept", tentative: "maybe", declined: "decline" };
const INVITEE_STATUSES: Record<InviteResponse, string> = { accepted: "ACCEPTED", tentative: "TENTATIVE", declined: "DECLINED" };
const MAX_SCAN_CHARS = 1_500_000;

export type ICloudFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type ICloudInvitationLink = {
	token: string;
	partition: string;
	uid: string;
	reply: string | null;
};

export type ICloudReplyFailureReason =
	| "invalid-link"
	| "redirect"
	| "post-status"
	| "readback-redirect"
	| "readback-status"
	| "readback-size"
	| "readback-response"
	| "readback-mismatch"
	| "gone"
	| "network";

export type ICloudReplyOutcome =
	| { confirmed: true; how: "readback" | "already"; host: string; status: number | null }
	| { confirmed: false; reason: ICloudReplyFailureReason; host: string; status: number | null };

export type StoredInviteAnswer = { response: InviteResponse; unconfirmed: boolean; counter?: boolean; gone?: boolean };

/** Reads the stored message answer. Unconfirmed and gone answers keep the chosen value behind a prefix. */
export function parseStoredInviteAnswer(value: string | null | undefined): StoredInviteAnswer | null {
	if (!value) return null;
	const gone = value.startsWith("gone:");
	const counter = value.startsWith("unconfirmed-counter:");
	const unconfirmed = gone || counter || value.startsWith("unconfirmed:");
	const prefix = gone ? "gone:" : counter ? "unconfirmed-counter:" : "unconfirmed:";
	const response = (unconfirmed ? value.slice(prefix.length) : value) as InviteResponse;
	if (response !== "accepted" && response !== "tentative" && response !== "declined") return null;
	if (gone) return { response, unconfirmed: false, gone: true };
	return counter ? { response, unconfirmed: true, counter: true } : { response, unconfirmed };
}

export function storedInviteAnswer(response: InviteResponse, unconfirmed: boolean, counter = false, gone = false): string {
	if (gone) return `gone:${response}`;
	return unconfirmed ? `${counter ? "unconfirmed-counter" : "unconfirmed"}:${response}` : response;
}

/** Masks an iCloud organizer address or its token wherever error text or a log might carry it. */
export function maskICloudSecret(value: string, token?: string | null): string {
	let masked = value.replace(/[A-Za-z0-9._%+-]+@imip\.me\.com/gi, "[masked]@imip.me.com");
	if (token) masked = masked.split(token).join("[masked]");
	return masked;
}

/** True only for the iCloud invitation organizer relay domain. */
export function isICloudOrganizer(address: string | null | undefined): boolean {
	const bare = (address ?? "").trim();
	const at = bare.lastIndexOf("@");
	return at > 0 && bare.slice(at + 1).toLowerCase() === "imip.me.com";
}

export function isAppleDomain(domain: string | null | undefined): boolean {
	const value = (domain ?? "").trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
	return !!value && APPLE_DOMAINS.some((apple) => isSameOrSubdomain(value, apple));
}

/**
 * Whether the receiving provider's authentication proves an Apple sender. The sender's own domain and any
 * reported DMARC/DKIM domain must be Apple's, and DMARC must pass. When no provider trace is available (for
 * example an imported or seeded test mail), the stored DMARC pass and the From domain are used.
 */
export function isAppleAuthenticatedSender(input: {
	from: string;
	dmarc: "pass" | "fail" | undefined;
	dmarcDomain?: string | null;
	signedBy?: string | null;
}): boolean {
	if (input.dmarc !== "pass") return false;
	const from = getEmailAddress(input.from.trim());
	const at = from.lastIndexOf("@");
	if (at <= 0 || !isAppleDomain(from.slice(at + 1))) return false;
	const dmarcDomain = input.dmarcDomain?.trim().toLowerCase();
	if (dmarcDomain && !isAppleDomain(dmarcDomain)) return false;
	const signedBy = input.signedBy?.trim().toLowerCase();
	if (signedBy && !isAppleDomain(signedBy)) return false;
	return true;
}

export function icloudReplyLinkFor(link: ICloudInvitationLink, response: InviteResponse): string {
	const uid = /^[A-Za-z0-9._~!$'()*+,;=:@/?-]+$/.test(link.uid) ? link.uid : encodeURIComponent(link.uid);
	return `https://www.icloud.com/calendar/event/#t=${link.token}&p=${link.partition}&uid=${uid}&reply=${APPLE_REPLY_VALUES[response]}`;
}

function decodeHtmlEntities(value: string): string {
	let current = value;
	for (let pass = 0; pass < 2; pass += 1) {
		const next = current.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (whole, entity: string) => {
			const lower = entity.toLowerCase();
			if (lower === "amp") return "&";
			if (lower === "quot") return "\"";
			if (lower === "apos") return "'";
			if (lower === "lt") return "<";
			if (lower === "gt") return ">";
			const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
			return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		});
		if (next === current) break;
		current = next;
	}
	return current;
}

function decodeQuotedPrintableText(value: string): string {
	if (!value.includes("=")) return value;
	return value
		.replace(/=\r?\n/g, "")
		.replace(/=([0-9A-Fa-f]{2})/g, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function cleanCandidate(value: string): string {
	return decodeHtmlEntities(value).trim().replace(/^[<"']+|[>"']+$/g, "").replace(/[.,;:!?)\]}]+$/, "");
}

function hashParams(hash: string): Map<string, { raw: string; value: string }> | null {
	if (!hash.startsWith("#") || hash.length < 2) return null;
	const result = new Map<string, { raw: string; value: string }>();
	for (const part of hash.slice(1).split("&")) {
		if (!part) continue;
		const index = part.indexOf("=");
		if (index <= 0) return null;
		const key = part.slice(0, index);
		if (!key || result.has(key)) return null;
		const raw = part.slice(index + 1);
		let value: string;
		try {
			value = decodeURIComponent(raw);
		} catch {
			return null;
		}
		result.set(key, { raw, value });
	}
	return result;
}

/** Apple writes the uid of the event Base64-encoded into the link; the plain form is accepted as well. */
function isInvitationUid(linkUid: string, invitationUid: string): boolean {
	if (linkUid === invitationUid) return true;
	const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(invitationUid.slice(0, 1024))));
	const plain = (value: string) => value.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
	return invitationUid.length <= 1024 && plain(linkUid) === plain(encoded);
}

/** Reads one Apple invitation link and checks its fixed host, path, partition, token, organizer token and invitation uid. */
export function parseICloudInvitationLink(candidate: string, invitationUid: string, organizerToken: string): ICloudInvitationLink | null {
	let url: URL;
	try {
		url = new URL(cleanCandidate(candidate));
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.hostname !== "www.icloud.com" || url.port !== "" || url.username !== "" || url.password !== "") return null;
	if (url.pathname !== "/calendar/event/" || url.search !== "") return null;
	const params = hashParams(url.hash);
	if (!params) return null;
	const token = params.get("t");
	const partition = params.get("p");
	const uid = params.get("uid");
	if (!token || !partition || !uid) return null;
	// The raw token and partition must already be plain: percent-encoding there only hides an attack.
	if (!TOKEN_PATTERN.test(token.raw) || !PARTITION_PATTERN.test(partition.raw)) return null;
	if (!TOKEN_PATTERN.test(token.value) || !PARTITION_PATTERN.test(partition.value)) return null;
	if (token.value !== organizerToken) return null;
	if (!isInvitationUid(uid.value, invitationUid)) return null;
	const reply = params.get("reply")?.value ?? null;
	return { token: token.value, partition: partition.value, uid: uid.value, reply };
}

const anchorPattern = /<a\b[^>]{0,500}?\bhref\s*=\s*(?:"([^"]{1,2048})"|'([^']{1,2048})'|([^\s"'<>]{1,2048}))[^>]{0,500}?>/gi;
const urlPattern = /https?:\/\/[^\s"'<>]+/gi;

function candidatesFrom(text: string, html: boolean): string[] {
	const found: string[] = [];
	if (html) {
		for (const match of text.matchAll(anchorPattern)) {
			const href = match[1] ?? match[2] ?? match[3];
			if (href) found.push(href);
		}
	}
	for (const match of text.matchAll(urlPattern)) found.push(match[0]);
	return found;
}

/** Finds the first valid iCloud invitation link for this invitation in HTML, plain text or raw mail. */
export function extractICloudInvitationLink(
	input: { html?: string | null; text?: string | null; raw?: string | null },
	invitationUid: string,
	organizerToken: string,
): ICloudInvitationLink | null {
	if (!invitationUid || !organizerToken) return null;
	for (const source of [input.html, input.text, input.raw]) {
		if (!source) continue;
		const text = source.slice(0, MAX_SCAN_CHARS);
		const variants = [text];
		const decoded = decodeQuotedPrintableText(text);
		const softBreaks = text.replace(/=\r?\n/g, "");
		const softBreaksAndEquals = softBreaks.replace(/=3D/gi, "=");
		for (const candidate of [softBreaksAndEquals, decoded, softBreaks]) {
			if (!variants.includes(candidate)) variants.push(candidate);
		}
		for (const variant of variants) {
			const isHtml = /<a\b|<\/?html/i.test(variant);
			for (const candidate of candidatesFrom(variant, isHtml)) {
				const parsed = parseICloudInvitationLink(candidate, invitationUid, organizerToken);
				if (parsed) return parsed;
			}
		}
	}
	return null;
}

function icloudLanguage(locale: string): string {
	const normalized = locale.trim().toLowerCase();
	if (!normalized) return "en-us";
	const [language, region] = normalized.split("-");
	if (region) return `${language}-${region}`;
	const countries: Record<string, string> = {
		en: "us", de: "de", fr: "fr", es: "es", it: "it", pt: "br", nl: "nl", pl: "pl", ru: "ru", uk: "ua",
		tr: "tr", ar: "sa", fa: "ir", hi: "in", bn: "bd", ur: "pk", mr: "in", te: "in", ta: "in", gu: "in",
		kn: "in", ml: "in", pa: "in", si: "lk", th: "th", vi: "vn", id: "id", ms: "my", ja: "jp", ko: "kr",
		"zh-cn": "cn", sw: "ke", ha: "ng",
	};
	return `${language}-${countries[language] ?? language}`;
}

export function dmarcDomainFromDetail(detail: string | null | undefined, field = "header.from"): string | null {
	if (!detail) return null;
	const match = new RegExp(`\\b${field}\\s*=\\s*([^\\s;)]+)`, "i").exec(detail);
	return match?.[1]?.replace(/^@/, "").toLowerCase() ?? null;
}

class RequestTimeout extends Error {}

async function fetchTimed<T>(
	fetchImpl: ICloudFetch,
	url: string,
	init: RequestInit,
	timeoutMs: number,
	read: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<{ value: T } | { error: "timeout" | "network" }> {
	const controller = new AbortController();
	let timedOut = false;
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
		timeout.reject(new RequestTimeout("timeout"));
	}, timeoutMs);
	try {
		const response = await Promise.race([
			fetchImpl(url, { ...init, signal: controller.signal, redirect: "manual", credentials: "omit" }),
			timeout.promise,
		]);
		if (timedOut) return { error: "timeout" };
		// The timer stays armed until the read callback has finished, so a stalled body is cut off too.
		const value = await Promise.race([read(response, controller.signal), timeout.promise]);
		if (timedOut) return { error: "timeout" };
		return { value };
	} catch (error) {
		if (timedOut || error instanceof RequestTimeout || controller.signal.aborted) return { error: "timeout" };
		return { error: "network" };
	} finally {
		clearTimeout(timer);
	}
}

function isRedirect(response: Response): boolean {
	return response.redirected === true || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

async function readLimitedText(response: Response, limit: number, signal?: AbortSignal): Promise<string | null> {
	const stream = response.body;
	if (stream && typeof stream.getReader === "function") {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let total = 0;
		let text = "";
		const cancel = () => { void reader.cancel().catch(() => undefined); };
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				total += value.byteLength;
				if (total > limit) {
					await reader.cancel().catch(() => undefined);
					return null;
				}
				text += decoder.decode(value, { stream: true });
			}
			return text + decoder.decode();
		} catch {
			return null;
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}
	if (typeof response.text === "function") {
		const text = await response.text();
		return new TextEncoder().encode(text).byteLength <= limit ? text : null;
	}
	if (typeof response.json === "function") {
		const text = JSON.stringify(await response.json());
		return new TextEncoder().encode(text).byteLength <= limit ? text : null;
	}
	return null;
}

function parseJsonText(text: string): unknown {
	try {
		const value = JSON.parse(text) as unknown;
		return typeof value === "string" ? JSON.parse(value) as unknown : value;
	} catch {
		return null;
	}
}

/** All statuses of entries with isMe true, wherever the response buries them. Unreadable data gives none. */
function inviteeStatuses(value: unknown): string[] {
	const statuses: string[] = [];
	const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
	let visited = 0;
	while (stack.length && visited < 5000) {
		const current = stack.pop()!;
		visited += 1;
		if (!current.value || typeof current.value !== "object" || current.depth > 10) continue;
		if (Array.isArray(current.value)) {
			for (const entry of current.value) stack.push({ value: entry, depth: current.depth + 1 });
			continue;
		}
		const record = current.value as Record<string, unknown>;
		const isMe = record.isMe === true || record.isMe === "true";
		if (isMe && typeof record.inviteeStatus === "string") statuses.push(record.inviteeStatus.trim().toUpperCase());
		for (const [key, entry] of Object.entries(record)) {
			if (key === "isMe" || key === "inviteeStatus") continue;
			stack.push({ value: entry, depth: current.depth + 1 });
		}
	}
	return statuses;
}

/**
 * Answers an iCloud invitation through Apple's web endpoint. The fetch is injected so tests and the later JMAP
 * calendar can share this module. No token ever appears in logs or returned failure reasons.
 */
export async function answerICloudInvitation(input: {
	link: ICloudInvitationLink;
	response: InviteResponse;
	timeZone: string;
	locale: string;
	fetch?: ICloudFetch;
	timeoutMs?: number;
	readFirst?: boolean;
}): Promise<ICloudReplyOutcome> {
	if (!PARTITION_PATTERN.test(input.link.partition) || !TOKEN_PATTERN.test(input.link.token)) {
		return { confirmed: false, reason: "invalid-link", host: "invalid", status: null };
	}
	const host = `${input.link.partition}-calendarws.icloud.com`;
	const query = `usertz=${encodeURIComponent(input.timeZone)}&lang=${encodeURIComponent(icloudLanguage(input.locale))}`;
	const base = `https://${host}/ca`;
	const replyUrl = `${base}/invitereply/${input.link.token}?${query}`;
	const readUrl = `${base}/inviterequest/${input.link.token}?${query}`;
	const wanted = INVITEE_STATUSES[input.response];
	const timeoutMs = Math.min(Math.max(input.timeoutMs ?? ICLOUD_REQUEST_TIMEOUT_MS, 1), ICLOUD_REQUEST_TIMEOUT_MS);
	const fetchImpl: ICloudFetch = input.fetch ?? ((url, init) => globalThis.fetch(url, init));
	const headers = { Referer: "https://www.icloud.com/" };

	const readBack = async (): Promise<{ confirmed: boolean; reason?: ICloudReplyFailureReason; status: number | null; notFound: boolean }> => {
		const result = await fetchTimed(fetchImpl, readUrl, { method: "GET", headers }, timeoutMs, async (response, signal) => {
			if (isRedirect(response)) return { response, kind: "redirect" as const };
			if (typeof response.status === "number" && (response.status < 200 || response.status >= 300)) return { response, kind: "status" as const };
			let text: string | null;
			try {
				text = await readLimitedText(response, ICLOUD_MAX_RESPONSE_BYTES, signal);
			} catch {
				text = null;
			}
			return { response, kind: "text" as const, text };
		});
		if ("error" in result) return { confirmed: false, reason: "network", status: null, notFound: false };
		const read = result.value;
		if (read.kind === "redirect") return { confirmed: false, reason: "readback-redirect", status: read.response.status ?? null, notFound: false };
		if (read.kind === "status") return { confirmed: false, reason: "readback-status", status: read.response.status, notFound: read.response.status === 404 };
		if (read.text === null) return { confirmed: false, reason: "readback-size", status: read.response.status ?? null, notFound: false };
		const parsed = parseJsonText(read.text);
		const statuses = inviteeStatuses(parsed);
		if (!statuses.length) return { confirmed: false, reason: "readback-response", status: read.response.status ?? null, notFound: false };
		if (!statuses.every((status) => status === wanted)) return { confirmed: false, reason: "readback-mismatch", status: read.response.status ?? null, notFound: false };
		return { confirmed: true, status: read.response.status ?? null, notFound: false };
	};

	if (input.readFirst) {
		const already = await readBack();
		if (already.confirmed) return { confirmed: true, how: "already", host, status: already.status };
	}

	const post = await fetchTimed(fetchImpl, replyUrl, {
		method: "POST",
		headers: { ...headers, "Content-Type": "text/plain;charset=UTF-8" },
		body: JSON.stringify({ inviteeStatus: wanted }),
	}, timeoutMs, async (response) => {
		if (typeof response.body?.cancel === "function") void response.body.cancel().catch(() => undefined);
		return response;
	});
	const postError = "error" in post ? post.error : null;
	const response = "value" in post ? post.value : null;
	// The POST response alone never confirms the answer: read back once after every POST, including a 200.
	const readback = await readBack();
	// Only an answer whose POST and read-back both answer 404 means Apple deleted this event.
	if (!postError && response?.status === 404 && readback.notFound) {
		return { confirmed: false, reason: "gone", host, status: 404 };
	}
	if (!postError && response && isRedirect(response)) {
		return { confirmed: false, reason: "redirect", host, status: response.status ?? null };
	}
	if (readback.confirmed) return { confirmed: true, how: "readback", host, status: readback.status ?? response?.status ?? null };
	if (postError) return { confirmed: false, reason: readback.reason ?? "network", host, status: readback.status };
	if (response && typeof response.status === "number" && response.status >= 400 && response.status < 500) {
		return { confirmed: false, reason: "post-status", host, status: response.status };
	}
	return {
		confirmed: false,
		reason: readback.reason ?? "post-status",
		host,
		status: typeof response?.status === "number" ? response.status : readback.status,
	};
}

