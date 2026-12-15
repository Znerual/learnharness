/**
 * The dictation migration (upstream 0.9 merge): the fork's "local" engine
 * (localUrl, localModel, LH_STT_KEY) becomes upstream's "custom" engine
 * (customBaseUrl, customModel, the URL-bound custom transcription credential).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-dictation-migration-"));
process.env.LH_AUTH_FILE = path.join(home, "auth.json");
process.env.LH_DATA_DIR = path.join(home, "data");
process.env.LH_LOCAL_DIR = path.join(home, "local");
delete process.env.LH_STT_KEY;

const { legacyDictationToCustom, migrateLegacyDictation, LEGACY_STT_KEY } = await import("../src/server/dictation-migration.ts");
const { SETTINGS_FILE, AUTH_FILE } = await import("../config.ts");
const { readSettings } = await import("../src/store/settings.ts");
const { readCustomSttAuth, authStore } = await import("../src/store/auth.ts");

test("a local section becomes a custom one; a current section is left alone", () => {
	assert.deepEqual(
		legacyDictationToCustom({ engine: "local", localUrl: "http://127.0.0.1:8110/v1/", localModel: " parakeet ", language: "de" }),
		{ engine: "custom", customBaseUrl: "http://127.0.0.1:8110/v1", customModel: "parakeet", language: "de" },
	);
	assert.deepEqual(legacyDictationToCustom({ engine: "local", localUrl: "http://host:8110/v1" }),
		{ engine: "custom", customBaseUrl: "http://host:8110/v1", customModel: "whisper-1" }, "the fork's default model");
	assert.deepEqual(legacyDictationToCustom({ engine: "deepgram", localUrl: "http://host:8110/v1", language: "en" }),
		{ engine: "deepgram", customBaseUrl: "http://host:8110/v1", customModel: "whisper-1", language: "en" }, "Deepgram stays chosen");
	assert.equal(legacyDictationToCustom({ engine: "custom", customBaseUrl: "http://x/v1", customModel: "m" }), null);
	assert.equal(legacyDictationToCustom({ language: "en" }), null);
});

test("start-up moves the settings and the key, once", () => {
	fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
	fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
	fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, general: { autoUpdate: false }, dictation: { engine: "local", localUrl: "http://127.0.0.1:8110/v1" } }));
	fs.writeFileSync(AUTH_FILE, JSON.stringify({ [LEGACY_STT_KEY]: "phone-key", OTHER_KEY: "x" }));
	migrateLegacyDictation();
	assert.deepEqual(readSettings()?.dictation, { engine: "custom", customBaseUrl: "http://127.0.0.1:8110/v1", customModel: "whisper-1" });
	assert.equal(readSettings()?.general?.autoUpdate, false, "other sections stay");
	assert.deepEqual(readCustomSttAuth(), { baseUrl: "http://127.0.0.1:8110/v1", key: "phone-key" });
	assert.equal(authStore.authVars()[LEGACY_STT_KEY], undefined);
	assert.equal(authStore.authVars().OTHER_KEY, "x");
	const before = fs.readFileSync(SETTINGS_FILE, "utf8");
	migrateLegacyDictation();
	assert.equal(fs.readFileSync(SETTINGS_FILE, "utf8"), before, "idempotent");
});
