import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const mocks = {
	"@/lib/auth/client": "export const AUTH_SESSION_CHANGED_EVENT='x'; export function getClientSessionToken(){return null;} export async function authFetch(url, init){ return globalThis.__importFetch(url, init); }",
};

const { app } = await loadApp("import-folder-paths", `
	export { ensureImportDestination, fetchImapFolders } from "./src/app/(settings)/settings/import/utils.ts";
	export { invalidateFolderCache } from "./src/lib/folders/client.ts";
`, { mocks });

function fakeFolders() {
	const folders = [];
	const requests = [];
	globalThis.__importFetch = async (url, init = {}) => {
		const parsed = new URL(String(url), "https://mail.test");
		const method = init.method ?? "GET";
		requests.push({ method, path: parsed.pathname, body: init.body ? JSON.parse(init.body) : null });
		if (method === "GET" && parsed.pathname === "/api/folders") return Response.json({ folders });
		if (method === "POST" && parsed.pathname === "/api/folders") {
			const body = JSON.parse(init.body);
			if (folders.some((folder) => (folder.parentId ?? null) === (body.parentId ?? null) && folder.name.toLowerCase() === body.name.toLowerCase())) {
				return Response.json({ error: "A folder with that name already exists here", code: "name_taken" }, { status: 409 });
			}
			const created = { id: `fld_${folders.length + 1}`, mailboxId: body.mailboxId, name: body.name, parentId: body.parentId ?? null, color: "#2563eb", sortOrder: 0, createdAt: new Date(1) };
			folders.push(created);
			return Response.json(created);
		}
		throw new Error(`Unexpected request ${method} ${parsed.pathname}`);
	};
	return { folders, requests };
}

test("IMAP folder paths become nested folders using the server delimiter", async () => {
	app.invalidateFolderCache();
	const { folders, requests } = fakeFolders();
	const first = await app.ensureImportDestination("mb", { id: "x", label: "Projects/2026", imapFolder: "Projects/2026", destination: "", folderName: "Projects/2026" }, "/");
	assert.equal(first, "folder:fld_2");
	assert.deepEqual(requests.filter((item) => item.method === "POST").map((item) => [item.body.name, item.body.parentId]), [["Projects", null], ["2026", "fld_1"]]);
	const second = await app.ensureImportDestination("mb", { id: "y", label: "Projects/2026/Budget", imapFolder: "", destination: "", folderName: "Projects/2026/Budget" }, "/");
	assert.equal(second, "folder:fld_3");
	assert.deepEqual(folders.map((folder) => [folder.name, folder.parentId]), [["Projects", null], ["2026", "fld_1"], ["Budget", "fld_2"]]);

	app.invalidateFolderCache();
	const dotted = fakeFolders();
	const nested = await app.ensureImportDestination("mb", { id: "z", label: "INBOX.Archive.2026", imapFolder: "", destination: "", folderName: "INBOX.Archive.2026" }, ".");
	assert.equal(nested, "folder:fld_3");
	assert.deepEqual(dotted.requests.filter((item) => item.method === "POST").map((item) => item.body.name), ["INBOX", "Archive", "2026"]);
});

test("IMAP folder listing returns the server delimiter", async () => {
	app.invalidateFolderCache();
	globalThis.__importFetch = async () => Response.json({ folders: ["INBOX", "INBOX.Sub"], delimiter: "." });
	assert.deepEqual(await app.fetchImapFolders({ host: "imap.example.test", port: "993", secure: true, username: "u", password: "p", folder: "INBOX", limit: "100", importAll: true }), { folders: ["INBOX", "INBOX.Sub"], delimiter: "." });
});
