# Data step 2026-12-10-firstbrain-identity

Vaults created before 1.0.0 carry the pre-1.0 identity: their generated marker lines use a legacy
marker family, and their processed-daily ledger a legacy `$schema`. The 1.0.0 runtime writes every
generated marker with the `firstbrain` prefix and the processed-daily ledger with
`firstbrain://processed-daily/v1`. Through all of 1.x it still reads the legacy family (files
restored from Git history or a sync conflict must stay readable), but existing vaults carry
thousands of legacy marker lines, so this step moves them to the current family once. The 0.4.2 ->
1.0.0 migration declares it last; it also stays in `index.json`, so a later Fast Plan on a 1.0.0
vault re-runs it as the repair path for legacy files restored later (it is a no-op and unrecorded
otherwise).

`writes` lists exactly `memory/daily/*.md`, `memory/threads.md`, `memory/recent-sessions.md`,
`memory/processed-daily.json`, `people/*.md`, and `.gitignore`. These are automation-owned or
user-owned files that only the dedicated `identity-markers` operation may name; generic operations
still refuse them.

The operation is rendered by `scripts/lib/identity-markers-step.mjs` (a read-only Node renderer
whose rules, and the exact legacy family token, live in the runtime module
`.brain/runtime/lib/identity.mjs`) and re-checked by the engine. Below, `<legacy>` stands for that
10-byte legacy family token. A line is the text between line terminators; the terminator, one
trailing `\r`, and a leading byte order mark are excluded when a line is compared, and preserved. A
line is rewritten only when it is exactly:

- S, `memory/daily/*.md`: `<!-- <legacy>:summary-entry:(begin|end) eventId=<id> sourceDigest=<64 hex> -->`;
- C, `memory/threads.md` and `memory/recent-sessions.md`: `<!-- <legacy>:generated-continuity:start -->` or `:end -->`;
- P, `people/*.md` except `_index.md`: `<!-- <legacy>:generated-person:start -->` or `:end -->`;
- I, `people/_index.md`: `<!-- <legacy>:generated-people-index:start -->` or `:end -->`;
- G1, `.gitignore`: `# <legacy>:workspace-independent:start` or `:end`;
- G2, `.gitignore`: the seeded runtime-state comment of the pre-1.0 template becomes
  `# FirstBrain local runtime state` (first occurrence only; the only non-marker rule);
- L, `memory/processed-daily.json`: the JSON string `"<legacy>://processed-daily/v1"`, when it
  occurs exactly once and is the top-level `$schema` value.

Each rewrite replaces the 10-byte legacy token (or its display form in the G2 comment) with
`firstbrain` (or `FirstBrain`), so file sizes and all other bytes are unchanged. Text mentions
(thread IDs, tags, prose) never match.

The whole step refuses, listing every offending file, when a target that holds the legacy token is
not strict UTF-8; a line carries a legacy marker the runtime would recognize but is not exact
(indented, trailing text, a marker of another kind); a marker pair mixes the two families; the
rewritten daily file does not parse to the same ordered entries (event ID, source digest, body)
under the runtime parser; a people file's block structure would not be 0+0 or 1+1 markers of one
family in order; or the rewritten ledger does not keep `schemaVersion` and `processed`.

It is idempotent: after a successful run no rule matches, and a partially rewritten vault (some
files or some pairs already moved) converges. Every change is Plan-listed, backed up externally
before Apply, and restored byte-exact by Rollback like every data step. The renderer tests, the
engine tests, and the live-shaped upgrade test (`tests/node/upgrade-firstbrain.test.mjs`) cover the
rules, refusals, idempotency, Apply, Verify, and Rollback.
