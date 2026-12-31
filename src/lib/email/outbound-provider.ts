import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { getEmailAddress } from "@/lib/email/address";
import { findMailConnector, mailConnector, MissingConnectorError } from "@/lib/mail-connectors/registry";
import type { OutboundProviderConfig, OutboundProviderMessage } from "@/lib/email/outbound-provider-types";

/**
 * Each domain picks its own sender: a provider connector (Cloudflare Email Sending, Resend, Amazon SES), or none
 * (receive-only).
 */
export async function getOutboundProviderConfig(env: CloudflareEnv, fromAddress: string): Promise<OutboundProviderConfig> {
	const hostname = getEmailAddress(fromAddress).split("@")[1]?.toLowerCase();
	const [domain] = hostname
		? await getDb(env).select({ provider: domains.sendingProvider }).from(domains).where(eq(domains.hostname, hostname)).limit(1)
		: [];
	if (!domain || domain.provider === "none") {
		throw new Error(`Sending is not set up for ${hostname ?? "this domain"}. Choose a sending provider on the Domains page.`);
	}
	const { connector, host } = mailConnector(env, domain.provider);
	return { provider: domain.provider, config: await connector.configure(host) };
}

/**
 * Cloudflare Email Sending for the sender's own domain when another provider cannot carry a recipient (for example
 * Resend refusing a local part over 64 octets). Only used when Cloudflare sending is enabled on that domain and the
 * build can reach its binding; otherwise null, so the caller can explain the failure instead of switching silently.
 */
export async function cloudflareSendingFallback(env: CloudflareEnv, fromAddress: string): Promise<OutboundProviderConfig | null> {
	const hostname = getEmailAddress(fromAddress).split("@")[1]?.toLowerCase();
	if (!hostname) return null;
	const [domain] = await getDb(env).select({ sendingEnabled: domains.sendingEnabled, sendAs: domains.sendAs }).from(domains).where(eq(domains.hostname, hostname)).limit(1);
	// A send-as domain sets sending_enabled when its verification passes, but it is not set up for Cloudflare sending.
	if (!domain?.sendingEnabled || domain.sendAs) return null;
	try {
		const { connector, host } = mailConnector(env, "cloudflare");
		return { provider: "cloudflare", config: await connector.configure(host) };
	} catch {
		return null;
	}
}

export async function sendThroughProvider(
	_env: CloudflareEnv,
	config: OutboundProviderConfig,
	message: OutboundProviderMessage,
	idempotencyKey?: string,
): Promise<{ messageId: string }> {
	const connector = findMailConnector(config.provider);
	if (!connector) throw new MissingConnectorError(config.provider);
	return connector.send(config.config, message, idempotencyKey);
}
