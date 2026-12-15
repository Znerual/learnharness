/**
 * THE DICTATION MIGRATION (upstream 0.9 merge, owner 2026-12-15): the fork's
 * "local" dictation engine becomes upstream 0.9's "custom" engine.
 *
 *  - settings.json `dictation`: engine "local" → "custom", localUrl →
 *    customBaseUrl, localModel → customModel ("whisper-1" when it was unset,
 *    the model the fork's local engine sent by default; upstream's custom
 *    engine needs one);
 *  - auth.json: the optional key LH_STT_KEY becomes upstream's custom
 *    transcription credential (LH_CUSTOM_STT_AUTH), bound to that URL.
 *
 * Runs once per process from the composition root (src/server/stores.ts),
 * before anything reads the dictation settings. Idempotent: nothing to do
 * once no legacy field and no LH_STT_KEY is on disk. A failure is logged and
 * leaves the files as they were; dictation then asks for its setup again.
 */

import fs from "node:fs";
import { SETTINGS_FILE } from "../../config.ts";
import { normalizeBaseUrl } from "../core/settings.ts";
import { authStore, readCustomSttAuth, writeCustomSttAuth } from "../store/auth.ts";
import { readSettings, writeSettings } from "../store/settings.ts";

/** The fork's auth.json name of the local engine's key (before 0.9.1001). */
export const LEGACY_STT_KEY = "LH_STT_KEY";
/** The model the fork's local engine sent when none was set. */
export const LEGACY_STT_DEFAULT_MODEL = "whisper-1";

const CREDENTIAL = /^[!-~]{1,8192}$/;

/** A legacy `dictation` section in upstream's shape, or null when it holds
 *  nothing of the fork's local engine. Pure — exported for tests. */
export function legacyDictationToCustom(section: Record<string, unknown>): Record<string, unknown> | null {
	const legacy = section.engine === "local" || Object.hasOwn(section, "localUrl") || Object.hasOwn(section, "localModel");
	if (!legacy) return null;
	const { localUrl, localModel, ...rest } = section;
	const out: Record<string, unknown> = { ...rest };
	if (section.engine === "local") out.engine = "custom";
	const url = typeof localUrl === "string" ? normalizeBaseUrl(localUrl) : "";
	if (url && typeof out.customBaseUrl !== "string") out.customBaseUrl = url;
	if (typeof out.customModel !== "string" && (url || out.engine === "custom")) {
		out.customModel = typeof localModel === "string" && localModel.trim() ? localModel.trim() : LEGACY_STT_DEFAULT_MODEL;
	}
	return out;
}

function readRawDictation(): Record<string, unknown> | null {
	try {
		const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const dictation = (raw as Record<string, unknown>).dictation;
		return dictation && typeof dictation === "object" && !Array.isArray(dictation) ? dictation as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

export function migrateLegacyDictation(): void {
	try {
		const raw = readRawDictation();
		const migrated = raw ? legacyDictationToCustom(raw) : null;
		if (migrated) {
			// readSettings carries the synced prompt switches, so writeSettings keeps them.
			const record = readSettings();
			if (record) writeSettings({ ...record, dictation: migrated });
		}
		const key = authStore.authVars()[LEGACY_STT_KEY]?.trim();
		if (key === undefined) return;
		const baseUrl = readSettings()?.dictation?.customBaseUrl;
		if (baseUrl && CREDENTIAL.test(key) && !readCustomSttAuth()) writeCustomSttAuth({ baseUrl, key });
		authStore.deleteAuthVar(LEGACY_STT_KEY);
	} catch (error) {
		console.warn("[dictation] could not move the local dictation engine to the custom engine:", error instanceof Error ? error.message : error);
	}
}
