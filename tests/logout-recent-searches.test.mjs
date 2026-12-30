import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-logout-recent-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function memoryStorage() {
	const values = new Map();
	return {
		get length() { return values.size; },
		key(index) { return Array.from(values.keys())[index] ?? null; },
		getItem(key) { return values.has(key) ? values.get(key) : null; },
		setItem(key, value) { values.set(key, String(value)); },
		removeItem(key) { values.delete(key); },
		clear() { values.clear(); },
	};
}
globalThis.localStorage = memoryStorage();
after(() => { delete globalThis.localStorage; delete globalThis.__authHandler; });

await build({
	stdin: {
		contents: `
			export { logoutClientSession } from "./src/lib/auth/logout.ts";
			export { signOutBrowserAccount } from "./src/lib/auth/accounts-client.ts";
		`,
		resolveDir: root,
		sourcefile: "logout-recent-entry.ts",
	},
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
	plugins: [{
		name: "logout-stubs",
		setup(builder) {
			builder.onResolve({ filter: /^@\/lib\/auth\/client$/ }, () => ({ path: "auth-client", namespace: "stub" }));
			builder.onResolve({ filter: /^@\/lib\/push\/app-badge$/ }, () => ({ path: "app-badge", namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
				contents: path === "auth-client"
					? `export const AUTH_SESSION_CHANGED_EVENT = "mailflare:auth-session-changed";
export const authFetch = (...args) => globalThis.__authHandler(...args);
export const clearClientSessionToken = () => undefined;
export const setClientSessionToken = () => undefined;`
					: "export function setAppBadgeCount() {}",
				loader: "js",
			}));
		},
	}],
});

const { logoutClientSession, signOutBrowserAccount } = await import(pathToFileURL(join(dir, "entry.mjs")).href);

test("core sign-out clears every recent search key", async () => {
	localStorage.clear();
	localStorage.setItem("mailflare:recent-searches:user-a", '["invoice"]');
	localStorage.setItem("mailflare:recent-searches:user-b", '["trip"]');
	localStorage.setItem("mailflare:unrelated", "keep");
	globalThis.__authHandler = async () => ({ json: async () => ({}) });
	assert.equal(await logoutClientSession(), false);
	assert.equal(localStorage.getItem("mailflare:recent-searches:user-a"), null);
	assert.equal(localStorage.getItem("mailflare:recent-searches:user-b"), null);
	assert.equal(localStorage.getItem("mailflare:unrelated"), "keep");
});

test("removing another browser account clears only that account's recent searches", async () => {
	localStorage.clear();
	localStorage.setItem("mailflare:recent-searches:user-a", '["invoice"]');
	localStorage.setItem("mailflare:recent-searches:user-b", '["trip"]');
	globalThis.__authHandler = async () => ({ ok: true, json: async () => ({}) });
	assert.equal(await signOutBrowserAccount("user-b"), null);
	assert.equal(localStorage.getItem("mailflare:recent-searches:user-b"), null);
	assert.equal(localStorage.getItem("mailflare:recent-searches:user-a"), '["invoice"]');
});
