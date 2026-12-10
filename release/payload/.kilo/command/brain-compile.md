---
description: "Compile pending validated daily summaries without a checkpoint"
---
The FirstBrain plugin intercepts this command and compiles through its validated runtime. Do not
read or edit memory or knowledge files and do not call a model from this command body. It never
creates a Git checkpoint (`/brain-checkpoint` is separate).

Report the plugin's result line verbatim: `executed` means knowledge was persisted, `no-op` means
nothing validated was pending, and `failed` names the failure. If no result line appears, the plugin
is not ready; suggest `/brain-doctor`.
