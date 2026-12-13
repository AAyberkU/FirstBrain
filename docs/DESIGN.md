# Design Decisions

This document records the main design decisions behind FirstBrain, one section each, in the form
Context, Decision, Alternatives considered, Consequences. It explains why the system is built the
way it is; [`ARCHITECTURE.md`](ARCHITECTURE.md) describes what it does in full detail, and
[`REQUIREMENTS.md`](REQUIREMENTS.md) lists the accepted contract.

1. [Markdown files as the source of truth](#1-markdown-files-as-the-source-of-truth)
2. [One harness-neutral core with thin adapters](#2-one-harness-neutral-core-with-thin-adapters)
3. [Hooks that never block the session](#3-hooks-that-never-block-the-session)
4. [Tool-less summarization with strict
   validation](#4-tool-less-summarization-with-strict-validation)
5. [Bounded context injection](#5-bounded-context-injection)
6. [Atomic writes, journals, and locks](#6-atomic-writes-journals-and-locks)
7. [Daily compile and checkpoint gates](#7-daily-compile-and-checkpoint-gates)
8. [Two update routes with journaled transactions](#8-two-update-routes-with-journaled-transactions)
9. [Data steps for existing vault data](#9-data-steps-for-existing-vault-data)
10. [A test gate bound to the source tree](#10-a-test-gate-bound-to-the-source-tree)
11. [Porting the tooling to Node with an oracle](#11-porting-the-tooling-to-node-with-an-oracle)
12. [Versioned marker families with a legacy read
    path](#12-versioned-marker-families-with-a-legacy-read-path)
13. [Local keyword search with an optional per-prompt
    hint](#13-local-keyword-search-with-an-optional-per-prompt-hint)
14. [A monthly model review with a refuting
    verifier](#14-a-monthly-model-review-with-a-refuting-verifier)
15. [Features on at install, existing vaults offered
    once](#15-features-on-at-install-existing-vaults-offered-once)

## 1. Markdown files as the source of truth

**Context.** Agent memory has to survive harness changes, tool upgrades, and the user's own edits.
The user must be able to see exactly what the agent will be told, correct it, and undo a bad change.

**Decision.** All durable memory is plain Markdown in fixed folders (`memory/`, `knowledge/`,
`people/`, and the user's own note folders), inside a local Git repository. The only non-Markdown
data file is a small JSON ledger of compiled summaries. Machine-written regions are delimited by
HTML-comment markers that carry provenance (event ID and source digest), so generated and
user-authored text can share a file without ambiguity. Runtime state (cursors, locks, health) lives
in a Git-ignored state folder and can be rebuilt; it is not memory.

**Alternatives considered.**

- *SQLite or a JSON store*: easier to query and update atomically, but opaque to the user, not
  diffable in a useful way, and tied to the tool that reads it.
- *A vector database with embeddings*: enables semantic retrieval, but adds a dependency and an
  index that can drift from the text, and an embedding cannot be read or corrected by hand.
- *The harness's built-in memory*: zero setup, but harness-specific, opaque, and not versioned. The
  installed Claude Code settings turn it off so there is one memory, not two.

**Consequences.** Memory is greppable, works in Obsidian, and every change is a Git diff. The cost
is that the runtime must do the work a database would: atomic multi-file writes, locking, schema
checks on load, and strict ownership rules for generated blocks (sections 6 and 12). Retrieval is
bounded injection plus the agent searching files, not semantic search.

## 2. One harness-neutral core with thin adapters

**Context.** FirstBrain began as a plugin for one harness and later gained a second (Claude Code,
now the primary). Summarization, validation, compilation, and checkpointing are the hard parts, and
two copies of them would drift.

**Decision.** The automation lives once in `.brain/runtime/automation.mjs`. It was extracted from
the first plugin without behavior change. An adapter supplies only two things: normalized messages
(`role`, `text`, and a stable `messageDigest`) and a model invoker that takes a prompt and returns
text. Cursors, deduplication state, ledgers, compile state, and the once-per-day checkpoint gate are
shared; event IDs carry an adapter prefix (`claude:` or `kilo:`) so the two never collide.

**Alternatives considered.**

- *One implementation per harness*: simpler at first, but every protocol or validation change would
  need two reviews and two test suites.
- *A long-running local service that both harnesses call*: one process, but a daemon to install,
  supervise, and secure on three operating systems, for a workload that runs a few times per
  session.

**Consequences.** Adding a harness means writing a message reader and a model invoker. Both
harnesses can be enabled on one vault, and switching between them needs no migration. The core must
stay free of harness APIs; anything harness-specific belongs in an adapter.

## 3. Hooks that never block the session

**Context.** Hooks run inside the user's interactive session. A slow, failing, or hanging hook
directly degrades the agent the user is working with, and a model call can take tens of seconds.

**Decision.** Hooks do only cheap work: read the hook input, verify the installation, inject context
at `SessionStart`, and spawn a detached, unref'd worker process. The hook exits 0 on every path,
including unreadable input. Workers take a per-session lock. A Stop or catch-up worker does not wait
for it: if another worker holds it, it returns immediately and a later hook picks up the remaining
conversation. A flush worker (PreCompact or SessionEnd) waits for the lock instead, because the same
session's Stop worker may still be running and the flush is the last chance to summarize the
session's tail; it waits in its own detached process, never in the hook. The hook ignores
its own internal model calls (marked by an environment variable) and hooks fired inside subagents,
so it can never recurse. Failures are recorded as code-only health state that the doctor reports.

**Alternatives considered.**

- *Summarize synchronously in the hook*: simplest and immediately consistent, but it would stall
  every response and fail the session when the model or network fails.
- *A scheduled job (cron or Task Scheduler)*: decoupled from the session, but platform-specific,
  easy to break silently, and blind to when a session actually ended.

**Consequences.** The session never waits for memory, and a broken FirstBrain cannot break the
agent. In exchange, memory is eventually consistent: a summary lands seconds after the session, and
failures surface through the doctor and health records rather than as errors in the session. Durable
cursors make every worker idempotent, so duplicate or overlapping hooks are safe.

## 4. Tool-less summarization with strict validation

**Context.** The summarizer is a model reading untrusted conversation text. If it could use tools it
could act on that text; if its output were written directly, a single bad response could corrupt
memory, copy a transcript, or leak a credential into a Git history.

**Decision.** Each model call is an isolated `claude -p` process with no tools (`--tools ""`), no
user or project settings or hooks (`--restricted`, `--strict-mcp-config`), no session persistence, a
neutral temporary working directory, and a JSON schema for structured output. The output is then
checked by the runtime's own validators: the summary schema (bounded fields, thread operations
restricted to `open`, `update`, `resolve`), size limits that guarantee each entry fits one compile
batch, and content checks that reject transcript-shaped text, raw message arrays, hidden reasoning,
and credential patterns. All outputs of a job validate before anything is persisted.

**Alternatives considered.**

- *Trust the model with a careful prompt*: fewer moving parts, but a prompt is not a guarantee, and
  the failure would be written to disk and committed.
- *Let the summarizing agent edit files itself*: more flexible, but gives a model write access to
  the vault while it reads untrusted input.

**Consequences.** A rejected result writes nothing and leaves the cursor in place, so the exact
source is retried later. The validators are shared by both harnesses and are unit-tested
independently of any model. The cost is that some legitimate content (for example, quoted dialogue)
is refused, and the protocol is deliberately rigid.

## 5. Bounded context injection

**Context.** Memory only helps if the next session sees it, but context is expensive and noisy. An
injection that grows with the vault would eventually crowd out the actual task.

**Decision.** `SessionStart` injects at most 9,000 characters: the recent-sessions list (at most
4,000) and the active threads ordered by when they were last opened or updated. The recent-sessions
file is derived deterministically, with no model call, from the last 14 days of daily notes. Threads
untouched for 14 days are dormant: counted on one line, never injected, never closed automatically.
Everything else stays on disk, and the vault instructions tell the agent to search `memory/` and
`knowledge/` when a task needs older context.

**Alternatives considered.**

- *Inject everything*: complete, but unbounded in cost and quickly dominated by stale material.
- *Semantic retrieval per prompt*: relevant context on demand, but it needs embeddings and an index
  (see section 1) and a per-prompt hook on the hot path.
- *Inject nothing and rely on search*: cheapest, but the agent does not know what it does not know.

**Consequences.** Startup cost is constant regardless of vault size, and the injected text is
predictable and testable. Long-tail recall depends on the agent choosing to search, which is a
deliberate trade-off.

## 6. Atomic writes, journals, and locks

**Context.** Background workers, manual commands, and two harnesses can write the vault at the same
time, and any process can be killed mid-write: by a closed terminal, a reboot, or a crash.

**Decision.**

- **Atomic writes.** Every file is written to a temporary sibling, flushed to disk, and renamed into
  place.
- **Journals.** A multi-file change (a summary batch, a compile, a knowledge review) runs as one
  transaction: verified backups and a write-ahead journal first, then promotion. A global
  coordinator serializes transactions; at startup, only demonstrably abandoned journals are rolled
  back, byte for byte.
- **Locks.** Locks are directories (creation is atomic on every platform) with an immutable owner
  record (PID, process start time, nonce) and a heartbeat that touches only directory metadata. Live
  or unreadable owners are never reclaimed; dead owners and stale ownerless locks are.
- **Path policy.** Writes resolve through allow-listed roots and refuse symlinks, junctions, and
  other reparse points along the path.

**Alternatives considered.**

- *Plain `writeFile`*: a crash leaves a truncated note.
- *OS advisory locks (`flock`, `LockFileEx`)*: not exposed by Node.js built-ins, behave differently
  across platforms, and would need a native dependency.
- *A database for its transactions*: rejected with section 1.

**Consequences.** Every write path is crash-safe and recoverable, and the recovery logic is tested
by injecting a failure after each promotion step of a transaction. The cost is a sizable amount of
locking and recovery code that a database would otherwise provide, and unreadable ownership
deliberately fails closed, which can require a human to inspect a stale lock.

## 7. Daily compile and checkpoint gates

**Context.** Daily notes are raw material; durable knowledge needs consolidation. Compiling after
every session would be expensive and churn the knowledge notes, and committing after every summary
would bury the Git history in noise.

**Decision.** Compilation and the automatic checkpoint are gated to once per local day, at or after
a configured hour (18:00 by default). The first worker past that hour compiles pending daily entries
in chronological batches (complete entries only, never truncated) and then makes the day's single
automatic commit, limited to explicitly listed generated paths. A ledger of exact event ID and
source digest pairs records what has been compiled, so nothing is compiled twice and nothing is
skipped. Knowledge updates require the note's exact current bytes in the model's context, keep
source-digest provenance, and keep titles unique. Manual `/brain-compile` never touches Git, and
manual `/brain-checkpoint` never calls a model.

**Alternatives considered.**

- *Compile per session*: fresher knowledge, but several model calls a day rewriting the same notes.
- *Commit per summary*: finer history, but dozens of commits a day and more chances to commit
  something the user did not intend.
- *No automatic commits*: safest, but memory changes would go unversioned until the user remembers.

**Consequences.** One commit per day gives a readable history of how memory changed. A failed
compile keeps its entries pending and retries with backoff; a failed checkpoint is recorded, shown
at session start and by the doctor, and retried. The automatic checkpoint refuses a pre-staged index
and any path it did not generate, so it never commits user work by accident.

## 8. Two update routes with journaled transactions

**Context.** The vault contains package-managed files (instructions, hooks, runtime) next to user
data, and an update must never damage the latter. Version bumps with reviewed migrations are the
safe path but too heavy for every fix; an untracked copy of new files is fast but unsafe.

**Decision.** Two routes that differ in ceremony, not capability:

- **Fast** (`scripts/local-update.mjs`) overlays a tested source tree onto an installed vault as a
  layer: a read-only Plan lists every added, changed, and removed path with old and new SHA-256,
  then Apply stages bytes and verified backups outside the vault, journals each mutation, promotes
  atomically, writes a ledger hash-bound to the installed manifest, and runs the newly applied
  doctor; a failed doctor rolls the layer back. Layers stack, and `--mode rollback` (or `--all`)
  restores exact prior bytes using only the package scripts, with a frozen copy kept beside the
  backups.
- **Full** (`scripts/update.mjs` of a built release) moves to a new version through exactly one
  reviewed migration edge with a fixed path set, absorbs any active overlay, and commits once in
  Finalize, writing the version marker as the last operation.

Both routes are tested with fault injection: the updater test fails Apply after each of its
mutations in turn and asserts that the vault is restored byte for byte, with Git HEAD and the
version marker unchanged. Partial copies and failures during Finalize are injected the same way.

**Alternatives considered.**

- *Only versioned releases*: safe, but every small fix would need a version, a migration, and an
  archive.
- *Copy files over the vault*: fast, but no verification, no rollback, and no record of what
  changed.
- *A package manager*: solves distribution, not in-place migration of user data, and adds a
  dependency.

**Consequences.** Fixes reach a vault quickly without weakening the guarantees, and a release still
has a clean, reviewed edge. The cost is a large transaction layer (journals, pending markers that
make every tool fail closed until recovery, owner checks) and a test suite to match.

## 9. Data steps for existing vault data

**Context.** Some changes need existing user data transformed, for example a new configuration key,
a new generated file, or cleanup of notes written by an older runtime. Ad hoc scripts would bypass
backups and rollback, and could run twice.

**Decision.** Vault-data transformations are declarative data steps (`data-steps/<id>/step.json`)
interpreted by one engine shared by the Fast and Full routes. Each step has a fixed operation kind,
is idempotent, and declares the exact paths or globs it may write; package-managed paths, Git,
`workspace/`, and runtime state are always forbidden, and runtime-owned memory is writable only by
the specific step kinds built for it. Steps are backed up before running, recorded with the SHA-256
of their spec, and reversed by rollback. A step is never edited after it has been applied anywhere;
a change gets a new id.

**Alternatives considered.**

- *Imperative migration scripts*: maximally flexible, but hard to review, hard to make idempotent,
  and impossible to bound statically.
- *Transforming data lazily at read time*: no migration needed, but every reader carries every
  historical format forever.

**Consequences.** Data changes get the same plan, backup, journal, and rollback guarantees as code
changes, and a step that Fast already applied is a no-op in the next Full release. The cost is that
each new kind of transformation needs engine support and tests before it can be used.

## 10. A test gate bound to the source tree

**Context.** The Fast route can deliver a change minutes after it is written. "The tests passed"
must mean that these exact bytes passed, not an earlier version of the tree.

**Decision.** `tests/run-all.mjs` computes a SHA-256 digest of the source tree (Git's tracked and
non-ignored files) and, on success, records a pass for that digest outside the repository. Fast
Apply refuses unless a pass matches the tree it is about to apply. The Quick gate runs the core
groups and adds the slower installer, updater, and lifecycle groups only when files changed since
the last Full pass need them; Full runs everything in parallel and is required for a release.
Skipping tests is an explicit, user-approved override that is printed, recorded in the overlay
ledger, and shown by the doctor.

**Alternatives considered.**

- *Run the tests inside Apply*: the same guarantee, but Apply would hold the mutation lock (and keep
  the harness stopped) for the whole suite.
- *Trust a CI badge*: CI proves a commit passed, not that the working tree being applied is that
  commit.

**Consequences.** Any edit after a test run invalidates the pass, so an untested tree cannot be
applied by accident. The digest excludes ignored files, so Fast also refuses to ship payload files
that Git ignores, because the gate never covered them.

## 11. Porting the tooling to Node with an oracle

**Context.** The installer, updater, doctor, checkpoint, and test runner were originally written in
PowerShell, which limited the project to Windows. They encode many subtle behaviors (path
canonicalization, reparse-point guards, canonical JSON formatting, journal formats) that installed
vaults depend on byte for byte.

**Decision.** Port module by module to Node.js built-ins, keeping the old implementation as a test
oracle until the port was complete:

1. Each ported module got its own unit tests plus a parity suite that ran the same calls through the
   PowerShell implementation and the Node port and compared every result. Intentional differences
   were listed as documented divergences instead of silently accepted.
2. Platform behaviors the old code relied on were reproduced explicitly in a compatibility module
   (for example short-name path resolution and the old serializer's number formatting).
3. Entry points switched to Node once their modules reached parity, while both implementations still
   existed.
4. When the last module was ported, the PowerShell code, its tests, and the parity suites were
   deleted, and the release migration removed the PowerShell files from installed vaults.

**Alternatives considered.**

- *Rewrite from scratch*: faster to write, but without an oracle there is no evidence that recovery
  journals, hashes, and on-disk formats from older versions are still handled identically.
- *Keep both implementations*: no risk of regression, but two codebases to maintain and test on
  every change.

**Consequences.** The package runs on Windows, macOS, and Linux with only Node.js. The parity suites
caught behavioral differences before release rather than in a user's vault. Once the oracle was
deleted, the Node unit and lifecycle tests became the sole specification.

## 12. Versioned marker families with a legacy read path

**Context.** The runtime finds its own generated content in user files through marker lines: daily
summary entries, continuity sections, person blocks, the people index, and the workspace block in
`.gitignore`, plus the `$schema` identity of the compile ledger. These markers carry a family name.
1.0.0 introduced the `firstbrain` family; vaults created before 1.0.0 carry an earlier, legacy
family. Because the markers live inside user data, changing the family touches user files, not just
code.

**Decision.**

- A single runtime module owns every marker family string; no other module spells a family.
- Writers emit only the current `firstbrain` family, and throughout 1.x every reader also accepts the
  legacy family. A note restored from Git history or a sync conflict is still recognized, a
  regenerated block replaces a legacy one, and every guard that rejects markers in model output tests
  both families.
- Existing vaults move to the current family through an idempotent data step (section 9) that changes
  only the marker lines and the ledger `$schema`. Both family names have the same length, so the
  change is byte for byte at equal file size and is easy to verify. Any malformed marker-like line
  refuses the whole step.
- The doctor warns about remaining legacy lines. An identity sweep test allows the legacy family only
  in compatibility code, the one migration edge that moves it, and tests, each recorded in a reviewed
  allowlist with its exact count, and fails on any mention in documentation or other prose.

**Alternatives considered.**

- *Keep the legacy family forever*: no migration, but two names for one concept in every vault.
- *Rewrite whole files*: simpler code, but it would touch user-authored text and produce large
  diffs.
- *Read-time translation only*: no data change, but legacy markers would never disappear.

**Consequences.** Upgraded vaults end with one marker family, while user-written bytes, summary
bodies, and the ledger's processed pairs stay untouched. Rollback restores the exact prior bytes. The
legacy read path remains in 1.x as a safety net and can be removed in a later major version.

## 13. Local keyword search with an optional per-prompt hint

**Context.** Bounded injection (section 5) shows recent work only; older decisions sit in hundreds of
compiled notes that the agent finds only when it thinks to search. The user often writes in another
language than the notes (for example Turkish prompts over English notes), with typos and inflected
words, and a model call or a local model at prompt time was ruled out for cost and latency.

**Decision.** A deterministic keyword index over compiled knowledge, threads, and project notes:
heading-aware passages, diacritic folding, light English and Turkish stemming, BM25 with title, tag,
keyword, and heading boosts, prefix and edit-distance fallbacks, at least two shared rare words, and
one passage per note. The compile writes English and reply-language keywords into each note, so
cross-language recall comes from durable, reviewable note metadata rather than from a translation step
at query time. Agents call the search on demand; a per-prompt hint that injects at most two passages,
labelled as data, was held back until measurements on real questions justified it.

**Measurement.** On the maintainer's vault (about 290 compiled notes, mostly English) the search was
run on 34 real past questions, 22 of them in Turkish, and on 20 unrelated messages. The right note
appeared in the top three results for about 68% of the questions, up from 62% before the compile
keywords were added. For comparison, a similar keyword search in another Markdown brain reported 49%
to 61%. That was judged good enough to turn the hint on for new installations (section 15): a wrong
passage costs at most about 2,000 characters and is labelled as data, while a right one saves a
search the agent would often not have made.

**Alternatives considered.**

- *Embeddings or a local model*: better paraphrase recall, but a dependency, an opaque index, and
  per-prompt compute.
- *A model call per prompt*: the best relevance, but latency and usage on every message.
- *Only the agent's own file search*: no new code, but exact-string search misses inflected,
  misspelled, and cross-language wording, and the agent does not know when to look.

**Consequences.** Search takes milliseconds after a Node.js start and needs no network. Recall of
wording that shares no word with a note depends on the keywords, so the backfill and the compile
prompt matter. A lexical hint can be wrong, which is why it is labelled as data, capped, deduplicated
per session, measured with usage records, and off when the configuration has no `search` block (new
installations turn it on after asking; see section 15).

## 14. A monthly model review with a refuting verifier

**Context.** Summaries and compiled notes keep growing, but nothing checks what went stale: finished
threads stay open, notes contradict newer work, rules the user stated in chat are never saved, and
`memory/rules.md` grows with project-specific rules that every session loads. The user decided that
the audit should be automatic and that every judgement should come from a model, with a backup and a
one-command undo instead of an approval step.

**Decision.** A monthly two-stage run. A proposal stage reads the vault in bounded batches (threads,
rules and profile, project notes, person blocks, compiled knowledge in topic batches) with evidence
IDs; a second, separate stage sees each proposal with evidence the system resolved itself and tries to
refute it. Only survivors are applied, all at the end, through the existing hash-bound review
transactions and one file transaction, after a checkpoint and a byte-exact undo bundle. Scripts never
judge content. The run starts from an hourly check in the window before the weekly usage reset, only
when a user-supplied usage command shows room, so it uses spare plan capacity.

**Alternatives considered.**

- *Approval per proposal*, as in review tools that write a proposal note for the user to accept item
  by item: the safest, but the user wanted no manual step; the verifier, the backups, and undo
  replace it.
- *One large call*: simpler, but the knowledge alone exceeds a comfortable context, and batch-level
  caching would be lost.
- *Raw transcripts as the main input*: the most detail, but several times the tokens; the validated
  summaries already distill them, so only the user's own messages are read, and only for rules.
- *A built-in usage reader*: the account usage endpoint is not a public API, so the public package
  takes a configurable command instead.

**Consequences.** A run costs on the order of a million tokens, measured and reported every time, and
the estimate learns from the last run. A wrong change can still pass both stages; it is visible in the
report and reversible with `review undo`, or through the checkpoint. Because model answers are cached
by their exact input, an interrupted or failed run resumes cheaply and never applies a partial plan.

## 15. Features on at install, existing vaults offered once

**Context.** Five features were opt-in edits of `.brain/config.json` or separate commands: the private
backup remote, the secrets vault, the scheduled doctor, the per-prompt auto-hint, and the monthly
brain-review. Most users never found them, yet each changes what an installation is worth (a lost disk
loses an unbacked brain), and two of them carry real risk (credentials in plain text, a model that
edits notes on its own). An upgrade that switched them on silently would change behavior and spend
tokens the user never agreed to.

**Decision.** In a new installation all five are on by default, and `brain.md` has the installing
agent ask about each before Apply, with one honest line of benefit and risk and yes as the default;
the installer stays non-interactive and takes the answers as options (`--backup`, `--secrets`,
`--scheduled-doctor`, `--auto-hint`, `--review`). Apply writes every choice explicitly; the backup
repository is created private with the GitHub CLI or taken from a URL the user gives, and without
either it is skipped with a warning rather than failing the installation. Finalize registers the
schedules on Windows, macOS, and Linux. Existing installations are never changed by an upgrade:
their configuration stays as it is, and the first Claude Code session after an upgrade to 1.1.0 or
later shows one bounded notice that lists the features that are off and asks the agent to offer them,
recorded so it is never shown again (and never in a fresh installation, which records that the user
already chose). Doctor warns, without blocking anything, when the GitHub backup repository is public.

**Alternatives considered.**

- *Keep everything opt-in*: no surprise, but most vaults would stay without a backup or a health check.
- *Turn the features on during the upgrade*: consistent defaults, but it changes a working vault and
  starts spending tokens without consent.
- *Interactive installer prompts*: simple for a person at a terminal, but the installer is run by an
  agent with explicit stages; questions belong to the agent's conversation, answers to options.
- *Check the repository visibility before every push*: safer, but a network call on every checkpoint;
  the repository is created private, and the doctor reports a later change of visibility.

**Consequences.** A new vault is backed up, checked daily, and reviewed monthly from the start, at
the cost of storing credentials in plain text when the user agrees (also in the backup and in Git
history) and of the brain-review's token use. A skipped backup or schedule registration leaves the
installation valid, with the command to finish it later. Upgraded vaults keep their behavior until
the user accepts the offer. The defaults live in the installer, not in the payload configuration, so
the runtime meaning of an absent block (secrets `block`, auto-hint and review off) is unchanged.
