# Data step 2026-10-25-knowledge-duplicate-sections

The compile model often started an article body with the article title as a `#` heading, and some
bodies ended with their own `## Source digests` list. The runtime writes both itself (the title heading
after the frontmatter and the provenance footer at the end), so many existing notes show the title twice
and some show two source-digest sections. The runtime now strips both from every persisted upsert
(`normalizeCompiledKnowledgeBody` in `knowledge-store.mjs`); this step cleans the notes written before.

`writes` lists exactly `knowledge/concepts/*.md`. Compiled knowledge is automation-owned, so only the
dedicated `knowledge-duplicate-sections` operation may name it; generic operations still refuse every
`knowledge/` path.

For each note in `knowledge/concepts/` that passes `inspectCompiledKnowledge` (any other file, including
one with a byte order mark or malformed ownership metadata, is never touched), the operation removes:

- body lines right after the runtime title heading that repeat the same title (compared trimmed,
  whitespace-collapsed, and case-insensitively), with the blank lines that follow them;
- a `## Source digests` section that sits directly before the runtime provenance footer and holds only
  digest list items (`` - `<64 hex>` ``) and blank lines, keeping the runtime footer and exactly one blank
  line before it.

Every other byte, line endings included, is kept, and a removal that would leave the body empty is not
made. The new bytes are rendered by this package's runtime (`scripts/lib/knowledge-duplicates-step.mjs`,
a read-only Node renderer that reports each note's current SHA-256, which the engine checks against the
bytes it backs up). Titles, slugs, frontmatter, and source digests do not change, so `knowledge/index.md`
links stay canonical and the index is not written.

It is idempotent: once no note repeats its title heading or carries such a section, it changes nothing.
It only changes existing files, so a Full migration may also declare it. Every changed note is
Plan-listed, backed up externally before Apply, and restored by Rollback (a note that a compile rewrote
after Apply is kept and reported, like every data file edited after Apply). Apply holds the runtime write
locks, so no compile or knowledge review runs meanwhile. `tests/node/knowledge-review.test.mjs` covers the
renderer and the transformation; `tests/node/local-update.test.mjs` covers Plan, Apply,
idempotency, an unparseable note, and Rollback.
