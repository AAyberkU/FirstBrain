# Security Policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue or pull request:

- Email **aayberkuzun@gmail.com** with the subject line `FirstBrain security`, or
- use GitHub's private vulnerability reporting on this repository (**Security** tab, **Report a
  vulnerability**).

Include the FirstBrain version (`.firstbrain-version` in the vault, or `release/finalize` in a
checkout), your operating system and Node.js version, the steps to reproduce, and what you expected to
happen. A minimal temporary vault that reproduces the problem is the most useful attachment; never send
a real vault, session transcripts, or credentials.

FirstBrain is maintained by one person; the aim is to acknowledge a report within a few days. Fixes
ship in a new release, and the report is credited in its notes unless you prefer otherwise.

## Supported versions

Only the latest release receives security fixes.

## Scope

FirstBrain runs locally, with the user's own permissions, and writes into the user's vault. In scope
are defects that let input reach places or effects it should not, in particular:

- **The runtime writing to the vault**: the session hooks, the detached summary and compile workers,
  and the checkpoint. Examples: a model response or session content that escapes protocol validation
  and is persisted, overwrites user-owned Markdown, or writes outside the vault; raw transcript text or
  secrets persisted against policy; a lock or atomic-write failure that loses or corrupts data.
- **The installer, updater, and Fast route**: `scripts/install.mjs`, `scripts/update.mjs`, and
  `scripts/local-update.mjs`. Examples: a manifest or migration that is not hash-checked before use, a
  transaction that cannot be rolled back byte for byte, a recovery path that overwrites user data, or
  an Apply that runs without the test gate it requires.
- **Path handling**: path traversal, symbolic links, junctions, reparse points, case-folding or Unicode
  tricks that move a write outside its allowed root or onto a file the policy protects.

Out of scope: problems that need an attacker who can already run code as the user or edit the
package's own files, issues in Claude Code, Kilo, Node.js, or Git themselves (report those upstream),
and the content quality of model-written summaries.
