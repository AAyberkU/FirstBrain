# Release Procedure

## When to cut a release

Since 0.4.2 a Full versioned release is optional. Every package change reaches an installed vault
through the Fast route (`scripts/local-update.mjs`, see `SETUP.md` section 8) after
`tests/run-all.mjs` passes for the exact source tree. Cut a release deliberately, only when the
maintainer decides one is needed. The difference is ceremony, not capability: a release bumps the version, adds a reviewed
migration edge, builds and archives an immutable artifact, and its updater absorbs whatever Fast
overlay is active on the predecessor installation.

Between releases the source keeps declaring the installed official version (`release/finalize`,
`release/manifest.template.json`, runtime `VERSION`, default configuration, and the version constants
in the runtime and scripts). Bumping them is the first step of cutting a release; Fast refuses a
source whose declared version differs from the installed one. `VERSION_SITES` in
`tests/node/helpers/next-release.mjs` lists every version literal (plus `package.json`). Then add the
reviewed edge `migrations/<from>-to-<to>/` (`migration.json` and `MIGRATION.md` from
`migrations/template/`), register it in `migrations/index.json`, and add the user-facing notes of the
release to `CHANGELOG.md`.

## Harnesses

Release 1.1.0, like every release since 0.4.0, supports two side-by-side harnesses over the same vault,
runtime, ledgers, and daily automatic-checkpoint gate. Claude Code is the primary harness; Kilo
support is an experimental adapter.

- **Kilo**: the production plugin under `.kilo/plugin`, commands under `.kilo/command`, and the
  doctor skill under `.kilo/skill`. Kilo CLI 7.8.1 is the tested version; when `harnesses.kilo.enabled`, another version is only a warning.
- **Claude Code**: `CLAUDE.md`, `.claude/settings.json` (hooks), `.claude/skills/brain-*`, and the
  Node adapter under `.brain/runtime/claude/`. Claude Code CLI 2.1.277 or later
  (`minimumClaudeCodeVersion`) is supported when `harnesses.claudeCode.enabled`.

Package-managed install paths are `AGENTS.md`, `CLAUDE.md`, and everything under `.kilo/`,
`.claude/`, `.brain/runtime/`, and `.brain/managed/`. Machine-local `CLAUDE.local.md` and
`.claude/settings.local.json` are user-owned and never shipped.

## Production plugin

The reviewed dependency-free source is `src/firstbrain.mjs`. The release builder consumes it by
default. `--plugin-path` remains available for an explicitly selected, separately reviewed `.mjs`;
the implementation is never taken from the reserved source payload slot.

The plugin and the Claude Code adapter must:

- use only verified harness APIs (Kilo 7.8.1 plugin APIs; Claude Code hooks and the `claude` CLI);
- use existing Kilo or Claude Code authentication and the configured models;
- import only relative dependency-free runtime modules included in this payload;
- never copy raw transcripts to the vault;
- validate summaries and compiled knowledge before direct persistence;
- require dynamic fail-closed tool enumeration and disable every returned ID (Kilo);
- avoid recursive model/plugin invocation;
- honor locks, durable deduplication, and the daily checkpoint limit;
- avoid network synchronization, remotes, Mem0, and persona behavior.

## Build

```sh
node scripts/build-release.mjs --output-directory <temp>/firstbrain-build
```

The output directory must not already exist unless `--force` is explicitly supplied. The builder:

1. copies the release documentation, scripts, migrations, data steps, payload, and finalize input;
2. inserts the selected plugin at the exact reserved path while retaining the Kilo 7.8.1 `.js`
   auto-load entry;
3. verifies that the finalize input contains the package version (`1.1.0`);
4. calculates SHA-256 and byte size for every output file except the manifest;
5. emits `release/manifest.json`, including each payload file's target-relative install path, its
   managed classification, `supportedKiloVersion`, and `minimumClaudeCodeVersion`;
6. re-reads and verifies every recorded digest.

`release/manifest.template.json` documents the envelope only. It is not accepted by the installer
and contains no file hashes. Only the generated `release/manifest.json` is a release manifest.

The build fails when the plugin is missing, has the wrong extension, is empty, or is located inside
the source package's reserved plugin path.

## Release validation

Run the source test suite with `node tests/run-all.mjs --gate full` (never the Quick or Minimal gate,
and never a skip override) and `FIRSTBRAIN_REQUIRE_KILO_SMOKE=1` on a machine with Kilo 7.8.1, so the
isolated plugin-load smoke test (no model request) must pass instead of being reported as skipped. The
suites use deterministic test doubles: `FIRSTBRAIN_TEST_KILO_EXE` for the Kilo CLI and
`FIRSTBRAIN_TEST_CLAUDE_EXE` (a `.mjs` run with `node`) for the Claude Code CLI; `tests/run-all.mjs`
clears inherited test doubles, fault injections, harness markers, and Git or Kilo overrides before
the suites run. Then run these from a new temporary empty target against the production build:

```sh
node <temp>/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs --mode plan --harness both --backup off --scheduled-doctor off --review off
node <temp>/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs --mode apply --harness both --backup off --scheduled-doctor off --review off
node <temp>/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs --mode verify
node <temp>/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs --mode finalize
# Restart Kilo in this temporary target without --pure, then:
node .brain/managed/scripts/brain-doctor.mjs --mode verify --harness kilo
# Start a Claude Code session in this temporary target, then:
node .brain/managed/scripts/brain-doctor.mjs --mode verify --harness claude-code
```

Release validation installs with `--harness both` so both adapters are checked, and with the
backup, scheduled-doctor, and review features off, so a temporary target creates no GitHub
repository and registers no operating-system schedule. A default
installation (`--harness claude`) never needs Kilo; with Kilo enabled it needs a working Kilo CLI
(another version than the tested 7.8.1 is only a warning). Installation only warns when Claude Code is absent or older than 2.1.277. Confirm that Git has no remote, `git status --porcelain` is empty, the baseline commit
contains `.firstbrain-version`, and the marker is exactly `1.1.0`.

Doctor resolves `--harness auto` (the default) to Claude Code when `CLAUDECODE=1` and to Kilo
otherwise, and prints the active and enabled harnesses and the installed version. Kilo checks run
only when Kilo is enabled; the strict 30-minute plugin-health rule and `KILO_PURE` apply only while
Kilo is the active harness. Claude Code checks run only when Claude Code is enabled: the adapter
self-check (`node .brain/runtime/claude/brain-claude.mjs verify`) must report `CLAUDE ADAPTER: READY`,
the adapter health record fails only when Claude Code is active and degraded or failed, and workspace
search coverage only warns about independent workspace repositories that the optional vault-root
`.ignore` does not re-include.

Validate the Full updater on temporary vaults. The generic updater and lifecycle tests
(`tests/node/updater*.test.mjs` and `tests/node/lifecycle.test.mjs`) need no archive: they build this
source as the predecessor, install it with its own installer, apply a real Fast overlay with its own
Fast route, and upgrade the vault to a synthetic next release built from a temporary copy of the
source (`tests/node/helpers/next-release.mjs`: every version site bumped, managed paths replaced,
added, and removed, a reviewed data step, and the reviewed edge). They cover a pending overlay
blocking every Full mode, an absorbed overlay with a failed Apply returning to the exact overlaid
bytes, Full Plan/Apply/Verify/Finalize, a Fast overlay of the next version and its rollback, an
injected failure after every Apply mutation, a kill at every Finalize boundary, interrupted
rollbacks, and Finalize recovery.

Upgrades from the actually published releases are tested by `.github/workflows/published-upgrade.yml`
on Windows, macOS, and Linux (on every push and pull request, when a release is published, and
weekly). It runs `node tests/published-upgrade.mjs --published <owner/repo>`, which downloads every
published release asset, proves that it equals the build of its tag, installs it with its own
installer, and upgrades it with this source: the Fast route, then the Full updater (through a
synthetic next release built from this source while the source still declares the published version;
through this source's own updater once it holds the reviewed edge from that version), with the
installed doctor after every step and a Fast `rollback --all` back to the published bytes. A release
without an asset is built from its tag. Run the same command locally before cutting a release (it
needs the `gh` CLI; `--release <extracted-dir>` and `--tag <tag>` check a single release instead).
Publish the release asset as a real zip archive (`tar -a -c -f firstbrain-X.Y.Z.zip firstbrain-X.Y.Z`
with bsdtar, or `Compress-Archive` on Windows); a plain `tar -cf` writes a tar archive whatever the
file name says, and the workflow warns about it.

The one-time 0.4.2-to-1.0.0 edge, which also moves a vault from the pre-1.0 identity to the
`firstbrain` identity, belongs to the 1.0.0 release: since 1.1.0 the source runs only its own edge,
so the legacy tests upgrade the archived 0.4.2 release with the updater of the archived (published)
1.0.0 release. Both archives are kept outside the public repository (`releases/0.4.2`,
`releases/1.0.0`); the tests skip without them. `tests/node/upgrade-legacy.test.mjs` and
`tests/node/upgrade-legacy-faults.test.mjs` replay the archive's manifest on temporary vaults, so
they need no PowerShell. `tests/node/upgrade-firstbrain.test.mjs` runs the edge on a live-shaped
0.4.2 vault with real-shaped generated memory and a PowerShell-formatted configuration, through every
stage, the doctor with the Claude Code harness, `--mode rollback`, identity-step faults, and a user
edit in the window; set `FIRSTBRAIN_TEST_LIVE_VAULT=<vault>` when running it directly (`node --test`)
to copy a few real daily files, people notes, `memory/threads.md`, `.gitignore`, and the
configuration layout of that vault into the temporary fixture (read-only; `tests/run-all.mjs` clears
the variable). `tests/node/identity-sweep.test.mjs` fails on any mention of the pre-1.0 identity in
the source tree or the built release that `tests/node/fixtures/identity-allowlist.json` does not
list with its exact count, and on any mention in documentation or other prose. Confirm that:

- the 36 kept predecessor managed paths were replaced, the 13 new ones created (including
  `.brain/runtime/lib/identity.mjs` and `.kilo/plugin/firstbrain.{mjs,js}`), and the 6 removed paths
  (the four PowerShell doctor and checkpoint files and the two Kilo plugin files under their pre-1.0
  names) are absent and staged as deletions by the upgrade commit;
- `.brain/config.json` changed only `brainVersion` and gained `"language": "Turkish"` directly after
  it when it had no `language` key, keeping every other value and position (`harnesses`, model
  values, `git.backup`, and `secrets`); the file is rewritten as two-space JSON;
- the identity data step moved every generated marker line of the legacy family and the
  processed-daily ledger `$schema` to `firstbrain` at equal file size, no legacy marker line remains,
  the ledger's processed pairs are unchanged, and `.ignore`, knowledge, archives, thread IDs,
  machine-local Claude Code files, and a `generated-images/` folder an older template created are
  byte-identical;
- `.firstbrain-version` is `1.0.0`, the legacy version marker is gone from the working tree and from
  `HEAD`, and the update journal and backups were written under `<LocalAppData>/FirstBrain` only;
- a missing or old Claude Code CLI produced only a warning during the upgrade;
- an intact active DEV overlay was absorbed and its ledger retired, and a pending overlay blocked
  every updater mode until it was recovered.

The source package, built release, and installed vault remain distinct roles; building does not
upgrade an installed vault. An archived release is immutable build input for tests only and must
never be edited or copied into a new release artifact. After a release is validated and reviewed,
the maintainer archives the exact built artifact outside the public repository (the git-ignored
`releases/<version>` folder of the development checkout).

## Artifact policy

Do not distribute the unbuilt source tree as an installable release. Do not distribute a manifest
generated with the test fixture plugin. Do not place reference sources or tests in the vault.
