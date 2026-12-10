// Deterministic bulk thread review, run from the vault root:
//
//   node .brain/runtime/thread-review.mjs plan <review.json> [--json]
//   node .brain/runtime/thread-review.mjs apply <review.json> [--undo <undo.json>] [--json]
//
// The review file is {"title":"short heading","operations":[{"id":"...","operation":"resolve"|"update"|"open","text":"..."}]}
// (`text` is required for update and open, empty or absent for resolve; every ID appears once).
// `apply` persists synthetic validated summary entries through persistValidatedSummaryBatch, so the
// daily audit entries, memory/threads.md, deduplication state, and memory/recent-sessions.md change in
// one recoverable transaction. Each entry is titled "<title> (i/n)", carries only thread updates and
// the tag `thread-review`, and has the event ID `review:<plan digest>:<part digest>`; the split into
// entries depends only on the file, so re-applying it is a deduplicated no-op. Resolve and update
// operations whose ID is no longer active are skipped and reported. `plan` runs the same batch as a
// dry run and writes nothing. `--undo` writes, before anything is persisted, a review file that
// reverses the operations about to be applied (re-open resolved threads with their current text,
// restore updated texts, resolve newly opened IDs). Compilation never sends review entries to the
// model (validatedSummaryContext in automation.mjs records them as processed), and
// memory/recent-sessions.md leaves them out.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as runtime from './index.mjs';
import { REVIEW_EVENT_PREFIX } from './memory-store.mjs';

export { REVIEW_EVENT_PREFIX };
export const REVIEW_TAG = 'thread-review';
export const REVIEW_TITLE_CHARACTERS = 160;
export const REVIEW_OPERATION_LIMIT = 20_000;
// lib/validate.mjs accepts at most 100 thread updates per summary, and the complete serialized entry
// must fit the 48,000-character per-entry summary limit (AUTOMATION_LIMITS.compileSummaryCharacters).
export const REVIEW_UPDATES_PER_ENTRY = 100;

const OPERATIONS = Object.freeze(['resolve', 'update', 'open']);
const THREAD_ID = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const STATE_FILE = path.join('.brain', 'runtime', 'state', 'memory-dedup.json');
const SIZING_DIGEST = '0'.repeat(64);
const SIZING_EVENT_ID = `${REVIEW_EVENT_PREFIX}${SIZING_DIGEST}:${SIZING_DIGEST}`;
const SIZING_SUFFIX = ` (${REVIEW_OPERATION_LIMIT}/${REVIEW_OPERATION_LIMIT})`;
const TEXT_LIST_LIMIT = 100;

export class ReviewInputError extends Error {
  constructor(problems) {
    super(`Invalid thread review: ${problems.join('; ')}`);
    this.name = 'ReviewInputError';
    this.problems = problems;
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Strict shape of a review file. Returns { title, operations } with resolve text normalized to ''.
export function normalizeReview(value) {
  if (!plainObject(value)) throw new ReviewInputError(['the review must be a JSON object']);
  const problems = [];
  const extra = Object.keys(value).filter((key) => key !== 'title' && key !== 'operations');
  if (extra.length) problems.push(`unexpected field(s): ${extra.join(', ')}`);
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  if (!title || title.length > REVIEW_TITLE_CHARACTERS || /[\u0000-\u001f\u007f]/u.test(title)) {
    problems.push(`title must be a single-line string of 1 to ${REVIEW_TITLE_CHARACTERS} characters`);
  }
  if (!Array.isArray(value.operations) || value.operations.length === 0 || value.operations.length > REVIEW_OPERATION_LIMIT) {
    throw new ReviewInputError([...problems, `operations must be an array of 1 to ${REVIEW_OPERATION_LIMIT} items`]);
  }
  const seen = new Set();
  const operations = [];
  value.operations.forEach((item, index) => {
    const at = `operations[${index}]`;
    if (!plainObject(item)) {
      problems.push(`${at} must be an object`);
      return;
    }
    const unexpected = Object.keys(item).filter((key) => !['id', 'operation', 'text'].includes(key));
    if (unexpected.length) problems.push(`${at} has unexpected field(s): ${unexpected.join(', ')}`);
    const { id, operation } = item;
    const text = item.text ?? '';
    if (typeof id !== 'string' || id.length > 120 || !THREAD_ID.test(id)) {
      problems.push(`${at}.id is not a valid thread ID`);
      return;
    }
    if (seen.has(id)) problems.push(`${at}.id ${id} appears more than once`);
    seen.add(id);
    if (!OPERATIONS.includes(operation)) {
      problems.push(`${at}.operation must be resolve, update, or open`);
      return;
    }
    if (typeof text !== 'string') {
      problems.push(`${at}.text must be a string`);
      return;
    }
    if (operation === 'resolve' && text !== '') problems.push(`${at}.text must be empty or absent for resolve`);
    if (operation !== 'resolve' && (!text.trim() || text.length > 1_000)) problems.push(`${at}.text must be 1 to 1000 characters for ${operation}`);
    operations.push({ id, operation, text: operation === 'resolve' ? '' : text });
  });
  if (problems.length) throw new ReviewInputError(problems);
  return { title, operations };
}

function countsOf(operations) {
  const counts = { resolve: 0, update: 0, open: 0 };
  for (const item of operations) counts[item.operation] += 1;
  return counts;
}

function entryInput({ eventId, sourceDigest, date }, title, operations) {
  const counts = countsOf(operations);
  return {
    eventId,
    sourceDigest,
    date,
    title,
    summary: `Bulk thread review: ${counts.resolve} resolved, ${counts.update} updated, ${counts.open} opened.`,
    facts: [],
    decisions: [],
    projects: [],
    people: [],
    threadUpdates: operations.map(({ id, operation, text }) => ({ id, operation, text })),
    tags: [REVIEW_TAG],
  };
}

// Deterministic split of every operation (in file order) into entries that satisfy the validator's
// thread-update cap and the per-entry character limit, sized with the longest possible title and
// event ID. Filtering inactive IDs later only shrinks an entry, so the split never depends on state.
function splitOperations(review, limit, safety) {
  const sizing = { eventId: SIZING_EVENT_ID, sourceDigest: SIZING_DIGEST, date: '2000-01-01' };
  const title = `${review.title}${SIZING_SUFFIX}`;
  const size = (operations) => runtime.serializedValidatedSummaryEntryCharacters(entryInput(sizing, title, operations), safety);
  const problems = [];
  review.operations.forEach((item, index) => {
    try {
      if (size([item]) > limit) problems.push(`operations[${index}] (${item.id}) alone exceeds the ${limit}-character entry limit`);
    } catch (error) {
      problems.push(`operations[${index}] (${item.id}): ${error.message}`);
    }
  });
  if (problems.length) throw new ReviewInputError(problems);
  const parts = [];
  let current = [];
  for (const item of review.operations) {
    const next = [...current, item];
    if (current.length && (next.length > REVIEW_UPDATES_PER_ENTRY || size(next) > limit)) {
      parts.push(current);
      current = [item];
    } else {
      current = next;
    }
  }
  if (current.length) parts.push(current);
  return parts;
}

async function readSnapshot(root, safety) {
  return runtime.withFileLock(root, 'validated-memory', async () => {
    const value = await runtime.readJson(path.join(root, STATE_FILE), { schemaVersion: 2, eventIds: {}, sourceDigests: {}, activeThreads: [] });
    if (!value || ![1, 2].includes(value.schemaVersion)) throw new Error('Memory deduplication state is invalid.');
    // mergeActiveThreads validates the active thread state exactly as persistence does.
    const activeThreads = runtime.mergeActiveThreads(value.activeThreads ?? [], [], safety);
    return {
      eventIds: plainObject(value.eventIds) ? value.eventIds : {},
      sourceDigests: plainObject(value.sourceDigests) ? value.sourceDigests : {},
      activeThreads,
    };
  });
}

// Pure planning step: entries to persist for `snapshot`, per-part status, counts, skipped IDs, and
// the operations that would reverse the batch.
function buildReview(review, snapshot, { date, limit, safety }) {
  const planDigest = runtime.digest(JSON.stringify(review));
  const parts = splitOperations(review, limit, safety);
  const active = new Map(snapshot.activeThreads.map((item) => [item.id, item.text]));
  const entries = [];
  const unknown = [];
  const undo = [];
  const effective = [];
  const status = { write: 0, alreadyApplied: 0, nothingToChange: 0 };
  let alreadyAppliedOperations = 0;
  parts.forEach((operations, index) => {
    const partDigest = runtime.digest(JSON.stringify(operations));
    const eventId = `${REVIEW_EVENT_PREFIX}${planDigest}:${partDigest}`;
    const sourceDigest = runtime.digest(JSON.stringify({ review: planDigest, part: partDigest }));
    if (snapshot.eventIds[eventId] || snapshot.sourceDigests[sourceDigest]) {
      status.alreadyApplied += 1;
      alreadyAppliedOperations += operations.length;
      return;
    }
    const kept = [];
    for (const item of operations) {
      if (item.operation !== 'open' && !active.has(item.id)) unknown.push({ id: item.id, operation: item.operation });
      else kept.push(item);
    }
    if (kept.length === 0) {
      status.nothingToChange += 1;
      return;
    }
    status.write += 1;
    effective.push(...kept);
    entries.push(entryInput({ eventId, sourceDigest, date }, `${review.title} (${index + 1}/${parts.length})`, kept));
    for (const item of kept) {
      if (item.operation === 'resolve') undo.push({ id: item.id, operation: 'open', text: active.get(item.id) });
      else if (active.has(item.id)) undo.push({ id: item.id, operation: 'update', text: active.get(item.id) });
      else undo.push({ id: item.id, operation: 'resolve', text: '' });
    }
  });
  const after = runtime.mergeActiveThreads(snapshot.activeThreads, entries, safety);
  return {
    title: review.title,
    planDigest,
    date,
    activeBefore: snapshot.activeThreads.length,
    activeAfter: after.length,
    requested: { operations: review.operations.length, ...countsOf(review.operations) },
    toChange: { operations: effective.length, ...countsOf(effective) },
    opensReplacingActiveText: effective.filter((item) => item.operation === 'open' && active.has(item.id)).length,
    entries: { total: parts.length, ...status, alreadyAppliedOperations },
    unknown,
    inputs: entries,
    undo,
  };
}

function persistOptions(config, clock, limits, dryRun) {
  return {
    dryRun,
    recordedAt: clock().toISOString(),
    maximumSerializedEntryCharacters: limits.compileSummaryCharacters,
    secretsMode: runtime.secretsModeOf(config),
  };
}

async function review(root, value, options, dryRun) {
  const vault = path.resolve(root);
  const { config } = options;
  const clock = options.clock ?? (() => new Date());
  const limits = { ...runtime.AUTOMATION_LIMITS, ...(options.limits ?? {}) };
  const safety = { secretsMode: runtime.secretsModeOf(config) };
  const normalized = normalizeReview(value);
  const snapshot = await readSnapshot(vault, safety);
  const built = buildReview(normalized, snapshot, { date: runtime.localDate(clock()), limit: limits.compileSummaryCharacters, safety });
  let persisted = { accepted: 0, paths: [] };
  if (built.inputs.length) {
    if (!dryRun && options.undoPath) {
      const undo = { title: `Undo: ${built.title}`.slice(0, REVIEW_TITLE_CHARACTERS).trim(), operations: built.undo };
      await writeFile(options.undoPath, `${JSON.stringify(undo, null, 2)}\n`, 'utf8');
    }
    persisted = await runtime.persistValidatedSummaryBatch(vault, built.inputs, persistOptions(config, clock, limits, dryRun));
  }
  const { inputs, undo, ...report } = built;
  return {
    mode: dryRun ? 'plan' : 'apply',
    ...report,
    // Entries the persistence accepted (plan: would accept); already recorded events are never rewritten.
    entriesAccepted: persisted.accepted,
    paths: persisted.paths.map((item) => item.split(path.sep).join('/')),
    undoPath: !dryRun && options.undoPath && inputs.length ? options.undoPath : undefined,
  };
}

// Validates `value` against the active thread state and dry-runs the persistence; writes nothing.
// `options.config` is the vault configuration (for `secrets.mode`).
export async function planThreadReview(root, value, options = {}) {
  return review(root, value, options, true);
}

// Persists the review in one transaction. Concurrent reviews are serialized by the `thread-review`
// lock; the persistence itself takes the summarizer's `validated-memory` lock. As in a summary job,
// the active thread snapshot is read just before that lock, so a thread a concurrent summary resolves
// in between is at most recorded as resolved or updated twice; the merge applies only matching IDs.
export async function applyThreadReview(root, value, options = {}) {
  return runtime.withFileLock(path.resolve(root), 'thread-review', () => review(root, value, options, false));
}

function idList(items) {
  const shown = items.slice(0, TEXT_LIST_LIMIT).map((item) => `  - ${item.id} (${item.operation})`);
  if (items.length > TEXT_LIST_LIMIT) shown.push(`  - … and ${items.length - TEXT_LIST_LIMIT} more (use --json for the full list)`);
  return shown;
}

export function formatReport(report) {
  const counts = (value) => `${value.resolve} resolve, ${value.update} update, ${value.open} open`;
  const lines = [
    `FirstBrain thread review ${report.mode}: ${report.title}`,
    `Plan digest: ${report.planDigest}`,
    `Requested: ${report.requested.operations} operation(s) (${counts(report.requested)})`,
    `Entries: ${report.entries.total} (${report.entries.write} to write, ${report.entries.alreadyApplied} already applied, ${report.entries.nothingToChange} with nothing left to change)`,
    `To change: ${report.toChange.operations} operation(s) (${counts(report.toChange)}); ${report.opensReplacingActiveText} open(s) replace an active thread's text`,
    `Active threads: ${report.activeBefore} -> ${report.activeAfter}`,
  ];
  if (report.entries.alreadyApplied) lines.push(`Already applied: ${report.entries.alreadyAppliedOperations} operation(s) in ${report.entries.alreadyApplied} entr${report.entries.alreadyApplied === 1 ? 'y' : 'ies'} are recorded and stay unchanged.`);
  if (report.unknown.length) lines.push(`Warning: ${report.unknown.length} resolve/update ID(s) are not active and are skipped:`, ...idList(report.unknown));
  const entries = `${report.entriesAccepted} daily entr${report.entriesAccepted === 1 ? 'y' : 'ies'}`;
  if (report.mode === 'plan') lines.push(report.entriesAccepted ? `Would write ${entries}: ${report.paths.join(', ')}` : 'Would write nothing.');
  else lines.push(report.entriesAccepted ? `Wrote ${entries}: ${report.paths.join(', ')}` : 'Nothing was written.');
  if (report.undoPath) lines.push(`Undo review: ${report.undoPath}`);
  return lines.join('\n');
}

const USAGE = 'Usage: node .brain/runtime/thread-review.mjs plan|apply <review.json> [--undo <undo.json>] [--json]';

function parseArguments(argv) {
  const [mode, file, ...rest] = argv;
  const flags = { json: false, undo: undefined };
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === '--json') flags.json = true;
    else if (rest[index] === '--undo' && mode === 'apply' && rest[index + 1]) flags.undo = rest[(index += 1)];
    else return undefined;
  }
  if (!['plan', 'apply'].includes(mode) || !file) return undefined;
  return { mode, file, ...flags };
}

// Returns the process exit code: 0 on success (skipped IDs are warnings), 1 on invalid input or a
// failed validation or write (nothing is persisted), 2 on a usage error.
export async function main(argv, io = {}) {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const args = parseArguments(argv);
  if (!args) {
    err.write(`${USAGE}\n`);
    return 2;
  }
  const root = path.resolve(io.cwd ?? process.cwd());
  try {
    let value;
    try {
      value = JSON.parse((await readFile(path.resolve(root, args.file), 'utf8')).replace(/^﻿/u, ''));
    } catch (error) {
      throw new ReviewInputError([`cannot read ${args.file} as JSON (${error.message})`]);
    }
    const config = await runtime.verifyInstallation(root, runtime, { recover: args.mode === 'apply' });
    const options = { config, clock: io.clock, undoPath: args.undo ? path.resolve(root, args.undo) : undefined };
    const report = args.mode === 'apply' ? await applyThreadReview(root, value, options) : await planThreadReview(root, value, options);
    out.write(`${args.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
    return 0;
  } catch (error) {
    const detail = error instanceof ReviewInputError ? error.problems.join('\n  ')
      : runtime.isBrainError(error) ? `${error.code} at ${error.stage}${error.cause?.message ? `: ${error.cause.message}` : ''}`
      : error.message;
    err.write(`Thread review ${args.mode} failed; memory was not changed.\n  ${detail}\n`);
    return 1;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const invoked = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
}

if (invokedDirectly()) process.exitCode = await main(process.argv.slice(2));
