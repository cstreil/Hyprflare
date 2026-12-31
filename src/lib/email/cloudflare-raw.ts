import { getEmailAddress } from "@/lib/email/address";
import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";
import { buildMime, envelopeAddress } from "@/plugins/sdk/mime";

type EmailMessageConstructor = new (from: string, to: string, raw: string) => unknown;

type RawEmailBinding = {
	send?: (message: unknown) => Promise<{ messageId?: unknown }>;
	/** The self-hosted runtime's stand-in has a raw sender too; Workers use the EmailMessage binding api. */
	sendRawMessage?: (from: string, to: string, raw: string, messageId: string) => Promise<unknown>;
};

/** A plain stand-in for Node and tests where `cloudflare:email` does not exist; the fields match EmailMessage. */
class StandaloneEmailMessage {
	constructor(readonly from: string, readonly to: string, readonly raw: string) {}
}

let emailMessageClass: Promise<EmailMessageConstructor | null> | null = null;

/** Loaded lazily by name so Node, Vercel and tests can import this module without a Workers runtime. */
async function loadEmailMessageClass(): Promise<EmailMessageConstructor | null> {
	if (!emailMessageClass) {
		emailMessageClass = (async () => {
			try {
				const moduleName = "cloudflare:email";
				const loaded = await import(
					/* webpackIgnore: true */
					/* @vite-ignore */
					moduleName
				) as { EmailMessage?: EmailMessageConstructor };
				return typeof loaded.EmailMessage === "function" ? loaded.EmailMessage : null;
			} catch {
				return null;
			}
		})();
	}
	return emailMessageClass;
}

/** Our own RFC 5322 Message-ID, built from the stored message id and the sender's domain. */
export function rawMessageIdFor(messageId: string, from: string): string {
	const sender = getEmailAddress(from).trim();
	const at = sender.lastIndexOf("@");
	const domain = at >= 0 ? sender.slice(at + 1).toLowerCase() : "";
	return `<${messageId}@${domain || "mailflare.local"}>`;
}

export type RawRecipientFailure = { address: string; error: unknown };
export type RawSendResult = { messageId: string; delivered: string[]; failed: RawRecipientFailure[] };

/**
 * Sends one raw MIME message to each envelope recipient through the Cloudflare EMAIL binding. The raw api takes
 * one recipient per call, so a multi-recipient message takes one call per address; every call carries the same
 * MIME headers and the Bcc header is never included. A failure on one recipient does not stop the others.
 */
export async function sendCloudflareRawMessage(
	email: unknown,
	message: OutboundProviderMessage,
	messageId: string,
	recipients: string[],
): Promise<RawSendResult> {
	if (!email || typeof email !== "object") {
		throw new Error("This installation has no EMAIL binding to send through. Check send_email in wrangler.jsonc, or choose another sending provider.");
	}
	const binding = email as RawEmailBinding;
	const hasRawSender = typeof binding.sendRawMessage === "function";
	if (!hasRawSender && typeof binding.send !== "function") {
		throw new Error("This installation has no EMAIL binding to send through. Check send_email in wrangler.jsonc, or choose another sending provider.");
	}
	const rawMessageId = rawMessageIdFor(messageId, message.from);
	const raw = buildMime(message, rawMessageId);
	const envelopeFrom = envelopeAddress(message.from).trim();
	const MessageClass = hasRawSender ? null : await loadEmailMessageClass();
	const delivered: string[] = [];
	const failed: RawRecipientFailure[] = [];
	for (const recipient of recipients) {
		const envelopeTo = envelopeAddress(recipient).trim();
		if (!envelopeTo) continue;
		try {
			if (hasRawSender) {
				await binding.sendRawMessage!(envelopeFrom, envelopeTo, raw, rawMessageId);
			} else {
				const rawMessage = MessageClass
					? new MessageClass(envelopeFrom, envelopeTo, raw)
					: new StandaloneEmailMessage(envelopeFrom, envelopeTo, raw);
				await binding.send!(rawMessage);
			}
			delivered.push(envelopeTo);
		} catch (error) {
			failed.push({ address: envelopeTo, error });
		}
	}
	return { messageId: rawMessageId, delivered, failed };
}
