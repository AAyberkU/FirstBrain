// Manual compiled-knowledge consolidation, run from the vault root only when the user asks for it
// (Brain automation never runs it):
//
//   node .brain/runtime/knowledge-review.mjs plan <review.json> [--json]
//   node .brain/runtime/knowledge-review.mjs apply <review.json> [--undo <undo.json>] [--expect-plan <digest>] [--json]
//   node .brain/runtime/knowledge-review.mjs search "<query>" [--limit N] [--json] [--rebuild]
//
// `search` is the read-only vault search for agents (compiled knowledge, thread entries, and project
// notes; see the vault search section of knowledge-store.mjs). It prints the best passage of up to
// --limit notes (default 3, at most 10) with its path, heading, a short excerpt, and the matched terms.
// A missing or stale index is rebuilt first (--rebuild always rebuilds it); nothing else is written
// except a content-free usage record (time and result paths, never the query).
//
// The review file is {"title":"short heading","operations":[...]} holding exactly the compile operation
// shapes, {"type":"upsert-knowledge","article":{"slug","title","body","sourceDigests":[...],"tags":[...]}}
// (optionally with "keywords":[...]; an upsert without keywords keeps the note's current keywords) and
// {"type":"retire-knowledge","slug":"..."}; every slug appears at most once (up to 2,000 operations).
// `plan` validates the file against the current notes and dry-runs the persistence; it writes nothing.
// `apply` persists every operation in one recoverable transaction through persistKnowledgeReview in
// knowledge-store.mjs (notes, knowledge/index.md links, content safety with the vault's secrets.mode,
// slug and title identity, atomic writes); memory/processed-daily.json is never changed.
//
// - Preconditions: each existing slug the review upserts or retires is bound to the content SHA-256 read
//   when the review is planned, checked again under the store lock and at promotion; a new slug must
//   still be absent. The plan digest covers the file and those hashes, so `apply --expect-plan <digest>`
//   refuses unless every touched note is still exactly as `plan` saw it (for example after a compile).
// - Provenance: every source digest must already be in a current compiled note or recorded for a
//   compiled summary in memory/processed-daily.json. Review upserts write exactly the cited digests.
// - Concurrency: apply holds the `knowledge-review` lock and takes the `plugin-compile` lock without
//   waiting, so it refuses while a compile runs and a compile cannot start during the apply.
// - `--undo <file>` first writes the review that reverses the apply: every changed or retired note is
//   re-upserted with its prior title, body, source digests, tags, and keywords, and every created slug is
//   retired.
//   Apply refuses --undo when a prior digest would no longer be recorded anywhere afterwards.
// - `options.archivePaths` (API only; the brain-review uses it) keeps a byte-exact copy of each retired
//   note under archive/ in the same transaction.
//
// Writing a review file (consolidation guidance):
// - One subject per article, with a slug and title naming its stable identity (never an ordinal such as
//   a chapter, level, batch, or phase number); retire the notes merged into it.
// - Keep every still-true unique fact of the merged notes; drop superseded facts, transient status
//   (commits ahead or behind, pending or pushed state, test counts, hash lists), and session narration.
// - sourceDigests of a merged article = the union of the merged notes' digests.
// - Write the body without the title heading or a Source digests section; the runtime adds both.
// - Never write credential values; keep vault references such as "GitHub token → secrets/github.md".
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as runtime from './index.mjs';

export const REVIEW_TITLE_CHARACTERS = 160;
export const REVIEW_OPERATION_LIMIT = 2_000;

const OPERATION_TYPES = Object.freeze(['upsert-knowledge', 'retire-knowledge']);
const REVIEW_EVENT_PREFIX = 'review:';
const LIST_LIMIT = 100;

export class ReviewInputError extends Error {
  constructor(problems) {
    super(`Invalid knowledge review: ${problems.join('; ')}`);
    this.name = 'ReviewInputError';
    this.problems = problems;
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Same identity as normalizedTitle in knowledge-store.mjs.
function titleIdentity(value) {
  return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

function slugOf(operation) {
  return operation.type === 'upsert-knowledge' ? operation.article.slug : operation.slug;
}

function rawSlug(item) {
  const slug = item?.type === 'retire-knowledge' ? item.slug : item?.article?.slug;
  return typeof slug === 'string' && slug.length <= 120 ? slug : '?';
}

// Strict shape of a review file: { title, operations } with every operation validated exactly as a
// compile operation (and redacted in vault mode). Every problem is reported at once.
export function normalizeReview(value, options = {}) {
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
    const at = `operations[${index}] (${rawSlug(item)})`;
    if (!plainObject(item) || !OPERATION_TYPES.includes(item.type)) {
      problems.push(`${at}: type must be upsert-knowledge or retire-knowledge`);
      return;
    }
    let operation;
    try {
      operation = runtime.validateKnowledgeOperation(item, { secretsMode: options.secretsMode ?? 'block' });
    } catch (error) {
      problems.push(`${at}: ${error.message}`);
      return;
    }
    const slug = slugOf(operation);
    if (seen.has(slug)) problems.push(`${at}: slug ${slug} appears more than once`);
    seen.add(slug);
    operations.push(operation);
  });
  if (problems.length) throw new ReviewInputError(problems);
  return { title, operations };
}

async function readSnapshot(root, safety) {
  return runtime.withFileLock(root, 'compiled-knowledge', async () => {
    const catalog = await runtime.readCompiledKnowledgeCatalog(root, safety);
    const ledger = await runtime.readProcessedDailyLedger(root);
    return {
      catalog,
      recorded: runtime.recordedKnowledgeSourceDigests(catalog, ledger),
      ledgerDigests: new Set(ledger.processed.filter((item) => !item.eventId.startsWith(REVIEW_EVENT_PREFIX)).map((item) => item.sourceDigest)),
    };
  });
}

// Pure planning step against the snapshot: every problem, the preconditions, the plan digest, the
// per-slug classification, and the provenance the review would drop.
function buildReview(review, snapshot) {
  const { notes, invalid } = snapshot.catalog;
  const problems = [];
  const preconditions = new Map();
  const classes = { created: [], updated: [], retired: [] };
  review.operations.forEach((operation, index) => {
    const slug = slugOf(operation);
    const at = `operations[${index}] (${slug})`;
    if (invalid.has(slug)) {
      problems.push(`${at}: knowledge/concepts/${slug}.md is not an automation-owned compiled note and is never changed`);
      return;
    }
    const note = notes.get(slug);
    if (operation.type === 'retire-knowledge') {
      if (!note) {
        problems.push(`${at}: cannot retire a slug that does not exist`);
        return;
      }
      classes.retired.push(slug);
    } else {
      classes[note ? 'updated' : 'created'].push(slug);
      const invented = operation.article.sourceDigests.filter((item) => !snapshot.recorded.has(item));
      if (invented.length) {
        problems.push(`${at}: source digest(s) ${invented.join(', ')} are not recorded provenance (in no current compiled note and not in memory/processed-daily.json)`);
      }
    }
    if (note) preconditions.set(slug, { contentSha256: note.contentSha256 });
  });
  // Normalized titles must stay unique among the notes that remain after the review.
  const titles = new Map([...notes].map(([slug, note]) => [slug, note.metadata.title]));
  const touched = new Set(review.operations.map(slugOf));
  for (const operation of review.operations) {
    if (operation.type === 'retire-knowledge') titles.delete(operation.slug);
    else titles.set(operation.article.slug, operation.article.title);
  }
  const owners = new Map();
  for (const [slug, title] of titles) {
    const identity = titleIdentity(title);
    owners.set(identity, [...(owners.get(identity) ?? []), slug]);
  }
  for (const [identity, slugs] of owners) {
    if (slugs.length > 1 && slugs.some((slug) => touched.has(slug))) {
      problems.push(`title "${identity}" would be shared by ${slugs.join(', ')}`);
    }
  }
  if (problems.length) throw new ReviewInputError(problems);
  // Digests of changed or retired notes that no remaining note would carry afterwards.
  const upserted = new Map(review.operations.filter((item) => item.type === 'upsert-knowledge').map((item) => [item.article.slug, item.article]));
  const remaining = new Set();
  for (const [slug, note] of notes) if (!touched.has(slug)) for (const item of note.metadata.sourceDigests) remaining.add(item);
  for (const article of upserted.values()) for (const item of article.sourceDigests) remaining.add(item);
  const dropped = new Set();
  for (const slug of [...classes.updated, ...classes.retired]) {
    for (const item of notes.get(slug).metadata.sourceDigests) if (!remaining.has(item)) dropped.add(item);
  }
  const droppedDigests = [...dropped].sort();
  const planDigest = runtime.digest(JSON.stringify({
    title: review.title,
    operations: review.operations,
    notes: [...touched].sort().map((slug) => [slug, preconditions.get(slug)?.contentSha256 ?? null]),
  }));
  return {
    preconditions,
    planDigest,
    classes,
    droppedDigests,
    unrecordedDigests: droppedDigests.filter((item) => !snapshot.ledgerDigests.has(item)),
  };
}

// The review that reverses the changes: prior fields of every changed or retired note, then the
// retirement of every created slug.
function undoOperations(review, built, snapshot, unchanged, safety) {
  const operations = [];
  for (const operation of review.operations) {
    const slug = slugOf(operation);
    if (unchanged.has(slug) || built.classes.created.includes(slug)) continue;
    const prior = runtime.readCompiledKnowledgeArticle(snapshot.catalog.notes.get(slug).content, safety);
    operations.push({
      type: 'upsert-knowledge',
      article: {
        slug, title: prior.title, body: prior.body, sourceDigests: [...prior.sourceDigests], tags: [...prior.tags],
        // An upsert without keywords keeps the current ones, so the list is restored explicitly only when
        // the note had keywords or the review set them.
        ...(prior.keywords.length || (operation.type === 'upsert-knowledge' && operation.article.keywords !== undefined)
          ? { keywords: [...prior.keywords] } : {}),
      },
    });
  }
  for (const slug of built.classes.created) operations.push({ type: 'retire-knowledge', slug });
  return operations;
}

const slugFromPath = (item) => path.basename(item, '.md');
const posix = (item) => item.split(path.sep).join('/');

async function review(root, value, options, dryRun) {
  const vault = path.resolve(root);
  const clock = options.clock ?? (() => new Date());
  const safety = { secretsMode: runtime.secretsModeOf(options.config) };
  const normalized = normalizeReview(value, safety);
  const snapshot = await readSnapshot(vault, safety);
  const built = buildReview(normalized, snapshot);
  // Callers that built the operations from notes they read earlier (the keyword backfill) bind each
  // touched slug to the content SHA-256 they read; any other content refuses the whole review.
  if (options.expectedHashes instanceof Map) {
    const moved = [...options.expectedHashes].filter(([slug, sha256]) => snapshot.catalog.notes.get(slug)?.contentSha256 !== sha256).map(([slug]) => slug);
    if (moved.length) throw new ReviewInputError([`note(s) changed since they were read: ${moved.join(', ')}`]);
  }
  if (!dryRun && options.expectPlan !== undefined && options.expectPlan !== built.planDigest) {
    throw new ReviewInputError([`the plan digest is now ${built.planDigest}, not ${options.expectPlan}: the file or a note it touches changed since plan; run plan again`]);
  }
  const persistOptions = {
    preconditions: built.preconditions,
    articleDate: runtime.localDate(clock()),
    ...(options.articleDates instanceof Map ? { articleDates: options.articleDates } : {}),
    ...(options.archivePaths instanceof Map ? { archivePaths: options.archivePaths } : {}),
    ...safety,
  };
  const planned = await runtime.persistKnowledgeReview(vault, normalized.operations, { ...persistOptions, dryRun: true });
  const unchanged = new Set(planned.unchangedPaths.map(slugFromPath));
  let result = planned;
  let undoPath;
  if (!dryRun && planned.changedPaths.length) {
    if (options.undoPath) {
      if (built.unrecordedDigests.length) {
        throw new ReviewInputError([`--undo could not restore ${built.unrecordedDigests.length} source digest(s) that would no longer be recorded anywhere (${built.unrecordedDigests.slice(0, 5).join(', ')}${built.unrecordedDigests.length > 5 ? ', …' : ''}); carry them into an upsert or apply without --undo`]);
      }
      const undo = { title: `Undo: ${normalized.title}`.slice(0, REVIEW_TITLE_CHARACTERS).trim(), operations: undoOperations(normalized, built, snapshot, unchanged, safety) };
      await writeFile(options.undoPath, `${JSON.stringify(undo, null, 2)}\n`, 'utf8');
      undoPath = options.undoPath;
    }
    result = await runtime.persistKnowledgeReview(vault, normalized.operations, persistOptions);
  }
  const upserts = normalized.operations.filter((item) => item.type === 'upsert-knowledge').length;
  const updated = built.classes.updated.filter((slug) => !unchanged.has(slug));
  return {
    mode: dryRun ? 'plan' : 'apply',
    title: normalized.title,
    planDigest: built.planDigest,
    requested: { operations: normalized.operations.length, upserts, retires: normalized.operations.length - upserts },
    changes: { created: built.classes.created.length, updated: updated.length, retired: built.classes.retired.length, unchanged: unchanged.size },
    notesBefore: planned.notesBefore,
    notesAfter: planned.notesAfter,
    created: built.classes.created,
    updated,
    retired: built.classes.retired,
    archived: (result.archivedPaths ?? []).map(posix),
    unchanged: [...unchanged],
    droppedDigests: built.droppedDigests,
    unrecordedDigests: built.unrecordedDigests,
    written: !dryRun && result.persisted === true && result.changedPaths.length > 0,
    paths: result.changedPaths.map(posix),
    undoPath,
  };
}

// Validates `value` against the current notes and dry-runs the persistence; writes nothing.
// `options.config` is the vault configuration (for `secrets.mode`).
export async function planKnowledgeReview(root, value, options = {}) {
  return review(root, value, options, true);
}

// Persists the review in one transaction. Concurrent reviews are serialized by the `knowledge-review`
// lock. The `plugin-compile` lock is taken without waiting, so apply refuses while a compile runs and
// no compile starts until it finishes (a compile that times out waiting for it retries on a later
// run); the content preconditions still fail the apply if a note changed after it was read.
export async function applyKnowledgeReview(root, value, options = {}) {
  const vault = path.resolve(root);
  return runtime.withFileLock(vault, 'knowledge-review', async () => {
    let compileLock;
    try {
      compileLock = await runtime.acquireFileLock(vault, 'plugin-compile', { timeoutMs: 0 });
    } catch (error) {
      if (/^Timed out waiting for lock/u.test(String(error?.message))) {
        throw new ReviewInputError(['a compile is running (the plugin-compile lock is held); apply again after it finishes']);
      }
      throw error;
    }
    try {
      return await review(vault, value, options, false);
    } finally {
      await compileLock.release();
    }
  });
}

function slugList(label, items) {
  if (!items.length) return [];
  const shown = items.slice(0, LIST_LIMIT).map((item) => `  - ${item}`);
  if (items.length > LIST_LIMIT) shown.push(`  - … and ${items.length - LIST_LIMIT} more (use --json for the full list)`);
  return [`${label}:`, ...shown];
}

export function formatReport(report) {
  const { changes } = report;
  const lines = [
    `FirstBrain knowledge review ${report.mode}: ${report.title}`,
    `Plan digest: ${report.planDigest}`,
    `Requested: ${report.requested.operations} operation(s) (${report.requested.upserts} upsert, ${report.requested.retires} retire)`,
    `Changes: ${changes.created} new, ${changes.updated} updated, ${changes.retired} retired; ${changes.unchanged} upsert(s) skipped as unchanged`,
    `Compiled notes: ${report.notesBefore} -> ${report.notesAfter}`,
    ...slugList('New', report.created),
    ...slugList('Updated', report.updated),
    ...slugList('Retired', report.retired),
    ...slugList('Unchanged', report.unchanged),
  ];
  if (report.droppedDigests.length) {
    lines.push(`Warning: ${report.droppedDigests.length} source digest(s) of changed or retired notes are carried by no remaining note${report.unrecordedDigests.length ? `; ${report.unrecordedDigests.length} of them are not in memory/processed-daily.json either, so --undo is refused` : ''}:`,
      ...report.droppedDigests.slice(0, LIST_LIMIT).map((item) => `  - ${item}`));
  }
  if (report.mode === 'plan') lines.push(report.paths.length ? `Would write ${report.paths.length} file(s).` : 'Would write nothing.');
  else lines.push(report.written ? `Wrote ${report.paths.length} file(s) in one transaction.` : 'Nothing was written.');
  if (report.undoPath) lines.push(`Undo review: ${report.undoPath}`);
  return lines.join('\n');
}

const USAGE = 'Usage: node .brain/runtime/knowledge-review.mjs plan|apply <review.json> [--undo <undo.json>] [--expect-plan <digest>] [--json]\n'
  + '       node .brain/runtime/knowledge-review.mjs search "<query>" [--limit N] [--json] [--rebuild]';
export const SEARCH_RESULT_LIMIT = 10;

function parseSearchArguments(argv) {
  const words = [];
  const flags = { json: false, rebuild: false, limit: 3 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    if (argument === '--json') flags.json = true;
    else if (argument === '--rebuild') flags.rebuild = true;
    else if (argument === '--limit') {
      const value = argv[(index += 1)];
      if (!/^[1-9][0-9]?$/u.test(String(value ?? '')) || Number(value) > SEARCH_RESULT_LIMIT) return undefined;
      flags.limit = Number(value);
    } else words.push(argument);
  }
  const query = words.join(' ').trim();
  return query ? { mode: 'search', query, ...flags } : undefined;
}

// One search result as text lines: `path › heading (score; matched)` then the excerpt.
export function formatSearchReport(report) {
  const lines = [];
  const { results, terms, index } = report;
  if (!results.length) {
    lines.push(terms.length === 0
      ? 'FirstBrain search: the query has no searchable terms.'
      : `FirstBrain search: no note shares enough terms with: ${terms.join(', ')}. Try other or English keywords, or search memory/daily/ with your file search.`);
  } else {
    lines.push(`FirstBrain search: ${results.length} result(s) for ${terms.join(', ')}`);
    results.forEach((item, position) => {
      const heading = item.heading && item.heading !== item.title ? ` › ${item.heading}` : '';
      const title = item.kind === 'thread' ? '' : `${item.title}; `;
      lines.push(`${position + 1}. ${item.key}${heading} (${title}score ${item.score}; matched: ${item.matched.join(', ')})`);
      lines.push(`   ${item.excerpt}`);
    });
  }
  lines.push(`Index: ${index.passages} passages, built ${index.builtAt ?? 'never'}${index.rebuilt ? ' (rebuilt now)' : ''}.`);
  return lines.join('\n');
}

async function searchCommand(root, args, out) {
  try {
    await readFile(path.join(root, '.brain', 'config.json'));
  } catch {
    throw new ReviewInputError(['run search from the vault root (no .brain/config.json here)']);
  }
  // A one-word query cannot share two terms with a note, so it needs one.
  const terms = runtime.searchQueryTerms(args.query);
  const report = await runtime.searchVault(root, args.query, {
    limit: args.limit,
    rebuild: args.rebuild ? 'always' : 'auto',
    limits: { minimumSharedTerms: Math.min(runtime.SEARCH_LIMITS.minimumSharedTerms, Math.max(1, terms.length)) },
  });
  try {
    await runtime.updateSearchUsage(root, (usage) => {
      usage.searches.push({ at: new Date().toISOString(), results: report.results.length, notes: report.results.map((item) => item.key) });
    }, { timeoutMs: 200 });
  } catch {
    // Usage statistics are optional; a busy or unwritable state file never fails a search.
  }
  const shown = { ...report, results: report.results.map(({ text, ...item }) => item) };
  out.write(`${args.json ? JSON.stringify(shown, null, 2) : formatSearchReport(shown)}\n`);
  return 0;
}

function parseArguments(argv) {
  if (argv[0] === 'search') return parseSearchArguments(argv.slice(1));
  const [mode, file, ...rest] = argv;
  const flags = { json: false, undo: undefined, expectPlan: undefined };
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === '--json') flags.json = true;
    else if (rest[index] === '--undo' && mode === 'apply' && rest[index + 1]) flags.undo = rest[(index += 1)];
    else if (rest[index] === '--expect-plan' && mode === 'apply' && /^[a-f0-9]{64}$/u.test(rest[index + 1] ?? '')) flags.expectPlan = rest[(index += 1)];
    else return undefined;
  }
  if (!['plan', 'apply'].includes(mode) || !file) return undefined;
  return { mode, file, ...flags };
}

// Returns the process exit code: 0 on success, 1 on invalid input or a failed validation or write
// (nothing is persisted), 2 on a usage error.
export async function main(argv, io = {}) {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const args = parseArguments(argv);
  if (!args) {
    err.write(`${USAGE}\n`);
    return 2;
  }
  const root = path.resolve(io.cwd ?? process.cwd());
  if (args.mode === 'search') {
    try {
      return await searchCommand(root, args, out);
    } catch (error) {
      err.write(`Search failed.\n  ${error instanceof ReviewInputError ? error.problems.join('\n  ') : error.message}\n`);
      return 1;
    }
  }
  try {
    let value;
    try {
      value = JSON.parse((await readFile(path.resolve(root, args.file), 'utf8')).replace(/^﻿/u, ''));
    } catch (error) {
      throw new ReviewInputError([`cannot read ${args.file} as JSON (${error.message})`]);
    }
    const config = await runtime.verifyInstallation(root, runtime, { recover: args.mode === 'apply' });
    const options = { config, clock: io.clock, undoPath: args.undo ? path.resolve(root, args.undo) : undefined, expectPlan: args.expectPlan };
    const report = args.mode === 'apply' ? await applyKnowledgeReview(root, value, options) : await planKnowledgeReview(root, value, options);
    out.write(`${args.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
    return 0;
  } catch (error) {
    const detail = error instanceof ReviewInputError ? error.problems.join('\n  ')
      : runtime.isBrainError(error) ? `${error.code} at ${error.stage}${error.cause?.message ? `: ${error.cause.message}` : ''}`
      : error.message;
    err.write(`Knowledge review ${args.mode} failed; knowledge was not changed.\n  ${detail}\n`);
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
