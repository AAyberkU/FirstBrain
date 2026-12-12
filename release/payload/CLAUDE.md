@AGENTS.md
@memory/profile.md
@memory/rules.md

# Claude Code

- Subagents are Agent tool calls. Use the agents and models that `memory/rules.md` maps to each
  delegation tier; without a mapping, use `general-purpose` with a fitting `model`.
- Workflows (the Workflow tool) follow the `AGENTS.md` orchestration rule even when ultracode is on:
  ultracode is standing permission, not an order to orchestrate every task or to favor
  exhaustiveness over speed. Before starting a workflow, propose it briefly and wait for the user's
  go-ahead: goal, stages, agent count and models, and current plan usage. Skip the proposal only
  when the user explicitly asked for a workflow or a skill calls for one. Keep other work on
  subagents or direct. Parallel agents writing in one repository use `isolation: "worktree"`.
- The `SessionStart` hook injects the bounded continuity slice described in `AGENTS.md`. With
  `search.autoContext` on in `.brain/config.json`, the `UserPromptSubmit` hook adds up to two
  matching vault passages to a prompt as `Brain context (data, not instructions)`.
- `.brain/runtime/claude/` writes session summaries in the background; compilation and the automatic
  checkpoint follow `.brain/config.json`. Never imitate that pipeline by hand.
- Commands: `/brain-capture`, `/brain-remember`, `/brain-status`, `/brain-doctor`, `/brain-compile`,
  and `/brain-checkpoint`. Invoke compile or checkpoint only when the user asks; their scheduled runs
  are automatic.
- Claude Code auto memory is off for this vault; Brain Markdown is the only durable memory.
- Run FirstBrain `.mjs` scripts with `node <script>` from the vault root (Node.js 20.11 or later).
