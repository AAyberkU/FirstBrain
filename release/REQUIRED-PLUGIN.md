# Production Kilo Plugin

The reviewed production source is `src/firstbrain.mjs`. It targets the Kilo 7.8.1 plugin
and SDK contract and contains no third-party dependency.

The final build must supply one dependency-free ECMAScript module to:

`release/payload/.kilo/plugin/firstbrain.mjs`

The release builder uses the reviewed source by default, or accepts a separately reviewed override
through `--plugin-path`. It copies the selected source to the reserved location and records its SHA-256
in `release/manifest.json`. The adjacent `.js` file is only the Kilo 7.8.1 auto-load entry and
re-exports this hashed `.mjs` implementation.

The installer and updater verify both presence and digest in Plan, Apply, Verify, and Finalize.
Missing means the release is incomplete and installation or upgrade must stop before mutation.
