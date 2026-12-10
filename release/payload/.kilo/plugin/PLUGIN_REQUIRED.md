# Production Plugin Slot

The release builder must copy the reviewed dependency-free source beside this file as
`firstbrain.mjs`. The adjacent `firstbrain.js` is the Kilo 7.8.1 auto-load entry and re-exports the
implementation. Source payloads intentionally omit only the generated `.mjs` copy. Install
verification fails without either file.
