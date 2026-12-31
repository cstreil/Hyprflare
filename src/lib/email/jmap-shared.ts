/** What core and the Email app's JMAP server both need to agree on (the server lives in extensions/plugin-app-email/src/jmap). */

/** Where JMAP uploads are kept in object storage; the raw-mail sweep removes old ones. */
export const UPLOAD_PREFIX = "jmap-uploads";

/** Origin clients should use for JMAP: the configured APP_URL, else the origin the request arrived on. */
export function jmapOrigin(env: Pick<CloudflareEnv, "APP_URL">, request: Request): string {
	return env.APP_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin;
}

/** The full session URL a client without /.well-known discovery needs. */
export function jmapSessionUrl(env: Pick<CloudflareEnv, "APP_URL">, request: Request): string {
	return `${jmapOrigin(env, request)}/jmap/session`;
}

const JMAP_UPLOAD_ID = /^upl_[\w-]+$/;

/** Object-storage key of a JMAP upload. Uploads are namespaced per user. */
export function jmapUploadKey(userId: string, uploadId: string): string {
	return `${UPLOAD_PREFIX}/${userId}/${uploadId}`;
}

/** Read one of the user's uploads (`up~upl_...`), or null for an unknown or malformed id. */
export async function readJmapUpload(
	env: Pick<CloudflareEnv, "BUCKET">,
	userId: string,
	uploadId: string,
): Promise<{ content: ArrayBuffer; type: string; name: string | null } | null> {
	if (!JMAP_UPLOAD_ID.test(uploadId)) return null;
	const object = await env.BUCKET.get(jmapUploadKey(userId, uploadId));
	if (!object) return null;
	return {
		content: await object.arrayBuffer(),
		type: object.httpMetadata?.contentType ?? "application/octet-stream",
		name: object.customMetadata?.name ?? null,
	};
}
