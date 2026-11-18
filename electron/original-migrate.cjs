"use strict";
/**
 * Move the original install's data into this program's userData folder
 * (owner, 2026-11-18; docs/adr/0008, docs/original-install-migration.md).
 *
 * A COPY: the original's folder is only read, so the original program keeps
 * working until the learner removes it, and after. Runs in the main process
 * before the server starts; the server's own start-up migrations
 * (src/server/stores.ts) then bring the copy to this build's format.
 *
 *   1. preflight   refuse data that a NEWER LearnHarness wrote, before any write
 *   2. copy        into <userData>/.original-import.partial (same file system)
 *   3. swap        whatever this program wrote so far goes to
 *                  <userData>/before-original-import-<stamp>/, the copy takes its place
 *
 * A crash before step 3 leaves this program's own files as they were; the
 * partial folder is removed at the next attempt.
 */

const fs = require("node:fs");
const path = require("node:path");

// The newest record formats this build reads. tests/original-migrate.test.ts
// keeps them equal to CURRENT_CHAT_VERSION, CURRENT_GRAPH_FORMAT_VERSION and
// CURRENT_SETTINGS_VERSION in src/core.
const SUPPORTED = { chat: 2, graph: 2, settings: 1 };

const PARTIAL = ".original-import.partial";
const STATE_FILE = "original-install.json";

/** Folders and files of the original's userData that hold the learner's data. Everything else
 * there is Chromium's (caches, cookies, its lock) or this machine's logs. */
const DIRECTORIES = ["data", "local"];
const isCredentialFile = (name) => name === "auth.json" || /^[a-z0-9-]+-credentials\.json$/.test(name);
/** safeStorage output. Windows encrypts it for the user (DPAPI), so it still opens under the new
 * app name. Linux and macOS key it to the app name in the keyring: useless here, and the vault
 * asks for a new sign-in. */
const VAULT_SECRETS = "vault-secrets.bin";

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function versionOf(file) {
	const v = readJson(file)?.version;
	return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/**
 * Can this build read the original's data?
 * -> { ok: true, sessions } | { ok: false, newer: [{ what, found, supported }] }
 */
function preflight(from) {
	const newer = [];
	const data = path.join(from, "data");
	const graph = versionOf(path.join(data, "graph", "format.json"));
	if (graph !== null && graph > SUPPORTED.graph) newer.push({ what: "graph", found: graph, supported: SUPPORTED.graph });
	for (const file of [path.join(from, "local", "settings.json"), path.join(data, "settings.json")]) {
		const v = versionOf(file);
		if (v !== null && v > SUPPORTED.settings) {
			newer.push({ what: "settings", found: v, supported: SUPPORTED.settings });
			break;
		}
	}
	let sessions = 0;
	let newestChat = 0;
	let names = [];
	try {
		names = fs.readdirSync(path.join(data, "chats"));
	} catch {
		names = [];
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		sessions++;
		const v = versionOf(path.join(data, "chats", name));
		if (v !== null && v > newestChat) newestChat = v;
	}
	if (newestChat > SUPPORTED.chat) newer.push({ what: "sessions", found: newestChat, supported: SUPPORTED.chat });
	return newer.length > 0 ? { ok: false, newer } : { ok: true, sessions };
}

/** Has the learner already worked in this program? Then nothing is copied over it. */
function hasOwnSessions(userData) {
	try {
		return fs.readdirSync(path.join(userData, "data", "chats")).some((name) => name.endsWith(".json"));
	} catch {
		return false;
	}
}

/** What a copy would take from `from`: names relative to the userData folder. */
function itemsToCopy(from, platform) {
	const items = [];
	let names = [];
	try {
		names = fs.readdirSync(from);
	} catch {
		return items;
	}
	for (const name of DIRECTORIES) if (names.includes(name) && fs.statSync(path.join(from, name)).isDirectory()) items.push(name);
	for (const name of names.sort()) if (isCredentialFile(name)) items.push(name);
	if (platform === "win32" && names.includes(VAULT_SECRETS)) items.push(VAULT_SECRETS);
	return items;
}

function stamp(now) {
	return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * Copy the original's data into `to`.
 * -> { items, setAside: string | null, vaultSignInNeeded: boolean }
 * Throws on a failed copy; `to` is then as it was (a partial folder aside).
 */
function copyOriginalData({ from, to, platform, now = new Date() }) {
	const items = itemsToCopy(from, platform);
	const partial = path.join(to, PARTIAL);
	fs.rmSync(partial, { recursive: true, force: true });
	fs.mkdirSync(partial, { recursive: true });
	for (const item of items) {
		fs.cpSync(path.join(from, item), path.join(partial, item), {
			recursive: true,
			errorOnExist: true,
			preserveTimestamps: true,
			verbatimSymlinks: true,
			// A symlink in a data folder is not the app's; copying one could pull in anything.
			filter: (source) => !fs.lstatSync(source).isSymbolicLink(),
		});
	}
	// Swap. Renames inside one folder: each is atomic, and nothing is deleted.
	let setAside = null;
	for (const item of items) {
		const target = path.join(to, item);
		if (fs.existsSync(target)) {
			setAside ??= path.join(to, `before-original-import-${stamp(now)}`);
			fs.mkdirSync(setAside, { recursive: true });
			fs.renameSync(target, path.join(setAside, item));
		}
		fs.renameSync(path.join(partial, item), target);
	}
	fs.rmSync(partial, { recursive: true, force: true });
	const hadVaultSecrets = fs.existsSync(path.join(from, VAULT_SECRETS));
	return { items, setAside, vaultSignInNeeded: hadVaultSecrets && platform !== "win32" };
}

/** What this program decided and did about the original: <userData>/original-install.json. */
function readState(userData) {
	const state = readJson(path.join(userData, STATE_FILE));
	return state && typeof state === "object" && !Array.isArray(state) ? state : {};
}

function writeState(userData, state) {
	fs.mkdirSync(userData, { recursive: true });
	const file = path.join(userData, STATE_FILE);
	const temp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(temp, JSON.stringify(state, null, "\t") + "\n");
	fs.renameSync(temp, file);
}

module.exports = { SUPPORTED, PARTIAL, STATE_FILE, preflight, hasOwnSessions, itemsToCopy, copyOriginalData, readState, writeState };
