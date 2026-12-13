---
name: brain-doctor
description: Read-only health and integrity check for a FirstBrain vault. Use when the user says brain doctor, asks whether memory automation is healthy, or reports missing summaries, compilation, or checkpoints.
---

# Brain Doctor

Work from the vault root (the folder with `AGENTS.md`, `.brain/config.json`, and `.firstbrain-version`);
do not search parent directories for another vault.

1. ``node .brain/managed/scripts/brain-doctor.mjs --mode plan``
2. ``node .brain/managed/scripts/brain-doctor.mjs --mode verify``

The doctor needs Node.js 20.11 or later; if `node` is missing or older, report that as the failure.

The doctor detects the active harness. A stale Kilo plugin health record while only Claude Code is in
use is a warning, not a failure.

Keep the script's result table and its `Installed version:` line (the official version, plus the DEV
overlay revision, layer, and source commit when one is active), and call the overall result healthy
or failed. Red: a failed managed hash, a wrong version, a Brain-root remote other than the configured
`git.backup` remote (independent workspace remotes are allowed), or a failed adapter self-check. Transcript-shaped files under runtime state are always a failure; missing daily
memory on a new vault is informational.

The maintenance rows (`Rules file size`, `Instruction links`, `Inbox note age`, `Unreadable notes`,
`Unsummarized sessions`, `Scheduled doctor`) are warnings, never failures; list each with its next
action. For unsummarized sessions, offer `node .brain/runtime/claude/brain-claude.mjs backfill --list`
and, only if the user agrees, `backfill` (it makes model calls).
`Backup repository visibility` is a warning too: when it says the GitHub backup repository is
public, tell the user plainly that the whole brain (and with the secrets vault, the credentials) is
exposed and that they should make it private on GitHub; INFO means the visibility could not be checked.

For each failure, give the evidence and the safest next action. This check is read-only: do not
edit, reinstall, add a remote, commit, or delete state.
