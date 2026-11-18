# The fork has its own install identity

Status: Accepted (2026-11-18), implemented on `feat/own-identity`, not released. It ships in the first release after 0.6.2104.

Until 0.6.2104 the fork was built with upstream's install identity: appId `com.learnharness.LearnHarness`, product name `LearnHarness`, package name `learnharness`. The systems therefore saw one program:

- A fork installer replaced an upstream install without asking (same NSIS uninstall key and folder on Windows, same bundle on macOS, same deb package).
- Both programs used one data folder. The fork raises the graph format stamp from 1 to 2 at the first graph write, and upstream refuses stamp 2. Trying the fork once ended the upstream install.
- An upstream release once replaced a fork build through the updater (the reason for the fork feed, 2026-10-24).

## Decision

The fork is its own program, **LearnHarness Vault**.

| | Original (upstream, fork up to 0.6.2104) | This fork from the next release |
| --- | --- | --- |
| appId | `com.learnharness.LearnHarness` | `io.github.znerual.learnharness` (the Android app's id) |
| Product name | `LearnHarness` | `LearnHarness Vault` |
| Package name | `learnharness` | `learnharness-vault` (`extraMetadata.name`) |
| Desktop file | `learnharness.desktop` | `learnharness-vault.desktop` (`extraMetadata.desktopName`) |
| userData | `LearnHarness` | `LearnHarness Vault` |
| Windows program | `%LOCALAPPDATA%\Programs\learnharness\LearnHarness.exe` | `%LOCALAPPDATA%\Programs\learnharness-vault\LearnHarness Vault.exe` |
| macOS program | `LearnHarness.app` | `LearnHarness Vault.app` |
| deb program | `/opt/LearnHarness/learnharness` | `/opt/LearnHarness Vault/learnharness-vault` |

The package name must change with the product name. app-builder-lib takes the per-user NSIS folder, the deb package name, the Linux executable and (through `desktopName`) the desktop file from `package.json`, not from `productName`. With only the product name changed, the Windows installer writes into the original's folder, and dpkg refuses the deb because both packages carry `/usr/share/applications/learnharness.desktop`. `package.json` itself keeps `name: learnharness`; the build replaces it.

Installer file names stay `LearnHarness-<version>-…` (a literal `artifactName` per target). The update feed, the vault host's publish scripts, the release check and the website name them.

Texts inside the app stay "LearnHarness". Only what the operating system sees changes.

## Consequences

**The new program installs beside the original.** At its first start it finds the original (`electron/original-install.cjs`) and, with the learner's consent, copies the data and removes the original program. [original-install-migration.md](../original-install-migration.md) describes the flow.

**Old fork builds need a way across.** Their updater installs the new program beside them. The deb updater then restarts the program it was started from, the old build, which finds the same update again. So:

- 0.6.2104, the last build with the shared identity, looks for the new program at every start and starts it instead of itself (`electron/identity-handover.cjs`). The install paths in the table are baked into that build; `tests/own-identity.test.ts` holds this branch's configuration to them.
- 0.6.2104 is that build because 0.6.2103 was published (2026-11-18) before the handover existed.
- Every device must take 0.6.2104 before any later build. The vault host's feed `/updates/` is frozen at 0.6.2104 (learnharness-vault `publish-update.sh --legacy` refuses every other version); 0.6.2104 and later builds read `/updates/2/`. The fork's GitHub releases feed gets 0.6.2104 as its last release, with the vault host's feed baked in, and no release after it.
- A build older than 0.6.2104 that receives a new-identity deb by another route (installed by hand) is not harmed: both programs then exist side by side, and the new one removes the old one.

**Old fork builds are moved without a question.** The learner already chose this fork. The new program copies the data and removes the old build silently; only failures are shown. Whether the original is an old fork build is decided by its version (the fork counts in the patch, from 1000; versions up to 0.6.2104 are the shared identity), or, when no program is found, by the device identity in its data folder.

**Secrets bound to the app name do not move on Linux and macOS.** `vault-secrets.bin` is encrypted with a key that the system keyring files under the app name. On Windows (DPAPI, bound to the user) it is copied. Elsewhere the vault asks for one new sign-in. Upstream has no such file.

**The development profile moves** from `LearnHarness-dev` to `LearnHarness Vault-dev`. Nothing migrates it; rename the folder by hand.

## Rejected

- **Keep the shared identity, ask before upgrading the data in place.** The installer has already replaced upstream's program by then, so there is nothing left to ask permission for.
- **`Conflicts: learnharness` in the new deb.** It solves the updater's restart without a bridge release, but removes an upstream deb without asking.
- **A product name change alone.** See above: the installers would still collide.
