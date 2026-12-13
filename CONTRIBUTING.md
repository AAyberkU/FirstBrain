# Contributing to FirstBrain

Thanks for your interest. Bug reports, focused fixes, and test improvements are welcome. For a larger
change (a new harness, a new vault contract, an installer or updater behavior), please open an issue
first so the design can be discussed before code is written.

## Development setup

- Node.js 20.11 or later and Git on `PATH`. Windows, macOS, and Linux are all supported.
- There are no npm dependencies and nothing to install: clone the repository and run the scripts with
  `node`. `package.json` exists only for metadata and the `npm test` shortcuts.
- Never point a development command at a real vault. The tests build every vault, release, and
  transaction root under the system temporary directory. Set `FIRSTBRAIN_TEST_PASS_ROOT` to a scratch
  directory if you do not want pass records under your local application data folder.

## Running the test gate

```sh
node tests/run-all.mjs --gate quick   # npm test
node tests/run-all.mjs --gate full    # npm run test:full
```

`tests/run-all.mjs` checks the syntax of every module, runs the Node.js runtime tests, then runs the
checkpoint, Fast route, installer and updater, and lifecycle groups as parallel processes, each with
its own temporary root. **Full** runs every group and is what CI runs on all three operating systems.
**Quick** always runs the parse, runtime, checkpoint, and Fast route groups and adds the slower groups
only when files changed since the last Full pass need them. A passing run records a pass bound to the
SHA-256 digest of the exact source tree; any edit afterwards needs a new run.

Release archives (`releases/<version>`) are kept only on the maintainer's disk and are not part of
the public repository. The installer, updater, and lifecycle tests do not need them: they build the
current source as the predecessor, install it with its own installer, and upgrade it to a synthetic
next release built from a temporary copy of the source, so a public clone runs every fault loop.
Only the tests of the one-time 0.4.2 -> 1.0.0 upgrade (`tests/node/upgrade-*.test.mjs` and three
tests that replay or compare an archived release) need `releases/0.4.1`, `releases/0.4.2`, and
`releases/1.0.0` (whose updater runs that edge); without them they skip, and the gate prints one
note saying so. `FIRSTBRAIN_REQUIRE_RELEASE_ARCHIVES=1` turns a missing archive into a failure.

Upgrades from the releases published on GitHub are checked separately by
`node tests/published-upgrade.mjs --published AAyberkU/FirstBrain` (needs the `gh` CLI), which the
`published-upgrade.yml` workflow runs on all three operating systems: it installs each published
release asset with its own installer and upgrades it with this source's Fast route and Full updater
(see `docs/RELEASE.md`).

## Update routes

**Fast (DEV overlay).** `scripts/local-update.mjs` is the default route for every package change. It
adds, replaces, or removes package-managed paths in an installed vault and runs declared, idempotent
data steps (`data-steps/`) for changes to existing vault data, without changing the official version,
the installed manifest, or Git history. Apply refuses unless `tests/run-all.mjs` recorded a pass for
the exact source tree, journals every write, and can roll back each layer to its exact prior bytes. A
data step is never edited after it was applied anywhere; add a new id instead.

**Full (versioned release).** A release bumps the version, adds one reviewed migration edge under
`migrations/<from>-to-<to>/`, builds an immutable artifact with `scripts/build-release.mjs`, and
upgrades vaults with that release's `scripts/update.mjs` in Plan, Apply, Verify, and Finalize stages
with crash recovery and byte-exact rollback. Releases are cut deliberately and rarely; between releases
the source keeps declaring the installed version, and Fast refuses a mismatch.

## Coding conventions

- **Node.js built-ins only.** No npm packages, no build step, no PowerShell, Bash, or Python in the
  shipped code.
- **ES modules** (`.mjs`) everywhere.
- **No `import.meta.filename` or `import.meta.dirname` in shipped scripts.** They do not exist before
  Node.js 20.11, so an entry point that used them would crash before its own version check could
  print a clear error. Derive paths from `import.meta.url` instead (tests may use `import.meta.dirname`).
- **Tests never use `fs.cpSync`**: it garbles non-ASCII names on Windows. Use the `copyTree` helper in
  `tests/node/helpers/vault-fixture.mjs`.
- **Writes are atomic and policy-checked.** Vault writes go through the runtime's atomic-write, lock,
  and path-policy helpers; do not write vault files directly.
- **Tests run on every operating system** with Node test doubles for the Claude Code and Kilo CLIs;
  guard a platform-specific case with a `skip` reason instead of letting it fail elsewhere.
- **Documentation is written in English.** Update the documentation, schemas, and tests in the same
  change as the behavior they describe.

## Pull requests

- Keep each pull request to one topic, and include tests for new behavior and for every bug fix.
- Run `node tests/run-all.mjs --gate full` before opening it and mention anything it skipped.
- Never include personal vault content, session transcripts, credentials, or machine-specific paths in
  code, fixtures, or commit messages.

By contributing you agree that your contribution is licensed under the MIT License of this repository.
