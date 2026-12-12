# Build This FirstBrain

You are the coding agent asked to install FirstBrain (Claude Code, the primary harness, or Kilo, an
experimental adapter). Treat this file as the complete one-prompt entrypoint for installing
FirstBrain 1.0.0 (Windows, macOS, or Linux with Node.js 20.11 or later). The installation enables
Claude Code by default; Kilo is enabled only when the user asks for it (see "Harnesses").

## Non-negotiable boundaries

1. The directory in which you are currently running is the only installation target. Do not scan
   parent directories, Documents, Obsidian vaults, or other drives for a target.
2. The FirstBrain package must be outside the target, and the target must be outside the package.
   If either contains the other, stop without changing anything and explain that the package must
   be moved or extracted elsewhere.
3. Never install from the source tree. A valid built release has `release/manifest.json`, includes
   `release/payload/.kilo/plugin/firstbrain.mjs` plus its Kilo 7.8.1 `.js` entry (always shipped,
   loaded only when Kilo is enabled), and passes all manifest hashes.
4. Do not overwrite an existing file. An exact, healthy 1.0.0 installation is an idempotent no-op;
   any other non-empty target is a hard stop for fresh installation.
5. Do not create or copy `.firstbrain-version` during apply. The installer must create the local Git
   baseline and write the version marker as the final target filesystem write.
6. Do not configure a Git remote, push, enable cloud sync, install Obsidian, request an API key,
   install dependencies, or import raw conversation history.
7. Require Kilo only when the installation enables it (`--harness kilo` or `--harness both`): then
   require a working Kilo CLI (7.8.1 is the tested version; another version is only a warning), both
   configured GPT model IDs, managed `share:"disabled"`, `snapshot:false`, `lsp:true`, and
   `permission.lsp:"allow"`. The default (`--harness claude`) needs no Kilo CLI and the installer does
   not run it. Reject reparse points, junctions, and symbolic links before mutation. Claude Code is
   not required to install: report its status, but do not install, configure, or fail on it.
8. Do not improvise Kilo hooks, Claude Code hooks, or plugin API calls. The final release plugin and
   the hashed Claude Code adapter files in the payload are the only automation integrations and must
   already be present.
9. `workspace/` is reserved for project source after installation. Direct children with a `.git`
   file or directory keep independent Git ownership and are explicitly ignored by Brain root Git;
   children without `.git` belong to Brain root Git and are eligible only for explicit manual
   checkpoints. Brain automation must never generate project content under `workspace/`.

## Execute

The user's request to follow this file is authorization to run the release's explicit installation
stages. Run them with Node.js 20.11 or later and preserve each stage's output.

From the intended target directory, with `<RELEASE>` replaced by the absolute path to the built
release outside this directory, run:

```sh
node "<RELEASE>/scripts/install.mjs" --mode plan
node "<RELEASE>/scripts/install.mjs" --mode apply
node "<RELEASE>/scripts/install.mjs" --mode verify
node "<RELEASE>/scripts/install.mjs" --mode finalize
```

To set the main agent's reply language, add `--language <name>` (for example `--language Turkish`)
to the plan and apply commands; Apply writes it to `.brain/config.json` as `language`, and writes
`"language": "English"` when it is omitted.

## Harnesses

Add `--harness claude|kilo|both` to the plan and apply commands to choose the enabled harnesses (Apply
writes `harnesses.claudeCode.enabled` and `harnesses.kilo.enabled` into `.brain/config.json`):

- `claude` (the default): Claude Code only. No Kilo CLI is needed or checked.
- `both`: Claude Code and the experimental Kilo adapter; Plan and Verify check the Kilo CLI, its
  model catalog, and the Kilo project configuration.
- `kilo`: the Kilo adapter only, with the same Kilo checks.

Use `kilo` or `both` only when the user asks for Kilo. Plan and Verify print the Claude Code harness
status while Claude Code is enabled; an unavailable or older Claude Code is a warning, not a
failure. Stop immediately if any stage returns a non-zero exit code. Do not skip ahead and do not manually
reproduce a failed stage. Apply writes an external transaction journal and rolls back files it
created when a handled failure occurs. If an interrupted transaction is reported, review its
external journal and rerun Apply with `--recover-previous` only after confirming that rollback is
appropriate.

After finalization, start a Claude Code session in the target when Claude Code is enabled (and, when
Kilo is enabled, restart Kilo in the target without `--pure`), then run the installed read-only
doctor (within 30 minutes of the Kilo start when Kilo is enabled):

```sh
node .brain/managed/scripts/brain-doctor.mjs --mode verify
```

Report the resolved target path, package version, release manifest result, plugin digest result,
enabled harnesses, reply language, Git baseline commit, remote count, version marker, Claude Code
status, doctor result, and recall check result. A missing plugin is a release blocker, not an optional
warning.

## Recall check (before you report success)

The installation is not successful until memory survives a new session. After the doctor passes:

1. Ask the user for one harmless sample fact, or offer one (for example "the recall-check word is
   heron"); never use personal, sensitive, or credential data. Append it to `memory/profile.md` as one
   line: `- Recall check (<YYYY-MM-DD>): <fact>`.
2. Verify the write: read the file back, and `git diff -- memory/profile.md` must show exactly that one
   added line. Leave it uncommitted (doctor's `Working tree status` warning is expected); the user
   keeps or deletes it later.
3. Ask the user to open a new session in the vault root (Claude Code: quit and start `claude` again,
   not `--continue` or `--resume`; Kilo: restart without `--pure`) and to ask it, without repeating
   the fact, "What is my recall-check fact?". Claude Code loads `memory/profile.md` through
   `CLAUDE.md`; Kilo loads only `AGENTS.md` and finds the fact in `memory/profile.md` as its memory
   routing directs.
4. Report success only after the user confirms that the new session answered correctly. Until then
   report "installed and doctor-verified, recall check pending". If the new session cannot answer, its
   working directory is not the vault root, the folder trust prompt was declined, or the instructions
   did not load: fix that and run the doctor again; never claim cross-session memory works.

## Claude Code after installation

Claude Code is the primary harness and the installation default; when Kilo is enabled too, both
share the Markdown data, validated runtime, ledgers, and daily automatic-checkpoint gate, and
switching needs no migration. After installation the user may open the vault in Claude Code (2.1.277 or later) and run
`/brain-doctor`. Do not perform that setup from this entrypoint; point the user to `SETUP.md`
(section "Claude Code") for prerequisites, verification, recommended machine-local settings, and how
to switch or disable a harness.

## Existing 0.4.2 vaults

Do not run the fresh installer over an existing 0.4.2 vault. Stop Kilo and run the external 1.0.0
release's `node <RELEASE>/scripts/update.mjs` with `--mode plan`, `apply`, `verify`, and `finalize`
in that order. An active DEV overlay is absorbed and does not need a rollback first; a pending or
interrupted overlay must first be recovered with the Rollback of the Fast route that applied it.
Apply and Verify retain the 0.4.2 version marker (the legacy marker file of the pre-1.0 identity) and
manifest; Finalize refuses unrelated Git changes, writes `.firstbrain-version` 1.0.0 last, and then
removes the legacy marker. The direct migration replaces the 36 kept 0.4.2 managed paths, creates 13
(the review tools, the Node doctor and checkpoint, the runtime identity module, and the Kilo plugin
files under their 1.0.0 names), removes 6 (the four PowerShell doctor and checkpoint files and the
two Kilo plugin files under their pre-1.0 names), runs the two reviewed data steps where needed and
then the identity step that moves the generated markers and the processed-daily ledger identity from
the legacy marker family to `firstbrain`, and changes the configuration only by promoting `brainVersion` and
adding `"language": "Turkish"` when absent, preserving the `harnesses`, `git.backup`, and `secrets`
blocks and every model setting (see `migrations/0.4.2-to-1.0.0/MIGRATION.md`). Restart Kilo without `--pure`, start a new Claude Code
session if Claude Code is used, and run installed doctor after the upgrade. Vaults older than 0.4.2
have no direct edge to 1.0.0: upgrade them release by release with each earlier release's own
updater (the updaters up to 0.4.2 are Windows PowerShell scripts); for anything else, stop rather
than improvising a migration.
