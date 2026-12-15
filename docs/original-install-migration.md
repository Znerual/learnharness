# Moving from the original LearnHarness to LearnHarness Vault

Status: on `main` since the upstream 0.9 merge; first released in 0.9.1101 (Linux and Android). Decision: [ADR 0008](adr/0008-the-fork-has-its-own-install-identity.md). Code: `electron/original-install.cjs` (find, remove), `electron/original-migrate.cjs` (check, copy), `electron/original-flow.cjs` (order and consent), wired in `electron/main.cjs` (`offerOriginalInstall`, the dialogs' wording, the Settings actions); `components/settings/original-install-settings.tsx`. Tests: `tests/original-install.test.ts`, `tests/original-migrate.test.ts`, `tests/own-identity.test.ts`, `tests/render-original-install-settings.test.tsx`, and for the bridge build `tests/identity-handover.test.ts`.

"The original" is every LearnHarness under the old shared identity: upstream (0.3.0 to 0.6.1 and whatever follows) and this fork's builds up to 0.6.2104. LearnHarness Vault installs beside it.

## What the learner sees

At the first start of LearnHarness Vault, before its window opens:

1. **"Copy your data from LearnHarness 0.6.1?"** with the folder and the number of sessions. *Copy* copies. *Not now* asks again at the next start. *Never ask* ends the offer.
2. **"Remove the original LearnHarness program?"** with the program's location. *Remove* removes the program and keeps its data folder. *Keep* leaves both programs installed and is remembered.

The second question comes only after the first is settled (copied, "Never ask", or nothing to copy). Settings → General then shows a row "Original LearnHarness" while anything of it is left, with *Remove program* and *Delete old data*. Each asks again in a system dialog. *Delete old data* moves the original's whole userData folder to the trash; it is the only step that touches that folder.

An old build of this fork is moved and removed without the two questions (ADR 0008). Failures are shown in every case.

Other dialogs: "Close the original LearnHarness first" (it has its data folder open), "The original data is from a newer LearnHarness" (nothing is copied; update first), "The data could not be copied", "Sign in to your vault again" (Linux and macOS, old fork builds with a vault account), "The original LearnHarness could not be removed".

## Finding the original

| System | Data folder | Program |
| --- | --- | --- |
| Windows | `%APPDATA%\LearnHarness` | The uninstall key electron-builder derives from the old appId: `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\77b5eb49-b765-518e-978c-2628b862e900` (also in braces), `DisplayName` "LearnHarness <version>" |
| macOS | `~/Library/Application Support/LearnHarness` | `LearnHarness.app` in `/Applications` or `~/Applications` whose bundle id is `com.learnharness.LearnHarness` |
| Linux | `$XDG_CONFIG_HOME/LearnHarness` or `~/.config/LearnHarness` | The deb package `learnharness`; AppImage files `LearnHarness-<version>-….AppImage` in `~/Applications`, `~/AppImages`, `~/Downloads`, `~/Desktop`, `~/.local/bin`, `~/bin`, `~`, and those a launcher entry in `~/.local/share/applications` points to |

A data folder counts when it has `data/` or `auth.json`. LearnHarness Vault's own AppImage has the same file name pattern; its version (above 0.6.2104 with a fork patch number) and its own path keep it out of the list. An AppImage kept in another folder is not found and stays; nothing breaks, the learner deletes the file.

The original counts as running while Chromium's lock in its data folder is held (`SingletonLock` naming a live process; on Windows a `lockfile` that cannot be opened).

## The copy

- **Checked first.** `preflight` reads the format stamps of the original's folder (graph `format.json`, each session, the settings record) and refuses data that a newer LearnHarness wrote, before anything is written. `tests/own-identity.test.ts` keeps the numbers equal to the ones in `src/core`. Today upstream 0.9.0 (like 0.6.1) writes chat 2, graph 1, settings 1; this build reads chat 2, graph 2, settings 1.
- **What is copied:** `data/`, `local/`, `auth.json`, every `<provider>-credentials.json`, and on Windows `vault-secrets.bin`. Not copied: Chromium's files (caches, cookies, local storage, its lock), logs, and symlinks.
- **How:** into `<userData>/.original-import.partial/`, then each item is renamed into place. Files this program already wrote there (a settings record and a device identity from a start that ended with "Not now") move to `<userData>/before-original-import-<time>/`. Nothing is deleted or overwritten. A failed copy leaves this program's folder as it was.
- **The original's folder is only read.** The original program works as before, until and after its removal.
- **Then the app starts as usual.** The server's start-up migrations (`src/server/stores.ts`: device-local split, prompt switches, custom endpoints) and the lazy graph format stamp bring the copy to this build's format, exactly as they did when the fork opened an upstream folder in place. With a vault account, `upgradeDataFolder` ([vault-migration.md](vault-migration.md)) runs before the first upload.
- **Decisions** are in `<userData>/original-install.json` (`data`: `copied` or `never`; `program`: `removed`, `kept` or `failed`).

**No merge.** The copy is offered only while this program has no sessions. A learner who chose "Not now" and then worked here keeps both folders; the original's sessions stay in its folder.

## Removing the program

| Kind | How | Data folder |
| --- | --- | --- |
| Windows (NSIS) | The key's `QuietUninstallString` (`"…\Uninstall LearnHarness.exe" /currentuser /S`); done when the key is gone | Stays: the uninstaller deletes app data only with `--delete-app-data`, and no release was built with `deleteAppDataOnUninstall` |
| macOS | The bundle goes to the trash | Stays |
| deb | `pkexec apt-get remove -y learnharness`, then `pkexec dpkg -r learnharness`; the system asks for the administrator password | Stays |
| AppImage | The file and a launcher entry pointing to it go to the trash | Stays |

A removal that fails is shown once with the reason and recorded as `failed`; the start-up flow does not try again (a password prompt at every start would be worse than the leftover program). Settings → General offers another try.

## Coming from an old fork build

1. Builds up to 0.6.2103 update to 0.6.2104 (the only version their feed offers, ADR 0008).
2. 0.6.2104 updates to the first LearnHarness Vault build. On Windows the installer starts the new program. The deb updater restarts 0.6.2104, which finds `/opt/LearnHarness Vault/learnharness-vault` and starts it instead of itself (`electron/identity-handover.cjs`). An AppImage is replaced in place.
3. LearnHarness Vault copies the data and removes the old program without questions. The device keeps its identity (`local/device.json` is copied), so the vault sees the same device.

## Verified, and not

- Unit tests on fakes for every system, and on data folders written by upstream 0.3.0, 0.4.1, 0.5.0, 0.6.1 and fork 0.3.6001, 0.3.8001, 0.4.2001 with each release's own store code (`tests/fixtures/migration/`).
- A deb built from this branch: package `learnharness-vault`, `/opt/LearnHarness Vault/learnharness-vault`, `learnharness-vault.desktop`; no file in common with the `learnharness` package.
- The copy on a real fork data folder (Linux).
- **Not yet run with real installers** (owner, 2026-12-15: released without them): on Windows, upstream 0.6.1 and fork 0.6.2104 in turn, then the new build (registry key, silent uninstall, the update from 0.6.2104); on Linux, the deb update from 0.6.2104 through the desktop updater (handover) and `pkexec` removal; on macOS, the bundle check and that `mac.artifactName` and `dmg.artifactName` give the file names `scripts/verify-release.ts` expects.
