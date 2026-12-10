---
name: brain-capture
description: Capture an unstructured note into the brain inbox
argument-hint: "<note text>"
disable-model-invocation: true
---
Capture the following text as a new Markdown note under `inbox/`: `$ARGUMENTS`.

Use a filesystem-safe descriptive filename prefixed with the local date. Use the Note template,
preserve the user's meaning, add only clearly applicable links, and do not invent facts. Never put a
raw chat transcript or a credential value in the note. When `.brain/config.json` sets `secrets.mode`
to `vault`, store a credential in `secrets/<service>.md` as `AGENTS.md` describes and put only a
reference such as `GitHub token → secrets/github.md` in the note. Report the created relative path.
