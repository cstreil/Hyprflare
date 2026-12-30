/**
 * Stand-in for published plugins that import `getLicenseEntitlements` through the SDK host:
 * everything is available. Nothing is read from the database.
 */
const AVAILABLE = Object.freeze({
	plan: "business" as const,
	canCustomizeBranding: true,
	canManageAccounts: true,
	canShareMailboxes: true,
	accountSeatLimit: null as number | null,
	canForwardEmail: true,
});

export async function getLicenseEntitlements(_env?: CloudflareEnv) {
	return AVAILABLE;
}
