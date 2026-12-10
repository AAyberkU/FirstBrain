# FirstBrain Contributor Instructions

Rules for coding agents and contributors working on this repository. `CONTRIBUTING.md` has the full
guide.

- Write documentation, comments, and messages in English.
- Use Node.js built-in modules only (no npm dependencies); every script is an ES module (`.mjs`).
- Run `node tests/run-all.mjs` (the full gate) before proposing a change; add or update tests with
  every behavior change.
- Never run the installer, updater, Fast route, doctor, or checkpoint against a real vault while
  developing; tests and experiments use temporary vaults only.
- Keep the release payload (`release/payload/`) generic: no personal data, local paths, or
  credentials in templates, fixtures, or documentation.
- See `CONTRIBUTING.md` for the update routes, data steps, migrations, and the review checklist.
