// Token-usage attribution report from local Claude Code transcripts (brain-claude.mjs `usage report`).
// Read-only and stateless: it reads <projects>/<project>/<session>.jsonl and
// <session>/subagents/**/agent-*.jsonl (projects = --root, or CLAUDE_CONFIG_DIR/projects, or
// ~/.claude/projects) and writes nothing.
//
// Reports fresh tokens (input + output + cache write) and cache reads by day, model, project folder,
// main session vs subagent (agent type and model), the top sessions and turns, the session-start
// breakdown, the largest tool outputs and hook contexts, and the cache read/write ratio. Token numbers
// are measured (the API `usage` fields); `est` / `tokens_est` numbers are characters / 4.
//
// Deduplication: forked or resumed sessions copy history into several files. Each API response
// (message.id + requestId), tool result (tool_use_id), hook context and attachment (record uuid) is
// counted once, credited to the earliest transcript (first timestamp, then file creation time).
// Streaming writes one response several times; the copy with the largest output is kept.
//
// Privacy: never prints or keeps message text, prompts, titles, or task descriptions; only counts,
// sizes, ids, model, tool, hook, and agent-type names, instruction file paths, and timestamps.
//
// Character sizes follow Python's rules (code points, and JSON with ", " and ": " separators) so the
// numbers match the reference implementation the report was ported from. The transcript record types it
// reads are undocumented: a Claude Code format change can silently zero parts of the breakdown.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CHARS_PER_TOKEN = 4;
const SKIP_PREFIXES = Object.freeze([
  '{"type":"api-request-blob"', '{"type":"file-history-snapshot"', '{"type":"file-history-delta"',
  '{"type":"data-flow-records"', '{"type":"queue-operation"',
]);
// attachment type -> [startup label, fields whose text length is the injected size]
const STARTUP = Object.freeze({
  skill_listing: ['skill listing', ['content']],
  agent_listing_delta: ['agent listing', ['addedLines']],
  mcp_instructions_delta: ['MCP instructions', ['addedBlocks']],
  deferred_tools_delta: ['deferred tool names', ['addedLines']],
  session_context: ['session context', ['context']],
  environment: ['environment', ['snapshot']],
  prompt_snapshot: ['system prompt', ['systemPrompt']],
  model: ['model identity', ['text']],
  date: ['date', ['date']],
});
// Transcript-only records, left out of the start breakdown (hook_success is the hook's raw output; what
// reaches the model is its hook_additional_context).
const NOT_SENT = new Set(['hook_success', 'deferred_tools_record']);
const INSTRUCTIONS_LABEL = 'CLAUDE.md / instruction files';
const TOOL_DEFINITIONS_LABEL = 'tool definitions (request shape)';

export const TOKEN_REPORT_USAGE = 'Usage: brain-claude.mjs usage report [--days N] [--project TEXT] [--session ID] [--top N] [--json] [--root DIR]';

// --- Python-compatible value helpers ---

const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const get = (value, key) => (isObject(value) && has(value, key) ? value[key] : undefined);

// Python truthiness of a JSON value.
function truthy(value) {
  if (value === undefined || value === null || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return true;
}
const or = (value, fallback) => (truthy(value) ? value : fallback);

// Length in code points (Python len of a str).
function codePoints(text) {
  let pairs = 0;
  for (let index = 0; index < text.length - 1; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        pairs += 1;
        index += 1;
      }
    }
  }
  return text.length - pairs;
}

// Python repr of a JSON number: integers as digits, floats in shortest round-trip form, with an
// exponent below 1e-4. (A float written as an integer, such as 1.0, reads as an integer here.)
function pyNumber(value) {
  if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : value < 0 ? '-Infinity' : 'NaN';
  if (Number.isInteger(value)) return Math.abs(value) < 1e21 ? String(value) : value.toExponential().replace(/e([+-])(\d)$/u, 'e$10$2');
  const [mantissa, exponent] = value.toExponential().split('e');
  const power = Number(exponent);
  if (power < -4) return `${mantissa}e-${String(-power).padStart(2, '0')}`;
  return String(value);
}

// Python repr of a float (an integral value keeps its ".0").
const pyFloat = (value) => (Number.isInteger(value) && Math.abs(value) < 1e16 ? value.toFixed(1) : pyNumber(value));

// Python str() of a scalar JSON value.
function pyString(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return pyNumber(value);
  return pyDumps(value);
}

// json.dumps(value, ensure_ascii=False) with Python's default separators.
function pyDumps(value) {
  if (value === null || value === undefined) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return pyNumber(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyDumps).join(', ')}]`;
  return `{${Object.keys(value).map((key) => `${JSON.stringify(key)}: ${pyDumps(value[key])}`).join(', ')}}`;
}
const dumpsLength = (value) => codePoints(pyDumps(value));

// Python len() of a JSON value (0 where Python would fail).
function pyLength(value) {
  if (typeof value === 'string') return codePoints(value);
  if (Array.isArray(value)) return value.length;
  if (isObject(value)) return Object.keys(value).length;
  return 0;
}

// The items Python's `for x in value` visits.
function pyItems(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return Array.from(value);
  if (isObject(value)) return Object.keys(value);
  return [];
}

// Python int() of a JSON value (0 where Python would fail).
function pyInt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (value === true) return 1;
  if (typeof value === 'string' && /^\s*[+-]?\d+(?:_\d+)*\s*$/u.test(value)) return Number(value.replaceAll('_', '').trim());
  return 0;
}

// Python round(value, digits): the exact binary value rounded half to even.
export function pyRound(value, digits = 0) {
  if (!Number.isFinite(value) || Math.abs(value) >= 1e21) return value;
  const negative = value < 0;
  const [whole, fraction = ''] = Math.abs(value).toFixed(100).split('.');
  const kept = fraction.slice(0, digits);
  const rest = fraction.slice(digits);
  let up;
  if (rest[0] > '5') up = true;
  else if (rest[0] < '5' || rest[0] === undefined) up = false;
  else if (/[1-9]/u.test(rest.slice(1))) up = true;
  else up = Number((digits > 0 ? kept : whole).slice(-1)) % 2 === 1;
  const scaled = BigInt(whole + kept) + (up ? 1n : 0n);
  const result = Number(scaled) / 10 ** digits;
  return negative ? -result : result;
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
const sortDescending = (items, key) => [...items].sort((a, b) => key(b) - key(a));
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// --- Time ---

function toLocal(timestamp) {
  if (typeof timestamp !== 'string') return undefined;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? new Date(parsed) : undefined;
}
const pad = (value) => String(value).padStart(2, '0');
const isoDay = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
function dayOf(timestamp) {
  const date = toLocal(timestamp);
  return date ? isoDay(date) : '';
}

// --- Character sizes ---

// Character length of a value: strings directly, containers as the sum of their strings.
function jlen(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return codePoints(value);
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + jlen(item), 0);
  if (isObject(value)) {
    if (get(value, 'type') === 'image') return 0;
    if (typeof get(value, 'text') === 'string') return codePoints(value.text);
    return dumpsLength(value);
  }
  return codePoints(pyString(value));
}

function attachmentSize(attachment) {
  const type = get(attachment, 'type');
  if (type === 'instructions') {
    return pyItems(or(get(attachment, 'files'), [])).filter(isObject).reduce((sum, file) => sum + pyLength(or(get(file, 'content'), '')), 0);
  }
  if (type === 'hook_additional_context') return jlen(get(attachment, 'content'));
  if (typeof type === 'string' && has(STARTUP, type)) return STARTUP[type][1].reduce((sum, field) => sum + jlen(get(attachment, field)), 0);
  return Math.max(dumpsLength(attachment) - dumpsLength({ type: type ?? null }), 0);
}

// True when a user record carries a typed prompt (no text is kept).
function isUserPrompt(message) {
  let content = get(message, 'content');
  if (Array.isArray(content)) {
    if (content.some((part) => isObject(part) && get(part, 'type') === 'tool_result')) return false;
    content = content.filter((part) => isObject(part) && get(part, 'type') === 'text').map((part) => pyString(or(get(part, 'text'), ''))).join('\n');
  }
  if (typeof content !== 'string') return false;
  const text = content.trim();
  return Boolean(text) && !text.startsWith('<local-command') && !text.startsWith('<command-name>');
}

// --- Discovery ---

function shortPath(value, home) {
  return value.toLowerCase().startsWith(home.toLowerCase()) ? `~${value.slice(home.length)}` : value;
}

export function projectsRoot({ root, env = process.env, homedir = os.homedir() } = {}) {
  const expand = (value) => (value === '~' || value.startsWith('~/') || value.startsWith('~\\') ? path.join(homedir, value.slice(1)) : value);
  if (root) return path.normalize(expand(String(root)));
  const config = env.CLAUDE_CONFIG_DIR;
  return path.join(config ? path.normalize(expand(config)) : path.join(homedir, '.claude'), 'projects');
}

const windows = (platform) => platform === 'win32';
// Python pathlib ordering: by path parts, case-folded on Windows.
function pathOrder(platform) {
  return (a, b) => {
    const parts = (value) => (windows(platform) ? value.toLowerCase() : value).split(/[\\/]/u);
    const left = parts(a);
    const right = parts(b);
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      if (left[index] !== right[index]) return compareText(left[index], right[index]);
    }
    return left.length - right.length;
  };
}

function entries(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isDirectory(file) {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

// A name matching `<prefix>*<suffix>` (pathlib glob: case-insensitive on Windows).
function matches(name, prefix, suffix, platform) {
  const fold = (value) => (windows(platform) ? value.toLowerCase() : value);
  const text = fold(name);
  return text.length >= prefix.length + suffix.length && text.startsWith(fold(prefix)) && text.endsWith(fold(suffix));
}
const stem = (name) => name.slice(0, name.length - path.extname(name).length);

function readMeta(file) {
  try {
    const value = JSON.parse(readFileSync(path.join(path.dirname(file), `${stem(path.basename(file))}.meta.json`), 'utf8'));
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

function walkAgents(directory, platform, found = []) {
  for (const entry of entries(directory)) {
    const full = path.join(directory, entry.name);
    if (matches(entry.name, 'agent-', '.jsonl', platform)) found.push(full);
    let directoryEntry = entry.isDirectory();
    if (entry.isSymbolicLink()) directoryEntry = false;
    if (directoryEntry) walkAgents(full, platform, found);
  }
  return found;
}

function projectFolders(root, project, platform) {
  return entries(root).map((entry) => path.join(root, entry.name)).sort(pathOrder(platform))
    .filter((folder) => isDirectory(folder) && (!project || path.basename(folder).toLowerCase().includes(project.toLowerCase())));
}

// { path, project, session, meta } for main (meta null) and subagent transcripts.
function* discover(root, project, platform, sessionIds) {
  for (const folder of projectFolders(root, project, platform)) {
    let mains = entries(folder).filter((entry) => matches(entry.name, '', '.jsonl', platform)).map((entry) => path.join(folder, entry.name)).sort(pathOrder(platform));
    if (sessionIds) mains = mains.filter((file) => sessionIds.has(stem(path.basename(file))));
    for (const file of mains) {
      const session = stem(path.basename(file));
      yield { file, project: path.basename(folder), session, meta: null };
      const subagents = path.join(folder, session, 'subagents');
      if (!isDirectory(subagents)) continue;
      for (const agentFile of walkAgents(subagents, platform).sort(pathOrder(platform))) {
        const meta = readMeta(agentFile);
        meta._workflow = path.relative(subagents, agentFile).split(/[\\/]/u).includes('workflows');
        yield { file: agentFile, project: path.basename(folder), session, meta };
      }
    }
  }
}

// --- Parsing ---

// The lines of a file as Python's text mode yields them (universal newlines, invalid UTF-8 replaced, a
// byte order mark kept).
async function* readLines(file) {
  const handle = await open(file, 'r');
  try {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let rest = '';
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      const text = bytesRead ? decoder.decode(buffer.subarray(0, bytesRead), { stream: true }) : decoder.decode();
      rest += text;
      // A \r\n split across two reads yields one extra empty line, which is skipped like any other.
      const parts = rest.split(/\r\n|\r|\n/u);
      rest = parts.pop();
      for (const line of parts) yield line;
      if (!bytesRead) break;
    }
    if (rest) yield rest;
  } finally {
    await handle.close();
  }
}

function birthTime(stats, platform) {
  return platform === 'linux' ? stats.ctimeMs : stats.birthtimeMs;
}

// Reads one transcript and returns text-free metrics.
async function parseTranscript({ file, project, session, meta }, context) {
  const stats = statSync(file);
  const name = path.basename(file);
  const result = {
    path: file, project, session, main: meta === null,
    agentType: null, agentModel: null, toolUseId: null,
    birth: birthTime(stats, context.platform), firstTs: null,
    requests: new Map(), tools: new Map(), hooks: new Map(), atts: new Map(), toolTurn: new Map(),
    derivedFrom: [], startup: null,
  };
  if (meta !== null) {
    result.agentType = pyString(or(get(meta, 'agentType'), 'unknown')) + (truthy(meta._workflow) ? ' (workflow)' : '');
    result.agentModel = get(meta, 'model') ?? null;
    result.toolUseId = get(meta, 'toolUseId') ?? null;
  }
  const toolNames = new Map();
  let promptIndex = -1;
  let seenReply = false;
  const parts = new Map();
  const instructions = new Map();
  const shapes = new Map();
  let shapeHash = null;
  let firstShape = null;
  const addPart = (label, size) => parts.set(label, (parts.get(label) ?? 0) + size);
  for await (const line of readLines(file)) {
    if (SKIP_PREFIXES.some((prefix) => line.startsWith(prefix))) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(record)) continue;
    const kind = get(record, 'type');
    const ts = get(record, 'timestamp') ?? null;
    if (typeof ts === 'string' && ts && (result.firstTs === null || ts < result.firstTs)) result.firstTs = ts;
    if (kind === 'derived-from') {
      for (const item of pyItems(or(get(record, 'sessions'), []))) if (isObject(item)) result.derivedFrom.push(get(item, 'id') ?? null);
      continue;
    }
    if (kind === 'api-request-shape') {
      const shape = or(get(record, 'shape'), {});
      const tools = or(get(shape, 'tools'), []);
      const perTool = new Map();
      for (const tool of pyItems(tools)) if (isObject(tool)) perTool.set(has(tool, 'name') ? tool.name : '?', dumpsLength(tool));
      shapes.set(get(record, 'shapeHash') ?? null, {
        system: pyItems(or(get(shape, 'system'), [])).reduce((sum, block) => sum + jlen(block), 0),
        tools: dumpsLength(tools),
        toolCount: pyLength(tools),
        perTool,
      });
      firstShape = or(firstShape, get(record, 'shapeHash') ?? null);
      continue;
    }
    if (kind === 'api-request') {
      if (!seenReply) shapeHash = get(record, 'shapeHash') ?? null;
      continue;
    }
    if (kind === 'attachment') {
      const attachment = or(get(record, 'attachment'), {});
      const type = pyString(or(get(attachment, 'type'), '?'));
      const size = isObject(attachment) ? attachmentSize(attachment) : 0;
      const uid = or(get(record, 'uuid'), `${name}:${result.atts.size}`);
      result.atts.set(uid, [ts, type, size]);
      if (type === 'hook_additional_context') {
        // Only unusual kinds (e.g. AgentsFileText: a nested AGENTS.md injected after a tool call), not the
        // ordinary Settings/Project/Plugin hook text sources.
        const odd = pyItems(or(get(attachment, 'hookKinds'), [])).map(pyString).filter((item) => !item.includes('HookText'));
        const hookName = pyString(or(get(attachment, 'hookName'), '?')) + (odd.length ? ` [${odd.join(',')}]` : '');
        result.hooks.set(uid, [ts, or(get(attachment, 'hookEvent'), '?'), hookName, size]);
      }
      if (!seenReply && !NOT_SENT.has(type)) {
        let label;
        if (type === 'instructions') {
          for (const item of pyItems(or(get(attachment, 'files'), []))) {
            if (!isObject(item)) continue;
            const key = shortPath(pyString(or(get(item, 'path'), '?')), context.home);
            instructions.set(key, (instructions.get(key) ?? 0) + pyLength(or(get(item, 'content'), '')));
          }
          label = INSTRUCTIONS_LABEL;
        } else if (type === 'hook_additional_context') {
          label = `hook context: ${pyString(or(get(attachment, 'hookEvent'), '?'))} (${result.hooks.get(uid)[2]})`;
        } else if (has(STARTUP, type)) {
          label = STARTUP[type][0];
        } else {
          label = `other attachment: ${type}`;
        }
        addPart(label, size);
      }
      continue;
    }
    const message = get(record, 'message');
    if (!isObject(message)) continue;
    if (kind === 'user') {
      const content = get(message, 'content');
      if (Array.isArray(content)) {
        for (const part of content) {
          if (isObject(part) && get(part, 'type') === 'tool_result') {
            const toolUseId = get(part, 'tool_use_id') ?? null;
            const id = or(toolUseId, `${name}:t${result.tools.size}`);
            result.tools.set(id, [ts, toolNames.has(toolUseId) ? toolNames.get(toolUseId) : 'unknown', jlen(get(part, 'content'))]);
          }
        }
      }
      if (!seenReply) addPart('user messages before first reply', jlen(content));
      if (truthy(get(record, 'isMeta')) || truthy(get(record, 'isCompactSummary'))) continue;
      if (isUserPrompt(message)) promptIndex += 1;
      continue;
    }
    if (kind !== 'assistant') continue;
    for (const part of pyItems(or(get(message, 'content'), []))) {
      if (isObject(part) && get(part, 'type') === 'tool_use') {
        const id = get(part, 'id') ?? null;
        toolNames.set(id, or(get(part, 'name'), 'unknown'));
        result.toolTurn.set(id, Math.max(promptIndex, 0));
      }
    }
    const usage = get(message, 'usage');
    const model = get(message, 'model');
    if (!isObject(usage) || !truthy(model) || model === '<synthetic>') continue;
    let key = `${pyString(or(get(message, 'id'), ''))}:${pyString(or(get(record, 'requestId'), ''))}`;
    if (key === ':') key = or(get(record, 'uuid'), `${name}:r${result.requests.size}`);
    const cache = or(get(usage, 'cache_creation'), {});
    const total = pyInt(or(get(usage, 'cache_creation_input_tokens'), 0));
    const oneHour = pyInt(or(get(cache, 'ephemeral_1h_input_tokens'), 0));
    let fiveMinute = pyInt(or(get(cache, 'ephemeral_5m_input_tokens'), 0));
    if (fiveMinute + oneHour !== total) fiveMinute = Math.max(total - oneHour, 0);
    const row = [ts, model, pyInt(or(get(usage, 'input_tokens'), 0)), pyInt(or(get(usage, 'output_tokens'), 0)),
      fiveMinute, oneHour, pyInt(or(get(usage, 'cache_read_input_tokens'), 0)), Math.max(promptIndex, 0)];
    const old = result.requests.get(key);
    if (old === undefined || row[3] > old[3]) result.requests.set(key, row);
    if (!seenReply) {
      seenReply = true;
      const shape = shapes.get(shapeHash) ?? shapes.get(firstShape);
      if (shape) { // the real request's system blocks replace the snapshot copy
        parts.set('system prompt', shape.system);
        parts.set(TOOL_DEFINITIONS_LABEL, shape.tools);
      }
      result.startup = {
        ts, model: row[1], key, firstCtx: row[2] + row[4] + row[5] + row[6], parts, instructions,
        toolCount: shape ? shape.toolCount : null, perTool: shape ? shape.perTool : new Map(),
      };
    }
  }
  return result;
}

// --- Aggregation ---

const FIELDS = Object.freeze(['input', 'output', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'requests']);
const bucket = () => Object.fromEntries(FIELDS.map((field) => [field, 0]));
function add(target, row) {
  target.input += row[2];
  target.output += row[3];
  target.cache_write_5m += row[4];
  target.cache_write_1h += row[5];
  target.cache_read += row[6];
  target.requests += 1;
  return target;
}
const fresh = (value) => value.input + value.output + value.cache_write_5m + value.cache_write_1h;
const finish = (value) => ({ ...value, fresh: fresh(value) });
const minText = (a, b) => (b < a ? b : a);
const maxText = (a, b) => (b > a ? b : a);

function startupReport(starts, top) {
  if (!starts.length) return { sessions: 0 };
  const count = starts.length;
  const contexts = starts.map((start) => start.firstCtx);
  const parts = new Map();
  const instructions = new Map();
  const perTool = new Map();
  const toolCounts = [];
  const shaped = starts.filter((start) => start.toolCount !== null).length;
  for (const start of starts) {
    for (const [key, value] of start.parts) parts.set(key, (parts.get(key) ?? 0) + value);
    for (const [key, value] of start.instructions) instructions.set(key, (instructions.get(key) ?? 0) + value);
    for (const [key, value] of start.perTool) perTool.set(key, (perTool.get(key) ?? 0) + value);
    if (start.toolCount !== null) toolCounts.push(start.toolCount);
  }
  // Tool definitions exist only where the transcript kept the request shape: averaged over those.
  const divisor = (key) => (key === TOOL_DEFINITIONS_LABEL ? (shaped || 1) : count);
  const partList = sortDescending([...parts].map(([key, value]) => ({
    part: key, chars_avg: pyRound(value / divisor(key)), tokens_est: pyRound(value / divisor(key) / CHARS_PER_TOKEN),
  })), (item) => item.chars_avg);
  const estimate = partList.reduce((sum, item) => sum + item.chars_avg, 0) / CHARS_PER_TOKEN;
  const average = mean(contexts);
  return {
    sessions: count,
    with_request_shape: shaped,
    first_ctx_measured: { avg: pyRound(average), median: pyRound(median(contexts)), min: Math.min(...contexts), max: Math.max(...contexts) },
    parts: partList,
    estimated_sum_tokens: pyRound(estimate),
    unexplained_tokens: pyRound(average - estimate),
    instruction_files: sortDescending([...instructions].map(([key, value]) => ({
      file: key, chars_avg: pyRound(value / count), tokens_est: pyRound(value / count / CHARS_PER_TOKEN),
      loaded_in: starts.filter((start) => start.instructions.has(key)).length,
    })), (item) => item.chars_avg),
    loaded_tools_avg: toolCounts.length ? pyRound(mean(toolCounts), 1) : null,
    largest_tool_definitions: sortDescending([...perTool].map(([key, value]) => ({ tool: key, chars_avg: pyRound(value / (shaped || 1)) })), (item) => item.chars_avg).slice(0, top),
    series: [...starts].sort((a, b) => compareText(a.ts ?? '', b.ts ?? '')).slice(-30).map((start) => ({ ts: start.ts, first_ctx: start.firstCtx })),
  };
}

// Builds the report. Options: days (0 = all time; default 7, or 0 with session), project, session, top
// (default 10), root (the projects folder), env, homedir, platform, now() -> Date.
export async function buildTokenReport(options = {}) {
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const context = { home: homedir, platform };
  const root = projectsRoot({ root: options.root, env, homedir });
  const top = options.top ?? 10;
  const project = options.project || null;
  const sessionFilter = options.session || null;
  const days = options.days ?? (sessionFilter ? 0 : 7);
  const today = (options.now ?? (() => new Date()))();
  const cutoffDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  const cutoff = days > 0 ? isoDay(cutoffDate) : '';
  const cutoffEpochMs = cutoff ? cutoffDate.getTime() : 0;
  const rootIsDirectory = isDirectory(root);

  const parsed = [];
  let targets = null;
  if (sessionFilter) {
    // The session itself plus the sessions it was forked or resumed from (they may own copies).
    const want = new Set();
    const done = new Set();
    for (const folder of rootIsDirectory ? projectFolders(root, project, platform) : []) {
      for (const entry of entries(folder)) if (matches(entry.name, sessionFilter, '.jsonl', platform)) want.add(stem(entry.name));
    }
    for (;;) {
      const batch = new Set([...want].filter((id) => !done.has(id)));
      if (!batch.size) break;
      for (const id of batch) done.add(id);
      for (const item of rootIsDirectory ? discover(root, project, platform, batch) : []) {
        const transcript = await parseTranscript(item, context);
        parsed.push(transcript);
        for (const id of transcript.derivedFrom) if (truthy(id)) want.add(id);
      }
    }
    targets = new Set(parsed.map((item) => item.session).filter((id) => id.startsWith(sessionFilter)));
  } else {
    const files = [];
    for (const item of rootIsDirectory ? discover(root, project, platform) : []) {
      try {
        if (statSync(item.file).mtimeMs < cutoffEpochMs) continue; // last written before the window
      } catch {
        continue;
      }
      files.push(item);
    }
    for (const item of files) {
      try {
        parsed.push(await parseTranscript(item, context));
      } catch {
        // An unreadable transcript is skipped.
      }
    }
  }

  parsed.sort((a, b) => compareText(a.firstTs ?? '~', b.firstTs ?? '~') || (a.birth - b.birth) || compareText(a.path, b.path));
  const seen = { request: new Set(), tool: new Set(), hook: new Set(), att: new Set() };
  const rawRequests = parsed.reduce((sum, item) => sum + item.requests.size, 0);
  let requests = [];
  let tools = [];
  let hooks = [];
  let atts = [];
  let startups = [];
  const turnKey = (session, id) => JSON.stringify([session, id ?? null]);
  const turnOfTool = new Map(); // (session, tool_use_id) -> prompt index in the main transcript
  for (const item of parsed) {
    if (!item.main) continue;
    for (const [id, index] of item.toolTurn) if (!turnOfTool.has(turnKey(item.session, id))) turnOfTool.set(turnKey(item.session, id), index);
  }
  for (const item of parsed) {
    for (const [key, row] of item.requests) {
      if (seen.request.has(key)) continue;
      seen.request.add(key);
      requests.push([item, key, row]);
    }
    for (const [kind, source, target] of [['tool', item.tools, tools], ['hook', item.hooks, hooks], ['att', item.atts, atts]]) {
      for (const [key, value] of source) {
        if (seen[kind].has(key)) continue;
        seen[kind].add(key);
        target.push([item, value]);
      }
    }
    if (item.startup) startups.push([item, item.startup]);
  }
  const owner = new Map();
  for (const [item, key] of requests) if (!owner.has(key)) owner.set(key, item);
  startups = startups.filter(([item, start]) => owner.get(start.key) === item);

  const keep = (item, ts) => (!cutoff || dayOf(ts) >= cutoff) && (targets === null || targets.has(item.session));
  requests = requests.filter(([item, , row]) => keep(item, row[0]));
  tools = tools.filter(([item, value]) => keep(item, value[0]));
  hooks = hooks.filter(([item, value]) => keep(item, value[0]));
  atts = atts.filter(([item, value]) => keep(item, value[0]));
  startups = startups.filter(([item, start]) => keep(item, start.ts));

  const total = bucket();
  const byDay = new Map();
  const byModel = new Map();
  const byProject = new Map();
  const byRole = new Map();
  const byAgent = new Map();
  const sessions = new Map();
  const turns = new Map();
  const into = (map, key, make = bucket) => {
    if (!map.has(key)) map.set(key, make());
    return map.get(key);
  };
  for (const [item, , row] of requests) {
    add(total, row);
    add(into(byDay, dayOf(row[0])), row);
    add(into(byModel, row[1]), row);
    add(into(byProject, item.project), row);
    add(into(byRole, item.main ? 'main session' : 'subagent'), row);
    if (!item.main) add(into(byAgent, JSON.stringify([item.agentType, row[1]])), row);
    const session = into(sessions, item.session, () => ({ project: item.project, main: bucket(), sub: bucket(), first: row[0], last: row[0], models: new Set(), agents: new Set() }));
    add(session[item.main ? 'main' : 'sub'], row);
    session.first = minText(session.first, row[0]);
    session.last = maxText(session.last, row[0]);
    session.models.add(row[1]);
    if (!item.main) session.agents.add(item.path);
    const index = item.main ? row[7] : turnOfTool.get(turnKey(item.session, item.toolUseId));
    if (index !== undefined && index !== null) {
      const turn = into(turns, JSON.stringify([item.session, index]), () => ({ session: item.session, index, project: item.project, main: bucket(), sub: bucket(), start: row[0], models: new Set() }));
      add(turn[item.main ? 'main' : 'sub'], row);
      turn.start = minText(turn.start, row[0]);
      turn.models.add(row[1]);
    }
  }
  const rows = (map, label) => sortDescending([...map].map(([key, value]) => ({ ...finish(value), [label]: key })), (item) => item.fresh);
  const sortedModels = (set) => [...set].sort(compareText);

  const finished = finish(total);
  const written = finished.cache_write_5m + finished.cache_write_1h;
  const inputSide = finished.cache_read + written + finished.input;
  const report = {
    scope: {
      projects_root: shortPath(root, homedir), days, from_day: cutoff || null, to_day: isoDay(today),
      project_filter: project, session_filter: sessionFilter, transcripts_read: parsed.length,
      responses_raw: rawRequests, responses_counted: requests.length, chars_per_token_estimate: CHARS_PER_TOKEN,
      labels: 'token counts are measured (API usage); *_est values are chars / 4',
    },
    totals: finished,
    cache: {
      read_per_write: written ? pyRound(finished.cache_read / written, 2) : null,
      write_1h_share: written ? pyRound(finished.cache_write_1h / written, 3) : null,
      read_share_of_input: inputSide ? pyRound(finished.cache_read / inputSide, 3) : null,
    },
  };
  report.by_day = rows(byDay, 'day').sort((a, b) => compareText(a.day, b.day));
  report.by_model = rows(byModel, 'model');
  report.by_project = rows(byProject, 'project');
  report.main_vs_subagent = rows(byRole, 'role');
  report.by_agent = rows(byAgent, 'key').map(({ key, ...rest }) => {
    const [agentType, model] = JSON.parse(key);
    return { ...rest, agent_type: agentType, model };
  });
  report.agent_transcripts = new Set(requests.filter(([item]) => !item.main).map(([item]) => item.path)).size;
  report.top_sessions = sortDescending([...sessions].map(([key, value]) => ({
    session: key, project: value.project, first: value.first, last: value.last,
    fresh: fresh(value.main) + fresh(value.sub), main_fresh: fresh(value.main), subagent_fresh: fresh(value.sub),
    cache_read: value.main.cache_read + value.sub.cache_read, requests: value.main.requests + value.sub.requests,
    subagents: value.agents.size, models: sortedModels(value.models),
  })), (item) => item.fresh).slice(0, top);
  report.top_turns = sortDescending([...turns.values()].map((value) => ({
    session: value.session, turn: value.index + 1, project: value.project, start: value.start,
    fresh: fresh(value.main) + fresh(value.sub), main_fresh: fresh(value.main), subagent_fresh: fresh(value.sub),
    cache_read: value.main.cache_read + value.sub.cache_read, requests: value.main.requests + value.sub.requests,
    models: sortedModels(value.models),
  })), (item) => item.fresh).slice(0, top);

  report.session_start = startupReport(startups.filter(([item]) => item.main).map(([, start]) => start), top);
  const subStart = new Map();
  for (const [item, start] of startups) if (!item.main) into(subStart, item.agentType, () => []).push(start);
  report.subagent_start = sortDescending([...subStart].map(([key, list]) => ({
    agent_type: key, transcripts: list.length,
    first_ctx_avg: pyRound(mean(list.map((start) => start.firstCtx))),
    instructions_chars_avg: pyRound(mean(list.map((start) => start.parts.get(INSTRUCTIONS_LABEL) ?? 0))),
    tool_definitions_chars_avg: pyRound(mean(list.map((start) => start.parts.get(TOOL_DEFINITIONS_LABEL) ?? 0))),
  })), (item) => item.transcripts);

  const byTool = new Map();
  for (const [, [, toolName, chars]] of tools) {
    const entry = into(byTool, toolName, () => ({ tool: toolName, calls: 0, chars: 0, max_chars: 0 }));
    entry.calls += 1;
    entry.chars += chars;
    entry.max_chars = Math.max(entry.max_chars, chars);
  }
  for (const entry of byTool.values()) entry.tokens_est = pyRound(entry.chars / CHARS_PER_TOKEN);
  report.tool_outputs_by_tool = sortDescending([...byTool.values()], (item) => item.chars).slice(0, Math.max(top, 15));
  report.largest_tool_outputs = sortDescending(tools, ([, value]) => value[2]).slice(0, top).map(([item, [ts, toolName, chars]]) => ({
    tool: toolName, chars, tokens_est: pyRound(chars / CHARS_PER_TOKEN), session: item.session, subagent: !item.main, ts,
  }));
  const byHook = new Map();
  for (const [, [, event, hookName, chars]] of hooks) {
    const entry = into(byHook, JSON.stringify([event, hookName]), () => ({ event, hook: hookName, count: 0, chars: 0, max_chars: 0 }));
    entry.count += 1;
    entry.chars += chars;
    entry.max_chars = Math.max(entry.max_chars, chars);
  }
  for (const entry of byHook.values()) {
    entry.tokens_est = pyRound(entry.chars / CHARS_PER_TOKEN);
    entry.avg_chars = pyRound(entry.chars / entry.count);
  }
  report.hook_contexts = sortDescending([...byHook.values()], (item) => item.chars);
  report.largest_hook_contexts = sortDescending(hooks, ([, value]) => value[3]).slice(0, top).map(([item, [ts, event, hookName, chars]]) => ({
    event, hook: hookName, chars, session: item.session, ts,
  }));
  const byAttachment = new Map();
  for (const [, [, type, size]] of atts) {
    const entry = into(byAttachment, type, () => ({ type, count: 0, chars: 0 }));
    entry.count += 1;
    entry.chars += size;
  }
  report.attachments_by_type = sortDescending([...byAttachment.values()], (item) => item.chars).slice(0, 15);
  return report;
}

// --- Text output ---

function formatNumber(value) {
  const number = value || 0;
  if (Math.abs(number) >= 1e9) return `${pyRound(number / 1e9, 2).toFixed(2)}B`;
  if (Math.abs(number) >= 1e6) return `${pyRound(number / 1e6, 2).toFixed(2)}M`;
  if (Math.abs(number) >= 1e4) return `${pyRound(number / 1e3, 1).toFixed(1)}K`;
  return String(pyRound(number));
}

function hourMinute(ts) {
  const date = toLocal(ts);
  return date ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}` : '-';
}

function table(lines, title, columns, data, note) {
  lines.push('', `== ${title}${note ? `  (${note})` : ''}`);
  if (!data.length) {
    lines.push('  (none)');
    return;
  }
  const cells = data.map((row) => columns.map(([, cell]) => pyString(cell(row))));
  const widths = columns.map(([heading], index) => Math.max(codePoints(heading), ...cells.map((row) => codePoints(row[index]))));
  const align = (value, index) => {
    const fill = ' '.repeat(Math.max(0, widths[index] - codePoints(value)));
    return index === 0 ? value + fill : fill + value;
  };
  lines.push(`  ${columns.map(([heading], index) => align(heading, index)).join('  ')}`);
  for (const row of cells) lines.push(`  ${row.map(align).join('  ')}`);
}

function tokenColumns(first, key) {
  return [[first, (row) => row[key]], ['fresh', (row) => formatNumber(row.fresh)], ['input', (row) => formatNumber(row.input)],
    ['output', (row) => formatNumber(row.output)], ['cw5m', (row) => formatNumber(row.cache_write_5m)],
    ['cw1h', (row) => formatNumber(row.cache_write_1h)], ['cache_read', (row) => formatNumber(row.cache_read)],
    ['reqs', (row) => row.requests]];
}

export function formatTokenReport(report) {
  const { scope, totals, cache } = report;
  const lines = [
    `Token attribution  ${scope.from_day || 'all time'} .. ${scope.to_day}  project~${scope.project_filter || '*'}${scope.session_filter ? `  session ${scope.session_filter}` : ''}`,
    `transcripts read ${scope.transcripts_read}, API responses ${scope.responses_counted} counted (${scope.responses_raw} before cross-file dedupe)`,
    'token numbers are MEASURED (API usage); "est" numbers are ESTIMATED as chars / 4',
    '',
    `fresh ${formatNumber(totals.fresh)} = input ${formatNumber(totals.input)} + output ${formatNumber(totals.output)} + cache write ${formatNumber(totals.cache_write_5m)} (5m) + ${formatNumber(totals.cache_write_1h)} (1h);  cache read ${formatNumber(totals.cache_read)}`,
  ];
  if (cache.read_per_write !== null) {
    lines.push(`cache: ${pyFloat(cache.read_per_write)} reads per written token; 1h share of writes ${pyRound(100 * cache.write_1h_share).toFixed(0)}%; cache read is ${pyRound(100 * cache.read_share_of_input, 1).toFixed(1)}% of input-side tokens`);
  }
  table(lines, 'by day', tokenColumns('day', 'day'), report.by_day);
  table(lines, 'by model', tokenColumns('model', 'model'), report.by_model);
  table(lines, 'by project folder', tokenColumns('project', 'project'), report.by_project);
  table(lines, 'main session vs subagent', tokenColumns('role', 'role'), report.main_vs_subagent, `${report.agent_transcripts} agent transcripts`);
  table(lines, 'subagents by agent type / model', [['agent type', (row) => row.agent_type], ['model', (row) => row.model], ...tokenColumns('', 'fresh').slice(1)], report.by_agent.slice(0, 15));
  const sessionColumns = [['session', (row) => row.session.slice(0, 8)], ['project', (row) => row.project.slice(0, 24)],
    ['start', (row) => hourMinute(row.first ?? row.start)], ['fresh', (row) => formatNumber(row.fresh)],
    ['main', (row) => formatNumber(row.main_fresh)], ['subagents', (row) => formatNumber(row.subagent_fresh)],
    ['cache_read', (row) => formatNumber(row.cache_read)], ['reqs', (row) => row.requests]];
  table(lines, 'top sessions by fresh tokens', [...sessionColumns, ['agents', (row) => row.subagents]], report.top_sessions);
  table(lines, 'top turns by fresh tokens (main + subagents started in that turn)', [sessionColumns[0], ['turn', (row) => `#${row.turn}`], ...sessionColumns.slice(1)], report.top_turns);

  const start = report.session_start;
  lines.push('', `== session start (main sessions whose first request is their own: ${start.sessions})`);
  if (start.sessions) {
    const measured = start.first_ctx_measured;
    lines.push(`  first request context, MEASURED: avg ${formatNumber(measured.avg)}, median ${formatNumber(measured.median)}, min ${formatNumber(measured.min)}, max ${formatNumber(measured.max)} tokens`);
    table(lines, 'start parts, averaged per session (ESTIMATED tokens)', [['part', (row) => row.part], ['chars', (row) => formatNumber(row.chars_avg)], ['tokens_est', (row) => formatNumber(row.tokens_est)]], start.parts);
    lines.push(`  estimated sum ${formatNumber(start.estimated_sum_tokens)} tokens; measured minus estimated ${formatNumber(start.unexplained_tokens)} (tokenizer ratio differences, framing, unparsed parts)`);
    lines.push(`  request shape (system blocks + tool definitions) kept in ${start.with_request_shape} of ${start.sessions} sessions; tool definitions are averaged over those`);
    table(lines, 'instruction files at start (avg per session)', [['file', (row) => row.file], ['chars', (row) => formatNumber(row.chars_avg)], ['tokens_est', (row) => formatNumber(row.tokens_est)], ['sessions', (row) => row.loaded_in]], start.instruction_files);
    table(lines, `largest loaded tool definitions (avg chars; ${pyString(start.loaded_tools_avg)} tools loaded on average)`, [['tool', (row) => row.tool], ['chars', (row) => formatNumber(row.chars_avg)]], start.largest_tool_definitions);
  }
  table(lines, 'subagent start (first request context MEASURED, parts in chars)', [['agent type', (row) => row.agent_type], ['n', (row) => row.transcripts],
    ['first_ctx', (row) => formatNumber(row.first_ctx_avg)], ['instr_chars', (row) => formatNumber(row.instructions_chars_avg)],
    ['tooldef_chars', (row) => formatNumber(row.tool_definitions_chars_avg)]], report.subagent_start.slice(0, 12));
  table(lines, 'tool outputs by tool (sizes only)', [['tool', (row) => row.tool], ['calls', (row) => row.calls], ['chars', (row) => formatNumber(row.chars)],
    ['tokens_est', (row) => formatNumber(row.tokens_est)], ['max_chars', (row) => formatNumber(row.max_chars)]], report.tool_outputs_by_tool);
  table(lines, 'largest single tool outputs', [['tool', (row) => row.tool], ['chars', (row) => formatNumber(row.chars)], ['tokens_est', (row) => formatNumber(row.tokens_est)],
    ['session', (row) => row.session.slice(0, 8)], ['where', (row) => (row.subagent ? 'subagent' : 'main')], ['time', (row) => hourMinute(row.ts)]], report.largest_tool_outputs);
  table(lines, 'hook contexts (additionalContext, sizes only)', [['event', (row) => row.event], ['hook', (row) => row.hook], ['count', (row) => row.count],
    ['chars', (row) => formatNumber(row.chars)], ['avg', (row) => formatNumber(row.avg_chars)], ['max', (row) => formatNumber(row.max_chars)],
    ['tokens_est', (row) => formatNumber(row.tokens_est)]], report.hook_contexts);
  table(lines, 'transcript attachments by type (not all are sent to the model)', [['type', (row) => row.type], ['count', (row) => row.count], ['chars', (row) => formatNumber(row.chars)]], report.attachments_by_type);
  return lines;
}

// Parses the `usage report` arguments: { options } or { error }.
export function parseTokenReportArguments(argv) {
  const options = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    if (argument === '--json') {
      options.json = true;
      continue;
    }
    if (!['--days', '--project', '--session', '--top', '--root'].includes(argument)) return { error: `Unknown argument: ${argument}` };
    const value = argv[(index += 1)];
    if (value === undefined) return { error: `Missing a value for ${argument}.` };
    if (argument === '--days' || argument === '--top') {
      if (!/^[0-9]{1,5}$/u.test(String(value))) return { error: `Invalid ${argument} value '${value}'; expected a whole number from 0.` };
      options[argument.slice(2)] = Number(value);
    } else {
      if (!String(value)) return { error: `Empty value for ${argument}.` };
      options[argument.slice(2)] = String(value);
    }
  }
  return { options };
}
