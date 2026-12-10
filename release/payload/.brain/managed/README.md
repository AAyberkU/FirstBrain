# Managed Files

This directory contains package-managed operational files. The installer creates
`installed-manifest.json` here after copying the release payload. Doctor and updater use that
manifest to detect missing or modified runtime/control files for both harnesses: `AGENTS.md`,
`CLAUDE.md`, `.kilo/`, `.claude/`, `.brain/runtime/`, and `.brain/managed/`. Editable seed Markdown,
templates, `.gitignore`, `.ignore`, machine-local `CLAUDE.local.md` and `.claude/settings.local.json`,
and `.brain/config.json` are intentionally not hash-managed after installation; configuration is
validated by policy instead.

`scripts/brain-doctor.mjs` accepts `--mode plan|verify|integrity` and `--harness auto|kilo|claude-code`
(run it as `node .brain/managed/scripts/brain-doctor.mjs` from the vault root);
`scripts/brain-checkpoint.mjs` creates a requested checkpoint (`--mode manual`). Both need Node.js
20.11 or later.
Auto selects Claude Code when `CLAUDECODE=1` and Kilo otherwise. Kilo checks run only when
`harnesses.kilo.enabled`; Claude Code checks (adapter self-check, adapter health, workspace search
coverage) run only when `harnesses.claudeCode.enabled`. Stale health for the inactive harness is a
warning, not a failure. `Integrity` runs only the manifest, DEV overlay ledger, managed-hash, and
configuration checks; the Fast route uses it right after Apply. Doctor prints the installed version,
for example `1.0.0 + DEV overlay 1a2b3c4d (layer 1, source commit 0123abc)`.

During the 0.4.2 to 1.0.0 upgrade, Apply deliberately retains the predecessor manifest, replaces the
38 kept predecessor managed files (from their current, possibly overlaid, bytes), creates the 10
new ones (the review tools and the Node doctor and checkpoint), removes the four PowerShell doctor
and checkpoint files of 0.4.2 (backed up first), runs the two reviewed data steps where they still
change something, retires an absorbed DEV overlay ledger as a journaled mutation, preserves the
hybrid `.gitignore` policy and the exact processed-daily ledger, and changes only `brainVersion` in
the configuration while preserving every other value, including the `harnesses`, `git.backup`, and
`secrets` blocks. Finalize records an owner-bound `Finalizing` state and verified index backup
before promoting the target manifest. It stages the changed and removed paths through an external
alternate index and journals the expected commit tree.
Restart reconciliation restores only recognized source-index state, resumes only the exact target
tree, or completes an exact promoted marker; unknown staged content or a substitute commit fails
closed.

A Fast DEV overlay never edits `installed-manifest.json`, `.brain/runtime/VERSION`, or the version
marker. Its hash-bound ledger (`.brain/runtime/state/dev-overlay.json`, schema 2) records, relative to
this manifest, every managed path the overlay replaced, added, or removed, plus the data steps it
applied, and stacked layers chain through `previousRevisionSha256`. Its `testGate` records which
source test gate the latest layer passed, or an explicit user-approved `--skip-tests` or
`--skip-slow-tests` override; doctor reports it as an informational `DEV overlay test gate` row. Doctor accepts overlaid bytes,
including an overlaid Doctor or `.claude/settings.json`, only when they match the ledger, and fails on
a removed path that reappears.

Do not store user notes, credentials, transcripts, or editable configuration here. User policy
belongs in `.brain/config.json`; durable data belongs in the root Markdown folders, and credentials
belong only in `secrets/` when `secrets.mode` is `vault`.
