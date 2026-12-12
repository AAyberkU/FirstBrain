// Claude Code adapter for the harness-neutral Brain automation in `../automation.mjs`.
// Hooks stay fast: SessionStart injects bounded continuity and starts a background catch-up; Stop,
// PreCompact, and SessionEnd only start a detached worker. Workers read the session's Claude Code
// JSONL log transiently (it is never copied into the vault), summarize and compile through tool-less
// `claude -p` calls that reuse the existing Claude login, and persist through the validated runtime.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ADAPTER_ID = 'firstbrain-claude';
export const ADAPTER_VERSION = '1.0.0';
export const MINIMUM_CLAUDE_CODE_VERSION = '2.1.277';
// Set to '1' on the adapter's own `claude -p` children so their hooks do nothing. The pre-1.0 name
// KILO_BRAIN_INTERNAL is still honored (deprecated; external integrations such as status lines may
// set it) but never set.
export const INTERNAL_ENV = 'FIRSTBRAIN_INTERNAL';
export const LEGACY_INTERNAL_ENV = 'KILO_BRAIN_INTERNAL';
export const CLAUDE_EXE_OVERRIDE_ENV = 'FIRSTBRAIN_TEST_CLAUDE_EXE';

function isInternalProcess(env = process.env) {
  return env[INTERNAL_ENV] === '1' || env[LEGACY_INTERNAL_ENV] === '1';
}
export const CLAUDE_MANAGED_FILES = Object.freeze([
  'CLAUDE.md',
  '.claude/settings.json',
  '.brain/runtime/automation.mjs',
  '.brain/runtime/claude/adapter.mjs',
  '.brain/runtime/claude/brain-claude.mjs',
]);

const STATE_ROOT = path.join('.brain', 'runtime', 'state');
const HEALTH_FILE = path.join(STATE_ROOT, 'claude-health.json');
const SESSION_INDEX_FILE = path.join(STATE_ROOT, 'claude-sessions.json');
const UPDATE_PENDING_FILE = path.join(STATE_ROOT, 'package-update-pending.json');
const CONTINUITY_FILES = Object.freeze(['recent-sessions.md', 'threads.md']);
const CONTINUITY_CHARACTERS = 9_000;
// The recent sessions are capped so the recency-ordered threads keep the rest of the budget.
const CONTINUITY_FILE_CHARACTERS = Object.freeze({ 'recent-sessions.md': 4_000 });
// Earlier sessions one catch-up summarizes: `maintenance.catchUpSessionsPerRun` in .brain/config.json
// (default 3). `backfill` defaults to BACKFILL_SESSIONS and accepts up to BACKFILL_MAXIMUM_SESSIONS.
const CATCH_UP_SESSIONS_PER_RUN = 3;
const BACKFILL_SESSIONS = 10;
const BACKFILL_MAXIMUM_SESSIONS = 100;
const CATCH_UP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SOURCE_MAXIMUM_BYTES = 256 * 1024 * 1024;
const MODEL_EFFORT = Object.freeze({ summary: 'medium', compile: 'high' });
const MODEL_TIMEOUT_MS = Object.freeze({ summary: 5 * 60_000, compile: 15 * 60_000 });
// Longer than one Stop worker's worst case: two compile calls plus bounded summary chunks.
const FLUSH_LOCK_WAIT_MS = 45 * 60_000;
const VERSION_TIMEOUT_MS = 30_000;
const OPERATIONAL_COMMAND = /^\/brain-(?:compile|checkpoint|doctor)(?:\s|$)/u;
const STRIPPED_BLOCKS = Object.freeze([
  'system-reminder', 'local-command-caveat', 'local-command-stdout', 'local-command-stderr',
  'bash-input', 'bash-stdout', 'bash-stderr', 'task-notification', 'command-message',
  'command-name', 'command-args', 'teammate-message',
]);
// Claude Code delivers agent-team teammate messages as user turns: teammate-message blocks inside a
// fixed notice whose paragraphs mention another Claude session. None of it was typed by the user.
const TEAMMATE_BLOCK = /<teammate-message[\s>]/u;
const TEAMMATE_NOTICE = /another Claude session/iu;

const STRING_ARRAY = Object.freeze({ type: 'array', items: { type: 'string' } });

// `claude --json-schema` requires an object root, so both result shapes share one object schema and
// are reshaped before the shared strict validators run.
export const SUMMARY_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'title', 'summary', 'facts', 'decisions', 'projects', 'people', 'threadUpdates', 'tags', 'ruleCandidates'],
  properties: {
    kind: { type: 'string', enum: ['summary', 'no-content'] },
    title: { type: 'string' },
    summary: { type: 'string' },
    facts: STRING_ARRAY,
    decisions: STRING_ARRAY,
    projects: STRING_ARRAY,
    people: STRING_ARRAY,
    threadUpdates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'operation', 'text'],
        properties: {
          id: { type: 'string' },
          operation: { type: 'string', enum: ['open', 'update', 'resolve'] },
          text: { type: 'string' },
        },
      },
    },
    tags: STRING_ARRAY,
    ruleCandidates: STRING_ARRAY,
  },
});

export const COMPILE_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    operations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type'],
        properties: {
          type: { type: 'string', enum: ['upsert-knowledge', 'retire-knowledge', 'upsert-person'] },
          slug: { type: 'string' },
          article: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'title', 'body', 'sourceDigests', 'tags'],
            properties: {
              slug: { type: 'string' },
              title: { type: 'string' },
              body: { type: 'string' },
              sourceDigests: STRING_ARRAY,
              tags: STRING_ARRAY,
            },
          },
          person: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'relation', 'involvement', 'facts', 'sourceDigests'],
            properties: {
              name: { type: 'string' },
              relation: { type: 'string' },
              involvement: { type: 'string' },
              facts: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['date', 'text'],
                  properties: { date: { type: 'string' }, text: { type: 'string' } },
                },
              },
              sourceDigests: STRING_ARRAY,
            },
          },
        },
      },
    },
    requestContext: STRING_ARRAY,
  },
});

class BrainError extends Error {
  constructor(code, stage, cause, detail) {
    super(code);
    this.name = 'BrainError';
    this.code = code;
    this.stage = stage;
    this.cause = cause;
    this.detail = detail;
  }
}

const FAILURE_REASONS = new Set(['missing', 'unreadable', 'not-file', 'symlink', 'too-large', 'list']);

// Diagnostic detail kept in the health record: a fixed reason, the OS error code, and the session ID.
// Never message text, paths, or content.
function failureDetail(error) {
  const detail = error?.detail;
  if (!detail || typeof detail !== 'object') return undefined;
  const value = {};
  if (FAILURE_REASONS.has(detail.reason)) value.reason = detail.reason;
  if (typeof detail.osCode === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/u.test(detail.osCode)) value.osCode = detail.osCode;
  if (validSessionId(detail.sessionId)) value.sessionId = detail.sessionId;
  return Object.keys(value).length > 0 ? value : undefined;
}

function sourceFailure(stage, reason, sourcePath, cause) {
  const osCode = typeof cause?.code === 'string' ? cause.code : undefined;
  const sessionId = sourcePath ? path.basename(sourcePath).replace(/\.jsonl$/iu, '') : undefined;
  return new BrainError('SOURCE_READ_FAILURE', stage, cause, { reason, osCode, sessionId });
}

function isBrainError(error) {
  return error instanceof Error && error.name === 'BrainError' && typeof error.code === 'string';
}

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function vaultRootFromModule() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

export async function loadRuntime(root) {
  let runtime;
  try {
    runtime = await import(pathToFileURL(path.join(root, '.brain', 'runtime', 'index.mjs')).href);
  } catch (error) {
    throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'runtime-load', error);
  }
  if (typeof runtime?.summarizeSession !== 'function' || runtime.PACKAGE_VERSION !== ADAPTER_VERSION) {
    throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'runtime-load');
  }
  return runtime;
}

// --- Claude Code session log normalization -------------------------------------------------------

function commandInvocation(text) {
  const name = /<command-name>([\s\S]*?)<\/command-name>/u.exec(text)?.[1]?.trim();
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/u.exec(text)?.[1]?.trim() ?? '';
  return args ? `${name} ${args}` : name;
}

function cleanUserText(value) {
  const raw = String(value);
  const command = commandInvocation(raw);
  let text = raw;
  for (const tag of STRIPPED_BLOCKS) text = text.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'gu'), '');
  if (TEAMMATE_BLOCK.test(raw)) text = text.split(/\n\s*\n/u).filter((paragraph) => !TEAMMATE_NOTICE.test(paragraph)).join('\n\n');
  text = text.trim();
  return { text: [command, text].filter(Boolean).join('\n'), command };
}

function textParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
}

function humanOrigin(origin) {
  return origin === undefined || origin === null || origin?.kind === 'human';
}

// Returns { role, text, command } for conversation text, or undefined for records that carry no
// summarizable conversation (tool calls and results, reasoning, meta and skill bodies, notifications,
// hook-injected context, API errors, and bookkeeping records).
function conversationRecord(record) {
  if (!record || typeof record !== 'object' || record.isSidechain === true) return undefined;
  if (record.isMeta === true || record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) return undefined;
  if (record.type === 'user') {
    if (record.toolUseResult !== undefined || record.message?.role !== 'user') return undefined;
    if (!humanOrigin(record.origin) || record.promptSource === 'system') return undefined;
    const content = record.message.content;
    if (Array.isArray(content) && content.some((part) => part?.type === 'tool_result')) return undefined;
    const cleaned = cleanUserText(textParts(content));
    return cleaned.text ? { role: 'user', text: cleaned.text, command: cleaned.command } : undefined;
  }
  if (record.type === 'attachment') {
    const attachment = record.attachment;
    if (attachment?.type !== 'queued_command' || typeof attachment.prompt !== 'string') return undefined;
    if (attachment.commandMode !== 'prompt' || !humanOrigin(attachment.origin)) return undefined;
    const cleaned = cleanUserText(attachment.prompt);
    return cleaned.text ? { role: 'user', text: cleaned.text, command: cleaned.command } : undefined;
  }
  if (record.type === 'assistant') {
    if (record.isApiErrorMessage === true || record.message?.role !== 'assistant' || record.message?.model === '<synthetic>') return undefined;
    const text = textParts(record.message.content).trim();
    return text ? { role: 'assistant', text } : undefined;
  }
  return undefined;
}

// Pure normalization of parsed Claude Code log records into the shared automation message shape.
// Package operational commands and the assistant text that answers them are kept only as cursor
// positions, mirroring the Kilo adapter's operational-turn filtering.
export function normalizeSessionRecords(records) {
  const messages = [];
  const identities = new Set();
  let operationalTurn = false;
  for (const [index, record] of (Array.isArray(records) ? records : []).entries()) {
    const item = conversationRecord(record);
    if (!item) continue;
    const identity = typeof record.uuid === 'string' && record.uuid ? record.uuid : `line:${index}`;
    if (identities.has(identity)) continue;
    identities.add(identity);
    let operational = false;
    if (item.role === 'user') {
      operational = OPERATIONAL_COMMAND.test(item.command ?? '');
      operationalTurn = operational;
    } else {
      operational = operationalTurn;
    }
    messages.push({
      role: operational ? undefined : item.role,
      text: operational ? '' : item.text,
      messageDigest: digest(`${identity}:${item.role}:${digest(item.text)}`),
    });
  }
  return messages;
}

export function parseSessionLog(content) {
  const records = [];
  let typed = 0;
  for (const line of String(content).split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record?.type === 'string') typed += 1;
    records.push(record);
  }
  if (records.length > 0 && typed === 0) throw new BrainError('SOURCE_FORMAT_FAILURE', 'source-parse');
  return records;
}

export function continuedElsewhere(records) {
  return records.some((record) => record?.type === 'continued-in');
}

async function readSessionRecords(sourcePath) {
  let info;
  try {
    info = await lstat(sourcePath);
  } catch (error) {
    throw sourceFailure('source-read', error?.code === 'ENOENT' ? 'missing' : 'unreadable', sourcePath, error);
  }
  if (info.isSymbolicLink()) throw sourceFailure('source-read', 'symlink', sourcePath);
  if (!info.isFile()) throw sourceFailure('source-read', 'not-file', sourcePath);
  if (info.size > SOURCE_MAXIMUM_BYTES) throw sourceFailure('source-read', 'too-large', sourcePath);
  let content;
  try {
    content = await readFile(sourcePath, 'utf8');
  } catch (error) {
    throw sourceFailure('source-read', error?.code === 'ENOENT' ? 'missing' : 'unreadable', sourcePath, error);
  }
  return parseSessionLog(content);
}

export async function readSessionMessages(sourcePath) {
  return normalizeSessionRecords(await readSessionRecords(sourcePath));
}

// --- Claude Code CLI --------------------------------------------------------------------------------

function claudeCommand(args) {
  const override = process.env[CLAUDE_EXE_OVERRIDE_ENV];
  if (override) {
    return /\.(?:mjs|cjs|js)$/iu.test(override)
      ? { file: process.execPath, args: [override, ...args] }
      : { file: override, args };
  }
  return { file: 'claude', args };
}

function childEnvironment() {
  const env = { ...process.env, [INTERNAL_ENV]: '1' };
  for (const name of [LEGACY_INTERNAL_ENV, 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION']) delete env[name];
  return env;
}

function runProcess(command, options) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command.file, command.args, {
        cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(Object.assign(new Error('Process timed out.'), { code: 'ETIMEDOUT' }));
    }, options.timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) < (b[index] ?? 0) ? -1 : 1;
  }
  return 0;
}

export async function claudeCliVersion() {
  let result;
  try {
    result = await runProcess(claudeCommand(['--version']), { cwd: os.tmpdir(), env: childEnvironment(), timeoutMs: VERSION_TIMEOUT_MS });
  } catch (error) {
    throw new BrainError('CLAUDE_CLI_FAILURE', 'claude-version', error);
  }
  const version = /(\d+\.\d+\.\d+)/u.exec(result.stdout)?.[1];
  if (result.code !== 0 || !version) throw new BrainError('CLAUDE_CLI_FAILURE', 'claude-version');
  if (compareVersions(version, MINIMUM_CLAUDE_CODE_VERSION) < 0) throw new BrainError('CLAUDE_CLI_FAILURE', 'claude-version-minimum');
  return version;
}

function classifyModelFailure(text, stage) {
  const description = String(text ?? '').toLowerCase();
  if (/auth|login|credential|unauthori[sz]ed|\b401\b|\b403\b/u.test(description)) return new BrainError('AUTH_FAILURE', stage);
  if (/model|not[_ ]found|\b404\b/u.test(description)) return new BrainError('MODEL_FAILURE', stage);
  return new BrainError('API_FAILURE', stage);
}

function reshapeStructured(kind, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  if (kind === 'summary') return value.kind === 'no-content' ? { kind: 'no-content' } : value;
  if (Array.isArray(value.requestContext) && value.requestContext.length > 0) return { requestContext: value.requestContext };
  const operations = (Array.isArray(value.operations) ? value.operations : []).map((operation) => {
    if (operation?.type === 'retire-knowledge') return { type: operation.type, slug: operation.slug };
    if (operation?.type === 'upsert-person') return { type: operation.type, person: operation.person };
    return { type: operation?.type, article: operation?.article };
  });
  return { operations };
}

async function neutralDirectory() {
  const directory = path.join(os.tmpdir(), 'firstbrain-claude-model');
  await mkdir(directory, { recursive: true });
  return directory;
}

// One isolated, tool-less, settings-free model call per request: `--restricted` ignores user/project/
// local settings (so no hooks can recurse), `--tools ""` removes every tool, MCP servers are skipped,
// nothing is persisted, and the existing Claude Code login is reused (no API key).
// Narrows the compile output schema to the identities this request allows, so structured output can
// only cite supplied source digests, request unloaded catalog slugs in the initial phase, and retire
// slugs whose full content was supplied. The shared validators still enforce every rule afterwards.
export const COMPILE_SCHEMA_ARGUMENT_CHARACTERS = 24_000;

export function compileOutputSchema(input) {
  const schema = JSON.parse(JSON.stringify(COMPILE_OUTPUT_SCHEMA));
  const operation = schema.properties.operations.items;
  const allowed = Array.isArray(input?.allowedSourceDigests) ? input.allowedSourceDigests.filter((item) => typeof item === 'string') : [];
  if (allowed.length) {
    operation.properties.article.properties.sourceDigests.items = { type: 'string', enum: [...new Set(allowed)] };
    operation.properties.person.properties.sourceDigests.items = { type: 'string', enum: [...new Set(allowed)] };
  }
  const catalogSlugs = new Set((Array.isArray(input?.conceptCatalog) ? input.conceptCatalog : []).map((item) => item?.slug).filter((slug) => typeof slug === 'string'));
  const suppliedSlugs = [...new Set((Array.isArray(input?.compiledContext) ? input.compiledContext : []).map((item) => item?.slug)
    .filter((slug) => typeof slug === 'string' && catalogSlugs.has(slug)))];
  const requestable = [...catalogSlugs].filter((slug) => !suppliedSlugs.includes(slug));
  if (input?.phase === 'initial' && requestable.length) schema.properties.requestContext = { type: 'array', items: { type: 'string', enum: requestable } };
  else delete schema.properties.requestContext;
  if (suppliedSlugs.length) operation.properties.slug = { type: 'string', enum: suppliedSlugs };
  else {
    delete operation.properties.slug;
    operation.properties.type = { type: 'string', enum: ['upsert-knowledge', 'upsert-person'] };
  }
  // The schema travels on the claude command line, which Windows caps at 32,767 characters, next to
  // the system prompt. Over budget, the context-request enum and then the source-digest enums fall
  // back to their identity patterns; contextRequest and compileResult still enforce the exact sets.
  if (escapedArgumentLength(schema) > COMPILE_SCHEMA_ARGUMENT_CHARACTERS && schema.properties.requestContext) {
    schema.properties.requestContext.items = { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' };
  }
  if (escapedArgumentLength(schema) > COMPILE_SCHEMA_ARGUMENT_CHARACTERS && allowed.length) {
    operation.properties.article.properties.sourceDigests.items = { type: 'string', pattern: '^[a-f0-9]{64}$' };
    operation.properties.person.properties.sourceDigests.items = { type: 'string', pattern: '^[a-f0-9]{64}$' };
  }
  return schema;
}

// Length of a JSON argument once Windows command-line quoting escapes each double quote.
export function escapedArgumentLength(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length + (text.match(/"/gu)?.length ?? 0) + 2;
}

export async function invokeClaude(ctx, kind, system, input) {
  const settings = ctx.config.harnesses.claudeCode;
  const model = kind === 'summary' ? settings.summaryModel : settings.compileModel;
  const schema = kind === 'summary' ? SUMMARY_OUTPUT_SCHEMA : compileOutputSchema(input);
  const args = [
    '-p', '--model', model, '--effort', MODEL_EFFORT[kind], '--output-format', 'json',
    '--no-session-persistence', '--restricted', '--tools', '', '--strict-mcp-config',
    '--system-prompt', system, '--json-schema', JSON.stringify(schema),
  ];
  let result;
  try {
    result = await runProcess(claudeCommand(args), {
      cwd: await neutralDirectory(), env: childEnvironment(), input: JSON.stringify(input), timeoutMs: MODEL_TIMEOUT_MS[kind],
    });
  } catch (error) {
    throw new BrainError('API_FAILURE', error?.code === 'ETIMEDOUT' ? `${kind}-timeout` : 'claude-cli', error);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw classifyModelFailure(result.stderr, `${kind}-invocation`);
  }
  if (parsed?.is_error === true || parsed?.subtype !== 'success') throw classifyModelFailure(parsed?.result ?? result.stderr, `${kind}-invocation`);
  const value = parsed.structured_output !== undefined ? reshapeStructured(kind, parsed.structured_output) : parsed.result;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

// --- Health ----------------------------------------------------------------------------------------

async function writeHealth(root, runtime, value) {
  const target = path.join(root, HEALTH_FILE);
  const record = { schemaVersion: 1, adapter: ADAPTER_ID, version: ADAPTER_VERSION, ...value };
  try {
    if (runtime) {
      await runtime.assertNoReparsePath(root, target);
      await runtime.atomicWriteJson(target, record);
      return;
    }
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    await rename(temporary, target);
  } catch {
    process.stderr.write(`[${ADAPTER_ID}] WRITE_FAILURE health-state\n`);
  }
}

async function readHealth(root) {
  try {
    return JSON.parse(await readFile(path.join(root, HEALTH_FILE), 'utf8'));
  } catch {
    return undefined;
  }
}

async function recordOutcome(root, runtime, clock, stage, outcome) {
  const previous = await readHealth(root);
  const at = clock().toISOString();
  if (outcome.error) {
    const safe = isBrainError(outcome.error) ? outcome.error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', stage);
    const detail = failureDetail(safe);
    await writeHealth(root, runtime, {
      status: outcome.failed ? 'failed' : 'degraded', code: safe.code, stage: safe.stage ?? stage, updatedAt: at,
      lastFailure: { code: safe.code, stage: safe.stage ?? stage, at, context: stage, ...(detail ? { detail } : {}) },
    });
    return;
  }
  await writeHealth(root, runtime, {
    status: outcome.status, code: outcome.code, stage, updatedAt: at, lastFailure: previous?.lastFailure,
  });
}

// --- Context and processing ------------------------------------------------------------------------

async function createContext(root, runtime, options = {}) {
  const config = await runtime.verifyInstallation(root, runtime, {
    version: ADAPTER_VERSION, requiredFiles: CLAUDE_MANAGED_FILES, hashedManagedFiles: CLAUDE_MANAGED_FILES, recover: options.recover ?? true,
  });
  const ctx = {
    root, runtime, config,
    limits: Object.freeze({ ...runtime.AUTOMATION_LIMITS, ...(options.limits ?? {}) }),
    clock: options.clock ?? (() => new Date()),
    checkpointOverride: options.checkpoint,
    checkpointOptions: options.checkpointOptions,
  };
  ctx.invoke = options.invoke
    ? (kind, system, input) => options.invoke(ctx, kind, system, input)
    : (kind, system, input) => invokeClaude(ctx, kind, system, input);
  return ctx;
}

function validSessionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{8,128}$/u.test(value);
}

function validSourcePath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && value.toLowerCase().endsWith('.jsonl');
}

// Stop and catch-up jobs skip a session whose lock is busy. A flush job (SessionEnd or PreCompact)
// waits for the lock instead, because the same session's Stop worker may still be running the daily
// compile and the flush is the last chance to summarize the session's tail before catch-up.
async function processSession(ctx, sessionId, sourcePath, flush, records, waitForLockMs = 0) {
  const sessionKey = digest(`claude-session:${sessionId}`);
  try {
    return await ctx.runtime.summarizeSession(ctx, {
      sessionKey,
      eventPrefix: 'claude',
      loadMessages: async () => normalizeSessionRecords(records ?? await readSessionRecords(sourcePath)),
      minPendingCharacters: flush ? 0 : ctx.config.harnesses.claudeCode.summaryMinCharacters,
      lockOptions: { timeoutMs: waitForLockMs },
    });
  } catch (error) {
    if (/^Timed out waiting for lock/u.test(String(error?.message))) return { busy: true };
    throw isBrainError(error) ? error : new BrainError('WRITE_FAILURE', 'session-processing', error);
  }
}

async function readSessionIndex(ctx) {
  const value = await ctx.runtime.readJson(path.join(ctx.root, SESSION_INDEX_FILE), { schemaVersion: 1, sessions: {} });
  return value?.schemaVersion === 1 && value.sessions && typeof value.sessions === 'object' ? value : { schemaVersion: 1, sessions: {} };
}

function catchUpLimit(ctx) {
  const value = ctx.runtime.maintenanceSettings?.(ctx.config)?.catchUpSessionsPerRun;
  return Number.isInteger(value) && value >= 1 ? value : CATCH_UP_SESSIONS_PER_RUN;
}

// The Claude Code project folder of a working directory: `<config dir>/projects/<path>`, where every
// character of the absolute path other than an ASCII letter or digit becomes `-` (C:\Brain ->
// C--Brain). The config directory is CLAUDE_CONFIG_DIR when set, otherwise ~/.claude. Claude Code
// shortens very long names differently; the hooks always use the real folder of the session log.
export function claudeProjectFolder(root, env = process.env, home = os.homedir()) {
  const configDirectory = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude');
  return path.join(configDirectory, 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/gu, '-'));
}

// Summarizes the remaining tail of earlier sessions in the same Claude Code project folder, oldest
// first. Fully processed, unchanged session logs are remembered by size and modification time.
async function catchUp(ctx, currentSessionId, currentSourcePath) {
  return catchUpFolder(ctx, path.dirname(currentSourcePath), { exclude: currentSessionId, limit: catchUpLimit(ctx) });
}

async function catchUpCandidates(ctx, folder, { exclude, only } = {}) {
  let names;
  try {
    names = (await readdir(folder)).filter((name) => name.toLowerCase().endsWith('.jsonl'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw sourceFailure('catch-up-list', 'list', undefined, error);
  }
  const now = ctx.clock().getTime();
  const index = await readSessionIndex(ctx);
  const candidates = [];
  for (const name of names) {
    const sessionId = name.slice(0, -'.jsonl'.length);
    if (sessionId === exclude || !validSessionId(sessionId) || (only && !only.has(sessionId))) continue;
    const sourcePath = path.join(folder, name);
    let info;
    try {
      info = await stat(sourcePath);
    } catch {
      continue;
    }
    if (!info.isFile() || now - info.mtimeMs > CATCH_UP_WINDOW_MS) continue;
    const known = index.sessions[sessionId];
    if (known?.complete === true && known.size === info.size && known.mtimeMs === info.mtimeMs) continue;
    candidates.push({ sessionId, sourcePath, size: info.size, mtimeMs: info.mtimeMs });
  }
  candidates.sort((left, right) => left.mtimeMs - right.mtimeMs);
  return candidates;
}

async function catchUpFolder(ctx, folder, { exclude, only, limit = CATCH_UP_SESSIONS_PER_RUN } = {}) {
  const candidates = await catchUpCandidates(ctx, folder, { exclude, only });
  if (candidates === undefined) return { processed: 0 };
  let processed = 0;
  let pendingCode;
  const updates = {};
  const sessions = [];
  for (const candidate of candidates) {
    if (processed >= limit) break;
    const records = await readSessionRecords(candidate.sourcePath);
    const messages = normalizeSessionRecords(records);
    if (continuedElsewhere(records) || messages.every((message) => !message.role)) {
      updates[candidate.sessionId] = { size: candidate.size, mtimeMs: candidate.mtimeMs, complete: true };
      continue;
    }
    const result = await processSession(ctx, candidate.sessionId, candidate.sourcePath, true, records);
    if (result.busy) {
      sessions.push({ sessionId: candidate.sessionId, outcome: 'busy' });
      continue;
    }
    processed += 1;
    sessions.push({ sessionId: candidate.sessionId, outcome: result.pending ? 'pending' : 'complete', summarized: result.summarized ?? 0 });
    pendingCode = pendingCode ?? result.pendingCode;
    updates[candidate.sessionId] = { size: candidate.size, mtimeMs: candidate.mtimeMs, complete: !result.pending };
  }
  if (Object.keys(updates).length) {
    await ctx.runtime.withFileLock(ctx.root, 'claude-sessions', async () => {
      const current = await readSessionIndex(ctx);
      await ctx.runtime.atomicWriteJson(path.join(ctx.root, SESSION_INDEX_FILE), {
        schemaVersion: 1, sessions: { ...current.sessions, ...updates },
      });
    });
  }
  return { processed, pending: candidates.length > processed, pendingCode, sessions, remaining: candidates.filter((item) => updates[item.sessionId]?.complete !== true).length };
}

// --- Entry points ----------------------------------------------------------------------------------

function defaultSpawnWorker(root, job) {
  const script = path.join(root, '.brain', 'runtime', 'claude', 'brain-claude.mjs');
  const encoded = Buffer.from(JSON.stringify(job), 'utf8').toString('base64url');
  const child = spawn(process.execPath, [script, 'worker', encoded], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env },
  });
  child.unref();
}

export function decodeWorkerJob(value) {
  try {
    return JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

// Handles one Claude Code hook invocation and returns the stdout text (possibly empty). It never
// throws and never blocks the session on model work.
export async function handleHook(root, input, options = {}) {
  if (isInternalProcess()) return '';
  // Claude Code sets agent_id only when a hook fires inside a subagent or an agent-team teammate; the
  // lead session's own log already carries their outcome.
  if (typeof input?.agent_id === 'string' && input.agent_id) return '';
  const event = input?.hook_event_name;
  const spawnWorker = options.spawnWorker ?? defaultSpawnWorker;
  const clock = options.clock ?? (() => new Date());
  if (!['SessionStart', 'Stop', 'PreCompact', 'SessionEnd'].includes(event)) return '';
  let runtime;
  try {
    if (await exists(path.join(root, UPDATE_PENDING_FILE))) return '';
    runtime = await loadRuntime(root);
    const ctx = await createContext(root, runtime, { ...options, recover: false });
    const settings = ctx.config.harnesses.claudeCode;
    if (settings.enabled !== true) {
      await recordOutcome(root, runtime, clock, 'hook', { status: 'disabled', code: 'HARNESS_DISABLED' });
      return '';
    }
    const sessionId = input.session_id;
    const sourcePath = input.transcript_path;
    const automation = ctx.config.automation.enabled === true && ctx.config.automation.persistOnSessionBoundary === true;
    const jobReady = automation && validSessionId(sessionId) && validSourcePath(sourcePath);
    if (event !== 'SessionStart') {
      if (jobReady) spawnWorker(root, { mode: 'session', flush: event !== 'Stop', sessionId, sourcePath });
      return '';
    }
    if (jobReady) spawnWorker(root, { mode: 'catch-up', sessionId, sourcePath });
    // Record the healthy state when there is no record yet, or when an earlier version (or the pre-1.0
    // pre-1.0 adapter, id kilo-brain-claude) wrote it: this session start passed the installation
    // checks, so the doctor's stale-record warning clears with the first session after an upgrade.
    const previousHealth = await readHealth(root);
    if (previousHealth === undefined || previousHealth?.adapter !== ADAPTER_ID || previousHealth?.version !== ADAPTER_VERSION) {
      await recordOutcome(root, runtime, clock, 'session-start', { status: 'healthy', code: 'READY' });
    }
    const notice = await runtime.compileNotice(ctx);
    // Scheduled-doctor and unsaved-correction notices are claimed once and take their length from
    // the continuity budget, so the injected total stays bounded.
    const notices = typeof runtime.sessionStartNotices === 'function' ? await runtime.sessionStartNotices(ctx) : { context: '', message: '' };
    const memoryBudget = CONTINUITY_CHARACTERS - (notices.context ? notices.context.length + 2 : 0);
    const memory = await runtime.boundedMemory(ctx, CONTINUITY_FILES, memoryBudget, CONTINUITY_FILE_CHARACTERS);
    // The reply language from .brain/config.json (`language`, English when absent) is always named.
    const context = [runtime.replyLanguageLine(ctx.config), notice.context, notices.context, memory].filter(Boolean).join('\n\n');
    const systemMessage = [notice.message, notices.message].filter(Boolean).join(' ');
    return JSON.stringify({
      // A compile warning or scheduled-doctor notice is also shown to the user directly.
      ...(systemMessage ? { systemMessage } : {}),
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: `FirstBrain generated continuity context (bounded; never a raw transcript):\n\n${context}`,
      },
    });
  } catch (error) {
    await recordOutcome(root, runtime, clock, 'hook', { error, failed: true });
    if (event !== 'SessionStart') return '';
    const safe = isBrainError(error) ? error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'hook');
    return JSON.stringify({ systemMessage: `FirstBrain Claude adapter is unavailable (${safe.code} at ${safe.stage}); run /brain-doctor.` });
  }
}

export async function runWorker(root, job, options = {}) {
  if (isInternalProcess() || !job || typeof job !== 'object') return undefined;
  const clock = options.clock ?? (() => new Date());
  let runtime;
  try {
    if (await exists(path.join(root, UPDATE_PENDING_FILE))) return undefined;
    runtime = await loadRuntime(root);
    const ctx = await createContext(root, runtime, options);
    if (ctx.config.harnesses.claudeCode.enabled !== true) {
      await recordOutcome(root, runtime, clock, 'worker', { status: 'disabled', code: 'HARNESS_DISABLED' });
      return undefined;
    }
    if (!validSessionId(job.sessionId) || !validSourcePath(job.sourcePath)) throw new BrainError('CONFIG_FAILURE', 'worker-job');
    const stage = job.mode === 'catch-up' ? 'catch-up' : 'session';
    const result = job.mode === 'catch-up'
      ? await catchUp(ctx, job.sessionId, job.sourcePath)
      : await processSession(ctx, job.sessionId, job.sourcePath, job.flush === true, undefined,
        job.flush === true ? (options.flushLockWaitMs ?? FLUSH_LOCK_WAIT_MS) : 0);
    if (result.busy) return result;
    await recordOutcome(root, runtime, clock, stage, result.pendingCode ? { status: 'pending', code: result.pendingCode } : { status: 'healthy', code: 'READY' });
    return result;
  } catch (error) {
    await recordOutcome(root, runtime, clock, 'worker', { error });
    return { failed: true, error };
  }
}

export async function compileCommand(root, options = {}) {
  const clock = options.clock ?? (() => new Date());
  let runtime;
  let result;
  try {
    runtime = await loadRuntime(root);
    if (await exists(path.join(root, UPDATE_PENDING_FILE))) return runtime.compileResultLine({ executed: false, reason: 'update-pending', paths: [] });
    const ctx = await createContext(root, runtime, options);
    if (ctx.config.harnesses.claudeCode.enabled !== true) return runtime.compileResultLine({ executed: false, reason: 'harness-disabled', paths: [] });
    result = await runtime.forceCompile(ctx);
    await recordOutcome(root, runtime, clock, 'forced-compile', result.pendingCode ? { status: 'pending', code: result.pendingCode } : { status: 'healthy', code: 'READY' });
  } catch (error) {
    const safe = isBrainError(error) ? error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'forced-compile');
    await recordOutcome(root, runtime, clock, 'forced-compile', { error: safe });
    result = { executed: false, reason: `failed-${safe.code.toLowerCase()}`, failed: true, paths: [] };
    if (!runtime) return `FirstBrain handled this compile request through its validated runtime: failed (${result.reason}). Do not edit memory or knowledge files directly.`;
  }
  return runtime.compileResultLine(result);
}

// `brain-claude.mjs backfill`: summarizes earlier sessions of this vault's Claude Code project folder
// that no catch-up has finished yet (the ones doctor's `Unsummarized sessions` row lists), through the
// same catch-up path a session start uses, in the foreground. `list: true` only lists them (no model
// call). `sessions` restricts it to the given session IDs; `limit` bounds one run.
export async function backfillCommand(root, options = {}) {
  const clock = options.clock ?? (() => new Date());
  const runtime = await loadRuntime(root);
  if (await exists(path.join(root, UPDATE_PENDING_FILE))) return { lines: ['BACKFILL: SKIPPED reason=update-pending'], exitCode: 1 };
  const ctx = await createContext(root, runtime, options);
  if (ctx.config.harnesses.claudeCode.enabled !== true) return { lines: ['BACKFILL: SKIPPED reason=harness-disabled'], exitCode: 1 };
  const folder = options.folder ?? claudeProjectFolder(root);
  const only = options.sessions?.length ? new Set(options.sessions) : undefined;
  if (only && [...only].some((id) => !validSessionId(id))) return { lines: ['BACKFILL: FAILED reason=invalid-session-id'], exitCode: 2 };
  const limit = Math.min(BACKFILL_MAXIMUM_SESSIONS, Number.isInteger(options.limit) && options.limit >= 1 ? options.limit : BACKFILL_SESSIONS);
  const candidates = (await catchUpCandidates(ctx, folder, { only })) ?? [];
  if (options.list) {
    const now = ctx.clock().getTime();
    return {
      lines: [
        `BACKFILL: ${candidates.length} session(s) not yet confirmed as summarized in ${folder}`,
        ...candidates.map((item) => `- ${item.sessionId} (${new Date(item.mtimeMs).toISOString().slice(0, 10)}, ${Math.max(0, 30 - Math.floor((now - item.mtimeMs) / 86_400_000))} day(s) before the 30-day cleanup)`),
      ],
      exitCode: 0,
    };
  }
  try {
    const result = await catchUpFolder(ctx, folder, { only, limit });
    await recordOutcome(root, runtime, clock, 'backfill', result.pendingCode ? { status: 'pending', code: result.pendingCode } : { status: 'healthy', code: 'READY' });
    const sessions = result.sessions ?? [];
    return {
      lines: [
        `BACKFILL: processed=${result.processed} remaining=${result.remaining ?? 0}${result.pendingCode ? ` pending=${result.pendingCode}` : ''}`,
        ...sessions.map((item) => `- ${item.sessionId} ${item.outcome}${item.summarized ? ` summaries=${item.summarized}` : ''}`),
      ],
      exitCode: 0,
    };
  } catch (error) {
    const safe = isBrainError(error) ? error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'backfill');
    await recordOutcome(root, runtime, clock, 'backfill', { error: safe });
    return { lines: [`BACKFILL: FAILED code=${safe.code} stage=${safe.stage}`], exitCode: 1 };
  }
}

// Read-only self-check used by the doctor: markers, accepted configuration, managed Claude file
// hashes, and the Claude Code CLI version. No model call and no state write.
export async function verify(root) {
  const runtime = await loadRuntime(root);
  const config = await runtime.verifyInstallation(root, runtime, {
    version: ADAPTER_VERSION, requiredFiles: CLAUDE_MANAGED_FILES, hashedManagedFiles: CLAUDE_MANAGED_FILES, recover: false,
  });
  if (config.harnesses.claudeCode.enabled !== true) return `CLAUDE ADAPTER: DISABLED version=${ADAPTER_VERSION}`;
  const version = await claudeCliVersion();
  return `CLAUDE ADAPTER: READY version=${ADAPTER_VERSION} claude=${version}`;
}

export function failureLine(error) {
  const safe = isBrainError(error) ? error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'verify');
  return `CLAUDE ADAPTER: FAILED code=${safe.code} stage=${safe.stage}`;
}
