# Data step 2026-10-25-recent-sessions

The runtime stopped writing `memory/last-session.md` (the latest idle job's summaries plus a full
copy of the thread list) and now writes `memory/recent-sessions.md`, derived from the validated
entries in `memory/daily/` in the same transaction that persists them. Session continuity injection
reads the new file. Existing installations need the new file before the next summary is persisted,
and the old file is no longer maintained.

`writes` lists exactly `memory/recent-sessions.md` and `memory/last-session.md`. Both are
automation-owned, so only the dedicated `memory-recent-sessions` operation may name them; generic
operations still refuse both.

The operation:

- creates `memory/recent-sessions.md` when it is absent, with the bytes this package's runtime
  renders for the current daily files (`scripts/lib/recent-sessions-step.mjs`, a read-only Node
  renderer);
- deletes `memory/last-session.md` when it contains the complete generated-continuity
  start and end markers. A copy without them is left in place, the Plan prints a note, and Doctor
  warns that the file is retired.

It is idempotent: once the new file exists and the old file is gone (or kept without markers), it
changes nothing. Both changes are Plan-listed, backed up externally before Apply, and restored by
Rollback (a `recent-sessions.md` that the runtime rewrote after Apply is kept and reported, like
every data file edited after Apply). Creating or deleting files is supported only by the Fast route:
a Full migration that declares this step fails closed while it still has work, and is a no-op on a
vault where Fast already applied it. `tests/node/local-update.test.mjs` covers Plan, Apply,
the marker guard, idempotency, and Rollback.
