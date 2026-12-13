# FirstBrain Setup Runbook

This runbook covers release construction, fresh installation, verification, recovery, the default
Fast update route, the 1.1.0 fresh-install and 1.0.0-to-1.1.0 updater behavior (and the
0.4.2-to-1.0.0 upgrade of the 1.0.0 release), and using the installed vault from Claude Code (the
primary harness) or Kilo (an experimental adapter). It never installs into the package directory.
Every script is a Node.js module: the package runs on Windows, macOS, and Linux.

## 1. Prerequisites

### Build machine

- Node.js 20.11 or later on Windows, macOS, or Linux (Node built-ins only; no `npm install`).
- Git.
- The included reviewed production plugin source, or an explicitly supplied reviewed replacement.

### Target machine

- Node.js 20.11 or later on `PATH` (the installer, updater, doctor, checkpoint, and both harness
  adapters run on it).
- Git available on `PATH`.
- A new empty target directory.
- Claude Code 2.1.277 or later to use the Claude Code harness, which a fresh installation enables by
  default (see section 7). It is not required to install: Plan and Verify report its status and print
  a warning, without failing, when it is missing or too old.
- Only when the installation enables the experimental Kilo adapter (`--harness kilo` or `both`):
  the Kilo CLI (tested with 7.8.1; another version only produces a warning) with working existing
  authentication/provider access, and catalog entries for the configured summary and compile
  references (payload defaults `openai/gpt-6-luna` and `openai/gpt-6-sol`, using existing Kilo
  OpenAI OAuth rather than Kilo Gateway credits). The default installation never runs the Kilo CLI.
- Optional: the GitHub CLI (`gh`), logged in (`gh auth login`), for the default private backup
  repository. Without it, pass `--backup url:<url>` or `--backup off`; otherwise the backup is
  skipped with a warning and the installation still succeeds.

The target does not require PowerShell, Python, Bash, WSL, `npm install`, external Bun, runtime
compilation, Obsidian, Mem0, or a separate API key. Kilo itself is tested on Windows; on macOS and
Linux the Kilo harness checks still run when it is enabled. Plan and Verify query Kilo's model catalog without invoking a
model.

## 2. Build a release

The release builder uses `src/firstbrain.mjs` by default:

```sh
node scripts/build-release.mjs --output-directory <releases-dir>
```

Use `--plugin-path <reviewed-firstbrain.mjs>` only to build with a separately reviewed
implementation, and `--force` to replace an existing build. Never place the implementation directly
into the reserved source payload slot.

The result is `<releases-dir>/firstbrain-1.1.0`. The builder copies only release material, places the
plugin at the reserved payload path, and hashes every release file into
`release/manifest.json`, including the Claude Code control plane and adapter files. It refuses to
build without the plugin.

## 3. Prepare the target

1. Create a new empty directory that will become the vault.
2. Keep the built release outside that directory. Neither path may contain the other.
3. Change the shell's working directory to that exact target (or open your coding agent there).

The scripts deliberately have no target parameter. The current working directory is always the
target. They do not scan for existing brains elsewhere.

## 4. Install in explicit stages

Replace `<release>` with the absolute path of the built release in every command:

```sh
node <release>/scripts/install.mjs --mode plan
node <release>/scripts/install.mjs --mode apply
node <release>/scripts/install.mjs --mode verify
node <release>/scripts/install.mjs --mode finalize
```

Add `--language <name>` (for example `--language Turkish`) to Plan and Apply to set the main agent's
reply language; Apply always writes a `language` line into `.brain/config.json` directly after
`brainVersion`, `"language": "English"` when the option is omitted. Add `--harness claude|kilo|both`
to Plan and Apply to choose the enabled harnesses: `claude` (the default) enables only Claude Code,
`kilo` only the experimental Kilo adapter, and `both` both; Apply writes
`harnesses.claudeCode.enabled` and `harnesses.kilo.enabled` accordingly. Both options are refused on
Verify and Finalize. Either value can be changed later by editing the configuration (see
`docs/CONFIGURATION.md`).

Five features are on by default in a new installation; `brain.md` has the installing agent ask the
user about each before Apply. Add these options to Plan and Apply to turn one off or change it (they
are refused on Verify and Finalize):

| Option | Default | Effect |
| --- | --- | --- |
| `--backup create\|create:<name>\|url:<url>\|off` | `create` | `git.backup`: a PRIVATE GitHub repository named `<folder>-backup` (or `<name>`), created by Apply with `gh` (an existing private one is reused), or the URL you give; the daily checkpoint adds the remote `backup` and pushes. Without a logged-in `gh`, or for a public repository, the backup is skipped with a warning. |
| `--secrets vault\|block` | `vault` | `secrets.mode` |
| `--scheduled-doctor on\|off` | `on` | Finalize registers the daily scheduled doctor |
| `--auto-hint on\|off` | `on` | `search.autoContext` |
| `--review on\|off` | `on` (`off` for `--harness kilo`) | `review.enabled`; Finalize registers the hourly review check |

Apply writes the `secrets`, `search`, and `review` blocks explicitly whatever the choice, and
`git.backup` only when a backup repository is used. An upgrade never changes these settings in an
existing vault; see section 8.

### Plan

Read-only. Validates path/reparse separation, target state, release hashes, plugin presence,
version input, Node.js, and Git, and prints the reply language, harness selection, and feature
choices Apply will write. For the default backup it asks `gh` (read-only) whether it is logged in and
whether the repository exists, and says whether Apply will create it, reuse it, or skip the backup. Only when the selection enables Kilo does it also check the Kilo CLI (a version other than the
tested 7.8.1 is only a warning), the exact configured model references, and the managed
share/snapshot/LSP config; otherwise it prints that the Kilo harness is disabled and not checked.
While Claude Code is enabled it reports the Claude Code CLI status as information or a warning. It
never prints resolved provider configuration.

### Apply

Copies payload files with create-new semantics. It writes a transaction journal and backup root
outside the target under `<LocalAppData>/FirstBrain` (`%LOCALAPPDATA%` on Windows,
`$XDG_DATA_HOME` or `~/.local/share` elsewhere). Before the first target write it creates the
private GitHub backup repository when that is the choice (`gh repo create <owner>/<name> --private`;
it never pushes). It writes the configuration with the feature choices, records them in the journal,
creates `.brain/runtime/state/feature-offer.json` (Git-ignored; it marks that the user already chose,
so the one-time feature offer of upgraded vaults never appears), and writes the installed
managed-file manifest, but does not initialize Git and does not create `.firstbrain-version`.

### Verify

Read-only with respect to the target. Before finalization it re-hashes every initial payload file;
the configuration must be exactly the payload configuration with the reply language, harness
selection, and feature choices Apply wrote. For an established vault it re-hashes immutable managed runtime/control files
while validating editable configuration and folder policy separately. It verifies the plugin,
confirms that no Git remote exists, runs the Kilo checks of Plan when the installed configuration
enables Kilo, and reports the Claude Code CLI status as in Plan. This is package verification
before restart; it is not the operational doctor.
The version marker may still be absent during the initial Verify stage.

### Finalize

Re-runs verification, initializes local Git, stages the exact version blob directly into the Git
index, creates the requested installation baseline commit, verifies that the commit contains the
version, then atomically writes `.firstbrain-version` as the final target filesystem write. No remote is
created (the first daily checkpoint adds the backup remote). After the marker, Finalize registers the
scheduled doctor and the hourly brain-review check when they were chosen, by running the vault's own
`brain-doctor.mjs --mode register-schedule` and `brain-claude.mjs review register-schedule`; this
changes only the OS scheduler, and a failed registration is a warning with the command to run later.
A repeat finalization of the same healthy release is a no-op.

## 5. Recovery

Transaction journals and backups are external so a failed installation cannot stamp or pollute the
vault with recovery data. Defaults:

- `<LocalAppData>/FirstBrain/transactions`
- `<LocalAppData>/FirstBrain/backups`

Tests may override these roots with `FIRSTBRAIN_TRANSACTION_ROOT` and
`FIRSTBRAIN_BACKUP_ROOT`. The equivalent variables of the pre-1.0 identity are refused with a
message naming their replacement instead of being honored. Releases up to 0.4.2 used a different
folder under `<LocalAppData>`; 1.0.0 and later only read it (to refuse an upgrade while it records
unfinished work) and never write there, and it can be deleted by hand once an upgraded vault is finalized and
verified.

Handled Apply failures remove only paths recorded as created by that transaction. If the process
was terminated, Apply fails closed when it sees an incomplete journal. Inspect the journal, then
request explicit rollback and retry:

```sh
node <release>/scripts/install.mjs --mode apply --recover-previous
```

Never delete an unexplained target file to make installation continue.

## 6. Restart and operational doctor

After Finalize, start a Claude Code session in the vault when Claude Code is enabled (section 7).
When Kilo is enabled, fully restart Kilo in the installed vault without `--pure` and run doctor within
30 minutes so it can require a current `READY` plugin health record:

```sh
node .brain/managed/scripts/brain-doctor.mjs --mode verify
```

`--mode plan` lists checks without evaluating the vault. Doctor is read-only and has no repair mode.
It also reports `KILO_PURE=1`, because pure mode disables the installed plugin.

Doctor accepts `--harness auto|kilo|claude-code`. `auto` (the default) selects ClaudeCode when
`CLAUDECODE=1`, which Claude Code sets, and Kilo otherwise. Kilo checks run only while
`harnesses.kilo.enabled` is true (a disabled harness's checks report as passed with a "disabled"
note). The strict 30-minute plugin-health rule and the `KILO_PURE` check apply only while Kilo is the
active harness; when Kilo is enabled but another harness is running doctor, an old or absent plugin
health record is reported as a warning rather than a failure. For the Claude Code run, see section 7.

Absence, staleness, pending/degraded health, a wrong Kilo version, or a missing model reference is an
unhealthy result. Pre-restart `install.mjs --mode verify` does not replace this operational check.

The maintenance rows `Rules file size`, `Instruction links`, `Inbox note age`, `Unreadable notes`,
`Unsummarized sessions`, and `Scheduled doctor` are warnings only and never fail the verdict; their
thresholds are the optional `maintenance` block of `.brain/config.json` (`docs/CONFIGURATION.md`).

### Recall check

A healthy doctor proves the files; the recall check proves that a new session actually remembers.
An installation is reported as successful only after it passes:

1. Save one harmless sample fact (never personal, sensitive, or credential data) as one line in
   `memory/profile.md`, for example `- Recall check (2026-01-31): the recall-check word is heron`
   (inside a vault session, `/brain-remember The recall-check word is heron.` writes it there).
2. Confirm the write: `git diff -- memory/profile.md` shows exactly that added line. It stays
   uncommitted (doctor reports `Working tree status` as a warning) until you keep or delete it.
3. Open a new session in the vault root (Claude Code: start `claude` again, not `--continue` or
   `--resume`; Kilo: restart without `--pure`) and ask, without repeating the fact, "What is my
   recall-check fact?". Claude Code loads `memory/profile.md` through `CLAUDE.md`; Kilo loads only
   `AGENTS.md` and reads the profile as its memory routing directs.
4. A wrong or missing answer means the session did not load the vault's instructions: check its
   working directory and the folder trust prompt, then run the doctor again.

The background summaries are the other half of memory: after a session ends, its summary appears in
`memory/daily/` and the next session start lists it under recent sessions.

### Scheduled doctor

A daily doctor run tells you about problems at the next Claude Code session start instead of waiting
for you to run `/brain-doctor`. A new installation registers it at Finalize unless
`--scheduled-doctor off` was given; register or remove it later with:

```sh
node .brain/managed/scripts/brain-doctor.mjs --mode register-schedule [--time 09:00] [--dry-run]
node .brain/managed/scripts/brain-doctor.mjs --mode unregister-schedule
```

On Windows this registers a per-user Task Scheduler task `\FirstBrain\FirstBrain doctor <id>` (runs
while you are signed in, no stored password or elevation, a missed run starts when the computer is next
available) whose action is `conhost.exe --headless node brain-doctor.mjs --mode scheduled` in the
vault, so no console window opens. On macOS it writes a launchd agent
(`~/Library/LaunchAgents/dev.firstbrain.doctor.<id>.plist` with a `StartCalendarInterval`) and loads
it with `launchctl bootstrap gui/<uid>`; on Linux it adds one line, marked `# firstbrain-doctor-<id>`,
to your crontab (replacing an earlier marked line; unregister removes only that line; a missed run is
skipped). `--dry-run` prints the PowerShell script, property list, or crontab line instead. When
registration fails, the command prints the manual steps and exits 1. `--mode scheduled` runs Verify without output, stores the
check names and statuses of FAIL and WARN rows (the routine `Working tree status` excluded) in
`.brain/runtime/state/doctor-scheduled.json`, and writes a one-shot notice that the next session start
claims: shown once, repeated weekly while the same problems last, reported at once when they change,
and followed by one recovery notice when they are fixed.

## 7. Claude Code

Claude Code is the primary harness (supported since release 0.4.0); Kilo support is an experimental
adapter on the same vault. Both harnesses share the Markdown data, validated runtime, ledgers, cursors,
deduplication and compile state, and the once-per-local-day automatic checkpoint gate, so you can use
either one (or both) without any migration.

### Prerequisites

- An installed or upgraded 1.1.0 vault with `harnesses.claudeCode.enabled` set to `true` (the
  default).
- Claude Code CLI 2.1.277 or later, signed in. Internal summary and compile calls reuse that existing
  Claude Code login; no API key is requested or stored.
- The native Windows Claude Code installation (`claude.exe` on `PATH`). The adapter starts the CLI
  directly without a shell, so an npm-only `claude.cmd` shim is not found; the doctor's adapter
  self-check reports that as `CLAUDE_CLI_FAILURE`.
- Node.js 20.11 or later on `PATH`: the managed hooks and `/brain-compile` run
  `node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/brain-claude.mjs"`.

### Start and verify

1. Start a new Claude Code session with the vault root as the project directory. A new session loads
   `CLAUDE.md` (which imports `AGENTS.md`, `memory/profile.md`, and `memory/rules.md`), the managed
   `.claude/settings.json` hooks, and the `brain-*` skills. Accept Claude Code's folder trust prompt
   if it appears; project hooks and settings apply only to a trusted folder. After an install or
   upgrade, start a fresh session rather than reusing one that was open before it.
2. Run `/brain-doctor`. Inside Claude Code the doctor selects the Claude Code harness automatically.
   From a plain shell, run:

   ```sh
   node .brain/managed/scripts/brain-doctor.mjs --mode verify --harness claude-code
   ```

   On top of the shared checks, doctor runs the adapter self-check and reads the adapter health
   record (`.brain/runtime/state/claude-health.json`, which `SessionStart` creates when it is absent
   and replaces when an earlier version or the pre-1.0 adapter wrote it; an absent or pre-1.0 record
   is only a warning, and a `degraded` or `failed` record fails the check while Claude Code is the
   active harness). It also issues a warning-only check that independent
   `workspace/` repositories are covered by root-wide search (see the machine-local settings below).
3. To run the self-check alone, use `node .brain/runtime/claude/brain-claude.mjs verify` from the
   vault root. It is read-only: it makes no model call and writes nothing. A healthy result is
   `CLAUDE ADAPTER: READY version=1.1.0 claude=<version>`. `CLAUDE ADAPTER: DISABLED ...` means
   `harnesses.claudeCode.enabled` is `false`, and `CLAUDE ADAPTER: FAILED code=<CODE> stage=<stage>`
   (exit code 1) means a marker, configuration, managed-file hash, or Claude Code version check
   failed.

### Commands and automatic behavior

The skills provide `/brain-capture`, `/brain-remember`, `/brain-status`, `/brain-doctor`,
`/brain-compile`, and `/brain-checkpoint`. Capture, remember, compile, and checkpoint run only when
you invoke them. `/brain-compile` runs `node .brain/runtime/claude/brain-claude.mjs compile`, prints the
same single result line as Kilo, and never creates a checkpoint.

Summaries and compilation run automatically in detached background workers started by the hooks:
after a response once at least `summaryMinCharacters` (default 6,000) new eligible characters exist,
and unconditionally at session end and before compaction. `SessionStart` injects bounded generated
continuity and catches up earlier sessions from the last 30 days, at most 3 per run
(`maintenance.catchUpSessionsPerRun`). Doctor's `Unsummarized sessions` row lists session logs that
have neither a summary cursor nor a catch-up record, with the days left before Claude Code's cleanup
deletes them; `node .brain/runtime/claude/brain-claude.mjs backfill --list` lists the sessions catch-up
has not confirmed, and `backfill [--limit N] [--session <id>]...` summarizes them in the foreground
through the same summarizer (default 10 per run). The hooks never block the session and always exit 0. Claude Code session logs are read transiently and are never
copied into the vault. Compilation and the automatic checkpoint follow `.brain/config.json`.
See `docs/ARCHITECTURE.md` for the full flow.

### Vault search

`node .brain/runtime/knowledge-review.mjs search "<keywords>"` searches compiled knowledge, threads,
and project notes from the vault root; the packaged `AGENTS.md` tells agents to use it before
answering questions about past work. Notes compiled before keywords existed get them once:

```sh
node .brain/runtime/claude/brain-claude.mjs keywords status
node .brain/runtime/claude/brain-claude.mjs keywords plan --out keyword-plan.json     # model calls, writes only the plan
node .brain/runtime/claude/brain-claude.mjs keywords apply keyword-plan.json --undo keyword-undo.json
```

Plan uses the summary model (about one call per 12 notes) and prints the token usage and cost; apply
skips notes that changed after the plan, and `knowledge-review.mjs apply keyword-undo.json` reverses
it. The auto-hint adds matching passages to every prompt automatically: a new installation sets
`"search": { "autoContext": true }` in `.brain/config.json` unless `--auto-hint off` was given; change
it there and start a new session; `brain-claude.mjs search-report` shows how often
injected passages were opened or cited.

### Monthly brain-review

A new installation sets `"review": { "enabled": true }` and registers the hourly check unless
`--review off` was given.

A model-driven review of the vault (see `docs/ARCHITECTURE.md`, "Monthly brain-review"). It checks
your plan usage with the built-in reader first (`node .brain/runtime/claude/brain-claude.mjs usage`
shows the same reading; `review.gateCommand` in `.brain/config.json` replaces it, see
`docs/CONFIGURATION.md`). Try it without applying anything:

```sh
node .brain/runtime/claude/brain-claude.mjs review estimate          # inputs and estimated tokens, no model call
node .brain/runtime/claude/brain-claude.mjs review run --dry-run     # every stage except apply; report in .brain/runtime/state/review/runs/
node .brain/runtime/claude/brain-claude.mjs review run               # applies; report in inbox/brain-review/ (the previous unedited one moves to archive/brain-review/)
node .brain/runtime/claude/brain-claude.mjs review undo              # reverses the last applied run
```

To run it every four weeks in the window before the weekly usage reset, set `"review": { "enabled":
true, ... }` and register the hourly check (`review register-schedule`; `--dry-run` prints the task
first, `unregister-schedule` removes it). The check never starts a model call outside the window or
without room in the usage gate; the next session start says when a review finished, was postponed,
failed, or was interrupted. The built-in reader uses an undocumented account endpoint that Claude Code
itself calls; if it stops answering, the reading is unknown and scheduled reviews wait (a manual
`review run --force` still works).

### Plan usage and token report (Claude Code)

```sh
node .brain/runtime/claude/brain-claude.mjs usage            # five-hour and weekly usage with reset times (--json: one line)
node .brain/runtime/claude/brain-claude.mjs usage gate       # one JSON line; exit 0 go, 2 weekly cap, 3 stop file, 4 wait or unknown
node .brain/runtime/claude/brain-claude.mjs usage report     # where tokens went in the last 7 days (--json, --days N, --session ID)
```

`usage` and `usage gate` read the Claude Code login (`.credentials.json` in `CLAUDE_CONFIG_DIR` or
`~/.claude`, or the Claude Code Keychain item on macOS) at call time and never print or store the
token. `usage gate` is meant as the first command of a big agent run: `--five-hour` (70) and
`--weekly` (92) set the limits, `--wait SECONDS` polls every 90 seconds until there is room (an HTTP
429 waits for the next poll), and the stop file `.brain/runtime/state/usage-gate-stop` (or
`--stop-file PATH`) stops new work without killing running agents. `usage report` reads only the
local transcripts under `~/.claude/projects` (or `--root DIR`) and prints counts and sizes, never
message text.

### Keep-warm (optional)

Keeps an idle session's one-hour prompt cache warm, for example while background agents run for
hours (see `docs/ARCHITECTURE.md`, "Keep-warm"). It is off until you turn it on, and only for the
current session. Ask Claude to "turn keep-warm on" (or run `/brain-keepwarm`); the skill runs:

```sh
node .brain/runtime/claude/keepwarm.mjs on       # this session only; the timer starts when the reply ends
node .brain/runtime/claude/keepwarm.mjs status   # on/off, pings sent, timer, next ping, last usage reading
node .brain/runtime/claude/keepwarm.mjs off
```

While it is on, Claude sees `[keep-warm] ping` a few minutes before the cache would expire and answers
`.`; `[keep-warm] stopped: <reason>` means it turned itself off. After `/clear` or a resume, load the
skill again. Optional limits (`keepWarm.maxHours`, `keepWarm.weeklyLimitPercent`, both off by default)
are in `docs/CONFIGURATION.md`. Each ping is a small request that re-reads the cached conversation, so
it pays off only when the session would otherwise idle past the cache lifetime and then continue.

### Recommended machine-local settings (not part of the package)

These are local to your machine. The package never writes them, and the installer and updater never
touch them.

- Keep `AGENTS.md` files of repositories under `workspace/` loading beside the vault-root `CLAUDE.md`
  by setting the user-level Claude Code setting
  `pluginConfigs["agents-md@builtin"].options.instructionFiles` to `"claude-md-and-agents-md"` in your
  user settings (`~/.claude/settings.json`):

  ```json
  {
    "pluginConfigs": {
      "agents-md@builtin": {
        "options": {
          "instructionFiles": "claude-md-and-agents-md"
        }
      }
    }
  }
  ```

- Claude Code's Grep respects `.gitignore`, and independent workspace repositories are ignored by the
  vault-root `.gitignore`, so a root-wide search skips them. Optionally add a vault-root ripgrep
  `.ignore` file that re-includes each independent repository, one line per repository:

  ```text
  !/workspace/<repo>/
  ```

  The `.ignore` file is an ordinary user-owned file; the package neither creates nor manages it.
  Doctor's workspace search coverage check is a warning only.
- Put machine-local instructions in `CLAUDE.local.md` and machine-local settings in
  `.claude/settings.local.json`. Both are user-owned and ignored by the payload `.gitignore`.

### Switching to Kilo

Nothing needs converting. A vault installed with the default `--harness claude` has
`harnesses.kilo.enabled` set to `false`; set it to `true` in `.brain/config.json` first (the Kilo CLI
and the configured model references are then required, as for `--harness both`). Quit Claude Code,
open Kilo in the vault root, and restart Kilo without `--pure` so it loads the plugin. The cursors, ledgers, and memory are shared, so Kilo continues from
the same state. Doctor with `--harness kilo` (or `auto` outside Claude Code) then checks Kilo and
reports the Claude Code health record as a warning if it is stale. Claude Code sessions that were not
yet summarized stay in their logs and are caught up the next time a Claude Code session starts,
provided they are from the last 30 days. You may also keep both harnesses enabled: each one summarizes
only its own sessions, and both share the single automatic checkpoint allowed per local day.

### Disabling a harness

Edit `.brain/config.json`, which is user-configurable and not hash-verified, and set
`harnesses.kilo.enabled` or `harnesses.claudeCode.enabled` to `false`. At least one harness must stay
enabled, otherwise every verifier rejects the configuration. A disabled Kilo plugin writes health
status `disabled` and does nothing, and doctor skips the Kilo checks; restart Kilo so the plugin
reloads. A disabled Claude Code adapter starts no worker and injects no continuity, records `disabled`
health, and `verify` prints `CLAUDE ADAPTER: DISABLED`; hooks read the configuration on every
invocation, so no restart is needed. Re-enable a harness the same way; no migration is involved.

## 8. Updates

### Routes

Since 0.4.2 there are two routes that differ in ceremony, not capability:

- **Fast** (`scripts/local-update.mjs` from the source checkout) is the default for every package
  change. It adds, replaces, or removes any package-managed path and runs declared data steps, without
  changing the official version, installed manifest, or Git history.
- **Full** (a versioned release's `scripts/update.mjs`) is used only when the user explicitly asks
  to cut a release. It bumps the official version through a reviewed migration and absorbs whatever
  Fast overlay is active.

Run read-only Plan first. Nothing is applied automatically: the user approves every Apply after
seeing the Plan change list.

Neither route turns on a feature in an existing vault: the backup remote, secrets vault, scheduled
doctor, auto-hint, and brain-review keep whatever the vault had. Instead, the first Claude Code
session start after the vault reaches 1.1.0 or later (from an earlier release) adds one notice that
lists the features that are off there, with how to enable each, and the agent offers them to the user
once. The notice is recorded in `.brain/runtime/state/feature-offer.json` and never repeats; it does
not appear in a fresh installation or when all five are already on.

### Fast (DEV overlay)

Fast requires a finalized official installation whose version equals the source package's declared
version (the source keeps declaring the installed version between releases). It may change:

| Scope | Paths |
| --- | --- |
| Instruction files | `AGENTS.md`, `CLAUDE.md` |
| Claude Code | `.claude/**` including `settings.json` (hooks and permissions) and skills; never `.claude/settings.local.json` |
| Kilo | `.kilo/**`, including the plugin (built from `src/firstbrain.mjs`) |
| Runtime | `.brain/runtime/**`: adapters, `lib/**`, schemas, stores, Doctor; never `VERSION` or `state/**` |
| Operational scripts | `.brain/managed/**` except `installed-manifest.json` |
| Vault data | only through declared `data-steps/` (for example a new `.brain/config.json` key) |

New paths are created, paths dropped from the source payload are removed, and a file that already
exists at a new managed path is never overwritten. Package scripts (`install.mjs`, `update.mjs`,
`local-update.mjs`) run from the checkout and are not vault paths.

Run it from the source checkout with the installed vault as the **current working directory**:

```sh
# 1. Test gate: records a pass bound to the digest of this exact source tree (a few minutes).
node <source>/tests/run-all.mjs --gate quick
# 2. Read-only change list for review.
node <source>/scripts/local-update.mjs --mode plan
# 3. After approval, with Kilo stopped:
node <source>/scripts/local-update.mjs --mode apply
node <source>/scripts/local-update.mjs --mode verify
# Undo the most recent layer, or every layer back to the official release bytes:
node <source>/scripts/local-update.mjs --mode rollback
node <source>/scripts/local-update.mjs --mode rollback --all
```

- **Plan** prints the installed version (for example `1.1.0 + DEV overlay 1a2b3c4d (layer 1, source
  commit 0123abc)`), every added (`+`), changed (`~`), and removed (`-`) path with old and new
  SHA-256, each data step with the files it would change, the resulting layer and revision, the test
  gate status, and the harness reloads needed. An unchanged source is a no-op.
- **Test gate**: Apply refuses unless `tests/run-all.mjs` recorded a pass for the exact source tree
  (the record lives under `<LocalAppData>/FirstBrain/test-passes`). Any edit after the run requires a
  new run. `--gate quick` is the normal Fast gate and takes a few minutes: it always runs parse, Node,
  checkpoint, and Fast route tests, and adds the installer/updater and lifecycle groups only when files
  changed since the last `--gate full` pass need them (for example `scripts/update.mjs`, `migrations/`,
  or the Doctor). `--gate full` runs every group in parallel and is required before cutting a release.
  A pass recorded by the retired `tests/run-all.ps1` of 0.4.x no longer counts.
- **Skipping tests** is an explicit override for a single Apply, used only after the user approves it:
  `--skip-tests` applies without any test pass, and `--skip-slow-tests` accepts a `--gate minimal` pass
  (parse, Node, checkpoint, and Fast route tests only). Plan and Apply print a warning, the overlay
  ledger records the gate (`testGate`), and doctor shows it as an informational row. Backups, the
  journal, atomic promotion, ledger hash-binding, the post-Apply Doctor check, and Rollback are
  unchanged.
- **Apply** stages target bytes and verified backups outside the vault, writes a per-layer journal
  under the FirstBrain transaction root and a pending marker, promotes each change atomically, writes
  the hash-bound ledger `.brain/runtime/state/dev-overlay.json`, and then runs the **newly applied**
  `brain-doctor.mjs --mode integrity`. If that check fails, the layer is rolled back automatically.
  Apply prints the journal path and a frozen copy of the rollback scripts kept beside the backups.
- **Stacking**: a later Fast applies over an active overlay without a rollback. Rollback undoes one
  layer and returns to the previous layer's exact bytes; `--mode rollback --all` returns to the official
  release bytes.
- **Recovery**: an interrupted Apply or Rollback leaves `.brain/runtime/state/dev-overlay-pending.json`;
  Doctor, both adapters, Fast Plan/Apply/Verify, and every Full mode fail closed until
  `--mode rollback` restores the exact prior bytes. Rollback refuses live bytes that match neither the
  prior nor the target state and needs only the package scripts, so it still works when an overlaid
  Doctor is broken; if the checkout itself is broken, run the frozen copy that Apply printed. Do not
  delete the journal, backups, ledger, or pending marker to suppress a failed check.
- **Data steps** are declared in `data-steps/` (see its `README.md`). They are idempotent, declare the
  paths or globs they may write, are backed up before running, are recorded in the ledger, and are
  reversed by Rollback. If you edit a data-step file after Apply, Rollback still restores every
  managed file and keeps your edited file as it is, saves a copy of it beside the layer's backups, and
  prints a warning with the path of the pre-step backup for a manual restore.
- **Automation exclusion**: Apply and Rollback hold the runtime's own write locks (summaries,
  compiles, knowledge, checkpoints, runtime transactions) for their whole duration, so a Claude Code
  background worker cannot write vault data at the same time; if a worker is busy, they wait and then
  refuse with a retry message. The pending marker also stays in place until the newly applied Doctor
  has verified the layer.
- **Payload hygiene**: Fast refuses a payload file that Git ignores (so the test gate never covered
  it) and any credential-like, log, temporary, or OS metadata file under `release/payload`; the
  release builder refuses the same names.

When a change takes effect depends on the harness; Plan, Apply, Verify, Rollback, and doctor print
the applicable lines:

- Kilo loads its plugin, runtime modules, commands, skills, and `AGENTS.md` at startup: stop Kilo
  before Apply or Rollback and restart it without `--pure` afterwards. A plugin overlay additionally
  requires a fresh healthy plugin record (doctor's "DEV overlay plugin restart" check).
- Claude Code loads changed instruction files, skills, and `.claude/settings.json` (hooks and
  permissions) only in a **new session**, and runs changed adapter and runtime code on the **next hook
  invocation**.
- Doctor and checkpoint script changes take effect on their next invocation.

Fast Apply/Rollback and Full Apply/Finalize share a per-target mutation lock (a lock directory under
the transaction root that names its owner), and an active Full
pending marker blocks Fast. A manual Brain Git checkpoint while an overlay is active records the
overlaid bytes in HEAD; that is harmless for a later Full release, which absorbs the overlay, but a
Rollback then shows those files as working-tree changes.

### Full release upgrade

Run the updater from the installed vault and point to a newer built release's script:

```sh
node <temp>/firstbrain-build/firstbrain-X.Y.Z/scripts/update.mjs --mode plan
node <temp>/firstbrain-build/firstbrain-X.Y.Z/scripts/update.mjs --mode apply
node <temp>/firstbrain-build/firstbrain-X.Y.Z/scripts/update.mjs --mode verify
node <temp>/firstbrain-build/firstbrain-X.Y.Z/scripts/update.mjs --mode finalize
```

Version 1.1.0 verifies an exact healthy 1.1.0 install idempotently (an intact Fast overlay included)
and supports only the direct 1.0.0-to-1.1.0 edge. Stop Kilo before Apply and keep it stopped through
Finalize. The migration is specified in `migrations/1.0.0-to-1.1.0/MIGRATION.md`; in summary:

- An active DEV overlay of 1.0.0 is absorbed as described below (it may record no data step, because
  this edge declares none); a pending or interrupted overlay transaction blocks every mode until the
  Fast route that applied it recovers it with Rollback.
- Apply replaces the 49 managed paths of 1.0.0 and creates the 4 new ones (the plan usage reader
  `.brain/runtime/claude/usage.mjs`, the token report `.brain/runtime/claude/token-report.mjs`, the
  keep-warm module `.brain/runtime/claude/keepwarm.mjs`, and the skill
  `.claude/skills/brain-keepwarm/SKILL.md`); nothing is removed and no data step runs.
- `.brain/config.json` changes only `brainVersion`; every other property, including the optional
  `language`, `git.backup`, `secrets`, `maintenance`, `search`, `review`, and `keepWarm` blocks,
  keeps its value and position. The upgrade turns no feature on and registers no schedule: the first
  Claude Code session start afterwards lists the features that new installations turn on but that are
  off in this vault, once, and the agent enables only the ones you accept.
- Finalize writes the 1.1.0 installed manifest, creates a path-limited local upgrade commit, and
  writes `.firstbrain-version` last. Start a new Claude Code session (restart Kilo when it is
  enabled) and run doctor afterward.

#### Upgrading a 0.4.2 vault (the 1.0.0 release)

A 0.4.2 vault upgrades to 1.0.0 first, with the updater of the 1.0.0 release (the 1.1.0 updater
refuses it), and then to 1.1.0. The 1.0.0 updater verifies an exact healthy 1.0.0 install
idempotently and supports only the direct 0.4.2-to-1.0.0 edge. Stop Kilo before Apply and keep it
stopped through Finalize. That migration is specified in `migrations/0.4.2-to-1.0.0/MIGRATION.md`;
in summary:

- An active DEV overlay is **absorbed**, not refused: its ledger must be intact and bound to the
  installed 0.4.2 manifest, every data step it recorded must be declared by the migration (both
  reviewed data steps are), the backups capture the overlaid bytes, and Apply retires the ledger as a
  journaled mutation. A failed Apply or `--recover-previous` returns to the exact overlaid state;
  Finalize leaves official 1.0.0 bytes and no ledger. A pending or interrupted overlay transaction
  blocks every mode until the Fast route that applied it recovers it with Rollback.
- Apply verifies the complete current managed payload against the installed 0.4.2 manifest (or the
  overlay record), creates an external owner-bound journal and backups under
  `<LocalAppData>/FirstBrain`, replaces the 36 kept managed paths, creates the 13 new ones (the thread
  and knowledge review tools, the Node doctor and checkpoint, the runtime identity module
  `.brain/runtime/lib/identity.mjs`, and the two Kilo plugin files under their 1.0.0 names; a path an
  overlay already added is replaced from its overlay bytes), and removes 6 paths of 0.4.2 (the four
  PowerShell doctor and checkpoint files and the two Kilo plugin files under their pre-1.0 names)
  after backing them up.
- It runs the two reviewed data steps (recent sessions and knowledge duplicate sections) where they
  still change something; they are no-ops when a Fast overlay already applied them. A file a step
  creates or deletes is journaled, restored by rollback, and committed by Finalize.
- It then runs the identity data step `2026-12-10-firstbrain-identity`, which moves the generated
  marker lines of the legacy marker family in `memory/daily/`, `memory/threads.md`,
  `memory/recent-sessions.md`, and `people/`, the workspace-independent block markers and the seeded
  state comment in `.gitignore`, and the processed-daily ledger `$schema` to the `firstbrain`
  identity, byte for byte and at equal length; summary bodies, the ledger's processed pairs, and every
  other user-owned file stay untouched.
- It changes `.brain/config.json` only by promoting `brainVersion` and adding
  `"language": "Turkish"` directly after it when no `language` key exists, because 0.4.2 vaults were
  instructed to reply in Turkish. Every other property keeps its value and position (the `harnesses`
  selection, every model value, and the optional `git.backup` and `secrets` blocks included); the
  file is written back as two-space JSON, so the layout the 0.4.2 PowerShell tools wrote is
  normalized.
- The updater verifies the Kilo CLI and the configured model references when Kilo is enabled (a Kilo
  version other than the tested 7.8.1 is reported as a warning and never blocks), and
  probes the Claude Code CLI (2.1.277 or later) when Claude Code is enabled. The Claude Code probe is
  a warning only and never blocks.
- While an update is in progress the updater holds
  `.brain/runtime/state/package-update-pending.json`, and the Claude Code adapter does nothing until
  the update is finalized or rolled back.
- The 1.0.0 updater writes its journal and backups under `<LocalAppData>/FirstBrain` and only reads
  the external state folder of 0.4.2: Plan and Apply refuse while that folder holds an update lock or
  an unfinished install, update, or DEV overlay journal for this vault. Keep the old folder until the
  upgrade is finalized and verified (a Full rollback returns to a 0.4.2 vault that uses it), then
  delete it by hand.
- A `generated-images/` folder that a 0.4.2 template created is ordinary user content: the upgrade
  neither removes nor requires it, and 1.0.0 templates no longer create it.

Verify leaves the 0.4.2 version marker (the legacy marker file) and the installed manifest at 0.4.2.
Finalize refuses unrelated staged, unstaged, or untracked work (checkpoint user changes before
Apply), writes the 1.0.0 installed manifest, creates a path-limited local upgrade commit that adds
`.firstbrain-version` and deletes the legacy marker, writes `.firstbrain-version` last, and then
removes the legacy marker from the working tree (recovery completes that cleanup if it is
interrupted). Restart Kilo, start a new Claude Code session, and run doctor afterward (its `Legacy
identity markers` row must pass). Every other source version, missing marker, partial state, remote
other than the configured backup remote, dirty managed hash, active transaction owner, or unreviewed
path fails closed.

For interrupted Apply recovery, inspect the external journal and run:

```sh
node <release>/scripts/update.mjs --mode apply --recover-previous
```

To undo a completed Apply (in the Applied or Verified state) that you reviewed and do not want, run
`node <release>/scripts/update.mjs --mode rollback`. It restores the exact pre-Apply bytes and is
refused once Finalize has created the upgrade commit.

Each release upgrades from exactly one predecessor; there is no multi-hop run. A vault older than
0.4.2 is first upgraded release by release with each earlier release's own updater (those releases
ship PowerShell updaters, which need Windows PowerShell 5.1); those archived releases are not part of
this repository.

## 9. Self-hosted source and project repositories

After installation and operational doctor verification, project source may be placed under
`workspace/<project>/`. The location does not by itself create independent Git ownership. A direct
child with a `.git` file or directory is independent and needs its exact `/workspace/<project>/`
entry in the root `.gitignore` ownership block. Every checkpoint (automatic or manual) keeps that
block current: it adds an entry for each new independent repository and drops an entry whose
directory was deleted. An entry whose directory still exists without `.git` is never dropped
automatically, because un-ignoring it would expose that directory to Brain root Git; the checkpoint
then fails and names the entry until a person decides. Doctor reports a block that the next
checkpoint will update as a warning. A direct child without `.git` belongs to Brain root
Git and may be committed only by an explicitly requested manual checkpoint. Store durable project
context under `projects/` and read a project's own `AGENTS.md` before changing source. In Claude
Code, apply the machine-local settings in section 7 so those repository `AGENTS.md` files keep
loading and independent repositories stay searchable from the vault root.

When you develop FirstBrain itself, keep its source checkout as an independent repository under
`workspace/` and deliver changes from there with the Fast route (section 8). When a release is requested, build it into a temporary directory outside the
vault, run the updater from that external staging copy, then remove the staging copy after
successful finalization. Keep immutable release archives in the source
workspace; never execute an updater from a path contained by its target vault.

## 10. Git checkpoints

The baseline commit is part of requested installation finalization. Later commits use:

```sh
# Explicitly requested commit
node .brain/managed/scripts/brain-checkpoint.mjs --mode manual

# Runtime-only example: automatic mode requires every generated path explicitly (one flag per path)
node .brain/managed/scripts/brain-checkpoint.mjs --mode automatic \
  --generated-path memory/daily/YYYY-MM-DD.md --generated-path memory/recent-sessions.md \
  --generated-path memory/threads.md --generated-path memory/processed-daily.json
```

Manual checkpoint checks vault/repository and hybrid workspace ownership, then stages all non-ignored
Brain-root changes with `git add -A` and commits when changes exist (otherwise no-op). It does not
pre-scan candidate names, file content, binary magic, or size: users must exclude secrets and other
sensitive files before explicitly requesting it. If validation, staging, or commit fails, the exact
original index is restored. Automatic checkpoint retains its narrower scope: only explicit generated
Markdown under `memory/**` or `knowledge/**`, plus the exact portable
`memory/processed-daily.json` ledger, and rejects every binary and every workspace path.
Doctor and both automatic checkpoint implementations require that exact case-sensitive ledger path
to exist and satisfy its strict unique lowercase event/digest-pair schema.

Both modes fail if the Brain root has any remote or an unsafe repository operation exists; child
repository remotes are allowed. The one exception is the backup remote (a new installation configures
a private GitHub repository by default, see section 4): when
`.brain/config.json` enables `git.backup`, that single remote (with exactly its configured URL) is
allowed, added by the checkpoint when missing, and every checkpoint run ends by pushing the current
branch to it (never forced, no tags). A failed push keeps the commit, is recorded in
`.brain/runtime/state/backup-state.json`, shows in session context and Doctor (`Backup push status`),
and is retried by the next checkpoint. See `docs/CONFIGURATION.md`, "Backup remote". Automatic mode refuses a pre-staged index and stages only explicit
generated paths; unrelated user paths remain untouched. Manual mode checks repository and workspace
ownership, not candidate file content, and restores the exact prior index on validation, staging, or
commit failure. Automatic state is local runtime state and is Git-ignored. The automatic daily limit
is shared by both harnesses: one successful automatic checkpoint per local date, from either Kilo or
Claude Code. `/brain-checkpoint` works the same way in both harnesses and invokes no model.

Compiled paths that still wait for their automatic checkpoint (after `/brain-compile` or a failed
checkpoint) do not block compilation: the next automatic run compiles pending summaries and its single
checkpoint commits both. A failed automatic checkpoint is recorded with its one-line reason as
`lastCheckpointFailure` in `.brain/runtime/state/plugin-compile.json`, retried at every session event
after the compile hour, and cleared by the next successful finalize. While it fails, session context
and Doctor (`Automatic checkpoint status`) name the failure, its reason, and how many compiled files
are not committed.

## 11. Obsidian

Obsidian is optional. If the user opens the target as an Obsidian vault, all knowledge remains
ordinary Markdown. The package does not install Obsidian or configure synchronization.
