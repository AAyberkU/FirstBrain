# FirstBrain

[![CI](https://github.com/AAyberkU/FirstBrain/actions/workflows/ci.yml/badge.svg)](https://github.com/AAyberkU/FirstBrain/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

FirstBrain is a local, Markdown-first memory runtime for coding agents: it summarizes every session
into a Git-versioned vault of plain files and gives the next session a bounded slice of that memory
at startup.

![FirstBrain demo](docs/assets/demo.svg)

## Why

Coding agents forget everything between sessions. Each new session re-reads the same files,
re-learns the same decisions, and loses the open work of the last one unless someone pastes it back
in. Agent harnesses already offer memory files of their own (Claude Code has `CLAUDE.md` and its
auto memory), and they are readable Markdown too. What they leave to you is everything around the
files: the agent writes them ad hoc, when it decides to and in whatever shape it chooses; nothing
checks what it writes; there is no history to diff or revert; and the memory belongs to one harness.

FirstBrain takes a different approach and keeps a vault of ordinary Markdown in a local Git
repository:

- **Automatic.** Every session is summarized in the background when it pauses or ends, and the next
  session starts with a bounded slice of recent sessions and open threads. Nobody has to remember
  to save anything.
- **Validated.** Model output is never written as-is. Every summary and every knowledge update
  passes a strict schema and content check before it touches disk, inside a recoverable transaction.
- **Version-controlled.** An installation starts with a baseline commit, and the runtime makes at
  most one automatic, path-limited commit per day. Every change to memory is a diff you can review
  or revert.
- **Harness-neutral.** One core with thin adapters: Claude Code is the primary harness and Kilo an
  experimental second one, and both share one vault. The files are plain Markdown you can read,
  grep, open in Obsidian, and edit.
- **Self-contained.** Node.js 20.11+ built-ins only: no npm dependencies, no server, no database, no
  API key. Model calls reuse your existing Claude Code login.

## How it works

The agent harness (Claude Code) fires hooks. The hooks stay fast and never block the session; all
model work happens in detached background workers.

```mermaid
flowchart TD
    SS["SessionStart hook"] -->|"bounded context: recent sessions + active threads"| AG["Agent session"]
    AG --> EV["Stop / PreCompact / SessionEnd hooks"]
    EV -->|"spawn detached, exit 0"| WK["Background worker"]
    WK --> RD["Read session log transiently: user and assistant text only"]
    RD --> SM["Tool-less model call: no tools, no settings, no hooks"]
    SM --> VL{"Strict validation"}
    VL -->|"rejected"| RT["Nothing written; cursor stays; retried later"]
    VL -->|"accepted"| TX["One recoverable transaction"]
    TX --> DN["memory/daily/*.md"]
    TX --> TH["memory/threads.md"]
    TX --> RC["memory/recent-sessions.md"]
    DN --> CP["Daily compile, once per local day"]
    CP --> KN["knowledge/concepts/*.md"]
    CP --> GC["Daily Git checkpoint: generated paths only"]
    RC -.->|"next session"| SS
    TH -.->|"next session"| SS
```

1. **SessionStart** verifies the installation and injects bounded continuity: the most recently
   active sessions and the active threads ordered by when they were last touched (9,000 characters
   in total). Threads untouched for 14 days are only counted, never injected or closed
   automatically.
2. **Stop** starts a worker that summarizes once at least 6,000 new characters of conversation
   exist; **PreCompact** and **SessionEnd** always flush. A Stop worker skips a session whose
   per-session lock another worker holds (a later hook picks up the rest); a flush worker waits for
   the lock instead, because it is the last chance to summarize the session's tail. A worker reads
   the session log transiently (tool calls, reasoning, and system text are dropped), chunks it, and
   asks the model for a summary through an isolated `claude -p` call with no tools, no user or
   project settings, and no session persistence. The summary model is Claude Code's `sonnet` alias
   by default and the daily compile uses `opus` (both set in `.brain/config.json`); every call runs
   on your Claude Code login and counts against your plan's usage.
3. The result is validated against a strict protocol (schema, size limits, transcript-shaped text,
   credentials). Only then are the daily entry, thread updates, recent-session list, deduplication
   state, and session cursor written, all in one transaction.
4. Once per local day (from 18:00 by default) the first worker also **compiles** pending daily
   entries into durable knowledge notes with source-digest provenance, then makes the day's single
   automatic **Git checkpoint** of exactly the generated paths.

### Vault layout

The installer creates a Git repository with exactly these top-level entries (plus `.git/` and the
`.firstbrain-version` marker):

| Path | Contents | Written by |
| --- | --- | --- |
| `memory/index.md` | Map of the memory folder | Package template |
| `memory/daily/` | One file per day of validated session summaries | Runtime |
| `memory/threads.md` | Open work items with stable IDs (open, update, resolve) | Runtime |
| `memory/recent-sessions.md` | Deterministic list of the most recently active sessions | Runtime |
| `memory/processed-daily.json` | Ledger of summaries already compiled | Runtime |
| `memory/profile.md`, `memory/rules.md` | Durable user facts and working rules | Agent, on request |
| `knowledge/` | `index.md`, compiled `concepts/`, and `connections/` | Runtime (daily compile) |
| `people/` | Person notes; one generated block per note, the rest user-owned | Agent and runtime |
| `inbox/`, `projects/`, `areas/`, `resources/`, `goals/`, `decisions/`, `journal/`, `archive/` | Ordinary notes, each with an `_index.md` | You and the agent |
| `templates/` | Note templates (daily summary, decision, knowledge, note, person, project) | You |
| `workspace/` | Source repositories; a child with its own `.git` stays independent | You |
| `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.kilo/` | Agent instructions, hooks, slash commands | Package (hash-verified) |
| `.brain/runtime/`, `.brain/managed/` | Runtime, adapters, doctor, checkpoint | Package (hash-verified) |
| `.brain/config.json` | Models, harnesses, language, automation policy | You |
| `.gitignore` | Ignores credentials, runtime state, and machine-local settings; holds the independent-repository block | Package template, then you |

## Quick start

Requirements: Node.js 20.11 or later, Git, and the Claude Code CLI 2.1.277 or later, signed in (on
Windows, the native `claude.exe` installation). Windows, macOS, and Linux are supported.

Build a release from a clone. The clone, the build output, and the vault must be three separate
directories, none inside another. The commands below work as written in Bash, zsh, and PowerShell
(they use `$HOME` instead of `~` for paths passed to `node`, and no `&&`, which Windows
PowerShell 5.1 does not support).

```sh
cd ~
git clone https://github.com/AAyberkU/FirstBrain.git
node FirstBrain/scripts/build-release.mjs --output-directory firstbrain-build
```

Install into a new, empty directory outside both the clone and the build output. The installer
always targets the current working directory.

```sh
mkdir ~/brain
cd ~/brain
node "$HOME/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs" --mode plan       # read-only checks
node "$HOME/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs" --mode apply      # copy the payload, journaled
node "$HOME/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs" --mode verify     # re-hash everything
node "$HOME/firstbrain-build/firstbrain-1.1.0/scripts/install.mjs" --mode finalize   # git init, baseline commit, version marker
```

Plan and Apply accept these options:

- `--harness claude|kilo|both` selects the enabled harnesses (default `claude`).
- `--language <name>` sets the agent's reply language (default `English`), for example
  `--language Turkish`.
- Five features are on by default in a new installation, and each can be turned off (Plan lists
  what each choice will do; [`brain.md`](brain.md) has the installing agent ask you first):
  - `--backup create|create:<name>|url:<url>|off`: a private GitHub backup repository, created
    with the GitHub CLI (`gh`, installed and logged in) or given as a URL, pushed after the daily
    checkpoint. Without `gh` or a URL the backup is skipped with a warning.
  - `--secrets vault|block`: keep credentials you give in `secrets/` (plain text, also in the
    backup and in Git history) or refuse them.
  - `--scheduled-doctor on|off`: a daily read-only health check, registered with Task Scheduler,
    launchd, or cron.
  - `--auto-hint on|off`: add up to 2,000 characters of matching notes to a prompt.
  - `--review on|off`: the monthly brain-review and its hourly scheduled check (Claude Code only).

An upgrade never changes an existing vault's configuration. Instead, the first Claude Code session
after an upgrade to 1.1.0 or later lists the features that are off there, once, and the agent offers
them.

Then start your first session in the vault:

```sh
cd ~/brain
claude
```

Accept the folder trust prompt so the project hooks load, then run `/brain-doctor`; it should end
with `VERDICT: HEALTHY`. Work normally. After the session ends, the summary appears in
`memory/daily/`, and the next session starts with it in context. The same check is available from a
shell:

```sh
node .brain/managed/scripts/brain-doctor.mjs --mode verify --harness claude-code
```

Finish with the recall check: save a harmless sample fact with
`/brain-remember The recall-check word is heron.`; it goes into `memory/profile.md`, and
`git diff -- memory/profile.md` shows the one added line. Then quit, start a new session with
`claude` (not `--continue`), and ask "What is my recall-check fact?" without repeating it. The
installation counts as working only when the new session answers correctly (see
[`SETUP.md`](SETUP.md), "Recall check").

[`SETUP.md`](SETUP.md) is the full operator runbook (recovery, updates, Kilo, machine-local
settings). [`brain.md`](brain.md) is a one-prompt install guide written for a coding agent.

## Features

- **Session continuity**: bounded context at session start, from recent sessions and active threads.
- **Background summarization**: hooks start detached workers that never block or fail a session.
  Earlier sessions of the last 30 days that were never fully summarized are caught up in the
  background, up to three per session start (configurable), oldest first; `brain-claude.mjs
  backfill` catches up the rest on request.
- **Unsaved-correction notice**: the summarizer marks corrections and lasting preferences as rule
  candidates. While `memory/rules.md` is unchanged, the next session start lists them once and the
  agent asks whether to save them; nothing is written to the rules automatically.
- **Vault search**: `node .brain/runtime/knowledge-review.mjs search "<keywords>"` ranks passages of
  compiled knowledge, threads, and project notes with a prebuilt keyword index (BM25 with case and
  diacritic folding, light English and Turkish stemming, and typo tolerance; no model, no embeddings,
  about 0.1 s). The compile writes English and reply-language keywords into each note, and
  `brain-claude.mjs keywords` backfills older notes. The auto-hint, a `UserPromptSubmit` hook
  (`search.autoContext`, on in new installations), adds up to two matching passages to a prompt, labelled as
  data; `brain-claude.mjs search-report` shows how often they were opened or cited.
- **Threads**: open work tracked by stable IDs with explicit open, update, and resolve operations.
  The summarizer sees every active thread ID, so it updates existing work instead of duplicating it.
- **Knowledge compilation**: a daily pass turns validated summaries into concept notes. Updates
  require the note's exact current bytes, keep source provenance, and keep titles unique. Person
  notes get one generated block each.
- **Local Git**: a baseline commit at install time, one automatic checkpoint per day limited to
  generated paths, manual checkpoints on request, and no remote except one private backup remote
  (a new installation creates it on GitHub with `gh` or takes your URL), pushed after each
  checkpoint. Doctor warns when the GitHub backup repository is public.
- **Slash commands**: `/brain-capture`, `/brain-remember`, `/brain-status`, `/brain-doctor`,
  `/brain-compile`, and `/brain-checkpoint`. Compile never touches Git; checkpoint never calls a
  model.
- **Doctor**: a read-only health check of hashes, configuration, ledgers, markers, adapter health,
  compile freshness, and Git policy, plus warning-only maintenance rows (rules file size, broken
  instruction links, old inbox notes, unreadable notes, session logs about to expire unsummarized).
  A daily scheduled run (registered at install) shows one notice at the next session start when
  something is wrong, repeats it weekly while it lasts, and reports the recovery.
- **Privacy defaults**: raw transcripts are never copied into the vault. Credentials you give are
  kept in a local `secrets/` folder (the secrets vault, on in new installations) and redacted from
  generated memory; with the secrets vault off, credential-shaped text in model output blocks
  persistence.
- **Monthly brain-review** (Claude Code; on in new installations): a model reads the daily summaries since the last
  review, threads, rules, profile, every compiled note, projects, people, decisions, goals, inbox,
  read-only Git history of the workspace repositories, and (for rule candidates only) your own
  messages, and proposes fixes; a second model call tries to refute each proposal, and only the
  survivors are applied, all together at the end, after a checkpoint and a byte-exact undo bundle;
  retired notes and older reports are moved to `archive/`, never just deleted.
  It closes finished threads, fixes or merges stale notes, adds rules you stated, moves
  project-specific rules to their notes, and updates stale profile facts, project status lines,
  and person profiles. `brain-claude.mjs review run --dry-run` shows the plan first; `review undo`
  reverses a whole run. An hourly scheduled check (no model) starts it every four weeks in the
  window before your weekly usage reset, only when the usage gate shows room.
- **Keep-warm** (optional, Claude Code, off by default): `/brain-keepwarm` keeps an idle session's
  one-hour prompt cache warm, for example while background agents run for hours. While you have it
  on, a background hook wakes Claude with a tiny ping a few minutes before the cache would expire;
  Claude answers "." and the cache lifetime restarts. Each ping is a small request that re-reads the
  cached conversation, so it saves money only when the session would otherwise sit idle past the
  cache lifetime and then continue. It turns itself off on a 5-minute cache, a ping that missed the
  cache, the session end, an optional hour limit, or an optional weekly usage brake, and never pings
  a busy session or an already expired cache.
- **Plan usage and token report** (Claude Code): `brain-claude.mjs usage` prints your plan's
  five-hour and weekly usage with their reset times, read with your Claude Code login (the token is
  never printed or stored); `usage gate` answers go, wait, weekly cap, or stop for big agent runs; and
  `usage report` shows, read-only from your local Claude Code transcripts, where tokens went (by day,
  model, project, session, subagent, session start, tool output, and hook context). The usage
  endpoint is undocumented and can change: when it fails, the reading is unknown and scheduled
  reviews do not start.
- **Bulk review tools**: `thread-review.mjs` and `knowledge-review.mjs` apply reviewed batches of
  thread or knowledge changes without a model call, with plan, apply, and undo.
- **Obsidian-compatible**: the vault is plain Markdown with no harness-specific format.

## Engineering highlights

Most of the code is about making file writes and upgrades safe to interrupt. The reasoning behind
each choice is in [`docs/DESIGN.md`](docs/DESIGN.md).

- **One core, thin adapters.** Chunking, prompts, validation, persistence, compilation, and the
  checkpoint live once in a harness-neutral module (`.brain/runtime/automation.mjs`). An adapter
  supplies only normalized messages and a function that calls a model.
- **Validate before write.** Model calls have no tools. Their output must pass strict validators
  before any byte is written; a rejected result writes nothing and leaves the source retryable.
- **Crash-safe persistence.** Atomic temp-file-and-rename writes, write-ahead journals for
  multi-file transactions, directory locks with PID and start-time ownership plus heartbeats, and a
  path policy that refuses symlinks, junctions, and writes outside allow-listed paths.
- **Transactional installer and updater.** Plan, Apply, Verify, and Finalize stages, an external
  journal with verified backups, fault injection in tests (partial copies, failures after the Nth
  mutation, crashes during Finalize), crash recovery, and byte-exact rollback.
- **Two update routes.** *Fast* overlays a tested source tree onto an installed vault as a
  hash-bound, stackable, reversible layer. *Full* cuts a versioned release with a reviewed migration
  that absorbs any active overlay.
- **Data steps.** Declarative, idempotent transformations of existing vault data, with declared
  write sets, backups, and rollback, shared by both update routes.
- **Test gate bound to the source tree.** A passing test run records the SHA-256 digest of the exact
  source tree; a Fast update refuses to apply any other tree unless the operator explicitly passes a
  skip flag, which is printed as a warning, recorded in the overlay ledger, and shown by the doctor.
- **Cross-platform port.** The tooling moved from PowerShell to Node.js behind parity tests that
  used the old implementation as an oracle, then the old implementation was deleted.

## Status and scope

Version **1.1.0** (what changed: [`CHANGELOG.md`](CHANGELOG.md)). 1.0.0 was the first public release.

- **Claude Code** is the primary harness (CLI 2.1.277 or later).
- **Kilo** is an experimental adapter (`--harness kilo` or `both`), tested against Kilo CLI 7.8.1 on
  Windows. Both harnesses share one vault, so switching needs no migration.

FirstBrain does not:

- sync to a cloud service, run a server, or push anywhere except the private backup remote chosen
  at install (or configured later);
- use embeddings, a vector index, or semantic search: retrieval is bounded injection, a local
  keyword index, and the agent reading and searching files;
- store raw transcripts or hidden reasoning, or credentials outside `secrets/` (and there only
  while the secrets vault is on);
- ask for an API key: model calls (`sonnet` for summaries, `opus` for the daily compile and the
  optional monthly review by default) use your Claude Code login and count against your plan's
  usage;
- support multiple users or shared vaults.

Summaries and compiled notes are written by a model, so they can be incomplete or wrong. They are
plain files under Git, so you can read, correct, or revert them.

## Development

```sh
node tests/run-all.mjs --gate quick   # parse, Node, checkpoint, Fast-route groups, plus slower groups when changed paths need them
node tests/run-all.mjs --gate full    # every group in parallel; the default, required before a release
```

About 650 tests on the Node.js built-in test runner. They run against temporary fixtures and mock
Claude Code and Kilo executables; they never call a live model or touch a real vault. The installer,
updater, and lifecycle tests build this source as the predecessor and upgrade it to a synthetic next
release, so a fresh clone runs every fault loop. Only the tests of the one-time 0.4.2 -> 1.0.0
upgrade need archived releases (0.4.2 and 1.0.0) that are not in this repository; they skip, and the
gate prints one note. A passing run is recorded against the digest of the Git source tree, so run
the suite from a Git checkout. The Kilo plugin-load smoke test is skipped unless Kilo CLI 7.8.1 is
installed. CI runs the test runner through [`.github/workflows/ci.yml`](.github/workflows/ci.yml),
and [`.github/workflows/published-upgrade.yml`](.github/workflows/published-upgrade.yml) installs
every published release from its GitHub asset and upgrades it with the current Fast route and Full
updater (`tests/published-upgrade.mjs`).

Repository map:

- `scripts/`: release builder, installer, Full updater, Fast route, package doctor.
- `release/payload/`: everything copied into a vault, including the runtime under `.brain/runtime/`.
- `src/firstbrain.mjs`: the Kilo plugin source.
- `migrations/`, `data-steps/`: the reviewed migration registry and vault-data transformations.
- `tests/`: the test suites and `run-all.mjs`.
- `docs/`: [architecture](docs/ARCHITECTURE.md), [requirements](docs/REQUIREMENTS.md),
  [configuration](docs/CONFIGURATION.md), [release procedure](docs/RELEASE.md), and [design
  decisions](docs/DESIGN.md).

## License

MIT, copyright (c) 2026 AAyberk. See [`LICENSE`](LICENSE).

## Author

Ahmet Ayberk Uzun ([AAyberkU](https://github.com/AAyberkU)), aayberkuzun@gmail.com
