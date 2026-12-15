/** Settings → General, "Original LearnHarness", with a fake preload bridge: no Electron. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { OriginalInstallSettings, ORIGINAL_DATA_HINT, type OriginalInstall } from "../components/settings/original-install-settings.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
const roots: { root: Root; host: HTMLElement }[] = [];
const q = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid='${id}']`);
const DIR = "/home/a/.config/LearnHarness";
const both: OriginalInstall = { dataDir: DIR, programs: [{ kind: "deb", version: "0.6.1", path: "/opt/LearnHarness" }] };

async function mount(bridge: Partial<NonNullable<Window["lh"]>> | undefined) {
	(window as { lh?: unknown }).lh = bridge;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	roots.push({ root, host });
	await act(async () => { root.render(<OriginalInstallSettings />); });
	return host;
}
const click = async (el: HTMLElement | null) => { assert.ok(el, "missing click target"); await act(async () => { el.click(); }); };

afterEach(async () => {
	for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
});

describe("Settings: the original install", () => {
	it("shows nothing in a browser, on Android, or when nothing of the original is left", async () => {
		assert.equal((await mount(undefined)).innerHTML, "");
		assert.equal((await mount({})).innerHTML, "");
		assert.equal((await mount({ getOriginalInstall: async () => ({ dataDir: null, programs: [] }) })).innerHTML, "");
	});
	it("shows the data folder and the installed program, each with its removal", async () => {
		const host = await mount({ getOriginalInstall: async () => both });
		assert.equal(q(host, "original-data-dir")?.textContent, DIR);
		assert.ok(host.textContent?.includes(ORIGINAL_DATA_HINT));
		assert.equal(q(host, "original-program")?.textContent, "The program is still installed (version 0.6.1).");
		assert.ok(q(host, "original-remove-program"));
		assert.ok(q(host, "original-delete-data"));
	});
	it("removes the program, then the data, and follows what the main process reports", async () => {
		const calls: string[] = [];
		const host = await mount({
			getOriginalInstall: async () => both,
			removeOriginalProgram: async () => { calls.push("program"); return { dataDir: DIR, programs: [], outcome: "removed" }; },
			deleteOriginalData: async () => { calls.push("data"); return { dataDir: null, programs: [], outcome: "removed" }; },
		});
		await click(q(host, "original-remove-program"));
		assert.equal(q(host, "original-program"), null);
		assert.equal(q(host, "original-remove-program"), null);
		assert.ok(q(host, "original-delete-data"));
		await click(q(host, "original-delete-data"));
		assert.deepEqual(calls, ["program", "data"]);
		assert.equal(host.innerHTML, "", "the row goes away with the last trace");
	});
	it("says so when a removal did not work, and keeps the row", async () => {
		const host = await mount({
			getOriginalInstall: async () => both,
			removeOriginalProgram: async () => ({ ...both, outcome: "failed" }),
			deleteOriginalData: async () => { throw new Error("raw diagnostics"); },
		});
		await click(q(host, "original-remove-program"));
		assert.equal(q(host, "original-failed")?.textContent, "That did not work. Nothing was changed.");
		await click(q(host, "original-delete-data"));
		assert.ok(q(host, "original-failed"));
		assert.equal(host.textContent?.includes("raw diagnostics"), false);
		assert.ok(q(host, "original-program"));
	});
	it("a cancelled dialog changes nothing and shows no error", async () => {
		const host = await mount({ getOriginalInstall: async () => both, deleteOriginalData: async () => ({ ...both, outcome: "kept" }) });
		await click(q(host, "original-delete-data"));
		assert.equal(q(host, "original-failed"), null);
		assert.equal(q(host, "original-data-dir")?.textContent, DIR);
	});
});
