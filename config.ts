import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (this file is at <root>/config.ts). */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * THE data-location seam (the Electron contract, 2026-09-17): LH_DATA_DIR
 * relocates every MUTABLE record — chat sessions, graph ledgers, the
 * embedding model cache — when set. The desktop shell points it at
 * userData so nothing is written inside the read-only .app bundle
 * (macOS translocation guarantees the bundle is read-only anyway).
 * Unset (plain web dev / repo work) it resolves to the repo's data/,
 * byte-for-byte as before. Read-only assets (prompts) stay ROOT-anchored
 * on purpose: they ship inside the app bundle by design.
 */
// Mutable runtime paths are not deployment assets. Turbopack analyzes each
// path-producing call independently, so derived paths need their own opt-out.
// Keep ROOT/teacherPrompt traceable: read-only shipped assets still belong.
const DATA_ROOT = process.env.LH_DATA_DIR
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR)
	: path.join(/* turbopackIgnore: true */ ROOT, "data");

/**
 * THE DEVICE-LOCAL FOLDER (multi-device, ADR 0002): records that belong to
 * this device and never sync — settings, debug recordings, graph layout and
 * display settings, the device identity. It lives OUTSIDE the data folder,
 * so the data folder holds only synced records. The desktop and Android
 * shells always pass LH_LOCAL_DIR; without it the folder sits beside the
 * data folder: <repo>/local for repo work, "<data folder>-local" for any
 * other LH_DATA_DIR (so two data folders never share one).
 */
const LOCAL_ROOT = process.env.LH_LOCAL_DIR
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_LOCAL_DIR)
	: process.env.LH_DATA_DIR
		? `${DATA_ROOT}-local`
		: path.join(/* turbopackIgnore: true */ ROOT, "local");

export const PATHS = {
	root: ROOT,
	/** Teacher system prompt — the agent's instructions (src/agent/). */
	teacherPrompt: path.join(ROOT, "src", "agent", "system-prompt.md"),
	data: DATA_ROOT,
	/** Chat sessions (AI SDK UIMessage transcripts, one JSON file per chat). */
	chats: path.join(/* turbopackIgnore: true */ DATA_ROOT, "chats"),
	graph: path.join(/* turbopackIgnore: true */ DATA_ROOT, "graph"),
	/** The device-local folder (LOCAL_ROOT above) — never synced. */
	local: LOCAL_ROOT,
	/** Debug artifacts (env-gated, device-local): debug/provider-events/<chatId>.jsonl
	 * raw provider stream recordings (src/agent/provider-events.ts). */
	debug: path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "debug"),
} as const;

// ─── Models ────────────────────────────────────────────────────────────────
// BYOK ALL THE WAY DOWN (owner, 2026-09-22): there are NO factory default
// models. Every engine resolves from the user's model slots (settings.json
// models section: strong/cheap/vision) over per-role/ChatSettings overrides,
// and a chain that ends empty REFUSES honestly (503 models_not_configured).
// .env stays for secrets (API keys) only. What remains here are ENGINE
// CONSTRUCTION FACTS: the thinking-level scale and the default order.

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every agent role in the app. The conversation pair (prober/teacher)
 *  resolves chat.model → strong slot; background roles resolve their own
 *  override → tier slot (core/settings-resolution.ts ROLE_SLOT). */
export type ModelRole =
	| "prober"
	| "teacher"
	| "researcher"
	| "demoBuilder"
	| "visualMaker"
	| "pdfReader"
	| "extractor"
	| "auditor"
	| "sideQuestion";

/**
 * The LIVE graph store (src/store/graph.ts) — owned by the app's extraction
 * pipeline. Line shapes: src/core/contracts.ts. CHAINS ARE THE STORED
 * TRUTH (owner, 2026-09-30): edges are a derived view, never stored.
 *
 * Multi-device (ADR 0003): these single files are the LEGACY SHARED BASE —
 * read by every device, never written again. New lines go to one file per
 * device beside them (<ledger>.<deviceId>.jsonl, plus
 * deletions.<deviceId>.jsonl); the store derives the file names.
 */
export const LEDGER_FILES = {
	nodes: path.join(/* turbopackIgnore: true */ PATHS.graph, "nodes.jsonl"),
	chains: path.join(/* turbopackIgnore: true */ PATHS.graph, "chains.jsonl"),
	sessions: path.join(/* turbopackIgnore: true */ PATHS.graph, "sessions.jsonl"),
	/** Per-message extraction coverage (contracts/graph.ts CoverageEntry;
	 *  the checkpoint's replacement for chat extractions — notes keep
	 *  sessions.jsonl, whole-file as they are). */
	coverage: path.join(/* turbopackIgnore: true */ PATHS.graph, "coverage.jsonl"),
} as const;

/**
 * Notes-import bookkeeping (NOT a ledger): one JSON map, src-id → NotesSource
 * record (contracts/graph.ts) — the file path + import time + the run's usage
 * log. Read-modify-write like a chat file, not append-only like the ledgers.
 */
export const SOURCES_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "sources.json");
/** Presentation-only source names/folder placement; never extraction identity. */
export const SOURCE_ORGANIZATION_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "source-organization.json");
/** The layout ledger (read-modify-write like sources.json): nodeId →
 *  {x,y} resting positions from the incremental settle (core/layout.ts).
 *  Carries an updatedAt stamp for future live-physics conflict handling.
 *  Device-local (screen-dependent, rebuildable): never synced. */
export const POSITIONS_FILE = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "positions.json");

/**
 * Graph render settings (the settings-panel controls): one small JSON blob,
 * read-modify-write. Shared shape/sanitizer: src/core/render-settings.ts.
 * Device-local display preferences: never synced, outside the graph format
 * family.
 */
export const RENDER_SETTINGS_FILE = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "render-settings.json");

/** The device identity (multi-device): {id, name} — src/store/device.ts. */
export const DEVICE_FILE = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "device.json");

/**
 * Ids of the plugin questions and practice problems this device's own agent asked, plus those the
 * learner allowed by hand: src/store/asked-questions.ts. Device-local on purpose: the list says
 * which pending questions did NOT come in from another device.
 */
export const ASKED_QUESTIONS_FILE = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "asked-questions.json");

/** Conflict copies the learner chose NOT to keep (multi-device, ADR 0002):
 *  moved here instead of deleted, so they stay recoverable by hand. */
export const CONFLICTS_DIR = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "conflicts");

/** Where the device-local records lived before the multi-device split —
 *  read only by the one-time migration (src/store/local-migration.ts). */
export const LEGACY_DEVICE_LOCAL = {
	settings: path.join(/* turbopackIgnore: true */ DATA_ROOT, "settings.json"),
	positions: path.join(/* turbopackIgnore: true */ DATA_ROOT, "graph", "positions.json"),
	renderSettings: path.join(/* turbopackIgnore: true */ DATA_ROOT, "graph", "render-settings.json"),
	debug: path.join(/* turbopackIgnore: true */ DATA_ROOT, "debug"),
	themes: path.join(/* turbopackIgnore: true */ DATA_ROOT, "themes"),
	plugins: path.join(/* turbopackIgnore: true */ DATA_ROOT, "plugins"),
} as const;

/** The graph-family FORMAT STAMP sidecar (schema-versioning wave,
 *  2026-10-10): one version for the whole family — the JSONL ledgers and
 *  sources.json. LAZY v1: absent = v1; the first graph-family write
 *  creates it. */
export const GRAPH_FORMAT_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "format.json");

/**
 * THE USER SETTINGS RECORD (settings-storage wave, 2026-09-19): one
 * versioned, DELTA-shaped JSON blob in the device-local folder (multi-device:
 * each device configures its own models, endpoints and appearance) holding every
 * non-secret product preference — general, agent (background
 * model/thinking overrides + tool toggles + prompt-override switches),
 * appearance, graph. Explicit user choices only: ABSENT keys resolve to the
 * factory defaults compiled into src/core/settings.ts (FACTORY_SETTINGS), so
 * a software update that adds a knob (new tool, new role, new appearance
 * field) needs no migration — old records simply lack the new keys. The
 * version field is a PRIVATE schema counter for breaking shape changes
 * only (field renamed/meaning changed), unrelated to the app release
 * version. Secrets (API keys, login tokens) NEVER live here — auth.json /
 * .env.local keep that role. (The `chat` default-settings section died
 * with per-session models, owner 2026-09-28 — sessions own their model
 * from birth, stamped from the strong slot.)
 */
export const SETTINGS_FILE = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "settings.json");

/**
 * User prompt-override files (settings-storage wave, 2026-09-19): the
 * per-segment system-prompt overrides mirroring the SOURCE layout
 * (src/agent/prompts/) — the shared base as prompts/system-prompt.md,
 * fragments as prompts/teacher/<file> / prompts/prober/<file>. File
 * PRESENCE alone is not the override: the switch map (PROMPT_SWITCHES_FILE
 * below, presented as the settings record's agent.prompts) is the explicit switch, so a user can keep a
 * customized file on disk but run the source default to compare. The
 * segment list itself is ALWAYS derived from source at runtime (the
 * loader in src/store/prompt-overrides.ts) — code updates that add,
 * remove, or reorder fragments adapt automatically; an override keyed to
 * a vanished segment stops composing but stays on disk.
 */
export const PROMPTS_OVERRIDE_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "prompts");

/**
 * Imported custom themes (theme wave, 2026-11-04): one `<id>.json` per
 * theme (core/themes.ts ThemeFile shape), written by POST /api/themes and
 * listed beside the built-in presets. The settings record names the
 * active one by id (appearance.theme).
 */
export const THEMES_DIR = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "themes");

/**
 * Installed community plugins (executable code: one folder per plugin, with
 * its dist/ and its own data/). Device-local (multi-device): code must not
 * run on a device just because another device installed it, and each shell
 * (desktop, Android) installs and trusts its own packages.
 */
export const PLUGINS_DIR = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "plugins");

/** The prompt-override SWITCHES (multi-device, ADR 0002): the
 *  {segmentPath: boolean} map that used to live in settings.json's
 *  agent.prompts, moved beside the override files so it syncs with them —
 *  every device teaches with the same prompts. The settings store still
 *  presents it as agent.prompts (src/store/prompt-switches.ts). */
export const PROMPT_SWITCHES_FILE = path.join(/* turbopackIgnore: true */ PROMPTS_OVERRIDE_DIR, "switches.json");

/** Explicitly downloaded speech models; never packaged with the app. Device-local
 *  (multi-device, ADR 0002): hundreds of MB that each device downloads itself. */
export const DICTATION_MODELS_DIR = path.join(/* turbopackIgnore: true */ LOCAL_ROOT, "dictation", "models");

/**
 * THE AUTH/KEY STORE (auth-keys wave, 2026-09-19): BYOK provider keys in a
 * flat {VAR: value} JSON map — the SAME file the Electron app has always
 * hand-edited (owner decision: option A, zero migration). Desktop main.cjs
 * passes LH_AUTH_FILE pointing at userData/auth.json (mode 0600); in dev
 * (no Electron) the default is the repo-root auth.json (gitignored, same
 * pattern as .env.local — a worktree may symlink it to the master copy).
 * The SERVER reads/writes this file directly at call time (no restart to
 * change a key); it reflects the values into process.env at boot with
 * FILL-GAP precedence — real environment variables (incl. .env.local in
 * dev) always win (src/server/keys.ts). Hand-edits still work: the file is
 * re-read from disk on every API access. Secrets NEVER go in settings.json
 * — this file keeps that role, alongside .env.local.
 */
export const AUTH_FILE = process.env.LH_AUTH_FILE
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_AUTH_FILE)
	: path.join(/* turbopackIgnore: true */ ROOT, "auth.json");
