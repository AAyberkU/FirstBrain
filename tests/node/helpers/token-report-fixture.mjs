// Synthetic Claude Code transcripts for the token report tests (usage-report.test.mjs). No real data:
// every id, path, and text is invented. The shapes cover what the report reads: request shapes, startup
// attachments, hook contexts, prompts, tool calls and results, streaming duplicates, a forked session
// that copies history, subagents with and without metadata, a workflow agent, and records it skips.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const SESSION_A = 'aaaa1111-0000-4000-8000-000000000001';
export const SESSION_B = 'bbbb2222-0000-4000-8000-000000000002';
export const SESSION_C = 'cccc3333-0000-4000-8000-000000000003';

const at = (day, time) => `2026-03-0${day}T${time}.000Z`;

function usage(input, output, write5m, write1h, read, total = write5m + write1h) {
  return {
    input_tokens: input, output_tokens: output, cache_creation_input_tokens: total, cache_read_input_tokens: read,
    cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
  };
}

function assistant({ ts, id, requestId, model = 'claude-opus-test', use, content = [{ type: 'text', text: 'Done.' }], uuid }) {
  const record = { type: 'assistant', timestamp: ts, message: { id, model, role: 'assistant', content, usage: use } };
  if (requestId) record.requestId = requestId;
  if (uuid) record.uuid = uuid;
  return record;
}

const prompt = (ts, content, extra = {}) => ({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
const toolResult = (ts, id, content) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const attachment = (ts, uuid, value) => ({ type: 'attachment', timestamp: ts, ...(uuid ? { uuid } : {}), attachment: value });

const SHAPE_MAIN = {
  system: [{ type: 'text', text: 'You are a careful assistant for a small orchard team.' }, 'Plain system block.'],
  tools: [
    { name: 'Read', description: 'Reads one file.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'Bash', description: 'Runs a command ✓ 🚀', input_schema: { type: 'object', properties: { timeout: { type: 'number', minimum: 0, maximum: 1.5, step: 0.00001 } } } },
    { name: 'Agent', description: 'Starts a subagent.', input_schema: { type: 'object' } },
  ],
};
const SHAPE_AGENT = { system: ['Agent system prompt.'], tools: [{ name: 'Read', description: 'Reads one file.' }] };

function sessionA() {
  return [
    { type: 'file-history-snapshot', snapshot: { files: ['ignored'] } },
    '{"not json',
    { type: 'api-request-shape', timestamp: at(2, '11:00:00'), shapeHash: 'shape-main', shape: SHAPE_MAIN },
    attachment(at(2, '11:00:01'), 'att-instr-a', { type: 'instructions', files: [{ path: '/vault/AGENTS.md', content: 'Orchard rules: water at dawn. 🌱' }, { path: '/vault/CLAUDE.md', content: 'Use short answers.' }, 'not a file'] }),
    attachment(at(2, '11:00:01'), 'att-hook-a', { type: 'hook_additional_context', hookEvent: 'SessionStart', hookName: 'SessionStart:startup', hookKinds: ['SettingsHookText', 'AgentsFileText'], content: ['Context one.', 'Context two é.'] }),
    attachment(at(2, '11:00:01'), 'att-skill-a', { type: 'skill_listing', content: '- pruning: prunes trees\n- watering: waters trees' }),
    attachment(at(2, '11:00:01'), 'att-success-a', { type: 'hook_success', content: 'raw hook output' }),
    attachment(at(2, '11:00:01'), 'att-other-a', { type: 'todo_reminder', items: [1, 2, 3], ratio: 2.5, tiny: 0.00001, done: false, owner: null }),
    attachment(at(2, '11:00:01'), null, { type: 'date', date: '2026-03-02' }),
    prompt(at(2, '11:00:02'), 'Please check the irrigation timer.'),
    { type: 'api-request', timestamp: at(2, '11:00:03'), shapeHash: 'shape-main' },
    assistant({ ts: at(2, '11:00:05'), id: 'msg-a1', requestId: 'req-a1', use: usage(10, 5, 40, 60, 1000), content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] }),
    assistant({ ts: at(2, '11:00:05'), id: 'msg-a1', requestId: 'req-a1', use: usage(10, 50, 40, 60, 1000), content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] }),
    toolResult(at(2, '11:00:06'), 'tool-1', 'timer output 🚀 ok'),
    assistant({ ts: at(2, '11:00:08'), id: 'msg-a2', requestId: 'req-a2', use: usage(3, 80, 10, 100, 2000, 300), content: [{ type: 'tool_use', id: 'tool-2', name: 'Agent', input: {} }] }),
    toolResult(at(2, '11:02:00'), 'tool-2', [{ type: 'text', text: 'agent result text' }, { type: 'image', source: { data: 'x' } }, { type: 'other', value: 7 }]),
    attachment(at(2, '11:02:01'), 'att-hook-a2', { type: 'hook_additional_context', hookEvent: 'PostToolUse', hookName: 'PostToolUse:Agent', hookKinds: ['ProjectHookText'], content: 'Late context.' }),
    prompt(at(2, '11:02:02'), 'meta note', { isMeta: true }),
    prompt(at(2, '11:02:03'), '<command-name>/clear</command-name>'),
    prompt(at(2, '11:03:00'), [{ type: 'text', text: 'Now prune the north row.' }]),
    assistant({ ts: at(2, '11:03:05'), id: 'msg-a3', requestId: 'req-a3', model: '<synthetic>', use: usage(1, 1, 0, 0, 0) }),
    assistant({ ts: at(2, '11:03:10'), use: usage(7, 20, 0, 0, 3000), uuid: 'uuid-a4', content: [{ type: 'tool_use', id: 'tool-3', name: 'Read', input: {} }] }),
    toolResult(at(2, '11:03:11'), 'tool-3', 'north row file'),
    assistant({ ts: at(2, '11:03:20'), id: 'msg-a5', requestId: 'req-a5', model: 'claude-sonnet-test', use: usage(2, 30, 5, 0, 3500) }),
  ];
}

// Forked from A: copies A's first response, tool result, and hook context, then works on its own.
function sessionB() {
  return [
    { type: 'derived-from', timestamp: at(2, '12:00:00'), sessions: [{ id: SESSION_A }, 'bad entry'] },
    attachment(at(2, '11:00:01'), 'att-hook-a', { type: 'hook_additional_context', hookEvent: 'SessionStart', hookName: 'SessionStart:startup', hookKinds: ['SettingsHookText', 'AgentsFileText'], content: ['Context one.', 'Context two é.'] }),
    assistant({ ts: at(2, '11:00:05'), id: 'msg-a1', requestId: 'req-a1', use: usage(10, 50, 40, 60, 1000), content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] }),
    toolResult(at(2, '11:00:06'), 'tool-1', 'timer output 🚀 ok'),
    prompt(at(2, '12:00:10'), 'Continue with the south row.'),
    assistant({ ts: at(2, '12:00:20'), id: 'msg-b1', requestId: 'req-b1', use: usage(4, 60, 0, 500, 4000) }),
  ];
}

function sessionC() {
  return [
    attachment(at(3, '11:30:00'), 'att-instr-c', { type: 'instructions', files: [{ path: '/vault/AGENTS.md', content: 'Orchard rules: water at dawn. 🌱' }] }),
    attachment(at(3, '11:30:00'), 'att-env-c', { type: 'environment', snapshot: { platform: 'test', shell: 'sh' } }),
    prompt(at(3, '11:30:01'), [{ type: 'text', text: 'Summarize the harvest log.' }, { type: 'image', source: {} }]),
    assistant({ ts: at(3, '11:30:05'), id: 'msg-c1', requestId: 'req-c1', model: 'claude-haiku-test', use: usage(900, 40, 2000, 0, 0), content: [{ type: 'tool_use', name: 'Read', input: {} }] }),
    { type: 'user', timestamp: at(3, '11:30:06'), message: { role: 'user', content: [{ type: 'tool_result', content: 'harvest log text' }] } },
    assistant({ ts: at(3, '11:30:09'), id: 'msg-c2', requestId: 'req-c2', model: 'claude-haiku-test', use: { input_tokens: 5, output_tokens: 12, cache_read_input_tokens: 2000 } }),
    { type: 'queue-operation', operation: 'enqueue' },
  ];
}

function agentX() {
  return [
    { type: 'api-request-shape', timestamp: at(2, '11:00:10'), shapeHash: 'shape-agent', shape: SHAPE_AGENT },
    attachment(at(2, '11:00:10'), 'att-instr-x', { type: 'instructions', files: [{ path: '/vault/AGENTS.md', content: 'Orchard rules: water at dawn. 🌱' }] }),
    prompt(at(2, '11:00:11'), 'Inspect the pump.'),
    assistant({ ts: at(2, '11:00:20'), id: 'msg-x1', requestId: 'req-x1', model: 'claude-sonnet-test', use: usage(20, 70, 300, 0, 0), content: [{ type: 'tool_use', id: 'tool-x1', name: 'Read', input: {} }] }),
    toolResult(at(2, '11:00:21'), 'tool-x1', 'pump manual '.repeat(20)),
    assistant({ ts: at(2, '11:00:40'), id: 'msg-x2', requestId: 'req-x2', model: 'claude-sonnet-test', use: usage(1, 25, 0, 0, 900) }),
  ];
}

function agentW() {
  return [
    prompt(at(2, '11:01:00'), 'Review the plan.'),
    assistant({ ts: at(2, '11:01:10'), id: 'msg-w1', requestId: 'req-w1', model: 'claude-haiku-test', use: usage(15, 15, 150, 0, 0) }),
  ];
}

function agentPlain() {
  return [
    prompt(at(2, '11:01:30'), 'Count the rows.'),
    assistant({ ts: at(2, '11:01:40'), id: 'msg-p1', requestId: 'req-p1', model: 'claude-haiku-test', use: usage(9, 9, 90, 0, 0) }),
  ];
}

function writeJsonl(file, records) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n')}\n`);
}

// Writes the fixture's projects folder under `root` (the --root of the report) and returns it.
export function writeTokenReportFixture(root) {
  const alpha = path.join(root, '-work-alpha');
  const beta = path.join(root, '-work-beta');
  writeJsonl(path.join(alpha, `${SESSION_A}.jsonl`), sessionA());
  const subagents = path.join(alpha, SESSION_A, 'subagents');
  writeJsonl(path.join(subagents, 'agent-x1.jsonl'), agentX());
  writeFileSync(path.join(subagents, 'agent-x1.meta.json'), JSON.stringify({ agentType: 'general-purpose', model: 'sonnet', toolUseId: 'tool-2' }));
  writeJsonl(path.join(subagents, 'workflows', 'run-1', 'agent-w1.jsonl'), agentW());
  writeFileSync(path.join(subagents, 'workflows', 'run-1', 'agent-w1.meta.json'), JSON.stringify({ agentType: 'reviewer', toolUseId: 'tool-missing' }));
  writeJsonl(path.join(subagents, 'agent-p1.jsonl'), agentPlain());
  writeJsonl(path.join(alpha, `${SESSION_B}.jsonl`), sessionB());
  writeJsonl(path.join(beta, `${SESSION_C}.jsonl`), sessionC());
  writeFileSync(path.join(beta, 'notes.txt'), 'not a transcript\n');
  return root;
}
