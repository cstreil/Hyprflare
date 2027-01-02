import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-agenda-link-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: {
		a: join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/agenda-window.ts"),
		r: join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/agenda-rows.ts"),
	},
	outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "silent",
});
const { resolveAgendaLink } = await import(pathToFileURL(join(dir, "a.mjs")).href);

const events = [{ id: "visible" }, { id: "series@123" }];
const match = (list, id) => list.find((event) => event.id === id) ?? list.find((event) => event.id.startsWith(`${id}@`)) ?? null;

test("agenda links wait for the calendar list before matching hidden events", () => {
	// While the calendar list is still loading every calendar looks visible; matching now would open a hidden
	// event without revealing it, and it would vanish once the list arrives.
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: "hidden", calendars: null, events: [{ id: "hidden" }], revealedEvent: null, match }), { kind: "wait-calendars" });
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: "hidden", calendars: undefined, events: [{ id: "hidden" }], revealedEvent: null, match }), { kind: "wait-calendars" });
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: null, calendars: null, events, revealedEvent: null, match }), { kind: "idle" });
});

test("agenda links open from loaded data, revealed hidden events, or a lookup in any load order", () => {
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: "visible", calendars: [], events, revealedEvent: null, match }), { kind: "local", event: { id: "visible" } });
	// A series link keeps its base id and picks the loaded occurrence.
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: "series", calendars: [], events, revealedEvent: null, match }), { kind: "local", event: { id: "series@123" } });
	// A hidden event is kept in the list once revealed, even though the visible event list filters it out.
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: "hidden", calendars: [], events, revealedEvent: { id: "hidden" }, match }), { kind: "local", event: { id: "hidden" } });
	// Events not loaded yet go to the synced-window lookup.
	assert.deepEqual(resolveAgendaLink({ eventFromUrl: "hidden", calendars: [], events, revealedEvent: null, match }), { kind: "lookup" });
});
