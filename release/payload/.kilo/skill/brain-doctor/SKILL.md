---
name: brain-doctor
description: Read-only health and integrity check for a FirstBrain vault. Use when the user says brain doctor, asks whether memory automation is healthy, or reports missing summaries, compilation, or checkpoints.
---

# Brain Doctor

Work from the vault root (the folder with `AGENTS.md`, `.brain/config.json`, and `.firstbrain-version`);
do not search parent directories for another vault.

1. Confirm Kilo was restarted after installation without `--pure`: the doctor fails when the plugin
   health record is absent, degraded, or more than 30 minutes old.
2. ``node .brain/managed/scripts/brain-doctor.mjs --mode plan``
3. ``node .brain/managed/scripts/brain-doctor.mjs --mode verify``

The doctor needs Node.js 20.11 or later; if `node` is missing or older, report that as the failure.

Keep the script's result table and its `Installed version:` line (the official version, plus the DEV
overlay revision, layer, and source commit when one is active), and call the overall result healthy
or failed. Red: a missing plugin, stale plugin health, a failed managed hash, a wrong version, or a
Brain-root remote other than the configured `git.backup` remote (independent workspace remotes are
allowed). Transcript-shaped files under runtime
state are always a failure; missing daily memory on a new vault is informational.

For each failure, give the evidence and the safest next action. This check is read-only: do not
edit, reinstall, add a remote, commit, or delete state.
