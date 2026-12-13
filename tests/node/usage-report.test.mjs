// Token attribution report (claude/token-report.mjs, `brain-claude.mjs usage report`): parity with the
// reference Python attribution.py over synthetic transcripts (helpers/token-report-fixture.mjs), the
// Python-compatible rounding, the day window, privacy, and the CLI. The EXPECTED_* objects are the
// output of `attribution.py --json --root <fixture> ...` captured once (projects_root and to_day
// replaced); the tests do not need Python.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { buildTokenReport, formatTokenReport, parseTokenReportArguments, pyRound } from '../../release/payload/.brain/runtime/claude/token-report.mjs';
import { writeTokenReportFixture } from './helpers/token-report-fixture.mjs';
import { cleanEnv, removeDirectory, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

const BRAIN_CLAUDE = path.join(SOURCE_ROOT, 'release', 'payload', '.brain', 'runtime', 'claude', 'brain-claude.mjs');

let scratch;
let root;
before(() => {
  scratch = tempDirectory('firstbrain-token-report-');
  root = writeTokenReportFixture(path.join(scratch, 'projects'));
});
after(() => removeDirectory(scratch));

function normalized(report) {
  return { ...report, scope: { ...report.scope, projects_root: '<root>', to_day: '<today>' } };
}

const EXPECTED_ALL = {
  scope: {"projects_root": "<root>", "days": 0, "from_day": null, "to_day": "<today>", "project_filter": null, "session_filter": null, "transcripts_read": 6, "responses_raw": 12, "responses_counted": 11, "chars_per_token_estimate": 4.0, "labels": "token counts are measured (API usage); *_est values are chars / 4"},
  totals: {"input": 976, "output": 411, "cache_write_5m": 2785, "cache_write_1h": 660, "cache_read": 16400, "requests": 11, "fresh": 4832},
  cache: {"read_per_write": 4.76, "write_1h_share": 0.192, "read_share_of_input": 0.788},
  by_day: [
    {"input": 71, "output": 359, "cache_write_5m": 785, "cache_write_1h": 660, "cache_read": 14400, "requests": 9, "fresh": 1875, "day": "2026-03-02"},
    {"input": 905, "output": 52, "cache_write_5m": 2000, "cache_write_1h": 0, "cache_read": 2000, "requests": 2, "fresh": 2957, "day": "2026-03-03"},
  ],
  by_model: [
    {"input": 929, "output": 76, "cache_write_5m": 2240, "cache_write_1h": 0, "cache_read": 2000, "requests": 4, "fresh": 3245, "model": "claude-haiku-test"},
    {"input": 24, "output": 210, "cache_write_5m": 240, "cache_write_1h": 660, "cache_read": 10000, "requests": 4, "fresh": 1134, "model": "claude-opus-test"},
    {"input": 23, "output": 125, "cache_write_5m": 305, "cache_write_1h": 0, "cache_read": 4400, "requests": 3, "fresh": 453, "model": "claude-sonnet-test"},
  ],
  by_project: [
    {"input": 905, "output": 52, "cache_write_5m": 2000, "cache_write_1h": 0, "cache_read": 2000, "requests": 2, "fresh": 2957, "project": "-work-beta"},
    {"input": 71, "output": 359, "cache_write_5m": 785, "cache_write_1h": 660, "cache_read": 14400, "requests": 9, "fresh": 1875, "project": "-work-alpha"},
  ],
  main_vs_subagent: [
    {"input": 931, "output": 292, "cache_write_5m": 2245, "cache_write_1h": 660, "cache_read": 15500, "requests": 7, "fresh": 4128, "role": "main session"},
    {"input": 45, "output": 119, "cache_write_5m": 540, "cache_write_1h": 0, "cache_read": 900, "requests": 4, "fresh": 704, "role": "subagent"},
  ],
  by_agent: [
    {"input": 21, "output": 95, "cache_write_5m": 300, "cache_write_1h": 0, "cache_read": 900, "requests": 2, "fresh": 416, "agent_type": "general-purpose", "model": "claude-sonnet-test"},
    {"input": 15, "output": 15, "cache_write_5m": 150, "cache_write_1h": 0, "cache_read": 0, "requests": 1, "fresh": 180, "agent_type": "reviewer (workflow)", "model": "claude-haiku-test"},
    {"input": 9, "output": 9, "cache_write_5m": 90, "cache_write_1h": 0, "cache_read": 0, "requests": 1, "fresh": 108, "agent_type": "unknown", "model": "claude-haiku-test"},
  ],
  agent_transcripts: 3,
  top_sessions: [
    {"session": "cccc3333-0000-4000-8000-000000000003", "project": "-work-beta", "first": "2026-03-03T11:30:05.000Z", "last": "2026-03-03T11:30:09.000Z", "fresh": 2957, "main_fresh": 2957, "subagent_fresh": 0, "cache_read": 2000, "requests": 2, "subagents": 0, "models": ["claude-haiku-test"]},
    {"session": "aaaa1111-0000-4000-8000-000000000001", "project": "-work-alpha", "first": "2026-03-02T11:00:05.000Z", "last": "2026-03-02T11:03:20.000Z", "fresh": 1311, "main_fresh": 607, "subagent_fresh": 704, "cache_read": 10400, "requests": 8, "subagents": 3, "models": ["claude-haiku-test", "claude-opus-test", "claude-sonnet-test"]},
    {"session": "bbbb2222-0000-4000-8000-000000000002", "project": "-work-alpha", "first": "2026-03-02T12:00:20.000Z", "last": "2026-03-02T12:00:20.000Z", "fresh": 564, "main_fresh": 564, "subagent_fresh": 0, "cache_read": 4000, "requests": 1, "subagents": 0, "models": ["claude-opus-test"]},
  ],
  top_turns: [
    {"session": "cccc3333-0000-4000-8000-000000000003", "turn": 1, "project": "-work-beta", "start": "2026-03-03T11:30:05.000Z", "fresh": 2957, "main_fresh": 2957, "subagent_fresh": 0, "cache_read": 2000, "requests": 2, "models": ["claude-haiku-test"]},
    {"session": "aaaa1111-0000-4000-8000-000000000001", "turn": 1, "project": "-work-alpha", "start": "2026-03-02T11:00:05.000Z", "fresh": 959, "main_fresh": 543, "subagent_fresh": 416, "cache_read": 3900, "requests": 4, "models": ["claude-opus-test", "claude-sonnet-test"]},
    {"session": "bbbb2222-0000-4000-8000-000000000002", "turn": 1, "project": "-work-alpha", "start": "2026-03-02T12:00:20.000Z", "fresh": 564, "main_fresh": 564, "subagent_fresh": 0, "cache_read": 4000, "requests": 1, "models": ["claude-opus-test"]},
    {"session": "aaaa1111-0000-4000-8000-000000000001", "turn": 2, "project": "-work-alpha", "start": "2026-03-02T11:03:10.000Z", "fresh": 64, "main_fresh": 64, "subagent_fresh": 0, "cache_read": 6500, "requests": 2, "models": ["claude-opus-test", "claude-sonnet-test"]},
  ],
  session_start: {
    sessions: 2,
    with_request_shape: 1,
    first_ctx_measured: {"avg": 2005, "median": 2005, "min": 1110, "max": 2900},
    parts: [
      {"part": "tool definitions (request shape)", "chars_avg": 429, "tokens_est": 107},
      {"part": "CLAUDE.md / instruction files", "chars_avg": 40, "tokens_est": 10},
      {"part": "other attachment: todo_reminder", "chars_avg": 40, "tokens_est": 10},
      {"part": "system prompt", "chars_avg": 36, "tokens_est": 9},
      {"part": "user messages before first reply", "chars_avg": 30, "tokens_est": 8},
      {"part": "skill listing", "chars_avg": 24, "tokens_est": 6},
      {"part": "environment", "chars_avg": 18, "tokens_est": 4},
      {"part": "hook context: SessionStart (SessionStart:startup [AgentsFileText])", "chars_avg": 13, "tokens_est": 3},
      {"part": "date", "chars_avg": 5, "tokens_est": 1},
    ],
    estimated_sum_tokens: 159,
    unexplained_tokens: 1846,
    instruction_files: [
      {"file": "/vault/AGENTS.md", "chars_avg": 31, "tokens_est": 8, "loaded_in": 2},
      {"file": "/vault/CLAUDE.md", "chars_avg": 9, "tokens_est": 2, "loaded_in": 1},
    ],
    loaded_tools_avg: 3,
    largest_tool_definitions: [
      {"tool": "Bash", "chars_avg": 181},
      {"tool": "Read", "chars_avg": 152},
      {"tool": "Agent", "chars_avg": 90},
    ],
    series: [
      {"ts": "2026-03-02T11:00:05.000Z", "first_ctx": 1110},
      {"ts": "2026-03-03T11:30:05.000Z", "first_ctx": 2900},
    ],
  },
  subagent_start: [
    {"agent_type": "general-purpose", "transcripts": 1, "first_ctx_avg": 320, "instructions_chars_avg": 31, "tool_definitions_chars_avg": 52},
    {"agent_type": "reviewer (workflow)", "transcripts": 1, "first_ctx_avg": 165, "instructions_chars_avg": 0, "tool_definitions_chars_avg": 0},
    {"agent_type": "unknown", "transcripts": 1, "first_ctx_avg": 99, "instructions_chars_avg": 0, "tool_definitions_chars_avg": 0},
  ],
  tool_outputs_by_tool: [
    {"tool": "Read", "calls": 3, "chars": 270, "max_chars": 240, "tokens_est": 68},
    {"tool": "Agent", "calls": 1, "chars": 46, "max_chars": 46, "tokens_est": 12},
    {"tool": "Bash", "calls": 1, "chars": 17, "max_chars": 17, "tokens_est": 4},
  ],
  largest_tool_outputs: [
    {"tool": "Read", "chars": 240, "tokens_est": 60, "session": "aaaa1111-0000-4000-8000-000000000001", "subagent": true, "ts": "2026-03-02T11:00:21.000Z"},
    {"tool": "Agent", "chars": 46, "tokens_est": 12, "session": "aaaa1111-0000-4000-8000-000000000001", "subagent": false, "ts": "2026-03-02T11:02:00.000Z"},
    {"tool": "Bash", "chars": 17, "tokens_est": 4, "session": "aaaa1111-0000-4000-8000-000000000001", "subagent": false, "ts": "2026-03-02T11:00:06.000Z"},
    {"tool": "Read", "chars": 16, "tokens_est": 4, "session": "cccc3333-0000-4000-8000-000000000003", "subagent": false, "ts": "2026-03-03T11:30:06.000Z"},
    {"tool": "Read", "chars": 14, "tokens_est": 4, "session": "aaaa1111-0000-4000-8000-000000000001", "subagent": false, "ts": "2026-03-02T11:03:11.000Z"},
  ],
  hook_contexts: [
    {"event": "SessionStart", "hook": "SessionStart:startup [AgentsFileText]", "count": 1, "chars": 26, "max_chars": 26, "tokens_est": 6, "avg_chars": 26},
    {"event": "PostToolUse", "hook": "PostToolUse:Agent", "count": 1, "chars": 13, "max_chars": 13, "tokens_est": 3, "avg_chars": 13},
  ],
  largest_hook_contexts: [
    {"event": "SessionStart", "hook": "SessionStart:startup [AgentsFileText]", "chars": 26, "session": "aaaa1111-0000-4000-8000-000000000001", "ts": "2026-03-02T11:00:01.000Z"},
    {"event": "PostToolUse", "hook": "PostToolUse:Agent", "chars": 13, "session": "aaaa1111-0000-4000-8000-000000000001", "ts": "2026-03-02T11:02:01.000Z"},
  ],
  attachments_by_type: [
    {"type": "instructions", "count": 3, "chars": 111},
    {"type": "todo_reminder", "count": 1, "chars": 79},
    {"type": "skill_listing", "count": 1, "chars": 48},
    {"type": "hook_additional_context", "count": 2, "chars": 39},
    {"type": "environment", "count": 1, "chars": 35},
    {"type": "hook_success", "count": 1, "chars": 30},
    {"type": "date", "count": 1, "chars": 10},
  ],
};

const EXPECTED_SESSION_B = {
  scope: {"projects_root": "<root>", "days": 0, "from_day": null, "to_day": "<today>", "project_filter": null, "session_filter": "bbbb", "transcripts_read": 5, "responses_raw": 10, "responses_counted": 1, "chars_per_token_estimate": 4.0, "labels": "token counts are measured (API usage); *_est values are chars / 4"},
  totals: {"input": 4, "output": 60, "cache_write_5m": 0, "cache_write_1h": 500, "cache_read": 4000, "requests": 1, "fresh": 564},
  cache: {"read_per_write": 8.0, "write_1h_share": 1.0, "read_share_of_input": 0.888},
  by_day: [
    {"input": 4, "output": 60, "cache_write_5m": 0, "cache_write_1h": 500, "cache_read": 4000, "requests": 1, "fresh": 564, "day": "2026-03-02"},
  ],
  by_model: [
    {"input": 4, "output": 60, "cache_write_5m": 0, "cache_write_1h": 500, "cache_read": 4000, "requests": 1, "fresh": 564, "model": "claude-opus-test"},
  ],
  by_project: [
    {"input": 4, "output": 60, "cache_write_5m": 0, "cache_write_1h": 500, "cache_read": 4000, "requests": 1, "fresh": 564, "project": "-work-alpha"},
  ],
  main_vs_subagent: [
    {"input": 4, "output": 60, "cache_write_5m": 0, "cache_write_1h": 500, "cache_read": 4000, "requests": 1, "fresh": 564, "role": "main session"},
  ],
  by_agent: [],
  agent_transcripts: 0,
  top_sessions: [
    {"session": "bbbb2222-0000-4000-8000-000000000002", "project": "-work-alpha", "first": "2026-03-02T12:00:20.000Z", "last": "2026-03-02T12:00:20.000Z", "fresh": 564, "main_fresh": 564, "subagent_fresh": 0, "cache_read": 4000, "requests": 1, "subagents": 0, "models": ["claude-opus-test"]},
  ],
  top_turns: [
    {"session": "bbbb2222-0000-4000-8000-000000000002", "turn": 1, "project": "-work-alpha", "start": "2026-03-02T12:00:20.000Z", "fresh": 564, "main_fresh": 564, "subagent_fresh": 0, "cache_read": 4000, "requests": 1, "models": ["claude-opus-test"]},
  ],
  session_start: {"sessions": 0},
  subagent_start: [],
  tool_outputs_by_tool: [],
  largest_tool_outputs: [],
  hook_contexts: [],
  largest_hook_contexts: [],
  attachments_by_type: [],
};

const EXPECTED_ALPHA_TOP_2 = {
  scope: {"projects_root": "<root>", "days": 0, "from_day": null, "to_day": "<today>", "project_filter": "ALPHA", "session_filter": null, "transcripts_read": 5, "responses_raw": 10, "responses_counted": 9, "chars_per_token_estimate": 4.0, "labels": "token counts are measured (API usage); *_est values are chars / 4"},
  totals: {"input": 71, "output": 359, "cache_write_5m": 785, "cache_write_1h": 660, "cache_read": 14400, "requests": 9, "fresh": 1875},
  cache: {"read_per_write": 9.97, "write_1h_share": 0.457, "read_share_of_input": 0.905},
  by_day: [
    {"input": 71, "output": 359, "cache_write_5m": 785, "cache_write_1h": 660, "cache_read": 14400, "requests": 9, "fresh": 1875, "day": "2026-03-02"},
  ],
  by_model: [
    {"input": 24, "output": 210, "cache_write_5m": 240, "cache_write_1h": 660, "cache_read": 10000, "requests": 4, "fresh": 1134, "model": "claude-opus-test"},
    {"input": 23, "output": 125, "cache_write_5m": 305, "cache_write_1h": 0, "cache_read": 4400, "requests": 3, "fresh": 453, "model": "claude-sonnet-test"},
    {"input": 24, "output": 24, "cache_write_5m": 240, "cache_write_1h": 0, "cache_read": 0, "requests": 2, "fresh": 288, "model": "claude-haiku-test"},
  ],
  by_project: [
    {"input": 71, "output": 359, "cache_write_5m": 785, "cache_write_1h": 660, "cache_read": 14400, "requests": 9, "fresh": 1875, "project": "-work-alpha"},
  ],
  main_vs_subagent: [
    {"input": 26, "output": 240, "cache_write_5m": 245, "cache_write_1h": 660, "cache_read": 13500, "requests": 5, "fresh": 1171, "role": "main session"},
    {"input": 45, "output": 119, "cache_write_5m": 540, "cache_write_1h": 0, "cache_read": 900, "requests": 4, "fresh": 704, "role": "subagent"},
  ],
  by_agent: [
    {"input": 21, "output": 95, "cache_write_5m": 300, "cache_write_1h": 0, "cache_read": 900, "requests": 2, "fresh": 416, "agent_type": "general-purpose", "model": "claude-sonnet-test"},
    {"input": 15, "output": 15, "cache_write_5m": 150, "cache_write_1h": 0, "cache_read": 0, "requests": 1, "fresh": 180, "agent_type": "reviewer (workflow)", "model": "claude-haiku-test"},
    {"input": 9, "output": 9, "cache_write_5m": 90, "cache_write_1h": 0, "cache_read": 0, "requests": 1, "fresh": 108, "agent_type": "unknown", "model": "claude-haiku-test"},
  ],
  agent_transcripts: 3,
  top_sessions: [
    {"session": "aaaa1111-0000-4000-8000-000000000001", "project": "-work-alpha", "first": "2026-03-02T11:00:05.000Z", "last": "2026-03-02T11:03:20.000Z", "fresh": 1311, "main_fresh": 607, "subagent_fresh": 704, "cache_read": 10400, "requests": 8, "subagents": 3, "models": ["claude-haiku-test", "claude-opus-test", "claude-sonnet-test"]},
    {"session": "bbbb2222-0000-4000-8000-000000000002", "project": "-work-alpha", "first": "2026-03-02T12:00:20.000Z", "last": "2026-03-02T12:00:20.000Z", "fresh": 564, "main_fresh": 564, "subagent_fresh": 0, "cache_read": 4000, "requests": 1, "subagents": 0, "models": ["claude-opus-test"]},
  ],
  top_turns: [
    {"session": "aaaa1111-0000-4000-8000-000000000001", "turn": 1, "project": "-work-alpha", "start": "2026-03-02T11:00:05.000Z", "fresh": 959, "main_fresh": 543, "subagent_fresh": 416, "cache_read": 3900, "requests": 4, "models": ["claude-opus-test", "claude-sonnet-test"]},
    {"session": "bbbb2222-0000-4000-8000-000000000002", "turn": 1, "project": "-work-alpha", "start": "2026-03-02T12:00:20.000Z", "fresh": 564, "main_fresh": 564, "subagent_fresh": 0, "cache_read": 4000, "requests": 1, "models": ["claude-opus-test"]},
  ],
  session_start: {
    sessions: 1,
    with_request_shape: 1,
    first_ctx_measured: {"avg": 1110, "median": 1110, "min": 1110, "max": 1110},
    parts: [
      {"part": "tool definitions (request shape)", "chars_avg": 429, "tokens_est": 107},
      {"part": "other attachment: todo_reminder", "chars_avg": 79, "tokens_est": 20},
      {"part": "system prompt", "chars_avg": 72, "tokens_est": 18},
      {"part": "CLAUDE.md / instruction files", "chars_avg": 49, "tokens_est": 12},
      {"part": "skill listing", "chars_avg": 48, "tokens_est": 12},
      {"part": "user messages before first reply", "chars_avg": 34, "tokens_est": 8},
      {"part": "hook context: SessionStart (SessionStart:startup [AgentsFileText])", "chars_avg": 26, "tokens_est": 6},
      {"part": "date", "chars_avg": 10, "tokens_est": 2},
    ],
    estimated_sum_tokens: 187,
    unexplained_tokens: 923,
    instruction_files: [
      {"file": "/vault/AGENTS.md", "chars_avg": 31, "tokens_est": 8, "loaded_in": 1},
      {"file": "/vault/CLAUDE.md", "chars_avg": 18, "tokens_est": 4, "loaded_in": 1},
    ],
    loaded_tools_avg: 3,
    largest_tool_definitions: [
      {"tool": "Bash", "chars_avg": 181},
      {"tool": "Read", "chars_avg": 152},
    ],
    series: [
      {"ts": "2026-03-02T11:00:05.000Z", "first_ctx": 1110},
    ],
  },
  subagent_start: [
    {"agent_type": "general-purpose", "transcripts": 1, "first_ctx_avg": 320, "instructions_chars_avg": 31, "tool_definitions_chars_avg": 52},
    {"agent_type": "reviewer (workflow)", "transcripts": 1, "first_ctx_avg": 165, "instructions_chars_avg": 0, "tool_definitions_chars_avg": 0},
    {"agent_type": "unknown", "transcripts": 1, "first_ctx_avg": 99, "instructions_chars_avg": 0, "tool_definitions_chars_avg": 0},
  ],
  tool_outputs_by_tool: [
    {"tool": "Read", "calls": 2, "chars": 254, "max_chars": 240, "tokens_est": 64},
    {"tool": "Agent", "calls": 1, "chars": 46, "max_chars": 46, "tokens_est": 12},
    {"tool": "Bash", "calls": 1, "chars": 17, "max_chars": 17, "tokens_est": 4},
  ],
  largest_tool_outputs: [
    {"tool": "Read", "chars": 240, "tokens_est": 60, "session": "aaaa1111-0000-4000-8000-000000000001", "subagent": true, "ts": "2026-03-02T11:00:21.000Z"},
    {"tool": "Agent", "chars": 46, "tokens_est": 12, "session": "aaaa1111-0000-4000-8000-000000000001", "subagent": false, "ts": "2026-03-02T11:02:00.000Z"},
  ],
  hook_contexts: [
    {"event": "SessionStart", "hook": "SessionStart:startup [AgentsFileText]", "count": 1, "chars": 26, "max_chars": 26, "tokens_est": 6, "avg_chars": 26},
    {"event": "PostToolUse", "hook": "PostToolUse:Agent", "count": 1, "chars": 13, "max_chars": 13, "tokens_est": 3, "avg_chars": 13},
  ],
  largest_hook_contexts: [
    {"event": "SessionStart", "hook": "SessionStart:startup [AgentsFileText]", "chars": 26, "session": "aaaa1111-0000-4000-8000-000000000001", "ts": "2026-03-02T11:00:01.000Z"},
    {"event": "PostToolUse", "hook": "PostToolUse:Agent", "chars": 13, "session": "aaaa1111-0000-4000-8000-000000000001", "ts": "2026-03-02T11:02:01.000Z"},
  ],
  attachments_by_type: [
    {"type": "instructions", "count": 2, "chars": 80},
    {"type": "todo_reminder", "count": 1, "chars": 79},
    {"type": "skill_listing", "count": 1, "chars": 48},
    {"type": "hook_additional_context", "count": 2, "chars": 39},
    {"type": "hook_success", "count": 1, "chars": 30},
    {"type": "date", "count": 1, "chars": 10},
  ],
};

test('the report matches attribution.py for all time, one forked session, and a project filter with --top', async () => {
  assert.deepEqual(normalized(await buildTokenReport({ root, days: 0 })), EXPECTED_ALL);
  assert.deepEqual(normalized(await buildTokenReport({ root, session: 'bbbb' })), EXPECTED_SESSION_B);
  assert.deepEqual(normalized(await buildTokenReport({ root, project: 'ALPHA', top: 2, days: 0 })), EXPECTED_ALPHA_TOP_2);
});

test('the text report has the reference sections and numbers', async () => {
  const lines = formatTokenReport(await buildTokenReport({ root, days: 0 }));
  // Lines captured from the attribution.py text output (lines with local times are left out).
  for (const line of [
    'transcripts read 6, API responses 11 counted (12 before cross-file dedupe)',
    'fresh 4832 = input 976 + output 411 + cache write 2785 (5m) + 660 (1h);  cache read 16.4K',
    'cache: 4.76 reads per written token; 1h share of writes 19%; cache read is 78.8% of input-side tokens',
    '  2026-03-02   1875     71     359   785   660       14.4K     9',
    '  general-purpose      claude-sonnet-test    416     21      95   300     0         900     2',
    '  first request context, MEASURED: avg 2005, median 2005, min 1110, max 2900 tokens',
    '  hook context: SessionStart (SessionStart:startup [AgentsFileText])     13           3',
    '  estimated sum 159 tokens; measured minus estimated 1846 (tokenizer ratio differences, framing, unparsed parts)',
    '== largest loaded tool definitions (avg chars; 3 tools loaded on average)',
    '  SessionStart  SessionStart:startup [AgentsFileText]      1     26   26   26           6',
    '  instructions                 3    111',
  ]) assert.ok(lines.includes(line), `missing line: ${line}`);
  assert.match(lines[0], /^Token attribution  all time \.\. \d{4}-\d{2}-\d{2}  project~\*$/u);
});

test('the report keeps no message text', async () => {
  const text = JSON.stringify(await buildTokenReport({ root, days: 0 })) + formatTokenReport(await buildTokenReport({ root, days: 0 })).join('\n');
  for (const secret of ['irrigation timer', 'north row', 'timer output', 'agent result text', 'Context one', 'water at dawn', 'harvest log']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('--days counts local days back from today and skips transcripts last written before them', async () => {
  const noon = (day) => () => new Date(2026, 2, day, 12, 0, 0);
  const one = await buildTokenReport({ root, days: 1, now: noon(3) });
  assert.equal(one.scope.from_day, '2026-03-03');
  assert.equal(one.scope.to_day, '2026-03-03');
  assert.equal(one.totals.requests, 2);
  assert.deepEqual(one.by_day.map((row) => row.day), ['2026-03-03']);
  const two = await buildTokenReport({ root, days: 2, now: noon(3) });
  assert.equal(two.totals.requests, 11);
  // A window that starts after every file was last written reads nothing.
  const future = await buildTokenReport({ root, days: 1, now: () => new Date(Date.now() + 3 * 86_400_000) });
  assert.equal(future.scope.transcripts_read, 0);
  assert.equal(future.totals.requests, 0);
  const missing = await buildTokenReport({ root: path.join(scratch, 'absent'), days: 0 });
  assert.equal(missing.scope.transcripts_read, 0);
  assert.deepEqual(missing.session_start, { sessions: 0 });
});

test('rounding follows Python: the exact binary value, ties to even', () => {
  assert.equal(pyRound(2.5), 2);
  assert.equal(pyRound(3.5), 4);
  assert.equal(pyRound(-2.5), -2);
  assert.equal(pyRound(0.125, 2), 0.12);
  assert.equal(pyRound(0.375, 2), 0.38);
  assert.equal(pyRound(2.675, 2), 2.67);
  assert.equal(pyRound(1.005, 2), 1);
  assert.equal(pyRound(4.7619047619, 2), 4.76);
});

test('the report arguments and CLI', () => {
  assert.deepEqual(parseTokenReportArguments(['--days', '0', '--project', 'alpha', '--session', 'ab', '--top', '3', '--json', '--root', 'x']), {
    options: { json: true, days: 0, project: 'alpha', session: 'ab', top: 3, root: 'x' },
  });
  assert.match(parseTokenReportArguments(['--top', '-1']).error, /Invalid --top/u);
  assert.match(parseTokenReportArguments(['--what']).error, /Unknown argument/u);
  const json = spawnSync(process.execPath, [BRAIN_CLAUDE, 'usage', 'report', '--root', root, '--days', '0', '--json'], { encoding: 'utf8', env: cleanEnv(), cwd: scratch });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(normalized(JSON.parse(json.stdout)), EXPECTED_ALL);
  const text = spawnSync(process.execPath, [BRAIN_CLAUDE, 'usage', 'report', '--root', root, '--session', 'bbbb'], { encoding: 'utf8', env: cleanEnv(), cwd: scratch });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Token attribution  all time \.\. \S+  project~\*  session bbbb\n/u);
  // Without --root the report reads CLAUDE_CONFIG_DIR/projects.
  const configured = spawnSync(process.execPath, [BRAIN_CLAUDE, 'usage', 'report', '--days', '0', '--json'], { encoding: 'utf8', env: cleanEnv({ CLAUDE_CONFIG_DIR: scratch }), cwd: scratch });
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal(JSON.parse(configured.stdout).scope.transcripts_read, 6);
});
