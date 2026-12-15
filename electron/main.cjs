/**
 * LearnHarness — the Electron shell (wrapper milestone, 2026-09-17).
 *
 * What this process is and is not:
 *   IS:  a thin launcher + security guard around the app's real server —
 *        `next build`'s standalone server.js (Next 16), spawned as a child
 *        on 127.0.0.1 with the BYOK auth file and the LH_DATA_DIR seam.
 *   NOT: a host for any app logic. Everything — teacher turns, extraction,
 *        the graph — runs in the Next server, unchanged.
 *
 * Pattern (fact-checked 2026-09-17 against current Electron 44 / Next 16
 * docs — see .memory release-strategy + electron-wrapper notes):
 *   - spawn via process.execPath + ELECTRON_RUN_AS_NODE=1 (Electron's
 *     bundled Node 24; the runAsNode fuse must stay enabled);
 *   - the server dir ships UNPACKED via extraResources (asar archives are
 *     read-only and native .node/dylib can't dlopen from one);
 *   - all mutable state under userData (never inside the .app bundle —
 *     translocated apps are read-only);
 *   - keys ride the child's ENV, never argv; auth.json (BYOK) is a flat
 *     {VAR: value} JSON map, plaintext, mode 0600 — server-managed since
 *     the auth-keys wave (2026-09-19): the child reads/writes it DIRECTLY
 *     (LH_AUTH_FILE below) and reflects values into its own env. The old
 *     spawn-time env injection retired with that wave — a copy made here
 *     would shadow every settings-page key change until restart.
 */

const { app, BrowserWindow, Menu, ipcMain, nativeTheme, safeStorage, session, shell, dialog, screen } = require("electron");
const { expandAppWindow } = require("./window-expansion.cjs");
const { pickAttachmentPath } = require("./attachment-picker.cjs");
const { attachContextMenu } = require("./context-menu.cjs");
const { createChatGPT, fileStore } = require("./chatgpt.cjs");
const { attachChatGPTChild, trustedSender, chatGPTControl } = require("./chatgpt-ipc.cjs");
const { createSubscriptions, loadSubscriptionSDK } = require("./subscriptions.cjs");
const { attachSubscriptionChild, subscriptionControl } = require("./subscription-ipc.cjs");
const { flushVault } = require("./vault-flush.cjs");
const { createKeyStorageService, attachKeyStorageChild } = require("./keystorage-main.cjs");
const { changelogUrlFor, fetchChanges } = require("./changelog.cjs");
const { findSuccessor, startSuccessor } = require("./identity-handover.cjs");
const { verifySignature, verifyUpdate } = require("./update-signature.cjs");
const originalInstall = require("./original-install.cjs");
const { runOriginalFlow } = require("./original-flow.cjs");
const { passkeyHost, createPasskeyCeremony, attachPasskeyChild } = require("./passkey-window.cjs");
const { desktopAPIHeaders } = require("./desktop-api.cjs");
const { repointDesktopEntries } = require("./desktop-entry.cjs");
const { registerUIPreferences } = require("./ui-preferences.cjs");
const { openWebSubscriptionBrowser } = require("./web-subscription-browser.cjs");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

// Mirrors SIDEBAR_AUTOCLOSE in components/sidebar.tsx — keep in sync (the
// renderer owns the number; this is the IPC widen target).
const SIDEBAR_AUTOCLOSE = 928;

const PRODUCT_NAME = "LearnHarness Vault";

// Build-time settings (electron-builder -c.extraMetadata.learnharnessBuild.*), for test builds:
//   vaultUrl    the vault server, used when LH_VAULT_URL is not set in the environment
//   updateFeed  an electron-updater "generic" feed (a URL holding latest-linux.yml etc.) instead of
//               the GitHub releases in electron-builder.yml, e.g. vault builds updating from the vault
//               host; LH_UPDATE_FEED still overrides it
//   autoUpdate  false turns updates off for this build
// A normal release sets none of them.
const BUILD = (() => {
	try {
		const b = require("../package.json").learnharnessBuild;
		return b && typeof b === "object" ? b : {};
	} catch {
		return {};
	}
})();
if (!process.env.LH_VAULT_URL && typeof BUILD.vaultUrl === "string" && BUILD.vaultUrl) process.env.LH_VAULT_URL = BUILD.vaultUrl;

// APP NAME → userData (owner, 2026-10-10; own identity 2026-11-18): the
// Application Support dir is exactly "LearnHarness Vault" in dev AND packaged. Packaged Electron would
// otherwise derive it from package.json "name" (now lowercase
// "learnharness"), and productName metadata alone doesn't reach app.name.
// Must run before the LH_DEV_URL suffix below — dev becomes
// "LearnHarness Vault-dev".
app.setName(PRODUCT_NAME);
const AUTH_FILE = () => path.join(app.getPath("userData"), "auth.json");
const DATA_DIR = () => path.join(app.getPath("userData"), "data");
/** Device-local records (multi-device, ADR 0002): settings, layout, debug,
 * the device identity — beside the synced data folder, never inside it. */
const LOCAL_DIR = () => path.join(app.getPath("userData"), "local");

// Resolve the saved palette before window creation; renderer reports keep
// it current after live saves. This helper needs no compiled server bundle.
const { normalizeAppearance, themeSourceFor, systemVariant, serverDataDir, serverLocalDir, readAppearance, chromeColors } = require("./appearance-chrome.cjs");
let appearance = normalizeAppearance(null);

function applyChrome(win) {
	if (win.isDestroyed()) return;
	const colors = chromeColors(appearance);
	win.setBackgroundColor(colors.color);
	if (process.platform !== "darwin") win.setTitleBarOverlay(colors);
}

/** The packaged standalone server (extraResources → Resources/server).
 *  In dev LH_DEV_URL short-circuits everything: no spawn, no packaging —
 *  the window points at the running `next dev` server (full HMR). */
function serverEntry() {
	// extraResources ships the whole .next payload under server/standalone/
	// (copied from .next with an explicit filter — see electron-builder.yml).
	return path.join(process.resourcesPath, "server", "standalone", "server.js");
}

// ─── Single instance: two instances would fight over the data dir ─────────
// ─── Browser-service helper (Wave E stage 3, owner 2026-10-10) ────────
// The render engines for agent jobs: PDFs and SVGs rasterize natively
// (pdfjs+Skia, resvg — no browser); DEMOS execute JS and need one. The
// app's own Chromium serves that via this helper — the server spawns
//   <this binary> --browser-service
// and connects over CDP (system Chrome stays the fallback). Handshake:
// the helper prints "BROWSER_SERVICE_CDP <port>" on stdout once the CDP
// endpoint listens. Lifetime: parent IPC disconnect/death = quit.
// MUST run before the single-instance lock — a helper is a second
// instance of this very binary, and before the LH_DEV_URL redirect — the
// helper owns no user data at all.
if (process.argv.includes("--browser-service")) {
	const { waitForBrowserService } = require("./browser-service-readiness.cjs");
	// Own the helper's entire startup lifetime, including the readiness wait.
	const lifetime = new AbortController();
	const parentClosed = () => {
		lifetime.abort(new Error("browser-service parent IPC disconnected"));
		app.quit();
	};
	(async () => {
		try {
			// Full Windows Electron replaces stdin with synthetic EOF. Use the
			// real Node IPC channel, and refuse to start an unowned helper.
			if (!process.channel || !process.connected) throw new Error("browser-service requires connected parent IPC");
			process.once("disconnect", parentClosed);
			app.dock?.hide();
			const port = await freePort();
			// Must land before app-ready for Chromium to pick it up.
			app.commandLine.appendSwitch("remote-debugging-port", String(port));
			await app.whenReady();
			// A hidden window keeps the app lifecycle ordinary on every
			// platform (no window-all-closed handler is installed here).
			const win = new BrowserWindow({ show: false });
			await win.loadURL("about:blank");
			// Window load is not a DevTools HTTP readiness barrier. Confirm the
			// endpoint before both production and smoke clients see the handshake.
			await waitForBrowserService(port, { signal: lifetime.signal });
			if (!lifetime.signal.aborted) console.log(`BROWSER_SERVICE_CDP ${port}`);
		} catch (err) {
			if (lifetime.signal.aborted) return; // Parent disconnect is normal.
			console.error("browser-service failed:", err);
			app.exit(1);
		}
	})();
} else {
	// Dev shell (LH_DEV_URL) runs BESIDE the packaged app, not instead of it:
	// its own userData so (a) the single-instance lock — checked below — doesn't
	// silently kill it, and (b) it never reads/writes the real app's
	// localStorage, auth.json, or logs. Must run before the lock check.
	if (process.env.LH_DEV_URL) {
		app.setPath("userData", `${app.getPath("userData")}-dev`);
	}

	// The whole normal boot — lock included — lives in this else: a helper is
	// a SECOND instance of this very binary on purpose (the running app owns
	// the lock), so it must never reach this check.
	if (handOverToSuccessor()) {
		app.quit();
	} else if (!app.requestSingleInstanceLock()) {
		app.quit();
	} else {
		app.on("second-instance", () => {
			const win = BrowserWindow.getAllWindows()[0];
			if (win) {
				if (win.isMinimized()) win.restore();
				win.focus();
			}
		});
		main();
	}
}

/** The successor install ("LearnHarness Vault", electron/identity-handover.cjs) is on this machine:
 * start it instead of this build. Packaged builds only; false on any failure, so this build boots.
 * A function declaration: it runs from the boot branch above, before this line is reached. */
function handOverToSuccessor() {
	try {
		if (!app.isPackaged || process.env.LH_DEV_URL) return false;
		const successor = findSuccessor({
			platform: process.platform,
			env: process.env,
			home: require("node:os").homedir(),
			execPath: process.execPath,
			exists: fs.existsSync,
		});
		if (!successor) return false;
		const started = startSuccessor(successor, { spawn, env: process.env });
		// log() appends to userData/logs; its own state is initialised later, so write to stdout only.
		console.log(`[electron] handover: successor install at ${successor.file} ${started ? "started, this build quits" : "did not start, this build continues"}`);
		return started;
	} catch {
		return false;
	}
}

// ── The original install (docs/adr/0008, docs/original-install-migration.md) ──
// This program installs beside "LearnHarness" (upstream, or a fork build up
// to 0.6.2104). At start it offers to copy that install's data and to remove
// its program; Settings → General keeps both actions available afterwards.

/** Outside effects for electron/original-install.cjs. */
function originalDeps() {
	let ownAppImage = null;
	try {
		if (process.env.APPIMAGE) ownAppImage = fs.realpathSync(process.env.APPIMAGE);
	} catch {
		ownAppImage = null;
	}
	return {
		platform: process.platform,
		env: process.env,
		home: require("node:os").homedir(),
		fs,
		ownAppImage,
		kill: (pid, signal) => process.kill(pid, signal),
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		trash: (file) => shell.trashItem(file),
		// Synchronous on purpose: these run before the window exists, or behind a modal dialog.
		// Ten minutes: pkexec waits for the administrator password.
		run: (command, args) => {
			try {
				const r = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 10 * 60 * 1000 });
				return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
			} catch {
				return { status: null, stdout: "" };
			}
		},
	};
}

const ORIGINAL_NAME = "the original LearnHarness";

/** The flow's questions as native dialogs: electron/original-flow.cjs asks, the wording is here. */
async function askAboutOriginal(question, details) {
	const box = async (options, ids) => ids[(await dialog.showMessageBox({ noLink: true, title: PRODUCT_NAME, ...options })).response];
	const programList = (programs) => programs.map((p) => `• ${p.path}`).join("\n");
	switch (question) {
		case "copy":
			return box({
				type: "question",
				message: `Copy your data from LearnHarness${details.version ? ` ${details.version}` : ""}?`,
				detail:
					`${PRODUCT_NAME} found the data of ${ORIGINAL_NAME} on this computer` +
					`${details.sessions > 0 ? ` (${details.sessions} ${details.sessions === 1 ? "session" : "sessions"})` : ""}:\n${details.dir}\n\n` +
					`It copies your sessions, knowledge graph, settings and provider keys. The original folder stays unchanged, and ${ORIGINAL_NAME} keeps working.\n\n` +
					`"Not now" asks again at the next start, as long as you have no sessions here.`,
				buttons: ["Copy", "Not now", "Never ask"],
				defaultId: 0,
				cancelId: 1,
			}, ["copy", "later", "never"]);
		case "running":
			return box({
				type: "warning",
				message: "Close the original LearnHarness first",
				detail: `It is still running and has its data folder open:\n${details.dir}\n\nClose it, then choose "Try again".`,
				buttons: ["Try again", "Not now"],
				defaultId: 0,
				cancelId: 1,
			}, ["retry", "later"]);
		case "newer":
			await box({
				type: "info",
				message: "The original data is from a newer LearnHarness",
				detail:
					`This version of ${PRODUCT_NAME} cannot read it yet (${details.newer.map((n) => `${n.what}: format ${n.found}, this version reads up to ${n.supported}`).join("; ")}).\n\n` +
					`Nothing was copied or changed. Update ${PRODUCT_NAME}; it offers the copy again at the next start.\n\n${details.dir}`,
				buttons: ["OK"],
			}, ["ok"]);
			return "ok";
		case "copy-failed":
			await box({
				type: "error",
				message: "The data could not be copied",
				detail: `${details.reason}\n\nThe original folder is unchanged:\n${details.dir}\n\n${PRODUCT_NAME} offers the copy again at the next start.`,
				buttons: ["OK"],
			}, ["ok"]);
			return "ok";
		case "vault-sign-in":
			await box({
				type: "info",
				message: "Sign in to your vault again",
				detail: `Your data is here. The saved vault sign-in is tied to the old app name in this computer's keyring and could not come along: sign in once more under Settings → Vault.`,
				buttons: ["OK"],
			}, ["ok"]);
			return "ok";
		case "remove":
			return box({
				type: "question",
				message: `Remove the original LearnHarness${details.version ? ` ${details.version}` : ""} program?`,
				detail:
					`${programList(details.programs)}\n\n` +
					(details.dir ? `Only the program is removed. Its data folder stays where it is:\n${details.dir}\n\n` : "") +
					`"Keep" leaves both programs installed. You can remove it later under Settings → General.` +
					(details.programs.some((p) => p.kind === "deb") ? "\n\nYour system asks for the administrator password." : ""),
				buttons: ["Remove", "Keep"],
				defaultId: 1,
				cancelId: 1,
			}, ["remove", "keep"]);
		case "remove-failed":
			await box({
				type: "warning",
				message: "The original LearnHarness could not be removed",
				detail:
					`${details.failed.map((f) => `• ${f.program.path}\n  ${f.reason}`).join("\n")}\n\n` +
					`Remove it with your system's own tools, or try again under Settings → General. Your data is not affected.`,
				buttons: ["OK"],
			}, ["ok"]);
			return "ok";
		default:
			return "later";
	}
}

/** Before the server starts: the copy must be in place when the stores open. Packaged builds only. */
async function offerOriginalInstall() {
	if (!app.isPackaged || process.env.LH_DEV_URL || process.env.LH_NO_ORIGINAL_IMPORT === "1") return;
	try {
		const result = await runOriginalFlow({ d: originalDeps(), userData: app.getPath("userData"), ask: askAboutOriginal, log });
		if (result.data !== "none" || result.program !== "none") log(`original install: data ${result.data}, program ${result.program}`);
	} catch (err) {
		log(`original install: ${err?.stack ?? err}`);
	}
}

/** What Settings → General shows: the original's data folder and programs, as they are now. */
function originalStatus() {
	const d = originalDeps();
	const dataDir = originalInstall.originalUserDataDir(d);
	let hasData = false;
	try {
		hasData = !!dataDir && fs.statSync(dataDir).isDirectory();
	} catch {
		hasData = false;
	}
	const programs = originalInstall.findOriginalPrograms(d);
	return { dataDir: hasData ? dataDir : null, programs: programs.map((p) => ({ kind: p.kind, version: p.version, path: p.path })) };
}

/** Settings → General, "Remove program": the same question and removal as at start. */
async function removeOriginalFromSettings() {
	const d = originalDeps();
	const programs = originalInstall.findOriginalPrograms(d);
	if (programs.length === 0) return { ...originalStatus(), outcome: "none" };
	const dataDir = originalStatus().dataDir;
	if (originalInstall.originalIsRunning(d, dataDir)) {
		await askAboutOriginal("running", { dir: dataDir });
		return { ...originalStatus(), outcome: "running" };
	}
	const version = programs.find((p) => p.version)?.version ?? null;
	if ((await askAboutOriginal("remove", { programs, dir: dataDir, version })) !== "remove") return { ...originalStatus(), outcome: "kept" };
	const failed = [];
	for (const program of programs) {
		const r = await originalInstall.removeProgram(d, program);
		log(`original install: remove ${program.kind} ${program.path}: ${r.ok ? "done" : r.reason}`);
		if (!r.ok) failed.push({ program, reason: r.reason });
	}
	if (failed.length > 0) await askAboutOriginal("remove-failed", { failed });
	return { ...originalStatus(), outcome: failed.length > 0 ? "failed" : "removed" };
}

/** Settings → General, "Delete old data": the original's whole userData folder goes to the trash. */
async function deleteOriginalDataFromSettings() {
	const d = originalDeps();
	const { dataDir, programs } = originalStatus();
	if (!dataDir) return { ...originalStatus(), outcome: "none" };
	if (originalInstall.originalIsRunning(d, dataDir)) {
		await askAboutOriginal("running", { dir: dataDir });
		return { ...originalStatus(), outcome: "running" };
	}
	const { response } = await dialog.showMessageBox({
		noLink: true,
		title: PRODUCT_NAME,
		type: "warning",
		message: "Move the original LearnHarness data to the trash?",
		detail:
			`${dataDir}\n\nThis is the data folder of ${ORIGINAL_NAME}: its sessions, knowledge graph, settings and provider keys. ` +
			`${PRODUCT_NAME} has its own copy and does not need it.` +
			(programs.length > 0 ? `\n\nThe original program is still installed. It starts empty after this.` : ""),
		buttons: ["Move to trash", "Cancel"],
		defaultId: 1,
		cancelId: 1,
	});
	if (response !== 0) return { ...originalStatus(), outcome: "kept" };
	try {
		await shell.trashItem(dataDir);
		log(`original install: data folder ${dataDir} moved to the trash`);
		return { ...originalStatus(), outcome: "removed" };
	} catch (err) {
		log(`original install: could not trash ${dataDir} (${err?.message ?? err})`);
		return { ...originalStatus(), outcome: "failed" };
	}
}

let serverProcess = null;
let chatgpt = null;
let chatgptChild = null;
let subscriptions = null;
let subscriptionChild = null;
// The vault's key storage (safeStorage). Server-child IPC only: no channel in
// preload.cjs, no ipcMain.handle — the renderer never reaches the vault secrets.
let keyStorage = null;
let keyStorageChild = null;
// The vault's passkey ceremony window (lh:passkey). Same rule: the server child asks over its IPC
// channel, the window answers it; the UI renderer never sees a request or a PRF output.
let passkeys = null;
let passkeyChild = null;
// Per-launch request capability, never OAuth tokens and never renderer state.
let desktopAPISecret = null;
// The packaged server child's port; null in dev mode (external server).
let serverPort = null;
// The vault had its chance to upload before this quit (vault-flush.cjs).
let vaultFlushed = false;
let reopenWindow = null;
const trustedAppWindows = new Set();

// A GUI shell must never die to a stray exception (EPIPE dialogs, a race
// in an event handler): the window + child server are the product, and
// anything main-side is recoverable by logging it. Log-and-continue.
process.on("uncaughtException", (err) => {
	try {
		log(`uncaught: ${err?.stack ?? err}`);
	} catch {
		/* nothing left to write to */
	}
});

/** A free TCP port (listen(0) → the kernel assigns one). The close→spawn
 *  race is theoretical; localhost ports are rarely contended, and a failed
 *  spawn surfaces in the health check with the child's stderr in the log. */
function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

/** BYOK keys: auth.json in userData, flat {VAR: value} map, 0600 —
 *  SERVER-MANAGED since the auth-keys wave (2026-09-19). This shell no
 *  longer reads or injects it: the child gets LH_AUTH_FILE below and does
 *  its own read/reflect/write, so a key saved in the settings page takes
 *  effect on the next model call — no restart. Real environment variables
 *  still win over the file inside the child (its documented rule). */

// A broken stdout pipe reports EPIPE asynchronously, as an 'error' event —
// the try/catch in log() never sees it. Unlistened, it became an
// uncaughtException whose handler logged to stdout again: a self-feeding
// loop that pinned the main thread and grew main.log to 29 GB (2026-10-24).
// The first stream error marks stdout dead; log() then writes the file only.
let stdoutDead = false;
for (const stream of [process.stdout, process.stderr]) {
	stream?.on?.("error", () => {
		stdoutDead = true;
	});
}

function log(line) {
	const stamp = new Date().toISOString();
	// The stdout write is guarded (EPIPE hardening, 2026-10-10): a packaged
	// app launched with a consumer-owned pipe (a launcher that exits, a
	// piped run) must not die on its next log line when the pipe breaks.
	// The file below stays the durable channel.
	if (!stdoutDead) {
		try {
			console.log(`[lh ${stamp}] ${line}`);
		} catch {
			/* stdout gone — userData/logs/main.log still carries it */
		}
	}
	// Belt and braces: also append to userData/logs so a misbehaving child
	// can be diagnosed after the window is gone. Best effort only.
	try {
		const dir = path.join(app.getPath("userData"), "logs");
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(dir, "main.log"), `[${stamp}] ${line}\n`);
	} catch {
		/* best effort */
	}
}

function startServer(port) {
	serverPort = port;
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			// Only the macOS backend needs this: Next's native title setter
			// otherwise checks this Node-mode process in as a foreground app.
			process.platform === "darwin"
				? ["--require", path.join(process.resourcesPath, "server-title-guard.cjs"), serverEntry()]
				: [serverEntry()],
			{
				cwd: path.dirname(serverEntry()),
				env: {
					...process.env,
					ELECTRON_RUN_AS_NODE: "1",
					NODE_ENV: "production",
					PORT: String(port),
					HOSTNAME: "127.0.0.1", // the server defaults to 0.0.0.0 — never
					LH_DATA_DIR: DATA_DIR(),
					LH_LOCAL_DIR: LOCAL_DIR(),
					// The auth/keys store — the child reads AND writes this file itself
					// (no env injection anymore: a spawn-time copy would shadow every
					// settings-page key change until restart; env wins over file).
					LH_AUTH_FILE: AUTH_FILE(),
					LH_DESKTOP_SERVER: "1",
					LH_DESKTOP_API_SECRET: desktopAPISecret,
				},
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		serverProcess = child;
		chatgptChild = attachChatGPTChild(child, chatgpt);
		subscriptionChild = attachSubscriptionChild(child, subscriptions);
		keyStorageChild = keyStorage ? attachKeyStorageChild(child, keyStorage) : null;
		passkeyChild = passkeys ? attachPasskeyChild(child, passkeys) : null;
		const fwd = (buf) => buf.toString().trimEnd().split("\n").forEach((l) => l && log(`server: ${l}`));
		child.stdout.on("data", fwd);
		child.stderr.on("data", fwd);
		child.on("exit", (code, signal) => {
			log(`server exited (code=${code} signal=${signal})`);
			serverProcess = null;
			chatgptChild?.dispose();
			chatgptChild = null;
			subscriptionChild?.dispose();
			subscriptionChild = null;
			keyStorageChild?.dispose();
			keyStorageChild = null;
			passkeyChild?.dispose();
			passkeyChild = null;
			chatgpt?.close();
			subscriptions?.close();
		});
		resolve(child);
	});
}

/** No "ready" event exists — poll until the server answers (docs-confirmed). */
function waitUntilUp(url, tries = 150) {
	return new Promise((resolve, reject) => {
		const attempt = (n) => {
			const req = http.get(url, (res) => {
				res.resume();
				resolve(res.statusCode !== undefined);
			});
			req.on("error", () => {
				if (n <= 0) reject(new Error(`server never answered on ${url}`));
				else setTimeout(() => attempt(n - 1), 200);
			});
		};
		attempt(tries);
	});
}

function killServer() {
	chatgpt?.close();
	subscriptions?.close();
	if (!serverProcess) return;
	const child = serverProcess;
	serverProcess = null;
	child.kill("SIGTERM");
	setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}, 3000);
}

/** Links leaving the app window may open only in a browser or mail client:
 *  the same schemes chat markdown makes clickable. Other schemes (smb:,
 *  file:, search-ms:, any app's custom handler) are dropped, and only the
 *  scheme is logged. */
const EXTERNAL_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);
function openExternalLink(target) {
	let scheme = "unparseable";
	try {
		scheme = new URL(target).protocol;
	} catch { /* logged below */ }
	if (EXTERNAL_LINK_SCHEMES.has(scheme)) {
		void shell.openExternal(target);
		return;
	}
	log(`external link blocked (scheme ${scheme.slice(0, 40)})`);
}

/** Security posture (all defaults asserted explicitly; the guards are the
 *  checklist's own recommendations for localhost-app shells):
 *  - deny-by-default permission handler allowing only our loopback origin
 *    (groundwork for the mic/STT milestone — Electron auto-approves by
 *    default, we do not);
 *  - will-navigate pinned to the app origin; window.open always denied —
 *    external links go to the real browser via shell.openExternal, for
 *    http, https and mailto only (openExternalLink). */
function createWindow(url, beforeLoad) {
	const win = new BrowserWindow({
		width: 1440,
		height: 900,
		title: PRODUCT_NAME,
		// Merged chrome (owner, 2026-09-17): the system title bar is gone;
		// the app's own 60px header bands ARE the title bar. The traffic
		// lights float over the sidebar's LH wordmark band, vertically
		// Aligned to the PHASE PILL's drawn box, not the band's geometric
		// center (owner ask, 2026-09-17): macOS centers each 12px circle at
		// y+6.75, and the pill box center measures 29.25 in the running app
		// (band 0–59.5, pill box 19–39.5) — y 22.5 lands the circles at
		// 29.25, exactly on the pill. Wordmark gutter: components/sidebar.tsx.
		// Dragging comes from the renderer's .lh-drag bands (app/globals.css).
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 22.5 } }
			: {
				titleBarStyle: "hidden",
				// Native min/max/close on the right, at the OS's compact default
				// height. Do not force the zoom-invariant native overlay to match
				// the renderer's 60 CSS px bar: zooming out would cover its border.
				// The renderer reserves the actual width via env(titlebar-area-*).
				titleBarOverlay: chromeColors(appearance),
				// Keep the custom bar alone; Alt reveals the native menu.
				autoHideMenuBar: true,
			}),
		webPreferences: {
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			...(process.env.LH_DEV_URL ? { additionalArguments: ["--lh-web-subscriptions"] } : {}),
			preload: path.join(__dirname, "preload.cjs"),
		},
		// Live-resize + first-paint flash (owner, 2026-09-17): during a resize
		// the native window surface changes size before Chromium's compositor
		// has a frame at the new size, and the gap shows the window's NATIVE
		// background — Electron's default is white, glaring on a dark app.
		// The app's background for the rendered mode fills the lag instead
		// (chromeColors). `show: false` + ready-to-show is the same treatment
		// for first paint: the window appears only once the page has
		// actually rendered.
		backgroundColor: chromeColors(appearance).color,
		show: false,
		// Narrow-window behavior (owner, 2026-09-17): 640px is the floor —
		// below it even a wrapped chrome row gets cramped and the chat header
		// (lights gutter 92 + toggle + title) runs out of room. The sidebar
		// auto-closes below 928 = 640 + 288 (sidebar) in the renderer
		// (components/sidebar.tsx, SIDEBAR_AUTOCLOSE); its "lh:expand-window"
		// IPC widens the window back to that threshold.
		minWidth: 640,
		minHeight: 600,
	});

	trustedAppWindows.add(win);
	win.once("closed", () => trustedAppWindows.delete(win));
	const allowedOrigin = () => new URL(url).origin;
	// Deny-by-default; the ONLY grants are media (mic/STT groundwork) and
	// clipboard-sanitized-write — the copy affordances in the transcript
	// (md-blocks copy corners) call navigator.clipboard.writeText(), which
	// Chromium only honors with that permission (chrome-melt tweaks wave,
	// 2026-09-19; before this grant every copy silently rejected). Still
	// loopback-origin only — Electron's default is auto-approve-everything,
	// and we do not ship that.
	// "local-fonts": the appearance section's reading-font picker (2026-09-26).
	const allowedPermissions = new Set(["media", "clipboard-sanitized-write", "local-fonts"]);
	const fromOwnOrigin = (origin, permission) =>
		origin === allowedOrigin() && allowedPermissions.has(permission);
	session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
		const requestOrigin = details.requestingUrl ? new URL(details.requestingUrl).origin : null;
		callback(fromOwnOrigin(requestOrigin, permission));
	});
	session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => {
		return fromOwnOrigin(origin, permission);
	});

	win.webContents.on("will-navigate", (event, target) => {
		if (new URL(target).origin !== allowedOrigin()) {
			event.preventDefault();
			openExternalLink(target);
		}
	});
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		openExternalLink(target);
		return { action: "deny" };
	});
	attachContextMenu(win, { Menu });

	beforeLoad?.(win);
	void win.loadURL(url);
	// Zoom truth reaches the renderer for EVERY load (reload, nav): the
	// renderer's --lh-zoom must never go stale. The fallback catcher below
	// covers ⌘= / layout variants the menu's ⌘Plus may not claim — menu-
	// claimed keys never reach before-input-event, so exactly one of the
	// two applies any given zoom keypress.
	win.webContents.on("did-finish-load", () => {
		win.webContents.send("lh:zoom", win.webContents.getZoomFactor());
	});
	win.webContents.on("before-input-event", (event, input) => {
		if (input.type !== "keyDown" || !(input.meta || input.control)) return;
		if (input.key === "=" || input.key === "+") zoomStep(win, +1);
		else if (input.key === "-") zoomStep(win, -1);
		else if (input.key === "0") applyZoom(win, 1);
		else return;
		event.preventDefault();
	});

	win.once("ready-to-show", () => win.show());
	return win;
}

/* ── Zoom (owner round 7, 2026-10-05): ⌘±/⌘0 as an OWNED ladder ──────────
 * The stock zoomIn/zoomOut roles change zoomLevel silently — the renderer
 * never learns the factor, and the native traffic lights (physical-fixed,
 * hiddenInset) drift out of relation to the scaled chrome: the graph
 * button rides away from them zoomed in, content slides under them
 * zoomed out. Here zoom is explicit: a factor ladder, applied through
 * setZoomFactor, and broadcast to the renderer ("lh:zoom" — it publishes
 * --lh-zoom so gutter lengths can divide by it and stay PHYSICAL-
 * constant). The traffic lights themselves stay at their construction
 * position ({x:16, y:22.5} — Electron 44 has NO runtime setter, only
 * the BrowserWindow option), which is HIG-correct anyway: native lights
 * hug the window corner while the web chrome compensates around them.
 * Vertical note: at large factors the taller bands' content centers
 * drift below the fixed lights — accepted (the alternative, moving the
 * lights, is impossible without rebuilding the window). */
const ZOOM_LADDER = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/* ── Auto-update (Wave C, owner 2026-10-10: silent download + restart ─────
 * banner; checks at startup + every 24h) ─────────────────────────────────
 *
 * Feed: GitHub Releases (electron-builder.yml publish → app-update.yml,
 * baked + signed into the bundle). macOS needs the app signed (it is —
 * Developer ID) and updates ride the zip target (Squirrel.Mac); blockmaps
 * give differential downloads for free. Windows uses NSIS; Linux uses
 * AppImage or DebUpdater (6.8.9 supports deb; installation can request
 * administrator permission via the package manager — owner 2026-10-11).
 *
 * Hard rules:
 *  - DEV NEVER UPDATES: !app.isPackaged skips the updater entirely — the
 *    dev world runs `next dev` and has no signed bundle.
 *  - THE UPDATER CAN NEVER TAKE THE APP DOWN: every event and check is
 *    caught and logged (feed down, disk full, bad signature — all just
 *    log lines; the app keeps working, update or no update).
 *  - LH_UPDATE_FEED (env): overrides the baked GitHub feed with a generic
 *    local server — the pre-release verification drill (serve
 *    latest-mac.yml + zip + blockmap from any localhost HTTP dir and
 *    watch a real installed copy find/download/restart). Test-only seam.
 *
 * Install path: the downloaded update applies on quit (autoInstallOnAppQuit
 * — Squirrel.Mac stages natively and swaps on relaunch). The renderer
 * banner asks for an immediate restart via "lh:update-install"; we kill
 * the child server FIRST — deterministic ordering: the server lives
 * inside the .app bundle Squirrel is about to replace (extraResources),
 * and before-quit alone would race the swap. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let autoUpdater = null; // electron-updater's, packaged builds only
let signedFeed = null; // the build's update feed, whose metadata must carry a release signature
// Observational only: this snapshot NEVER gates a check, download or install.
// The revision lets late subscribers reject an older in-flight IPC snapshot.
let updateState = { status: "idle", version: null, notes: [], revision: 0 };
// The vault host's changelog beside a generic feed (electron/changelog.cjs); null for GitHub feeds.
let changelogUrl = null;

function reportUpdateStatus(status, version = null, notes = undefined) {
	try {
		// A later check/error must not hide an update already staged for quit.
		if (updateState.status === "downloaded" && status !== "downloaded") return;
		const v = typeof version === "string" ? version : null;
		// The notes stay with their version across downloading → downloaded.
		const kept = Array.isArray(notes) ? notes : v && v === updateState.version ? updateState.notes : [];
		updateState = { status, version: v, notes: kept, revision: updateState.revision + 1 };
		for (const win of BrowserWindow.getAllWindows()) {
			try {
				win.webContents.send("lh:update-status", updateState);
			} catch {
				/* window mid-teardown — snapshot retrieval covers a later load */
			}
		}
	} catch {
		/* Status reporting must never interrupt the updater. */
	}
}

/** Read the SAME settings file the packaged server uses: the device-local
 * folder, or the data folder before the server's first-launch migration
 * moved it. The first readable file wins; null when neither parses. */
function readStoredSettings() {
	for (const file of [path.join(LOCAL_DIR(), "settings.json"), path.join(DATA_DIR(), "settings.json")]) {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			/* try the next location */
		}
	}
	return null;
}

/** Only an explicit false opts out; absent/corrupt/unreadable settings keep
 * updates ON. Re-read for each automatic check so saving the toggle needs
 * no restart. */
function automaticUpdatesEnabled() {
	return readStoredSettings()?.general?.autoUpdate !== false;
}

function checkForUpdates({ manual = false } = {}) {
	if (!autoUpdater) return;
	if (!manual && !automaticUpdatesEnabled()) {
		log("auto-update: automatic check skipped (turned off in Settings)");
		return;
	}
	// Do not gate on display state: a stale spinner/error must never disable
	// future background checks. electron-updater owns its in-flight work.
	autoUpdater
		.checkForUpdates()
		.then((result) => {
			// A declined check (e.g. an unsupported package) establishes no
			// latest-version claim. Real results arrive through updater events.
			if (!result) reportUpdateStatus("idle");
		})
		.catch((err) => {
			log(`update check failed: ${err?.message ?? err}`);
			reportUpdateStatus("error");
		});
}

/** Lets the vault upload pending changes (at most 2 s), once per quit. */
async function flushVaultOnce() {
	if (vaultFlushed || !serverProcess || !serverPort) return;
	vaultFlushed = true;
	await flushVault({ port: serverPort, secret: desktopAPISecret });
}

/** before-quit: hold the quit while the vault uploads, then quit for real and stop the server. */
function quitAfterVaultFlush(event) {
	if (vaultFlushed || !serverProcess || !serverPort) {
		killServer();
		return;
	}
	event.preventDefault();
	void flushVaultOnce().finally(() => app.quit());
}

async function installUpdateNow() {
	await flushVaultOnce();
	// Kill the server BEFORE the quit-and-install (see block comment).
	try {
		killServer();
	} catch {
		/* already dead */
	}
	autoUpdater?.quitAndInstall();
}

function setupAutoUpdater() {
	if (!app.isPackaged) {
		log("auto-update: dev build — updater disabled");
		reportUpdateStatus("disabled");
		return;
	}
	if (BUILD.autoUpdate === false) {
		log("auto-update: turned off in this build (learnharnessBuild.autoUpdate)");
		reportUpdateStatus("disabled");
		return;
	}
	try {
		autoUpdater = require("electron-updater").autoUpdater;
	} catch (err) {
		log(`auto-update: electron-updater unavailable (${err?.message ?? err}) — updates disabled`);
		reportUpdateStatus("disabled");
		return;
	}
	const feed = process.env.LH_UPDATE_FEED;
	if (feed) {
		autoUpdater.setFeedURL({ provider: "generic", url: feed });
		changelogUrl = changelogUrlFor(feed);
		log(`auto-update: LH_UPDATE_FEED override → ${feed}`);
	} else if (typeof BUILD.updateFeed === "string" && /^https:\/\//.test(BUILD.updateFeed)) {
		autoUpdater.setFeedURL({ provider: "generic", url: BUILD.updateFeed });
		changelogUrl = changelogUrlFor(BUILD.updateFeed);
		// The build's own feed is the vault host, and its installers are not code-signed: an
		// update is downloaded only after its metadata passed the release signature check
		// (update-signature.cjs). LH_UPDATE_FEED above is a developer's override and is not checked.
		signedFeed = BUILD.updateFeed;
		log(`auto-update: build feed → ${BUILD.updateFeed} (release signature required)`);
	}
	autoUpdater.autoDownload = !signedFeed;
	autoUpdater.autoInstallOnAppQuit = true;
	// Route every updater log line through the shell's own log (userData/
	// logs/main.log) — feed failures must be diagnosable after the fact.
	autoUpdater.logger = {
		info: (m) => log(`updater: ${m}`),
		warn: (m) => log(`updater warn: ${m}`),
		debug: (m) => {}, // too chatty for the persistent log
		error: (m) => log(`updater error: ${m}`),
	};
	autoUpdater.on("checking-for-update", () => reportUpdateStatus("checking"));
	autoUpdater.on("update-available", (info) => {
		const offered = info?.version;
		reportUpdateStatus("downloading", offered);
		if (signedFeed) {
			void verifyUpdate(signedFeed, info).then((check) => {
				if (!check.ok) {
					log(`auto-update: ${offered} refused: ${check.reason}`);
					reportUpdateStatus("error");
					return;
				}
				log(`auto-update: ${offered} has a valid release signature, downloading`);
				autoUpdater.downloadUpdate().catch((err) => {
					log(`update download failed: ${err?.message ?? err}`);
					reportUpdateStatus("error");
				});
			});
		}
		// What's new since this version, for the banner (Vault feeds only); never blocks or fails the update.
		if (changelogUrl) {
			void fetchChanges(changelogUrl, app.getVersion(), offered, undefined, signedFeed ? verifySignature : null)
				.then((notes) => {
					if (notes.length && updateState.version === offered) reportUpdateStatus(updateState.status, offered, notes);
				})
				.catch(() => {});
		}
	});
	autoUpdater.on("update-not-available", () => reportUpdateStatus("up-to-date"));
	autoUpdater.on("update-downloaded", (info) => {
		log(`update downloaded: ${info?.version} — banner shown`);
		reportUpdateStatus("downloaded", info?.version);
	});
	autoUpdater.on("error", (err) => {
		log(`updater error: ${err?.message ?? err}`);
		reportUpdateStatus("error");
	});
	// The old AppImage process receives the destination after installation,
	// before relaunch. No migration or repair is attempted during startup.
	if (process.platform === "linux") {
		autoUpdater.on("appimage-filename-updated", (newPath) => {
			try {
				const xdgDataHome = process.env.XDG_DATA_HOME;
				const dataHome = xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(app.getPath("home"), ".local", "share");
				const dir = path.join(dataHome, "applications");
				const { rewritten, failed } = repointDesktopEntries({ dir, oldPath: process.env.APPIMAGE, newPath });
				log(`auto-update: AppImage renamed to ${newPath}; menu entries repointed: ${rewritten.join(", ") || "none"}`);
				if (failed.length) log(`auto-update: menu entries skipped: ${failed.join(", ")}`);
			} catch (err) {
				log(`auto-update: menu entry repoint failed (${err?.message ?? err})`);
			}
		});
	}
}

/** One result surface for manual checks. Preload buffers the navigation
 * request until React subscribes, including when all macOS windows closed. */
function checkForUpdatesFromMenu() {
	try {
		const win = BrowserWindow.getAllWindows()[0] ?? reopenWindow?.();
		if (win) {
			if (win.isMinimized()) win.restore();
			win.focus();
			const openSettings = () => {
				try { win.webContents.send("lh:open-settings", "general"); } catch { /* window closed */ }
			};
			if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", openSettings);
			else openSettings();
		}
	} catch {
		/* Navigation failure must not prevent the manual check. */
	}
	checkForUpdates({ manual: true });
}

function zoomStep(win, dir) {
	const current = win.webContents.getZoomFactor();
	const next =
		dir > 0
			? ZOOM_LADDER.find((f) => f > current + 0.001) ?? ZOOM_LADDER[ZOOM_LADDER.length - 1]
			: [...ZOOM_LADDER].reverse().find((f) => f < current - 0.001) ?? ZOOM_LADDER[0];
	applyZoom(win, next);
}

function applyZoom(win, factor) {
	factor = Math.min(2, Math.max(0.75, factor)); // ladder clamps; ⌘0 = 1
	win.webContents.setZoomFactor(factor);
	win.webContents.send("lh:zoom", factor);
}

/** macOS needs an application menu with the Edit roles — without one,
 *  Cmd+C/V/A do nothing in the renderer. Everything else stays minimal. */
function installMenu() {
	const template = [
		{
			label: app.name,
			submenu: [
				{ role: "about" },
				// Manual checks report their result in Settings → General.
				{ label: "Check for Updates…", click: () => checkForUpdatesFromMenu() },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ type: "separator" },
				{ role: "quit" },
			],
		},
		{ label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
		{
			label: "View",
			submenu: [
				{ role: "reload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				// OWNED zoom (see applyZoom): the roles change zoomLevel
				// silently; these broadcast the factor and re-seat the
				// traffic lights. The renderer's --lh-zoom depends on
				// hearing every change.
				{
					label: "Actual Size",
					accelerator: "CommandOrControl+0",
					click: () => applyZoom(BrowserWindow.getAllWindows()[0], 1),
				},
				{
					label: "Zoom In",
					accelerator: "CommandOrControl+Plus",
					click: () => zoomStep(BrowserWindow.getAllWindows()[0], +1),
				},
				{
					label: "Zoom Out",
					accelerator: "CommandOrControl+-",
					click: () => zoomStep(BrowserWindow.getAllWindows()[0], -1),
				},
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function main() {
	app.on("window-all-closed", () => {
		chatgpt?.pause();
		subscriptions?.pause();
		// macOS convention: the app stays resident, reactivated from the Dock.
		if (process.platform !== "darwin") app.quit();
	});

	// The child must not outlive us — cover every quit path.
	app.on("before-quit", quitAfterVaultFlush);
	process.on("exit", killServer);
	process.on("SIGHUP", killServer);

	await app.whenReady();

	// Before anything reads this program's data folder: the learner may bring
	// the original install's data in (and with it settings and the theme).
	await offerOriginalInstall();

	// Read the same record/custom theme the server uses before constructing
	// any native window, including the external development shell.
	// Device-local folder first (settings and imported themes live there);
	// the data folder is the fallback before the server's first-launch migration.
	const appearanceDirs = { devUrl: process.env.LH_DEV_URL, env: process.env, repoRoot: path.join(__dirname, "..") };
	// Installed plugins are device-local too (config.ts PLUGINS_DIR).
	const localDir = serverLocalDir({ ...appearanceDirs, packagedLocalDir: LOCAL_DIR() });
	appearance = readAppearance([
		localDir,
		serverDataDir({ ...appearanceDirs, packagedDataDir: DATA_DIR() }),
	], nativeTheme.shouldUseDarkColors);
	nativeTheme.themeSource = themeSourceFor(appearance.mode, appearance.system);
	// System theme: the OS flips the scheme, the window follows at once (the
	// renderer's own report then confirms it).
	nativeTheme.on?.("updated", () => {
		if (!appearance.system) return;
		appearance = systemVariant(appearance, nativeTheme.shouldUseDarkColors);
		for (const win of BrowserWindow.getAllWindows()) applyChrome(win);
	});

	// Dev mode: point at a running `next dev` server (LH_DEV_URL) — no
	// spawn, no packaging, full HMR. The rest of this shell still applies
	// (guards, menu, single instance).
	const devUrl = process.env.LH_DEV_URL;
	const url = devUrl ?? `http://127.0.0.1:${await freePort()}`;
	if (!devUrl) {
		desktopAPISecret = randomBytes(32).toString("hex");
		const ownedOrigin = new URL(url).origin;
		// All URLs, not only /api: remove the header again on external redirects.
		session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (details, callback) => {
			callback({ requestHeaders: desktopAPIHeaders(details, ownedOrigin, desktopAPISecret, [...trustedAppWindows]) });
		});
		chatgpt = createChatGPT({
			store: fileStore(path.join(app.getPath("userData"), "chatgpt-credentials.json")),
			openExternal: (target) => shell.openExternal(target),
			onChange: (value) => {
				chatgptChild?.send(value);
				for (const win of BrowserWindow.getAllWindows()) win.webContents.send("lh:chatgpt:changed", value.notifyCatalogReaders);
			},
		});
		subscriptions = createSubscriptions({
			directory: app.getPath("userData"),
			loadSDK: () => loadSubscriptionSDK(path.dirname(serverEntry())),
			openExternal: (target) => shell.openExternal(target),
			onChange: (snapshot) => {
				subscriptionChild?.send(snapshot);
				for (const win of BrowserWindow.getAllWindows()) win.webContents.send("lh:subscriptions:changed");
			},
		});
		await subscriptions.ready;
		keyStorage = createKeyStorageService({ safeStorage, filePath: path.join(app.getPath("userData"), "vault-secrets.bin") });
		// The passkey relying party id is the vault host (ADR 0004); an IP, a port or http gets none.
		const passkeyRp = passkeyHost(process.env.LH_VAULT_URL ?? "");
		passkeys = passkeyRp
			? createPasskeyCeremony({ host: passkeyRp, parent: () => BrowserWindow.getFocusedWindow() ?? [...trustedAppWindows][0] })
			: null;
		log(`starting server: ${serverEntry()}`);
		log(`data dir: ${DATA_DIR()}${fs.existsSync(AUTH_FILE()) ? " · auth.json: present" : " · auth.json: ABSENT (no BYOK keys yet)"}`);
		await startServer(new URL(url).port);
		await waitUntilUp(url);
		log(`server up: ${url}`);
	} else {
		log(`dev mode: ${devUrl} — waiting for server`);
		const { waitForDevServer } = require("./dev-server-readiness.cjs");
		const startup = new AbortController();
		const cancelStartup = () => startup.abort(new Error("Development startup cancelled by application quit"));
		app.once("before-quit", cancelStartup);
		try {
			await waitForDevServer(devUrl, { signal: startup.signal });
			if (startup.signal.aborted) return;
			log(`dev server ready: ${devUrl}`);
		} catch (error) {
			if (!startup.signal.aborted) {
				log(`dev server startup failed: ${error?.message ?? error}`);
				app.exit(1);
			}
			return;
		} finally {
			app.removeListener("before-quit", cancelStartup);
		}
	}

	registerUIPreferences({ ipcMain, BrowserWindow, trustedAppWindows, origin: new URL(url).origin, profile: app.getPath("userData") });

	// Renderer controls contain no token/URL/code operation. The separate server
	// child is the only recipient of credential leases over inherited IPC.
	ipcMain.handle("lh:chatgpt:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return { error: "Untrusted desktop request." };
		if (!chatgpt || !serverProcess?.connected) return { available: false, pending: false, activeId: null, accounts: [], error: "ChatGPT sign-in requires the desktop app's private server connection. Browser-only and externally launched development servers keep API-key connections." };
		return chatGPTControl(command, chatgpt);
	});

	ipcMain.handle("lh:subscriptions:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		if (!subscriptions || !serverProcess?.connected) {
			if (command?.op === "status") return [];
			throw new Error("Subscription sign-in requires the desktop app's private server connection.");
		}
		return subscriptionControl(command, subscriptions);
	});

	// The dev shell has no browser tabs. Only a one-use action on its own
	// Next server may be resolved here; never accept an arbitrary external URL.
	ipcMain.handle("lh:subscriptions:web-browser", async (event, action) => {
		if (!devUrl || !trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted development request.");
		await openWebSubscriptionBrowser(action, new URL(url).origin, { openExternal: (target) => shell.openExternal(target) });
	});

	ipcMain.handle("lh:attachment:pick", (event, mode) => pickAttachmentPath(event, mode, {
		BrowserWindow, dialog, trustedAppWindows, origin: new URL(url).origin,
	}));

	// Only the trusted app window can open this fixed directory. The
	// renderer supplies no path (and this channel cannot open a file).
	ipcMain.handle("lh:plugins:open-folder", async (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		const folder = path.join(localDir, "plugins");
		if (!(await fs.promises.lstat(folder)).isDirectory() || await shell.openPath(folder)) throw new Error("Could not open the plugins folder.");
	});

	installMenu();

	// Auto-update (Wave C): wire the updater before the window so the
	// banner channel is live from first paint; the first check and the 24h
	// interval fire after it below. setupAutoUpdater's contract: failures
	// are log lines — this can never block boot.
	setupAutoUpdater();
	// Same sender rule as lh:update:get/check. ipcMain.on has no reply channel,
	// so an untrusted request is dropped and logged.
	ipcMain.on("lh:update-install", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) {
			log("auto-update: ignored install request from an untrusted sender");
			return;
		}
		void installUpdateNow();
	});
	ipcMain.handle("lh:update:get", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		return updateState;
	});
	ipcMain.handle("lh:update:check", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		checkForUpdates({ manual: true });
	});

	// The original install, from Settings → General (the start-up flow is offerOriginalInstall).
	const trustedOriginalRequest = (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
	};
	ipcMain.handle("lh:original:get", (event) => {
		trustedOriginalRequest(event);
		return originalStatus();
	});
	ipcMain.handle("lh:original:remove-program", (event) => {
		trustedOriginalRequest(event);
		return removeOriginalFromSettings();
	});
	ipcMain.handle("lh:original:delete-data", (event) => {
		trustedOriginalRequest(event);
		return deleteOriginalDataFromSettings();
	});

	// Sidebar-at-narrow-window (owner, 2026-09-17): the renderer auto-closes
	// the sidebar below SIDEBAR_AUTOCLOSE (928px); opening it again at that
	// width asks the window to widen instead — the layout never has to
	// accommodate a narrow window + open sidebar. Top-left stays fixed, the
	// window grows right. No-op when already wide.
	// The renderer's first paint can race did-finish-load — it asks for
	// the current factor itself (mirrors "lh:zoom" pushes).
	ipcMain.handle("lh:zoom:get", (event) => BrowserWindow.fromWebContents(event.sender)?.webContents.getZoomFactor() ?? 1);
	ipcMain.on("lh:expand-window", (event, minimumCssWidth) => expandAppWindow(event, minimumCssWidth, {
		BrowserWindow, screen, trustedAppWindows, origin: new URL(url).origin, sidebarThreshold: SIDEBAR_AUTOCLOSE,
	}));
	// The renderer reports every appearance write (and the record on load):
	// the chrome follows without a restart.
	ipcMain.on("lh:appearance", (event, next) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return;
		appearance = normalizeAppearance(next);
		nativeTheme.themeSource = themeSourceFor(appearance.mode, appearance.system);
		for (const win of BrowserWindow.getAllWindows()) applyChrome(win);
	});
	reopenWindow = () => { chatgpt?.resume(); subscriptions?.resume(); return createWindow(url); };
	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) reopenWindow();
	});
	createWindow(url, firstWindow => {
		const fromFirstWindow = event => !firstWindow.isDestroyed() && event.sender === firstWindow.webContents &&
			trustedSender(event, new URL(url).origin, BrowserWindow);
		let messages;
		if (app.isPackaged && !devUrl) {
			const { dismissalStore, startMessages } = require("./startup-messages.cjs");
			messages = startMessages(firstWindow, dismissalStore(app.getPath("userData")));
		}
		ipcMain.handle("lh:startup-message:take", event => messages && fromFirstWindow(event) ? messages.take() : null);
		ipcMain.handle("lh:startup-message:dismiss", (event, id) => !!messages && fromFirstWindow(event) && messages.dismiss(id));
	});
	log(`window open: ${url}`);
	// Startup + 24h checks stay main-owned and read the current preference.
	// No renderer subscription is required; late loads retrieve the snapshot.
	if (autoUpdater) {
		checkForUpdates();
		setInterval(() => checkForUpdates(), UPDATE_CHECK_INTERVAL_MS);
	}
}