"use strict";
/**
 * First start beside an original install: move its data, then remove its
 * program, each with the learner's consent (owner, 2026-11-18; docs/adr/0008).
 *
 * Order of events, before the server starts:
 *
 *   data    the original has data, this program has no sessions yet, and the
 *           question was not answered with "copied" or "never" before
 *             -> ask "copy" (Copy / Not now / Never ask)
 *             -> copy (electron/original-migrate.cjs)
 *   program an original program is installed, the data question is settled,
 *           and the learner did not choose "keep" before
 *             -> ask "remove" (Remove / Keep)
 *             -> remove (electron/original-install.cjs)
 *
 * An old build of this fork is not asked about: the learner already chose
 * this fork, and the update brought them here (owner). Failures are always
 * shown, also then.
 *
 * `ask(question, details)` shows a dialog and resolves to the id of the
 * chosen button; the wording lives in main.cjs. Nothing here throws: a
 * failure is a result, and the app starts either way.
 */

const original = require("./original-install.cjs");
const migrate = require("./original-migrate.cjs");

/** An old fork build that handed over is still closing; wait this long before asking. */
const RUNNING_WAIT_MS = 15_000;

async function waitUntilClosed(d, dataDir, ms) {
	for (let waited = 0; waited < ms; waited += 500) {
		if (!original.originalIsRunning(d, dataDir)) return true;
		await d.sleep(500);
	}
	return !original.originalIsRunning(d, dataDir);
}

/**
 * @param {object} o
 * @param {object} o.d         outside effects (original-install.cjs)
 * @param {string} o.userData  this program's userData folder
 * @param {(question: string, details: object) => Promise<string>} o.ask
 * @param {(line: string) => void} o.log
 * @returns {Promise<{ data: string, program: string }>} what happened, for the log and the tests
 */
async function runOriginalFlow({ d, userData, ask, log, now = () => new Date() }) {
	const result = { data: "none", program: "none" };
	let state;
	let data;
	let programs;
	try {
		state = migrate.readState(userData);
		data = original.findOriginalData(d);
		programs = original.findOriginalPrograms(d);
	} catch (err) {
		log(`original install: lookup failed (${err?.message ?? err})`);
		return result;
	}
	if (!data && programs.length === 0) return result;
	const oldFork = original.isOldForkBuild({ data, programs });
	const version = programs.find((p) => p.version)?.version ?? null;
	log(`original install: data ${data ? data.dir : "none"}, programs ${programs.map((p) => `${p.kind} ${p.version ?? "?"}`).join(", ") || "none"}, ${oldFork ? "an old fork build" : "upstream"}`);

	const save = (patch) => {
		state = { ...state, ...patch };
		try {
			migrate.writeState(userData, state);
		} catch (err) {
			log(`original install: could not save the decision (${err?.message ?? err})`);
		}
	};

	/** True when no original program holds the data folder; asks to close it otherwise. */
	const closed = async () => {
		if (!data) return true;
		if (await waitUntilClosed(d, data.dir, oldFork ? RUNNING_WAIT_MS : 0)) return true;
		for (;;) {
			if ((await ask("running", { dir: data.dir })) !== "retry") return false;
			if (!original.originalIsRunning(d, data.dir)) return true;
		}
	};

	// ---- data
	let dataSettled = !data || state.data === "copied" || state.data === "never";
	if (data && !dataSettled) {
		if (migrate.hasOwnSessions(userData)) {
			// The learner works here already; a copy would have to merge. Not offered (see the doc).
			result.data = "own-sessions";
			dataSettled = true;
		} else if (!(await closed())) {
			result.data = "running";
		} else {
			const check = migrate.preflight(data.dir);
			if (!check.ok) {
				log(`original install: data is newer than this build reads (${check.newer.map((n) => `${n.what} ${n.found} > ${n.supported}`).join(", ")})`);
				await ask("newer", { dir: data.dir, newer: check.newer });
				result.data = "newer";
			} else {
				const answer = oldFork ? "copy" : await ask("copy", { dir: data.dir, version, sessions: check.sessions });
				if (answer === "copy") {
					try {
						const copied = migrate.copyOriginalData({ from: data.dir, to: userData, platform: d.platform, now: now() });
						save({ data: "copied", dataFrom: data.dir, dataAt: now().toISOString(), originalVersion: version, items: copied.items, setAside: copied.setAside });
						log(`original install: copied ${copied.items.join(", ")}${copied.setAside ? `; this program's earlier files are in ${copied.setAside}` : ""}`);
						result.data = "copied";
						dataSettled = true;
						if (copied.vaultSignInNeeded) await ask("vault-sign-in", {});
					} catch (err) {
						log(`original install: copy failed (${err?.stack ?? err})`);
						await ask("copy-failed", { dir: data.dir, reason: String(err?.message ?? err) });
						result.data = "failed";
					}
				} else if (answer === "never") {
					save({ data: "never", dataFrom: data.dir, dataAt: now().toISOString() });
					result.data = "never";
					dataSettled = true;
				} else {
					result.data = "later";
				}
			}
		}
	} else if (data) {
		result.data = state.data;
	}

	// ---- program
	if (programs.length === 0) return result;
	// "failed": shown once, with what to do by hand. Asking for the administrator password at
	// every start would be worse than the leftover program; Settings offers another try.
	if (state.program === "kept" || state.program === "failed") {
		result.program = state.program;
		return result;
	}
	if (!dataSettled) {
		result.program = "waiting";
		return result;
	}
	if (!(await closed())) {
		result.program = "running";
		return result;
	}
	const answer = oldFork ? "remove" : await ask("remove", { programs, dir: data?.dir ?? null, version });
	if (answer !== "remove") {
		save({ program: "kept", programAt: now().toISOString() });
		result.program = "kept";
		return result;
	}
	const failed = [];
	for (const program of programs) {
		const r = await original.removeProgram(d, program);
		log(`original install: remove ${program.kind} ${program.path}: ${r.ok ? "done" : r.reason}`);
		if (!r.ok) failed.push({ program, reason: r.reason });
	}
	if (failed.length > 0) {
		save({ program: "failed", programAt: now().toISOString() });
		await ask("remove-failed", { failed });
		result.program = "failed";
	} else {
		save({ program: "removed", programAt: now().toISOString() });
		result.program = "removed";
	}
	return result;
}

module.exports = { runOriginalFlow, RUNNING_WAIT_MS };
