import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acquireFileLock } from '../../release/payload/.brain/runtime/index.mjs';
import { COMPILE_SYSTEM, PACKAGE_VERSION } from '../../release/payload/.brain/runtime/automation.mjs';
import {
  backfillCommand,
  CLAUDE_MANAGED_FILES,
  claudeProjectFolder,
  compileCommand,
  compileOutputSchema,
  escapedArgumentLength,
  handleHook,
  normalizeSessionRecords,
  parseSessionLog,
  runWorker,
  verify,
} from '../../release/payload/.brain/runtime/claude/adapter.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const payload = path.join(packageRoot, 'release', 'payload');
const mockClaude = path.join(packageRoot, 'tests', 'fixtures', 'claude', 'mock-claude.mjs');
const temporaryRoots = [];
const noon = () => new Date(2026, 8, 30, 12, 0, 0);
// Catch-up compares log modification times with the clock, so it needs today's date, but a fixed hour
// keeps the automatic compile gate (compileLocalHour 23) closed regardless of when the suite runs.
const todayNoon = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0); };

test.after(async () => {
  for (const root of temporaryRoots) await rm(root, { recursive: true, force: true });
});

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validSummary(title = 'Claude session work') {
  return {
    kind: 'summary',
    title,
    summary: 'Durable work was completed in a Claude Code session.',
    facts: ['A stable fact was recorded.'],
    decisions: ['A durable decision was made.'],
    projects: ['FirstBrain'],
    people: [],
    threadUpdates: [{ id: 'claude-adapter-verification', operation: 'open', text: 'Verify the Claude adapter.' }],
    tags: ['claude-code'],
  };
}

async function createVault(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-claude-'));
  temporaryRoots.push(root);
  await cp(path.join(payload, '.brain', 'runtime'), path.join(root, '.brain', 'runtime'), { recursive: true });
  await cp(path.join(payload, '.claude'), path.join(root, '.claude'), { recursive: true });
  await cp(path.join(payload, 'CLAUDE.md'), path.join(root, 'CLAUDE.md'));
  await mkdir(path.join(root, '.brain', 'managed'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Fixture instructions\n');
  await writeFile(path.join(root, '.firstbrain-version'), `${PACKAGE_VERSION}\n`);
  await writeFile(path.join(root, 'knowledge', 'index.md'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
  for (const [name, content] of Object.entries({
    'profile.md': '# Durable Profile\n',
    'rules.md': '# Durable Rules\n',
    'recent-sessions.md': '# Recent Sessions\n\nFixture continuity boundary.\n',
    'threads.md': '# Active Threads\n\n- `fixture-thread` — Fixture thread.\n',
  })) {
    await writeFile(path.join(root, 'memory', name), content);
  }
  await cp(path.join(payload, 'memory', 'processed-daily.json'), path.join(root, 'memory', 'processed-daily.json'));
  const config = JSON.parse(await readFile(path.join(payload, '.brain', 'config.json'), 'utf8'));
  config.automation.compileLocalHour = 23;
  // The release payload enables only Claude Code; a vault without it must enable Kilo instead.
  if (options.claudeEnabled === false) { config.harnesses.claudeCode.enabled = false; config.harnesses.kilo.enabled = true; }
  if (options.summaryMinCharacters !== undefined) config.harnesses.claudeCode.summaryMinCharacters = options.summaryMinCharacters;
  await writeFile(path.join(root, '.brain', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  const files = [];
  for (const relative of CLAUDE_MANAGED_FILES) {
    const bytes = await readFile(path.join(root, ...relative.split('/')));
    files.push({ path: relative, sha256: sha256(bytes), size: bytes.length });
  }
  await writeFile(path.join(root, '.brain', 'managed', 'installed-manifest.json'), `${JSON.stringify({ schemaVersion: 1, package: 'firstbrain', version: PACKAGE_VERSION, files }, null, 2)}\n`);
  const sessions = path.join(root, '..', `${path.basename(root)}-sessions`);
  await mkdir(sessions, { recursive: true });
  temporaryRoots.push(sessions);
  return { root, sessions };
}

function user(uuid, text, extra = {}) {
  return { type: 'user', uuid, isSidechain: false, origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra };
}

function assistant(uuid, text) {
  return { type: 'assistant', uuid, isSidechain: false, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] } };
}

async function writeSession(sessions, sessionId, records) {
  const sourcePath = path.join(sessions, `${sessionId}.jsonl`);
  await writeFile(sourcePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return sourcePath;
}

async function useMock(root, responses, env = {}) {
  const queue = path.join(root, '..', `${path.basename(root)}-queue.json`);
  const log = path.join(root, '..', `${path.basename(root)}-log.jsonl`);
  temporaryRoots.push(queue, log);
  await writeFile(queue, JSON.stringify(responses));
  await writeFile(log, '');
  const previous = {};
  const values = { FIRSTBRAIN_TEST_CLAUDE_EXE: mockClaude, MOCK_CLAUDE_QUEUE: queue, MOCK_CLAUDE_LOG: log, CLAUDECODE: '1', ...env };
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name];
    process.env[name] = value;
  }
  return {
    async calls() {
      return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    restore() {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

async function dailyEntries(root) {
  const folder = path.join(root, 'memory', 'daily');
  const names = (await readdir(folder)).filter((name) => name.endsWith('.md'));
  const contents = await Promise.all(names.map((name) => readFile(path.join(folder, name), 'utf8')));
  return contents.join('\n');
}

async function health(root) {
  return JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'claude-health.json'), 'utf8'));
}

test('session records normalize to human and assistant text only, with operational turns kept as cursor positions', () => {
  const records = [
    { type: 'mode', mode: 'normal' },
    user('u1', 'Plan the Claude adapter.<system-reminder>Injected context.</system-reminder>'),
    { type: 'assistant', uuid: 'a0', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'hidden' }] } },
    assistant('a1', 'Here is the adapter plan.'),
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } },
    { type: 'user', uuid: 'r1', toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'secret tool output' }] } },
    user('m1', '<local-command-caveat>Caveat.</local-command-caveat>', { isMeta: true }),
    user('c1', '<command-name>/theme</command-name>\n<command-message>theme</command-message>\n<command-args></command-args>', { origin: undefined }),
    user('c2', '<local-command-stdout>Theme set to dark</local-command-stdout>', { origin: undefined }),
    user('c3', '<command-name>/brain-capture</command-name>\n<command-message>brain-capture</command-message>\n<command-args>buy milk</command-args>', { origin: undefined }),
    user('s1', 'Skill body text that expands a command.', { isMeta: true }),
    user('n1', '<task-notification>agent finished</task-notification>', { origin: { kind: 'task-notification' }, promptSource: 'system' }),
    { type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', prompt: 'Is another agent running?', commandMode: 'prompt', origin: { kind: 'human' } } },
    { type: 'attachment', uuid: 'q2', attachment: { type: 'queued_command', prompt: '<task-notification>done</task-notification>', commandMode: 'task-notification', origin: { kind: 'task-notification' } } },
    { type: 'attachment', uuid: 'h1', attachment: { type: 'hook_additional_context', content: 'FirstBrain generated continuity context' } },
    user('o1', '<command-name>/brain-compile</command-name>\n<command-message>brain-compile</command-message>\n<command-args></command-args>', { origin: undefined }),
    assistant('o2', 'FirstBrain handled this compile request through its validated runtime: no-op (no-pending-summaries).'),
    { type: 'assistant', uuid: 'e1', isApiErrorMessage: true, message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Login expired' }] } },
    { ...assistant('x1', 'Subagent text'), isSidechain: true },
    user('u2', 'Continue with the tests.'),
    user('u2', 'Continue with the tests.'),
  ];
  const messages = normalizeSessionRecords(records);
  assert.deepEqual(messages.map(({ role, text }) => [role ?? null, text]), [
    ['user', 'Plan the Claude adapter.'],
    ['assistant', 'Here is the adapter plan.'],
    ['user', '/theme'],
    ['user', '/brain-capture buy milk'],
    ['user', 'Is another agent running?'],
    [null, ''],
    [null, ''],
    ['user', 'Continue with the tests.'],
  ]);
  assert.ok(messages.every((message) => /^[a-f0-9]{64}$/u.test(message.messageDigest)));
  assert.equal(new Set(messages.map((message) => message.messageDigest)).size, messages.length);
});

test('agent-team teammate messages never reach the summarizer as user text', () => {
  // Shape observed in Claude Code 2.1.310 lead logs: a plain user record without origin metadata.
  const notice = 'This came from another Claude session — not typed by your user, but very likely working on their behalf.';
  const block = (id, body) => `<teammate-message teammate_id="${id}" color="green">\n${body}\n</teammate-message>`;
  const teammate = (uuid, text) => ({ type: 'user', uuid, isSidechain: false, message: { role: 'user', content: text } });
  const records = [
    user('u1', 'Start the team.'),
    teammate('t1', `Another Claude session sent a message:\n${block('worker', '{"type":"idle_notification","from":"worker","idleReason":"available"}')}\n\n${notice}`),
    teammate('t2', `Another Claude session sent a message:\n${block('a', 'Part one done.')}\n\n${block('b', 'Part two done.')}\n\n\n${notice}`),
    user('u2', `Keep this pasted note.\n\n${block('pasted', 'Quoted teammate output.')}`),
    assistant('a1', 'Both teammates finished.'),
  ];
  assert.deepEqual(normalizeSessionRecords(records).map(({ role, text }) => [role ?? null, text]), [
    ['user', 'Start the team.'],
    ['user', 'Keep this pasted note.'],
    ['assistant', 'Both teammates finished.'],
  ]);
});

test('session log parsing skips partial lines and fails closed on an unrecognized format', () => {
  const records = parseSessionLog('{"type":"user"}\n{"type":"assist\n\n');
  assert.equal(records.length, 1);
  assert.throws(() => parseSessionLog('{"foo":1}\n{"bar":2}\n'), (error) => error.code === 'SOURCE_FORMAT_FAILURE');
});

test('flush worker summarizes through an isolated tool-less claude call and persists claude-prefixed provenance', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-aaaa-0001', [
    user('u1', 'We decided to keep Kilo installed as a fallback harness.'),
    assistant('a1', 'Recorded: Kilo stays installed and Claude Code becomes primary.'),
    { type: 'user', uuid: 'r1', toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'TOOL-OUTPUT-MUST-NOT-LEAK' }] } },
  ]);
  const mock = await useMock(root, [validSummary()]);
  try {
    const result = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-aaaa-0001', sourcePath }, { clock: noon });
    assert.equal(result.summarized, 1);
    const calls = await mock.calls();
    assert.equal(calls.length, 1);
    const [call] = calls;
    for (const flag of ['-p', '--restricted', '--no-session-persistence', '--strict-mcp-config', '--json-schema', '--system-prompt']) assert.ok(call.args.includes(flag), flag);
    assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet');
    assert.equal(call.internal, '1');
    assert.equal(call.legacyInternal, null);
    assert.equal(call.claudecode, null);
    assert.deepEqual(call.input.messages.map((message) => message.role), ['user', 'assistant']);
    assert.ok(!JSON.stringify(call.input).includes('TOOL-OUTPUT-MUST-NOT-LEAK'));
    const daily = await dailyEntries(root);
    assert.match(daily, /firstbrain:summary-entry:begin eventId=claude:[a-f0-9]{64}:[a-f0-9]{64} sourceDigest=[a-f0-9]{64}/u);
    assert.match(await readFile(path.join(root, 'memory', 'threads.md'), 'utf8'), /claude-adapter-verification/u);
    assert.equal((await health(root)).status, 'healthy');

    const again = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-aaaa-0001', sourcePath }, { clock: noon });
    assert.equal(again.summarized, 0);
    assert.equal((await mock.calls()).length, 1);
  } finally {
    mock.restore();
  }
});

test('stop worker defers below the character threshold and flush summarizes the same tail', async () => {
  const { root, sessions } = await createVault({ summaryMinCharacters: 6000 });
  const sourcePath = await writeSession(sessions, 'session-bbbb-0002', [user('u1', 'Short note.'), assistant('a1', 'Noted.')]);
  const mock = await useMock(root, [validSummary('Deferred then flushed')]);
  try {
    const deferred = await runWorker(root, { mode: 'session', flush: false, sessionId: 'session-bbbb-0002', sourcePath }, { clock: noon });
    assert.equal(deferred.deferred, true);
    assert.equal((await mock.calls()).length, 0);
    const flushed = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-bbbb-0002', sourcePath }, { clock: noon });
    assert.equal(flushed.summarized, 1);
    assert.equal((await mock.calls()).length, 1);
  } finally {
    mock.restore();
  }
});

test('operational brain commands advance without summarization', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-cccc-0003', [
    user('o1', '<command-name>/brain-checkpoint</command-name>\n<command-message>brain-checkpoint</command-message>\n<command-args></command-args>', { origin: undefined }),
    assistant('o2', 'CHECKPOINT NO-OP: selected paths are clean.'),
  ]);
  const mock = await useMock(root, []);
  try {
    const result = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-cccc-0003', sourcePath }, { clock: noon });
    assert.equal(result.summarized, 0);
    assert.equal((await mock.calls()).length, 0);
    const cursors = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
    assert.equal(Object.keys(cursors.sessions).length, 1);
  } finally {
    mock.restore();
  }
});

test('model authentication failure writes nothing and records degraded health', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-dddd-0004', [user('u1', 'Durable decision text.'), assistant('a1', 'Acknowledged.')]);
  const mock = await useMock(root, [{ error: 'Invalid API key · Please run /login' }]);
  try {
    const result = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-dddd-0004', sourcePath }, { clock: noon });
    assert.equal(result.failed, true);
    const state = await health(root);
    assert.equal(state.status, 'degraded');
    assert.equal(state.code, 'AUTH_FAILURE');
    assert.equal((await readdir(path.join(root, 'memory', 'daily'))).filter((name) => name.endsWith('.md')).length, 0);
  } finally {
    mock.restore();
  }
});

test('an unreadable session log still fails and records a content-free reason, OS code, and session ID', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = path.join(sessions, 'session-ffff-0009.jsonl');
  const result = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-ffff-0009', sourcePath }, { clock: noon });
  assert.equal(result.failed, true);
  const state = await health(root);
  assert.equal(state.status, 'degraded');
  assert.equal(state.code, 'SOURCE_READ_FAILURE');
  assert.equal(state.stage, 'source-read');
  assert.equal(state.lastFailure.context, 'worker');
  assert.deepEqual(state.lastFailure.detail, { reason: 'missing', osCode: 'ENOENT', sessionId: 'session-ffff-0009' });
  assert.ok(!JSON.stringify(state).includes(sessions), 'health must not record the source path');

  await mkdir(path.join(sessions, 'session-ffff-0010.jsonl'));
  await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-ffff-0010', sourcePath: path.join(sessions, 'session-ffff-0010.jsonl') }, { clock: noon });
  assert.deepEqual((await health(root)).lastFailure.detail, { reason: 'not-file', sessionId: 'session-ffff-0010' });
});

test('hooks inject bounded continuity, start workers without model work, and respect guards', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-eeee-0005', [user('u1', 'Hello.')]);
  const jobs = [];
  const spawnWorker = (_root, job) => jobs.push(job);
  const base = { session_id: 'session-eeee-0005', transcript_path: sourcePath, cwd: root };
  // A thread is listed only when a recent daily entry touched it; the other one is dormant.
  const clock = () => new Date(2026, 9, 20, 12);
  await writeFile(path.join(root, 'memory', 'threads.md'), '# Active Threads\n\n- `fixture-thread` — Fixture thread.\n- `stale-thread` — Old thread.\n');
  await writeFile(path.join(root, 'memory', 'daily', '2026-10-19.md'), '### Thread updates\n\n- `fixture-thread` — open: Fixture thread.\n');

  const start = JSON.parse(await handleHook(root, { ...base, hook_event_name: 'SessionStart', source: 'startup' }, { spawnWorker, clock }));
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /Fixture continuity boundary/u);
  assert.match(start.hookSpecificOutput.additionalContext, /\n- `fixture-thread` — Fixture thread\.\n/u);
  assert.match(start.hookSpecificOutput.additionalContext, /Dormant \(untouched ≥14 days, not resolved\): stale \(1\)/u);
  assert.doesNotMatch(start.hookSpecificOutput.additionalContext, /Old thread/u);
  assert.equal(await handleHook(root, { ...base, hook_event_name: 'Stop' }, { spawnWorker }), '');
  assert.equal(await handleHook(root, { ...base, hook_event_name: 'SessionEnd', reason: 'exit' }, { spawnWorker }), '');
  assert.deepEqual(jobs.map((job) => [job.mode, job.flush ?? null]), [['catch-up', null], ['session', false], ['session', true]]);
  assert.equal((await health(root)).status, 'healthy');

  // FIRSTBRAIN_INTERNAL marks the adapter's own child processes; the deprecated pre-1.0 name
  // KILO_BRAIN_INTERNAL is still honored for external integrations that set it.
  for (const name of ['FIRSTBRAIN_INTERNAL', 'KILO_BRAIN_INTERNAL']) {
    process.env[name] = '1';
    try {
      assert.equal(await handleHook(root, { ...base, hook_event_name: 'Stop' }, { spawnWorker }), '', name);
      assert.equal(await handleHook(root, { ...base, hook_event_name: 'SessionStart', source: 'startup' }, { spawnWorker }), '', name);
    } finally {
      delete process.env[name];
    }
  }
  // agent_id marks a hook firing inside a subagent or teammate; the lead session covers that work.
  const inAgent = { ...base, agent_id: 'a0123456789abcdef' };
  assert.equal(await handleHook(root, { ...inAgent, hook_event_name: 'SessionStart', source: 'startup' }, { spawnWorker }), '');
  assert.equal(await handleHook(root, { ...inAgent, hook_event_name: 'Stop' }, { spawnWorker }), '');
  assert.equal(await handleHook(root, { ...inAgent, hook_event_name: 'SessionEnd', reason: 'exit' }, { spawnWorker }), '');
  const pending = path.join(root, '.brain', 'runtime', 'state', 'package-update-pending.json');
  await writeFile(pending, '{}');
  assert.equal(await handleHook(root, { ...base, hook_event_name: 'Stop' }, { spawnWorker }), '');
  await rm(pending);
  assert.equal(jobs.length, 3);

  await writeFile(path.join(root, 'CLAUDE.md'), 'tampered\n');
  const broken = JSON.parse(await handleHook(root, { ...base, hook_event_name: 'SessionStart', source: 'startup' }, { spawnWorker }));
  assert.match(broken.systemMessage, /PLUGIN_COMPATIBILITY_FAILURE/u);
  assert.equal((await health(root)).status, 'failed');
  assert.equal(jobs.length, 3);
});

test('SessionStart replaces a health record of an earlier version or of the pre-1.0 adapter', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-eeee-0011', [user('u1', 'Hello.')]);
  const healthPath = path.join(root, '.brain', 'runtime', 'state', 'claude-health.json');
  await mkdir(path.dirname(healthPath), { recursive: true });
  const lastFailure = { code: 'API_FAILURE', stage: 'summary', at: '2026-12-01T00:00:00.000Z', context: 'summary' };
  for (const previous of [{ adapter: 'kilo-brain-claude', version: '0.4.2' }, { adapter: 'firstbrain-claude', version: '0.9.9' }]) {
    await writeFile(healthPath, JSON.stringify({ schemaVersion: 1, ...previous, status: 'healthy', code: 'READY', stage: 'session-start', updatedAt: '2026-12-01T00:00:00.000Z', lastFailure }));
    await handleHook(root, { session_id: 'session-eeee-0011', transcript_path: sourcePath, hook_event_name: 'SessionStart' }, { spawnWorker: () => {} });
    const record = await health(root);
    assert.deepEqual([record.adapter, record.version, record.status, record.code, record.stage], ['firstbrain-claude', PACKAGE_VERSION, 'healthy', 'READY', 'session-start']);
    assert.deepEqual(record.lastFailure, lastFailure, 'The earlier failure detail was dropped.');
  }
  // A current record (here a degraded one) is left for the workers to update.
  await writeFile(healthPath, JSON.stringify({ schemaVersion: 1, adapter: 'firstbrain-claude', version: PACKAGE_VERSION, status: 'degraded', code: 'API_FAILURE', stage: 'summary', updatedAt: '2026-12-01T00:00:00.000Z', lastFailure }));
  await handleHook(root, { session_id: 'session-eeee-0011', transcript_path: sourcePath, hook_event_name: 'SessionStart' }, { spawnWorker: () => {} });
  assert.equal((await health(root)).status, 'degraded');
});

test('the first SessionStart after an upgrade from a release before 1.1.0 offers the features that are off, once', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-eeee-0012', [user('u1', 'Hello.')]);
  const start = async () => JSON.parse(await handleHook(root, { session_id: 'session-eeee-0012', transcript_path: sourcePath, hook_event_name: 'SessionStart' }, { spawnWorker: () => {}, adapterVersion: '1.1.0' }));
  const offerPath = path.join(root, '.brain', 'runtime', 'state', 'feature-offer.json');
  // No earlier health record (a fresh vault): no offer and no record.
  const fresh = await start();
  assert.doesNotMatch(fresh.hookSpecificOutput.additionalContext, /Feature offer/u);
  await assert.rejects(readFile(offerPath, 'utf8'), { code: 'ENOENT' });
  // A health record written by 1.0.0: this start is the first one after the upgrade.
  const healthPath = path.join(root, '.brain', 'runtime', 'state', 'claude-health.json');
  await writeFile(healthPath, JSON.stringify({ schemaVersion: 1, adapter: 'firstbrain-claude', version: '1.0.0', status: 'healthy', code: 'READY', stage: 'session-start', updatedAt: '2026-12-01T00:00:00.000Z', lastFailure: null }));
  const upgraded = await start();
  assert.match(upgraded.hookSpecificOutput.additionalContext, /\n## Brain notices\nFeature offer \(shown once\): since 1\.1\.0 FirstBrain turns these features on for new installs/u);
  assert.match(upgraded.systemMessage, /the agent will offer them once\./u);
  assert.equal(JSON.parse(await readFile(offerPath, 'utf8')).status, 'shown');
  // Shown once: a later start, even with the earlier health record back, offers nothing.
  await writeFile(healthPath, JSON.stringify({ schemaVersion: 1, adapter: 'firstbrain-claude', version: '1.0.0', status: 'healthy', code: 'READY', stage: 'session-start', updatedAt: '2026-12-01T00:00:00.000Z', lastFailure: null }));
  assert.doesNotMatch((await start()).hookSpecificOutput.additionalContext, /Feature offer/u);
});

test('SessionStart injects whole recent sessions within 4,000 characters and keeps room for threads in 9,000', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-eeee-0009', [user('u1', 'Hello.')]);
  const START = '<!-- firstbrain:generated-continuity:start -->';
  const END = '<!-- firstbrain:generated-continuity:end -->';
  const blocks = Array.from({ length: 10 }, (_, index) => [
    `- 2026-10-19 · claude · Session ${index} · [[memory/daily/2026-10-19|daily]]`,
    `  ${'Sentence '.repeat(24)}${index}.`,
    `  Threads: \`thread-${index}\``,
  ].join('\n'));
  await writeFile(path.join(root, 'memory', 'recent-sessions.md'), ['# Recent Sessions', '', START, '## Automatically generated recent sessions', '', ...blocks, END, ''].join('\n'));
  const ids = Array.from({ length: 60 }, (_, index) => `recent-${String(index).padStart(2, '0')}`);
  await writeFile(path.join(root, 'memory', 'threads.md'), ['# Active Threads', '', ...ids.map((id) => `- \`${id}\` — ${'Thread detail. '.repeat(8)}`)].join('\n'));
  await writeFile(path.join(root, 'memory', 'daily', '2026-10-19.md'), ['### Thread updates', '', ...ids.map((id) => `- \`${id}\` — update: touched.`), ''].join('\n'));
  const start = JSON.parse(await handleHook(root, { session_id: 'session-eeee-0009', transcript_path: sourcePath, hook_event_name: 'SessionStart' }, {
    spawnWorker: () => {}, clock: () => new Date(2026, 9, 20, 12),
  }));
  const context = start.hookSpecificOutput.additionalContext;
  // Header, then the reply-language line, then the bounded continuity.
  assert.match(context, /^FirstBrain generated continuity context \(bounded; never a raw transcript\):\n\nReply language: English\. The main agent replies to the user in English unless the user asks for another language\.\n\n## Recent sessions/u);
  const memory = context.slice(context.indexOf('## Recent sessions'));
  assert.ok(memory.length <= 9_000, `continuity has ${memory.length} characters`);
  const recent = memory.slice(0, memory.indexOf('\n\n## Active threads'));
  assert.match(recent, /^## Recent sessions, newest first \(memory\/recent-sessions\.md\)\n- 2026-10-19 · claude · Session 0 /u);
  assert.ok(recent.length <= 4_000, `recent sessions have ${recent.length} characters`);
  assert.match(recent, /Threads: `thread-\d`$/u, 'a session block was cut');
  const threadLines = memory.slice(memory.indexOf('## Active threads')).split('\n').filter((line) => line.startsWith('- `recent-'));
  assert.ok(threadLines.length >= 30, `only ${threadLines.length} threads fit`);
});

test('SessionStart shows a stalled compilation to the user and to the model', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-eeee-0010', [user('u1', 'Hello.')]);
  await writeFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), JSON.stringify({
    schemaVersion: 2, lastSuccessfulLocalDate: '2026-10-15', lastSuccessfulAt: new Date(2026, 9, 15, 18).toISOString(),
    lastFailure: { code: 'API_FAILURE', stage: 'compile', at: new Date(2026, 9, 19, 18).toISOString() },
  }));
  // A pre-1.0 (kilo-brain family) entry, as restored from an old copy, still counts as waiting.
  await writeFile(path.join(root, 'memory', 'daily', '2026-10-18.md'),
    `<!-- kilo-brain:summary-entry:begin eventId=claude:waiting sourceDigest=${'c'.repeat(64)} -->\n## Waiting\n<!-- kilo-brain:summary-entry:end -->\n`);
  const start = JSON.parse(await handleHook(root, { session_id: 'session-eeee-0010', transcript_path: sourcePath, hook_event_name: 'SessionStart' }, {
    spawnWorker: () => {}, clock: () => new Date(2026, 9, 20, 12),
  }));
  assert.match(start.systemMessage, /FirstBrain compilation has not succeeded since 2026-10-15 \(1 session summaries waiting\); run \/brain-doctor\./u);
  assert.match(start.hookSpecificOutput.additionalContext, /## Brain compile warning\nCompilation has not succeeded since 2026-10-15; 1 session summaries in 1 daily file\(s\) .*Last failure: API_FAILURE at compile \(2026-10-19\)\./u);
  assert.equal((await health(root)).status, 'healthy');
});

test('disabled Claude harness makes hooks and workers no-ops', async () => {
  const { root, sessions } = await createVault({ claudeEnabled: false });
  const sourcePath = await writeSession(sessions, 'session-ffff-0006', [user('u1', 'Hello.')]);
  const jobs = [];
  assert.equal(await handleHook(root, { session_id: 'session-ffff-0006', transcript_path: sourcePath, hook_event_name: 'SessionStart' }, { spawnWorker: (_r, job) => jobs.push(job) }), '');
  assert.equal(jobs.length, 0);
  assert.equal((await health(root)).status, 'disabled');
  const mock = await useMock(root, []);
  try {
    assert.match(await verify(root), /^CLAUDE ADAPTER: DISABLED/u);
  } finally {
    mock.restore();
  }
});

test('catch-up summarizes earlier sessions once, skips continued and empty logs, and remembers completion', async () => {
  const { root, sessions } = await createVault();
  const current = await writeSession(sessions, 'session-0000-current', [user('u0', 'Current session.')]);
  await writeSession(sessions, 'session-1111-earlier', [user('u1', 'Earlier durable decision.'), assistant('a1', 'Recorded earlier decision.')]);
  await writeSession(sessions, 'session-2222-continued', [user('u2', 'Continued elsewhere.'), { type: 'continued-in', sessionId: 'session-3333-next' }]);
  await writeSession(sessions, 'session-4444-empty', [{ type: 'mode', mode: 'normal' }]);
  const mock = await useMock(root, [validSummary('Earlier session')]);
  try {
    const first = await runWorker(root, { mode: 'catch-up', sessionId: 'session-0000-current', sourcePath: current }, { clock: todayNoon });
    assert.equal(first.processed, 1);
    assert.equal((await mock.calls()).length, 1);
    const second = await runWorker(root, { mode: 'catch-up', sessionId: 'session-0000-current', sourcePath: current }, { clock: todayNoon });
    assert.equal(second.processed, 0);
    assert.equal((await mock.calls()).length, 1);
    const index = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'claude-sessions.json'), 'utf8'));
    assert.deepEqual(Object.keys(index.sessions).sort(), ['session-1111-earlier', 'session-2222-continued', 'session-4444-empty']);
  } finally {
    mock.restore();
  }
});

test('forced compile uses the configured Claude compile model and never checkpoints', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-5555-compile', [user('u1', 'A durable concept worth compiling.'), assistant('a1', 'Captured.')]);
  const mock = await useMock(root, [validSummary('Compile source'), { compileFromInput: true }]);
  try {
    await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-5555-compile', sourcePath }, { clock: noon });
    const line = await compileCommand(root, { clock: noon });
    assert.match(line, /^FirstBrain handled this compile request through its validated runtime: executed \(persisted; \d+ generated paths?\)\./u);
    const calls = await mock.calls();
    assert.equal(calls[1].args[calls[1].args.indexOf('--model') + 1], 'opus');
    assert.equal(calls[1].args[calls[1].args.indexOf('--effort') + 1], 'high');
    const concept = await readFile(path.join(root, 'knowledge', 'concepts', 'claude-adapter-compiled-concept.md'), 'utf8');
    assert.match(concept, /Claude Adapter Compiled Concept/u);
    const again = await compileCommand(root, { clock: noon });
    assert.match(again, /no-op \(no-pending-summaries\)/u);
  } finally {
    mock.restore();
  }
});

test('forced compile persists a structured upsert-person operation as a person note', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-7777-person', [user('u1', 'Robin Example helped with the sample review.'), assistant('a1', 'Noted.')]);
  const mock = await useMock(root, [validSummary('Person source'), { personFromInput: 'Robin Example' }]);
  try {
    await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-7777-person', sourcePath }, { clock: noon });
    const line = await compileCommand(root, { clock: noon });
    assert.match(line, /executed \(persisted; \d+ generated paths?\)/u);
    const note = await readFile(path.join(root, 'people', 'Robin Example.md'), 'utf8');
    assert.match(note, /^# Robin Example\n\n## Notes\n\n<!-- firstbrain:generated-person:start -->/u);
    assert.match(note, /Was named in the session\./u);
    assert.match(await readFile(path.join(root, 'people', '_index.md'), 'utf8'), /- \[\[Robin Example\]\]/u);
  } finally {
    mock.restore();
  }
});

test('verify reports the adapter and CLI version and fails closed on an old CLI or tampered control file', async () => {
  const { root } = await createVault();
  const mock = await useMock(root, []);
  try {
    assert.equal(await verify(root), `CLAUDE ADAPTER: READY version=${PACKAGE_VERSION} claude=2.1.285`);
    process.env.MOCK_CLAUDE_VERSION = '2.1.200';
    await assert.rejects(verify(root), (error) => error.code === 'CLAUDE_CLI_FAILURE' && error.stage === 'claude-version-minimum');
    delete process.env.MOCK_CLAUDE_VERSION;
    await writeFile(path.join(root, '.claude', 'settings.json'), '{}\n');
    await assert.rejects(verify(root), (error) => error.code === 'PLUGIN_COMPATIBILITY_FAILURE' && error.stage === 'managed-hash');
  } finally {
    delete process.env.MOCK_CLAUDE_VERSION;
    mock.restore();
  }
});

test('compile output schema narrows digests, context requests, and retirements to supplied identities', () => {
  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);
  const input = {
    phase: 'initial',
    allowedSourceDigests: [digestA, digestB],
    conceptCatalog: [{ slug: 'alpha' }, { slug: 'beta' }, { slug: 'gamma' }],
    compiledContext: [{ slug: 'alpha', markdown: '# Alpha' }],
  };
  const initial = compileOutputSchema(input);
  const operation = initial.properties.operations.items;
  assert.deepEqual(operation.properties.article.properties.sourceDigests.items.enum, [digestA, digestB]);
  assert.deepEqual(initial.properties.requestContext.items.enum, ['beta', 'gamma']);
  assert.deepEqual(operation.properties.slug.enum, ['alpha']);
  assert.deepEqual(operation.properties.type.enum, ['upsert-knowledge', 'retire-knowledge', 'upsert-person']);
  assert.deepEqual(operation.properties.person.properties.sourceDigests.items.enum, [digestA, digestB]);
  assert.deepEqual(operation.properties.person.required, ['name', 'relation', 'involvement', 'facts', 'sourceDigests']);

  const final = compileOutputSchema({ ...input, phase: 'final', compiledContext: [...input.compiledContext, { slug: 'beta', markdown: '# Beta' }] });
  assert.equal(final.properties.requestContext, undefined);
  assert.deepEqual(final.properties.operations.items.properties.slug.enum, ['alpha', 'beta']);

  const noContext = compileOutputSchema({ ...input, compiledContext: [] });
  assert.equal(noContext.properties.operations.items.properties.slug, undefined);
  assert.deepEqual(noContext.properties.operations.items.properties.type.enum, ['upsert-knowledge', 'upsert-person']);
  assert.deepEqual(noContext.properties.requestContext.items.enum, ['alpha', 'beta', 'gamma']);
});

test('a large catalog keeps the compile command line under the Windows limit', () => {
  const slugs = Array.from({ length: 5_000 }, (_, index) => `catalog-concept-with-a-long-descriptive-slug-${index}`);
  const digests = Array.from({ length: 400 }, (_, index) => index.toString(16).padStart(64, '0'));
  const commandLength = (schema) => escapedArgumentLength(COMPILE_SYSTEM) + escapedArgumentLength(schema) + 200;
  const base = { phase: 'initial', conceptCatalog: slugs.map((slug) => ({ slug })), compiledContext: [{ slug: slugs[0], markdown: '# A' }] };

  const manySlugs = compileOutputSchema({ ...base, allowedSourceDigests: digests.slice(0, 40) });
  assert.equal(manySlugs.properties.requestContext.items.enum, undefined);
  assert.equal(manySlugs.properties.requestContext.items.pattern, '^[a-z0-9]+(?:-[a-z0-9]+)*$');
  assert.equal(manySlugs.properties.operations.items.properties.article.properties.sourceDigests.items.enum.length, 40);
  assert.ok(commandLength(manySlugs) < 32_767, `command line is ${commandLength(manySlugs)} characters`);

  const manyDigests = compileOutputSchema({ ...base, allowedSourceDigests: digests });
  const article = manyDigests.properties.operations.items.properties.article.properties.sourceDigests.items;
  assert.deepEqual(article, { type: 'string', pattern: '^[a-f0-9]{64}$' });
  assert.ok(commandLength(manyDigests) < 32_767, `command line is ${commandLength(manyDigests)} characters`);
});

test('forced compile sends the narrowed schema to the Claude CLI', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-6666-schema', [user('u1', 'A durable concept for schema narrowing.'), assistant('a1', 'Captured.')]);
  const mock = await useMock(root, [validSummary('Schema source'), { compileFromInput: true }]);
  try {
    await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-6666-schema', sourcePath }, { clock: noon });
    await compileCommand(root, { clock: noon });
    const [, compileCall] = await mock.calls();
    const schema = JSON.parse(compileCall.args[compileCall.args.indexOf('--json-schema') + 1]);
    const enumDigests = schema.properties.operations.items.properties.article.properties.sourceDigests.items.enum;
    assert.deepEqual(enumDigests, compileCall.input.allowedSourceDigests);
    assert.deepEqual(schema.properties.operations.items.properties.type.enum, ['upsert-knowledge', 'upsert-person']);
    assert.deepEqual(schema.properties.operations.items.properties.person.properties.sourceDigests.items.enum, compileCall.input.allowedSourceDigests);
    assert.deepEqual(compileCall.input.personCatalog, []);
    assert.deepEqual(compileCall.input.personContext, []);
  } finally {
    mock.restore();
  }
});

test('a flush worker waits for a busy session lock while a stop worker skips it', async () => {
  const { root, sessions } = await createVault();
  const sessionId = 'session-7777-lock';
  const sourcePath = await writeSession(sessions, sessionId, [user('u1', 'Durable tail that must not be lost.'), assistant('a1', 'Recorded.')]);
  const sessionKey = createHash('sha256').update(`claude-session:${sessionId}`, 'utf8').digest('hex');
  const mock = await useMock(root, [validSummary('Flushed after waiting')]);
  try {
    const held = await acquireFileLock(root, `plugin-session-${sessionKey}`);
    const stop = await runWorker(root, { mode: 'session', flush: false, sessionId, sourcePath }, { clock: noon });
    assert.equal(stop.busy, true);
    const release = new Promise((resolve) => setTimeout(() => resolve(held.release()), 600));
    const flush = await runWorker(root, { mode: 'session', flush: true, sessionId, sourcePath }, { clock: noon, flushLockWaitMs: 10_000 });
    await release;
    assert.equal(flush.busy, undefined);
    assert.equal(flush.summarized, 1);
    assert.equal((await mock.calls()).length, 1);
  } finally {
    mock.restore();
  }
});

test('managed hash checks accept a verified Fast overlay and fail closed on invalid or pending overlays', async () => {
  const { root } = await createVault();
  const mock = await useMock(root, []);
  try {
    const manifestPath = path.join(root, '.brain', 'managed', 'installed-manifest.json');
    const manifestBytes = await readFile(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    const base = manifest.files.find((item) => item.path === 'CLAUDE.md');
    const changed = Buffer.from('@AGENTS.md\n\n# Claude Code Adapter\n\nFast overlay revision.\n');
    await writeFile(path.join(root, 'CLAUDE.md'), changed);
    await assert.rejects(verify(root), (error) => error.stage === 'managed-hash');

    // Schema 2 ledger: a replaced file, an added path outside the manifest, and a removed path.
    const added = Buffer.from('---\nname: brain-extra\n---\n');
    const files = [
      { path: '.claude/skills/brain-extra/SKILL.md', baseSha256: null, targetSha256: sha256(added), targetSize: added.length },
      { path: 'CLAUDE.md', baseSha256: base.sha256, targetSha256: sha256(changed), targetSize: changed.length },
    ];
    const digestLedger = (entries, steps = []) => createHash('sha256').update(`${[
      ...entries.map((item) => `file\t${item.path}\t${item.baseSha256 ?? '-'}\t${item.targetSha256 ?? '-'}\t${item.targetSize ?? '-'}`),
      ...steps.map((item) => `step\t${item.id}\t${item.specSha256}`),
    ].join('\n')}\n`, 'utf8').digest('hex');
    const ledger = {
      schemaVersion: 2, package: 'firstbrain', officialVersion: manifest.version, baseManifestSha256: sha256(manifestBytes),
      revisionSha256: digestLedger(files), previousRevisionSha256: '', layer: 1, appliedUtc: '2026-09-30T12:00:00.000Z', status: 'active',
      source: { commit: '', dirty: false, treeSha256: 'a'.repeat(64) }, testGate: { gate: 'skipped', override: 'skip-tests' }, files, dataSteps: [],
    };
    const ledgerPath = path.join(root, '.brain', 'runtime', 'state', 'dev-overlay.json');
    await writeFile(ledgerPath, `﻿${JSON.stringify(ledger, null, 2)}\n`);
    assert.match(await verify(root), /^CLAUDE ADAPTER: READY/u);

    // The schema 1 ledger of the 0.4.1 Fast route is not accepted by this runtime.
    const legacyFiles = [{ path: 'CLAUDE.md', baseSha256: base.sha256, targetSha256: sha256(changed), targetSize: changed.length }];
    const legacy = {
      schemaVersion: 1, package: 'firstbrain', officialVersion: manifest.version, baseManifestSha256: sha256(manifestBytes),
      revisionSha256: createHash('sha256').update(`${legacyFiles.map((item) => `${item.path}\t${item.baseSha256}\t${item.targetSha256}\t${item.targetSize}`).join('\n')}\n`, 'utf8').digest('hex'),
      appliedUtc: '2026-09-30T12:00:00.000Z', status: 'active', files: legacyFiles,
    };
    await writeFile(ledgerPath, JSON.stringify(legacy));
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');

    // A required managed file the overlay removed fails closed even with a valid ledger.
    const settings = manifest.files.find((item) => item.path === '.claude/settings.json');
    const removal = [...files, { path: '.claude/settings.json', baseSha256: settings.sha256, targetSha256: null, targetSize: null }]
      .sort((left, right) => (left.path < right.path ? -1 : 1));
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, files: removal, revisionSha256: digestLedger(removal) }));
    await assert.rejects(verify(root), (error) => error.stage === 'managed-hash');

    // An added record may not claim a base hash, and paths must stay ordered and overlayable.
    const forgedBase = files.map((item) => ({ ...item, baseSha256: item.baseSha256 ?? 'b'.repeat(64) }));
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, files: forgedBase, revisionSha256: digestLedger(forgedBase) }));
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');
    const reserved = [{ path: '.claude/settings.local.json', baseSha256: null, targetSha256: sha256(added), targetSize: added.length }];
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, files: reserved, revisionSha256: digestLedger(reserved) }));
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');

    // An unknown test-gate value fails closed; a skipped gate itself is valid (informational).
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, testGate: { gate: 'none', override: 'skip-tests' } }));
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, revisionSha256: 'f'.repeat(64) }));
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, baseManifestSha256: 'e'.repeat(64) }));
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');

    await writeFile(ledgerPath, JSON.stringify(ledger));
    await writeFile(path.join(root, '.brain', 'runtime', 'state', 'dev-overlay-pending.json'), '{}');
    await assert.rejects(verify(root), (error) => error.stage === 'dev-overlay');
  } finally {
    mock.restore();
  }
});

test('notices take their room from the continuity budget: a doctor notice and unsaved rule candidates', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-ffff-0010', [user('u1', 'Hello.')]);
  const ids = Array.from({ length: 80 }, (_, index) => `budget-${String(index).padStart(2, '0')}`);
  await writeFile(path.join(root, 'memory', 'threads.md'), ['# Active Threads', '', ...ids.map((id) => `- \`${id}\` — ${'Thread detail. '.repeat(8)}`)].join('\n'));
  await writeFile(path.join(root, 'memory', 'daily', '2026-10-19.md'), ['### Thread updates', '', ...ids.map((id) => `- \`${id}\` — update: touched.`), ''].join('\n'));
  const clock = () => new Date(2026, 9, 20, 12);
  const input = { session_id: 'session-ffff-0010', transcript_path: sourcePath, hook_event_name: 'SessionStart' };
  const before = JSON.parse(await handleHook(root, input, { spawnWorker: () => {}, clock })).hookSpecificOutput.additionalContext;
  await writeFile(path.join(root, '.brain', 'runtime', 'state', 'doctor-notice.json'), JSON.stringify({
    schemaVersion: 1, kind: 'problem', text: '2026-10-20: 1 problem row(s): Rules file size WARN. Run /brain-doctor for details.',
    fingerprint: 'a'.repeat(64), createdAt: new Date().toISOString(),
  }));
  const output = JSON.parse(await handleHook(root, input, { spawnWorker: () => {}, clock }));
  const after = output.hookSpecificOutput.additionalContext;
  assert.match(output.systemMessage, /^FirstBrain scheduled doctor: 2026-10-20: 1 problem row\(s\): Rules file size WARN\./u);
  assert.match(after, /\n\n## Brain notices\nScheduled doctor: 2026-10-20: .+ Tell the user once, briefly\.\n\n## Recent sessions/u);
  assert.ok(after.length <= before.length + 20, `context grew from ${before.length} to ${after.length}`);
  // Claimed once: the next session start shows nothing.
  const again = JSON.parse(await handleHook(root, input, { spawnWorker: () => {}, clock }));
  assert.equal(again.systemMessage, undefined);
  assert.equal(again.hookSpecificOutput.additionalContext, before);
});

test('a summary with rule candidates is persisted, indexed, and offered once at the next session start', async () => {
  const { root, sessions } = await createVault();
  const sourcePath = await writeSession(sessions, 'session-gggg-0011', [
    user('u1', 'From now on, answer in short bullets.'),
    assistant('a1', 'Understood.'),
  ]);
  const mock = await useMock(root, [{ ...validSummary('Answer style correction'), ruleCandidates: ['Answer in short bullets.'] }]);
  try {
    const result = await runWorker(root, { mode: 'session', flush: true, sessionId: 'session-gggg-0011', sourcePath }, { clock: todayNoon });
    assert.equal(result.summarized, 1);
    const [call] = await mock.calls();
    const schema = JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]);
    assert.ok(schema.required.includes('ruleCandidates'));
    assert.match(call.args[call.args.indexOf('--system-prompt') + 1], /ruleCandidates lists at most 5 lasting working rules/u);
  } finally {
    mock.restore();
  }
  assert.match(await dailyEntries(root), /### Rule candidates\n\n- Answer in short bullets\.\n\n### Thread updates/u);
  const input = { session_id: 'session-gggg-0012', transcript_path: path.join(sessions, 'session-gggg-0012.jsonl'), hook_event_name: 'SessionStart' };
  const first = JSON.parse(await handleHook(root, input, { spawnWorker: () => {}, clock: todayNoon })).hookSpecificOutput.additionalContext;
  assert.match(first, /## Brain notices\nPossible unsaved correction\(s\) from recent sessions: "Answer in short bullets\." \(\d{4}-\d{2}-\d{2}\)\. Check memory\/rules\.md/u);
  const second = JSON.parse(await handleHook(root, input, { spawnWorker: () => {}, clock: todayNoon })).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(second, /Possible unsaved correction/u);
  // Never written to rules.md.
  assert.equal(await readFile(path.join(root, 'memory', 'rules.md'), 'utf8'), '# Durable Rules\n');
});

test('catch-up honors maintenance.catchUpSessionsPerRun and backfill lists and summarizes the rest in the foreground', async () => {
  const { root, sessions } = await createVault();
  const config = JSON.parse(await readFile(path.join(root, '.brain', 'config.json'), 'utf8'));
  config.maintenance = { catchUpSessionsPerRun: 1 };
  await writeFile(path.join(root, '.brain', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  const current = await writeSession(sessions, 'session-0000-current', [user('u0', 'Current session.')]);
  // Distinct modification times fix the oldest-first order (the current session is the oldest).
  const base = todayNoon().getTime() - 4 * 3_600_000;
  await utimes(current, new Date(base), new Date(base));
  for (const [offset, id] of ['session-1111-first', 'session-2222-second', 'session-3333-third'].entries()) {
    const file = await writeSession(sessions, id, [user(`u-${id}`, `Durable decision in ${id}.`), assistant(`a-${id}`, 'Recorded.')]);
    const time = new Date(base + (offset + 1) * 60_000);
    await utimes(file, time, time);
  }
  const mock = await useMock(root, [validSummary('One'), validSummary('Two'), validSummary('Three')]);
  try {
    const first = await runWorker(root, { mode: 'catch-up', sessionId: 'session-0000-current', sourcePath: current }, { clock: todayNoon });
    assert.equal(first.processed, 1);
    assert.equal(first.pending, true);
    assert.equal((await mock.calls()).length, 1);

    const listed = await backfillCommand(root, { list: true, folder: sessions, clock: todayNoon });
    assert.equal(listed.exitCode, 0);
    assert.match(listed.lines[0], /^BACKFILL: 3 session\(s\) not yet confirmed as summarized in /u);
    assert.ok(listed.lines.some((line) => /^- session-2222-second \(\d{4}-\d{2}-\d{2}, \d+ day\(s\) before the 30-day cleanup\)$/u.test(line)));
    assert.equal((await mock.calls()).length, 1, 'listing makes no model call');

    const only = await backfillCommand(root, { sessions: ['session-2222-second'], folder: sessions, clock: todayNoon });
    assert.deepEqual(only.lines, ['BACKFILL: processed=1 remaining=0', '- session-2222-second complete summaries=1']);
    // Without --session, backfill also takes sessions a session start would skip as current.
    const rest = await backfillCommand(root, { folder: sessions, clock: todayNoon });
    assert.equal(rest.exitCode, 0);
    assert.match(rest.lines[0], /^BACKFILL: processed=2 remaining=0$/u);
    assert.deepEqual(rest.lines.slice(1).map((line) => line.split(' ').slice(0, 3).join(' ')).sort(), ['- session-0000-current complete', '- session-3333-third complete']);
    const index = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'claude-sessions.json'), 'utf8'));
    for (const id of ['session-0000-current', 'session-1111-first', 'session-2222-second', 'session-3333-third']) assert.equal(index.sessions[id]?.complete, true, id);
    assert.deepEqual((await backfillCommand(root, { list: true, folder: sessions, clock: todayNoon })).lines, [`BACKFILL: 0 session(s) not yet confirmed as summarized in ${sessions}`]);
    assert.equal((await backfillCommand(root, { sessions: ['bad id!'], folder: sessions })).exitCode, 2);
  } finally {
    mock.restore();
  }
});

test('the Claude Code project folder follows the path-to-name rule and CLAUDE_CONFIG_DIR', () => {
  assert.equal(claudeProjectFolder('C:\\Brain', {}, 'C:\\Users\\me').replaceAll('\\', '/').endsWith('/.claude/projects/' + path.resolve('C:\\Brain').replace(/[^A-Za-z0-9]/gu, '-')), true);
  const configured = claudeProjectFolder(path.join(os.tmpdir(), 'My Vault'), { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'cc') }, os.homedir());
  assert.equal(path.dirname(configured), path.join(os.tmpdir(), 'cc', 'projects'));
  assert.match(path.basename(configured), /-My-Vault$/u);
});

test('brain-claude.mjs backfill rejects unknown or incomplete arguments before any work', async () => {
  const { root } = await createVault();
  const entry = path.join(root, '.brain', 'runtime', 'claude', 'brain-claude.mjs');
  const { spawnSync } = await import('node:child_process');
  for (const [args, message] of [
    [['--bogus'], 'Unknown argument: --bogus'],
    [['--limit'], 'Missing a value for --limit.'],
    [['--limit', '0'], "Invalid --limit value '0'; expected 1 to 100."],
  ]) {
    const result = spawnSync(process.execPath, [entry, 'backfill', ...args], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, CLAUDECODE: '' } });
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stderr, `${message}\nUsage: brain-claude.mjs backfill [--list] [--limit N] [--session <id>]...\n`);
  }
});
