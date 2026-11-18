/**
 * The fork's own install identity (docs/adr/0008). Three values in
 * electron-builder.yml decide where the installers put the program. The
 * 0.6.2103 build has those places baked in (electron/identity-handover.cjs)
 * and starts this program from them, so they must never drift.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, it } from "node:test";
import { CURRENT_CHAT_VERSION, CURRENT_GRAPH_FORMAT_VERSION } from "../src/core/contracts.ts";
import { CURRENT_SETTINGS_VERSION } from "../src/core/settings.ts";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "..");
const handover = require("../electron/identity-handover.cjs") as {
	SUCCESSOR_PRODUCT_NAME: string;
	SUCCESSOR_PACKAGE_NAME: string;
	successorCandidates(w: { platform: string; env: Record<string, string>; home: string }): { file: string }[];
};
const original = require("../electron/original-install.cjs") as {
	ORIGINAL_PRODUCT_NAME: string; ORIGINAL_APP_ID: string; ORIGINAL_PACKAGE_NAME: string; ORIGINAL_NSIS_GUID: string;
	LAST_SHARED_FORK_VERSION: string;
	versionKind(v: unknown): string;
};
const migrate = require("../electron/original-migrate.cjs") as { SUPPORTED: { chat: number; graph: number; settings: number } };

const yml = fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8");
const value = (key: string) => new RegExp(`^${key}: (.+)$`, "m").exec(yml)?.[1]?.trim();

describe("the fork's own install identity", () => {
	it("is LearnHarness Vault, io.github.znerual.learnharness, package learnharness-vault", () => {
		assert.equal(value("appId"), "io.github.znerual.learnharness");
		assert.equal(value("productName"), "LearnHarness Vault");
		assert.match(yml, /^extraMetadata:\n(?:  #.*\n)*  name: learnharness-vault\n(?:  #.*\n)*  desktopName: learnharness-vault\.desktop\n/m);
		assert.match(fs.readFileSync(path.join(ROOT, "electron/main.cjs"), "utf8"), /^const PRODUCT_NAME = "LearnHarness Vault";$/m);
	});
	it("matches the places the 0.6.2103 build starts it from", () => {
		assert.equal(handover.SUCCESSOR_PRODUCT_NAME, value("productName"));
		assert.equal(handover.SUCCESSOR_PACKAGE_NAME, "learnharness-vault");
		// app-builder-lib: per-user one-click NSIS installs into Programs\<package name>, the exe is
		// <product name>.exe; the deb installs into /opt/<product name>/<package name>.
		assert.deepEqual(handover.successorCandidates({ platform: "win32", env: { LOCALAPPDATA: "L" }, home: "" }).map((c) => c.file), ["L\\Programs\\learnharness-vault\\LearnHarness Vault.exe"]);
		assert.deepEqual(handover.successorCandidates({ platform: "linux", env: {}, home: "/h" }).map((c) => c.file), ["/opt/LearnHarness Vault/learnharness-vault"]);
		assert.match(yml, /^nsis:\n  oneClick: true\n  perMachine: false$/m);
	});
	it("differs from the original's in every value an installer uses", () => {
		assert.equal(original.ORIGINAL_APP_ID, "com.learnharness.LearnHarness");
		assert.notEqual(value("appId"), original.ORIGINAL_APP_ID);
		assert.notEqual(value("productName"), original.ORIGINAL_PRODUCT_NAME);
		assert.notEqual(handover.SUCCESSOR_PACKAGE_NAME, original.ORIGINAL_PACKAGE_NAME);
		// package.json keeps the old name and desktop file; extraMetadata replaces both in the build.
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { name: string; desktopName: string };
		assert.equal(pkg.name, original.ORIGINAL_PACKAGE_NAME);
		assert.equal(pkg.desktopName, "learnharness.desktop");
	});
	it("keeps the installer file names, which the feed and the website name", () => {
		const names = [...yml.matchAll(/^\s+artifactName: "(.+)"$/gm)].map((m) => m[1]);
		assert.equal(names.length, 4);
		for (const name of names) assert.match(name!, /^LearnHarness-\$\{version\}-\$\{arch\}/);
		assert.doesNotMatch(yml, /artifactName: .*productName/);
	});
	it("tells upstream, old fork builds and its own builds apart by version", () => {
		assert.equal(original.LAST_SHARED_FORK_VERSION, "0.6.2103");
		assert.equal(original.versionKind("0.3.0"), "upstream");
		assert.equal(original.versionKind("0.6.1"), "upstream");
		assert.equal(original.versionKind("1.2.0"), "upstream");
		assert.equal(original.versionKind("0.3.6001"), "fork");
		assert.equal(original.versionKind("0.6.2103"), "fork");
		assert.equal(original.versionKind("0.6.2104"), "own");
		assert.equal(original.versionKind("0.7.1001"), "own");
		assert.equal(original.versionKind("0.6.1-beta.1"), "unknown");
		assert.equal(original.versionKind(null), "unknown");
		const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
		// The release that carries this identity must rank as "own"; until its version is set the
		// branch still has the base it was cut from.
		assert.ok(["fork", "own"].includes(original.versionKind(version)), version);
	});
	it("checks the original's data against the formats this build reads", () => {
		assert.deepEqual(migrate.SUPPORTED, { chat: CURRENT_CHAT_VERSION, graph: CURRENT_GRAPH_FORMAT_VERSION, settings: CURRENT_SETTINGS_VERSION });
	});
});
