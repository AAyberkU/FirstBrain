# Build This FirstBrain

You are the coding agent asked to install FirstBrain (Claude Code, the primary harness, or Kilo, an
experimental adapter). Treat this file as the complete one-prompt entrypoint for installing
FirstBrain 1.1.0 (Windows, macOS, or Linux with Node.js 20.11 or later). The installation enables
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
4. Do not overwrite an existing file. An exact, healthy 1.1.0 installation is an idempotent no-op;
   any other non-empty target is a hard stop for fresh installation.
5. Do not create or copy `.firstbrain-version` during apply. The installer must create the local Git
   baseline and write the version marker as the final target filesystem write.
6. Do not configure a Git remote or push by hand. The only remote is the backup repository the
   installer writes to `git.backup` when the user agrees (`--backup`, see "Feature questions"):
   Apply creates it with the GitHub CLI only as a PRIVATE repository, or takes the URL the user
   gives, and the daily checkpoint adds the remote and pushes. Never make a repository public. Do
   not enable cloud sync, install Obsidian or the GitHub CLI, request an API key, install
   dependencies, or import raw conversation history.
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

## Feature questions (ask before Apply)

Five features are on by default. Before Apply, ask the user these five questions in one message,
numbered, each with its line of benefit and risk as written here, and say that the default for every
one is yes (an answer such as "defaults" or "yes to all" accepts all five). Then pass the matching
options to both the plan and the apply command. Ask once; the choices are recorded at install.

1. **Backup to a private GitHub repository?** (default yes) A private GitHub copy of the brain is
   pushed after the daily checkpoint, so it survives a lost or broken disk. It needs the GitHub CLI
   (`gh`, installed and logged in) or a repository URL you give. Risk: if the repository is ever made
   public, the whole brain (and, with the secrets vault, the credentials) is exposed.
   Yes: `--backup create` (or `--backup create:<name>` for a chosen repository name, or
   `--backup url:<url>` for a repository the user names). No: `--backup off`.
2. **Keep credentials in the vault (secrets vault)?** (default yes) It speeds work up considerably:
   the agent finds the passwords, tokens, and keys you gave it in `secrets/` without asking you
   again. Risk: they are stored as plain text on disk and in the backup repository, which is a
   security weakness, and a credential stays in Git history even after it is deleted.
   Yes: `--secrets vault`. No: `--secrets block` (credentials are refused instead).
3. **Run a daily scheduled doctor?** (default yes) A read-only health check runs once a day and
   reports problems at the next session start; its cost is near zero (no model call).
   Yes: `--scheduled-doctor on`. No: `--scheduled-doctor off`.
4. **Add matching notes to prompts (auto-hint)?** (default yes) Each prompt gets at most about 2,000
   characters of matching notes, so the agent sees relevant past work without searching; the cost is
   near zero. Yes: `--auto-hint on`. No: `--auto-hint off`.
5. **Run the monthly brain-review?** (default yes) It keeps the brain clean and current: once a
   month a model closes finished threads, merges stale notes, and updates rules and profile, and
   every run can be undone with one command. Risk: it spends tokens (about 1.5M per monthly run on a
   large vault, a bigger share of a smaller plan) and edits threads, notes, rules, and profile on its
   own. Yes: `--review on`. No: `--review off`. It needs Claude Code; with `--harness kilo` pass
   `--review off`.

Plan prints what each choice will do. When the user wants the backup but Plan warns that `gh` is
missing or not logged in, tell the user: they can log in to `gh` and rerun Plan, give a repository
URL (`--backup url:<url>`), or go on without a backup (Apply then skips it with the same warning;
the installation still succeeds). Do not install `gh` unasked. Finalize registers the scheduled
doctor and the brain-review check with the operating system's scheduler; a registration it could not
complete is a warning with the command to run later, not a failure.

An upgrade of an existing vault never asks these questions and never changes its configuration;
the first Claude Code session after the upgrade offers the features that are off there, once.

## Execute

The user's request to follow this file is authorization to run the release's explicit installation
stages, with the feature options the user chose. Run them with Node.js 20.11 or later and preserve
each stage's output.

From the intended target directory, with `<RELEASE>` replaced by the absolute path to the built
release outside this directory, run:

```sh
node "<RELEASE>/scripts/install.mjs" --mode plan  <feature options>
node "<RELEASE>/scripts/install.mjs" --mode apply <feature options>
node "<RELEASE>/scripts/install.mjs" --mode verify
node "<RELEASE>/scripts/install.mjs" --mode finalize
```

`<feature options>` stands for the options of the user's answers (see "Feature questions"), the
same in both commands; with every default accepted they can be omitted.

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
enabled harnesses, reply language, the five feature choices and what Apply and Finalize reported for
them (backup created, reused, supplied, skipped, or off; schedule registrations), Git baseline
commit, remote count, version marker, Claude Code status, doctor result, and recall check result. A missing plugin is a release blocker, not an optional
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

## Existing vaults

Do not run the fresh installer over an existing vault. For a 1.0.0 vault, stop Kilo and run the
external 1.1.0 release's `node <RELEASE>/scripts/update.mjs` with `--mode plan`, `apply`,
`verify`, and `finalize` in that order. An active DEV overlay is absorbed; a pending or interrupted
overlay must first be recovered with the Rollback of the Fast route that applied it. The direct
migration replaces the 49 managed paths of 1.0.0, creates 4 (the plan usage reader, the token
report, and the keep-warm module and skill), removes none, runs no data step, and changes the
configuration only by promoting `brainVersion`. It turns no feature on: the user's choices stay as
they are, and the first Claude Code session afterwards offers the features that are off once (see
`migrations/1.0.0-to-1.1.0/MIGRATION.md`). Start a new Claude Code session (restart Kilo without
`--pure` when it is enabled) and run installed doctor after the upgrade.

A 0.4.2 vault upgrades to 1.0.0 first, with the 1.0.0 release's own updater, and then to 1.1.0. Do
not run the fresh installer over it. Stop Kilo and run the external 1.0.0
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
have no direct edge to 1.0.0 or 1.1.0: upgrade them release by release with each earlier release's own
updater (the updaters up to 0.4.2 are Windows PowerShell scripts); for anything else, stop rather
than improvising a migration.
