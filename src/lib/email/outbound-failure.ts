import { newId } from "@/lib/ids";
import { maskICloudSecret } from "@/lib/calendar/icloud-reply";
import { getEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import type { StoredOutboundFailure } from "./outbound-failure-types";

export const RECIPIENT_REFUSED_CODE = "RECIPIENT_REFUSED";

/** Sending providers that reject a recipient whose local part is longer than 64 octets (Resend answers HTTP 422). */
export const PROVIDERS_REJECTING_LONG_LOCAL_PART: Record<string, true> = { resend: true };

/** Stored failure references: protocol codes, or the provider's display name for long-recipient failures. */
const STORED_REFERENCE = /^(?:HTTP [45]\d\d|SMTP [45]\d\d|Cloudflare 10208|[A-Za-z0-9][A-Za-z0-9 ._+&()\/-]{0,63})$/;

export type OutboundRecipientErrorOptions = { cause?: unknown; reference?: string; retrySafe?: boolean };

/** The plain explanation for an address the mail provider does not accept. */
export const LONG_RECIPIENT_REFUSAL_MESSAGE = "The calendar service of the sender uses an address the mail provider refuses. Answer by the link in the original mail.";

/** A recipient the sending layer will not hand to the provider. The web routes answer 422 and JMAP invalidRecipients. */
export class OutboundRecipientError extends Error {
	readonly code = RECIPIENT_REFUSED_CODE;
	readonly reference?: string;
	readonly retrySafe?: boolean;
	constructor(readonly addresses: string[], message: string, readonly status?: number, options?: OutboundRecipientErrorOptions) {
		super(maskICloudSecret(message), options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "OutboundRecipientError";
		if (options?.reference) this.reference = options.reference;
		if (options?.retrySafe !== undefined) this.retrySafe = options.retrySafe;
	}
}

export function longRecipientRefusalError(addresses: string[], options: { provider: string; cause?: unknown; retrySafe?: boolean }): OutboundRecipientError {
	return new OutboundRecipientError([...new Set(addresses)], LONG_RECIPIENT_REFUSAL_MESSAGE, undefined, {
		cause: options.cause,
		reference: options.provider,
		...(options.retrySafe !== undefined ? { retrySafe: options.retrySafe } : {}),
	});
}

export type OutboundRecipientRefusal = { addresses: string[]; message: string; status?: number; reference?: string; retrySafe?: boolean };

/** Reads our own refusal error back; works across bundles too, where instanceof would not match. */
export function readOutboundRecipientRefusal(error: unknown): OutboundRecipientRefusal | null {
	if (!error || typeof error !== "object") return null;
	const candidate = error as { code?: unknown; addresses?: unknown; message?: unknown; status?: unknown; reference?: unknown; retrySafe?: unknown };
	if (candidate.code !== RECIPIENT_REFUSED_CODE || !Array.isArray(candidate.addresses)) return null;
	const addresses = candidate.addresses.filter((value): value is string => typeof value === "string" && value.length > 0);
	if (!addresses.length) return null;
	return {
		addresses,
		message: typeof candidate.message === "string" && candidate.message
			? maskICloudSecret(candidate.message)
			: maskICloudSecret(`The mail provider refused these recipients: ${addresses.join(", ")}`),
		...(typeof candidate.status === "number" ? { status: candidate.status } : {}),
		...(typeof candidate.reference === "string" && candidate.reference ? { reference: candidate.reference } : {}),
		...(typeof candidate.retrySafe === "boolean" ? { retrySafe: candidate.retrySafe } : {}),
	};
}

type RecipientFields = { to: string[]; cc?: string[]; bcc?: string[] };

function bareRecipients(fields: RecipientFields) {
	const all = [...fields.to, ...(fields.cc ?? []), ...(fields.bcc ?? [])];
	const bare = new Map<string, string>();
	for (const entry of all) {
		const address = getEmailAddress(entry).trim();
		if (address && !bare.has(address.toLowerCase())) bare.set(address.toLowerCase(), address);
	}
	return bare;
}

function matchingEmails(message: string, known: Map<string, string>): string[] {
	const found: string[] = [];
	for (const match of message.matchAll(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g)) {
		const address = match[0].replace(/[.!?]+$/, "");
		const knownAddress = known.get(address.toLowerCase());
		if (knownAddress && !found.includes(knownAddress)) found.push(knownAddress);
	}
	return found;
}

/** The field named by a provider message such as Resend's `Invalid "to" field.` No other words may stand in for it. */
function namedField(message: string, fields: RecipientFields): string[] | null {
	const match = /\binvalid\s+[`"']?(to|cc|bcc)[`"']?\s+(?:field|address|recipient)\b/i.exec(message)
		?? /\b(to|cc|bcc)\s+(?:field|address|recipient)\b[\s\S]{0,60}?\binvalid\b/i.exec(message);
	if (!match) return null;
	const field = match[1].toLowerCase() as "to" | "cc" | "bcc";
	const entries = field === "to" ? fields.to : field === "cc" ? fields.cc ?? [] : fields.bcc ?? [];
	return entries.map((entry) => getEmailAddress(entry).trim()).filter(Boolean);
}

/**
 * Turns a provider's recipient refusal into an OutboundRecipientError with the addresses. The provider plugins are
 * published, so their error shapes are read here: Resend's HTTP 422 message, Cloudflare's error codes, SES error
 * codes/messages and the SMTP connector's RCPT failure.
 */
export function providerRecipientRefusal(error: unknown, fields: RecipientFields): OutboundRecipientError | null {
	const own = readOutboundRecipientRefusal(error);
	if (own) return new OutboundRecipientError(own.addresses, own.message, own.status, { cause: error, reference: own.reference, retrySafe: own.retrySafe });
	if (!error || typeof error !== "object") return null;
	const candidate = error as { message?: unknown; status?: unknown; code?: unknown; responseCode?: unknown };
	const message = typeof candidate.message === "string" ? candidate.message : "";
	const code = typeof candidate.code === "string" ? candidate.code : typeof candidate.code === "number" ? String(candidate.code) : "";
	const status = typeof candidate.status === "number"
		? candidate.status
		: Number(/^(?:Cloudflare Email Sending failed|Resend: request failed|AWS request failed) \((\d{3})\)/.exec(message)?.[1]);
	const known = bareRecipients(fields);
	const all = [...known.values()];
	const inMessage = matchingEmails(message, known);
	const refused = (addresses: string[]) => {
		const unique = [...new Set(addresses.filter(Boolean))];
		if (!unique.length) return null;
		return new OutboundRecipientError(unique, message || `The mail provider refused these recipients: ${unique.join(", ")}`, Number.isFinite(status) && status >= 400 ? status : undefined, { cause: error });
	};
	const citesFromOrReplyTo = /\b(?:from|reply[_-]?to|sender)\b/i.test(message);

	if (/\bResend:/.test(message) || code === "validation_error") {
		const field = namedField(message, fields);
		if (field?.length) return refused(field);
		if (inMessage.length) return refused(inMessage);
		if (status === 422 && !citesFromOrReplyTo && /invalid[\s\S]*(?:\brecipient\b|\b(?:to|cc|bcc)\s+(?:field|address|recipient)\b)/i.test(message)) return refused(all);
		return null;
	}
	// Cloudflare's plan restriction is a sender/account error, not a bad recipient; classifyFailure keeps its reference.
	if (code === "10208" || /recipient_plan_restricted/i.test(`${code} ${message}`)) return null;
	if (/E_RECIPIENT_|recipient_suppressed|email\.sending\.error\.email\.invalid|email\.sending\.error\.email\.recipient/i.test(`${code} ${message}`)) {
		return refused(inMessage.length ? inMessage : all);
	}
	if (code === "E_VALIDATION_ERROR") {
		const field = namedField(message, fields);
		if (field?.length) return refused(field);
		if (inMessage.length) return refused(inMessage);
		if (!citesFromOrReplyTo && /invalid[\s\S]*(?:email|address|recipient)/i.test(message)) return refused(all);
		return null;
	}
	if (/^SMTP RCPT TO failed\b/i.test(message)) {
		// 4xx is greylisting or a temporary server refusal: leave it for classifyFailure to retry.
		const smtpCode = typeof candidate.responseCode === "number" ? candidate.responseCode : Number(/^SMTP RCPT TO failed: ([45]\d\d)\b/.exec(message)?.[1]);
		if (smtpCode >= 400 && smtpCode < 500) return null;
		return refused(inMessage.length ? inMessage : all);
	}
	if ((code === "InvalidParameterValue" || code === "MessageRejected") && (inMessage.length || /recipient|destination/i.test(message))) {
		return refused(inMessage.length ? inMessage : all);
	}
	return null;
}

/** JMAP EmailSubmission/set notCreated entry (RFC 8621 §7.5), echoing the recipient header's spelling. */
export function recipientRefusedSubmissionError(error: OutboundRecipientRefusal, recipientHeaders: (string | null | undefined)[] = []) {
	const written = new Map<string, string>();
	for (const header of recipientHeaders) {
		for (const recipient of splitEmailAddressList(header)) {
			const address = getEmailAddress(recipient).trim();
			if (address && !written.has(address.toLowerCase())) written.set(address.toLowerCase(), address);
		}
	}
	const invalidRecipients = error.addresses.map((address) => written.get(address.toLowerCase()) ?? address);
	return { type: "invalidRecipients", description: error.message, invalidRecipients };
}

function classifyFailure(error: unknown, providerStarted: boolean): Omit<StoredOutboundFailure, "detail" | "version"> {
	const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	const wrapper = error as { status?: unknown; responseCode?: unknown; code?: unknown; cause?: unknown; reference?: unknown; retrySafe?: unknown } | null;
	// Our own recipient errors carry the provider that was tried, so the stored failure says which way the
	// address went. A partial raw delivery is never retried, because that would send it to the saved recipients again.
	const explicitReference = typeof wrapper?.reference === "string" && STORED_REFERENCE.test(wrapper.reference) ? wrapper.reference : undefined;
	const explicitRetrySafe = typeof wrapper?.retrySafe === "boolean" ? wrapper.retrySafe : undefined;
	if (explicitReference) return { kind: "rejected", reference: explicitReference, retrySafe: explicitRetrySafe ?? true };
	if (!providerStarted) return { kind: "preparation", retrySafe: true };
	// A wrapped recipient refusal keeps the provider's original error as cause, so SMTP codes and HTTP
	// statuses classify the same way they did before the wrapper existed.
	const metadata = (wrapper?.cause && typeof wrapper.cause === "object" ? wrapper.cause : wrapper) as { status?: unknown; responseCode?: unknown; code?: unknown } | null;
	const sourceCode = metadata?.code === undefined || metadata?.code === null ? "" : String(metadata.code);
	if (sourceCode === "10208" || /recipient_plan_restricted/i.test(`${sourceCode} ${detail}`)
		|| /\bCloudflare Email Sending failed \(403\):.*\b10208\b/i.test(detail)) {
		return { kind: "rejected", reference: "Cloudflare 10208", retrySafe: true };
	}
	const smtp = typeof metadata?.responseCode === "number"
		? metadata.responseCode
		: Number(/^SMTP [\w -]+ failed: ([45]\d\d)\b/.exec(detail)?.[1]);
	if (smtp >= 400 && smtp < 600) {
		return { kind: smtp < 500 ? "temporary" : "rejected", reference: `SMTP ${smtp}`, retrySafe: true };
	}
	const http = typeof metadata?.status === "number"
		? metadata.status
		: Number(/^(?:Cloudflare Email Sending failed|Resend: request failed|AWS request failed) \((\d{3})\)/.exec(detail)?.[1]);
	if (http === 429) return { kind: "temporary", reference: "HTTP 429", retrySafe: true };
	if (http === 408 || (http >= 500 && http < 600)) {
		return { kind: "temporary", reference: `HTTP ${http}`, retrySafe: false };
	}
	if (http >= 400 && http < 500 && http !== 409) {
		return { kind: "rejected", reference: `HTTP ${http}`, retrySafe: true };
	}
	if (readOutboundRecipientRefusal(error)) return { kind: "rejected", retrySafe: true };
	const code = metadata?.code;
	if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "UND_ERR_CONNECT_TIMEOUT") {
		return { kind: "temporary", retrySafe: true };
	}
	if (code === "ETIMEDOUT" || code === "ECONNRESET" || /fetch failed|network error|timed? ?out|timeout/i.test(detail)) {
		return { kind: "temporary", retrySafe: false };
	}
	return { kind: "unconfirmed", retrySafe: false };
}

const FAILURE_PROPERTY = "__mailflareOutboundFailure";

/** Keeps the computed failure classification on the thrown error for callers such as the scheduling outbox. */
export function attachOutboundFailure(error: unknown, failure: StoredOutboundFailure): unknown {
	if (error && typeof error === "object") {
		try {
			Object.defineProperty(error, FAILURE_PROPERTY, { value: failure, configurable: true, enumerable: false });
			return error;
		} catch {
			// Frozen errors get a thin wrapper below.
		}
	}
	const wrapped = new Error(error instanceof Error ? error.message : String(error), error instanceof Error ? { cause: error } : undefined);
	Object.defineProperty(wrapped, FAILURE_PROPERTY, { value: failure, configurable: true, enumerable: false });
	return wrapped;
}

/** Reads the failure classification attached by sendEmail; null for errors from other sources. */
export function outboundFailureOf(error: unknown): StoredOutboundFailure | null {
	if (!error || typeof error !== "object") return null;
	const stored = (error as { [FAILURE_PROPERTY]?: unknown })[FAILURE_PROPERTY] as Partial<StoredOutboundFailure> | undefined;
	if (!stored || typeof stored !== "object") return null;
	if (typeof stored.version !== "string" || typeof stored.detail !== "string" || typeof stored.retrySafe !== "boolean") return null;
	if (stored.kind !== "preparation" && stored.kind !== "rejected" && stored.kind !== "temporary" && stored.kind !== "unconfirmed") return null;
	return {
		kind: stored.kind,
		version: stored.version,
		detail: stored.detail,
		retrySafe: stored.retrySafe,
		...(typeof stored.reference === "string" ? { reference: stored.reference } : {}),
	};
}

export function createOutboundFailure(error: unknown, providerStarted: boolean): StoredOutboundFailure {
	return {
		...classifyFailure(error, providerStarted),
		version: newId("failure"),
		detail: failureDetail(error),
	};
}

/** Our plain words, then what the provider really answered: without it a refusal cannot be looked into later. */
function failureDetail(error: unknown): string {
	if (!(error instanceof Error)) return maskICloudSecret(String(error));
	const cause = readOutboundRecipientRefusal(error) && error.cause instanceof Error ? error.cause.message : "";
	const detail = cause && !error.message.includes(cause) ? `${error.message} [${cause.slice(0, 500)}]` : error.message;
	return maskICloudSecret(detail);
}

/** True when a raw send failed because of the address itself, not a limit, the sender or an outage. */
export function isAddressRefusal(error: unknown): boolean {
	const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
	const text = `${typeof code === "string" ? code : ""} ${typeof message === "string" ? message : ""}`;
	return /invalid email (?:address|user)|recipient|\bRCPT\b|local.?part/i.test(text) && !/limit|10208|restricted/i.test(text);
}

/** Existing jobs store a plain error message. Only recognized rejections are safe to replay. */
export function readOutboundFailure(error: string | null, jobId: string): StoredOutboundFailure {
	if (error?.startsWith("{")) {
		try {
			const stored = JSON.parse(error) as Partial<StoredOutboundFailure> | null;
			if (stored && typeof stored.version === "string" && typeof stored.detail === "string"
				&& typeof stored.retrySafe === "boolean"
				&& (stored.kind === "preparation" || stored.kind === "rejected" || stored.kind === "temporary" || stored.kind === "unconfirmed")) {
				return {
					kind: stored.kind,
					version: stored.version,
					detail: stored.detail,
					retrySafe: stored.retrySafe,
					reference: stored.reference && STORED_REFERENCE.test(stored.reference) ? stored.reference : undefined,
				};
			}
		} catch {
			// Unrecognized data is treated the same as a legacy error.
		}
	}
	return { ...classifyFailure(error, true), detail: error ?? "Send failed", version: jobId };
}
