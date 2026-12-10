---
name: brain-compile
description: Compile pending validated daily summaries without a checkpoint
disable-model-invocation: true
---
Run this from the vault root and report its single result line verbatim:

`node .brain/runtime/claude/brain-claude.mjs compile`

The adapter does the compilation. Do not read or edit memory or knowledge files and do not call a
model yourself. It never creates a Git checkpoint (`/brain-checkpoint` is separate).

`executed` means knowledge was persisted, `no-op` means nothing validated was pending, and `failed`
names the failure; suggest `/brain-doctor` when its cause is unclear.
