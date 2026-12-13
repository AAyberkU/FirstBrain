---
name: brain-keepwarm
description: Optional keep-warm mode for this session. Keeps the main conversation's 1-hour prompt cache warm while the session sits idle (for example while background agents run for a long time) by waking Claude with a tiny ping a few minutes before the cache would expire; Claude answers "." and the cache lifetime restarts. Off until turned on. Use when the user says "keep the cache warm", "keep-warm on", "keep-warm off", "keep-warm status", or asks to change its limits (max hours, weekly limit).
hooks:
  Stop:
    - hooks:
        - type: command
          command: 'node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/keepwarm.mjs" hook'
          asyncRewake: true
          timeout: 90000
          rewakeMessage: "[keep-warm]"
          rewakeSummary: "keep-warm ping"
  SessionEnd:
    - hooks:
        - type: command
          command: 'node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/keepwarm.mjs" hook'
          timeout: 10
---

# Keep-warm (keep the prompt cache warm)

The ping timer is the Stop hook in this skill's frontmatter: Claude Code registered it when this skill
loaded, and it restarts by itself at the end of every turn. Never start `keepwarm.mjs hook` yourself and
never "re-arm" anything after a ping. Keep-warm is off until the user turns it on; never turn it on
unasked.

## Commands

Work from the vault root (the folder with `AGENTS.md` and `.brain/config.json`). Run the matching
command with the Bash tool (Node.js 20.11 or later), then answer the user in one short line:

- Turn on: ``node .brain/runtime/claude/keepwarm.mjs on``
- Turn off: ``node .brain/runtime/claude/keepwarm.mjs off``
- Status: ``node .brain/runtime/claude/keepwarm.mjs status`` (add `--json` for every field)

The mode is per session. After `/clear`, `/resume`, or `claude --resume` the hook is no longer
registered: load this skill again and turn it back on if the user wants it.

Cost, if the user asks: each ping is one small request that re-reads the cached conversation at the
cache-read price. It saves money only when the session would otherwise sit idle past the one-hour
cache lifetime and then continue; a session that will not continue gains nothing.

## When a ping wakes you

A message `[keep-warm] ping` comes from the hook, not from the user. Reply with exactly `.` and nothing
else: no tools, no thinking, no summary. That request already re-read the conversation from the cache,
which is the whole point; every extra token is re-read by every later request. If a real task of yours
is mid-flight, ignore the ping and carry on.

A message `[keep-warm] stopped: <reason>` means keep-warm turned itself off. Tell the user in one short
line and do not turn it back on unless asked.

## Limits

The optional `keepWarm` block of `.brain/config.json` is re-read on every tick, so edits apply at once.
Change it only when the user asks (for example "stop after 8 hours", "stop at 90% weekly usage"), and
keep the file valid JSON:

- `maxHours`: turn off this many hours after turning on. `null` = no limit (default).
- `weeklyLimitPercent`: turn off instead of pinging when the weekly plan usage is at or above this
  percent, read with `node .brain/runtime/claude/brain-claude.mjs usage --json`. `null` = off
  (default). An unreadable reading never blocks a ping: the brake is then simply not applied.
- `wakeBeforeExpiryMinutes`: ping this many minutes before the cache expires (default 5, 1-30).
- `pollSeconds`: how often the timer checks the transcript (default 30, 5-300).

## Safety stops (always on)

Keep-warm turns itself off with a `stopped` notice when the cache lifetime is 5 minutes (pings would
not help), when a ping did not read the conversation from the cache, when `maxHours` is reached, when
the weekly brake fires, or at the end of the session. It never pings while a tool runs or a reply is
being generated, and it never pings a cache that has already expired (for example after the computer
slept).
