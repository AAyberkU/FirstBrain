# Accepted Requirements

## Product

- Package version is 1.1.0. Between releases the source keeps declaring the installed official version.
- This repository is a distributable instruction, runtime, and template package; it is not a vault.
- A real installation targets only the current working directory.
- Package and reference sources remain outside the target during installation.
- Every tool is a Node.js 20.11+ module with no npm dependencies and runs on Windows, macOS, and
  Linux (Kilo itself is tested on Windows). The package supports two harnesses over one vault:
  Claude Code (primary) and Kilo (an experimental adapter). No PowerShell is required since 1.0.0.
- The package id, generated marker family, ledger identity, Claude adapter id, environment-variable
  prefix, and external state root are `firstbrain`, `firstbrain:`, `firstbrain://`,
  `firstbrain-claude`, `FIRSTBRAIN_`, and `<LocalAppData>/FirstBrain`; the root version marker is
  `.firstbrain-version`. The Kilo harness keeps its own names (`.kilo/`, `KILO_PURE`, Kilo CLI
  settings). Vaults created before 1.0.0 carry the pre-1.0 identity. Through 1.x the runtime,
  checkpoint, and doctor also read its legacy marker family and ledger `$schema`, and the hooks honor
  its deprecated internal-call variable; writers emit only the current identity, and root overrides
  under the pre-1.0 variable prefix are refused rather than honored.
- The main agent's reply language is the optional `language` key of `.brain/config.json` (English
  when absent), set by the installer's `--language <name>` and stated in session context.
- Vault data remains portable Markdown suitable for optional use with Obsidian.
- `workspace/<project>` is a project location rather than proof of independent Git ownership. A
  direct child with a `.git` file or directory is independent, explicitly ignored, and absent from
  the Brain root index. A direct child without `.git` is Brain-root-owned and manually trackable.
  Brain automation never generates project content in either kind of workspace child.
- Fresh templates create only the fixed portable folders, `templates/`, and `workspace/`; any other
  folder (for example one for generated images) is ordinary user content, tracked by the local Brain
  repository like every other user file.
- Work and personal life are both in scope.

## Harnesses

- Claude Code (the primary harness) and Kilo (an experimental adapter) share one vault: the Markdown
  data plane, the validated runtime, ledgers, cursors, deduplication state, compile state, and the
  once-per-local-day automatic checkpoint gate. Switching harness needs no migration.
- Summary and compile protocols and prompts, validation, persistence, the compile gate with
  retry/backoff, and the automatic checkpoint are implemented once in the harness-neutral
  `.brain/runtime/automation.mjs`, exported through `.brain/runtime/index.mjs`. An adapter supplies
  only normalized conversation messages and a model invoker.
- The Kilo adapter (`src/firstbrain.mjs`, installed as `.kilo/plugin/firstbrain.mjs`) keeps only Kilo
  specifics: the `session.idle`, `experimental.chat.system.transform`,
  `experimental.session.compacting`, and `command.execute.before` hooks, Kilo client message reads,
  isolated child sessions with every tool disabled, child cleanup, and Kilo command filtering. With
  `harnesses.kilo.enabled` set to `false` it writes health status `disabled` and does nothing.
- The Claude Code adapter is `.brain/runtime/claude/adapter.mjs` with entry
  `.brain/runtime/claude/brain-claude.mjs` (`hook`, `worker`, `compile`, `verify`). It requires Claude
  Code 2.1.277 or later and Node.js on `PATH` (the hook and compile commands run `node`).
- The managed Claude Code control plane is `CLAUDE.md` (importing `@AGENTS.md`, `@memory/profile.md`,
  and `@memory/rules.md`), `.claude/settings.json`, and the skills
  `.claude/skills/brain-{capture,remember,status,doctor,compile,checkpoint}/SKILL.md`. Capture,
  remember, compile, and checkpoint are user-invoked only (`disable-model-invocation: true`).
  `CLAUDE.md` and `.claude/` are managed like `AGENTS.md`, `.kilo/`, `.brain/runtime/`, and
  `.brain/managed/`; machine-local `CLAUDE.local.md` and `.claude/settings.local.json` are user-owned
  and ignored by the payload `.gitignore`.
- Managed `.claude/settings.json` sets `autoMemoryEnabled` to `false` and registers `SessionStart`,
  `Stop`, `PreCompact`, and `SessionEnd` hooks that run
  `node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/brain-claude.mjs" hook`. Hooks never block the
  session and always exit 0.
- `SessionStart` verifies the installation read-only (markers, accepted configuration, and managed
  Claude file hashes), injects bounded generated continuity (the recent sessions of
  `memory/recent-sessions.md` and the recency-ordered active threads, 9,000 characters in total), and
  starts a detached catch-up worker. On failure it shows a system message and records failed health.
- `Stop` starts a detached worker that summarizes only when at least `summaryMinCharacters` (default
  6,000) new eligible characters exist. `PreCompact` and `SessionEnd` start a flush worker without the
  threshold.
- Catch-up processes earlier session logs in the same Claude Code project folder from the last 30 days,
  oldest first, at most 3 per run. It skips logs containing a `continued-in` record and logs without
  conversation, and remembers fully processed, unchanged logs in
  `.brain/runtime/state/claude-sessions.json`.
- Claude Code session logs (`~/.claude/projects/<project>/<session>.jsonl`) are read transiently and
  never copied into the vault. Only human user text (including prompts queued mid-turn) and assistant
  text blocks are kept; tool calls and results, reasoning, meta records and skill bodies, system
  reminders, notifications, hook-injected context, API errors, and sidechains are dropped.
  `/brain-compile`, `/brain-checkpoint`, and `/brain-doctor` turns, and the assistant text that answers
  them, only advance the cursor. An unrecognized log format fails closed (`SOURCE_FORMAT_FAILURE`).
- Claude Code model calls are `claude -p --model <summaryModel|compileModel> --effort medium|high
  --output-format json --no-session-persistence --restricted --tools "" --strict-mcp-config
  --system-prompt <shared prompt> --json-schema <object schema>` with the input on stdin, a neutral
  temporary working directory, `FIRSTBRAIN_INTERNAL=1`, and `CLAUDECODE` removed. They reuse the
  existing Claude Code login (no API key), expose no tools, load no user, project, or local settings or
  hooks (no recursion), and persist no session. Structured output is reshaped and then validated by
  the same strict validators as Kilo output.
- Claude Code event IDs are `claude:<sessionKey>:<chunk digest>`, where `sessionKey` is the SHA-256 of
  `claude-session:<session id>`; Kilo event IDs use the `kilo:` prefix.
- Claude Code adapter health is `.brain/runtime/state/claude-health.json` with `schemaVersion`,
  `adapter`, `version`, `status` (`healthy`, `pending`, `degraded`, `failed`, or `disabled`), `code`,
  `stage`, `updatedAt`, and `lastFailure` (with a reason, OS error code, and session ID for source read
  failures); it contains no content. The adapter does nothing while
  `.brain/runtime/state/package-update-pending.json` exists.
- `/brain-compile` in Claude Code runs `node .brain/runtime/claude/brain-claude.mjs compile` and prints
  the same result line as Kilo; manual compile never checkpoints. `brain-claude.mjs verify` is
  read-only (no model call, no writes) and prints `CLAUDE ADAPTER: READY version=1.1.0
  claude=<version>`, `CLAUDE ADAPTER: DISABLED ...`, or `CLAUDE ADAPTER: FAILED code=<CODE>
  stage=<stage>`.
- The required `harnesses` configuration block follows `models`: `kilo.enabled` (boolean) and
  `claudeCode` with `enabled` (boolean), `summaryModel` and `compileModel` (a Claude alias `opus`,
  `sonnet`, `haiku`, or `fable`, or a `claude-` model ID, optionally with `[1m]`),
  `useExistingClaudeAuthentication` (must be `true`), and `summaryMinCharacters` (0 through 24000). At
  least one harness must be enabled. Defaults: both enabled, summary `sonnet`, compile `opus`, 6,000.
  `models.*` remain the Kilo model references.
- Doctor accepts `--harness auto|kilo|claude-code` (`auto` selects Claude Code when `CLAUDECODE=1`).
  Kilo checks run only when Kilo is enabled. The inactive harness's stale health is a warning. For
  Claude Code, doctor adds the adapter self-check, the adapter health record, and a warning-only
  workspace search coverage check.
- Fresh installation (`brain.md`, `install.mjs`) enables Claude Code by default and the experimental
  Kilo adapter only with `--harness kilo` or `--harness both`; the Kilo CLI is required and checked
  only when Kilo is enabled, and Claude Code is not required to install. A harness can be enabled or
  disabled later in `.brain/config.json` without migration.
- The package does not modify user-level Claude Code settings. Machine-local recommendations (see
  `SETUP.md`) are not part of the package.

## Automation and models

- The core is fully automatic once a reviewed harness adapter (the Kilo plugin or the Claude Code
  adapter) is installed and enabled.
- GPT access goes through existing Kilo authentication/provider configuration, never a separate key.
  Claude Code model access reuses the existing Claude Code login, never a separate key.
- Default Kilo summary model: `openai/gpt-6-luna` through existing Kilo OpenAI OAuth.
- Default Kilo compile model: `openai/gpt-6-sol` through existing Kilo OpenAI OAuth.
- Default Claude Code summary model: `sonnet`; default compile model: `opus`.
- All model identifiers are configurable within their harness's accepted forms.
- The plugin API surface must pass the isolated real Kilo CLI 7.8.1 load smoke test before release.
- Version 1.1.0 is tested with Kilo 7.8.1 (`supportedKiloVersion`). The installer, updater, and doctor
  require a working Kilo CLI whenever the Kilo harness is enabled; a different Kilo version is only a
  warning (doctor reports `Kilo CLI and model catalog` as WARN), never a failure. The installer, updater, and doctor parse the configured
  provider and model references and require those exact references in Kilo's no-inference catalog.
  The two default model IDs remain installation defaults, not hard-coded validation targets after
  customization.
- Kilo internal model sessions dynamically enumerate and disable every Kilo tool. Boolean deletion is
  required; failed cleanup persists only child identity and timestamps for retry.

## Memory

- Validated summaries persist directly to daily memory Markdown.
- Compiled knowledge persists directly to the knowledge tree.
- There is no memory candidate or approval queue.
- Raw transcripts and raw chat history are never copied into the vault.
- Deduplication uses stable source identifiers and content digests, not a fixed time window.
- Multi-file promotion must be transactional and concurrent writes must use locks.
- Write-ahead journals and backups must carry process/nonce/time ownership, support deterministic
  abandoned-owner rollback, and never be recovered while their owner is live.
- Completed or rolled-back runtime transaction evidence is deleted immediately after recovery is no
  longer needed; active and pending evidence is never deleted.
- Stable thread IDs and explicit open/update/resolve operations ensure that unrelated active threads
  survive later summaries and only matching IDs can be updated or resolved.
- Every idle job validates all chunk outputs before one transaction writes all daily entries, the
  re-derived `memory/recent-sessions.md`, merged threads, deduplication state, and the exact final
  cursor. Recent sessions are rendered deterministically from validated daily entries only.
- The summary model sees every active thread ID (recency-ordered, 48,000-character cap) and the full
  text of the threads most relevant to the chunk (12,000 characters), so it can update or resolve any
  active thread instead of opening a duplicate; opening an existing ID updates it.
- Bulk thread review (`node .brain/runtime/thread-review.mjs plan|apply <review.json>`) changes
  threads only through validated synthetic summary entries persisted in the same single transaction
  (daily entries, threads, deduplication state, recent sessions). Plan writes nothing; entries obey
  every summary limit (100 thread updates, 48,000 characters); the `review:<plan>:<part>` event IDs
  depend only on the file, so re-applying it is a no-op; inactive resolve/update IDs are skipped and
  reported; `--undo` writes the reversing review first. Review entries never reach the compile model
  and are left out of recent sessions.
- Every complete serialized daily entry must fit the 48,000-character per-entry summary limit before
  it can be persisted or advance a cursor. Over-limit model output remains retryable and persists nothing.
- Controlled package operational command/result turns for compile, checkpoint, doctor, and equivalent
  owned prefixes, plus their immediate assistant acknowledgement, are excluded before summary-model
  input while their cursor positions advance. Persisted structure and anchored prefixes make the
  filter restart-safe without suppressing ordinary discussion that merely mentions those operations.
  Both harnesses apply this rule; the Claude Code adapter recognizes the `/brain-compile`,
  `/brain-checkpoint`, and `/brain-doctor` command invocations in its session log.
- Generated daily entries use matched machine-readable begin/end provenance delimiters; Markdown
  headings inside summary bodies do not create false entries.
- System and compaction injection (Kilo) and `SessionStart` injection (Claude Code) use bounded
  curated or generated memory only, never daily-file content or a broad knowledge index. Every
  section, header included, fits the budget. Active threads are ordered by their latest open/update
  in daily files (read-only, dates only); threads untouched for 14 or more local days are dormant,
  counted on one line by ID prefix, and never resolved or altered. Kilo caps `rules.md` at 4,500
  characters so a ~4 KB rules file reaches every turn whole.
- Compiled-knowledge retirement accepts only strict slug operations for concepts supplied in the
  bounded compiled context. Runtime persistence revalidates automation ownership, exact SHA-256,
  path and reparse safety, and canonical index-link identity before mutation.
- Concept deletion and generated index-link replacement are one recoverable transaction. Any invalid
  operation, stale precondition, ambiguous link, or fault restores the complete mixed plan
  byte-for-byte; user-authored concepts are never eligible for retirement.
- Existing upserts retain all valid hash-bound historical provenance and union current allowlisted
  digests, failing closed at the source-digest bound. New writes require atomic expected absence.
- Normalized titles are unique across the existing catalog and complete proposed plan. Valid same-slug
  title changes replace exactly one canonical old index link transactionally.
- Persisted upsert bodies never repeat the runtime title heading or provenance footer: a leading
  `# <same title>` heading and a trailing model-written `## Source digests` section are removed. The
  compile prompt directs extending the existing article on a subject, rewriting superseded facts,
  retiring obsolete or absorbed articles, omitting transient status, and stable-identity slugs.
- Manual knowledge review (`node .brain/runtime/knowledge-review.mjs plan|apply <review.json>`) runs
  only on user request and persists compile-shaped upsert/retire operations in one transaction through
  the compile persistence plan, never touching the processed-daily ledger. Plan writes nothing; every
  touched existing note is bound to its SHA-256 (and `--expect-plan` to the plan digest); every source
  digest must already be recorded in a current note or the ledger; retiring a missing slug, a non-owned
  file, or a title shared with a remaining note fails; apply refuses while a compile runs; `--undo`
  writes the reversing review first.
- A strict portable processed-daily ledger records exact event ID/source digest pairs outside
  `memory/daily/`. Pending work is valid daily entries minus those exact pairs; `review:` entries are
  recorded as processed with the next batch (alone, without a model call). Knowledge operations
  and advancement of only the supplied batch are transactionally consistent; validated no-content
  advances the batch and any failure advances none. Migrations must explicitly bootstrap legacy pairs
  through create-once validated state; a missing ledger fails closed rather than replaying history.
- The 96,000-character compile batch limit selects a stable chronological prefix of complete pending
  entries. Entries are never truncated and overflow remains pending. A batch returns at most 16
  operations. A forced compile runs one batch; the automatic daily run drains at most two
  consecutive batches before one checkpoint.
- Compiler input includes the complete compact automation-owned concept catalog. Deterministic
  relevance preloads bounded full concepts; one strict allowlisted context request may load additional
  existing full concepts for one final second call. Existing concepts cannot be updated or retired
  without their full current content, and new slug/title identity conflicts are rejected.
- Compact catalog JSON is measured against a 1,000,000-token compile model window at 1.8 characters
  per token. Above 50% (900,000 characters) session context and Doctor warn; above 75% (1,350,000
  characters) the least relevant concepts (lowest pending-summary relevance, then oldest `updated`)
  are left out so compilation continues. Left-out concepts keep their identity checks, and an
  operation colliding with one is skipped and reported, never persisted.
- Compilation must never stall silently: when daily entries absent from the processed ledger have
  waited more than 48 hours since both the last successful compile and the start of their day,
  session context (Claude Code also shows a direct system message) and Doctor's `Compile freshness`
  check report the waiting count with the last failure.
- Summary `people` entries name only real humans the user named or discussed, as `Name — relation
  to the user (only when stated) — involvement and durable facts`. Relations are never inferred; AI
  agents, subagents, teammates, models, bots, and identifiers are never listed; names the user gave
  are kept even for personal or health topics. Entries stay within the 200-character, 100-item bound.
- `people/` holds person notes for the agent and Brain automation. Compile may return
  `upsert-person` operations (name, stated relation, involvement, dated facts, allowlisted source
  digests). The store writes `people/<Name>.md` only inside one
  `firstbrain:generated-person` block and links generated profiles only inside the
  `firstbrain:generated-people-index` block of `people/_index.md`, in the same recoverable
  transaction as compiled knowledge and the processed-daily ledger. Text outside the blocks is never
  modified; a new note gets a title and an empty Notes section above its block.
- Person names keep non-ASCII letters (for example Turkish ç, ğ, ı, ö, ş, ü), are NFC-normalized,
  and reject path separators, Windows-invalid and Obsidian link characters, control characters,
  device names, and leading `.` or `_`. One case-insensitive identity maps to one note.
- Compile receives the bounded names of existing person notes (8,000 characters) and the current
  generated block of notes named in pending summaries (16,000 characters). An existing note is
  updated only with its supplied block (SHA-256 precondition). Notes not supplied, notes with
  malformed or duplicated markers, name collisions with a differently spelled note, and notes whose
  content would fail persistence safety are skipped and reported in compile state, never guessed.
  An invalid `upsert-person` operation (bad name, oversize field, bad or non-allowlisted digest,
  duplicate person in the batch) never fails the batch: it alone is dropped and reported, and the
  rest of the batch, including the ledger, persists. Invalid knowledge operations still fail it.
  Doctor fails on malformed or duplicated person and index markers.
- Rule candidates (corrections and lasting preferences the user stated) are recorded only in the
  daily entry and offered once at a later session start while `memory/rules.md` is unchanged; the
  agent asks the user before saving one, and automation never writes `memory/rules.md`.
- Session-start notices (scheduled doctor, brain-review, feature offer, rule candidates) share the
  9,000-character continuity budget; a doctor notice is shown to exactly one session start and
  repeated at most weekly while the same problems last. The feature offer appears at most once, only
  in a vault upgraded from a release before 1.1.0, and only when one of the five install-time features
  is off.
- Maintenance doctor rows (rules size, instruction links, inbox age, unreadable notes, unsummarized
  sessions, scheduled doctor) are read-only warnings and never change the verdict, like
  `Backup repository visibility` (WARN only for a public GitHub backup repository). The scheduled
  doctor writes only its own runtime state files; the installer registers it at Finalize when the
  user chose it (the default), and the updater never does.
- A fresh installation turns on the backup remote, the secrets vault, the scheduled doctor, the
  auto-hint, and the monthly brain-review unless the user declines each (installer options; asked by
  the installing agent). A skipped backup or failed schedule registration never fails the
  installation. The Fast and Full upgrades never turn a feature on or change these settings.
- Vault search is deterministic and local: no model call and no embeddings at query time. It ranks
  passages of compiled knowledge, thread entries, and project notes; a result shares at least two
  meaningful terms with the query (one for a one-word command-line query), and each note contributes
  at most one passage. The index and usage records are Git-ignored runtime state that holds no prompt
  or query text.
- Compiled notes may carry search keywords (English plus the reply language) as one optional
  frontmatter line; a note without keywords keeps the exact five-line frontmatter of earlier
  releases. The keyword backfill changes existing notes only through the hash-bound knowledge-review
  transaction, with an undo review.
- The per-prompt search context (`search.autoContext`) is off when the block is absent and on in a
  new installation unless declined. When on, it injects at most
  two passages (2,000 characters) labelled as data, never repeats a passage in a session before
  compaction, skips acknowledgements, synthetic prompts, slash commands, and subagent hooks, and
  injects nothing on any failure or after its time limit.
- The monthly brain-review (Claude Code, `brain-claude.mjs review`) makes every judgement with a model
  (proposal stage, then a separate verifier stage that tries to refute each proposal) and applies only
  surviving proposals, together and only after every stage finished, after a byte-exact undo bundle and
  an optional manual checkpoint. It may change threads, compiled notes, `memory/rules.md`,
  `memory/profile.md`, project status lines, and generated person blocks, and never `AGENTS.md`,
  `CLAUDE.md`, `.brain/` (except its state), `.claude/`, `secrets/`, `workspace/`, `journal/`, or
  daily summaries; it never deletes a file without keeping it: retired notes go to
  `archive/knowledge/<date>/` and earlier unedited reports to `archive/brain-review/`. It reads the user's own session messages only for
  rule candidates. Scheduled runs need `review.enabled`, a due run, the window before the weekly
  usage reset, and room in the configured usage gate; a manual run without room needs `--force`.
  `review undo` reverses a whole run.
- Keep-warm (Claude Code, the `brain-keepwarm` skill) is off by default, never turns itself on, and is
  turned on for one session at a time. It writes no vault file (state lives in the OS temporary
  folder), never pings a busy session or an already expired cache, and turns itself off on a 5-minute
  cache, a ping that missed the cache, the session end, `keepWarm.maxHours`, or the optional weekly
  brake (`keepWarm.weeklyLimitPercent`); an unknown usage reading never applies the brake.

## Git and synchronization

- Brain root Git is local-only and remotes are forbidden there, except one private backup remote
  (`git.backup`; absent in the payload configuration, configured by a new installation unless
  declined, created private and never made public by FirstBrain) that only the checkpoint pushes to,
  never forced; a push
  failure never fails or undoes a checkpoint. Independent workspace child remotes are allowed and
  are not inspected as Brain-root policy.
- Installation creates one requested baseline commit.
- Later commits occur when explicitly requested, plus at most one successful automatic checkpoint
  per local calendar day, plus the manual checkpoint an applied brain-review takes as its backup
  (`review.checkpointBeforeApply`).
- Manual `/brain-compile` processes pending entries without Git. Manual `/brain-checkpoint` performs a
  local checkpoint without AI. Automatic finalization (after a Kilo idle job or a Claude Code worker)
  compiles first and only then uses the daily checkpoint slot, which both harnesses share;
  pre-compile summary persistence never consumes that slot.
- Manual checkpoints verify vault/repository state and hybrid workspace ownership, then stage all
  non-ignored Brain-root changes with `git add -A` and commit if anything changed (otherwise no-op).
  Candidate file names, contents, formats, and sizes are not prevalidated in manual mode. The exact
  original Git index is restored if validation, staging, or commit fails. Users must exclude sensitive
  files themselves; manual mode does not protect against accidentally committing them.
- Manual and automatic compiles durably accumulate generated creation, update, and deletion paths.
  The next eligible automatic finalize checkpoints the exact union even with no pending summaries.
- Automatic finalize reconciles one matching date-stamped commit and checkpoint-state record after
  restart only when every pending path is clean. Dirty bytes or mismatched evidence remain pending.
- The package never pushes.
- Cloud synchronization is disabled in v1.

## Exclusions

- No Mem0 integration in v1.
- No persona or named assistant in v1.
- Obsidian is optional and is not installed automatically.
- No Python, Bash, WSL, target-side `npm install`, external Bun, or target-side compilation. The
  Claude Code harness needs only the Claude Code CLI and Node.js on `PATH`; neither is required to
  install the package.
- No references, build scripts, tests, or package source are copied into the installed vault.

## Safety

- Fresh installation never overwrites a file.
- Installer modes are explicit: Plan, Apply, Verify, Finalize.
- Installer transactions and backups are outside the target.
- `.firstbrain-version` is not in the copy payload and is written only after all gates and the baseline
  commit succeed.
- Release SHA-256 verification and plugin presence are mandatory at every installation stage.
- Existing or incompatible installations fail closed rather than being merged or overwritten.
- The only direct upgrade edge for 1.1.0 is 1.0.0 to 1.1.0 (each release has exactly one edge; older
  vaults upgrade release by release). It is version-only: it promotes `brainVersion`, preserves every
  other configuration property (the optional `language`, `git.backup`, `secrets`, `maintenance`,
  `search`, `review`, and `keepWarm` blocks included) and turns no feature on, replaces the 49
  managed paths of 1.0.0, creates 4 (`.brain/runtime/claude/usage.mjs`, `token-report.mjs`, and
  `keepwarm.mjs`, and `.claude/skills/brain-keepwarm/SKILL.md`), removes none, and runs no data step.
- The 1.0.0 release's only edge was 0.4.2 to 1.0.0. Its configuration migration promotes `brainVersion` and adds
  `"language": "Turkish"` when no `language` key exists; the optional `git.backup` and `secrets`
  blocks are preserved. The 36 kept 0.4.2 managed paths are replaced, 13 are created (including
  `.brain/runtime/lib/identity.mjs` and `.kilo/plugin/firstbrain.{mjs,js}`), and 6 are removed (the
  four PowerShell doctor and checkpoint files and the two Kilo plugin files under their pre-1.0
  names; `removeManagedPaths`: backed up, recreated by rollback, committed as deletions). The
  identity data step moves the generated markers and the processed-daily ledger identity from the
  legacy family to `firstbrain`, and Finalize replaces the legacy version marker with
  `.firstbrain-version`.
  Its exact path set and rules are owned by the migration specification. The updater
  accepts a self-consistent installed 0.4.2 manifest whose managed hashes
  differ from the immutable predecessor release, but rejects any current managed file that does not
  match that installed manifest (or the record of an intact absorbed DEV overlay ledger) and rejects
  any unreviewed path. The generic machinery for create-only additions, removals, data steps, and
  overlay absorption serves every later edge and is tested on a synthetic next release.
- Upgrade Apply replaces only reviewed package-owned runtime/control files, leaves user-owned files
  (including the processed-daily ledger) untouched except reviewed migration data steps, and changes
  `.brain/config.json` only by promoting `brainVersion` in place and adding an absent `language`; the
  `harnesses` block, all model values, and other accepted configuration properties remain unchanged.
  It retains the 0.4.2 marker
  and installed manifest until Verify passes and Finalize creates the local upgrade commit.
- The updater absorbs an active DEV overlay: the ledger must be intact and bound to the
  exact predecessor manifest, backups capture the overlaid bytes so a Full rollback returns to the
  overlaid state, Apply retires the ledger as a journaled mutation, and Finalize leaves official bytes
  and no ledger. A pending or interrupted overlay transaction blocks every updater mode until it is
  recovered.
- Upgrade recovery uses an external owner-bound journal and byte-for-byte backups. Finalize records a
  recoverable `Finalizing` state before its first mutation. Finalize stages through an external
  alternate index and journals the exact expected tree before commit. Restart reconciliation restores
  only recognized source-index state, resumes only that exact target tree, or completes an exact
  promoted target marker; unrecognized staged content or a substitute commit fails closed. A live
  owner is never recovered, and writing `.firstbrain-version` is the final semantic target filesystem operation.
- The Fast route (DEV overlay) is the default route for every package change; a Full versioned
  release is cut only when the user asks for one. Fast never changes the official version, installed
  manifest, `.brain/runtime/VERSION`, version marker, or Git history, and requires the source to
  declare exactly the installed official version.
- Fast may add, replace, or remove any package-managed install path (`AGENTS.md`, `CLAUDE.md`,
  `.kilo/**`, `.claude/**` except `.claude/settings.local.json`, `.brain/runtime/**`, and
  `.brain/managed/**`), including `.claude/settings.json`, `lib/**`, schemas, stores, and Doctor.
  User-owned paths change only through declared data steps; runtime state never changes.
- Fast Apply refuses unless `tests/run-all.mjs` recorded a pass for the SHA-256 digest of the exact
  source tree being applied. The Quick gate takes a few minutes for most changes and adds the slow
  installer/updater and lifecycle groups only for changes that need them; the Full gate runs every
  group and precedes a release. Skipping tests requires an explicit, user-approved Apply override
  (`--skip-tests`, or `--skip-slow-tests` with a Minimal pass) that is printed, recorded in the ledger, and
  reported by doctor as informational, and never relaxes any transaction or verification guarantee. Plan is read-only and prints the added, changed, and removed paths with
  hashes, each data step with its files, the test-gate status, and the harness reloads needed; the
  user approves each Apply after seeing it.
- Fast transactions use verified external backups, a per-layer external journal, a pending marker,
  write-ahead status, and atomic promotion. Rollback restores exact prior bytes (re-creating removed
  files, deleting added files, restoring data-step files and the previous ledger), refuses unrecognized
  live bytes (except that a data-step file edited after Apply is kept and reported, never blocking the
  managed-file rollback), and depends only on the package scripts, never on installed vault code;
  Apply also freezes those scripts beside its backups. Apply and Rollback hold the runtime write locks
  for their whole duration, the pending marker stays until the newly applied Doctor verified the
  layer, and an unreadable pending marker fails closed. The applied payload equals the test-gate
  digest set and never contains credential-like, log, or temporary files.
- Fast layers stack without an intermediate rollback. Rollback returns to the previous layer and
  `--mode rollback --all` to the official release bytes.
- Data steps are declarative and idempotent, declare every path or glob they may write, never write
  package-managed paths, Git, workspace, Obsidian, runtime state, or runtime-owned memory and
  knowledge (the processed-daily ledger, generated continuity, daily summaries, compiled knowledge)
  except through the fixed-target `memory-recent-sessions` and `knowledge-duplicate-sections`
  operations, are backed up before running,
  recorded in the ledger, and reversed by Rollback. A Full migration that lists a step treats an
  already applied step as a no-op and journals, reverses, and commits any file the step still
  creates or deletes.
- After Apply the newly applied Doctor (`brain-doctor.mjs --mode integrity`) must pass or the layer is
  rolled back. Installed and package doctors and both adapters accept overlaid bytes only when they
  match the schema 2 ledger bound to the exact installed-manifest SHA-256, and doctor reports
  `<version> + DEV overlay <revision> (layer N, source commit <sha>)`.
- `KILO_PURE=1` is an intentional Kilo plugin-disable mode and must be visible to doctor.
- Managed `.kilo/kilo.json` disables sharing and snapshots while enabling LSP with explicit tool
  permission; v1 path mappings are fixed constants.
- Managed `.claude/settings.json` disables Claude Code auto memory and registers only the four Brain
  hooks; Brain Markdown is the only durable memory. Claude Code model calls expose no tools, load no
  settings or hooks, and persist no session.
- Package, target, and managed runtime ancestors must not be reparse points, junctions, or symlinks.
- Credential handling follows the optional `secrets.mode` in `.brain/config.json` (`block` when
  absent; a new installation writes `vault` unless declined). `block` rejects credential material in every persisted text exactly as before. `vault`
  redacts credential matches from every model-generated memory object to `[secret → secrets/]`
  before validation (the summary is kept), skips the credential patterns (never the transcript,
  hidden-reasoning, or raw-message checks) in persistence and automatic checkpoints, skips the
  sensitive-path name checks of the packaged checkpoint script and Doctor's staged candidates,
  and never rewrites user-owned bytes. Doctor prints the mode and still checks generated memory.
- Manual checkpoint does not scan candidate file names, transcript/credential text, binary magic,
  or file size. This does not change generated summary/compile content validation or Doctor checks.
  Automatic checkpoint path restrictions remain limited to explicit generated Markdown under
  `memory/` or `knowledge/` or directly in `people/` (person notes and `people/_index.md` that
  compile changed), plus the exact `memory/processed-daily.json` ledger, and reject every binary and
  every workspace path.
  Missing automatic paths are accepted only for tracked retirement deletions, consistently in the
  runtime checkpoint and the packaged checkpoint script.
- Doctor and both automatic checkpoint implementations require the exact case-sensitive ledger path,
  strict fields, lowercase constrained event/digest values, unique pairs, and required existence.

## Package changes

- Personal data and machine-local customization are never part of the distributable source, its
  fixtures, or its history.
- A package change reaches installed vaults only through the Fast route or a Full release after
  `tests/run-all.mjs` passes for the exact source tree, followed by a doctor run.
- Archived releases are immutable. A versioned release carries an explicit supported migration path
  that absorbs any active Fast overlay.

## Agent delegation threshold

Quality and speed come first; token cost is not a constraint.

- Split substantial implementation, research, design, and testing work into independent parts and
  run them in parallel (subagents, parallel tool calls) while the parent continues with its own part.
- The parent handles conversation, small single edits, simple reads/commands, brainstorming and
  decision-making, genuinely ambiguous requirements, safety-critical operations, live runtime
  changes, Git/index operations, migrations/finalize/rollback, shared mutable state, overlapping
  paths, credential/data-loss risk, and recovery after bounded subagent failure.
- When multiple subagent capability tiers are available, choose the tier most likely to produce the
  best result in one attempt: judgment, design, and code changes take the strongest tier; lighter
  tiers only take mechanical work where they lose no quality.
- Route by complexity, ambiguity, consequence/error cost, and objective verifiability rather than
  task category alone. If uncertain between adjacent tiers, choose the stronger tier.
- Work that takes more than about a minute runs in the background while the parent continues with
  independent work; a task is done only after its results are in and reviewed.
- Scripted multi-agent orchestration (workflows, where the harness has them) is reserved for work
  that needs a multi-stage flow fixed in advance; when independent parts are enough, plain
  subagents do the work. The deciding factor is the shape of the flow, not the agent
  count, and the rule names no closed list of task types. In Claude Code, ultracode is standing
  permission, not an order to orchestrate every task: the agent proposes each workflow briefly
  (goal, stages, agent count and models, current plan usage) and waits for approval, unless the
  user explicitly asked for a workflow or a skill calls for one.
- Extra review or verification rounds run only when the user asks or the risk is high (live systems,
  security or credentials, data loss, logic tests cannot cover); they fix real defects and list
  minor findings in one line.
- An explicit user-selected subagent or tier takes precedence over automatic routing unless it is
  unavailable or conflicts with parent-owned safety or shared-state constraints.
- After one reasonable correction attempt fails the acceptance criteria, escalate to a stronger
  suitable tier or return recovery to the parent instead of repeating the same route.
- Delegation selection, agent/tier selection, and execution mode are separate decisions: this
  threshold determines whether to delegate; after selecting a suitable tier, the existing
  background-first policy separately selects background versus foreground execution mode.
- Preserve the existing exclusive scope, language, stale-result, and finalization gates;
  delegation does not weaken them.

## Agent delegation language

- The configured reply-language rule (`language`, English when absent) applies only to the main
  agent.
- Task and subagent prompts are written in English by default for consistent technical delegation.
- Internal Task and subagent working results are also written in English by default, not merely
  permitted to be in English.
- A Task may explicitly request another output language for text analysis, localization, or
  user-facing copy in another language, or when translation would change meaning.
- Verbatim user wording, quoted requirements, code, identifiers, paths, and translation-sensitive
  terms are preserved when needed to avoid changing intent.
- The main agent communicates conclusions to the user in the configured reply language unless the
  user requests another language.
- Independent Task/subagent work uses background execution by default when it has an explicit scope
  that the main agent and other writers will not mutate concurrently.
- Foreground execution is required for short atomic work, immediate dependencies without independent
  work, shared mutable state, overlapping paths, live runtime changes, Git/index operations,
  migrations, finalization, and rollback.
- Required background results are reviewed before dependent mutation or final response. Background
  tasks are not polled, duplicated, or auto-applied after the user changes direction.
