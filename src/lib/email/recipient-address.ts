import { parseAddress } from "@/lib/utils";
import { getEmailAddress } from "./address";
import type { ParsedRecipientAddress } from "./recipient-address-types";

/** RFC 5321 section 4.5.3.1.1: the part before @ that every SMTP server must accept is at most 64 octets. */
export const MAX_SMTP_LOCAL_PART_OCTETS = 64;

/** Octets in the part before @ of an address, or 0 when it has no local part. */
export function recipientLocalPartOctets(address: string): number {
	const bare = getEmailAddress(address);
	const at = bare.lastIndexOf("@");
	if (at <= 0) return 0;
	return new TextEncoder().encode(bare.slice(0, at)).byteLength;
}

/** True for a recipient whose local part is longer than the 64 octets SMTP guarantees. */
export function hasLongLocalPart(address: string): boolean {
	return recipientLocalPartOctets(address) > MAX_SMTP_LOCAL_PART_OCTETS;
}

export function normalizeRecipientLocalPart(localPart: string): string {
	const [baseLocalPart] = localPart.split("+", 1);
	return baseLocalPart
		.replaceAll(".", "")
		.toLowerCase();
}

export function parseRecipientAddress(address: string): ParsedRecipientAddress | null {
	const parsed = parseAddress(address);
	if (!parsed) return null;

	const localPart = normalizeRecipientLocalPart(parsed.local);
	if (!localPart) return null;

	return {
		original: address,
		localPart,
		domain: parsed.domain,
		normalizedAddress: `${localPart}@${parsed.domain}`,
	};
}
