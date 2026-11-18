"use strict";
/**
 * The original install (owner, 2026-11-18; docs/adr/0008).
 *
 * "Original" is every LearnHarness under the old shared identity: upstream
 * (all releases) and this fork's builds up to 0.6.2103. They are
 * com.learnharness.LearnHarness / product name "LearnHarness" / package
 * "learnharness". This build ("LearnHarness Vault") installs beside one.
 *
 * This module finds the original's data folder and program, tells upstream
 * from an old fork build, and removes the program. It never touches the
 * original's data folder. Every outside effect comes in through `d`
 * (platform, env, home, fs, run, trash), so the tests run it on any system.
 *
 *   d.run(command, args) -> { status: number | null, stdout: string }   (never throws)
 *   d.trash(path)        -> Promise<void>                               (shell.trashItem)
 */

const path = require("node:path");

const ORIGINAL_PRODUCT_NAME = "LearnHarness";
const ORIGINAL_APP_ID = "com.learnharness.LearnHarness";
const ORIGINAL_PACKAGE_NAME = "learnharness";
/** electron-builder's uninstall key: UUID v5 of the appId in its own namespace (NsisTarget.js). */
const ORIGINAL_NSIS_GUID = "77b5eb49-b765-518e-978c-2628b862e900";
/** The last fork build under the shared identity. Fork versions above it are this program. */
const LAST_SHARED_FORK_VERSION = "0.6.2103";

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function parseVersion(v) {
	const m = VERSION.exec(String(v ?? ""));
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
	return 0;
}

/**
 * "upstream" | "fork" | "own" | "unknown" for a version string. The fork
 * counts its releases in the patch (upstream patch * 1000 + n), so a patch
 * from 1000 on is a fork build; one above the last shared build is this
 * program under its own identity, never an original.
 */
function versionKind(version) {
	const v = parseVersion(version);
	if (!v) return "unknown";
	if (v[2] < 1000) return "upstream";
	return compareVersions(v, parseVersion(LAST_SHARED_FORK_VERSION)) > 0 ? "own" : "fork";
}

function pathFor(platform) {
	return platform === "win32" ? path.win32 : path.posix;
}

/** The original's userData folder (Electron's rule for app name "LearnHarness"), or null. */
function originalUserDataDir(d) {
	const p = pathFor(d.platform);
	if (d.platform === "win32") return d.env.APPDATA ? p.join(d.env.APPDATA, ORIGINAL_PRODUCT_NAME) : null;
	if (!d.home) return null;
	if (d.platform === "darwin") return p.join(d.home, "Library", "Application Support", ORIGINAL_PRODUCT_NAME);
	return p.join(d.env.XDG_CONFIG_HOME || p.join(d.home, ".config"), ORIGINAL_PRODUCT_NAME);
}

function isDir(d, dir) {
	try {
		return d.fs.statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

function exists(d, file) {
	try {
		d.fs.lstatSync(file);
		return true;
	} catch {
		return false;
	}
}

/**
 * What the original left in its userData folder, or null when there is nothing
 * to move. `fork` is true when an old fork build wrote it (the device identity
 * exists only there).
 */
function findOriginalData(d) {
	const dir = originalUserDataDir(d);
	if (!dir || !isDir(d, dir)) return null;
	const p = pathFor(d.platform);
	const hasData = isDir(d, p.join(dir, "data"));
	const hasKeys = exists(d, p.join(dir, "auth.json"));
	if (!hasData && !hasKeys) return null;
	return { dir, fork: exists(d, p.join(dir, "local", "device.json")) };
}

// ---------------------------------------------------------------- programs

/** `reg query <key>` output -> { name: value } for its REG_SZ / REG_EXPAND_SZ values. */
function parseRegValues(stdout) {
	const values = {};
	for (const line of String(stdout).split(/\r?\n/)) {
		const m = /^\s{4}(.+?)\s{4}REG_(?:EXPAND_)?SZ\s{4}(.*)$/.exec(line);
		if (m) values[m[1]] = m[2];
	}
	return values;
}

/** '"C:\\x\\Uninstall LearnHarness.exe" /currentuser /S' -> { command, args }, or null. */
function parseCommandLine(line) {
	const m = /^\s*"([^"]+)"\s*(.*)$/.exec(String(line ?? ""));
	if (!m) return null;
	return { command: m[1], args: m[2].split(/\s+/).filter(Boolean) };
}

function findNsis(d) {
	const base = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\";
	// Current electron-builder writes the bare GUID; some older releases wrote it in braces.
	for (const key of [`${base}${ORIGINAL_NSIS_GUID}`, `${base}{${ORIGINAL_NSIS_GUID}}`]) {
		const r = d.run("reg", ["query", key]);
		if (r.status !== 0) continue;
		const v = parseRegValues(r.stdout);
		// "LearnHarness 0.6.1". The key is derived from the old appId, so this is a second check only.
		if (!/^LearnHarness \d/.test(v.DisplayName ?? "")) continue;
		const quiet = parseCommandLine(v.QuietUninstallString) ?? (() => {
			const plain = parseCommandLine(v.UninstallString);
			return plain ? { command: plain.command, args: [...plain.args, "/S"] } : null;
		})();
		if (!quiet) continue;
		return [{ kind: "nsis", version: parseVersion(v.DisplayVersion) ? v.DisplayVersion : null, path: path.win32.dirname(quiet.command), uninstall: quiet, key }];
	}
	return [];
}

function findMacApps(d) {
	const found = [];
	for (const dir of ["/Applications", ...(d.home ? [path.posix.join(d.home, "Applications")] : [])]) {
		const bundle = path.posix.join(dir, `${ORIGINAL_PRODUCT_NAME}.app`);
		if (!isDir(d, bundle)) continue;
		const plist = path.posix.join(bundle, "Contents", "Info");
		const id = d.run("/usr/bin/defaults", ["read", plist, "CFBundleIdentifier"]);
		if (id.status !== 0 || id.stdout.trim() !== ORIGINAL_APP_ID) continue;
		const version = d.run("/usr/bin/defaults", ["read", plist, "CFBundleShortVersionString"]);
		const v = version.status === 0 ? version.stdout.trim() : "";
		found.push({ kind: "app", version: parseVersion(v) ? v : null, path: bundle });
	}
	return found;
}

function findDeb(d) {
	const r = d.run("dpkg-query", ["-W", "-f=${db:Status-Status}\\t${Version}", ORIGINAL_PACKAGE_NAME]);
	if (r.status !== 0) return [];
	const [status, version] = r.stdout.trim().split("\t");
	if (status !== "installed") return [];
	return [{ kind: "deb", version: parseVersion(version) ? version : null, path: `/opt/${ORIGINAL_PRODUCT_NAME}` }];
}

const APPIMAGE_NAME = /^LearnHarness-(\d+\.\d+\.\d+)[-.\w]*\.AppImage$/;

/**
 * AppImage files of the original. An AppImage has no install record, so this
 * looks where people keep them and where a launcher integration points. This
 * program's own AppImage has the same file name pattern: its version (above
 * the last shared fork build) and its own path keep it out.
 */
function findAppImages(d) {
	if (!d.home) return [];
	const p = path.posix;
	const found = new Map();
	const consider = (file, desktopFile) => {
		const m = APPIMAGE_NAME.exec(p.basename(file));
		if (!m) return;
		const kind = versionKind(m[1]);
		if (kind !== "upstream" && kind !== "fork") return;
		let real = file;
		try {
			real = d.fs.realpathSync(file);
		} catch {
			return; // gone, or a dangling launcher entry
		}
		if (d.ownAppImage && real === d.ownAppImage) return;
		const entry = found.get(real) ?? { kind: "appimage", version: m[1], path: real, desktopFiles: [] };
		if (desktopFile) entry.desktopFiles.push(desktopFile);
		found.set(real, entry);
	};
	for (const dir of ["Applications", "AppImages", "Downloads", "Desktop", ".local/bin", "bin", ""]) {
		const full = p.join(d.home, dir);
		let names = [];
		try {
			names = d.fs.readdirSync(full);
		} catch {
			continue;
		}
		for (const name of names) if (APPIMAGE_NAME.test(name)) consider(p.join(full, name), null);
	}
	const apps = p.join(d.env.XDG_DATA_HOME || p.join(d.home, ".local", "share"), "applications");
	let entries = [];
	try {
		entries = d.fs.readdirSync(apps);
	} catch {
		entries = [];
	}
	for (const name of entries) {
		if (!name.endsWith(".desktop")) continue;
		let text = "";
		try {
			text = d.fs.readFileSync(p.join(apps, name), "utf8");
		} catch {
			continue;
		}
		const exec = /^Exec=(?:"([^"]+\.AppImage)"|(\S+\.AppImage))/m.exec(text);
		if (exec) consider(exec[1] ?? exec[2], p.join(apps, name));
	}
	return [...found.values()];
}

/** Every installed copy of the original program on this machine. */
function findOriginalPrograms(d) {
	try {
		if (d.platform === "win32") return findNsis(d);
		if (d.platform === "darwin") return findMacApps(d);
		if (d.platform === "linux") return [...findDeb(d), ...findAppImages(d)];
	} catch {
		/* a broken lookup means "none found", never a failed start */
	}
	return [];
}

/**
 * Is the original an old build of this fork? Then the move and the removal
 * need no question (owner): the learner already runs this fork. The program's
 * version decides; without a program (an AppImage that updated itself in
 * place) the data folder's device identity does.
 */
function isOldForkBuild({ data, programs }) {
	const kinds = programs.map((p) => versionKind(p.version));
	if (kinds.length > 0) return kinds.every((k) => k === "fork");
	return data?.fork === true;
}

// ----------------------------------------------------------------- running

/**
 * Does an original program hold its userData folder open? Chromium keeps a
 * lock there: the symlink SingletonLock -> "<host>-<pid>" (Linux, macOS), or
 * the open file "lockfile" (Windows, which cannot be removed while held).
 */
function originalIsRunning(d, dataDir) {
	if (!dataDir) return false;
	const p = pathFor(d.platform);
	if (d.platform === "win32") {
		const lock = p.join(dataDir, "lockfile");
		if (!exists(d, lock)) return false;
		try {
			// A running Chromium holds the file without sharing; opening it for writing fails.
			d.fs.closeSync(d.fs.openSync(lock, "r+"));
			return false; // left by a crash
		} catch {
			return true;
		}
	}
	let target = "";
	try {
		target = d.fs.readlinkSync(p.join(dataDir, "SingletonLock"));
	} catch {
		return false;
	}
	const pid = Number(/-(\d+)$/.exec(target)?.[1]);
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		d.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === "EPERM"; // alive, another user's
	}
}

// ----------------------------------------------------------------- removal

/**
 * Remove one original program. The data folder stays: the NSIS uninstaller
 * deletes app data only with --delete-app-data, apt remove leaves the home
 * folder alone, and the others are plain files.
 * -> { ok: true } | { ok: false, reason }
 */
async function removeProgram(d, program) {
	try {
		if (program.kind === "nsis") {
			const r = d.run(program.uninstall.command, program.uninstall.args);
			if (r.status !== 0) return { ok: false, reason: `the uninstaller ended with status ${r.status}` };
			// The NSIS uninstaller copies itself to a temp folder and returns at once; give the copy time.
			for (let i = 0; i < 40; i++) {
				if (d.run("reg", ["query", program.key]).status !== 0) return { ok: true };
				await d.sleep(500);
			}
			return { ok: false, reason: "the uninstaller did not finish within 20 seconds" };
		}
		if (program.kind === "app") {
			await d.trash(program.path);
			return { ok: true };
		}
		if (program.kind === "deb") {
			// pkexec asks for the administrator password in the desktop's own dialog.
			let r = d.run("pkexec", ["apt-get", "remove", "-y", ORIGINAL_PACKAGE_NAME]);
			if (r.status !== 0 && r.status !== 126) r = d.run("pkexec", ["dpkg", "-r", ORIGINAL_PACKAGE_NAME]);
			if (r.status === 126) return { ok: false, reason: "the administrator password was not given" };
			return findDeb(d).length === 0 ? { ok: true } : { ok: false, reason: `the package manager ended with status ${r.status}` };
		}
		if (program.kind === "appimage") {
			await d.trash(program.path);
			for (const file of program.desktopFiles ?? []) {
				try {
					await d.trash(file);
				} catch {
					/* a stale launcher entry is harmless */
				}
			}
			return { ok: true };
		}
		return { ok: false, reason: `unknown kind ${program.kind}` };
	} catch (err) {
		return { ok: false, reason: String(err?.message ?? err) };
	}
}

module.exports = {
	ORIGINAL_PRODUCT_NAME,
	ORIGINAL_APP_ID,
	ORIGINAL_PACKAGE_NAME,
	ORIGINAL_NSIS_GUID,
	LAST_SHARED_FORK_VERSION,
	versionKind,
	originalUserDataDir,
	findOriginalData,
	findOriginalPrograms,
	isOldForkBuild,
	originalIsRunning,
	removeProgram,
	parseRegValues,
	parseCommandLine,
};
