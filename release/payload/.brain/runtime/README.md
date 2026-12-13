# Dependency-Free Runtime Core

These ECMAScript modules implement harness-neutral validation, path policy, durable deduplication,
immutable process ownership with metadata-only lock heartbeats, coordinated transactional file promotion, stable thread merging,
provenance-delimited and 48K-entry-bounded summary parsing, strict processed-daily ledger management,
historical provenance/title identity enforcement, generated person-note blocks and the people index
(in `knowledge-store.mjs`, promoted in the compile transaction), expected-absence transaction preconditions, and
restart-reconciled local Git checkpoint enforcement. The core modules make no Kilo or Claude Code
event or client calls and require no third-party package.

`automation.mjs` (exported through `index.mjs`) is the shared automation layer extracted from the Kilo
plugin without behavior change: bounded source chunking, the strict summary and compile protocols
and prompts, result validation, batch persistence, the compile gate with retry/backoff, forced
compilation, and the automatic checkpoint. An adapter supplies only normalized conversation messages
(`role`, `text`, and a stable `messageDigest`) and a model invoker that returns text. The summary
input carries every active thread ID plus the full text of the threads relevant to each chunk
(`summaryThreadContext`), and `memory-store.mjs` re-derives `memory/recent-sessions.md` from the
validated daily entries in every summary transaction (`recentSessionsBody`).

`thread-review.mjs` is the deterministic bulk thread review, run from the vault root:
`node .brain/runtime/thread-review.mjs plan <review.json>` validates a
`{ "title", "operations": [{ "id", "operation": "resolve" | "update" | "open", "text" }] }` file against
the active threads and dry-runs the persistence without writing; `apply <review.json> [--undo <file>]`
persists it through `persistValidatedSummaryBatch` as synthetic entries (event ID
`review:<plan digest>:<part digest>`, tag `thread-review`, only thread updates), split under the
100-update and 48,000-character entry limits, so daily audit entries, `memory/threads.md`,
deduplication state, and `memory/recent-sessions.md` change in one transaction. Re-applying a file is
a deduplicated no-op, resolve/update IDs that are no longer active are skipped and reported, and
`--undo` first writes the review that reverses the batch. Recent sessions leave review entries out, and
compilation records them as processed without sending them to the model.

`knowledge-review.mjs` is the manual compiled-knowledge consolidation, run from the vault root only
when the user asks (automation never runs it):
`node .brain/runtime/knowledge-review.mjs plan <review.json>` validates a
`{ "title", "operations": [{ "type": "upsert-knowledge", "article": { "slug", "title", "body", "sourceDigests", "tags" } }, { "type": "retire-knowledge", "slug" }] }`
file (the compile operation shapes, each slug once, up to 2,000 operations) and dry-runs the persistence;
`apply <review.json> [--undo <file>] [--expect-plan <digest>]` persists it in one transaction through
`persistKnowledgeReview` (`knowledge-store.mjs`), never touching `memory/processed-daily.json`. Every
touched existing note is bound to its content SHA-256, `--expect-plan` binds the apply to the digest
`plan` printed, every source digest must already be in a current compiled note or the processed-daily
ledger, and apply refuses while a compile holds the `plugin-compile` lock. `--undo` first writes the
review that restores every changed or retired note and retires every created slug. When writing a
review file:

- keep one subject per article, with a slug and title naming its stable identity (never a chapter,
  level, batch, or phase number), and retire the notes merged into it;
- keep every still-true unique fact of the merged notes and drop superseded facts, transient status
  (commits ahead or behind, pending or pushed state, test counts, hash lists), and session narration;
- set `sourceDigests` to the union of the merged notes' digests;
- write the body without the title heading or a Source digests section (the runtime adds both);
- never write credential values, only vault references such as `GitHub token → secrets/github.md`.

Every persisted upsert body (compile or review) loses a leading `# <same title>` heading and a trailing
model-written `## Source digests` section (`normalizeCompiledKnowledgeBody`).

Credential handling follows the vault's optional `secrets.mode` (`block` when absent), passed
explicitly as `{ secretsMode }` options; `automation.mjs` derives it from the configuration with
`secretsOptions(config)`. In `vault` mode the validators redact credential matches from model output
(`redactCredentials` in `lib/validate.mjs`) and the persistence and checkpoint content checks skip
only the credential patterns.

Checkpoint enforcement keeps independent direct workspace children ignored and out of the Brain
index, forbids gitlinks, permits root-owned workspace content only in explicit manual checkpoints,
and validates bounded PDF/image documents without lossy text decoding.

Two adapters sit on these modules. The reviewed Kilo plugin (installed as `.kilo/plugin/firstbrain.mjs`)
supplies structured data obtained through verified Kilo APIs. The Claude Code adapter in `claude/`
(`adapter.mjs`, with the entry `brain-claude.mjs` and subcommands `hook`, `worker`, `compile`, and
`verify`) supplies data read transiently from Claude Code session logs and is the only code here that
invokes the Claude Code CLI; it requires Claude Code 2.1.277 or later. Beside it, `claude/usage.mjs`
(`brain-claude.mjs usage` and `usage gate`, and the default brain-review gate) reads the plan usage
from the undocumented account usage endpoint with the Claude Code login, never printing or storing the
token, and `claude/token-report.mjs` (`usage report`) summarizes token use from the local Claude Code
transcripts without writing anything. Runtime state is stored only
under `state/`, which is Git-ignored and must never contain raw transcripts. It holds per-harness
health (`plugin-health.json` for Kilo, `claude-health.json` for Claude Code) and the Claude Code
session index (`claude-sessions.json`).

Runtime transaction staging, backups, and journals are deleted immediately after proven completion
or rollback. Journals that still require recovery and locks owned by live processes are retained.

`applySchedule` in `doctor/compat.mjs` registers and removes the vault's per-user OS schedules (the daily scheduled
doctor and the hourly brain-review check): a Task Scheduler task on Windows, a launchd agent on macOS,
and a marked crontab line on Linux, each through an injectable command runner. `brain-doctor.mjs
--mode register-schedule`, `brain-claude.mjs review register-schedule`, and the installer's Finalize
use it.
