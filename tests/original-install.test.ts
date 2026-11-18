/**
 * Finding and removing the original install (electron/original-install.cjs)
 * on each system, with the registry, the package manager and the file system
 * replaced by fakes. Nothing here touches the machine.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
type Program = { kind: string; version: string | null; path: string; key?: string; uninstall?: { command: string; args: string[] }; desktopFiles?: string[] };
type Deps = Record<string, unknown>;
const original = require("../electron/original-install.cjs") as {
	originalUserDataDir(d: Deps): string | null;
	findOriginalData(d: Deps): { dir: string; fork: boolean } | null;
	findOriginalPrograms(d: Deps): Program[];
	isOldForkBuild(o: { data: { fork: boolean } | null; programs: { version: string | null }[] }): boolean;
	originalIsRunning(d: Deps, dir: string | null): boolean;
	removeProgram(d: Deps, p: Program): Promise<{ ok: boolean; reason?: string }>;
	parseCommandLine(line: unknown): { command: string; args: string[] } | null;
};

/** A file system from a map: path -> "dir" | file text | { link: target }. */
function fakeFs(tree: Record<string, string | { link: string }>) {
	const get = (p: string) => {
		if (!(p in tree)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
		return tree[p]!;
	};
	const stat = (p: string) => {
		const node = get(p);
		return { isDirectory: () => node === "dir", isSymbolicLink: () => typeof node === "object" };
	};
	return {
		statSync: stat,
		lstatSync: stat,
		realpathSync: (p: string) => { get(p); return p; },
		readlinkSync: (p: string) => {
			const node = get(p);
			if (typeof node !== "object") throw new Error("EINVAL");
			return node.link;
		},
		readFileSync: (p: string) => String(get(p)),
		readdirSync: (dir: string) => {
			if (get(dir) !== "dir") throw new Error("ENOTDIR");
			const prefix = dir.endsWith("/") ? dir : `${dir}/`;
			return Object.keys(tree).filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/")).map((k) => k.slice(prefix.length));
		},
		openSync: (p: string) => { if (tree[`${p}#held`]) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); get(p); return 3; },
		closeSync: () => {},
	};
}

const noRun = () => ({ status: 1, stdout: "" });
const sleep = async () => {};

const WIN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\77b5eb49-b765-518e-978c-2628b862e900";
const regOutput = (name: string, version: string) => [
	"",
	"HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\77b5eb49-b765-518e-978c-2628b862e900",
	`    DisplayName    REG_SZ    ${name} ${version}`,
	'    UninstallString    REG_SZ    "C:\\Users\\a\\AppData\\Local\\Programs\\learnharness\\Uninstall LearnHarness.exe" /currentuser',
	'    QuietUninstallString    REG_SZ    "C:\\Users\\a\\AppData\\Local\\Programs\\learnharness\\Uninstall LearnHarness.exe" /currentuser /S',
	`    DisplayVersion    REG_SZ    ${version}`,
	"    NoModify    REG_DWORD    0x1",
	"",
].join("\r\n");

describe("the original's data folder", () => {
	it("is where Electron put it for the app name LearnHarness", () => {
		assert.equal(original.originalUserDataDir({ platform: "win32", env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, home: "C:\\Users\\a" }), "C:\\Users\\a\\AppData\\Roaming\\LearnHarness");
		assert.equal(original.originalUserDataDir({ platform: "darwin", env: {}, home: "/Users/a" }), "/Users/a/Library/Application Support/LearnHarness");
		assert.equal(original.originalUserDataDir({ platform: "linux", env: {}, home: "/home/a" }), "/home/a/.config/LearnHarness");
		assert.equal(original.originalUserDataDir({ platform: "linux", env: { XDG_CONFIG_HOME: "/x" }, home: "/home/a" }), "/x/LearnHarness");
		assert.equal(original.originalUserDataDir({ platform: "win32", env: {}, home: "" }), null);
	});
	it("counts only when it holds data or keys, and shows who wrote it", () => {
		const d = (tree: Record<string, string>) => ({ platform: "linux", env: {}, home: "/home/a", fs: fakeFs(tree) });
		const dir = "/home/a/.config/LearnHarness";
		assert.equal(original.findOriginalData(d({})), null);
		assert.equal(original.findOriginalData(d({ [dir]: "dir", [`${dir}/Cache`]: "dir" })), null);
		assert.deepEqual(original.findOriginalData(d({ [dir]: "dir", [`${dir}/data`]: "dir" })), { dir, fork: false });
		assert.deepEqual(original.findOriginalData(d({ [dir]: "dir", [`${dir}/auth.json`]: "{}" })), { dir, fork: false });
		assert.deepEqual(original.findOriginalData(d({ [dir]: "dir", [`${dir}/data`]: "dir", [`${dir}/local/device.json`]: "{}" })), { dir, fork: true });
	});
});

describe("the original program", () => {
	it("Windows: read from the uninstall key of the old appId", () => {
		const calls: string[][] = [];
		const run = (command: string, args: string[]) => {
			calls.push([command, ...args]);
			return args[1] === WIN_KEY ? { status: 0, stdout: regOutput("LearnHarness", "0.6.1") } : { status: 1, stdout: "" };
		};
		const found = original.findOriginalPrograms({ platform: "win32", env: {}, home: "", run });
		assert.deepEqual(found, [{
			kind: "nsis", version: "0.6.1", path: "C:\\Users\\a\\AppData\\Local\\Programs\\learnharness", key: WIN_KEY,
			uninstall: { command: "C:\\Users\\a\\AppData\\Local\\Programs\\learnharness\\Uninstall LearnHarness.exe", args: ["/currentuser", "/S"] },
		}]);
		assert.deepEqual(calls[0], ["reg", "query", WIN_KEY]);
		// Not this program, should its name ever land under that key; and nothing when the key is absent.
		assert.deepEqual(original.findOriginalPrograms({ platform: "win32", env: {}, home: "", run: () => ({ status: 0, stdout: regOutput("LearnHarness Vault", "0.7.1001") }) }), []);
		assert.deepEqual(original.findOriginalPrograms({ platform: "win32", env: {}, home: "", run: noRun }), []);
	});
	it("Windows: the uninstaller runs silently and is done when its key is gone", async () => {
		const calls: string[][] = [];
		let queries = 0;
		const run = (command: string, args: string[]) => {
			calls.push([command, ...args]);
			if (command === "reg") return { status: ++queries < 3 ? 0 : 1, stdout: "" };
			return { status: 0, stdout: "" };
		};
		const program = { kind: "nsis", version: "0.6.1", path: "p", key: WIN_KEY, uninstall: { command: "U.exe", args: ["/currentuser", "/S"] } };
		assert.deepEqual(await original.removeProgram({ run, sleep }, program), { ok: true });
		assert.deepEqual(calls[0], ["U.exe", "/currentuser", "/S"]);
		assert.equal(queries, 3);
		assert.equal((await original.removeProgram({ run: () => ({ status: 0, stdout: "" }), sleep }, program)).ok, false);
		assert.equal((await original.removeProgram({ run: () => ({ status: 2, stdout: "" }), sleep }, program)).ok, false);
	});
	it("macOS: the bundle with the old bundle id, moved to the trash", async () => {
		const fs = fakeFs({ "/Applications/LearnHarness.app": "dir", "/Users/a/Applications/LearnHarness.app": "dir" });
		const run = (_c: string, args: string[]) => {
			const other = args[1]!.startsWith("/Users/a/");
			if (args[2] === "CFBundleIdentifier") return { status: 0, stdout: other ? "org.example.Other\n" : "com.learnharness.LearnHarness\n" };
			return { status: 0, stdout: "0.5.0\n" };
		};
		const found = original.findOriginalPrograms({ platform: "darwin", env: {}, home: "/Users/a", fs, run });
		assert.deepEqual(found, [{ kind: "app", version: "0.5.0", path: "/Applications/LearnHarness.app" }]);
		const trashed: string[] = [];
		assert.deepEqual(await original.removeProgram({ trash: async (p: string) => { trashed.push(p); } }, found[0]!), { ok: true });
		assert.deepEqual(trashed, ["/Applications/LearnHarness.app"]);
		assert.deepEqual(await original.removeProgram({ trash: async () => { throw new Error("denied"); } }, found[0]!), { ok: false, reason: "denied" });
	});
	it("Linux: the deb package learnharness, removed through pkexec", async () => {
		const empty = fakeFs({ "/home/a": "dir" });
		let installed = true;
		const calls: string[][] = [];
		const run = (command: string, args: string[]) => {
			calls.push([command, ...args]);
			if (command === "dpkg-query") return installed ? { status: 0, stdout: "installed\t0.6.1" } : { status: 1, stdout: "" };
			if (command === "pkexec") { installed = false; return { status: 0, stdout: "" }; }
			return { status: 1, stdout: "" };
		};
		const d = { platform: "linux", env: {}, home: "/home/a", fs: empty, run };
		const found = original.findOriginalPrograms(d);
		assert.deepEqual(found, [{ kind: "deb", version: "0.6.1", path: "/opt/LearnHarness" }]);
		assert.deepEqual(calls[0], ["dpkg-query", "-W", "-f=${db:Status-Status}\\t${Version}", "learnharness"]);
		assert.deepEqual(await original.removeProgram(d, found[0]!), { ok: true });
		assert.deepEqual(calls.find((c) => c[0] === "pkexec"), ["pkexec", "apt-get", "remove", "-y", "learnharness"]);
		// Removed but its configuration left ("config-files"), and a dismissed password prompt.
		assert.deepEqual(original.findOriginalPrograms({ ...d, run: () => ({ status: 0, stdout: "config-files\t0.6.1" }) }), []);
		const dismissed = { ...d, run: (c: string) => c === "pkexec" ? { status: 126, stdout: "" } : { status: 0, stdout: "installed\t0.6.1" } };
		assert.deepEqual(await original.removeProgram(dismissed, found[0]!), { ok: false, reason: "the administrator password was not given" });
	});
	it("Linux: AppImage files of the original, never this program's own", async () => {
		const own = "/home/a/Applications/LearnHarness-0.7.1001-x86_64.AppImage";
		const fs = fakeFs({
			"/home/a": "dir",
			"/home/a/Applications": "dir",
			[own]: "elf",
			"/home/a/Applications/LearnHarness-0.6.2104-x86_64.AppImage": "elf", // another copy of this program
			"/home/a/Applications/LearnHarness-0.6.1-x86_64.AppImage": "elf",
			"/home/a/Downloads": "dir",
			"/home/a/Downloads/LearnHarness-0.4.2001-x86_64.AppImage": "elf",
			"/home/a/Downloads/Other-1.0.0.AppImage": "elf",
			"/home/a/.local/share/applications": "dir",
			"/home/a/.local/share/applications/appimagekit-lh.desktop": "[Desktop Entry]\nName=LearnHarness\nExec=/home/a/Applications/LearnHarness-0.6.1-x86_64.AppImage %U\n",
			"/home/a/.local/share/applications/gone.desktop": "[Desktop Entry]\nExec=\"/home/a/old/LearnHarness-0.3.2-x86_64.AppImage\"\n",
		});
		const d = { platform: "linux", env: {}, home: "/home/a", fs, run: noRun, ownAppImage: own };
		const found = original.findOriginalPrograms(d);
		assert.deepEqual(found, [
			{ kind: "appimage", version: "0.6.1", path: "/home/a/Applications/LearnHarness-0.6.1-x86_64.AppImage", desktopFiles: ["/home/a/.local/share/applications/appimagekit-lh.desktop"] },
			{ kind: "appimage", version: "0.4.2001", path: "/home/a/Downloads/LearnHarness-0.4.2001-x86_64.AppImage", desktopFiles: [] },
		]);
		const trashed: string[] = [];
		assert.deepEqual(await original.removeProgram({ trash: async (p: string) => { trashed.push(p); } }, found[0]!), { ok: true });
		assert.deepEqual(trashed, [found[0]!.path, "/home/a/.local/share/applications/appimagekit-lh.desktop"]);
	});
	it("a failing lookup finds nothing", () => {
		assert.deepEqual(original.findOriginalPrograms({ platform: "linux", env: {}, home: "/home/a", fs: fakeFs({}), run: () => { throw new Error("spawn"); } }), []);
		assert.deepEqual(original.findOriginalPrograms({ platform: "freebsd", env: {}, home: "/home/a" }), []);
		assert.equal(original.parseCommandLine("C:\\no\\quotes.exe /S"), null);
	});
});

describe("upstream or an old build of this fork", () => {
	it("the program's version decides; the data folder only without a program", () => {
		assert.equal(original.isOldForkBuild({ data: null, programs: [{ version: "0.6.1" }] }), false);
		assert.equal(original.isOldForkBuild({ data: { fork: true }, programs: [{ version: "0.6.1" }] }), false);
		assert.equal(original.isOldForkBuild({ data: { fork: false }, programs: [{ version: "0.6.2103" }] }), true);
		assert.equal(original.isOldForkBuild({ data: { fork: true }, programs: [{ version: "0.6.2103" }, { version: "0.6.1" }] }), false);
		assert.equal(original.isOldForkBuild({ data: { fork: true }, programs: [{ version: null }] }), false);
		assert.equal(original.isOldForkBuild({ data: { fork: true }, programs: [] }), true);
		assert.equal(original.isOldForkBuild({ data: { fork: false }, programs: [] }), false);
	});
});

describe("is the original running", () => {
	const dir = "/home/a/.config/LearnHarness";
	it("Linux and macOS: the lock names a live process", () => {
		const fs = fakeFs({ [`${dir}/SingletonLock`]: { link: "host-4242" } });
		const alive = (pid: number) => { if (pid !== 4242) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); };
		assert.equal(original.originalIsRunning({ platform: "linux", fs, kill: alive }, dir), true);
		assert.equal(original.originalIsRunning({ platform: "linux", fs, kill: () => { throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); } }, dir), false);
		assert.equal(original.originalIsRunning({ platform: "darwin", fs, kill: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } }, dir), true);
		assert.equal(original.originalIsRunning({ platform: "linux", fs: fakeFs({}), kill: alive }, dir), false);
		assert.equal(original.originalIsRunning({ platform: "linux", fs, kill: alive }, null), false);
	});
	it("Windows: the lock file cannot be opened while held", () => {
		const win = "C:\\Users\\a\\AppData\\Roaming\\LearnHarness";
		const lock = `${win}\\lockfile`;
		assert.equal(original.originalIsRunning({ platform: "win32", fs: fakeFs({ [lock]: "", [`${lock}#held`]: "1" }) }, win), true);
		assert.equal(original.originalIsRunning({ platform: "win32", fs: fakeFs({ [lock]: "" }) }, win), false);
		assert.equal(original.originalIsRunning({ platform: "win32", fs: fakeFs({}) }, win), false);
	});
});
