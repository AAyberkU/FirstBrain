// Claude plan usage (claude/usage.mjs): credential lookup per platform, the endpoint request and its
// parsing, unknown values, the gate decisions with fake time (wait, 429 back-off, stop file), and the
// `usage` CLI through the FIRSTBRAIN_TEST_USAGE_FILE hook. No test reads real credentials or touches
// the network: the credential source and the request are fakes. The gate cases below were captured once
// from the reference Python gate.py and usage.py (run against a fake endpoint) and are kept as data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  claudeConfigDirectory,
  GATE_EXIT,
  interpretUsage,
  keychainServiceName,
  parseUsageWindow,
  readClaudeOAuthToken,
  readPlanUsage,
  runUsageGate,
  USAGE_ENDPOINT,
  usageCommand,
} from '../../release/payload/.brain/runtime/claude/usage.mjs';
import { cleanEnv, removeDirectory, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

const TOKEN = 'fake-oauth-token-123';
const BRAIN_CLAUDE = path.join(SOURCE_ROOT, 'release', 'payload', '.brain', 'runtime', 'claude', 'brain-claude.mjs');
const R5 = '2026-03-02T15:00:00.000000+00:00';
const R7 = '2026-03-05T09:00:00.000000+00:00';
const windowOf = (utilization, resetsAt) => ({ utilization, resets_at: resetsAt });
const body = (fiveHour, weekly) => ({ five_hour: windowOf(fiveHour, R5), seven_day: windowOf(weekly, R7) });

let scratch;
before(() => { scratch = tempDirectory('firstbrain-usage-'); });
after(() => removeDirectory(scratch));

const fakeToken = async () => ({ token: TOKEN, source: 'file' });
function fakeRequest(answer, calls = []) {
  return async (request) => {
    calls.push(request);
    if (answer instanceof Error) throw answer;
    return typeof answer === 'number' ? { status: answer, body: '{"error":"x"}' } : { status: 200, body: typeof answer === 'string' ? answer : JSON.stringify(answer) };
  };
}
const read = (answer, calls) => readPlanUsage({ readToken: fakeToken, request: fakeRequest(answer, calls) });

// --- Credentials ---

test('the OAuth token comes from the Claude Code credentials file on Windows and Linux', async () => {
  for (const platform of ['win32', 'linux']) {
    const reads = [];
    const security = [];
    const result = await readClaudeOAuthToken({
      platform, env: {}, homedir: '/home/tester',
      readFile: async (file) => { reads.push(file); return JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r' } }); },
      runSecurity: async (args) => { security.push(args); return undefined; },
    });
    assert.deepEqual(result, { token: TOKEN, source: 'file' });
    assert.deepEqual(reads, [path.join('/home/tester', '.claude', '.credentials.json')]);
    assert.deepEqual(security, [], 'the Keychain is only asked on macOS');
  }
  const reads = [];
  await readClaudeOAuthToken({ platform: 'linux', env: { CLAUDE_CONFIG_DIR: '/opt/claude-config' }, homedir: '/home/tester', readFile: async (file) => { reads.push(file); return undefined; } });
  assert.deepEqual(reads, [path.join('/opt/claude-config', '.credentials.json')], 'CLAUDE_CONFIG_DIR moves the credentials file');
  assert.equal(claudeConfigDirectory({ env: {}, homedir: '/home/tester' }), path.join('/home/tester', '.claude'));
});

test('on macOS the token comes from the Claude Code Keychain item, then the credentials file', async () => {
  const asked = [];
  const keychain = await readClaudeOAuthToken({
    platform: 'darwin', env: {}, homedir: '/Users/tester',
    runSecurity: async (args) => { asked.push(args); return JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }); },
    readFile: async () => { throw new Error('the file is not read when the Keychain answers'); },
  });
  assert.deepEqual(keychain, { token: TOKEN, source: 'keychain' });
  assert.deepEqual(asked, [['find-generic-password', '-s', 'Claude Code-credentials', '-w']]);
  const directory = '/Users/tester/alt-claude';
  const suffix = createHash('sha256').update(directory, 'utf8').digest('hex').slice(0, 8);
  assert.equal(keychainServiceName({ env: { CLAUDE_CONFIG_DIR: directory } }), `Claude Code-credentials-${suffix}`);
  const fallback = await readClaudeOAuthToken({
    platform: 'darwin', env: {}, homedir: '/Users/tester',
    runSecurity: async () => undefined,
    readFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }),
  });
  assert.deepEqual(fallback, { token: TOKEN, source: 'file' });
});

test('missing, unreadable, and token-less credentials are named without exposing anything', async () => {
  const base = { platform: 'linux', env: {}, homedir: '/home/tester' };
  assert.deepEqual(await readClaudeOAuthToken({ ...base, readFile: async () => undefined }), { error: 'no-credentials' });
  assert.deepEqual(await readClaudeOAuthToken({ ...base, readFile: async () => '{not json' }), { error: 'credentials-unreadable' });
  assert.deepEqual(await readClaudeOAuthToken({ ...base, readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }), { error: 'credentials-unreadable' });
  assert.deepEqual(await readClaudeOAuthToken({ ...base, readFile: async () => JSON.stringify({ claudeAiOauth: {} }) }), { error: 'no-token' });
  assert.deepEqual(await readClaudeOAuthToken({ ...base, readFile: async () => `\uFEFF${JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } })}` }), { token: TOKEN, source: 'file' });
  const reading = await readPlanUsage({ readToken: async () => ({ error: 'no-token' }), request: async () => { throw new Error('no request without a token'); } });
  assert.deepEqual(reading, { known: false, reason: 'no-token' });
});

// --- Endpoint request and parsing ---

test('the endpoint is called with the OAuth headers and its windows are read; the token never leaves the request', async () => {
  const calls = [];
  const reading = await read(body(41.5, 63), calls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, USAGE_ENDPOINT);
  assert.equal(USAGE_ENDPOINT, 'https://api.anthropic.com/api/oauth/usage');
  assert.deepEqual(calls[0].headers, { Authorization: `Bearer ${TOKEN}`, 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01', 'User-Agent': 'claude-cli' });
  assert.equal(calls[0].timeoutMs, 20_000);
  assert.deepEqual(reading, {
    known: true, fiveHour: 41.5, weekly: 63, fiveHourResetsAt: '2026-03-02T15:00:00.000Z', weeklyResetsAt: '2026-03-05T09:00:00.000Z',
    raw: { five_hour: windowOf(41.5, R5), seven_day: windowOf(63, R7) },
  });
  assert.ok(!JSON.stringify(reading).includes(TOKEN));
  for (const answer of [429, 'not json', new Error('socket'), Object.assign(new Error('slow'), { code: 'ETIMEDOUT' })]) {
    assert.ok(!JSON.stringify(await read(answer)).includes(TOKEN));
  }
});

test('a missing, null, or non-numeric value is unknown, never 0; only the not-started shape is 0%', async () => {
  assert.deepEqual(parseUsageWindow(windowOf(null, null)), { percent: 0, resetsAt: undefined });
  assert.equal(parseUsageWindow(windowOf(null, R5)), undefined);
  assert.equal(parseUsageWindow({}), undefined, 'a window without keys is unknown (gate.py read it as 0)');
  assert.equal(parseUsageWindow({ resets_at: null }), undefined);
  for (const value of ['45', true, false, [], {}, undefined]) assert.equal(parseUsageWindow(windowOf(value, R5)), undefined, JSON.stringify(value));
  for (const value of [null, 12, 'x', []]) assert.equal(parseUsageWindow(value), undefined);
  assert.deepEqual(parseUsageWindow(windowOf(0, 'not a time')), { percent: 0, resetsAt: undefined });
  assert.deepEqual(interpretUsage({ five_hour: windowOf(5, R5) }), { known: false, reason: 'response' });
  assert.deepEqual(await read({ five_hour: {}, seven_day: windowOf(1, R7) }), { known: false, reason: 'response' });
  assert.deepEqual(await read(429), { known: false, reason: 'http-429' });
  assert.deepEqual(await read(500), { known: false, reason: 'http-500' });
  assert.deepEqual(await read('<html>'), { known: false, reason: 'response' });
  assert.deepEqual(await read(new Error('socket hang up')), { known: false, reason: 'network' });
  assert.deepEqual(await read(Object.assign(new Error('slow'), { code: 'ETIMEDOUT' })), { known: false, reason: 'timeout' });
});

// --- Gate decisions: parity with gate.py ---

// [name, endpoint answer (object body, HTTP status, or raw text), gate.py flags, gate.py exit code, gate.py JSON line].
const GATE_PY_CASES = [
  ['go', body(40, 60), [], 0, { go: true, five_hour: 40.0, weekly: 60.0 }],
  ['five-hour busy', body(80, 60), [], 4, { go: false, reason: 'wait', five_hour: 80.0, weekly: 60.0, error: null }],
  ['weekly cap', body(10, 95), [], 2, { go: false, reason: 'weekly', weekly: 95.0, five_hour: 10.0 }],
  ['weekly at limit and five-hour busy', body(80, 92), [], 2, { go: false, reason: 'weekly', weekly: 92.0, five_hour: 80.0 }],
  ['five-hour window not started', { five_hour: windowOf(null, null), seven_day: windowOf(10, R7) }, [], 0, { go: true, five_hour: 0.0, weekly: 10.0 }],
  ['null utilization with a reset time', body(null, 10), [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'ValueError' }],
  ['string utilization', body('45', 10), [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'ValueError' }],
  ['boolean utilization', body(true, 10), [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'ValueError' }],
  ['weekly window missing', { five_hour: windowOf(10, R5) }, [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'ValueError' }],
  ['weekly window not an object', { five_hour: windowOf(10, R5), seven_day: 12 }, [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'ValueError' }],
  ['just below both limits', body(69.99, 91.99), [], 0, { go: true, five_hour: 69.99, weekly: 91.99 }],
  ['five-hour at the limit', body(70, 10), [], 4, { go: false, reason: 'wait', five_hour: 70.0, weekly: 10.0, error: null }],
  ['custom limits: five-hour busy', body(55, 10), ['--five-hour', '50', '--weekly', '80'], 4, { go: false, reason: 'wait', five_hour: 55.0, weekly: 10.0, error: null }],
  ['custom limits: weekly cap', body(10, 80), ['--five-hour', '50', '--weekly', '80'], 2, { go: false, reason: 'weekly', weekly: 80.0, five_hour: 10.0 }],
  ['custom limits: go', body(49.5, 79), ['--five-hour', '50', '--weekly', '80'], 0, { go: true, five_hour: 49.5, weekly: 79.0 }],
  ['HTTP 429', 429, [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'HTTP 429' }],
  ['HTTP 401', 401, [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'HTTP 401' }],
  ['not JSON', 'not json', [], 4, { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'JSONDecodeError' }],
];
// gate.py names the Python exception; the port names the reason instead.
const PORTED_ERROR = { ValueError: 'response', JSONDecodeError: 'response', 'HTTP 429': 'http-429', 'HTTP 401': 'http-401' };
const gateLimits = (flags) => (flags.length ? { fiveHourLimit: Number(flags[1]), weeklyLimit: Number(flags[3]) } : {});

test('the gate decides every captured gate.py case alike', async () => {
  for (const [name, answer, flags, exitCode, line] of GATE_PY_CASES) {
    const result = await runUsageGate({ readToken: fakeToken, request: fakeRequest(answer), stopFile: path.join(scratch, 'absent-stop'), ...gateLimits(flags) });
    const expected = { ...line, ...(line.error ? { error: PORTED_ERROR[line.error] } : {}) };
    assert.equal(result.exitCode, exitCode, name);
    assert.deepEqual(result.result, expected, name);
    assert.deepEqual(Object.keys(result.result), Object.keys(line), `${name}: the JSON keys keep gate.py's order`);
  }
  const stopFile = path.join(scratch, 'STOP');
  writeFileSync(stopFile, '');
  const calls = [];
  const stopped = await runUsageGate({ readToken: fakeToken, request: fakeRequest(body(40, 60), calls), stopFile });
  assert.deepEqual(stopped, { exitCode: GATE_EXIT.stop, result: { go: false, reason: 'stop file', path: stopFile } });
  assert.equal(calls.length, 0, 'a stop file ends the gate before any request');
});

function fakeClock() {
  let now = 1_000_000;
  const sleeps = [];
  return { now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; }, sleeps };
}

test('with a wait the gate polls every 90 seconds, backs off on 429, and gives up at the deadline', async () => {
  const clock = fakeClock();
  const answers = [{ known: false, reason: 'http-429' }, { known: false, reason: 'http-429' }, { known: true, fiveHour: 30, weekly: 40 }];
  const retried = await runUsageGate({ waitSeconds: 300, readUsage: async () => answers.shift(), ...clock });
  assert.deepEqual(retried, { exitCode: 0, result: { go: true, five_hour: 30, weekly: 40 } });
  assert.deepEqual(clock.sleeps, [90_000, 90_000]);

  // gate.py arithmetic: check at 0, 90, and 180 s; 180 + 90 > 200 ends the wait.
  const busy = fakeClock();
  let reads = 0;
  const waited = await runUsageGate({ waitSeconds: 200, readUsage: async () => { reads += 1; return { known: true, fiveHour: 85, weekly: 50 }; }, ...busy });
  assert.deepEqual(waited, { exitCode: 4, result: { go: false, reason: 'wait', five_hour: 85, weekly: 50, error: null } });
  assert.equal(reads, 3);
  assert.deepEqual(busy.sleeps, [90_000, 90_000]);

  const once = fakeClock();
  const unknown = await runUsageGate({ readUsage: async () => ({ known: false, reason: 'http-429' }), ...once });
  assert.deepEqual(unknown, { exitCode: 4, result: { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'http-429' } });
  assert.deepEqual(once.sleeps, [], '--wait 0 checks once');

  // A weekly cap ends a wait at once; a stop file created during the wait ends it at the next poll.
  const capped = await runUsageGate({ waitSeconds: 540, readUsage: async () => ({ known: true, fiveHour: 90, weekly: 93 }), ...fakeClock() });
  assert.equal(capped.exitCode, GATE_EXIT.weekly);
  let stopNow = false;
  const stopping = fakeClock();
  const stopped = await runUsageGate({
    waitSeconds: 540, stopFile: 'STOP', exists: () => stopNow, ...stopping,
    readUsage: async () => { stopNow = true; return { known: true, fiveHour: 90, weekly: 10 }; },
  });
  assert.deepEqual(stopped, { exitCode: 3, result: { go: false, reason: 'stop file', path: 'STOP' } });
  assert.deepEqual(stopping.sleeps, [90_000]);
});

// --- The usage command and the CLI ---

test('usage prints both windows; --json prints them as the endpoint sent them (usage.py --json)', async () => {
  // usage.py --json output for the captured cases, in the same shape.
  const known = await usageCommand({ json: true, readToken: fakeToken, request: fakeRequest(body(80, 92)) });
  assert.deepEqual(known.lines.map((line) => JSON.parse(line)), [{ five_hour: windowOf(80, R5), seven_day: windowOf(92, R7) }]);
  assert.equal(known.exitCode, 0);
  const fresh = await usageCommand({ json: true, readToken: fakeToken, request: fakeRequest({ five_hour: windowOf(null, null), seven_day: windowOf(10, R7) }) });
  assert.deepEqual(JSON.parse(fresh.lines[0]), { five_hour: windowOf(null, null), seven_day: windowOf(10, R7) });
  const failed = await usageCommand({ json: true, readToken: fakeToken, request: fakeRequest(body('45', 10)) });
  assert.deepEqual(failed, { lines: ['{"error":"response"}'], exitCode: 1, usage: { known: false, reason: 'response' } });

  const text = await usageCommand({ readToken: fakeToken, request: fakeRequest({ five_hour: windowOf(null, null), seven_day: windowOf(12.5, R7) }) });
  assert.equal(text.exitCode, 0);
  assert.equal(text.lines[0], 'five_hour: 0% (window not started)');
  assert.match(text.lines[1], /^seven_day: 12\.5% \(resets (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d [A-Z][a-z]{2} \d\d:\d\d\)$/u);
  const unknown = await usageCommand({ readToken: async () => ({ error: 'no-credentials' }) });
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.lines[0], /^USAGE: UNKNOWN no-credentials \(the usage endpoint is undocumented and can change\)$/u);
});

function cli(args, response) {
  const file = path.join(scratch, `response-${Math.random().toString(16).slice(2)}.json`);
  if (response !== undefined) writeFileSync(file, JSON.stringify(response));
  return spawnSync(process.execPath, [BRAIN_CLAUDE, ...args, '--vault', scratch], { encoding: 'utf8', env: cleanEnv({ FIRSTBRAIN_TEST_USAGE_FILE: file }), cwd: scratch });
}

test('the usage CLI reads, gates, and rejects bad arguments', () => {
  const json = cli(['usage', '--json'], { status: 200, body: body(33, 44) });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { five_hour: windowOf(33, R5), seven_day: windowOf(44, R7) });
  const text = cli(['usage'], { status: 200, body: body(33, 44) });
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^five_hour: 33% \(resets .+\)\nseven_day: 44% \(resets .+\)\n$/u);
  const missing = cli(['usage', '--json']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '{"error":"network"}\n');

  const go = cli(['usage', 'gate'], { status: 200, body: body(33, 44) });
  assert.equal(go.status, 0);
  assert.deepEqual(JSON.parse(go.stdout), { go: true, five_hour: 33, weekly: 44 });
  const limited = cli(['usage', 'gate', '--five-hour', '30', '--weekly', '40'], { status: 200, body: body(33, 44) });
  assert.equal(limited.status, 2);
  assert.deepEqual(JSON.parse(limited.stdout), { go: false, reason: 'weekly', weekly: 44, five_hour: 33 });
  const throttled = cli(['usage', 'gate', '--wait', '0'], { status: 429, body: 'rate limited' });
  assert.equal(throttled.status, 4);
  assert.deepEqual(JSON.parse(throttled.stdout), { go: false, reason: 'wait', five_hour: null, weekly: null, error: 'http-429' });
  const stopFile = path.join(scratch, 'cli-stop');
  writeFileSync(stopFile, '');
  const stopped = cli(['usage', 'gate', '--stop-file', stopFile], { status: 200, body: body(33, 44) });
  assert.equal(stopped.status, 3);
  assert.equal(JSON.parse(stopped.stdout).path, stopFile);

  for (const args of [['usage', 'bogus'], ['usage', 'gate', '--wait', '-1'], ['usage', 'gate', '--weekly', '101'], ['usage', 'gate', '--five-hour'], ['usage', 'report', '--days', 'x']]) {
    const bad = cli(args);
    assert.equal(bad.status, 2, args.join(' '));
    assert.match(bad.stderr, /Usage: brain-claude\.mjs usage/u);
  }
});
