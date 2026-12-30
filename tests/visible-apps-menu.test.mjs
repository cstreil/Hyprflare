import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const project = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(project, "node_modules", "visible-apps-test-"));
const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
after(() => {
	rmSync(directory, { recursive: true, force: true });
	dom.window.close();
});

await build({
	stdin: {
		contents: `export * from "./src/plugins/use-visible-apps.ts"; export { changePlugin } from "./src/app/(admin)/updates/plugins-api.ts";`,
		resolveDir: project,
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	tsconfig: join(project, "tsconfig.json"),
	logLevel: "silent",
});
const { useMenuApps, refreshVisibleApps, changePlugin } = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const app = (id, menu = true) => ({ id, href: `/${id}`, labelKey: id, icon: "", menu, order: 1 });
const FALLBACK = [app("mail"), app("drive")];
let onServer = [];
let requests = 0;
globalThis.fetch = async (url) => {
	if (url === "/api/admin/plugins") return Response.json({ plugins: [] });
	requests += 1;
	return onServer ? Response.json({ apps: onServer, on: [] }) : new Response("", { status: 500 });
};

function Menu() {
	return createElement("nav", null, useMenuApps(FALLBACK, "user").map(({ id }) => id).join(" "));
}
const shown = () => document.body.textContent;
async function mount() {
	const root = createRoot(document.getElementById("root"));
	const seen = [];
	await act(async () => {
		root.render(createElement(Menu));
		await Promise.resolve();
	});
	seen.push(shown());
	return { root, seen };
}
const signOutAndIn = () => act(async () => window.dispatchEvent(new Event("mailflare:auth-session-changed")));

test("switching an app off removes it from a menu that is on screen", async () => {
	onServer = [app("mail"), app("drive"), app("hidden", false)];
	const { root } = await mount();
	assert.equal(shown(), "mail drive");
	onServer = [app("mail")];
	await act(async () => void (await changePlugin({ id: "drive", action: "disable" })));
	assert.equal(shown(), "mail");
	await act(async () => root.unmount());
});

test("the next load starts with the apps seen last, not with every app", async () => {
	await signOutAndIn();
	onServer = [app("mail")];
	const first = await mount();
	await act(async () => first.root.unmount());
	assert.deepEqual(JSON.parse(localStorage.getItem("mailflare:visible-apps")).map(({ id }) => id), ["mail"]);
	const { renderToString } = await import("react-dom/server");
	assert.match(renderToString(createElement(Menu)), />mail</);
});

test("another account does not see the remembered apps", async () => {
	await signOutAndIn();
	assert.equal(localStorage.getItem("mailflare:visible-apps"), null);
});

test("every app of the build is offered when the answer cannot be read", async () => {
	await signOutAndIn();
	onServer = null;
	const { root } = await mount();
	assert.equal(shown(), "mail drive");
	await act(async () => root.unmount());
});

test("a menu that stays mounted asks again only once its answer is old", async (t) => {
	await signOutAndIn();
	onServer = [app("mail"), app("drive")];
	const { root } = await mount();
	const before = requests;
	await act(async () => refreshVisibleApps());
	assert.equal(requests, before);
	onServer = [app("mail")];
	const now = Date.now();
	t.mock.method(Date, "now", () => now + 31_000);
	await act(async () => refreshVisibleApps());
	assert.equal(shown(), "mail");
	await act(async () => root.unmount());
});
