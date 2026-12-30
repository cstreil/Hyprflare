import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-app-rail-bar-"));
after(() => rmSync(dir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `export { getPhoneBarApps } from "./src/components/app-rail-utils.ts";`,
		resolveDir: root,
		sourcefile: "app-rail-bar-entry.ts",
	},
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const { getPhoneBarApps } = await import(pathToFileURL(join(dir, "entry.mjs")).href);

const app = (id) => ({ id, href: `/${id}`, labelKey: `apps.${id}`, icon: "", menu: true, order: 0 });
const ids = (apps) => apps.map((entry) => entry.id);
const sixApps = [
	app("app-email"),
	app("app-calendar"),
	app("app-contacts"),
	app("app-drive"),
	app("app-booking"),
	app("app-calls"),
];

test("four main apps stay on the bar and the rest go into More at 360 px and tablet widths", () => {
	for (const width of [360, 768, 1023]) {
		const layout = getPhoneBarApps(sixApps, width);
		assert.deepEqual(ids(layout.primary), ["app-email", "app-calendar", "app-contacts", "app-drive"], `${width}px`);
		assert.deepEqual(ids(layout.extra), ["app-booking", "app-calls"], `${width}px`);
		assert.equal(layout.more, true, `${width}px`);
	}
});

test("on a narrower phone Drive moves into More so every bar item keeps 56 px", () => {
	const layout = getPhoneBarApps(sixApps, 320);
	assert.deepEqual(ids(layout.primary), ["app-email", "app-calendar", "app-contacts"]);
	assert.deepEqual(ids(layout.extra), ["app-drive", "app-booking", "app-calls"]);
	assert.equal(layout.more, true);
});

test("there is no More entry when all apps fit on the bar", () => {
	const four = sixApps.slice(0, 4);
	assert.deepEqual(getPhoneBarApps(four, 360), { primary: four, extra: [], more: false });
	const three = sixApps.slice(0, 3);
	assert.deepEqual(getPhoneBarApps(three, 360), { primary: three, extra: [], more: false });
});

test("other apps fill free bar places when a main app is missing", () => {
	const entries = [app("app-email"), app("app-booking"), app("app-calls"), app("app-launcher")];
	const layout = getPhoneBarApps(entries, 360);
	assert.deepEqual(ids(layout.primary), ["app-email", "app-booking", "app-calls", "app-launcher"]);
	assert.equal(layout.more, false);

	const withCalendar = [...entries, app("app-calendar")];
	const next = getPhoneBarApps(withCalendar, 360);
	assert.deepEqual(ids(next.primary), ["app-email", "app-calendar", "app-booking", "app-calls"]);
	assert.deepEqual(ids(next.extra), ["app-launcher"]);
	assert.equal(next.more, true);
});
