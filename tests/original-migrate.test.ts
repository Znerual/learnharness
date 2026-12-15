/**
 * Moving the original install's data (electron/original-migrate.cjs) and the
 * consent flow around it (electron/original-flow.cjs), on real data folders:
 * the fixtures in tests/fixtures/migration/ were written by each release's own
 * store code (upstream 0.3.0, 0.4.1, 0.5.0, 0.6.1; fork 0.3.6001 to 0.4.2001).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { scanDataFolder } from "../src/server/migration/upgrade.ts";

const require = createRequire(import.meta.url);
type Copied = { items: string[]; setAside: string | null; vaultSignInNeeded: boolean };
const migrate = require("../electron/original-migrate.cjs") as {
	preflight(from: string): { ok: true; sessions: number } | { ok: false; newer: { what: string; found: number; supported: number }[] };
	hasOwnSessions(userData: string): boolean;
	copyOriginalData(o: { from: string; to: string; platform: string; now?: Date }): Copied;
	readState(userData: string): Record<string, unknown>;
};
const { runOriginalFlow } = require("../electron/original-flow.cjs") as {
	runOriginalFlow(o: { d: Record<string, unknown>; userData: string; ask: (q: string, details: Record<string, unknown>) => Promise<string>; log: (l: string) => void }): Promise<{ data: string; program: string }>;
};

const FIXTURES = path.resolve(import.meta.dirname, "fixtures/migration");
const UPSTREAM = ["v0.3.0", "v0.4.1", "v0.5.0", "v0.6.1"];
const FORK = ["v0.3.6001", "v0.3.8001", "v0.4.2001"];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-original-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => {
	const dir = path.join(tmp, `${++n}-${name}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
};

/** An original userData folder as the release left it: its data, keys, and Chromium's own files. */
function originalFolder(release: string, root = fresh(release)) {
	const dir = path.join(root, "LearnHarness");
	fs.cpSync(path.join(FIXTURES, release, "lh-data"), path.join(dir, "data"), { recursive: true });
	const local = path.join(FIXTURES, release, "lh-local");
	if (fs.existsSync(local)) fs.cpSync(local, path.join(dir, "local"), { recursive: true });
	fs.writeFileSync(path.join(dir, "auth.json"), '{"OPENAI_API_KEY":"sk-fixture"}');
	fs.writeFileSync(path.join(dir, "chatgpt-credentials.json"), '{"version":1}');
	fs.writeFileSync(path.join(dir, "github-copilot-credentials.json"), '{"version":1}');
	fs.mkdirSync(path.join(dir, "Cache"));
	fs.writeFileSync(path.join(dir, "Cache", "index"), "chromium");
	fs.writeFileSync(path.join(dir, "Cookies"), "sqlite");
	fs.mkdirSync(path.join(dir, "logs"));
	fs.writeFileSync(path.join(dir, "logs", "main.log"), "log");
	return dir;
}

/** path -> sha256 for every file under dir (symlinks by target). */
function snapshot(dir: string, base = dir, out: Record<string, string> = {}) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		const rel = path.relative(base, full);
		if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
		else if (entry.isDirectory()) snapshot(full, base, out);
		else out[rel] = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
	}
	return out;
}

describe("preflight", () => {
	it("accepts every upstream and fork release's data", () => {
		for (const release of [...UPSTREAM, ...FORK]) {
			assert.deepEqual(migrate.preflight(originalFolder(release)), { ok: true, sessions: 2 }, release);
		}
	});
	it("refuses data a newer LearnHarness wrote, naming what is newer", () => {
		const dir = originalFolder("v0.6.1");
		fs.writeFileSync(path.join(dir, "data", "graph", "format.json"), '{"version": 3}');
		const chats = path.join(dir, "data", "chats");
		const one = path.join(chats, fs.readdirSync(chats)[0]!);
		fs.writeFileSync(one, JSON.stringify({ ...JSON.parse(fs.readFileSync(one, "utf8")), version: 5 }));
		fs.writeFileSync(path.join(dir, "data", "settings.json"), '{"version": 2}');
		assert.deepEqual(migrate.preflight(dir), { ok: false, newer: [
			{ what: "graph", found: 3, supported: 2 },
			{ what: "settings", found: 2, supported: 1 },
			{ what: "sessions", found: 5, supported: 2 },
		] });
	});
	it("accepts a folder with keys only, and unreadable records", () => {
		const dir = path.join(fresh("keys-only"), "LearnHarness");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "auth.json"), "{}");
		assert.deepEqual(migrate.preflight(dir), { ok: true, sessions: 0 });
		fs.mkdirSync(path.join(dir, "data", "chats"), { recursive: true });
		fs.writeFileSync(path.join(dir, "data", "chats", "chat_torn.json"), "{ torn");
		assert.deepEqual(migrate.preflight(dir), { ok: true, sessions: 1 });
	});
});

describe("the copy", () => {
	it("takes data, keys and sign-ins; leaves Chromium's files; never changes the original", () => {
		for (const release of [...UPSTREAM, ...FORK]) {
			const from = originalFolder(release);
			fs.symlinkSync("/etc/hostname", path.join(from, "data", "outside-link"));
			const before = snapshot(from);
			const to = path.join(fresh("own"), "LearnHarness Vault");
			fs.mkdirSync(to, { recursive: true });
			const copied = migrate.copyOriginalData({ from, to, platform: "linux" });
			const hasLocal = fs.existsSync(path.join(from, "local"));
			assert.deepEqual(copied, { items: [...(hasLocal ? ["data", "local"] : ["data"]), "auth.json", "chatgpt-credentials.json", "github-copilot-credentials.json"], setAside: null, vaultSignInNeeded: false }, release);
			assert.deepEqual(snapshot(from), before, `${release}: the original is unchanged`);
			const expected = Object.fromEntries(Object.entries(before).filter(([rel]) =>
				!rel.startsWith("Cache") && !rel.startsWith("logs") && rel !== "Cookies" && rel !== path.join("data", "outside-link")));
			assert.deepEqual(snapshot(to), expected, release);
			// The fork's own check of a data folder: nothing in the copy is newer than it reads.
			assert.equal(scanDataFolder({ dataDir: path.join(to, "data"), localDir: path.join(to, "local") }).blocked, null, release);
			assert.equal(migrate.hasOwnSessions(to), true);
		}
	});
	it("sets this program's earlier files aside instead of overwriting them", () => {
		const from = originalFolder("v0.4.2001");
		const to = path.join(fresh("own"), "LearnHarness Vault");
		fs.mkdirSync(path.join(to, "local"), { recursive: true });
		fs.mkdirSync(path.join(to, "data", "graph"), { recursive: true });
		fs.writeFileSync(path.join(to, "local", "device.json"), '{"id":"dev_new"}');
		fs.writeFileSync(path.join(to, "auth.json"), '{"OWN":"1"}');
		fs.writeFileSync(path.join(to, "Preferences"), "chromium");
		assert.equal(migrate.hasOwnSessions(to), false);
		const copied = migrate.copyOriginalData({ from, to, platform: "linux", now: new Date("2026-11-18T10:20:30.456Z") });
		const aside = path.join(to, "before-original-import-20261118T102030Z");
		assert.equal(copied.setAside, aside);
		assert.equal(fs.readFileSync(path.join(aside, "local", "device.json"), "utf8"), '{"id":"dev_new"}');
		assert.equal(fs.readFileSync(path.join(aside, "auth.json"), "utf8"), '{"OWN":"1"}');
		assert.ok(fs.existsSync(path.join(aside, "data", "graph")));
		assert.match(fs.readFileSync(path.join(to, "local", "device.json"), "utf8"), /dev_fixture1/);
		assert.equal(fs.readFileSync(path.join(to, "Preferences"), "utf8"), "chromium");
		assert.equal(fs.existsSync(path.join(to, ".original-import.partial")), false);
	});
	it("brings the vault secrets along on Windows only", () => {
		const from = originalFolder("v0.4.2001");
		fs.writeFileSync(path.join(from, "vault-secrets.bin"), "dpapi");
		const win = path.join(fresh("win"), "own");
		fs.mkdirSync(win);
		const onWindows = migrate.copyOriginalData({ from, to: win, platform: "win32" });
		assert.ok(onWindows.items.includes("vault-secrets.bin"));
		assert.equal(onWindows.vaultSignInNeeded, false);
		const linux = path.join(fresh("linux"), "own");
		fs.mkdirSync(linux);
		const onLinux = migrate.copyOriginalData({ from, to: linux, platform: "linux" });
		assert.equal(fs.existsSync(path.join(linux, "vault-secrets.bin")), false);
		assert.equal(onLinux.vaultSignInNeeded, true);
	});
	it("a failed copy leaves this program's folder as it was, and the next try starts clean", () => {
		const from = originalFolder("v0.6.1");
		const to = path.join(fresh("own"), "LearnHarness Vault");
		fs.mkdirSync(path.join(to, "data"), { recursive: true });
		fs.writeFileSync(path.join(to, "data", "mine.txt"), "mine");
		// The module's own fs object (CommonJS; the ES namespace import above is read-only).
		const cjsFs = require("node:fs") as typeof fs;
		const realCp = cjsFs.cpSync;
		let calls = 0;
		cjsFs.cpSync = ((...args: Parameters<typeof fs.cpSync>) => {
			if (++calls === 2) throw new Error("ENOSPC: no space left on device");
			return realCp(...args);
		}) as typeof fs.cpSync;
		try {
			assert.throws(() => migrate.copyOriginalData({ from, to, platform: "linux" }), /ENOSPC/);
		} finally {
			cjsFs.cpSync = realCp;
		}
		assert.deepEqual(fs.readdirSync(to).sort(), [".original-import.partial", "data"]);
		assert.equal(fs.readFileSync(path.join(to, "data", "mine.txt"), "utf8"), "mine");
		assert.equal(migrate.copyOriginalData({ from, to, platform: "linux" }).setAside !== null, true);
		assert.equal(fs.existsSync(path.join(to, ".original-import.partial")), false);
	});
});

/** A Linux machine with the original's data folder, and optionally its deb or AppImage. */
function machine(release: string, o: { deb?: string; appImage?: string; running?: boolean; removeFails?: boolean } = {}) {
	const home = fresh(`home-${release}`);
	const dataDir = originalFolder(release, path.join(home, ".config"));
	const userData = path.join(home, ".config", "LearnHarness Vault");
	let debInstalled = !!o.deb;
	if (o.appImage) {
		fs.mkdirSync(path.join(home, "Applications"));
		fs.writeFileSync(path.join(home, "Applications", `LearnHarness-${o.appImage}-x86_64.AppImage`), "elf");
	}
	if (o.running) fs.symlinkSync("host-777", path.join(dataDir, "SingletonLock"));
	const asked: string[] = [];
	const trashed: string[] = [];
	const ran: string[] = [];
	const log: string[] = [];
	const state = { running: !!o.running };
	const d = {
		platform: "linux", env: {}, home, fs, ownAppImage: null,
		kill: () => { if (!state.running) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); },
		sleep: async () => {},
		trash: async (p: string) => { trashed.push(p); fs.rmSync(p, { force: true }); },
		run: (command: string, args: string[]) => {
			ran.push([command, ...args].join(" "));
			if (command === "dpkg-query") return debInstalled ? { status: 0, stdout: `installed\t${o.deb}` } : { status: 1, stdout: "" };
			if (command === "pkexec") {
				if (o.removeFails) return { status: 126, stdout: "" };
				debInstalled = false;
				return { status: 0, stdout: "" };
			}
			return { status: 1, stdout: "" };
		},
	};
	const run = (answers: Record<string, string | (() => string)>) => runOriginalFlow({
		d, userData, log: (l) => log.push(l),
		ask: async (question) => {
			asked.push(question);
			const a = answers[question];
			if (a === undefined) throw new Error(`unexpected question: ${question}`);
			return typeof a === "function" ? a() : a;
		},
	});
	return { home, dataDir, userData, asked, trashed, ran, log, state, run };
}

describe("the flow at the first start", () => {
	it("upstream: asks before the copy and before the removal, then never again", async () => {
		const m = machine("v0.6.1", { deb: "0.6.1" });
		const before = snapshot(m.dataDir);
		assert.deepEqual(await m.run({ copy: "copy", remove: "remove" }), { data: "copied", program: "removed" });
		assert.deepEqual(m.asked, ["copy", "remove"]);
		assert.ok(m.ran.includes("pkexec apt-get remove -y learnharness"));
		assert.deepEqual(snapshot(m.dataDir), before, "the original data stays after the removal");
		assert.equal(migrate.hasOwnSessions(m.userData), true);
		const state = migrate.readState(m.userData);
		assert.equal(state.data, "copied");
		assert.equal(state.program, "removed");
		assert.equal(state.originalVersion, "0.6.1");
		assert.equal(state.dataFrom, m.dataDir);
		m.asked.length = 0;
		assert.deepEqual(await m.run({}), { data: "copied", program: "none" });
		assert.deepEqual(m.asked, []);
	});
	it("copy, but keep the program: remembered", async () => {
		const m = machine("v0.5.0", { deb: "0.5.0" });
		assert.deepEqual(await m.run({ copy: "copy", remove: "keep" }), { data: "copied", program: "kept" });
		assert.equal(m.ran.some((c) => c.startsWith("pkexec")), false);
		m.asked.length = 0;
		assert.deepEqual(await m.run({}), { data: "copied", program: "kept" });
		assert.deepEqual(m.asked, []);
	});
	it("Not now: nothing is copied or removed, and the question comes back", async () => {
		const m = machine("v0.4.1", { deb: "0.4.1" });
		assert.deepEqual(await m.run({ copy: "later" }), { data: "later", program: "waiting" });
		assert.equal(fs.existsSync(m.userData), false);
		assert.deepEqual(await m.run({ copy: "copy", remove: "keep" }), { data: "copied", program: "kept" });
		assert.deepEqual(m.asked, ["copy", "copy", "remove"]);
	});
	it("Never ask: the copy is off the table, the removal is still the learner's choice", async () => {
		const m = machine("v0.6.1", { appImage: "0.6.1" });
		assert.deepEqual(await m.run({ copy: "never", remove: "remove" }), { data: "never", program: "removed" });
		assert.deepEqual(m.trashed, [path.join(m.home, "Applications", "LearnHarness-0.6.1-x86_64.AppImage")]);
		assert.equal(migrate.hasOwnSessions(m.userData), false);
		m.asked.length = 0;
		assert.deepEqual(await m.run({}), { data: "never", program: "none" });
		assert.deepEqual(m.asked, []);
	});
	it("sessions made here in the meantime: no copy is offered over them", async () => {
		const m = machine("v0.6.1", { deb: "0.6.1" });
		fs.mkdirSync(path.join(m.userData, "data", "chats"), { recursive: true });
		fs.writeFileSync(path.join(m.userData, "data", "chats", "chat_own.json"), '{"version":2}');
		assert.deepEqual(await m.run({ remove: "keep" }), { data: "own-sessions", program: "kept" });
		assert.deepEqual(fs.readdirSync(path.join(m.userData, "data", "chats")), ["chat_own.json"]);
	});
	it("the original is running: asks to close it, copies after it closed", async () => {
		const m = machine("v0.6.1", { running: true });
		assert.deepEqual(await m.run({ running: "later" }), { data: "running", program: "none" });
		assert.equal(fs.existsSync(m.userData), false);
		m.asked.length = 0;
		assert.deepEqual(await m.run({ running: () => { m.state.running = false; return "retry"; }, copy: "copy" }), { data: "copied", program: "none" });
		assert.deepEqual(m.asked, ["running", "copy"]);
	});
	it("data from a newer LearnHarness: says so, changes nothing, offers no removal", async () => {
		const m = machine("v0.6.1", { deb: "0.9.0" });
		fs.writeFileSync(path.join(m.dataDir, "data", "graph", "format.json"), '{"version": 9}');
		assert.deepEqual(await m.run({ newer: "ok" }), { data: "newer", program: "waiting" });
		assert.equal(fs.existsSync(m.userData), false);
	});
	it("an old build of this fork: copied and removed without a question", async () => {
		const m = machine("v0.4.2001", { deb: "0.6.2104" });
		fs.writeFileSync(path.join(m.dataDir, "vault-secrets.bin"), "keyring-bound");
		assert.deepEqual(await m.run({ "vault-sign-in": "ok" }), { data: "copied", program: "removed" });
		assert.deepEqual(m.asked, ["vault-sign-in"]);
		assert.match(fs.readFileSync(path.join(m.userData, "local", "device.json"), "utf8"), /dev_fixture1/, "the device keeps its identity");
		// An AppImage that updated itself in place: no program left, the data folder shows the fork.
		const self = machine("v0.4.2001");
		assert.deepEqual(await self.run({}), { data: "copied", program: "none" });
		assert.deepEqual(self.asked, []);
	});
	it("a removal that fails is shown once and not retried at every start", async () => {
		const m = machine("v0.4.2001", { deb: "0.6.2104", removeFails: true });
		assert.deepEqual(await m.run({ "remove-failed": "ok" }), { data: "copied", program: "failed" });
		m.asked.length = 0;
		m.ran.length = 0;
		assert.deepEqual(await m.run({}), { data: "copied", program: "failed" });
		assert.deepEqual(m.asked, []);
		assert.equal(m.ran.some((c) => c.startsWith("pkexec")), false);
	});
	it("no original on this machine: nothing happens", async () => {
		const home = fresh("empty-home");
		const result = await runOriginalFlow({
			d: { platform: "linux", env: {}, home, fs, run: () => ({ status: 1, stdout: "" }), kill: () => {}, sleep: async () => {}, trash: async () => {} },
			userData: path.join(home, ".config", "LearnHarness Vault"), log: () => {}, ask: async () => { throw new Error("asked"); },
		});
		assert.deepEqual(result, { data: "none", program: "none" });
		assert.equal(fs.existsSync(path.join(home, ".config")), false);
	});
});
