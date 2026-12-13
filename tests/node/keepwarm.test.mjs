// Keep-warm (brain-keepwarm skill and claude/keepwarm.mjs): the keepWarm config block, transcript
// reading, busy detection, cache-lifetime math, the safety stops, the weekly brake with an injected
// usage reader, the on/off/status commands, and the hook loop. Fixtures and fake time only: no Claude
// Code session, no model call, no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import {
  KEEPWARM_PING,
  decideTick,
  isKeepWarmSessionId,
  keepWarmStateDirectory,
  parseTranscriptText,
  parseUsageOutput,
  readKeepWarmSettings,
  readTranscript,
  readWeeklyUsage,
  runCommand,
  runHook,
  testTtlMilliseconds,
} from '../../release/payload/.brain/runtime/claude/keepwarm.mjs';
import { testBrainAcceptedConfiguration, testBrainKeepWarmConfiguration } from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import { getPackageKeepWarmConfigFailures, testPackageManagedInstallPath } from '../../scripts/lib/package-common.mjs';

const SOURCE = path.resolve(import.meta.dirname, '..', '..');
const PAYLOAD = path.join(SOURCE, 'release', 'payload');
const MODULE = path.join(PAYLOAD, '.brain', 'runtime', 'claude', 'keepwarm.mjs');
const SKILL = path.join(PAYLOAD, '.claude', 'skills', 'brain-keepwarm', 'SKILL.md');
const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const T0 = Date.parse('2026-01-05T10:00:00.000Z');
const SETTINGS = { ...runtime.KEEPWARM_DEFAULTS };

const scratch = mkdtempSync(path.join(os.tmpdir(), 'keepwarm-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
function freshDirectory(name) {
  counter += 1;
  const dir = path.join(scratch, `${name}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// --- Transcript fixtures (the line shapes Claude Code writes) ---

const apiRequest = (at, { ttl = '1h', querySource = 'repl_main_thread', cache = true } = {}) => JSON.stringify({
  type: 'api-request',
  timestamp: new Date(at).toISOString(),
  querySource,
  ...(cache ? { cacheControl: [{ type: 'system' }, { value: { type: 'ephemeral', ttl } }] } : {}),
});
const usage = (read, created = 0, input = 5) => ({ cache_read_input_tokens: read, cache_creation_input_tokens: created, input_tokens: input, output_tokens: 3 });
const assistant = (tokens, { tool = false, sidechain = false } = {}) => JSON.stringify({
  type: 'assistant',
  ...(sidechain ? { isSidechain: true } : {}),
  message: { model: 'claude-test', usage: tokens, content: tool ? [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] : [{ type: 'text', text: 'done' }] },
});
const user = (text = 'hello') => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const toolResult = () => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
const compactBoundary = () => JSON.stringify({ type: 'system', subtype: 'compact_boundary' });

function writeTranscript(lines) {
  const file = path.join(freshDirectory('transcript'), 'session.jsonl');
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

// An idle session whose last main request started at T0 with a 1-hour cache.
const idleLines = () => [user(), apiRequest(T0 - 20 * MINUTE), assistant(usage(40_000, 2_000)), user('next'), apiRequest(T0), assistant(usage(42_000, 500))];

// --- Configuration ---

test('the keepWarm config block is validated alike by the runtime, the doctor, and the package scripts', () => {
  const cases = [
    [{}, true],
    [{ maxHours: null, weeklyLimitPercent: null, wakeBeforeExpiryMinutes: 5, pollSeconds: 30 }, true],
    [{ maxHours: 8, weeklyLimitPercent: 92.5, wakeBeforeExpiryMinutes: 2.5, pollSeconds: 5 }, true],
    [{ maxHours: 720, weeklyLimitPercent: 100, wakeBeforeExpiryMinutes: 30, pollSeconds: 300 }, true],
    [{ maxHours: 0 }, false],
    [{ maxHours: 721 }, false],
    [{ weeklyLimitPercent: 0 }, false],
    [{ weeklyLimitPercent: 101 }, false],
    [{ weeklyLimitPercent: '90' }, false],
    [{ wakeBeforeExpiryMinutes: 0.5 }, false],
    [{ wakeBeforeExpiryMinutes: null }, false],
    [{ pollSeconds: 4 }, false],
    [{ pollSeconds: 30.5 }, false],
    [{ enabled: true }, false],
    [{ testTtlMinutes: 10 }, false],
    [[], false],
    [null, false],
  ];
  for (const [value, valid] of cases) {
    assert.equal(runtime.isValidKeepWarmConfig(value), valid, JSON.stringify(value));
    assert.equal(testBrainKeepWarmConfiguration(value), valid, JSON.stringify(value));
    assert.deepEqual(getPackageKeepWarmConfigFailures({ keepWarm: value }), valid ? [] : ['keep-warm settings'], JSON.stringify(value));
  }
  assert.deepEqual(getPackageKeepWarmConfigFailures({}), []);
  const config = JSON.parse(readFileSync(path.join(PAYLOAD, '.brain', 'config.json'), 'utf8'));
  assert.equal(config.keepWarm, undefined, 'The seed configuration must not turn anything on.');
  assert.deepEqual(testBrainAcceptedConfiguration({ ...config, keepWarm: { maxHours: 8 } }), []);
  assert.match(testBrainAcceptedConfiguration({ ...config, keepWarm: { maxHours: -1 } }).join(';'), /keepWarm must be absent/u);
  assert.doesNotThrow(() => runtime.assertAcceptedConfig({ ...config, keepWarm: { weeklyLimitPercent: 90 } }));
  assert.throws(() => runtime.assertAcceptedConfig({ ...config, keepWarm: { pollSeconds: 1 } }), /keepWarm must be absent/u);
  assert.equal(runtime.KEEPWARM_REQUIREMENT.length > 0, true);
  assert.deepEqual(runtime.keepWarmSettings({ keepWarm: { maxHours: 4 } }), { ...runtime.KEEPWARM_DEFAULTS, maxHours: 4 });
  assert.deepEqual(runtime.keepWarmSettings({ keepWarm: { maxHours: 0 } }), { ...runtime.KEEPWARM_DEFAULTS });
  assert.deepEqual(runtime.KEEPWARM_DEFAULTS, { maxHours: null, weeklyLimitPercent: null, wakeBeforeExpiryMinutes: 5, pollSeconds: 30 });

  const schema = JSON.parse(readFileSync(path.join(PAYLOAD, '.brain', 'runtime', 'schemas', 'config.schema.json'), 'utf8'));
  assert.deepEqual(Object.keys(schema.properties.keepWarm.properties).sort(), Object.keys(runtime.KEEPWARM_DEFAULTS).sort());
  assert.equal(schema.properties.keepWarm.additionalProperties, false);
});

test('the settings are read from the vault configuration, with defaults for a missing or invalid block', () => {
  const vault = freshDirectory('vault');
  assert.deepEqual(readKeepWarmSettings(vault), SETTINGS, 'missing configuration');
  mkdirSync(path.join(vault, '.brain'));
  writeFileSync(path.join(vault, '.brain', 'config.json'), `﻿${JSON.stringify({ keepWarm: { maxHours: 6, pollSeconds: 10 } })}`);
  assert.deepEqual(readKeepWarmSettings(vault), { ...SETTINGS, maxHours: 6, pollSeconds: 10 });
  writeFileSync(path.join(vault, '.brain', 'config.json'), JSON.stringify({ keepWarm: { maxHours: 'all day' } }));
  assert.deepEqual(readKeepWarmSettings(vault), SETTINGS);
  writeFileSync(path.join(vault, '.brain', 'config.json'), '{ not json');
  assert.deepEqual(readKeepWarmSettings(vault), SETTINGS);
  assert.equal(testTtlMilliseconds({}), null);
  assert.equal(testTtlMilliseconds({ FIRSTBRAIN_KEEPWARM_TEST_TTL_MINUTES: '3' }), 3 * MINUTE);
  assert.equal(testTtlMilliseconds({ FIRSTBRAIN_KEEPWARM_TEST_TTL_MINUTES: 'x' }), null);
});

// --- Transcript reading and busy detection ---

test('the transcript yields main-conversation requests with their cache lifetime and usage', () => {
  const lines = [
    user(),
    apiRequest(T0 - 30 * MINUTE),
    assistant(usage(10_000, 1_000)),
    apiRequest(T0 - 29 * MINUTE, { querySource: 'compact' }), // a side request: ignored
    assistant(usage(1, 1), { sidechain: true }), // a subagent line: ignored
    compactBoundary(),
    apiRequest(T0 - 10 * MINUTE, { ttl: '5m', querySource: 'sdk' }),
    assistant(usage(0, 12_000)),
    'not json "assistant"',
    apiRequest(T0, { cache: false }),
    assistant(usage(0, 0, 900)),
  ];
  const { requests, busy } = parseTranscriptText(lines.join('\n'), T0 + MINUTE);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map((request) => request.ttl), [HOUR, 5 * MINUTE, null]);
  assert.deepEqual(requests.map((request) => request.compacted), [false, true, false]);
  assert.equal(requests[0].usage.cache_read_input_tokens, 10_000);
  assert.equal(requests[1].usage.cache_creation_input_tokens, 12_000);
  assert.equal(busy, false);
});

test('busy means a request still generating or a tool still running', () => {
  // Generating: the newest request has no usage yet and its lifetime has not passed.
  const generating = [...idleLines(), user('more'), apiRequest(T0 + 5 * MINUTE)].join('\n');
  assert.equal(parseTranscriptText(generating, T0 + 6 * MINUTE).busy, true);
  // A request that never finished is not busy forever: after its lifetime it no longer counts.
  assert.equal(parseTranscriptText(generating, T0 + 5 * MINUTE + HOUR).busy, false);
  // A tool is running: the newest main message is an assistant tool_use.
  const tool = [...idleLines().slice(0, -1), assistant(usage(42_000), { tool: true })].join('\n');
  assert.equal(parseTranscriptText(tool, T0 + MINUTE).busy, true);
  // The tool result arrived: idle again.
  assert.equal(parseTranscriptText(`${tool}\n${toolResult()}`, T0 + MINUTE).busy, false);
  // A subagent's tool_use does not make the main conversation busy.
  assert.equal(parseTranscriptText([...idleLines(), assistant(usage(1), { tool: true, sidechain: true })].join('\n'), T0 + MINUTE).busy, false);
});

test('readTranscript reads a file from its end and treats a missing file as empty', () => {
  const file = writeTranscript(idleLines());
  const { requests, busy } = readTranscript(file, { now: T0 + MINUTE });
  assert.equal(requests.length, 2);
  assert.equal(busy, false);
  assert.deepEqual(readTranscript(path.join(scratch, 'missing.jsonl')), { requests: [], busy: false });
  // A transcript larger than the first read window still finds its newest requests.
  const padding = Array.from({ length: 1400 }, (_, index) => user(`${'x'.repeat(1000)} ${index}`));
  const large = writeTranscript([...padding, ...idleLines()]);
  assert.equal(readTranscript(large, { now: T0 + MINUTE }).requests.length, 2);
});

// --- Decisions ---

const onState = (extra = {}) => ({ on: true, armedAt: T0 - HOUR, pings: 0, ...extra });
const requestsAt = (now) => parseTranscriptText(idleLines().join('\n'), now);
const decide = (now, extra = {}) => decideTick({ ...requestsAt(now), state: onState(), settings: SETTINGS, now, ...extra });

test('the ping is due a few minutes before the cache expires, never while busy, never once cold', () => {
  assert.deepEqual(decide(T0 + 30 * MINUTE), { action: 'wait', pingAt: T0 + 55 * MINUTE });
  assert.equal(decide(T0 + 55 * MINUTE - 1).action, 'wait');
  assert.deepEqual(decide(T0 + 55 * MINUTE), { action: 'ping', before: 42_505 });
  assert.equal(decide(T0 + 59 * MINUTE).action, 'ping');
  // Busy inside the window: wait.
  assert.equal(decide(T0 + 56 * MINUTE, { busy: true }).action, 'wait');
  // Within 5 seconds of expiry, or past it: the cache is treated as cold and never pinged.
  assert.equal(decide(T0 + HOUR - 5_000).action, 'cold');
  assert.equal(decide(T0 + 3 * HOUR).action, 'cold');
  // wakeBeforeExpiryMinutes moves the window.
  assert.equal(decide(T0 + 49 * MINUTE, { settings: { ...SETTINGS, wakeBeforeExpiryMinutes: 12 } }).action, 'ping');
  // No request yet: nothing to do.
  assert.deepEqual(decideTick({ requests: [], busy: false, state: onState(), settings: SETTINGS, now: T0 }), { action: 'wait' });
});

test('the safety stops: 5-minute cache, no cache, hour limit', () => {
  const fiveMinute = parseTranscriptText([user(), apiRequest(T0, { ttl: '5m' }), assistant(usage(1000))].join('\n'), T0 + MINUTE);
  assert.equal(decideTick({ ...fiveMinute, state: onState(), settings: SETTINGS, now: T0 + MINUTE }).action, 'stop');
  assert.match(decideTick({ ...fiveMinute, state: onState(), settings: SETTINGS, now: T0 + MINUTE }).reason, /5 minutes/u);
  // The maintainer test lifetime lifts the 5-minute stop.
  assert.equal(decideTick({ ...fiveMinute, state: onState(), settings: SETTINGS, now: T0 + MINUTE, testTtlMs: 10 * MINUTE }).action, 'wait');
  const uncached = parseTranscriptText([user(), apiRequest(T0, { cache: false }), assistant(usage(0, 0, 900))].join('\n'), T0 + MINUTE);
  assert.match(decideTick({ ...uncached, state: onState(), settings: SETTINGS, now: T0 + MINUTE }).reason, /does not use the prompt cache/u);
  const limited = { ...SETTINGS, maxHours: 2 };
  assert.equal(decide(T0 + 30 * MINUTE, { settings: limited, state: onState({ armedAt: T0 - 90 * MINUTE + 1 }) }).action, 'wait');
  assert.deepEqual(decide(T0 + 30 * MINUTE, { settings: limited, state: onState({ armedAt: T0 - 90 * MINUTE }) }), { action: 'stop', reason: 'the 2-hour limit was reached' });
});

test('the self-check after a ping passes on a cache read and stops on a miss', () => {
  const beatAt = T0 + 55 * MINUTE;
  const check = { beatAt, before: 42_505 };
  const after = (lines, now = beatAt + MINUTE) => decideTick({ ...parseTranscriptText([...idleLines(), ...lines].join('\n'), now), state: onState({ check }), settings: SETTINGS, now });
  // Not answered yet: the ping request is still generating, so the timer waits.
  assert.equal(after([user('[keep-warm] ping'), apiRequest(beatAt + 1_000)]).action, 'wait');
  assert.deepEqual(after([user('[keep-warm] ping'), apiRequest(beatAt + 1_000), assistant(usage(42_500, 20))]), { action: 'checked' });
  const miss = after([user('[keep-warm] ping'), apiRequest(beatAt + 1_000), assistant(usage(0, 42_600))]);
  assert.equal(miss.action, 'checked');
  assert.match(miss.reason, /did not read the conversation from the cache \(read 0 of 42505 tokens\)/u);
  // A compaction rebuilds the cache, so a miss after it proves nothing.
  assert.deepEqual(after([compactBoundary(), apiRequest(beatAt + 1_000), assistant(usage(0, 9_000))]), { action: 'checked' });
  // A tiny conversation (below the cacheable minimum) is never judged.
  const tiny = decideTick({ ...parseTranscriptText([...idleLines(), apiRequest(beatAt + 1_000), assistant(usage(0, 900))].join('\n'), beatAt + MINUTE), state: onState({ check: { beatAt, before: 1000 } }), settings: SETTINGS, now: beatAt + MINUTE });
  assert.deepEqual(tiny, { action: 'checked' });
});

// --- Weekly usage reading ---

test('the usage output is read as known only with a readable weekly window', () => {
  const pretty = JSON.stringify({ five_hour: { utilization: 12, resets_at: '2026-01-05T12:00:00Z' }, seven_day: { utilization: 81.5, resets_at: '2026-01-09T00:00:00Z' } }, null, 2);
  assert.deepEqual(parseUsageOutput(pretty), { known: true, weekly: 81.5 });
  assert.deepEqual(parseUsageOutput(`note\n${JSON.stringify({ seven_day: { utilization: 40, resets_at: null } })}\n`), { known: true, weekly: 40 });
  assert.deepEqual(parseUsageOutput(JSON.stringify({ seven_day: { utilization: null, resets_at: null } })), { known: true, weekly: 0 });
  assert.equal(parseUsageOutput(JSON.stringify({ five_hour: { utilization: 1 } })).known, false);
  assert.equal(parseUsageOutput(JSON.stringify({ seven_day: { utilization: '90' } })).known, false);
  assert.equal(parseUsageOutput('Usage: brain-claude.mjs hook|worker').known, false);
  assert.equal(parseUsageOutput('').known, false);
});

test('the default usage reader treats a missing command or a failure as unknown', async () => {
  const dir = freshDirectory('reader');
  const missing = path.join(dir, 'missing-command.mjs');
  writeFileSync(missing, "process.stderr.write('Usage: brain-claude.mjs hook\\n'); process.exit(2);\n");
  assert.deepEqual(await readWeeklyUsage({ script: missing }), { known: false, reason: 'exit 2' });
  const working = path.join(dir, 'working.mjs');
  writeFileSync(working, `if (process.argv[2] !== 'usage' || process.argv[3] !== '--json') process.exit(3);\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ five_hour: { utilization: 3, resets_at: null }, seven_day: { utilization: 64, resets_at: null } }))});\n`);
  assert.deepEqual(await readWeeklyUsage({ script: working }), { known: true, weekly: 64 });
  const slow = path.join(dir, 'slow.mjs');
  writeFileSync(slow, 'setTimeout(() => {}, 10000);\n');
  assert.deepEqual(await readWeeklyUsage({ script: slow, timeoutMs: 300 }), { known: false, reason: 'timed out' });
  assert.equal((await readWeeklyUsage({ script: path.join(dir, 'absent.mjs') })).known, false);
});

// --- Hook loop with fake time ---

function harness({ lines = idleLines(), start = T0 + 30 * MINUTE, settings = SETTINGS, state = onState(), usageReading, sid = 'session-1' } = {}) {
  const dir = freshDirectory('state');
  const transcript = writeTranscript(lines);
  if (state) writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(state));
  const clock = { now: start, sleeps: 0, usageCalls: 0 };
  const deps = {
    dir,
    now: () => clock.now,
    sleep: async (ms) => { clock.now += ms; clock.sleeps += 1; },
    settings: () => settings,
    readUsage: async () => {
      clock.usageCalls += 1;
      if (usageReading instanceof Error) throw usageReading;
      return usageReading;
    },
    pid: 4242,
    testTtlMs: null,
    startDelayMs: 2000,
  };
  const input = { session_id: sid, transcript_path: transcript, hook_event_name: 'Stop', cwd: dir };
  const readState = () => JSON.parse(readFileSync(path.join(dir, `${sid}.json`), 'utf8'));
  return { dir, deps, input, clock, readState, sid, transcript };
}

test('the hook waits silently and pings once the window opens', async () => {
  const h = harness();
  const result = await runHook(h.input, h.deps);
  assert.deepEqual(result, { exitCode: 2, message: KEEPWARM_PING });
  assert.equal(KEEPWARM_PING, 'ping');
  assert.ok(h.clock.now >= T0 + 55 * MINUTE && h.clock.now < T0 + 56 * MINUTE, `pinged at +${(h.clock.now - T0) / MINUTE} min`);
  const state = h.readState();
  assert.equal(state.on, true);
  assert.equal(state.pings, 1);
  assert.deepEqual(state.check, { beatAt: state.lastPingAt, before: 42_505 });
  assert.equal(state.lastUsage, undefined, 'The weekly brake is off by default, so no usage is read.');
  assert.equal(h.clock.usageCalls, 0);
});

test('the hook does nothing while keep-warm is off, for other events, subagents, or a bad session id', async () => {
  const off = harness({ state: null });
  assert.deepEqual(await runHook(off.input, off.deps), { exitCode: 0, message: '' });
  assert.equal(off.clock.sleeps, 0);
  assert.equal(existsSync(path.join(off.dir, 'session-1.live')), false, 'An off session must not start a timer.');
  const turnedOff = harness({ state: { on: false, armedAt: T0, pings: 3 } });
  assert.deepEqual(await runHook(turnedOff.input, turnedOff.deps), { exitCode: 0, message: '' });
  const h = harness();
  for (const input of [
    { ...h.input, hook_event_name: 'UserPromptSubmit' },
    { ...h.input, agent_id: 'agent-1' },
    { ...h.input, session_id: '../escape' },
    { ...h.input, transcript_path: undefined },
    null,
  ]) {
    assert.deepEqual(await runHook(input, h.deps), { exitCode: 0, message: '' });
  }
  assert.equal(h.clock.sleeps, 0);
  assert.equal(isKeepWarmSessionId('0f3c2a8e-1b2c-4d5e-8f90-123456789abc'), true);
  assert.equal(isKeepWarmSessionId('a/b'), false);
});

test('the session end turns keep-warm off and clears its state', async () => {
  const h = harness();
  writeFileSync(path.join(h.dir, 'session-1.live'), JSON.stringify({ pid: 1, at: T0 }));
  assert.deepEqual(await runHook({ session_id: 'session-1', hook_event_name: 'SessionEnd', reason: 'clear' }, h.deps), { exitCode: 0, message: '' });
  assert.equal(existsSync(path.join(h.dir, 'session-1.json')), false);
  assert.equal(existsSync(path.join(h.dir, 'session-1.live')), false);
});

test('a newer timer takes over and the older one ends quietly', async () => {
  const h = harness();
  const sleep = h.deps.sleep;
  h.deps.sleep = async (ms) => {
    await sleep(ms);
    if (h.clock.sleeps === 3) writeFileSync(path.join(h.dir, 'session-1.live'), JSON.stringify({ pid: 9999, at: h.clock.now }));
  };
  assert.deepEqual(await runHook(h.input, h.deps), { exitCode: 0, message: '' });
  assert.equal(h.readState().pings, 0);
});

test('turning keep-warm off mid-wait ends the timer without a ping', async () => {
  const h = harness();
  const sleep = h.deps.sleep;
  h.deps.sleep = async (ms) => {
    await sleep(ms);
    if (h.clock.sleeps === 4) assert.equal(runCommand('off', { sid: h.sid, dir: h.dir, now: () => h.clock.now }).exitCode, 0);
  };
  assert.deepEqual(await runHook(h.input, h.deps), { exitCode: 0, message: '' });
  assert.equal(h.readState().on, false);
  assert.equal(h.readState().pings, 0);
});

test('a busy session is never pinged and a cold cache ends the timer quietly', async () => {
  const lines = [...idleLines().slice(0, -1), assistant(usage(42_000), { tool: true })];
  const h = harness({ lines });
  assert.deepEqual(await runHook(h.input, h.deps), { exitCode: 0, message: '' });
  assert.ok(h.clock.now >= T0 + HOUR - 5_000, 'The timer ended once the cache was cold.');
  assert.equal(h.readState().pings, 0);
  assert.equal(h.readState().on, true, 'A cold cache does not turn keep-warm off; the next turn starts a new timer.');
  // A machine that slept through the lifetime: the first tick sees a cold cache.
  const late = harness({ start: T0 + 2 * HOUR });
  assert.deepEqual(await runHook(late.input, late.deps), { exitCode: 0, message: '' });
  assert.equal(late.readState().pings, 0);
});

test('the hook stops with a notice on a 5-minute cache, the hour limit, and a failed self-check', async () => {
  const fiveMinute = harness({ lines: [user(), apiRequest(T0 + 29 * MINUTE, { ttl: '5m' }), assistant(usage(5000))] });
  const result = await runHook(fiveMinute.input, fiveMinute.deps);
  assert.equal(result.exitCode, 2);
  assert.match(result.message, /^stopped: the cache lasts only 5 minutes/u);
  assert.equal(fiveMinute.readState().on, false);
  assert.match(fiveMinute.readState().reason, /5 minutes/u);
  assert.equal(existsSync(path.join(fiveMinute.dir, 'session-1.live')), false);

  const limited = harness({ settings: { ...SETTINGS, maxHours: 1 }, state: onState({ armedAt: T0 - 20 * MINUTE }) });
  const limitedResult = await runHook(limited.input, limited.deps);
  assert.deepEqual(limitedResult, { exitCode: 2, message: 'stopped: the 1-hour limit was reached' });
  assert.ok(limited.clock.now >= T0 + 40 * MINUTE && limited.clock.now < T0 + 41 * MINUTE);

  const beatAt = T0 + 2 * MINUTE;
  const missed = harness({
    lines: [...idleLines(), user('[keep-warm] ping'), apiRequest(beatAt + 1_000), assistant(usage(0, 43_000))],
    state: onState({ pings: 1, lastPingAt: beatAt, check: { beatAt, before: 42_505 } }),
    start: beatAt + MINUTE,
  });
  const missedResult = await runHook(missed.input, missed.deps);
  assert.equal(missedResult.exitCode, 2);
  assert.match(missedResult.message, /^stopped: the last ping did not read the conversation from the cache/u);
  assert.equal(missed.readState().check, null);

  // A passed self-check clears the check and the timer goes on to the next ping.
  const passed = harness({
    lines: [...idleLines(), user('[keep-warm] ping'), apiRequest(beatAt + 1_000), assistant(usage(42_500, 10))],
    state: onState({ pings: 1, lastPingAt: beatAt, check: { beatAt, before: 42_505 } }),
    start: beatAt + MINUTE,
  });
  assert.deepEqual(await runHook(passed.input, passed.deps), { exitCode: 2, message: KEEPWARM_PING });
  assert.equal(passed.readState().pings, 2);
  assert.ok(passed.clock.now >= beatAt + 1_000 + 55 * MINUTE, 'The next ping follows the ping request\'s own lifetime.');
});

test('the weekly brake stops at the limit and is not applied on an unknown reading', async () => {
  const braked = harness({ settings: { ...SETTINGS, weeklyLimitPercent: 90 }, usageReading: { known: true, weekly: 93 } });
  assert.deepEqual(await runHook(braked.input, braked.deps), { exitCode: 2, message: 'stopped: weekly usage is 93%, at or above the 90% limit' });
  assert.equal(braked.readState().on, false);
  assert.equal(braked.readState().lastUsage.weekly, 93);
  assert.equal(braked.clock.usageCalls, 1, 'Usage is read only when a ping is due.');

  const room = harness({ settings: { ...SETTINGS, weeklyLimitPercent: 90 }, usageReading: { known: true, weekly: 89.9 } });
  assert.deepEqual(await runHook(room.input, room.deps), { exitCode: 2, message: KEEPWARM_PING });
  assert.equal(room.readState().lastUsage.weekly, 89.9);

  const unknown = harness({ settings: { ...SETTINGS, weeklyLimitPercent: 90 }, usageReading: { known: false, reason: 'exit 2' } });
  assert.deepEqual(await runHook(unknown.input, unknown.deps), { exitCode: 2, message: KEEPWARM_PING });
  assert.deepEqual({ known: unknown.readState().lastUsage.known, reason: unknown.readState().lastUsage.reason }, { known: false, reason: 'exit 2' });

  const failing = harness({ settings: { ...SETTINGS, weeklyLimitPercent: 90 }, usageReading: new Error('boom') });
  assert.deepEqual(await runHook(failing.input, failing.deps), { exitCode: 2, message: KEEPWARM_PING });
  assert.equal(failing.readState().lastUsage.known, false);
});

// --- Commands ---

test('on, off, and status manage one session and never touch another', () => {
  const dir = freshDirectory('commands');
  let now = T0;
  const options = (extra = {}) => ({ sid: 'session-a', dir, now: () => now, settings: SETTINGS, ...extra });
  assert.match(runCommand('status', options()).lines[0], /^KEEP-WARM: off; pings sent: 0$/u);
  assert.match(runCommand('on', options()).lines[0], /^KEEP-WARM: on \(no hour limit, weekly brake off\)/u);
  assert.match(runCommand('on', options({ settings: { ...SETTINGS, maxHours: 8, weeklyLimitPercent: 90 } })).lines[0], /turns off after 8 h, weekly brake at 90%/u);
  assert.match(runCommand('status', options()).lines[0], /on since 2026-01-05T10:00:00\.000Z; pings sent: 0; no timer yet/u);
  writeFileSync(path.join(dir, 'session-a.live'), JSON.stringify({ pid: 1, at: now, pingAt: T0 + 55 * MINUTE }));
  now += 30_000;
  assert.match(runCommand('status', options()).lines[0], /timer running, next ping due about 2026-01-05T10:55:00\.000Z/u);
  now += 10 * MINUTE; // the timer stopped ticking
  assert.match(runCommand('status', options()).lines[0], /no timer yet/u);
  const json = JSON.parse(runCommand('status', options({ json: true })).lines[0]);
  assert.equal(json.on, true);
  assert.equal(json.session, 'session-a');
  assert.deepEqual(json.settings, SETTINGS);
  assert.equal(runCommand('status', options({ sid: 'session-b' })).lines[0], 'KEEP-WARM: off; pings sent: 0');
  assert.equal(runCommand('off', options()).lines[0], 'KEEP-WARM: off');
  assert.equal(existsSync(path.join(dir, 'session-a.live')), false);
  assert.match(runCommand('status', options()).lines[0], /^KEEP-WARM: off \(turned off at /u);
  const missing = runCommand('on', options({ sid: undefined }));
  assert.equal(missing.exitCode, 1);
  assert.match(missing.lines[0], /no session/u);
  assert.equal(runCommand('on', options({ sid: '..\\x' })).exitCode, 1);
});

test('the script runs as a command and as a hook, with state in the OS temp folder', () => {
  const tmp = freshDirectory('tmp');
  const env = { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, CLAUDE_CODE_SESSION_ID: 'cli-session' };
  delete env.FIRSTBRAIN_KEEPWARM_TEST_TTL_MINUTES;
  const run = (args, input) => spawnSync(process.execPath, [MODULE, ...args], { env, input, encoding: 'utf8', timeout: 30_000 });
  const on = run(['on']);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /^KEEP-WARM: on/u);
  assert.equal(JSON.parse(readFileSync(path.join(keepWarmStateDirectory(tmp), 'cli-session.json'), 'utf8')).on, true);
  assert.match(run(['status', '--session', 'other']).stdout, /^KEEP-WARM: off/u);
  // A hook for an off session returns at once with exit 0.
  const quiet = run(['hook'], JSON.stringify({ session_id: 'other', hook_event_name: 'Stop', transcript_path: path.join(tmp, 'none.jsonl') }));
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stderr, '');
  assert.equal(run(['hook'], 'not json').status, 0);
  const end = run(['hook'], JSON.stringify({ session_id: 'cli-session', hook_event_name: 'SessionEnd', reason: 'other' }));
  assert.equal(end.status, 0);
  assert.equal(existsSync(path.join(keepWarmStateDirectory(tmp), 'cli-session.json')), false);
  assert.equal(run(['bogus']).status, 2);
  assert.equal(run(['on', '--wat']).status, 2);
});

// --- Packaging ---

test('the skill registers the hooks through the project directory and ships as managed payload', () => {
  const text = readFileSync(SKILL, 'utf8');
  const frontmatter = /^---\n([\s\S]*?)\n---\n/u.exec(text.replace(/\r\n/gu, '\n'))?.[1] ?? '';
  assert.match(frontmatter, /^name: brain-keepwarm$/mu);
  const commands = [...frontmatter.matchAll(/command: '(.+)'/gu)].map((match) => match[1]);
  assert.deepEqual(commands, Array(2).fill('node "${CLAUDE_PROJECT_DIR}/.brain/runtime/claude/keepwarm.mjs" hook'));
  assert.match(frontmatter, /^ {2}Stop:\n[\s\S]*asyncRewake: true/mu);
  assert.match(frontmatter, /^ {2}SessionEnd:/mu);
  assert.match(frontmatter, /rewakeMessage: "\[keep-warm\]"/u);
  assert.ok(existsSync(MODULE));
  // The ping and notice texts the skill documents are the ones the hook prints.
  assert.match(text, /`\[keep-warm\] ping`/u);
  assert.match(text, /`\[keep-warm\] stopped: <reason>`/u);
  assert.match(text, /Reply with exactly `\.`/u);
  // No personal or absolute paths in the shipped files.
  for (const shipped of [text, readFileSync(MODULE, 'utf8')]) {
    assert.doesNotMatch(shipped, /[A-Za-z]:[\\/](?:Users|Brain)|\/home\/|\/Users\//u);
  }
  assert.equal(testPackageManagedInstallPath('.claude/skills/brain-keepwarm/SKILL.md'), true);
  assert.equal(testPackageManagedInstallPath('.brain/runtime/claude/keepwarm.mjs'), true);
  // Nothing turns keep-warm on by itself: the shared settings file does not register its hook.
  assert.doesNotMatch(readFileSync(path.join(PAYLOAD, '.claude', 'settings.json'), 'utf8'), /keepwarm/u);
});
