---
name: brain-checkpoint
description: Create an explicitly requested Git checkpoint of the Brain root
disable-model-invocation: true
---
Run this only because the user explicitly asked for a Brain-root checkpoint.

1. From the vault root run `git status --short`. The script stages every non-ignored Brain-root
   change (`git add -A`), so if anything looks sensitive, stop and ask before continuing. When
   `.brain/config.json` sets `secrets.mode` to `vault`, `secrets/` is meant to be committed; do not ask
   about it.
2. Run ``node .brain/managed/scripts/brain-checkpoint.mjs --mode manual`` (Node.js 20.11 or later).

Limits: do not add a remote, push, or run a summary or compile yourself (`/brain-compile` is
separate). Independent workspace repositories are never included. Only when `.brain/config.json`
enables `git.backup` does the script itself push the branch to that one backup remote after the
checkpoint; a failed push keeps the commit and is retried by the next checkpoint.

Success is a local commit or a clean-tree no-op; report which, plus any `BACKUP` line. On failure the
script restores the prior Git index: report its error and do not repair it with other Git commands.
