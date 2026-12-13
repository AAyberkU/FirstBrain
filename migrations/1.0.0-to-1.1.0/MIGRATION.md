# Migration 1.0.0 to 1.1.0

This is the only reviewed predecessor edge for FirstBrain 1.1.0. It is a plain package upgrade: the
predecessor already carries the `firstbrain` identity and the `.firstbrain-version` marker, so the
spec declares no `identity` block, and no vault data needs transforming, so it declares no
`dataSteps`. Your notes, summaries, threads, knowledge, configuration choices, and history are kept.

Each release upgrades from exactly one predecessor. A 0.4.2 vault is upgraded to 1.0.0 with the 1.0.0
release's own updater first (the frozen `migrations/0.4.2-to-1.0.0/` edge belongs to that release);
the 1.1.0 updater refuses any other version with
`No reviewed migration exists from '<version>' to 1.1.0.`

## Managed paths

The predecessor set (`replaceManagedPaths` plus `removeManagedPaths`) is exactly the 49 managed paths
of the published 1.0.0 release, which is also the target set of the frozen 0.4.2-to-1.0.0 edge.

- `replaceManagedPaths`: all 49 managed paths of 1.0.0, in sorted order. Each is replaced only when its
  current bytes match the installed 1.0.0 manifest, or exactly its record in an intact DEV overlay
  ledger, after a verified external backup of the current bytes. Paths whose bytes did not change
  since 1.0.0 are replaced with identical bytes; listing them keeps the reviewed set exact.
- `addManagedPaths` (4, create-only):
  - `.brain/runtime/claude/usage.mjs`: the built-in plan usage reader and usage gate;
  - `.brain/runtime/claude/token-report.mjs`: the session token report;
  - `.brain/runtime/claude/keepwarm.mjs`: the optional per-session prompt-cache keep-warm;
  - `.claude/skills/brain-keepwarm/SKILL.md`: the keep-warm skill.

  Each is created only when absent; a path an absorbed overlay already added is replaced from its
  backed-up overlay bytes instead. Apply creates `.claude/skills/brain-keepwarm/` and rollback removes
  it again when it is empty.
- `removeManagedPaths`: none.

The target release managed set equals `replaceManagedPaths` plus `addManagedPaths` (53 paths).

## Configuration

`mutableConfig` is the version-only variant: `brainVersion` changes from `1.0.0` to `1.1.0` in place,
and every other property keeps its exact value and position. The source configuration must pass the
accepted 1.0.0 contract, which includes the optional `language`, `git.backup`, and `secrets` keys and
the optional `maintenance`, `search`, `review`, and `keepWarm` blocks a Fast change after 1.0.0 may
have added; each is preserved exactly when present and stays absent when absent.

The upgrade turns no feature on. Since 1.1.0 a fresh installation turns the private backup remote,
the secrets vault, the scheduled doctor, the auto-hint, and the monthly brain-review on by default
after asking; an upgraded vault keeps its own choices instead. The first Claude Code session start
after the upgrade shows one notice listing the features that are off in the vault, the agent offers
them once, and only the features the user accepts are enabled. The updater never registers or removes
an operating-system schedule.

## Data

No data step runs. The processed-daily ledger, every daily summary, the generated continuity, person
and people-index blocks, `.gitignore`, `.ignore`, and `.obsidian` are byte-identical after the
upgrade; Verify proves the daily identity set and the ledger unchanged.

## DEV overlay

`devOverlay` absorbs an active, intact Fast overlay of 1.0.0 (ledger schema 1 or 2, package
`firstbrain`, hash-bound to the exact installed 1.0.0 manifest): backups capture the overlaid bytes,
Apply retires the ledger as a journaled mutation, a rollback restores it, and Finalize leaves official
1.1.0 bytes and no ledger. A ledger that records an applied data step is refused, because this edge
declares none; roll that overlay back first. A pending or interrupted overlay transaction blocks
every updater mode until the Fast route that applied it recovers it
(`node scripts/local-update.mjs --mode rollback` from that source).

## Preconditions and gates

- The release manifest identity is `firstbrain 1.1.0`, it declares the minimum Claude Code version,
  and every release file hash passes before mutation.
- The installed manifest is exactly `firstbrain 1.0.0`, the working and committed
  `.firstbrain-version` are exactly `1.0.0`, and no Brain-root Git remote exists other than the
  configured `git.backup` remote with exactly its URL and no push URL.
- Every current managed file matches its installed record, or its overlay ledger record.
- When Kilo is enabled, the Kilo CLI and the configured model references are checked without a model
  request (another version than the tested 7.8.1 is a warning); keep Kilo stopped from Apply through
  Finalize. When Claude Code is enabled, a missing or older-than-2.1.277 CLI is only a warning.

## Apply, Verify, Finalize, and rollback

Apply writes the pending marker, replaces the 49 paths, creates the 4 additions, retires an absorbed
overlay ledger, and writes the configuration last, journaling each mutation with a verified external
backup under `<LocalAppData>/FirstBrain`. Verify proves every target managed hash, the retired ledger,
the unchanged ledger and daily identity set, and hybrid workspace ownership while the marker and the
installed manifest still say 1.0.0. Finalize rejects unrelated Git changes, stages only upgrade-owned
paths, commits the exact journaled tree as FirstBrain Updater (`Upgrade FirstBrain 1.0.0 to
1.1.0`), writes the 1.1.0 installed manifest, and writes `.firstbrain-version` last.

A handled Apply failure, or `update.mjs --mode rollback` in the Applied or Verified state, restores
every replaced byte and the configuration, deletes the created files (and the created skill folder),
and restores an absorbed overlay ledger. Once the upgrade commit exists, rollback is refused.

## Fixture coverage

The generic updater machinery this edge uses (replacements, create-only additions, overlay
absorption, faults after every Apply mutation and at every Finalize boundary, recovery, and rollback)
is tested on a synthetic next release built from this source (`tests/node/helpers/next-release.mjs`).
`tests/node/json-validation.test.mjs` and `tests/node/build-release.test.mjs` pin the exact path
lists, the counts (49 replaced, 4 added, 0 removed), the version-only configuration contract, and
that the frozen edge's target set equals this edge's predecessor set.
`tests/published-upgrade.mjs` upgrades the published 1.0.0 release with this source's own updater.
