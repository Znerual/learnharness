"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "./controls.tsx";

/**
 * What is left of the original install (electron/main.cjs originalStatus):
 * "LearnHarness" under the identity this fork shared with upstream until
 * 0.6.2103. This program copied its data at the first start; the folder and
 * the program stay until the learner removes them here.
 */
export type OriginalInstall = {
	/** The original's data folder, or null when it is gone. */
	dataDir: string | null;
	programs: { kind: "nsis" | "app" | "deb" | "appimage"; version: string | null; path: string }[];
	/** Present on the answer to an action. */
	outcome?: "removed" | "kept" | "failed" | "running" | "none";
};

export const ORIGINAL_DATA_HINT = "The data folder of the original LearnHarness. This app works on its own copy.";
const FAILED = "That did not work. Nothing was changed.";

/** The row exists only while something of the original is on this computer. Both buttons ask
 * again in a system dialog before anything is removed. */
export function OriginalInstallSettings() {
	const [status, setStatus] = useState<OriginalInstall | null>(null);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let live = true;
		void window.lh?.getOriginalInstall?.().then((s) => { if (live) setStatus(s); }).catch(() => {});
		return () => { live = false; };
	}, []);
	if (!status || (!status.dataDir && status.programs.length === 0)) return null;

	const act = (action: (() => Promise<OriginalInstall>) | undefined) => {
		if (!action) return;
		setBusy(true);
		setFailed(false);
		void action()
			.then((next) => { setStatus(next); setFailed(next.outcome === "failed"); })
			.catch(() => setFailed(true))
			.finally(() => setBusy(false));
	};
	const program = status.programs[0];

	return (
		<SettingsRow
			label="Original LearnHarness"
			testid="row-original-install"
			hint={
				<>
					{status.dataDir && <span className="block">{ORIGINAL_DATA_HINT}</span>}
					{status.dataDir && <span className="block break-all" data-testid="original-data-dir">{status.dataDir}</span>}
					{program && (
						<span className="block" data-testid="original-program">
							The program is still installed{program.version ? ` (version ${program.version})` : ""}.
						</span>
					)}
					{failed && <span className="block" role="status" data-testid="original-failed">{FAILED}</span>}
				</>
			}
		>
			{program && (
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" data-testid="original-remove-program" disabled={busy} onClick={() => act(window.lh?.removeOriginalProgram)}>
					Remove program
				</Button>
			)}
			{status.dataDir && (
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" data-testid="original-delete-data" disabled={busy} onClick={() => act(window.lh?.deleteOriginalData)}>
					Delete old data
				</Button>
			)}
		</SettingsRow>
	);
}
