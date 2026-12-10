---
name: brain-status
description: Summarize where the user's work stands (active work, recent threads, blockers, next steps) from bounded Brain context. Use for brain status, what is open, or what to do next.
---
Goal: a short, current answer about where the user's work stands, built from bounded context.

- Start from the FirstBrain continuity already injected into this session (recent sessions and the
  most recently touched active threads). If it is absent, read `memory/recent-sessions.md`, a short
  generated list of the latest sessions with links to their daily files.
- `memory/threads.md` and the files in `memory/daily/` are large generated files: never read them
  whole. Search them for a thread ID, prefix, or topic when the user asks about something specific
  or dormant.
- Open a `projects/`, `goals/`, or `decisions/` note only when the answer needs it.
- Do not modify files, and leave out private context unrelated to the request. Shape the answer to
  the question rather than to fixed sections.
