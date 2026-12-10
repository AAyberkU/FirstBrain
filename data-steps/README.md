# Data Steps

Data steps let a source change transform existing vault data, for example add a new key to
`.brain/config.json` or add a generated-marker section to existing Markdown files. They are modeled on
`migrations/template/`: each step is `data-steps/<id>/step.json` plus a `STEP.md` explanation, and
`index.json` lists the step ids in application order. Start from `template/`.

## Contract

- Declarative and idempotent. The engine (`scripts/lib/package-fast.mjs`) supports
  `markdown-ensure-block` (append a marked block to matched Markdown files that lack it),
  `json-add-property` (add a property only when it is absent), and `memory-recent-sessions` (create
  `memory/recent-sessions.md` from the daily summaries when it is absent, rendered by this package's
  runtime through `scripts/lib/recent-sessions-step.mjs`, and delete the retired
  `memory/last-session.md` while it carries the generated-continuity block), and
  `knowledge-duplicate-sections` (remove from compiled notes in `knowledge/concepts/` the body lines
  that repeat the runtime title heading and a model-written source-digest section directly before the
  runtime footer, rendered through `scripts/lib/knowledge-duplicates-step.mjs`; notes the runtime cannot
  parse are never touched), and `identity-markers` (no properties; move the generated marker lines
  of the legacy family of the pre-1.0 identity, the seeded `.gitignore` state comment, and the
  processed-daily ledger `$schema` to the `firstbrain` identity at equal length, rendered through
  `scripts/lib/identity-markers-step.mjs` and re-checked byte by byte by the engine; any malformed
  marker-like line refuses the whole step). Re-running a step changes nothing.
- Every step declares `writes`: the exact paths or segment globs (`*` and `?` never cross `/`) it may
  write. Each operation target must be listed there, and every matched file must stay inside it.
  Package-managed paths, `.git`, `workspace/`, `.obsidian/`, `.brain/runtime/` (including state),
  `.brain/managed/`, `.firstbrain-version`, and the legacy version marker are always forbidden, and
  so is runtime-owned data:
  `memory/processed-daily.json`, `memory/recent-sessions.md`, `memory/threads.md`,
  `memory/daily/`, `knowledge/`, and the retired `memory/last-session.md`. Only
  `memory-recent-sessions` may name its two fixed continuity paths, only
  `knowledge-duplicate-sections` may name `knowledge/concepts/*.md`, and only `identity-markers` may
  name its six fixed targets (`memory/daily/*.md`, `memory/threads.md`, `memory/recent-sessions.md`,
  `memory/processed-daily.json`, `people/*.md`, and `.gitignore`).
- A step may create or delete files (`memory-recent-sessions`). Both routes journal such a file with
  a verified backup (a created file has none) and reverse it on rollback; the Full route also commits
  it in Finalize (since 1.0.0; the 0.4.x updaters refused it).
- Never edit a step after it was applied; add a new id. Fast refuses a recorded step whose
  `step.json` bytes changed. The two 2026-10-25 steps keep the legacy package id of the pre-1.0
  identity byte for byte (their spec hashes are recorded in installed vaults); the engine accepts that
  legacy package only for those two frozen ids, and every other step declares
  `"package": "firstbrain"`.

## Fast route

Plan evaluates every declared step against the current vault bytes without writing and lists each
file it would change. Apply backs up every touched file to the external transaction root before
writing, records the step ids and `step.json` SHA-256 in the overlay ledger, and Rollback restores the
exact prior bytes. Steps already recorded by an earlier layer are skipped; steps that would change
nothing are not recorded. The configuration that results must satisfy the source configuration
contract, otherwise Plan and Apply refuse. Apply and Rollback hold the runtime write locks, so Brain
automation cannot write the same files concurrently. A data-step file edited after Apply never blocks
Rollback: it is kept as edited, a copy of it is saved beside the layer's backups, and Rollback prints
the pre-step backup path for a manual restore.

A Full release must declare in its migration `dataSteps` every step an active overlay ledger records
(with identical spec bytes); otherwise the updater refuses instead of discarding the record.

## Full route

A migration may list step ids in `migration.json` `dataSteps`. The updater runs them idempotently
during Apply (journaled with verified backups, reverted by rollback, and staged by Finalize), so a
step that a Fast overlay already applied is a no-op. A file a step creates (`data-create`) or deletes
(`data-delete`) is journaled the same way; a created file that the user-owned `.gitignore` ignores is
refused before mutation because Finalize could not commit it. The 0.4.2-to-1.0.0 migration declares
both reviewed steps (`2026-10-25-recent-sessions` and `2026-10-25-knowledge-duplicate-sections`) and
then the identity step `2026-12-10-firstbrain-identity`, which the updater accepts as the only step
that may change `.gitignore` and `memory/processed-daily.json`. For `json-add-property` on `.brain/config.json`
the updater checks the predecessor contract without the step's property, keeps an existing value,
and requires the target contract to accept the property; a release that absorbs such a step must
extend its configuration contract accordingly.
