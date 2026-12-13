# Architecture

## Planes

### Portable data plane

The root Markdown folders (`inbox`, `projects`, `areas`, `resources`, `people`, `goals`,
`decisions`, `journal`, `knowledge`, `archive`, `memory`, and `templates`) are the durable source of
truth. They contain no harness-specific binary format and can be opened directly in Obsidian. Kilo
and Claude Code read and write this one data plane, so switching harness needs no migration.

`workspace/` is a user-owned location with a hybrid Git boundary. Each direct child with a `.git`
file or directory is independent, may retain its own remotes and history, receives one exact root
`.gitignore` entry, and must be absent from the Brain index. A direct child without `.git` belongs to
Brain root Git and is eligible for explicit manual checkpoints. Mode-160000 gitlinks are always
forbidden. Runtime write allow-lists and automatic checkpoints still exclude all of `workspace/`, so
Brain automation cannot generate or automatically stage project content.

### Kilo control plane

`.kilo/command` provides explicit user commands. `.kilo/skill/brain-doctor` provides health-check
instructions. The reserved `.kilo/plugin/firstbrain.mjs` is the only Kilo event/client integration
point. It is copied from `src/firstbrain.mjs` and is mandatory in a built release. Kilo 7.8.1 scans
local `.js` and `.ts` entries, so a dependency-free `.js` entry module re-exports the hashed `.mjs`
implementation. The plugin keeps only Kilo specifics and delegates all summary, compile, and
checkpoint behavior to the shared automation module.

### Claude Code control plane

Claude Code is the primary harness; the Kilo control plane above is an experimental adapter on the
same vault. The Claude Code control plane is:

- `CLAUDE.md` imports `@AGENTS.md`, `@memory/profile.md`, and `@memory/rules.md` and adds only what is
  specific to Claude Code: the delegation mapping, the bounded continuity injection, the background
  summary pipeline, the command list, and the disabled auto memory.
- `.claude/settings.json` is managed. It sets `autoMemoryEnabled` to `false` and registers `SessionStart`,
  `UserPromptSubmit`, `Stop`, `PreCompact`, and `SessionEnd` command hooks that each run
  `node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/brain-claude.mjs" hook`.
- `.claude/skills/brain-{capture,remember,status,doctor,compile,checkpoint}/SKILL.md` provide the
  commands. Capture, remember, compile, and checkpoint set `disable-model-invocation: true`, so they run
  only when the user invokes them.
- `.claude/skills/brain-keepwarm/SKILL.md` is the optional keep-warm mode. Its frontmatter registers
  its own `Stop` (background, `asyncRewake`) and `SessionEnd` hooks, which run
  `node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/keepwarm.mjs" hook` only in a session where the
  skill was loaded; the shared `.claude/settings.json` does not register them (see "Keep-warm").
- `.brain/runtime/claude/adapter.mjs` is the only Claude Code event and CLI integration point.
  `.brain/runtime/claude/brain-claude.mjs` is its entry with the subcommands `hook`, `worker`,
  `compile`, `verify`, `backfill`, `keywords`, `search-report`, `review`, and `usage` (the plan usage
  reader `claude/usage.mjs` and the token report `claude/token-report.mjs`).

`CLAUDE.md` and `.claude/` are package-managed like `AGENTS.md` and `.kilo/`. Machine-local
`CLAUDE.local.md` and `.claude/settings.local.json` are user-owned and ignored by the payload
`.gitignore`. Claude Code is not required to install the package; the adapter requires Claude Code
2.1.277 or later when it runs.

### Shared automation plane

`.brain/runtime/automation.mjs`, exported through `.brain/runtime/index.mjs`, is the harness-neutral
automation extracted from the Kilo plugin without behavior change. It owns bounded source chunking,
the strict summary and compile protocols and prompts, result validation, batch persistence, the
compile gate with retry/backoff, forced compilation, and the automatic checkpoint. An adapter supplies
only normalized conversation messages (`role`, `text`, and a stable `messageDigest`) and a model
invoker that returns text; everything else is implemented once. Event IDs carry an adapter prefix
(`kilo:` or `claude:`; bulk thread review writes `review:`), while cursors, deduplication state,
ledgers, compile state, and the once-per-local-day automatic checkpoint gate are shared by both
harnesses.

### Managed runtime plane

`.brain/config.json` contains user-configurable models, per-harness settings, and bounded automation
policy; v1 data paths are fixed. `.kilo/kilo.json` is managed, disables sharing and snapshots, and
enables LSP with an explicit allow rule. `.brain/runtime` contains dependency-free core modules and
schemas that call no harness API, the shared automation module, and the Claude Code adapter, which
alone invokes the Claude Code CLI. `.brain/managed` contains installed operational scripts and an
installer-generated hash manifest. `.brain/runtime/state` holds ignored local state, locks,
transaction recovery records for runtime data promotion, the daily checkpoint stamp, and per-harness
health (`plugin-health.json` for Kilo, `claude-health.json` for Claude Code), plus the Claude Code
session index `claude-sessions.json`.

The installer verifies every seed and managed payload hash before finalization. After installation,
the managed manifest retains hashes only for immutable runtime/control files (`AGENTS.md`,
`CLAUDE.md`, `.kilo`, `.claude`, `.brain/runtime`, and `.brain/managed`). User-owned Markdown,
templates, `.gitignore`, and the configurable `.brain/config.json` may evolve without being
misclassified as package corruption; doctor validates their required structure and fixed policy
invariants separately.

A fresh installation asks about five features (`brain.md`) and turns each on unless declined:
the private backup remote, the secrets vault, the scheduled doctor, the auto-hint, and the monthly
brain-review. Plan reports what each choice will do (for the backup it asks the GitHub CLI, read-only,
whether it is logged in and whether the repository exists). Apply first creates the private GitHub
repository when needed (`scripts/lib/install-features.mjs`; the CLI runs without a shell, and
`FIRSTBRAIN_TEST_GH_EXE` replaces it in tests), then writes the `secrets`, `search`, and `review`
blocks explicitly and `git.backup` when a repository is used, records the choices in the external
journal, and creates `.brain/runtime/state/feature-offer.json` (`chosen-at-install`). Installer Verify
recomputes the configuration bytes from the choices the installed configuration records. After the
final version-marker write, Finalize registers the chosen schedules by running the vault's own
`brain-doctor.mjs --mode register-schedule` and `brain-claude.mjs review register-schedule`. Both use
the shared scheduler (`applySchedule` in `.brain/runtime/doctor/compat.mjs`): a per-user Task Scheduler task on
Windows, a launchd agent in `~/Library/LaunchAgents` loaded with `launchctl bootstrap gui/<uid>` on
macOS, and a crontab line marked `# <task name>` (replaced, or removed alone) elsewhere, each through an
injectable command runner (`FIRSTBRAIN_TEST_SCHEDULER_LOG` records instead of registering in tests). A
skipped backup or a failed registration is a warning, never an installation failure. Upgrades never
change these settings; a vault upgraded from a release before 1.1.0 gets a one-time offer instead (see
"Claude Code automatic flow").

The updater uses a narrow migration transaction. Its direct edge for 1.1.0 is 1.0.0 to 1.1.0: it
replaces the 49 managed paths of 1.0.0, creates 4 (the plan usage reader, the token report, and the
keep-warm module and skill), removes none, runs no data step, and changes the configuration only by
promoting `brainVersion` (`migrations/1.0.0-to-1.1.0/MIGRATION.md`). The edge of the 1.0.0 release
was 0.4.2 to 1.0.0, which also moves the vault from the pre-1.0 identity to the `firstbrain`
identity. It replaces the 36 kept 0.4.2 managed paths, creates the 13 new ones (including
`.brain/runtime/lib/identity.mjs` and `.kilo/plugin/firstbrain.{mjs,js}`), removes 6 paths of 0.4.2
(the four PowerShell doctor and checkpoint files and the two Kilo plugin files under their pre-1.0
names; `removeManagedPaths`, backed up, recreated by rollback, and committed as deletions by
Finalize), runs the two reviewed data steps where they still change something and then the identity
data step `2026-12-10-firstbrain-identity` (generated marker lines of the legacy family and the
processed-daily ledger `$schema` become `firstbrain`, at equal length), promotes `brainVersion` and
adds `"language": "Turkish"` when absent (preserving the `harnesses`, `git.backup`, and `secrets`
blocks and every model value), absorbs an active DEV overlay, and at Finalize replaces the legacy
root version marker with `.firstbrain-version`. The edge's `identity` block names the only accepted
predecessor identity (the legacy package id and marker file); everything on the 1.0.0 side accepts
only `firstbrain`. Each release supports exactly one edge, found as the single reviewed registry
edge whose `to` is the package version; there is no multi-hop run. The exact path set, predecessor
hashes, and preserved state are defined by the migration specification (`migrations/README.md` and
`migrations/0.4.2-to-1.0.0/MIGRATION.md`) rather than repeated here. The invariants shared by every
migration edge are: the managed path set is fixed and ownership is never derived from arbitrary
manifest paths; predecessor hashes are accepted from a self-consistent installed manifest only after
every current file matches it; Apply journals destinations and verified byte-for-byte backups
externally before mutation; the predecessor marker and installed manifest remain authoritative
through Verify; Finalize writes the target installed manifest, stages only upgrade-owned paths and
the target marker blob, commits locally, removes maintenance state, and promotes
`.firstbrain-version` as the final semantic target write (an edge that renames the marker then
deletes the legacy marker as an idempotent post-commit cleanup that recovery completes). Owner
PID/start-time identity prevents recovery of a live transaction; an already-created upgrade commit
is resumed without rewriting Git history. While an update is in progress,
`.brain/runtime/state/package-update-pending.json` exists and the Claude Code adapter does nothing.

### Fast route (DEV overlay)

Since 0.4.2 the Fast route (`scripts/local-update.mjs`) is the default way to deliver every package
change; a Full versioned release is optional ceremony (version bump, archive, migration document) and
is cut only on request. The two routes differ in ceremony, not capability.

- Scope. Fast computes the managed set an official build of the source would install (every managed
  payload path plus the Kilo plugin from `src/firstbrain.mjs`) and may add, replace, or remove any
  package-managed install path: `AGENTS.md`, `CLAUDE.md`, `.kilo/**`, `.claude/**` (including
  `settings.json`), `.brain/runtime/**` (including `lib/**`, schemas, stores, and Doctor), and
  `.brain/managed/**`. User-owned `.claude/settings.local.json` and `CLAUDE.local.md`, the installed
  manifest, runtime state, `.brain/runtime/VERSION`, and the version marker are never touched; the
  source must declare exactly the installed official version. Package scripts (installer, updater,
  `local-update.mjs`) run from the source checkout or a built release and are not vault paths.
- Data steps. Declarative, idempotent steps in `data-steps/` (`markdown-ensure-block`,
  `json-add-property`, and the fixed-target `memory-recent-sessions` and
  `knowledge-duplicate-sections`) transform existing vault data. Each declares the exact paths or
  globs it may write; package-managed paths, Git, workspace, Obsidian, and runtime state are
  forbidden, generated continuity is writable only by `memory-recent-sessions`, and compiled notes
  (`knowledge/concepts/*.md`) only by `knowledge-duplicate-sections`. Plan evaluates them without writing, Apply backs up every touched file
  (computing the candidate again once it holds the runtime locks), the ledger records the step ids
  and spec hashes, and Rollback restores the exact bytes. A Full migration can list the same ids in
  `dataSteps`; they are no-ops when Fast already applied them, and a file a step still creates or
  deletes there is journaled (`data-create`, `data-delete`), reversed by rollback, and committed by
  Finalize.
- Test gate. `tests/run-all.mjs` records a pass bound to a SHA-256 digest of the exact source tree
  (Git's tracked and non-ignored files, excluding `releases/`) in the external test-pass root. Apply
  refuses unless that record matches the tree it is about to apply; Plan reports the gate status. A
  digest-bound record was chosen over running the suite inside Apply because running tests inside
  Apply would hold the mutation lock and keep Kilo stopped throughout, while the record proves the
  same thing: these exact bytes passed. Gate profiles: `Quick` (the normal Fast gate, a few minutes)
  always runs parse, Node, checkpoint, and Fast route tests and adds the installer/updater and
  lifecycle groups when files changed since the last `Full` pass match their path rules (an unknown
  kind of path selects every group); `Full` runs every group in parallel (the installer suite split
  into independent case groups and fault-loop slices) and is required before a release; `Minimal`
  is accepted only with Apply `--skip-slow-tests`. `--skip-tests` applies without any pass. Both
  overrides are explicit and user-approved, printed as warnings, recorded in the ledger's `testGate`
  (`full|quick|minimal|skipped`, override `none|skip-tests|skip-slow-tests`), and reported by doctor
  as an informational row; they never relax backups, journaling, promotion, hash-binding, the
  post-Apply Doctor check, or Rollback.
- Plan is read-only and prints the added, changed, and removed paths with old and new SHA-256, each
  data step and the files it would change, the resulting layer and revision, the test-gate status,
  and the harness reloads needed. The user approves every Apply after seeing that list.
- Transactions. Apply stages target bytes and verified backups of every prior byte (including the
  previous ledger) under the external backup root, writes a per-layer journal under the external
  transaction root and a `dev-overlay-pending.json` marker, then promotes each change atomically with
  write-ahead status. A handled failure rolls back immediately; a crash leaves the pending marker,
  which makes Doctor, both adapters, every Fast mode except Rollback, and every Full mode fail closed
  until Rollback recovers it. Rollback restores the exact prior bytes in reverse order, recreating
  removed files and directories and deleting added files and created directories, and refuses live
  bytes that match neither side, except that a data-step file edited after Apply is kept (a copy is
  saved and a warning names the pre-step backup) so it never blocks the managed-file rollback. Apply
  and Rollback hold the runtime write locks (`plugin-compile`, `validated-memory`,
  `compiled-knowledge`, `git-checkpoint`, `runtime-transaction-coordinator`) for their whole
  duration, and the pending marker stays until the newly applied Doctor verified the layer; an
  unreadable pending marker fails closed. The applied payload set must equal the digest-covered set
  (no Git-ignored payload files) and never contains credential-like, log, or temporary files.
  Rollback depends only on `scripts/local-update.mjs` and the `scripts/lib/` modules it imports
  (`compat.mjs`, `canonical-json.mjs`, `package-common.mjs`, `package-fast.mjs`); Apply also freezes
  that closure beside its backups, so a broken overlaid or source Doctor cannot block recovery.
  Rollback also restores a layer applied by the PowerShell Fast route of 0.4.x, because it reads only
  the journal and the backups.
- Stacking. A new Fast applies over an active overlay without a rollback. The ledger stays cumulative
  relative to the official manifest, its `layer` increases, and `previousRevisionSha256` links the
  chain. Rollback returns to the immediately previous layer's exact bytes (including the prior ledger
  bytes); `--mode rollback --all` returns to the official release bytes.
- Verification authority. After promotion, Apply runs the newly applied
  `.brain/managed/scripts/brain-doctor.mjs --mode integrity` in a child process and rolls the layer back
  if it fails. Installed and package doctors and the Node adapters accept overlaid bytes only when they
  match the schema 2 ledger bound to the exact installed-manifest SHA-256. Doctor reports
  `<version> + DEV overlay <revision> (layer N, source commit <sha>)`.
- Full absorbs overlays. The updater validates an active ledger (schema 2; the schema 1 of 0.4.1 is
  still readable), backs up the overlaid bytes, retires the ledger as a journaled mutation, and finalizes official
  bytes; a Full rollback restores the overlay. A pending overlay transaction always blocks, and so
  does a recorded overlay data step that the migration does not declare in `dataSteps`.
- Activation. Kilo loads changed plugin, runtime, commands, skills, and `AGENTS.md` after a restart (a
  plugin change also needs a fresh healthy plugin record). Claude Code loads changed instruction files,
  skills, and `.claude/settings.json` (hooks and permissions) only in a new session, and runs changed
  adapter and runtime code on the next hook invocation. Doctor and checkpoint scripts run fresh on
  their next invocation. Apply and Rollback require Kilo to be stopped.

### Identity and legacy markers

Generated vault markers use the `firstbrain:<family>:<edge>` form (summary entries, generated
continuity, person and people-index blocks, the workspace-independent `.gitignore` block), and the
processed-daily ledger `$schema` is `firstbrain://processed-daily/v1`. One runtime module
(`.brain/runtime/lib/identity.mjs`) owns every family string. Vaults created before 1.0.0 carry the
legacy marker family of the pre-1.0 identity. Through all of 1.x the runtime, checkpoint, and doctor
also read that legacy family, so a file restored from Git history or a sync conflict is never
silently dropped; writers emit only `firstbrain:`, regenerated blocks replace a legacy block
(self-heal), and every "contains a marker" guard tests both prefixes so model output cannot smuggle
a legacy marker.
Doctor's `Legacy identity markers` row warns about remaining legacy lines; re-running the identity
data step through a Fast Plan and Apply rewrites them. The Kilo harness keeps its own names (`.kilo/`,
`KILO_PURE`, the `kilo:` event-ID prefix).

## Automatic flow

Each adapter obtains session material through its own harness source (verified Kilo APIs, or a
transiently read Claude Code session log) and hands normalized messages to the shared automation,
which drains bounded source chunks using a durable message digest plus character offset. Bounded
existing active threads are supplied to each summary request. Thread changes use stable IDs and
explicit open/update/resolve operations; the host merge retains every unrelated thread and applies
changes only to matching IDs. The core rejects dialogue/transcript shapes anywhere in a text,
including one-line and Markdown-prefixed turns, raw message arrays, hidden reasoning, long quoted
dialogue, and credential material.

Credential handling follows the opt-in `secrets.mode` (`block` when absent). The shared automation
derives `{ secretsMode }` from the loaded configuration and passes it explicitly to every validator
and store call (`validateSummary`, `validateKnowledgeOperation`, the memory and knowledge stores,
`transactionalWriteFiles`, and `createCheckpoint`); there is no module-level mode. In `vault` mode
the validators redact credential matches from model output with `redactCredentials` (one rule table
in `lib/validate.mjs` drives both detection and redaction) before any other check, so every
downstream copy (daily entries, continuity, thread state, compiled articles, the knowledge index,
generated person blocks) is clean; credential-shaped tags and thread-update IDs are dropped. The
persistence and automatic-checkpoint content checks then skip only the credential patterns, so
credential text the user keeps in user-owned bytes (`secrets/`, text around generated blocks) never
blocks a write or checkpoint. User-owned bytes are never rewritten.

All model outputs for one summary job validate before persistence. One recoverable batch transaction
writes every generated daily entry, `memory/recent-sessions.md` re-derived from the daily files as
they will be after the batch, merged `memory/threads.md`, deduplication state, and the exact final
cursor.

`memory/recent-sessions.md` is deterministic (no model call): it groups the validated entries of the
newest 14 days of daily files (anchored on the newest file's date, not the clock) by session, the
middle segment of the `<harness>:<sessionKey>:<digest>` event ID that both adapters write; any other
event ID shape is its own session. The 10 most recently active sessions that recorded a fact, a
decision, or a thread update are listed newest first, each as a line with the date of its latest
entry, the harness, its first and last entry titles and part count, and a link to that daily file,
then the first sentence of its latest entry (at most 220 characters) and up to 5 thread IDs it opened
or updated. The file replaced `memory/last-session.md` (the last idle job's summaries plus a copy of
every thread), which the runtime no longer writes or injects; the Fast data step
`2026-10-25-recent-sessions` creates the new file on existing installations and deletes the old one
while it carries the generated-continuity block, and Doctor warns about a remaining copy.

The summary model receives `existingThreadIds` (every active thread ID: threads touched earlier in the
same job, then by their latest open/update in `memory/daily/`, then the rest by ID, cut from the least
recent end at 48,000 JSON characters), `existingThreads` (full `{id, text}` within 12,000 characters:
every same-job thread, then threads whose ID tokens of four or more characters, generic words
excluded, occur in the chunk, more matches first, with two extra for an ID that starts with a
project name the chunk mentions, then the most recently touched), and
`projectNames` (lowercase `projects/*.md` note names, for new thread ID prefixes). The job keeps the
complete merged thread list in memory between chunks and recomputes the selection for each chunk. An
`open` of an ID that is already active updates that thread; an `update` of an unknown ID is ignored,
and `resolve` removes only a matching ID.

Bulk thread review (`.brain/runtime/thread-review.mjs`, run from the vault root) applies a reviewed
list of resolve, update, and open operations without a model call. `plan <review.json>` validates the
file (unique valid IDs, text required for update and open and empty for resolve) and dry-runs the
persistence below without writing; `apply <review.json> [--undo <file>]` persists it. The operations,
in file order, are split into synthetic summary entries of at most 100 thread updates whose complete
serialization fits the 48,000-character entry limit; each is titled `<title> (i/n)`, carries the
prose `Bulk thread review: N resolved, M updated, K opened.`, the tag `thread-review`, no facts,
decisions, projects, or people, and the event ID `review:<plan digest>:<part digest>` with a source
digest derived from both. The split depends only on the file, so re-applying it is a no-op through the
deduplication state. Resolve and update operations whose ID is no longer active are skipped and
reported. All entries go through `persistValidatedSummaryBatch` in one transaction (daily entries,
`memory/threads.md`, deduplication state, and `memory/recent-sessions.md`); `--undo` first writes the
review that reverses the batch (re-open resolved threads with their current text, restore updated
text, resolve newly opened IDs). Recent sessions leave review entries out, and their updates and opens
count as thread touches for continuity ordering.

Manual knowledge review (`.brain/runtime/knowledge-review.mjs`, run from the vault root only when the
user asks; automation never runs it) consolidates compiled notes without a model call. The review file
holds the compile operation shapes (`upsert-knowledge`, `retire-knowledge`; each slug once, at most
2,000 operations). `plan <review.json>` validates it against the current notes and dry-runs the
persistence; `apply <review.json> [--undo <file>] [--expect-plan <digest>]` persists every operation in
one recoverable transaction through `persistKnowledgeReview` in `knowledge-store.mjs`, the same plan as
compilation (index links, content safety with `secrets.mode`, slug and title identity, atomic writes)
without a processed-daily pair, so the ledger is never changed. Every existing slug it upserts or
retires is bound to the content SHA-256 read when the review is planned and checked again under the
`compiled-knowledge` lock and at promotion; a new slug requires expected absence. An API caller (the
brain-review) may pass `archivePaths` to keep a byte-exact copy of each retired note under `archive/`
in the same transaction. The plan digest covers
the file and those hashes, so `--expect-plan` refuses unless every touched note is exactly as `plan`
saw it. Source digests must be recorded provenance: a digest in a current compiled note or recorded for
a compiled summary in `memory/processed-daily.json` (`review:` pairs excluded); review upserts write
exactly the cited digests instead of unioning historical ones, and upserts whose bytes would not change
are skipped. Retiring a missing slug, touching a file that is not an automation-owned note, and a
normalized title shared with a remaining note fail the whole review with every problem listed. Apply
holds the `knowledge-review` lock and takes the `plugin-compile` lock without waiting: it refuses while
a compile runs, and a compile that starts meanwhile waits and is retried by a later hook if it times
out. `--undo` first writes the review that reverses the apply (prior title, body, digests, and tags of
every changed or retired note; retirement of every created slug); it is refused when a prior digest
would no longer be recorded anywhere afterwards. Restored notes carry the undo date as `updated`, and
recreated index links are appended at the end of the list.

A summary may carry up to five `ruleCandidates` (one line each, at most 300 characters): corrections
of how the assistant works or lasting preferences the user stated, which the chunk does not show as
already saved. The field is optional in the validated summary, so earlier entries, thread-review
entries, and model output without it stay valid; the Claude Code output schema requires it. A daily
entry writes a `### Rule candidates` section between `### People` and `### Thread updates` only when
the list is not empty, so every other entry keeps its exact earlier bytes. After a summary job persists
such entries, `.brain/runtime/state/rule-candidates.json` indexes them (see the session-start notices);
nothing ever writes `memory/rules.md`.

Generated daily entries have matched begin/end delimiters carrying event ID and source digest.
The complete serialized entry, including those delimiters and provenance fields, must fit the
48,000-character per-entry summary limit before persistence. An over-limit model result writes neither
memory nor cursor state and the exact source remains retryable.

Compilation derives pending work from valid daily entries minus exact event ID/source digest pairs in
the strict, portable, automation-owned `memory/processed-daily.json` ledger. It selects a chronological
prefix of complete entries under the 96,000-character batch cap; entries are never truncated or
skipped to fit. Bulk thread-review entries (`review:` event IDs) are never sent to the model: every
unprocessed one joins the next batch's processed pairs and checkpoint daily paths outside the cap, and
a batch with only review entries makes no model call and still records a successful compile. The
compile stall warning and Doctor's `Compile freshness` never count review entries as waiting. One batch may return up to 16 operations. A forced compile runs one batch; the
automatic daily run drains up to two consecutive batches before its single checkpoint, and a
later batch failure keeps the earlier persisted batches for that checkpoint while the failed batch
retries on a later run. Knowledge changes and advancement of only that supplied batch share one recoverable
transaction. A validated zero-operation result still advances that batch, while every model,
validation, or persistence failure advances none. Fresh installations seed an empty ledger; upgrades
must bootstrap legacy entries explicitly in their migration. A missing ledger fails closed instead of
treating historical daily memory as pending; the runtime exposes create-once validated bootstrap
serialization and refuses replacement of existing state. Runtime, Doctor, and both checkpoint
implementations require the exact schema, lowercase constrained identities, unique pairs, and exact
case-sensitive ledger path.

Every compile request receives the complete compact catalog of valid automation-owned concepts,
including slug, title, tags, full-content size, and content SHA-256. A deterministic relevance pass
preloads bounded full concepts from pending-summary and catalog metadata. The strict compiler protocol
may return final operations or one allowlisted context request; requested existing concepts are loaded
within the same full-content bound for one final second call. Updating or retiring an existing concept
requires its exact full current bytes in supplied context. New slug/title identity conflicts are
rejected. Requested concepts that do not fit remain catalog-only and therefore cannot be mutated in
the final response. The compact catalog is measured against a 1,000,000-token compile model window at
a conservative 1.8 characters per token: above 50% (900,000 characters) session context and Doctor
warn, and above 75% (1,350,000 characters) the concepts most relevant to the pending summaries (then
the most recently updated) are shown up to that bound and the rest are left out, so compilation never
stops on catalog size. Left-out concepts still take part in slug and title identity checks; an
operation that collides with one is skipped and reported in the compile state instead of failing the
batch. Each attempt records the measured catalog size in `lastCatalog`. Existing-concept
updates preserve every valid hash-bound historical source digest and union the current allowlisted
digests, failing closed at the schema bound. Normalized titles are unique across catalog and operation
plan (a title becomes free when the same plan retires or renames its owner). Same-slug title changes
atomically replace exactly one canonical old index link, and a retired link takes its separating blank
line with it. Every upserted article also carries `keywords`: 6 to 16 short search terms and synonyms in English
and in every language of the input's `keywordLanguages` (English plus the configured reply language),
written as an optional sixth frontmatter line `keywords: [...]` only when the list is not empty, so a
note without keywords keeps the five-line frontmatter byte for byte. A compile upsert without keywords
or with an empty list keeps the note's current keywords; a knowledge-review upsert that lists them
writes exactly that list (an empty list removes them), and its undo restores them. The compile prompt tells the model to extend the existing article on the same subject
instead of opening a new slug, to rewrite superseded facts to the current state and retire obsolete or
absorbed articles, to leave transient status and session narration out, and to name slugs and titles
after the subject's stable identity rather than ordinal or date positions. Every persisted upsert body
is normalized: a leading `# <same title>` heading (trimmed, whitespace-collapsed, case-insensitive) and
a trailing `## Source digests` section the model wrote are removed, since the runtime writes the title
heading and the provenance footer itself. The data step `2026-10-25-knowledge-duplicate-sections`
removes both duplicates from notes written before (the repeated heading right after the runtime heading,
and a digest-only section directly before the footer), changing no other byte and skipping every note
the runtime cannot parse. SHA-256
preconditions, atomic expected-absence for new slugs, ownership/reparse checks, provenance, canonical
index links, and the write-ahead rollback path remain mandatory.

Person notes live in `people/`, shared by the agent (explicit user statements, written outside the
generated block) and Brain automation. The summarizer lists in `people` only real humans the user
named, as `Name — relation (only when stated) — involvement and facts`, never agents, teammates,
models, bots, or IDs. Compile input adds `personCatalog` (existing note names, 8,000 characters) and
`personContext` (the current generated block of existing notes named in the pending summaries,
16,000 characters). The allowlisted `upsert-person` operation carries the name, stated relation,
involvement, dated facts, and allowlisted source digests; `knowledge-store.mjs` renders it into the
single `firstbrain:generated-person` block of `people/<Name>.md` (creating a note with a title and an
empty Notes section when absent), unions historical block digests, and rebuilds the
`firstbrain:generated-people-index` link block of `people/_index.md`, all in the compile transaction
with the processed-daily ledger. Bytes outside the blocks are never changed. An existing note
requires its supplied block hash; a note not supplied, one with malformed or duplicated markers, a
case-insensitive name collision, or content that would fail persistence safety is skipped and
recorded as `lastSkippedPeople` in compile state. An invalid, duplicated, or non-allowlisted
`upsert-person` operation is likewise dropped and recorded by result validation instead of failing
the batch, so knowledge operations, other people, and the ledger still persist; invalid knowledge
operations keep failing the whole batch. Doctor's `Generated person blocks` check fails on
malformed or duplicated markers. Automatic checkpoints accept top-level `people/*.md` paths.

Explicit `/brain-compile` bypasses hour and automatic-date gates, but a no-pending request is a no-op
and manual compilation never checkpoints. In Kilo it runs through the `command.execute.before` hook; in
Claude Code it runs `node .brain/runtime/claude/brain-claude.mjs compile`. Both print the same result
line. `/brain-checkpoint` remains a separate local Git operation and invokes no model. For every
summary job (a Kilo `session.idle` job or a Claude Code worker, including one deferred below the
Claude Code summary threshold), pre-hour summary persistence cannot consume the automatic checkpoint
slot. At or after the configured hour, one successful automatic finalize per local date
compiles pending entries first and then checkpoints only the generated paths. Compile failures retain
pending ledger state and use the existing bounded retry/backoff policy. Manual and automatic compile
batches durably union every uncheckpointed generated creation, update, and deletion path. A later
eligible automatic finalize checkpoints that complete set even when no summaries remain pending.

On Kilo, before summary input is built, package-owned structural command evidence and role-specific
exact controlled command/result bodies remove compile, checkpoint, doctor, and equivalent operational
turns plus their immediate assistant acknowledgement. Interleaved non-conversation records do not
break the pair. Cursors still advance, later normal conversation survives restart, and quoted or
discussion text that merely begins with an operational prefix is preserved.

### Claude Code automatic flow

Claude Code hooks stay fast, never block the session, and always exit 0. Model work happens only in
detached background workers started by the hooks.

- `SessionStart` performs a read-only installation verification (markers, accepted configuration, and
  the managed Claude file hashes), injects bounded generated continuity as additional context (9,000
  characters in total, at most 4,000 for the recent sessions) plus one line naming the configured
  reply language (`language` in `.brain/config.json`, English when absent; the Kilo plugin injects the
  same line), and starts a detached catch-up worker.
  A stalled compilation or an oversized concept catalog adds a short `## Brain compile warning` ahead of
  the continuity and a direct `systemMessage` to the user; the Kilo plugin adds the same warning to its
  injected memory context.
  A `## Brain notices` section follows when there is a scheduled-doctor notice (also sent as a
  `systemMessage`) or pending rule candidates; its length is subtracted from the 9,000-character
  continuity budget, so the injected total does not grow. The doctor notice is a one-shot file the
  session start claims under the `doctor-notice` lock by renaming it (only one concurrent session can win), then records what it
  showed in `doctor-notice-shown.json`. The one-time feature offer appears there too: the first
  session start whose adapter is 1.1.0 or later while the earlier Claude Code (or Kilo) health record
  names an earlier version records `feature-offer.json` as `pending` before rewriting the health
  record; the notice step claims it under the `feature-offer` lock and, when any of the five
  install-time features is off (no enabled `git.backup`, `secrets.mode` not `vault`, no scheduled
  doctor run in the last 7 days, `search.autoContext` not true, `review.enabled` not true), adds one
  line (at most 1,800 characters) listing them with how to enable each and asking the agent to offer
  them once; it then records `shown` (or `not-needed`). A fresh installation's `chosen-at-install`
  record, or a vault without an earlier health record, never shows it. Rule candidates are pending while `memory/rules.md` has
  exactly the content (SHA-256) it had when they were recorded, for at most 14 days, and only until
  shown once; the line (at most about 700 characters) quotes them from their daily entries and tells
  the agent to check `memory/rules.md` and ask the user before saving any. The Kilo plugin does not
  show these notices yet.
  The continuity is the generated session list of `memory/recent-sessions.md` (whole sessions, newest
  first), then the active threads of `memory/threads.md` ordered by their latest
  open/update in `memory/daily/` (newest first). A thread untouched for 14 or more local days is
  dormant: it is not listed, only counted on one line grouped by ID prefix, and is never resolved or
  altered. Daily files are scanned read-only for touch dates only; their content is never injected.
  Every section, header included, fits its budget, and lines are kept whole when possible. Kilo's
  system and compaction injection use the same runtime function with their own per-file caps. If verification fails it shows a system message and
  records failed health.
- `UserPromptSubmit` adds vault search context to a human prompt when `search.autoContext` is true
  (see Vault search below); otherwise it reads only `.brain/config.json` and returns.
- `Stop` starts a detached worker that summarizes only when at least `summaryMinCharacters`
  (default 6,000) new eligible characters exist after the session cursor. `PreCompact` and
  `SessionEnd` start a flush worker that has no threshold.
- Catch-up processes earlier session logs in the same Claude Code project folder from the last 30
  days, oldest first, at most `maintenance.catchUpSessionsPerRun` (default 3) per run. It skips logs
  that contain a `continued-in` record and logs without conversation, and remembers fully processed,
  unchanged logs (by size and modification time) in `.brain/runtime/state/claude-sessions.json`.
  `brain-claude.mjs backfill` runs the same catch-up in the foreground for the vault's project folder
  (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<vault path with every non-alphanumeric character
  replaced by ->`), including sessions a session start skips as current, default 10 and at most 100
  per run, optionally restricted to `--session` IDs; `--list` only lists them.
- A Stop or catch-up worker takes the per-session lock without waiting; contention returns a busy
  result and the remaining conversation is picked up by a later hook. A flush worker (`PreCompact`
  or `SessionEnd`) waits for the lock instead, because the same session's Stop worker may still be
  running the daily compile and the flush is the last chance to summarize the session's tail; it
  waits in its detached process, so the hook itself still returns at once. Each summary job a worker runs ends with the
  shared compile gate and automatic finalize described above.

Session logs (`~/.claude/projects/<project>/<session>.jsonl`) are read transiently and are never
copied into the vault. Only human user text (including prompts queued mid-turn) and assistant text
blocks are kept. Tool calls and results, reasoning, meta records and skill bodies, system reminders,
notifications, hook-injected context, API errors, and sidechains are dropped. Agent-team teammate
messages, which Claude Code logs as user turns, are dropped too: their `teammate-message` blocks and
the surrounding "another Claude session" notice. `/brain-compile`,
`/brain-checkpoint`, and `/brain-doctor` turns, and the assistant text that answers them, only advance
the cursor. A log whose format is not recognized fails closed with `SOURCE_FORMAT_FAILURE`.

Each model call is one isolated `claude -p --model <summaryModel|compileModel> --effort medium|high
--output-format json --no-session-persistence --restricted --tools "" --strict-mcp-config
--system-prompt <shared prompt> --json-schema <object schema>` process with the input on stdin, a
neutral temporary working directory, `FIRSTBRAIN_INTERNAL=1`, and `CLAUDECODE` removed. It reuses the
existing Claude Code login (no API key), exposes no tools, loads no user, project, or local settings
or hooks (so it cannot recurse), and persists no session. The structured output is reshaped and then
validated by the same strict validators as Kilo output. Event IDs are
`claude:<sessionKey>:<chunk digest>`, where `sessionKey` is the SHA-256 of
`claude-session:<session id>`; Kilo event IDs use the `kilo:` prefix.

The checkpoint core refuses remotes (except the `git.backup` remote, configured by default in a new
installation, which it adds when
missing and pushes to after the checkpoint without ever forcing; a push failure is recorded in
`.brain/runtime/state/backup-state.json` and never fails the checkpoint) and records state only after
a successful automatic commit,
enforcing one automatic commit per local date. Explicitly requested manual checkpoints are not
daily-limited. After vault/repository and hybrid workspace ownership checks, manual mode stages all
non-ignored Brain-root changes with `git add -A`, commits when the index differs from HEAD, and
otherwise reports a no-op. It does not prevalidate candidate names, contents, binary formats, or
sizes; it restores the prior Git index byte-for-byte if validation, staging, or commit fails.
Manual checkpoints can therefore commit sensitive material if the user has not excluded it. Both
checkpoint implementations verify the hybrid workspace boundary before committing. Automatic mode
retains generated-path, content, ledger, and daily-limit validation.
Automatic checkpoint state is reconciled against one exact date-stamped commit and the cleanliness of
every pending path. Restart after either the commit or checkpoint-state write is idempotent; dirty
pending bytes, ambiguous evidence, or state/commit mismatch never clears compile pending state.

## Failure model

- Release corruption or missing plugin: stop before target mutation.
- Fresh target collision: stop; never overwrite.
- Interrupted installation: recover from the external transaction journal.
- Interrupted update Apply: roll back only journaled paths after proving the owner is inactive.
- Interrupted Fast Apply or Rollback: `dev-overlay-pending.json` remains and Doctor, both adapters,
  Fast Plan/Apply/Verify, and every Full mode fail closed; `local-update.mjs --mode rollback` (or the
  frozen copy beside the layer's backups) restores the exact prior bytes from the external journal.
- Newly applied Doctor rejects a Fast layer: the layer is rolled back automatically before Apply
  reports failure.
- Interrupted Finalize: an owner-bound `Finalizing` journal and external alternate index bind the
  commit to an exact expected tree. Recovery reconciles HEAD, installed manifest, authenticated index
  state, pending marker, and working marker; source HEAD rolls back to `Verified`, the exact target
  tree resumes marker promotion, and an exact promoted target completes idempotently. Unknown staged
  state or a substitute child commit fails closed.
- Runtime lock contention: immutable PID/nonce/time ownership is checked and heartbeat updates touch
  only lock-directory metadata; live or unreadable owners are never reclaimed, while dead owners and
  stale ownerless locks can be reclaimed safely.
- Duplicate summary: return an idempotent no-op based on stable identity, regardless of elapsed time.
- Invalid summary/knowledge schema: reject before any durable data write.
- Remote configured: refuse baseline, update, doctor green status, and checkpoints.
- Interrupted memory or knowledge promotion: a global transaction coordinator serializes creation
  and recovery. Startup rolls back only demonstrably abandoned journals byte-for-byte. Completed and
  rolled-back transaction directories are removed immediately; active evidence remains untouched.
- Claude Code hook failure: hooks never block the session and always exit 0. A `SessionStart`
  verification failure shows a system message and records failed health; other hook failures record
  failed health silently. Nothing is summarized or compiled until verification succeeds again.
- Claude Code worker failure: the failure is recorded as degraded health with a code and stage only.
  The cursor does not advance past unpersisted work, so the exact source remains retryable.
- Claude Code source or CLI failure: an unrecognized session-log format (`SOURCE_FORMAT_FAILURE`), an
  unreadable log, a missing or too-old Claude Code CLI (`CLAUDE_CLI_FAILURE`), and authentication,
  model, or API errors from a model call all fail closed without persisting anything.
- Package update in progress: while `.brain/runtime/state/package-update-pending.json` exists, the
  Claude Code adapter does nothing.
- Harness disabled: with `harnesses.kilo.enabled` set to `false` the Kilo plugin writes health status
  `disabled` and does nothing; with `harnesses.claudeCode.enabled` set to `false` the Claude Code
  adapter records `disabled`, starts no worker, and injects no continuity.

## Package changes and installed vaults

An installed vault is not the distributable package. A change to package behavior (defaults, managed
files, runtime, schemas, commands, tests, installer and updater, doctor, documentation) is made in
the source first, passes `tests/run-all.mjs`, and reaches installed vaults only through the Fast
route or a Full release, followed by a doctor run. User data and machine-local customization stay in
the vault and never enter the source tree, its fixtures, or its history.

## Harness boundaries

Both adapters are thin: they supply normalized messages and a model invoker to the shared automation
module and own nothing else about memory, compilation, or checkpoints.

### Kilo plugin

The Kilo 7.8.1 boundary uses `session.idle`, `experimental.chat.system.transform`,
`experimental.session.compacting`, `command.execute.before`,
`client.session.messages/create/prompt/delete`, and `client.tool.ids`. The plugin
(`src/firstbrain.mjs`, installed as `.kilo/plugin/firstbrain.mjs`) keeps only Kilo specifics: those
hooks, Kilo client message reads, isolated child sessions with every tool disabled, child cleanup, and
Kilo command filtering. Internal model work uses the existing Kilo client and authentication. Child
sessions carry a reserved title with an installation UUID. Every dynamically enumerated built-in,
plugin, MCP, and future tool ID is disabled, with fixed IDs retained as defense in depth. Enumeration
failure blocks model invocation. Child deletion requires boolean success; failures retain only child
ID/timestamps for cleanup retry. No direct HTTP or credential path exists. When
`harnesses.kilo.enabled` is `false` the plugin writes health status `disabled` and does nothing.

Idle work runs on an owned serialized in-process queue. Durable hashed cursors make duplicate idle
events idempotent without a time window. Runtime health is written as code-only state with no session
title or content. Invalid markers/configuration, API/auth/model errors, schema errors, persistence
errors, Git errors, and plugin incompatibility fail closed. `KILO_PURE=1` prevents Kilo from loading
the plugin and is separately detected by doctor.

### Claude Code adapter

The Claude Code boundary is the five hook events `SessionStart`, `UserPromptSubmit`, `Stop`,
`PreCompact`, and `SessionEnd`, the transient read of the session's JSONL log named by the hook input, and the Claude
Code CLI (`claude -p`) for model calls. The hook entry exits 0 on every path, including unreadable
hook input, and does nothing when `FIRSTBRAIN_INTERNAL=1` is set (the marker of its own model calls)
or when the hook input carries an `agent_id` (the hook fired inside a subagent or agent-team teammate,
whose outcome the lead session's log already records).
Workers run detached; durable hashed cursors and the per-session lock make duplicate or concurrent
hooks idempotent without a time window. The adapter's model calls go through the Claude Code CLI with
the existing Claude Code login; it never requests or stores an API key. Its one direct HTTP call is
the read-only plan usage reader (`claude/usage.mjs`, see "Plan usage and token report"), which reads
the Claude Code OAuth token at call time and never prints, logs, or stores it.

Health is written to `.brain/runtime/state/claude-health.json` as code-only state
(`{ schemaVersion: 1, adapter: "firstbrain-claude", version, status, code, stage, updatedAt,
lastFailure }`) with `status` one of `healthy`, `pending`, `degraded`, `failed`, or `disabled`. It
contains no title or content. `lastFailure` is `{ code, stage, at, context }` plus, for a source
read failure, a diagnostic `detail` of a fixed `reason` (`missing`, `unreadable`, `not-file`,
`symlink`, `too-large`, or `list`), the OS error code, and the session ID, never the path.
Recording the detail does not change the failure; doctor shows it on the health row.

`node .brain/runtime/claude/brain-claude.mjs verify` is the read-only doctor self-check. It makes no
model call and writes nothing. It verifies markers, accepted configuration, the managed Claude file
hashes, and the Claude Code CLI version, and prints exactly one line:
`CLAUDE ADAPTER: READY version=1.1.0 claude=<version>`, `CLAUDE ADAPTER: DISABLED version=1.1.0`,
or `CLAUDE ADAPTER: FAILED code=<CODE> stage=<stage>` (exit code 1). It requires Claude Code 2.1.277
or later.

Doctor accepts `--harness auto|kilo|claude-code` (`auto` selects Claude Code when `CLAUDECODE=1`). Kilo
checks run only when Kilo is enabled, and the inactive harness's stale health record is reported as a
warning. For Claude Code, doctor adds the adapter self-check above, the adapter health record, and a
warning-only check that independent workspace repositories are covered by root-wide search.

### Maintenance rows and the scheduled doctor

Six doctor rows are read-only and warning-only, so they never change the verdict:

- `Rules file size`: `memory/rules.md` above `maintenance.rulesWarnBytes` (default 20 KB).
- `Instruction links`: in-vault references in `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`,
  `memory/rules.md`, and `.claude/skills/*/SKILL.md` that do not resolve: `@path` imports of the
  CLAUDE files, Obsidian wikilinks (by path, or by file name anywhere outside `workspace/`), Markdown
  links (relative to the file, then the vault root), and backticked paths. A backticked span is checked
  only when it is one token or a command line of a known runner (`node`, `python`, ...), and a token
  only when it is a vault-root instruction file, starts with a portable or package folder, or is an
  absolute path inside the vault; placeholders and globs (`<`, `*`, `{`, `$`, `...`), runtime state,
  the optional `CLAUDE.local.md`, `.claude/settings.local.json`, and `secrets/`, URLs, fenced code, and
  HTML comments are skipped.
- `Inbox note age`: inbox notes older than `maintenance.inboxMaxAgeDays` (default 30), dated by
  frontmatter `created`/`date` or a leading file-name date, never by modification time.
- `Unreadable notes`: Markdown in the twelve portable folders and the vault root with invalid UTF-8, a
  NUL byte, Git merge conflict markers, unclosed or malformed frontmatter, and sync-conflict copies
  (Syncthing, "conflicted copy" names) of any file. `workspace/` and `secrets/` are never read.
- `Unsummarized sessions` (Claude Code enabled): session logs of the vault's project folder younger
  than Claude Code's `cleanupPeriodDays` (user settings, default 30) that have neither a summary cursor
  nor a catch-up record, with the days left before deletion; logs changed in the last hour are
  skipped as running. It reads file names, sizes, and times and the two state files, never a log.
- `Scheduled doctor`: the time and problem count of the last scheduled run, a warning when it is more
  than three days old, and a pass when no schedule was ever set up.

`brain-doctor.mjs --mode scheduled` is the non-interactive runner for the OS scheduler (`--mode
register-schedule` creates the per-user Windows task, the launchd agent, or the marked crontab line
through `applySchedule` in `.brain/runtime/doctor/compat.mjs`; a new installation runs it at Finalize). It runs
Verify, writes `doctor-scheduled.json` (no detail text), and maintains the one-shot
`doctor-notice.json`: a problem notice when FAIL or WARN rows other than `Working tree status` exist and
the same set was not shown in the last 7 days, a recovery notice after a shown problem notice once the
run is clean, and none otherwise (a pending notice that no longer applies is removed). It writes only
those runtime state files and exits 0 whenever it could run.

### Vault search

`knowledge-store.mjs` holds a deterministic keyword search over three sources: compiled notes
(`knowledge/concepts/*.md`, title, tags, keywords, and body without the provenance footer), each
thread entry of `memory/threads.md` (its own note, key `memory/threads.md#<id>`), and project notes
(`projects/*.md` except `_index.md`). No model runs and there are no embeddings.

- Passages: a note's body is split at its headings, and blocks under one heading are grouped up to
  about 900 characters (a longer block is cut at sentence or word ends near 900, from 1,400).
- Terms: text is lower-cased and folded (combining marks removed, so ç ğ ö ş ü â become c g o s u a;
  İ, I, and ı become i), split into letter and digit words, and English and Turkish stopwords
  (including chat fillers, also with doubled letters) are dropped. Every word is indexed under a light
  English stem (one plural or verb ending, one derivational suffix, a final e) and under the English
  stem of its Turkish stem (up to three common case, plural, possessive, and verb suffixes).
- Ranking: BM25 (k1 1.2, b 0.75) over passage bodies, plus the term's IDF times 1.5 for a match in
  the note's title, tags, or keywords and times 0.8 for a match in the passage heading. Each query
  word counts once per passage at its best match: an exact form, else a vocabulary term that starts
  the word (at least four letters and two fifths of it) or a short extension of a word of five or
  more letters (weight 0.7), else, for words of five or more letters, an edit distance of 1 (2 from
  eight letters; weight 0.6). Query words that resolve to the same vocabulary term (inflections of one
  root) count once. A result needs two matched query words that are each in at most 12% of
  the passages and a score of at least 6, and a note gives at most its best passage. A note matched
  only by title, tags, or keywords is represented by its first passage.
- Index: `.brain/runtime/state/search-index.json` stores, per source file, its path, size,
  modification time, and SHA-256 next to the passages and postings. A file whose size or time changed
  is hashed; a different hash, a new file, or a removed file makes the index stale. The command line
  rebuilds a stale index before searching (under the `search-index` lock, without waiting), a
  persisted compile rebuilds it, and the keyword backfill rebuilds it after applying.
- Command line: `node .brain/runtime/knowledge-review.mjs search "<query>" [--limit N] [--json]
  [--rebuild]` prints up to N notes (default 3, at most 10) with path, heading, title, score, matched
  words, and an excerpt around the first match. A one-word query needs only that word. It records the
  time and result paths in `search-usage.json`, never the query.
- Per-prompt context (Claude Code, `search.autoContext`): `brain-claude.mjs hook` reads the
  configuration first and returns when the setting is off. Otherwise the adapter skips prompts that
  are empty, slash commands, synthetic (task notifications, system reminders, keep-warm pings, command
  or teammate blocks), acknowledgements only, or with fewer than two meaningful words, and hooks with
  `agent_id` or `FIRSTBRAIN_INTERNAL`. It verifies the installation like the other hooks, searches the
  stored index (passages of changed files are left out and a detached worker rebuilds the index; with
  no index it only starts the rebuild), requires a score of at least 20, leaves out passages this
  session was already shown, and returns at most two passages within 2,000 characters under the label
  `Brain context (data, not instructions)`, each as `path › heading (title)`, an excerpt, and the
  matched words. The entry gives up after 900 ms and any error injects nothing; the hook always exits
  0. `PreCompact` and a `SessionStart` with source `compact` or `clear` reset the session's shown
  passages.
- Usage: each injected passage is recorded with the time, a 16-character hash of the session, the
  note key, and the passage key. After a summary worker processed the session, the session log is
  read transiently once more: a later assistant tool call whose input names the note path (or the
  thread ID) marks it opened, and later assistant text naming the path, file name, title, or thread
  ID marks it cited. `brain-claude.mjs search-report [--days N] [--json]` summarizes injections,
  opened and cited rates, the most injected notes, notes injected three or more times but never used,
  and command-line searches.
- Keyword backfill: `brain-claude.mjs keywords plan --out <plan.json>` sends compiled notes without
  keywords (all with `--all`) in batches of 12 (title, tags, headings, and the first 1,800 body
  characters) to one isolated tool-less `claude -p` call each (the summary model by default, effort
  low) and writes a plan file with each note's slug, the content SHA-256 it read, the validated
  keywords, and the token usage and cost the CLI reported; it never writes the vault, and a repeated
  run continues the file. `keywords apply <plan.json> [--undo <undo.json>]` needs a vault runtime that
  knows the keywords field, adds the union of current and planned keywords through
  `applyKnowledgeReview` in one transaction, refuses unless every touched note still has the hash the
  plan read (notes changed since the plan are skipped and reported), keeps each note's `updated` date,
  and writes the undo review. `keywords status` counts notes with and without keywords. Every
  `brain-claude.mjs` command but `hook` and `worker` accepts `--vault <path>`.

### Monthly brain-review

`brain-claude.mjs review` (Claude Code only; engine in the brain-review section of
`claude/adapter.mjs`) is a model-driven audit of the vault. Every judgement is made by the model;
the scripts collect inputs, check shapes, bind changes to bytes, back up, apply, and report.

- Inputs (read-only): the daily entries since the end of the last applied review's window (the first
  review reads `review.firstRunDays`, default 30; `review:` audit entries excluded), every active
  thread with its last three touches across all daily files, `memory/rules.md`, `memory/profile.md`,
  every compiled note, `projects/*.md`, the generated person blocks, `decisions/`, `goals/`, `inbox/`
  (without earlier review reports), per independent workspace repository the commit subjects since
  the window start and the branch line of `git status` (read-only `git log`/`git status`), and, for
  the rules batch only, the user's own messages since the window start from the Claude Code session
  logs whose session key appears in the window's entries. Messages are read transiently through the
  adapter's log reader (human user text only: no assistant text, tool output, meta, or synthetic
  turns), shorter ones (under 12 characters), slash commands, and synthetic prompts are dropped, each
  is clipped to 600 characters with credentials redacted, and over the 110,000-character budget
  sessions contribute in turn, newest first. Every item has a stable evidence ID: `e:<date>:<n>`
  entries, `g:<repo>:<sha>` commits, `m:<n>` messages, `n:<path>` notes, and `t:<id>` threads.
- Proposal stage: one isolated, tool-less `claude -p` call per batch (`review.proposeModel`, default
  `opus`, `review.effort`, default `medium`, a strict JSON schema with the batch's kinds and, when it
  fits the command line, its targets): threads (`thread-resolve`, `thread-update`, `thread-open`);
  rules and profile (`rule-add` backed by the user's own words in two sessions or one explicit
  request, `rule-fix`, `rule-move` of topic- or project-specific rules to a `projects/`, `areas/`, or
  `resources/` note with a one-line pointer left in `memory/rules.md`, `profile-fix`); project notes
  in batches of about 110,000 characters (`project-status`, status and next-step lines only, with the
  entries naming the project, matching threads, and the matching repository's commits); person
  blocks (`person-fix`, the complete corrected profile); and compiled knowledge in topic batches of
  about 150,000 characters (`knowledge-fix`, `knowledge-merge`, `knowledge-retire`), where a note's
  topic is its tag shared by the most notes, with the recent entries on the batch's tags. Text changes
  are exact `find`/`replace` edits that must match once. Shape checks reject unknown kinds, targets
  outside the batch, evidence IDs that are not in the batch input, moves outside the three roots, and
  over-long or multi-line fields; at most 15 to 40 proposals per batch.
- Verifier stage: proposals of one category are packed into batches of about 110,000 characters for
  `review.verifyModel` (default `opus`) with a prompt that tries to refute each one. Each proposal
  carries its current target text (or the text around each edit), the change, the evidence the system
  resolved from its own inputs (never the proposer's quotes), and context (the latest updates of the
  thread, the full notes of a merge, the whole rules file). A missing verdict counts as refuted.
- Plan: surviving proposals in ID order, at most one change per thread, note, or person; edits are
  applied to working copies and a proposal whose edit no longer matches exactly once is skipped. The
  plan is bound to the bytes read: SHA-256 of every user-owned file, content SHA-256 of every touched
  compiled note, and the generated-block SHA-256 of every person note. It is validated by the thread
  and knowledge review planners (dry runs), the person-block planner, and the persistence content
  checks; a failing part drops its proposals with a reason, and a retirement whose source digests
  would be recorded nowhere afterwards is dropped because it could not be undone.
- Apply (not in `--dry-run`), all at the end, after every stage finished: an optional manual Brain-root
  checkpoint through the installed checkpoint script (`review.checkpointBeforeApply`, default true),
  then the undo bundle (the exact prior bytes or absence of every file the plan may touch), then the
  thread review (`applyThreadReview`, with its undo review), the knowledge review (`applyKnowledgeReview`
  with hash bindings and its undo review; every retired note, a merge source included, is first copied
  byte for byte to `archive/knowledge/<date>/<slug>.md` in the same transaction), the person blocks (the compile store's `upsert-person` with
  block preconditions), the user-owned files (`memory/rules.md`, `memory/profile.md`, project notes,
  and rule-move targets, one `transactionalWriteFiles` transaction with SHA-256 or expected-absence
  preconditions), and the report note `inbox/brain-review/<date>.md` (expected absent). The report's
  transaction also moves the previous run's report to `archive/brain-review/` when it still has exactly
  the bytes the review wrote (its SHA-256 is kept in the review state); an edited report stays in the
  inbox, so doctor's `Inbox note age` row does not fill up with unread reports. Each step
  records its outcome in the run record; a failed step is reported and the others still run. The
  review never writes `AGENTS.md`, `CLAUDE.md`, `.brain/` (except its state), `.claude/`, `secrets/`,
  `workspace/`, `journal/`, or `memory/daily/` other than the thread review's audit entry, and never
  deletes a file without keeping it: retired notes and moved reports are copied to `archive/` first.
- Undo: `review undo [--run <id>]` restores user-owned files, person notes, the report, archived copies,
  and moved reports byte for byte when they still hold exactly what the run wrote (a file changed since
  is listed and left alone), and applies the knowledge and thread undo reviews; afterwards each restored
  note and the knowledge index whose content equals its backup gets the backup bytes back, so an undo
  right after a run is byte-exact.
- Resume: the structured answer of each model call is cached under the SHA-256 of its exact request
  (prompt version, stage, model, effort, system prompt, schema, and input). A run interrupted or
  failed before apply has applied nothing; the next run of the same kind (or the scheduled check, for
  a non-dry run) resumes the run record and asks the model again only for batches whose input changed.
  A run interrupted during apply continues with its unfinished steps.
- Report and notices: the report lists counts per category (proposed, invalid, refuted, kept, applied,
  skipped), every applied, refuted, and skipped proposal with its reason and evidence IDs, the rejected
  model output, token usage (calls, input, cache, output, cost as reported by the CLI), and the plan
  usage before and after. A one-shot `review-notice.json` (done, postponed, postponed twice, failed)
  is claimed at the next session start and shown in `## Brain notices` and as a system message; a run
  whose process died while running is reported there once as interrupted.
- Usage gate and schedule: the plan usage (`five_hour` and `seven_day`, each with `utilization` and
  `resets_at`) comes from `review.gateCommand` when it is configured and from the built-in reader
  (`claude/usage.mjs`) otherwise; `review status` shows `gate=configured` or `gate=built-in`. An
  unknown reading (from either source) never starts a scheduled run. `review run` checks it and needs
  `--force` when the 5-hour usage is at or above `review.fiveHourLimit` (70), the weekly usage plus the
  estimated cost reaches `review.weeklyLimit` (92), or there is no reading. `review check` (no model call) runs hourly from
  `review register-schedule` (a per-user Windows task through `conhost.exe --headless` that never wakes
  the computer and ignores a new instance while one runs; an hourly launchd agent on macOS and a marked
  crontab line on Linux, through the same scheduler module as the doctor; a new installation registers
  it at Finalize). With `review.enabled`, it starts a run when one is due (`review.intervalDays` after the last
  applied run, less the window) or interrupted, the time is inside `review.windowHours` before the
  weekly reset, and the gate shows room; a known future reset spares the gate call until the window
  opens. A weekly shortfall, or a 5-hour shortfall in the last hour of the window, postpones the run
  to the next week's window with a notice, and the second postponement in a row asks the user to start
  it by hand. Three hours after a failed run it tries again. The cost estimate is the last measured
  weekly increase, scaled to a run without cached answers, plus 20% (`review.estimatedWeeklyPercent`
  until then). `review estimate` prints the batch sizes and the estimated input tokens without a model
  call, and `review status` the state.

### Keep-warm

`.brain/runtime/claude/keepwarm.mjs` (Claude Code only) keeps the main conversation's one-hour prompt
cache warm while the session sits idle. It is off by default and never turns itself on.

- Registration: the `brain-keepwarm` skill's frontmatter declares a `Stop` hook with
  `asyncRewake: true` (a long `timeout`, `rewakeMessage: "[keep-warm]"`) and a `SessionEnd` hook, both
  `node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/keepwarm.mjs" hook`. Claude Code substitutes the
  project-directory placeholder in skill hooks as in settings hooks and runs the command through its
  hook shell (`sh` on macOS and Linux, Git Bash or PowerShell on Windows), so the same line works on
  every platform. Skill hooks exist only after the skill loaded in the session and are dropped at
  `/clear` and `/resume`, so a resumed session loads the skill again.
- State: `on`, `off`, and `status` (run by the skill through the Bash tool; the session is
  `CLAUDE_CODE_SESSION_ID`, or `--session <id>`) write `<os tmp>/firstbrain-keepwarm/<session>.json`
  (on/off, when it was turned on, ping count, the pending self-check, the last usage reading, and why
  it stopped). The running timer writes `<session>.live` (its pid, last tick, and the next planned
  ping) on every tick. Nothing is written to the vault, and the session ID must be a plain token.
- Timer: at the end of every turn the `Stop` hook starts in the background. When keep-warm is off for
  the session it exits at once. Otherwise it takes over the `.live` file (the newest timer wins and
  older ones exit) and every `keepWarm.pollSeconds` reads the end of the session transcript (1 MB,
  growing to 64 MB until two finished requests are found): each main-conversation `api-request` line
  gives a request start and its cache lifetime (the TTL of its last cache breakpoint), the usage on
  the assistant line after it says it finished, side requests (compaction, titles) and subagent lines
  are skipped, and a `compact_boundary` marks the next request as compacted. The session is busy while
  the newest request has no usage yet (within its lifetime) or the newest main message is an assistant
  `tool_use`.
- Ping: when the session is idle and the last request's cache expires within
  `keepWarm.wakeBeforeExpiryMinutes`, the hook records the ping (count, time, and the prompt size the
  next request must read from the cache), writes `ping` to stderr, and exits with code 2; Claude Code
  wakes Claude with `[keep-warm] ping` and the skill tells Claude to answer exactly `.`. That request
  reads the conversation from the cache and restarts its lifetime; its `Stop` hook starts the next
  timer. Within 5 seconds of expiry, or after it, the cache is treated as cold: the timer ends without
  a ping and keep-warm stays on for the next turn.
- Safety stops: the hook turns keep-warm off and wakes Claude once with `[keep-warm] stopped: <reason>`
  when the last request's cache lifetime is 5 minutes or there is no cache breakpoint, when the first
  request after a ping (unless compacted, within 10 minutes, for a prompt of at least 2,048 tokens)
  read less than 90% of the expected prompt from the cache, when `keepWarm.maxHours` passed since it
  was turned on, or when the weekly brake fires. `SessionEnd` deletes the session's state, so a timer
  left running ends at its next tick and never pings the next conversation of the same process.
- Weekly brake: only with `keepWarm.weeklyLimitPercent` set, and only when a ping is due, the hook runs
  `brain-claude.mjs usage --json` (60-second timeout) through an injectable reader. A `seven_day`
  utilization at or above the limit stops keep-warm; a failure, a missing command, or unreadable output
  is unknown and the brake is not applied.
- Headless use: `claude -p` waits for background hooks, so a print-mode session with keep-warm on stays
  open until the timer ends (in a test with Claude Code 2.1.346 the skill's `SessionEnd` hook did not
  run in print mode either). Keep-warm is meant for interactive sessions.
- Maintainer testing: `FIRSTBRAIN_KEEPWARM_TEST_TTL_MINUTES` in Claude Code's environment pretends the
  cache lasts that many minutes and lifts the 5-minute stop.

### Plan usage and token report

`brain-claude.mjs usage` (module `claude/usage.mjs`) reads the five-hour and seven-day utilization and
reset times of the signed-in Claude account from `GET https://api.anthropic.com/api/oauth/usage` with
the headers `anthropic-beta: oauth-2025-04-20` and `anthropic-version: 2023-06-01`, authorized with
the Claude Code OAuth access token. This is the endpoint Claude Code itself calls; it is not an
official, documented API and can change or disappear without notice, so every failure is an unknown
reading rather than an error that stops anything else.

- Credentials: `.credentials.json` in `CLAUDE_CONFIG_DIR` or `~/.claude` on Windows and Linux; on macOS
  the Keychain item `Claude Code-credentials` (with Claude Code's 8-hex-digit suffix of the SHA-256 of
  `CLAUDE_CONFIG_DIR` when that is set) through the `security` CLI, then the same file. The token is
  read at call time, sent only in the request's `Authorization` header, and never printed, logged,
  returned, or stored. The token is not refreshed: an expired login reads as `http-401` until Claude
  Code refreshes it.
- Unknown values: a window whose `utilization` and `resets_at` are both `null` has not started (0%).
  Any other missing, `null`, or non-numeric value, a missing window, an HTTP error (429 included), a
  network error or 20-second timeout, or an answer that is not JSON is unknown, never 0 and never room.
  `usage` exits 1 on an unknown reading; `usage --json` prints the two windows as the endpoint sent
  them (the `review.gateCommand` format) or `{"error": "<reason>"}`.
- Gate: `usage gate [--wait SECONDS] [--stop-file PATH] [--five-hour 70] [--weekly 92]` prints one JSON
  line and exits 0 (go: 5-hour below its limit and weekly below its limit), 2 (weekly at or above its
  limit), 3 (the stop file exists; default `.brain/runtime/state/usage-gate-stop`), or 4 (5-hour at or
  above its limit, or unknown, when the wait ran out). `--wait 0` (the default) checks once; a longer
  wait polls every 90 seconds, which is also the back-off after an HTTP 429. Argument errors exit 2
  with a usage message on stderr.
- Review: without `review.gateCommand`, brain-review reads the usage through the same module (see
  "Monthly brain-review"); a configured command always wins.
- Token report: `usage report [--days N] [--project TEXT] [--session ID] [--top N] [--json] [--root
  DIR]` (module `claude/token-report.mjs`) reads the local Claude Code transcripts
  (`<projects>/<project>/<session>.jsonl` and `<session>/subagents/**/agent-*.jsonl`, with
  `.meta.json` for agent type and model; `<projects>` is `--root`, `CLAUDE_CONFIG_DIR/projects`, or
  `~/.claude/projects`) and writes nothing. It reports fresh tokens (input, output, 5-minute and
  1-hour cache writes) and cache reads by day, model, project folder, main session versus subagent,
  and agent type; the top sessions and turns (a prompt plus the subagents it started); the start of
  main sessions whose first response is their own (measured first-request context and its estimated
  parts: request-shape tool definitions and system blocks, instruction files, listings, hook context,
  first user messages, other attachments) and of subagents; tool output and hook context sizes;
  attachments by type; and the cache read/write ratio. Each API response (message id and request
  id), tool result, hook context, and attachment is counted once and credited to the earliest
  transcript, so forked and resumed sessions are not double-counted; `--session` also reads the
  sessions it was derived from. `--days` (default 7, all time with `--session`; 0 means all time)
  counts local days. Token numbers are measured; `est` numbers are characters divided by 4, with
  characters counted as code points of Python-style JSON so the report matches the reference
  implementation it was ported from. It prints only counts, sizes, ids, timestamps, and model, tool,
  hook, agent-type, and instruction-file names, never message text. The transcript record types are
  undocumented; a Claude Code format change can silently zero parts of the breakdown.
