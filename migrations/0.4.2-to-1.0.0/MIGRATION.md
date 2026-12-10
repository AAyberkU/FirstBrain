# Migration 0.4.2 to 1.0.0

This is the only reviewed predecessor edge for FirstBrain 1.0.0. The edge does two things at once.

- **Identity.** A 0.4.2 vault carries the pre-1.0 identity (package id `kilo-brain`); 1.0.0 uses
  `firstbrain`. The generated markers in vault data, the processed-daily ledger identity, the Kilo
  plugin file names, the root version marker, the Git identities of the package tools, the
  environment variables, and the external state folder all move to the `firstbrain` identity. Your
  notes, summaries, threads, and history are kept; only the package's own identity tokens change.
- **Node.js only.** Release 1.0.0 retires PowerShell: the installer, updater, Fast route, release
  builder, package doctor, test runner, vault doctor, and vault checkpoint are Node.js modules
  (Node.js 20.11 or later, built-ins only), so the package runs on Windows, macOS, and Linux.
  Installed 0.4.2 vaults already received the Node doctor and checkpoint, the thread and knowledge
  review tools, and both earlier data steps through the Fast route; this edge makes them official and
  removes the PowerShell doctor and checkpoint files.

Each release upgrades from exactly one predecessor. A vault older than 0.4.2 is upgraded release by
release with each earlier release's own updater first (the updaters up to 0.4.2 are Windows
PowerShell scripts); the 1.0.0 updater refuses it with
`No reviewed migration exists from '<version>' to 1.0.0.`

## Identity

The spec declares the predecessor identity:

```json
"identity": {
  "fromPackage": "kilo-brain",
  "fromVersionMarker": ".beyin-version",
  "toVersionMarker": ".firstbrain-version"
}
```

The legacy identity is accepted only on the predecessor side of this edge: the installed 0.4.2 manifest
and an absorbed overlay ledger must say `kilo-brain`, and the working and committed `.beyin-version`
must say `0.4.2` while `.firstbrain-version` does not exist yet. Everything the upgrade produces
says `firstbrain`, and every check after the upgrade (the installer, the Fast route, the doctor, the
adapters, and a later updater) accepts only the new identity.

| Before (0.4.2) | After (1.0.0) |
| --- | --- |
| Package id `kilo-brain` (manifests, journals, ledgers) | `firstbrain` |
| `<!-- kilo-brain:...` and `# kilo-brain:...` generated markers | `<!-- firstbrain:...` and `# firstbrain:...` |
| `kilo-brain://processed-daily/v1` ledger `$schema` | `firstbrain://processed-daily/v1` |
| `.kilo/plugin/kilo-brain.js`, `.kilo/plugin/kilo-brain.mjs` | `.kilo/plugin/firstbrain.js`, `.kilo/plugin/firstbrain.mjs` |
| `.beyin-version` | `.firstbrain-version` |
| `Kilo Brain Installer/Updater <kilo-brain@localhost>` | `FirstBrain Installer/Updater <firstbrain@localhost>` |
| `KILO_BRAIN_*` environment variables | `FIRSTBRAIN_*` |
| `%LOCALAPPDATA%\KiloBrain\{transactions,backups,test-passes}` | `%LOCALAPPDATA%\FirstBrain\...` |

The Kilo harness keeps its own names (`.kilo/`, `kilo.json`, `KILO_PURE`, the Kilo CLI variables, the
`brain-*` commands and skills). Git history, earlier commits and their authors, and the release
archives under `releases/` are never rewritten.

## Managed paths

The predecessor set (`replaceManagedPaths` plus `removeManagedPaths`) is exactly the 42 managed paths
of the released `releases/0.4.2` archive.

- `replaceManagedPaths`: the 36 kept managed paths. Each is replaced only when its current bytes match
  the installed 0.4.2 manifest, or exactly its record in an intact DEV overlay ledger, after a
  verified external backup of the current bytes.
- `addManagedPaths`: `.brain/managed/scripts/brain-checkpoint.mjs`,
  `.brain/managed/scripts/brain-doctor.mjs`, `.brain/runtime/doctor/brain-common.mjs`,
  `brain-doctor-core.mjs`, `compat.mjs`, `dev-overlay.mjs`, `safety.mjs`, and `table.mjs` (the Node
  doctor and checkpoint), `.brain/runtime/knowledge-review.mjs` and
  `.brain/runtime/thread-review.mjs` (the manual review tools), the runtime identity module
  `.brain/runtime/lib/identity.mjs` (the two marker families, imported by the runtime, the doctor, and
  the checkpoint), and the renamed Kilo plugin `.kilo/plugin/firstbrain.js` and
  `.kilo/plugin/firstbrain.mjs`: 13 paths. Each is created only when absent; a
  path an absorbed overlay already added is replaced from its backed-up overlay bytes instead.
- `removeManagedPaths`: `.brain/managed/scripts/brain-checkpoint.ps1`,
  `.brain/managed/scripts/brain-doctor.ps1`, `.brain/runtime/powershell/Brain.Common.ps1`,
  `.brain/runtime/powershell/Brain.Doctor.ps1`, and the old Kilo plugin `.kilo/plugin/kilo-brain.js`
  and `.kilo/plugin/kilo-brain.mjs`. Apply backs up their current (possibly overlaid) bytes, deletes
  them, and removes `.brain/runtime/powershell/` after journaling it, because it is then empty.
  Rollback recreates the files and the directory byte-for-byte, Verify proves they stay absent, and
  Finalize commits their deletion.

The old and new plugin files change in one journaled transaction while Kilo is stopped, so Kilo never
loads both plugins. The target release managed set equals `replaceManagedPaths` plus
`addManagedPaths` (49 paths).

## Data steps

`dataSteps` declares, in this order, `2026-10-25-recent-sessions`,
`2026-10-25-knowledge-duplicate-sections`, and `2026-12-10-firstbrain-identity`. The identity step
must be last, so it also renames markers in files the earlier steps create.

The first two are the steps the Fast route delivered to 0.4.2 vaults. When an overlay already applied
them they are no-ops, and declaring them lets the updater absorb an overlay ledger that records them;
their `step.json` bytes (still `package: kilo-brain`) are frozen, because ledgers record their
SHA-256. On a vault that never received them, Apply runs them: the recent-sessions step creates
`memory/recent-sessions.md` from the validated daily summaries (and deletes the retired
`memory/last-session.md` only while it carries the generated-continuity block; the 0.4.2 template has
none, so it is kept), and the knowledge step cleans duplicate sections in compiled notes. A created
file is journaled as `data-create` (rollback deletes exactly those bytes), a deleted file as
`data-delete` (backed up, recreated by rollback), and Finalize commits both. A created file that the
user-owned `.gitignore` ignores is refused before mutation.

### The identity step

`2026-12-10-firstbrain-identity` runs the `identity-markers` operation over exactly these targets:
`memory/daily/*.md`, `memory/threads.md`, `memory/recent-sessions.md`,
`memory/processed-daily.json`, `people/*.md`, and `.gitignore`. A line is rewritten only when the
whole line (without its terminator and one trailing carriage return) is one of:

- a daily summary marker `<!-- kilo-brain:summary-entry:begin|end eventId=... sourceDigest=... -->`;
- a continuity marker `<!-- kilo-brain:generated-continuity:start|end -->` in `memory/threads.md` or
  `memory/recent-sessions.md`;
- a person block marker `<!-- kilo-brain:generated-person:start|end -->` in a people note, or the
  people-index marker `<!-- kilo-brain:generated-people-index:start|end -->` in `people/_index.md`;
- a `.gitignore` workspace marker `# kilo-brain:workspace-independent:start|end`, or the seeded
  comment `# Kilo Brain local runtime state` (exact line, only when it occurs once; it becomes
  `# FirstBrain local runtime state`).

In `memory/processed-daily.json` the string `"kilo-brain://processed-daily/v1"` must occur exactly
once and be the top-level `$schema`; it becomes `"firstbrain://processed-daily/v1"`, and the
`processed` pairs are untouched.

Only the 10 bytes of the family token change (`kilo-brain` becomes `firstbrain`, `Kilo Brain` becomes
`FirstBrain`), so every file keeps its size, line endings, byte-order mark, and every other byte.
Thread IDs, tags, paths, and prose that merely mention `kilo-brain` are never matched. The renderer
(`scripts/lib/identity-markers-step.mjs`) computes the candidates; the engine then checks each one
independently: it must be exactly the token rename, and every target that still has a legacy marker
must be listed.

The step refuses before any change, naming every offending file, when a target has a line that the
runtime would read as a legacy marker of its file kind, or that starts like one (`<!-- kilo-brain:`,
or `# kilo-brain:` in `.gitignore`), without being an exact marker line (indented, trailing spaces,
inline in prose, a marker of another kind); a marker pair that mixes the two families; a people note
or people index whose generated block would not be exactly one start and one end marker of one family
afterwards; non-UTF-8 bytes in a file that contains `kilo-brain` or `Kilo Brain`; or a ledger whose
old identity is not exactly its top-level `$schema`. Headings and prose that only mention the name
(for example `## kilo-brain: notes`) never refuse. An exact marker line inside a fenced code block is
renamed like any other, because the runtime also counts it as a marker. The runtime already treats
every refused line as malformed, so the doctor must be healthy before the upgrade. The renderer also
parses each daily file with the 1.0.0 runtime before and after the rename and refuses a file whose
ordered summary entries would differ. The step is idempotent and stays in the data-step catalog: a
later Fast Plan on a 1.0.0 vault re-runs it as the repair path for legacy files restored from history
(until an active overlay ledger records it; after that the runtime still heals regenerated blocks and
the doctor's `Legacy identity markers` row reports the rest), and it is a no-op otherwise.

The identity step is the only data step that may change `.gitignore` and the processed-daily ledger.
Verify refuses while any legacy marker line remains, so a half-applied rename can never be finalized.
The 1.0.0 runtime and doctor read both marker families for all of 1.x and write only `firstbrain`;
regenerated blocks heal themselves.

## Active and pending DEV overlays

`devOverlay` declares the policy: an active overlay is absorbed and a pending one blocks.

- A pending or interrupted overlay transaction (`.brain/runtime/state/dev-overlay-pending.json`)
  blocks every updater mode. Recover it first with the Rollback of the Fast route that applied it.
- An active ledger must be intact: bound to the exact SHA-256 of the installed 0.4.2 manifest and its
  version, with package `kilo-brain` and a valid revision digest, and every overlaid file must hold
  exactly its recorded bytes. Every data step it records must be declared, with identical spec bytes,
  in `dataSteps`.
- The updater backs up the current (overlaid) bytes, so a handled failure, `--recover-previous`,
  `--mode rollback`, or an interrupted Apply returns to the exact overlaid state. Apply retires the
  ledger as a journaled mutation; Finalize leaves the official 1.0.0 bytes and no ledger. A path an
  overlay removed is recreated create-only (or, for a path this edge removes, its uncommitted deletion
  is committed); a path an overlay added outside the release is backed up and removed.

## Configuration

The mutable-config contract is version-and-defaults: `changedProperties` is `brainVersion` and
`addedWhenAbsent` is `{ "language": "Turkish" }`. The source `.brain/config.json` must satisfy the
0.4.2 accepted contract, including the `harnesses` block and, when present, the optional
`git.backup` block and the optional top-level `secrets` block (exactly `{ "mode": "block" }` or
`{ "mode": "vault" }`). The migrated file changes `brainVersion` to `1.0.0` and adds
`"language": "Turkish"` directly after it, because every 0.4.2 vault was instructed to reply in
Turkish; the main agent keeps replying in the same language. Every other property keeps its value
and position: the `harnesses` block (both enabled flags, whatever the 1.0.0 installer default is),
every Kilo and Claude Code model value, and the optional `secrets` and `git.backup` blocks. The file is
written back as two-space JSON, so the layout the 0.4.2 PowerShell tools wrote (`"key":  value` with
deep indentation) is normalized; no value changes. Change `language` later by editing
`.brain/config.json` (a language name such as `English`; absent means English).

The Brain-root Git remote policy is unchanged: only the configured backup remote, with exactly its
configured URL and no push URL, may exist.

## Runtime gates

When the configuration enables Kilo, the Kilo CLI and model-catalog gate applies and blocks the
upgrade on failure; a Kilo version other than the tested 7.8.1 is reported as a warning and never
blocks. When it enables Claude Code, the updater probes `claude --version` (2.1.277 or later) and only
warns. No check makes a model request. Kilo must remain stopped from Apply through Finalize.

## Transaction and rollback

The 1.0.0 tools keep their journals and backups under `%LOCALAPPDATA%\FirstBrain`. The old
`%LOCALAPPDATA%\KiloBrain` root is never written or migrated; Plan and Apply only read it and refuse
while it records unfinished work for this vault (an `update.lock` directory, or an install, update,
or DEV overlay journal that is neither `Complete` nor `RolledBack`), because a 0.4.2 tool still
running there would not be excluded by the new target lock. Keep the old root until the upgrade is
finalized and verified: a rollback returns to 0.4.2, whose own tools use it.

Apply holds the runtime write locks from the data-step evaluation through the last data promotion,
so Brain automation cannot write a daily file in between. It writes the package-update pending marker
first and journals every mutation before it happens (order: replacements, additions, removals,
overlay orphans, data-step files, the overlay ledger, the configuration). The 0.4.2 marker and
installed manifest remain authoritative through Verify.

`--mode rollback` undoes an Applied or Verified update before Finalize: it holds the same locks and
restores every journaled destination from its verified backup, as a failed Apply does. It also
completes an interrupted rollback or an abandoned Apply. Once Finalize has created the upgrade commit,
rollback is refused and only Finalize can complete the update. A data-step file edited after Apply
(for example a people note edited in Obsidian) is never overwritten: if the identity step renamed it,
its `firstbrain` markers are renamed back in place so 0.4.2 never sees a block it does not recognize;
any other edited file keeps its bytes. Either way a copy of the live bytes is saved beside the backups
and a warning names it and the pre-update backup.

Finalize stages only the changed and removed paths through an external alternate index (never the
ignored overlay ledger), adds `.firstbrain-version` (1.0.0) and the deletion of `.beyin-version` to the
same commit, and commits the exact journaled tree as `FirstBrain Updater <firstbrain@localhost>` with
the message `Upgrade to FirstBrain 1.0.0 from Kilo Brain 0.4.2`. It then promotes the 1.0.0 installed
manifest, writes `.firstbrain-version` last (create-only; this write is the commit point), and finally
deletes `.beyin-version` while it still holds exactly `0.4.2`. An interrupted Finalize resumes on the
next run of any mode: before the marker write it completes the marker promotion, and after it only
the deletion of the old marker remains (the doctor warns while both markers exist).

The upgrade commit contains every file the identity step renamed. Portable memory and knowledge
(apart from the declared data steps), `.ignore`, and machine-local Claude Code files
(`CLAUDE.local.md`, `.claude/settings.local.json`) are not modified.

## After the upgrade

Restart Kilo without `--pure` when Kilo is used, start a new Claude Code session when Claude Code is
used (it loads the renamed instructions and refreshes the adapter health record), and run the
installed doctor (`node .brain/managed/scripts/brain-doctor.mjs --mode verify`). Until the first
hook or Kilo start rewrites them, health records with the old ids are reported as warnings.

Update integrations of your own: an external tool that sets `KILO_BRAIN_INTERNAL=1` keeps working
(the adapter honors it through 1.x), but should set `FIRSTBRAIN_INTERNAL=1`; any other `KILO_BRAIN_*`
variable is no longer read, and a legacy root override such as `KILO_BRAIN_TRANSACTION_ROOT` set
without its `FIRSTBRAIN_*` replacement makes the tools refuse. After a verified upgrade you may delete
`%LOCALAPPDATA%\KiloBrain` and `%TEMP%\kilo-brain-claude-model` by hand. Your own notes, thread IDs,
and tags that mention the pre-1.0 name are history and stay as they are.

From then on every source change reaches the vault through `node <source>/scripts/local-update.mjs`
(Plan, Apply, Verify) after `node <source>/tests/run-all.mjs` passes for the exact source tree.

## Changed command lines and messages

Every entry point accepts only GNU-style flags (`--mode plan`, `--skip-tests`); the single-dash flags
of the PowerShell scripts (`-Mode Plan`, `-SkipTests`) are refused as unknown arguments. Flag names
and mode values stay case-insensitive. Messages that named a PowerShell script or flag now name the
Node entry point:

| 0.4.2 wording | 1.0.0 wording |
| --- | --- |
| `local-update.ps1 -Mode Rollback` (Fast, Full, doctor) | `local-update.mjs --mode rollback` |
| `tests/run-all.ps1` and `-Gate Quick (or Full)` | `tests/run-all.mjs` and `--gate quick (or full)` |
| `-SkipTests`, `-SkipSlowTests`, `-All` | `--skip-tests`, `--skip-slow-tests`, `--all` |
| `-RecoverPrevious is valid only with -Mode Apply.` | `--recover-previous is valid only with --mode apply.` |
| `run build-release.ps1 with the reviewed plugin` | `run build-release.mjs with the reviewed plugin` |
| `-GeneratedPath` (checkpoint) | `--generated-path` |
| `Active harness: ClaudeCode (selected with -Harness)` | `... (selected with --harness)` |
| PowerShell parameter-binding errors (`Cannot validate argument on parameter 'Mode'...`) | `Invalid --mode value '<value>'; expected ...`, `Missing a value for --<flag>.`, `--<flag> is specified more than once.` |
| `Finalize` output `Git remotes: 0` (always) | the actual count (0, or 1 with a configured backup remote) |

`scripts/update.mjs` also accepts `--mode rollback` (see above), `scripts/install.mjs` accepts
`--language <name>` (default English) and `--harness claude|kilo|both` (default `claude`: a fresh
installation enables only Claude Code and needs no Kilo CLI) for a fresh installation, and a release
build is written to `firstbrain-<version>`.

The test gate accepts only a pass recorded by `tests/run-all.mjs`; records of the retired
`tests/run-all.ps1` no longer satisfy it, and the Full baseline lives in `<key>.full.json`.

## Fixture coverage

`tests/node/lifecycle.test.mjs` replays the immutable 0.4.2 archive (no PowerShell needed), proves a
pending overlay blocks every mode, absorbs an overlay shaped like a live 0.4.2 vault (replaced runtime,
plugin, instruction, and PowerShell files, both review tools added, both data steps applied, an
enabled `git.backup` remote, and the secrets vault mode), injects an Apply failure after the ledger is
retired and verifies the exact overlaid bytes return, completes Plan, Apply, Verify, and Finalize with
the removals committed and both configuration blocks preserved, overlays formerly Full-only paths with
the 1.0.0 Fast route and rolls them back, and refuses a 0.4.1 vault. `tests/node/upgrade-firstbrain.test.mjs`
replays a live-shaped 0.4.2 vault (200 legacy summary entries in six daily files, one about 350 KB,
one CRLF, one without a final newline; continuity, person, and people-index blocks; non-ASCII people
notes, one with a byte-order mark; the workspace block and seeded comment in `.gitignore`; a
PowerShell-formatted configuration with `git.backup` and the secrets vault mode) through every stage,
the doctor with the Claude Code harness, the post-upgrade runtime and checkpoint, `--mode rollback`
after Apply and after Verify, faults injected in the identity step and at the plugin rename, a
terminated rollback, a user edit between Apply and Finalize, and the old-root guard.
`tests/node/updater-finalize-faults.test.mjs` terminates Finalize at every boundary, the new
`legacy-marker-removed` one included, and `tests/node/identity-markers-step.test.mjs` proves on shared
vectors that the renderer and the engine produce byte-identical renames and the same refusals.
`tests/node/updater*.test.mjs` cover the generic gates, the removal faults and recovery,
configuration preservation (including invalid `secrets` and `git.backup` blocks), and the data-step
creation on a vault without an overlay.
