#!/usr/bin/env node
// Keep-warm (optional, Claude Code): keeps the main conversation's 1-hour prompt cache warm while the
// session sits idle, for example while background agents run for hours.
//
// The brain-keepwarm skill registers this file as its Stop hook with `asyncRewake: true`, so Claude Code
// runs it in the background at the end of every turn with the hook JSON on stdin. While keep-warm is on
// for the session, the hook waits silently. When the cache of the last main-conversation request is
// about to expire and the session is idle, it writes one short line to stderr and exits with code 2;
// Claude Code then wakes Claude with that line, Claude answers ".", and that request reads the
// conversation from the cache, which restarts the cache lifetime. The end of that turn fires the Stop
// hook again, so the next timer starts by itself; the newest timer wins.
//
//   node keepwarm.mjs on | off | status [--json] [--session <id>] [--vault <path>]
//            Used by the skill. The session comes from CLAUDE_CODE_SESSION_ID (set in Claude Code's
//            Bash tool) unless --session names it.
//   node keepwarm.mjs hook
//            The Stop and SessionEnd hook.
//
// Exit codes of the hook: 0 nothing to say; 2 wake Claude (a ping, or a one-line notice for the user).
// Keep-warm is off by default and never turns itself on: only `on` starts it, for one session.
// State lives outside the vault in <os tmp>/firstbrain-keepwarm/<session>.json (on/off, ping count,
// the pending self-check, the last usage reading) and <session>.live (the running timer's pid, last
// tick, and next planned ping). Limits come from the optional `keepWarm` block of .brain/config.json,
// re-read on every tick (see docs/CONFIGURATION.md).
//
// Safety stops (always on): keep-warm turns itself off when the cache lifetime is 5 minutes, when a
// ping did not read the conversation from the cache, when `maxHours` is reached, when the weekly brake
// fires, and at the end of the session. It never pings while a reply is generating or a tool is
// running, and never pings a cache that has already expired.
import { execFile } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { keepWarmSettings } from '../lib/validate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOUR_MS = 3600e3;
const FIVE_MINUTES_MS = 300e3;
const STDIN_LIMIT = 1024 * 1024;
// The skill's rewakeMessage "[keep-warm]" is put in front, so Claude sees "[keep-warm] ping".
export const KEEPWARM_PING = 'ping';
export const KEEPWARM_NOTICE_PREFIX = 'stopped: ';
// Maintainer testing only: pretend the cache lasts this many minutes (also lifts the 5-minute stop).
export const KEEPWARM_TEST_TTL_ENV = 'FIRSTBRAIN_KEEPWARM_TEST_TTL_MINUTES';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export function defaultVaultRoot() {
  return path.resolve(HERE, '..', '..', '..');
}

export function keepWarmStateDirectory(tmp = os.tmpdir()) {
  return path.join(tmp, 'firstbrain-keepwarm');
}

export function isKeepWarmSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value);
}

const statePath = (dir, sid) => path.join(dir, `${sid}.json`);
const livePath = (dir, sid) => path.join(dir, `${sid}.live`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(dir, file, value) {
  mkdirSync(dir, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  renameSync(temporary, file);
}

// The keep-warm limits of the vault: the `keepWarm` block of .brain/config.json, or the defaults when
// the file or the block is missing or invalid (the doctor reports an invalid block).
export function readKeepWarmSettings(root) {
  try {
    return keepWarmSettings(JSON.parse(readFileSync(path.join(root, '.brain', 'config.json'), 'utf8').replace(/^﻿/u, '')));
  } catch {
    return keepWarmSettings(undefined);
  }
}

export function testTtlMilliseconds(env = process.env) {
  const minutes = Number(env[KEEPWARM_TEST_TTL_ENV]);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60e3 : null;
}

// --- Transcript ---

// The main conversation's requests, read from the end of the transcript. Claude Code writes an
// "api-request" line when each request starts (with the cache breakpoints and their TTL) and the
// request's usage on the assistant lines after it. Also reports whether the session is busy: a request
// still generating, or a tool still running (its tool_use is the newest main-chain message).
export function readTranscript(file, { now = Date.now() } = {}) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return { requests: [], busy: false };
  }
  for (const want of [1 << 20, 8 << 20, 64 << 20]) {
    const length = Math.min(size, want);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    let text = buffer.toString('utf8');
    if (length < size) text = text.slice(text.indexOf('\n') + 1);
    const result = parseTranscriptText(text, now);
    if (result.requests.filter((request) => request.usage).length >= 2 || length === size) return result;
  }
  return { requests: [], busy: false };
}

export function parseTranscriptText(text, now = Date.now()) {
  const requests = [];
  let compacted = false;
  let lastMessage = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"api-request"') && !line.includes('"assistant"') && !line.includes('"user"') && !line.includes('"compact_boundary"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === 'api-request') {
      // Side requests (compaction, titles) do not use the conversation's cache.
      if (entry.querySource && !/main_thread|^sdk$/u.test(entry.querySource)) continue;
      const last = Array.isArray(entry.cacheControl) ? entry.cacheControl.at(-1)?.value : undefined;
      requests.push({ start: Date.parse(entry.timestamp), ttl: last ? (last.ttl === '1h' ? HOUR_MS : FIVE_MINUTES_MS) : null, compacted });
      compacted = false;
    } else if (entry?.type === 'system' && entry.subtype === 'compact_boundary') {
      compacted = true;
    } else if ((entry?.type === 'assistant' || entry?.type === 'user') && !entry.isSidechain && entry.message?.model !== '<synthetic>') {
      lastMessage = entry;
      if (entry.type === 'assistant' && entry.message?.usage && requests.length && !requests.at(-1).usage) requests.at(-1).usage = entry.message.usage;
    }
  }
  const last = requests.at(-1);
  const toolRunning = lastMessage?.type === 'assistant' && Array.isArray(lastMessage.message?.content)
    && lastMessage.message.content.some((block) => block?.type === 'tool_use');
  const generating = !!last && !last.usage && now - last.start < (last.ttl ?? FIVE_MINUTES_MS);
  return { requests, busy: toolRunning || generating };
}

export function promptTokens(usage) {
  return (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.input_tokens ?? 0);
}

// --- Decision ---

// One tick of the timer, without side effects. Returns one of:
//   { action: 'wait', pingAt }          nothing to do yet (pingAt: when the next ping is due, if known)
//   { action: 'ping', before }          ping now; `before` is the prompt size the ping must read from cache
//   { action: 'checked', reason? }      the last ping's self-check finished; with a reason it failed
//   { action: 'cold' }                  the cache already expired; end this timer without a ping
//   { action: 'stop', reason }          turn keep-warm off with a notice
export function decideTick({ requests, busy, state, settings, now, testTtlMs = null }) {
  if (settings.maxHours > 0 && now >= state.armedAt + settings.maxHours * HOUR_MS) {
    return { action: 'stop', reason: `the ${settings.maxHours}-hour limit was reached` };
  }
  const last = requests.at(-1);
  if (!last) return { action: 'wait' };
  const ttl = testTtlMs > 0 ? testTtlMs : last.ttl;
  if (!ttl) return { action: 'stop', reason: 'this session does not use the prompt cache' };
  if (ttl < HOUR_MS && !(testTtlMs > 0)) return { action: 'stop', reason: 'the cache lasts only 5 minutes here, so pings would not save anything' };
  const done = requests.filter((request) => request.usage);

  // Self-check of the last ping: the first request after it must have read the conversation from the
  // cache. A compaction rebuilds the cache anyway, so it proves nothing.
  if (state.check) {
    const request = done.find((item) => item.start >= state.check.beatAt - 1000);
    if (request) {
      const read = request.usage.cache_read_input_tokens ?? 0;
      const failed = !request.compacted && request.start - state.check.beatAt < 10 * 60e3
        && state.check.before >= 2048 && read < 0.9 * state.check.before;
      return failed
        ? { action: 'checked', reason: `the last ping did not read the conversation from the cache (read ${read} of ${state.check.before} tokens)` }
        : { action: 'checked' };
    }
  }

  const expiry = last.start + ttl;
  const margin = Math.max(5e3, settings.wakeBeforeExpiryMinutes * 60e3);
  // Already cold (for example the computer slept through the lifetime): a ping would only pay to
  // rebuild the cache.
  if (now >= expiry - 5e3) return { action: 'cold' };
  if (!busy && now >= expiry - margin) return { action: 'ping', before: promptTokens(done.at(-1)?.usage) };
  return { action: 'wait', pingAt: expiry - margin };
}

// --- Weekly brake ---

// Reads the plan usage printed by `brain-claude.mjs usage --json`: the JSON object (the whole output,
// or its last line that starts with "{") with `seven_day` (and `five_hour`), each { utilization,
// resets_at }. A window with utilization and resets_at both null has not started (0%). Anything else
// is unknown.
export function parseUsageOutput(stdout) {
  const text = String(stdout ?? '').trim();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    const line = text.split(/\r?\n/u).map((item) => item.trim()).filter((item) => item.startsWith('{')).pop();
    try {
      value = JSON.parse(line ?? '');
    } catch {
      return { known: false, reason: 'unreadable output' };
    }
  }
  const window = value?.seven_day;
  if (window && typeof window === 'object' && window.utilization === null && window.resets_at === null) return { known: true, weekly: 0 };
  if (typeof window?.utilization === 'number' && Number.isFinite(window.utilization)) return { known: true, weekly: window.utilization };
  return { known: false, reason: 'no weekly reading' };
}

// The default usage reader: runs the vault's own `brain-claude.mjs usage --json`. A missing command,
// a non-zero exit, a timeout, or unreadable output is unknown.
export function readWeeklyUsage({ script = path.join(HERE, 'brain-claude.mjs'), timeoutMs = 60e3 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(process.execPath, [script, 'usage', '--json'], { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) resolve({ known: false, reason: error.killed ? 'timed out' : `exit ${error.code ?? 'error'}` });
        else resolve(parseUsageOutput(stdout));
      });
    } catch {
      resolve({ known: false, reason: 'could not start' });
    }
  });
}

// --- Hook ---

const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Runs the hook for one hook input and resolves to { exitCode, message }; the caller writes the message
// to stderr. Every dependency can be replaced (tests use fake time and fixtures):
//   dir, now(), sleep(ms), settings() (re-read every tick), readUsage(), pid, testTtlMs, startDelayMs.
export async function runHook(input, deps = {}) {
  const dir = deps.dir ?? keepWarmStateDirectory();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const settings = deps.settings ?? (() => readKeepWarmSettings(defaultVaultRoot()));
  const readUsage = deps.readUsage ?? (() => readWeeklyUsage());
  const pid = deps.pid ?? process.pid;
  const testTtlMs = deps.testTtlMs ?? testTtlMilliseconds();
  const quiet = { exitCode: 0, message: '' };

  const sid = input?.session_id;
  if (!isKeepWarmSessionId(sid) || (typeof input?.agent_id === 'string' && input.agent_id)) return quiet;
  // A wake-up goes to the Claude Code process, not to one conversation: after /clear or /resume a
  // timer left running would ping the next one. Turn keep-warm off for this session.
  if (input.hook_event_name === 'SessionEnd') {
    rmSync(statePath(dir, sid), { force: true });
    rmSync(livePath(dir, sid), { force: true });
    return quiet;
  }
  if (input.hook_event_name !== 'Stop' || typeof input.transcript_path !== 'string' || !input.transcript_path) return quiet;
  if (!readJson(statePath(dir, sid))?.on) return quiet;

  const stop = (state, reason) => {
    writeJson(dir, statePath(dir, sid), { ...state, on: false, stoppedAt: now(), reason });
    rmSync(livePath(dir, sid), { force: true });
    return { exitCode: 2, message: `${KEEPWARM_NOTICE_PREFIX}${reason}` };
  };

  writeJson(dir, livePath(dir, sid), { pid, at: now() });
  await sleep(deps.startDelayMs ?? 2000); // the hook can start a moment before the turn's last lines are written

  for (;;) {
    const config = settings();
    const state = readJson(statePath(dir, sid));
    if (readJson(livePath(dir, sid))?.pid !== pid) return quiet; // a newer timer took over
    if (!state?.on) return quiet;
    const time = now();
    const { requests, busy } = readTranscript(input.transcript_path, { now: time });
    const decision = decideTick({ requests, busy, state, settings: config, now: time, testTtlMs });

    if (decision.action === 'stop') return stop(state, decision.reason);
    if (decision.action === 'cold') {
      rmSync(livePath(dir, sid), { force: true });
      return quiet;
    }
    if (decision.action === 'checked') {
      const fresh = { ...state, check: null };
      writeJson(dir, statePath(dir, sid), fresh);
      if (decision.reason) return stop(fresh, decision.reason);
      continue;
    }
    if (decision.action === 'ping') {
      let usage;
      if (config.weeklyLimitPercent > 0) {
        try {
          usage = await readUsage();
        } catch {
          usage = { known: false, reason: 'reader failed' };
        }
        // An unknown reading never decides anything: the brake is simply not applied.
        if (usage?.known && usage.weekly >= config.weeklyLimitPercent) {
          return stop({ ...state, lastUsage: { ...usage, at: now() } }, `weekly usage is ${usage.weekly}%, at or above the ${config.weeklyLimitPercent}% limit`);
        }
      }
      writeJson(dir, statePath(dir, sid), {
        ...state,
        pings: (state.pings ?? 0) + 1,
        lastPingAt: time,
        check: { beatAt: time, before: decision.before },
        ...(usage ? { lastUsage: { ...usage, at: now() } } : {}),
      });
      writeJson(dir, livePath(dir, sid), { pid, at: now() });
      return { exitCode: 2, message: KEEPWARM_PING };
    }
    writeJson(dir, livePath(dir, sid), { pid, at: time, ...(decision.pingAt ? { pingAt: decision.pingAt } : {}) });
    await sleep(Math.max(1000, config.pollSeconds * 1000));
  }
}

// --- Commands ---

function limitText(settings) {
  return [
    settings.maxHours > 0 ? `turns off after ${settings.maxHours} h` : 'no hour limit',
    settings.weeklyLimitPercent > 0 ? `weekly brake at ${settings.weeklyLimitPercent}%` : 'weekly brake off',
  ].join(', ');
}

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

// on | off | status for one session. Resolves to { exitCode, lines }.
export function runCommand(command, { sid, dir = keepWarmStateDirectory(), settings = keepWarmSettings(undefined), now = Date.now, json = false } = {}) {
  if (!isKeepWarmSessionId(sid)) {
    return { exitCode: 1, lines: ['KEEP-WARM: no session. Run this from inside a Claude Code session (CLAUDE_CODE_SESSION_ID) or pass --session <id>.'] };
  }
  const state = readJson(statePath(dir, sid));
  if (command === 'on') {
    writeJson(dir, statePath(dir, sid), { on: true, armedAt: now(), pings: 0 });
    return { exitCode: 0, lines: [`KEEP-WARM: on (${limitText(settings)}). The timer starts when this reply ends.`] };
  }
  if (command === 'off') {
    if (state) writeJson(dir, statePath(dir, sid), { ...state, on: false, stoppedAt: now(), reason: 'turned off' });
    rmSync(livePath(dir, sid), { force: true });
    return { exitCode: 0, lines: ['KEEP-WARM: off'] };
  }
  const live = readJson(livePath(dir, sid));
  const running = !!state?.on && !!live && now() - live.at < (settings.pollSeconds * 3 + 10) * 1000;
  const report = {
    session: sid,
    on: !!state?.on,
    since: state?.on ? iso(state.armedAt) : undefined,
    pings: state?.pings ?? 0,
    lastPingAt: iso(state?.lastPingAt),
    timer: running ? 'running' : 'none',
    nextPingAt: running ? iso(live.pingAt) : undefined,
    stoppedAt: state?.on ? undefined : iso(state?.stoppedAt),
    reason: state?.on ? undefined : state?.reason,
    lastUsage: state?.lastUsage,
    settings,
  };
  if (json) return { exitCode: 0, lines: [JSON.stringify(report)] };
  if (!report.on) {
    return { exitCode: 0, lines: [`KEEP-WARM: off${report.reason ? ` (${report.reason}${report.stoppedAt ? ` at ${report.stoppedAt}` : ''})` : ''}; pings sent: ${report.pings}`] };
  }
  const timer = running
    ? `timer running${report.nextPingAt ? `, next ping due about ${report.nextPingAt}` : ''}`
    : 'no timer yet (it starts when a reply ends; after a resume, load the brain-keepwarm skill again)';
  const usage = report.lastUsage ? `; last usage reading: ${report.lastUsage.known ? `weekly ${report.lastUsage.weekly}%` : `unknown (${report.lastUsage.reason})`}` : '';
  return { exitCode: 0, lines: [`KEEP-WARM: on since ${report.since}; pings sent: ${report.pings}; ${timer}; ${limitText(settings)}${usage}`] };
}

function parseArguments(argv) {
  const options = { json: false, sid: process.env.CLAUDE_CODE_SESSION_ID, root: defaultVaultRoot() };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') options.json = true;
    else if ((argument === '--session' || argument === '--vault') && argv[index + 1] !== undefined) {
      const value = argv[(index += 1)];
      if (argument === '--session') options.sid = value;
      else options.root = path.resolve(value);
    } else return { error: `Unknown argument: ${argument}` };
  }
  return { options };
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > STDIN_LIMIT) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const USAGE = 'Usage: keepwarm.mjs on|off|status [--json] [--session <id>] [--vault <path>]\n       keepwarm.mjs hook';

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'hook') {
    let input;
    try {
      input = JSON.parse(await readStdin());
    } catch {
      return 0;
    }
    const result = await runHook(input);
    if (result.message) await new Promise((resolve) => { process.stderr.write(`${result.message}\n`, resolve); });
    return result.exitCode;
  }
  if (command === 'on' || command === 'off' || command === 'status') {
    const parsed = parseArguments(rest);
    if (parsed.error) {
      process.stderr.write(`${parsed.error}\n${USAGE}\n`);
      return 2;
    }
    const { options } = parsed;
    const result = runCommand(command, { sid: options.sid, settings: readKeepWarmSettings(options.root), json: options.json });
    process.stdout.write(`${result.lines.join('\n')}\n`);
    return result.exitCode;
  }
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

// Run as a script (not when a test imports it). Both sides are real paths; Windows compares without case
// because the drive letter of the hook's project path can differ from the loader's.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  let entry;
  try {
    entry = realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
  const self = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => { process.exit(code); },
    () => { process.exit(0); },
  );
}
