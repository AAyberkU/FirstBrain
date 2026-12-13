// Claude plan usage: reads the five-hour and seven-day utilization of the signed-in Claude account
// from the account usage endpoint Claude Code itself calls, with Claude Code's own OAuth login, and
// gates new work on it (brain-claude.mjs `usage` and `usage gate`, and the built-in brain-review gate).
//
// The endpoint is not an official, documented API: Anthropic can change or remove it at any time. Every
// failure (no login, unreadable credentials, a network error, an HTTP error, an unexpected shape) is an
// UNKNOWN reading, and a missing, null, or non-numeric utilization is UNKNOWN too, never 0 and never
// room for work. The one exception is the endpoint's own "window not started" shape, a window whose
// utilization and resets_at are both null: that is a real 0%.
//
// The OAuth token is read at call time and only sent in the request's Authorization header; it is never
// printed, logged, returned, or stored. The credential source and the network call are injectable so the
// tests never touch the network or real credentials.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
export const USAGE_HEADERS = Object.freeze({
  'anthropic-beta': 'oauth-2025-04-20',
  'anthropic-version': '2023-06-01',
  'User-Agent': 'claude-cli',
});
export const USAGE_TIMEOUT_MS = 20_000;
const RESPONSE_LIMIT = 1024 * 1024;
// Test hook for spawned processes: a JSON file { "status": <HTTP status>, "body": <response text> } that
// replaces the credential lookup and the network call (a missing file reads as a network failure).
export const USAGE_TEST_FILE_ENV = 'FIRSTBRAIN_TEST_USAGE_FILE';

export const GATE_DEFAULTS = Object.freeze({ waitSeconds: 0, fiveHourLimit: 70, weeklyLimit: 92, pollMs: 90_000 });
export const GATE_EXIT = Object.freeze({ go: 0, weekly: 2, stop: 3, wait: 4 });
export const GATE_STOP_FILE = path.join('.brain', 'runtime', 'state', 'usage-gate-stop');

// --- Credentials ---

// Claude Code keeps its configuration (and, outside macOS, its login) in CLAUDE_CONFIG_DIR or ~/.claude.
export function claudeConfigDirectory({ env = process.env, homedir = os.homedir() } = {}) {
  return env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : path.join(homedir, '.claude');
}

// The macOS Keychain item Claude Code stores its login in: "Claude Code-credentials", with a suffix of
// the first 8 hex digits of the SHA-256 of CLAUDE_CONFIG_DIR when that variable is set.
export function keychainServiceName({ env = process.env } = {}) {
  const directory = env.CLAUDE_CONFIG_DIR;
  return `Claude Code-credentials${directory ? `-${createHash('sha256').update(directory, 'utf8').digest('hex').slice(0, 8)}` : ''}`;
}

function runSecurity(args) {
  return new Promise((resolve) => {
    execFile('security', args, { timeout: 10_000, windowsHide: true, maxBuffer: RESPONSE_LIMIT }, (error, stdout) => {
      resolve(error ? undefined : String(stdout).trim());
    });
  });
}

async function readTextFile(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

// Returns { token, source } or { error } with error one of no-credentials, credentials-unreadable, or
// no-token. Options (all injectable): platform, env, homedir, readFile(file) -> text or undefined when
// absent, runSecurity(args) -> stdout or undefined when the item is absent.
export async function readClaudeOAuthToken(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const readText = options.readFile ?? readTextFile;
  const security = options.runSecurity ?? runSecurity;
  const sources = [];
  if (platform === 'darwin') {
    sources.push(['keychain', () => security(['find-generic-password', '-s', keychainServiceName({ env }), '-w'])]);
  }
  sources.push(['file', () => readText(path.join(claudeConfigDirectory({ env, homedir: options.homedir ?? os.homedir() }), '.credentials.json'))]);
  let error = 'no-credentials';
  for (const [source, read] of sources) {
    let text;
    try {
      text = await read();
    } catch {
      error = 'credentials-unreadable';
      continue;
    }
    if (typeof text !== 'string' || !text.trim()) continue;
    let value;
    try {
      value = JSON.parse(text.replace(/^﻿/u, ''));
    } catch {
      error = 'credentials-unreadable';
      continue;
    }
    const token = value?.claudeAiOauth?.accessToken;
    if (typeof token === 'string' && token) return { token, source };
    error = 'no-token';
  }
  return { error };
}

// --- Request ---

// GET the usage endpoint. Resolves { status, body }; rejects with code ETIMEDOUT or the socket error.
export function requestUsage({ url = USAGE_ENDPOINT, headers, timeoutMs = USAGE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    const request = https.request(url, { method: 'GET', headers, timeout: timeoutMs }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size <= RESPONSE_LIMIT) chunks.push(chunk);
      });
      response.on('end', () => finish(resolve, { status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', (error) => finish(reject, error));
    });
    request.on('timeout', () => {
      request.destroy();
      finish(reject, Object.assign(new Error('Usage request timed out.'), { code: 'ETIMEDOUT' }));
    });
    request.on('error', (error) => finish(reject, error));
    request.end();
  });
}

// --- Interpretation ---

// One window of the endpoint's answer: { percent, resetsAt } or undefined when it is unknown. Both
// utilization and resets_at null (present and null) is a window that has not started: 0%. A missing
// window or key, a null utilization with a reset time, or a non-numeric value is unknown.
export function parseUsageWindow(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  if (item.utilization === null && item.resets_at === null) return { percent: 0, resetsAt: undefined };
  if (typeof item.utilization !== 'number' || !Number.isFinite(item.utilization)) return undefined;
  const resetsAt = typeof item.resets_at === 'string' && Number.isFinite(Date.parse(item.resets_at)) ? new Date(item.resets_at).toISOString() : undefined;
  return { percent: item.utilization, resetsAt };
}

// The reading of a parsed endpoint answer (or of a gate command's JSON line): known only when both
// windows are readable. The shape is the one brain-review uses.
export function interpretUsage(value) {
  const fiveHour = parseUsageWindow(value?.five_hour);
  const weekly = parseUsageWindow(value?.seven_day);
  if (!fiveHour || !weekly) return { known: false, reason: 'response' };
  return { known: true, fiveHour: fiveHour.percent, weekly: weekly.percent, weeklyResetsAt: weekly.resetsAt, fiveHourResetsAt: fiveHour.resetsAt };
}

function rawWindows(value) {
  const pick = (item) => ({ utilization: item.utilization, resets_at: item.resets_at });
  return { five_hour: pick(value.five_hour), seven_day: pick(value.seven_day) };
}

async function testResponse(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    return { status: Number(value.status), body: typeof value.body === 'string' ? value.body : JSON.stringify(value.body) };
  } catch {
    throw Object.assign(new Error('No test usage response.'), { code: 'ENOTFOUND' });
  }
}

// Reads the plan usage. Returns the interpretUsage shape plus `raw` (the two windows' utilization and
// resets_at as the endpoint sent them) when known, or { known: false, reason } with reason one of
// no-credentials, credentials-unreadable, no-token, timeout, network, http-<status>, or response.
// Options: readToken(options) and request({ url, headers, timeoutMs }) replace the credential lookup and
// the network call; the credential options of readClaudeOAuthToken pass through.
export async function readPlanUsage(options = {}) {
  const env = options.env ?? process.env;
  let response;
  try {
    if (!options.request && !options.readToken && env[USAGE_TEST_FILE_ENV]) {
      response = await testResponse(env[USAGE_TEST_FILE_ENV]);
    } else {
      const credential = await (options.readToken ?? readClaudeOAuthToken)(options);
      if (!credential?.token) return { known: false, reason: credential?.error ?? 'no-credentials' };
      response = await (options.request ?? requestUsage)({
        url: USAGE_ENDPOINT,
        headers: { Authorization: `Bearer ${credential.token}`, ...USAGE_HEADERS },
        timeoutMs: options.timeoutMs ?? USAGE_TIMEOUT_MS,
      });
    }
  } catch (error) {
    return { known: false, reason: error?.code === 'ETIMEDOUT' ? 'timeout' : 'network' };
  }
  const status = Number(response?.status);
  if (!(status >= 200 && status < 300)) return { known: false, reason: `http-${Number.isFinite(status) ? status : 0}` };
  let value;
  try {
    value = JSON.parse(String(response.body));
  } catch {
    return { known: false, reason: 'response' };
  }
  const reading = interpretUsage(value);
  return reading.known ? { ...reading, raw: rawWindows(value) } : reading;
}

// --- Output of `usage` ---

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function localTime(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '-';
  const pad = (value) => String(value).padStart(2, '0');
  return `${WEEKDAYS[date.getDay()]} ${pad(date.getDate())} ${date.toLocaleString('en-US', { month: 'short' })} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// The `usage` command: { lines, exitCode }. --json prints the two windows as the endpoint returned them
// (one line, usable as a review.gateCommand) or {"error": <reason>}; both exit 1 on an unknown reading.
export async function usageCommand(options = {}) {
  const usage = await (options.readUsage ?? readPlanUsage)(options);
  if (options.json) {
    return usage.known
      ? { lines: [JSON.stringify(usage.raw)], exitCode: 0, usage }
      : { lines: [JSON.stringify({ error: usage.reason })], exitCode: 1, usage };
  }
  if (!usage.known) return { lines: [`USAGE: UNKNOWN ${usage.reason} (the usage endpoint is undocumented and can change)`], exitCode: 1, usage };
  const line = (key, percent, resetsAt) => `${key}: ${percent}% (${resetsAt ? `resets ${localTime(resetsAt)}` : 'window not started'})`;
  return {
    lines: [line('five_hour', usage.fiveHour, usage.fiveHourResetsAt), line('seven_day', usage.weekly, usage.weeklyResetsAt)],
    exitCode: 0,
    usage,
  };
}

// --- Gate ---

// The usage gate for big work: one decision and its JSON line.
//   exit 0 go      5-hour usage below fiveHourLimit and weekly usage below weeklyLimit
//   exit 2 weekly  weekly usage at or above weeklyLimit: start no new work, tell the operator
//   exit 3 stop    the stop file exists: start no new work
//   exit 4 wait    5-hour usage still at or above fiveHourLimit, or the reading is unknown (unknown
//                  never counts as go), when waitSeconds ran out
// waitSeconds 0 checks once. A larger wait polls every pollMs (90 s) until a decision or the deadline;
// a failed reading (an HTTP 429 included) waits for the next poll, which is the back-off.
// Options: waitSeconds, stopFile, fiveHourLimit, weeklyLimit, pollMs, now() -> ms, sleep(ms),
// exists(file), readUsage() -> a readPlanUsage reading.
export async function runUsageGate(options = {}) {
  const waitSeconds = Math.max(0, options.waitSeconds ?? GATE_DEFAULTS.waitSeconds);
  const fiveHourLimit = options.fiveHourLimit ?? GATE_DEFAULTS.fiveHourLimit;
  const weeklyLimit = options.weeklyLimit ?? GATE_DEFAULTS.weeklyLimit;
  const pollMs = options.pollMs ?? GATE_DEFAULTS.pollMs;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const exists = options.exists ?? existsSync;
  const readUsage = options.readUsage ?? (() => readPlanUsage(options));
  const deadline = now() + waitSeconds * 1000;
  for (;;) {
    if (options.stopFile && exists(options.stopFile)) {
      return { exitCode: GATE_EXIT.stop, result: { go: false, reason: 'stop file', path: options.stopFile } };
    }
    const usage = await readUsage();
    const fiveHour = usage?.known ? usage.fiveHour : null;
    const weekly = usage?.known ? usage.weekly : null;
    if (weekly !== null && weekly >= weeklyLimit) {
      return { exitCode: GATE_EXIT.weekly, result: { go: false, reason: 'weekly', weekly, five_hour: fiveHour } };
    }
    if (fiveHour !== null && fiveHour < fiveHourLimit) {
      return { exitCode: GATE_EXIT.go, result: { go: true, five_hour: fiveHour, weekly } };
    }
    if (now() + pollMs > deadline) {
      return {
        exitCode: GATE_EXIT.wait,
        result: { go: false, reason: 'wait', five_hour: fiveHour, weekly, error: fiveHour !== null ? null : (usage?.reason ?? 'unknown') },
      };
    }
    await sleep(pollMs);
  }
}
