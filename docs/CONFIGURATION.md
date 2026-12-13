# Configuration

The installed brain configuration is `.brain/config.json`. Managed Kilo project policy is
`.kilo/kilo.json`, which fixes `share` to `"disabled"`, `snapshot` to `false`, `lsp` to `true`, and
`permission.lsp` to `"allow"`. Managed Claude Code project policy is `.claude/settings.json`, which
sets `autoMemoryEnabled` to `false` and registers the `SessionStart`, `UserPromptSubmit`, `Stop`,
`PreCompact`, and `SessionEnd` hooks. None of these files contains credentials. Machine-local `CLAUDE.local.md` and
`.claude/settings.local.json` are user-owned and ignored by the payload `.gitignore`.

## Models

```json
{
  "models": {
    "summary": "openai/gpt-6-luna",
    "compile": "openai/gpt-6-sol"
  }
}
```

These are installation defaults for the Kilo harness; Claude Code models are configured under
`harnesses.claudeCode`. Identifiers have `provider/model` form and use the user's existing
Kilo provider authentication. Installer Verify and doctor query each configured provider's catalog
and require the exact configured full references without invoking a model or printing credentials.
Changing a model does not authorize the runtime or plugin to request or store a separate API key.

## Harnesses

```json
{
  "harnesses": {
    "kilo": {
      "enabled": false
    },
    "claudeCode": {
      "enabled": true,
      "summaryModel": "sonnet",
      "compileModel": "opus",
      "useExistingClaudeAuthentication": true,
      "summaryMinCharacters": 6000
    }
  }
}
```

The required `harnesses` block follows `models` and is closed: it contains exactly `kilo` and
`claudeCode`, each with exactly the properties below. Runtime startup, the installer and updater, and
doctor validate it. These values are the release payload defaults: Claude Code enabled, the
experimental Kilo adapter disabled, summary model `sonnet`, compile model `opus`, and a
6,000-character threshold. A fresh installation writes the two `enabled` flags from
`install.mjs --harness claude|kilo|both` (default `claude`): `claude` writes `kilo.enabled: false` and
`claudeCode.enabled: true` (the payload values), `kilo` writes `true` and `false`, and `both` writes
`true` and `true`; no other byte of the payload configuration changes apart from the `language` line
below. The 0.4.2-to-1.0.0 upgrade keeps the vault's existing flags (0.4.x installed both enabled).

- `kilo.enabled` (boolean) turns the Kilo harness on or off. When `false`, the Kilo plugin writes
  health status `disabled` and does nothing, and doctor skips the Kilo checks.
- `claudeCode.enabled` (boolean) turns the Claude Code harness on or off. When `false`, the adapter
  records health status `disabled`, starts no worker, and injects no continuity; `verify` prints
  `CLAUDE ADAPTER: DISABLED`, and `/brain-compile` reports a `harness-disabled` no-op.
- `claudeCode.summaryModel` and `claudeCode.compileModel` are Claude Code model selectors passed to
  `claude --model`: one of the aliases `opus`, `sonnet`, `haiku`, or `fable`, or a `claude-` model ID
  (lowercase letters, digits, and hyphens), each optionally followed by `[1m]`. Summary calls run with
  effort `medium` and compile calls with effort `high`.
- `claudeCode.useExistingClaudeAuthentication` must be `true`. Model calls reuse the existing Claude
  Code login; no API key is requested or stored, and the value cannot enable one.
- `claudeCode.summaryMinCharacters` is an integer from `0` through `24000`. A `Stop` hook summarizes
  only when at least this many new eligible characters exist after the session cursor. `PreCompact`,
  `SessionEnd`, and earlier-session catch-up ignore the threshold. `0` summarizes after every response.

At least one harness must be enabled; a configuration with both disabled is rejected. Disabling a
harness changes only that harness's behavior: the Markdown data, ledgers, cursors, compile state, and
the once-per-local-day automatic checkpoint gate stay shared, so re-enabling it later needs no
migration. `.brain/config.json` is not a hash-verified managed file, so editing these values is
supported. `models.summary` and `models.compile` remain the Kilo model references and are validated
against the Kilo catalog only while Kilo is enabled.

## Reply language

```json
{
  "language": "Turkish"
}
```

The optional top-level `language` key names the language in which the main agent replies to the
user, as a language name such as `"English"` or `"Turkish"`: letters, combining marks, spaces,
apostrophes, hyphens, and parentheses, starting with a letter, ending with a letter, mark, or closing
parenthesis, without repeated spaces, at most 64 characters. An absent key means English. A fresh
installation always writes the key: Apply inserts one line, `"language": "<name>",`, directly after
the `brainVersion` line with the same indentation and line ending, where `<name>` is the
`--language <name>` value of Plan and Apply, or `English` when the option is omitted. The
0.4.2-to-1.0.0 upgrade adds `"language": "Turkish"` when the key is absent. The Claude Code
`SessionStart` context and the Kilo plugin's injected context state it in the same single line,
`Reply language: <name>. The main agent replies to the user in <name> unless the user asks for another
language.`, and the managed `AGENTS.md` tells the main agent to follow it unless the user asks
otherwise. Subagent prompts and
results stay in English unless translation would change meaning. Runtime startup, the installer and
updater, and doctor validate the key; it is user-configurable, so edit it by hand to change the
language (a new session picks it up).

## Installation choices

A fresh installation asks about five features (`brain.md`, "Feature questions") and turns each on
unless the user declines it. The installer options and what Apply writes:

| Feature | Option (default) | Written by Apply |
| --- | --- | --- |
| Backup remote | `--backup create` (`create:<name>`, `url:<url>`, `off`) | `git.backup` (see "Backup remote") when a private repository is used; nothing when off or skipped |
| Secrets vault | `--secrets vault` (`block`) | `"secrets": { "mode": "vault" }` or `{ "mode": "block" }` |
| Scheduled doctor | `--scheduled-doctor on` (`off`) | nothing; Finalize registers the OS schedule |
| Auto-hint | `--auto-hint on` (`off`) | `"search": { "autoContext": true }` or `false` |
| Brain-review | `--review on` (`off`; `off` by default with `--harness kilo`) | `"review": { "enabled": true }` or `false`; Finalize registers the hourly check when on |

The `secrets`, `search`, and `review` blocks are appended after `paths`, and `git.backup` after
the last `git` property, each with the payload's layout and line endings; Installer Verify recomputes
those exact bytes. The payload configuration itself still omits all four, so the runtime defaults for
an absent block (secrets `block`, auto-hint and review off, no backup) are unchanged and existing
configurations stay valid.

Upgrades never change these settings: the Fast and Full routes keep `.brain/config.json` as it is
(apart from what a migration edge states, such as `brainVersion`). A vault upgraded from a release
before 1.1.0 instead gets a one-time offer at its first Claude Code session start (see "Local state",
`feature-offer.json`).

## Maintenance

```json
{
  "maintenance": {
    "rulesWarnBytes": 20480,
    "inboxMaxAgeDays": 30,
    "catchUpSessionsPerRun": 3
  }
}
```

The optional top-level `maintenance` block holds thresholds; the block and each property may be
absent, and an absent property uses the default shown. Any other property, a non-integer, or a value
outside its range fails the accepted contract (runtime startup, the installer and updater, and
doctor validate it alike); the payload configuration omits the block, so existing configurations stay
valid and Fast needs no data step.

- `rulesWarnBytes` (1,024 through 10,485,760; default 20,480): doctor's `Rules file size` row warns
  when `memory/rules.md` is larger. The file is loaded into every session, so topic- and
  project-specific rules belong in their notes with a one-line pointer in `memory/rules.md`.
- `inboxMaxAgeDays` (1 through 3,650; default 30): doctor's `Inbox note age` row lists inbox notes
  older than this, dated by frontmatter `created` or `date`, else a leading `YYYY-MM-DD` in the file
  name (never the modification time).
- `catchUpSessionsPerRun` (1 through 50; default 3): earlier Claude Code sessions one session-start
  catch-up summarizes.

## Search

```json
{
  "search": {
    "autoContext": false
  }
}
```

The optional top-level `search` block holds only `autoContext` (boolean, default `false`); any other
property or value fails the accepted contract (runtime startup, the installer and updater, and doctor
validate it alike). The payload configuration omits the block, so the per-prompt context is off and
existing configurations stay valid without a data step; a fresh installation writes the block
explicitly, `true` unless `--auto-hint off` was given.

- `autoContext: true` turns on the Claude Code `UserPromptSubmit` hook: each human prompt is matched
  against the vault search index and at most two passages (2,000 characters in total) are added as
  `Brain context (data, not instructions)`. While it is off the hook reads only this file and
  returns, so the registered hook costs one short Node.js start per prompt. A new session picks up a
  change.

The command-line search (`knowledge-review.mjs search`), the compile keywords, and the keyword
backfill do not depend on this setting.

## Review

```json
{
  "review": {
    "enabled": false,
    "intervalDays": 28,
    "windowHours": 24,
    "firstRunDays": 30,
    "proposeModel": "opus",
    "verifyModel": "opus",
    "effort": "medium",
    "fiveHourLimit": 70,
    "weeklyLimit": 92,
    "estimatedWeeklyPercent": 8,
    "checkpointBeforeApply": true,
    "gateCommand": ["node", "/path/to/my-usage-reader.mjs"]
  }
}
```

The optional top-level `review` block configures the monthly brain-review (Claude Code only; see
"Monthly brain-review" in `docs/ARCHITECTURE.md`). The block and each property may be absent; an
absent property uses the default shown, and an absent `gateCommand` means the built-in usage reader.
Any other property or an invalid value fails the accepted contract (runtime startup, the installer and
updater, and doctor validate it alike); the payload configuration omits the block, so existing
configurations stay valid without a data step. A fresh installation writes `"review": { "enabled": true }`
(or `false` with `--review off`) and, when on, registers the hourly check at Finalize.

- `enabled` (default `false` when absent): the hourly scheduled check (`brain-claude.mjs review check`, registered
  with `review register-schedule`) starts reviews only when this is true. A manual
  `review run` always works.
- `intervalDays` (7 through 365; default 28): a scheduled review is due this many days after the last
  applied one (less the window, so a four-week rhythm lands in the same weekly window).
- `windowHours` (1 through 168; default 24): the run window opens this many hours before the weekly
  usage reset that the gate command reports and closes at the reset.
- `firstRunDays` (1 through 365; default 30): the first review reads the daily summaries of this many
  days; later reviews read from the end of the last applied review's window.
- `proposeModel`, `verifyModel` (Claude aliases or `claude-` model IDs; default `opus`) and `effort`
  (`low`, `medium`, `high`, `xhigh`, or `max`; default `medium`): the two model stages.
- `fiveHourLimit` (default 70) and `weeklyLimit` (default 92), percents above 0 and at most 100: a
  scheduled run starts only while the 5-hour usage is below `fiveHourLimit` and the weekly usage plus
  the run's estimated cost stays below `weeklyLimit`. A manual run that would break either limit asks
  for `--force`.
- `estimatedWeeklyPercent` (0 through 100; default 8): the weekly usage one run is assumed to cost
  until a run was measured; afterwards the measured increase (scaled to a run without cached answers,
  plus 20%) is used.
- `checkpointBeforeApply` (default `true`): before applying, the review runs the installed checkpoint
  script in manual mode (`brain-checkpoint.mjs --mode manual`), which commits every non-ignored
  Brain-root change, and pushes it to the backup remote when one is configured. The byte-exact undo
  bundle is written either way.
- `gateCommand` (1 to 32 non-empty single-line strings): the program and arguments, run without a
  shell, that print the plan usage. The last line of its output that starts with `{` must be a JSON
  object with `five_hour` and `seven_day`, each `{ "utilization": <percent used>, "resets_at": <ISO
  time> }` (the shape of the account's usage endpoint; both `null` means a window that has not started,
  0%). A non-zero exit or a missing or non-numeric value is an unknown reading: scheduled runs never
  start on it and a manual run needs `--force`. A configured command always wins. Without one (the
  default) the review uses the built-in reader, `brain-claude.mjs usage` (see "Plan usage" in
  `docs/ARCHITECTURE.md`): it reads the same two windows from the account usage endpoint that Claude
  Code itself calls, with the Claude Code login. That endpoint is not an official, documented API and
  can change or disappear; when it fails (no login, a network or HTTP error, an unexpected answer) the
  reading is unknown, so scheduled reviews do not start and a manual run needs `--force`.
  `node .brain/runtime/claude/brain-claude.mjs usage --json` prints the reading in the gate command
  format.

## Keep-warm

```json
{
  "keepWarm": {
    "maxHours": null,
    "weeklyLimitPercent": null,
    "wakeBeforeExpiryMinutes": 5,
    "pollSeconds": 30
  }
}
```

The optional top-level `keepWarm` block holds the limits of the `brain-keepwarm` skill (Claude Code
only; see "Keep-warm" in `docs/ARCHITECTURE.md`). It does not turn anything on: keep-warm stays off
until it is turned on in a session (`keepwarm.mjs on`, through the skill), and only for that session.
The block and each property may be absent; an absent property uses the default shown. Any other
property or an invalid value fails the accepted contract (runtime startup, the installer and updater,
and doctor validate it alike); the payload configuration omits the block, so existing configurations
stay valid without a data step. The running timer re-reads the block on every tick, so a change
applies at once; an invalid block falls back to the defaults (and doctor reports it).

- `maxHours` (`null`, or a number above 0 and at most 720; default `null`, no limit): keep-warm turns
  itself off this many hours after it was turned on.
- `weeklyLimitPercent` (`null`, or a percent above 0 and at most 100; default `null`, no brake): when a
  ping is due, keep-warm first reads the plan usage with `brain-claude.mjs usage --json` and turns
  itself off instead of pinging when the weekly (`seven_day`) utilization is at or above this
  percent. A reading that fails, times out, is unreadable, or comes from a vault without the `usage`
  command is unknown, and an unknown reading never decides anything: the brake is simply not applied
  and the ping goes ahead under the other rules. `keepwarm.mjs status` shows the last reading.
- `wakeBeforeExpiryMinutes` (1 through 30; default 5): the ping is sent this many minutes before the
  cache would expire. Keep it well above `pollSeconds`.
- `pollSeconds` (5 through 300, an integer; default 30): how often the background timer reads the end of
  the session transcript.

Cost: each ping is one small request that reads the whole cached conversation at the cache-read price
plus a one-character answer. It saves money only when the session would otherwise sit idle past the
one-hour cache lifetime and then continue (a cold cache is written again at the cache-write price); a
session you will not come back to gains nothing from it.

## Scope and persistence

`scope.work` and `scope.personal` are both true. `memory.candidateQueue` and
`memory.rawTranscripts` must remain false. `memory.persistValidatedSummaries` and
`memory.persistCompiledKnowledge` must remain true for the accepted direct-persistence design.

## Secrets

The optional top-level `secrets` object accepts exactly `{ "mode": "block" }` or
`{ "mode": "vault" }`; any other shape fails the accepted contract. An absent block means `block`
(the payload configuration omits the block, so existing configurations stay valid and Fast never
needs to change them). A fresh installation writes the block explicitly: `vault` by default, `block`
with `--secrets block`.

- `block`: credential material (private keys, `sk-`, `github_pat_`, AWS access key IDs, bearer
  tokens, JWTs, and `password=`-style values) is rejected in every persisted text, so a summary that
  contains one is discarded.
- `vault`: the user keeps credentials in `secrets/<service>.md` (frontmatter `sensitivity: secret`
  and `tags: [secret]`), committed by requested checkpoints like any other user-owned file. Generated
  memory never carries the raw value: summaries, thread texts, compiled articles, and generated person
  blocks are redacted deterministically to `[secret → secrets/]` (a `key = value` match keeps its key
  name) before validation, so the session is kept instead of discarded. Credential patterns no longer
  block persistence, automatic checkpoints, or Doctor's staged-candidate check; the hidden-reasoning,
  transcript, raw-message, and binary checks are unchanged. Doctor still checks generated memory, so
  credential material there is reported as a redaction leak.

Switch modes by editing `.brain/config.json` by hand; no data step is needed.

## Automation

`automation.enabled` enables summary and compilation orchestration for every enabled harness. The
shared automation module (`.brain/runtime/automation.mjs`) and the runtime core are harness-neutral
and perform validation, locking, deduplication, atomic persistence, and checkpoint enforcement after
an adapter (the Kilo plugin or the Claude Code adapter) supplies normalized messages and model output.
The automation, memory, and Git settings below apply identically to both harnesses.

`automation.compileLocalHour` is an integer from `0` through `23`. Automatic finalization may run
only at or after that local hour and at most once successfully per local date. It compiles pending
validated daily entries before requesting the automatic checkpoint, so earlier summary persistence
does not consume the slot. Explicit `/brain-compile` bypasses hour and automatic-date gates but does
not checkpoint and remains a no-op when no exact event/digest pair is pending. Failed compile attempts
use `compileRetryBackoffMinutes` and `compileRetryMaxAttempts`; a started or failed attempt does not
count as success and advances no ledger entry.

`compileBatchCharacters` is an internal 96,000-character pending-batch cap rather than a historical
context window. The chronological prefix contains only complete entries; overflow remains pending.
One batch may return up to 16 operations (`compileOperations`). A forced `/brain-compile` runs one
batch; the automatic daily run drains up to `compileBatchesPerRun` (two) consecutive batches before
its single checkpoint. When a later batch fails, the earlier persisted batches are still
checkpointed and the failed batch retries on a later run.
`compileSummaryCharacters` is the separate 48,000-character per-entry limit: the plugin and
persistence core reject any single complete serialized entry above it before advancing its cursor,
preventing a valid persisted entry from starving the queue.
Full compiled concept content remains bounded separately, while every valid automation-owned concept
appears in the compact catalog. One allowlisted context request may cause one final second model call.
The compact catalog is sized against a 1,000,000-token compile model window (Claude Opus and GPT-6 Sol
both accept it) at a conservative 1.8 characters per token: `compileCatalogWarnCharacters`
(900,000, 50%) adds a session-context and Doctor warning, and `compileCatalogCharacters` (1,350,000,
75%) leaves the least relevant concepts out of the catalog instead of stopping compilation. Daily
summaries that have waited uncompiled for more than 48 hours (counted from both the last successful
compile and the start of their day) are reported at session start and by Doctor's `Compile freshness`
check.

`automation.maxChunksPerIdle` bounds one summary job: a queued Kilo idle job or a Claude Code worker
run. The cursor stores a message digest and character offset, drains 24,000-character chunks without
skipping oversized text, and reports `PENDING_CHUNKS` when another idle event (or Claude Code hook) is
needed. All outputs from that job validate before a single batch transaction advances the cursor,
and the same transaction re-derives `memory/recent-sessions.md` from the daily files.

`existingThreadIdCharacters` (48,000) bounds the summary model's list of every active thread ID and
`existingThreadCharacters` (12,000) the full threads chosen as relevant to each chunk; both are
internal runtime limits, not configuration keys.

`git.maxAutomaticCheckpointsPerLocalDay` is fixed at `1` in v1. The doctor treats a larger value as
an error. Manual checkpoints require explicit user intent and are not limited by this value.

## Backup remote

Without `git.backup` the Brain root has no Git remote; the payload configuration has none. A fresh
installation adds it by default (`--backup`, see "Installation choices"): Apply creates a private
GitHub repository with the GitHub CLI (`gh repo create <owner>/<folder>-backup --private`, or reuses
an existing private one; never a public one) or takes the URL the user gives, and writes
`"remote": "backup"` with that URL (the SSH URL when `gh` is set up for SSH, else HTTPS). Without a
logged-in `gh` and no URL, the backup is skipped with a warning and the installation succeeds. There
is no visibility check before each push. The `git.backup` object enables exactly one private backup
remote:

```json
"git": {
  "localOnly": true,
  "allowRemote": false,
  "...": "...",
  "backup": {
    "enabled": true,
    "remote": "backup",
    "url": "https://github.com/<user>/<private-repo>.git",
    "pushAfterCheckpoint": true
  }
}
```

- Absent, or `enabled: false`: unchanged behavior; every checkpoint, Doctor, and the Fast and Full
  updaters require zero Brain-root remotes. The package default configuration leaves the key absent.
- `remote` is a safe remote name (letters, digits, `-`, `_`, `.`). `url` is an `https://` or
  `ssh://` URL, an scp-style `user@host:path`, a `file:///` URL, or an absolute local path. A URL with
  embedded credentials (`https://user:token@...` or `https://token@...`) is rejected; authenticate
  through Git's credential manager or SSH keys instead. `url` must be non-empty when enabled.
- Enabled: the only allowed remote is `remote`, with exactly `url` and no separate push URL. A
  missing remote is added by the next checkpoint; a different URL or any other remote fails the
  checkpoint and Doctor and is never rewritten or removed automatically. `localOnly: true` and
  `allowRemote: false` keep their meaning: no remote other than the backup.
- With `pushAfterCheckpoint: true`, every checkpoint run (automatic and manual, including a no-op)
  ends with `git push --no-follow-tags <remote> <HEAD commit>:refs/heads/<current branch>` whenever
  the remote-tracking ref is not already at HEAD, with `GIT_TERMINAL_PROMPT=0`,
  `GCM_INTERACTIVE=never`, and a 15-minute timeout. It never forces, never pushes tags or other refs,
  and never prints the URL. A failed push neither undoes nor fails the checkpoint: the outcome
  (`lastBackupPush`: time, local date, ok, remote, branch, and the commit on success or a one-line
  content-free reason on failure) is recorded in `.brain/runtime/state/backup-state.json`, and the
  next checkpoint retries. The automatic checkpoint runs at most once a day, so the backup is daily.
- Session context warns while the last push failed, and Doctor reports `Git remote policy` and
  `Backup push status` (offline: Doctor never fetches or pushes).
- Doctor's `Backup repository visibility` row (warning only, never blocking) asks the GitHub CLI
  (`gh repo view <owner>/<name> --json visibility`, read-only) about a GitHub backup URL: WARN when
  the repository is public, PASS when it is private (or internal) or no backup is configured, and INFO
  when the URL is not on GitHub or `gh` is missing, not logged in, offline, or has no access.

Enable it only for a private repository you own: the backup holds the whole Brain-root history,
including `secrets/` in vault mode.

## Paths

Path mappings are fixed constants in 1.x: every key maps to the same-named portable root. They are
present to document the layout, not as customization points. Startup, installer, and doctor reject
changed mappings. Absolute paths, traversal, reparse points, junctions, and symlinks are rejected.

## Cloud and optional products

`cloudSync.enabled`, `mem0.enabled`, and `persona.enabled` are false. Enabling them is unsupported in
1.x and requires a future reviewed release rather than an ad hoc configuration change.

The 0.4.2 to 1.0.0 migration changes `brainVersion` to `1.0.0` in place and adds
`"language": "Turkish"` when no `language` key exists, because every 0.4.2 vault was instructed to
reply in Turkish; an existing `language` value is kept. It preserves every other property value and
position, including the `harnesses` block (both `enabled` flags and the Claude Code `summaryModel`,
`compileModel`, and `summaryMinCharacters` values), the configured Kilo `models.summary` and
`models.compile` references, the optional `git.backup` and `secrets` blocks, and the existing schema
version. The 1.0.0 accepted contract is the 0.4.2 contract plus the optional `language` key; the
installer, the updater, the doctor, and the runtime accept the optional `git.backup` block, the
optional `secrets` block (exactly `{ "mode": "block" | "vault" }`), and `language` alike. A later
edge between 1.x releases is version-only unless its specification says otherwise: it changes
`brainVersion` in place and preserves every other property, the reply language included. From the
1.0.0 contract on, the updater also accepts and preserves the optional `maintenance`, `search`,
`review`, and `keepWarm` blocks, validated like the runtime and the doctor validate them. The
1.0.0-to-1.1.0 edge is such a version-only edge: it turns no feature on, and a vault upgraded from
1.0.0 gets a one-time offer of the features that are off instead.

Between releases, a source change that needs a new configuration property declares a data step
(`data-steps/`, operation `json-add-property`) that the Fast route applies: it adds the property only
when it is absent, keeps any existing value, is backed up and reversed by Rollback, and must leave a
configuration that the source contract accepts. A later release that absorbs the step lists it in its
migration `dataSteps` and extends its configuration contract.

Summary and compile settings remain model IDs only; there are no Brain automation variant fields.

## Local state

`memory/processed-daily.json` is portable, automation-owned, and checkpointed. Its strict deterministic
schema records only exact event ID and source digest pairs. Migration tooling may bootstrap validated
legacy pairs through the create-once runtime contract, but runtime compilation never infers processed
state from dates or broad content digests and fails closed when the ledger is absent.
The 0.4.2-to-1.0.0 updater preserves the ledger's processed pairs and their count and changes only
its `$schema` identity from the legacy identity of the pre-1.0 releases to
`firstbrain://processed-daily/v1` (through the identity data step, at equal length); it validates
processed pairs against current daily provenance and requires the ledger throughout Verify. The
runtime reads either `$schema` throughout 1.x and writes the current one on the next compile. Every
other migration edge preserves the exact existing ledger bytes and pair count, verifies every
processed pair against current daily provenance, and activates only after the ledger and managed
payload pass Verify.

`.brain/runtime/state` is ignored by Git. It may contain leased PID/nonce/time lock ownership, hashed
cursors and offsets, content-free retry/health metadata, child IDs awaiting cleanup, active or
abandoned write-ahead transaction journals, the automatic-checkpoint date, and the Claude Code
session index (`claude-sessions.json`, which records only per-session size, modification time, and a
completion flag). It also holds the rule-candidate index (`rule-candidates.json`: event ID, date,
time, the SHA-256 of `memory/rules.md` when recorded, a count, and when it was shown; the candidate
text stays in the daily entry), the vault search index (`search-index.json`: per source file its
path, size, modification time, and SHA-256, and the passages and term postings derived from compiled
knowledge, thread entries, and project notes; rebuilt from those files at any time), the search usage
records (`search-usage.json`: hashed session keys, passage keys, note paths, times, and opened or
cited flags of injected passages, and the time and result paths of command-line searches; never
prompt or query text), the last scheduled doctor result (`doctor-scheduled.json`: time,
duration, verdict, and the names and statuses of problem rows), the one-shot doctor notice files
(`doctor-notice.json`, `doctor-notice-shown.json`), and the feature offer record
(`feature-offer.json`: `status` `chosen-at-install` written by the installer's Apply with the
choices; `pending` written at the first Claude Code session start of a 1.1.0 or later adapter while
the earlier Claude Code or Kilo health record names an earlier version; then `shown` with the offered
features, or `not-needed` when all five were on; the offer appears at most once and never in a fresh
installation). The brain-review keeps its state in `review/`:
`state.json` (the last applied run, dry run, check, failure, postponement, the last weekly reset time,
the measured cost estimate, and the path and SHA-256 of the last report, so the next run archives it
only when unedited), `cache/` (the structured answer and token usage of each model call,
keyed by the SHA-256 of its exact request, kept 60 days so an interrupted run resumes without asking
again), and `runs/<run id>/` (the run record with every proposal, verdict, and outcome, the plan with
the new contents of the files it changes, the report, and the undo bundle: the exact prior bytes of
every touched file and the thread and knowledge undo reviews; runs older than 180 days are removed
except the last applied one), plus the one-shot `review-notice.json`. These records hold vault-derived
text and model proposals, never prompts or session transcripts. Apart from them, the state must never
contain prompts, responses, transcripts, provider tokens, or API keys. A proven complete or rolled-back runtime transaction is removed immediately; active and pending
recovery evidence is retained. Compile state also stores a content-free union of generated paths
awaiting automatic checkpoint. Cursors, deduplication state, and compile state are shared by both
harnesses; Claude Code session logs under `~/.claude/projects/` are read transiently by the adapter
and are never copied into the vault.

Kilo plugin health is written to `.brain/runtime/state/plugin-health.json` with deterministic codes
only; it contains no raw content or personal session titles. `KILO_PURE=1` disables external plugins
and therefore disables FirstBrain until Kilo is restarted without pure mode.

Claude Code adapter health is written to `.brain/runtime/state/claude-health.json` with the same
content-free rule: `{ schemaVersion: 1, adapter: "firstbrain-claude", version, status, code, stage,
updatedAt, lastFailure }`, where `status` is `healthy`, `pending`, `degraded`, `failed`, or
`disabled`. A source read failure adds a content-free `lastFailure.detail` (reason, OS error code,
session ID) that doctor prints with the last failure. Doctor reads only the active harness's health
as authoritative; the inactive harness's stale health is reported as a warning rather than a failure.
A health record written by a pre-1.0 release (with the adapter or plugin name of the pre-1.0
identity) is treated as stale, not malformed, until the next hook or Kilo start rewrites it.

The Claude Code adapter marks its own `claude -p` children with `FIRSTBRAIN_INTERNAL=1`; the hooks
do nothing when `FIRSTBRAIN_INTERNAL=1` or its deprecated pre-1.0 equivalent is set, so external
integrations (for example a status line) written for an earlier release keep working throughout 1.x.
