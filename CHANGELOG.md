# Changelog

## 1.1.0

### What's new in 1.1.0

- **Unsaved-correction notice.** The summarizer marks corrections and lasting preferences you state
  as rule candidates. While `memory/rules.md` is unchanged, the next session start lists them once
  and the agent asks whether to save them; nothing is written to your rules automatically.
- **Doctor maintenance rows.** Warning-only checks of the rules file size, broken instruction links,
  old inbox notes, unreadable notes, and session logs about to expire unsummarized, plus a
  `Backup repository visibility` row that warns when the GitHub backup repository is public.
- **Session catch-up and backfill.** Earlier sessions of the last 30 days that were never fully
  summarized are caught up in the background, a few per session start (configurable);
  `brain-claude.mjs backfill` catches up the rest on request.
- **Scheduled doctor.** A daily read-only health check (Windows Task Scheduler, macOS launchd, or a
  Linux crontab line) that shows one notice at the next session start when something is wrong,
  repeats it weekly while it lasts, and reports the recovery.
- **Vault search.** `node .brain/runtime/knowledge-review.mjs search "<keywords>"` ranks passages of
  compiled knowledge, threads, and project notes with a local keyword index (no model, no
  embeddings). Compiled notes get English and reply-language keywords; `brain-claude.mjs keywords`
  backfills older notes. The agent instructions ask agents to search before answering about past
  work.
- **Auto-hint.** An optional `UserPromptSubmit` hook (`search.autoContext`) adds up to two matching
  passages (about 2,000 characters) to a prompt, labelled as data; `brain-claude.mjs search-report`
  shows how often they were opened or cited.
- **Monthly brain-review** (Claude Code). A model reviews threads, rules, profile, compiled notes,
  projects, and people since the last run; a second call tries to refute each proposal, and only the
  survivors are applied, after a checkpoint and a byte-exact undo bundle. `review run --dry-run`
  shows the plan, `review undo` reverses a run, and an hourly scheduled check (no model) starts it
  every four weeks when the usage gate shows room.
- **Plan usage, usage gate, and token report** (Claude Code). `brain-claude.mjs usage` prints your
  plan's five-hour and weekly usage, `usage gate` answers go, wait, weekly cap, or stop for big
  agent runs, and `usage report` shows where tokens went, read-only from your local transcripts.
  The usage reading comes from an undocumented account endpoint (with your Claude Code login; the
  token is never printed or stored) that can change without notice: when it fails, the reading is
  unknown, never 0, and scheduled reviews do not start.
- **Keep-warm** (optional, Claude Code, off by default). `/brain-keepwarm` keeps an idle session's
  one-hour prompt cache warm with a tiny ping a few minutes before it would expire, with automatic
  stops (5-minute cache, a missed cache, session end, an hour limit, a weekly usage brake).
- **Agent instructions.** When working in a `workspace/` repository, agents also read its fitting
  skills, which a vault session does not load.
- **Published-upgrade CI.** Every published release is installed from its GitHub asset and upgraded
  with the current Fast route and Full updater on Windows, macOS, and Linux.

### New installations: five features on by default

A new installation turns these on by default. The installing agent asks you about each one first
(`brain.md`), and each has an installer flag:

| Feature | Flag | What to weigh |
| --- | --- | --- |
| Private backup repository | `--backup create`, `create:<name>`, `url:<url>`, or `off` | A private GitHub copy pushed after the daily checkpoint (created with `gh`); if the repository is ever public, the whole brain is exposed. |
| Secrets vault | `--secrets vault` or `block` | The agent keeps credentials in `secrets/` and finds them without asking; they are plain text on disk, in the backup, and in Git history. |
| Scheduled doctor | `--scheduled-doctor on` or `off` | A daily read-only health check at near-zero cost, registered with the OS scheduler. |
| Auto-hint | `--auto-hint on` or `off` | Up to about 2,000 characters of matching notes added to a prompt. |
| Monthly brain-review | `--review on` or `off` | Keeps notes and rules current but spends a large number of tokens per run and edits on its own (every run undoes with one command); Claude Code only. |

Without `gh` (or for a public repository) the backup is skipped with a warning; a failed schedule
registration is a warning with the manual command. The installation still succeeds.

### Upgrading from 1.0.0

- Run the 1.1.0 release's `scripts/update.mjs` (Plan, Apply, Verify, Finalize). The edge
  `migrations/1.0.0-to-1.1.0/` replaces the 49 managed files of 1.0.0, adds 4, removes none, and
  runs no data step. An active Fast overlay is absorbed.
- **Your configuration is kept.** The upgrade changes only `brainVersion`; it turns no feature on and
  registers no schedule. The first Claude Code session after the upgrade lists, once, the features
  above that are off in your vault, and the agent enables only the ones you accept.
- A 0.4.2 vault upgrades to 1.0.0 first, with the 1.0.0 release's updater.

## 1.0.0

The first public release: FirstBrain on Node.js only, for Windows, macOS, and Linux, with Claude
Code as the primary harness and Kilo as an experimental adapter.
