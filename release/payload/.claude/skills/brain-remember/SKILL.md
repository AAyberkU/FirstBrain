---
name: brain-remember
description: Persist explicit durable facts or rules directly
argument-hint: "<fact, rule, or decision>"
disable-model-invocation: true
---
Persist the user's explicit durable information from `$ARGUMENTS` directly, following the memory
routing in `AGENTS.md`: user facts in `memory/profile.md`, corrections and interaction rules in
`memory/rules.md` (replace a superseded rule instead of appending), and project, person, goal, area,
or decision information in its domain note.

Limits: no uncertain inference stated as fact, no raw messages, no duplicate statements, and no
credential outside the secrets rule in `AGENTS.md`. Never copy personal or machine-local content into
a repository under `workspace/`; record a repository fact in its project note instead.

Done: report the exact relative files changed.
