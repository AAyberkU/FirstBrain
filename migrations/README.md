# Migration Registry

`index.json` is the only supported source-version routing table. It lists two reviewed edges:
`1.0.0` to `1.1.0`, the edge of version 1.1.0, and the frozen `0.4.2` to `1.0.0` edge of the 1.0.0
release, kept unchanged for reference and for the tests that pin it. The updater of a release uses
exactly the one reviewed edge whose `to` is its version; there is no multi-hop run, so an older vault
upgrades release by release (a 0.4.2 vault with the 1.0.0 release's updater first). Edges of the
releases before 0.4.2 belong to those releases and are not part of this source tree.

Since 0.4.2 a versioned release is optional: the Fast route (`scripts/local-update.mjs`) delivers
every package change, and a release with a migration edge is cut only when the maintainer decides one
is needed. A release then absorbs whatever Fast overlay is active on the predecessor installation.

Each release adds one reviewed migration directory per direct edge, for example:

`migrations/1.0.0-to-1.1.0/`

Each edge must declare its source and target versions, paths that may be replaced, paths that may be
created, paths that may be removed, verification gates, and rollback expectations. Managed files may
be replaced only when their current hash matches the installed managed manifest, or exactly the
record of an intact DEV overlay ledger bound to that manifest. User data folders are never managed
migration paths. Every replaced or removed file must be copied to the external transaction backup
before mutation. The installed predecessor manifest is authoritative for bytes only after its
identity, exact reviewed path set, sizes, and all current file hashes pass. Its hashes may differ from
the immutable predecessor release, which permits reviewed local hotfixes without permitting a dirty
managed file or an unreviewed path. The updater writes the target installed manifest and Git upgrade
commit only in Finalize, and writes the new version marker as the last target operation.

`identity` (optional) names the predecessor identity of an edge whose predecessor carries a different
package identity. It exists for the 0.4.2-to-1.0.0 edge, whose predecessor carries the pre-1.0
identity: `fromPackage` (the legacy package id), `fromVersionMarker` (the legacy marker file), and
`toVersionMarker` (`.firstbrain-version`); the updater accepts only those exact values. The
predecessor installed manifest, an absorbed overlay ledger, and the predecessor Git base are then
accepted under the legacy identity only on the predecessor side of the edge; Finalize commits the new
marker, deletes the old one in the same commit, writes the new marker last, and removes the legacy
working-tree marker as a post-commit cleanup that recovery completes. Without `identity` (every later
edge), the predecessor package is `firstbrain` and the marker is `.firstbrain-version`; such an edge
may not declare the identity data step.

`addManagedPaths` (optional) lists create-only managed paths. Each destination must be absent,
untracked, and not ignored by the user-owned `.gitignore` before Apply; an existing file fails closed
and is never overwritten, except a path that an intact absorbed overlay already added, which is
replaced from its backed-up overlay bytes. Rollback deletes only created files whose bytes still
equal the release hash and only journaled directories that are empty.

`removeManagedPaths` (required, possibly empty) lists predecessor managed paths the target release no
longer ships. Each must be package-managed, appear in neither `replaceManagedPaths` nor
`addManagedPaths`, and appear only once; the version marker (current or legacy), the installed
manifest, `.brain/runtime/VERSION`, and runtime state can never be removed. Apply backs up the current
bytes (the overlaid bytes when an absorbed overlay replaced the path), deletes the file, and removes
directories it left empty after journaling them (`removedDirectories`; top-level folders and the
runtime and managed roots are kept). Rollback recreates each file byte-for-byte and every journaled
directory; Verify proves each path stays absent; Finalize stages the deletion when Git tracks the
path. A path an absorbed overlay already removed needs no backup, and Finalize stages its uncommitted
deletion too.

The installed predecessor manifest must equal `replaceManagedPaths` plus `removeManagedPaths`, and
the target release managed set must equal `replaceManagedPaths` plus `addManagedPaths`.

`devOverlay` records the policy for a Fast overlay on the predecessor: an active, intact ledger of an
accepted schema is absorbed (backups capture the overlaid bytes, Apply retires the ledger as a
journaled mutation, a rollback restores it, and Finalize leaves official bytes), and a pending or
interrupted overlay transaction blocks every mode until it is recovered. Overlay-removed paths of the
target release are recreated create-only; overlay-added paths outside the target release are backed
up and removed.

`dataSteps` (optional) lists reviewed ids from `data-steps/index.json`. Apply runs them idempotently
through the same engine as the Fast route, journals each changed, created, or deleted file (with a
verified backup of prior bytes), rollback restores it, and Finalize stages it. A step that a Fast
overlay already applied is a no-op. See `data-steps/README.md`.

The `mutableConfig` contract has four reviewed variants: version-only (`onlyChangedProperty`, the
default for an edge between 1.x releases), version-and-defaults (`addedWhenAbsent`, used by the
0.4.2-to-1.0.0 edge), exact model replacement, and additive (`changedProperties`, `addedProperties`,
`addedValuesSource`, which copies each added top-level property from the hash-verified release
payload configuration and inserts it after `models`). Every variant preserves every other property
value. Properties added to `.brain/config.json` by a declared data step are checked without the
property against the predecessor contract and are kept when already present.

The 1.1.0 edge is version-only: it promotes `brainVersion`, preserves every other property (the
optional `language`, `git.backup`, `secrets`, `maintenance`, `search`, `review`, and `keepWarm`
blocks included), and turns no feature on. It replaces the 49 managed paths of 1.0.0, creates 4
(`.brain/runtime/claude/usage.mjs`, `token-report.mjs`, and `keepwarm.mjs`, and
`.claude/skills/brain-keepwarm/SKILL.md`), removes none, and runs no data step;
`migrations/1.0.0-to-1.1.0/MIGRATION.md` owns the details.

The 1.0.0 edge promotes `brainVersion` and adds `"language": "Turkish"` when no `language` key exists
(0.4.2 vaults were instructed to reply in Turkish); `MIGRATION.md` of the edge owns the exact rule.

Unsupported jumps fail closed; operators must not invent an intermediate migration.

The 0.4.2-to-1.0.0 edge also moves a vault from the pre-1.0 identity to the `firstbrain` identity. It
replaces the 36 kept managed paths of 0.4.2, creates 13 (the thread and knowledge review tools, the
Node doctor and checkpoint, the runtime identity module `.brain/runtime/lib/identity.mjs`, and
`.kilo/plugin/firstbrain.{mjs,js}`), removes 6 (the four PowerShell doctor and checkpoint files and
the two Kilo plugin files under their pre-1.0 names), declares both reviewed data steps followed by
the identity step, promotes `brainVersion` and adds an absent `language`, preserves the complete
`harnesses` block, the optional `git.backup` and `secrets` blocks, and every model value, keeps the
processed-daily ledger's pairs while moving its `$schema` to the current identity, moves the root
version marker to `.firstbrain-version`, and absorbs an intact 0.4.2 overlay. Its Kilo gate applies
when Kilo is enabled and its Claude Code CLI probe is warning-only.

The generic machinery of every later edge (replacements, create-only additions, removals, data
steps, overlay absorption, faults at every Apply mutation and Finalize boundary, recovery, and
rollback) is tested without any archived release on a synthetic next release that the tests build
from this source (`tests/node/helpers/next-release.mjs`).
