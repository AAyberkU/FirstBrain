// Bulk thread review (`.brain/runtime/thread-review.mjs`): plan/apply, deterministic splitting,
// idempotent re-apply, undo, compile exclusion, recent-sessions exclusion, and acceptance of
// `review:` event IDs by every validator and provenance parser. Every thread below is synthetic.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import {
  REVIEW_EVENT_PREFIX,
  REVIEW_UPDATES_PER_ENTRY,
  ReviewInputError,
  applyThreadReview,
  main,
  normalizeReview,
  planThreadReview,
} from '../../release/payload/.brain/runtime/thread-review.mjs';

const {
  AUTOMATION_LIMITS, PACKAGE_VERSION, boundedMemory, createCheckpoint, digest, forceCompile, parseValidatedSummaryDocument,
  persistValidatedSummaryBatch, readProcessedDailyLedger, recentSessionsBody, serializedValidatedSummaryEntryCharacters,
  summarySessionIdentity, validateProcessedDailyLedger, validateSummary,
} = runtime;
const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const payload = path.join(packageRoot, 'release', 'payload');
const temporaryRoots = [];
const clock = () => new Date(2026, 9, 25, 12, 0, 0);
const DATE = '2026-10-25';
const STATE = path.join('.brain', 'runtime', 'state', 'memory-dedup.json');

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

const thread = (id, text = `Finish ${id}.`) => ({ id, text });

async function createVault(threads = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-review-'));
  temporaryRoots.push(root);
  await cp(path.join(payload, '.brain', 'runtime'), path.join(root, '.brain', 'runtime'), { recursive: true });
  await mkdir(path.join(root, '.brain', 'managed'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await mkdir(path.join(root, 'workspace'), { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Fixture instructions\n');
  await writeFile(path.join(root, '.firstbrain-version'), `${PACKAGE_VERSION}\n`);
  await writeFile(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*', '# firstbrain:workspace-independent:start', '# firstbrain:workspace-independent:end', '',
  ].join('\n'));
  await writeFile(path.join(root, 'knowledge', 'index.md'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
  await cp(path.join(payload, 'memory', 'processed-daily.json'), path.join(root, 'memory', 'processed-daily.json'));
  await cp(path.join(payload, '.brain', 'config.json'), path.join(root, '.brain', 'config.json'));
  await writeFile(path.join(root, '.brain', 'managed', 'installed-manifest.json'), `${JSON.stringify({ schemaVersion: 1, package: 'firstbrain', version: PACKAGE_VERSION, files: [] })}\n`);
  await writeFile(path.join(root, STATE), `${JSON.stringify({ schemaVersion: 2, eventIds: {}, sourceDigests: {}, activeThreads: threads }, null, 2)}\n`);
  const config = JSON.parse(await readFile(path.join(root, '.brain', 'config.json'), 'utf8'));
  return { root, config, options: { config, clock } };
}

// Every file of the vault except transient locks, as relative path -> content.
async function snapshot(root) {
  const files = new Map();
  async function walk(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, item.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (relative === '.brain/runtime/state/locks') continue;
      if (item.isDirectory()) await walk(absolute);
      else files.set(relative, await readFile(absolute, 'utf8'));
    }
  }
  await walk(root);
  return files;
}

const readState = async (root) => JSON.parse(await readFile(path.join(root, STATE), 'utf8'));
const readDaily = (root, date = DATE) => readFile(path.join(root, 'memory', 'daily', `${date}.md`), 'utf8');

function normalSummary(eventId, title = 'Ordinary session work') {
  return {
    eventId, sourceDigest: digest(eventId), date: DATE, title, summary: `${title} moved forward.`,
    facts: ['A durable fact was recorded.'], decisions: [], projects: [], people: [],
    threadUpdates: [{ id: 'ordinary-follow-up', operation: 'open', text: 'Follow up on the ordinary work.' }], tags: [],
  };
}

test('plan validates against active threads, reports unknown IDs, and writes nothing', async () => {
  const { root, options } = await createVault([thread('alpha-done'), thread('beta-active'), thread('gamma-keep')]);
  const before = await snapshot(root);
  const report = await planThreadReview(root, {
    title: 'Weekly cleanup',
    operations: [
      { id: 'alpha-done', operation: 'resolve' },
      { id: 'ghost-thread', operation: 'resolve', text: '' },
      { id: 'beta-active', operation: 'update', text: 'Beta now waits for review.' },
      { id: 'phantom-update', operation: 'update', text: 'Never existed.' },
      { id: 'delta-new', operation: 'open', text: 'Start delta.' },
    ],
  }, options);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(report.mode, 'plan');
  assert.deepEqual(report.requested, { operations: 5, resolve: 2, update: 2, open: 1 });
  assert.deepEqual(report.toChange, { operations: 3, resolve: 1, update: 1, open: 1 });
  assert.deepEqual(report.unknown, [{ id: 'ghost-thread', operation: 'resolve' }, { id: 'phantom-update', operation: 'update' }]);
  assert.deepEqual(report.entries, { total: 1, write: 1, alreadyApplied: 0, nothingToChange: 0, alreadyAppliedOperations: 0 });
  assert.equal(report.entriesAccepted, 1);
  assert.equal(report.activeBefore, 3);
  assert.equal(report.activeAfter, 3);
  assert.deepEqual([...report.paths].sort(), [`memory/daily/${DATE}.md`, 'memory/recent-sessions.md', 'memory/threads.md']);
});

test('malformed review files are rejected with every problem listed', async () => {
  for (const [value, pattern] of [
    [[], /must be a JSON object/u],
    [{ title: 'Cleanup', operations: [], extra: true }, /unexpected field\(s\): extra[\s\S]*operations must be an array/u],
    [{ title: '', operations: [{ id: 'a-b', operation: 'resolve' }] }, /title must be/u],
    [{ title: 'Two\nlines', operations: [{ id: 'a-b', operation: 'resolve' }] }, /title must be/u],
    [{ title: 'Cleanup', operations: [{ id: 'Bad ID', operation: 'resolve' }] }, /operations\[0\]\.id is not a valid thread ID/u],
    [{ title: 'Cleanup', operations: [{ id: 'a-b', operation: 'close' }] }, /operation must be resolve, update, or open/u],
    [{ title: 'Cleanup', operations: [{ id: 'a-b', operation: 'resolve', text: 'done' }] }, /must be empty or absent for resolve/u],
    [{ title: 'Cleanup', operations: [{ id: 'a-b', operation: 'update' }] }, /text must be 1 to 1000 characters for update/u],
    [{ title: 'Cleanup', operations: [{ id: 'a-b', operation: 'open', text: 'x'.repeat(1_001) }] }, /for open/u],
    [{ title: 'Cleanup', operations: [{ id: 'a-b', operation: 'resolve' }, { id: 'a-b', operation: 'resolve' }] }, /appears more than once/u],
    [{ title: 'Cleanup', operations: [{ id: 'a-b', operation: 'resolve', note: 'x' }] }, /unexpected field\(s\): note/u],
  ]) {
    assert.throws(() => normalizeReview(value), (error) => error instanceof ReviewInputError && pattern.test(error.message), JSON.stringify(value));
  }
  // Content the summary validators reject fails the plan before anything is written.
  const { root, options } = await createVault([thread('alpha-done')]);
  await assert.rejects(planThreadReview(root, {
    title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'update', text: 'User: hi. Assistant: hello.' }],
  }, options), /operations\[0\] \(alpha-done\): .*transcript-shaped/u);
});

test('apply resolves, updates, and opens in one validated transaction, and the undo review reverses it', async () => {
  const original = [thread('alpha-done'), thread('beta-active'), thread('gamma-keep'), thread('epsilon-reopen', 'Old epsilon text.')];
  const { root, options } = await createVault(original);
  const undoPath = path.join(root, '..', `${path.basename(root)}-undo.json`);
  temporaryRoots.push(undoPath);
  const report = await applyThreadReview(root, {
    title: 'Weekly cleanup',
    operations: [
      { id: 'alpha-done', operation: 'resolve' },
      { id: 'ghost-thread', operation: 'resolve' },
      { id: 'beta-active', operation: 'update', text: 'Beta now waits for review.' },
      { id: 'delta-new', operation: 'open', text: 'Start delta.' },
      { id: 'epsilon-reopen', operation: 'open', text: 'New epsilon text.' },
    ],
  }, { ...options, undoPath });
  assert.equal(report.entriesAccepted, 1);
  assert.equal(report.opensReplacingActiveText, 1);
  assert.deepEqual(report.unknown, [{ id: 'ghost-thread', operation: 'resolve' }]);

  const state = await readState(root);
  assert.deepEqual(state.activeThreads.map(({ id, text }) => ({ id, text })), [
    thread('beta-active', 'Beta now waits for review.'), thread('delta-new', 'Start delta.'),
    thread('epsilon-reopen', 'New epsilon text.'), thread('gamma-keep'),
  ]);
  const [eventId] = Object.keys(state.eventIds);
  assert.match(eventId, new RegExp(`^${REVIEW_EVENT_PREFIX}${report.planDigest}:[a-f0-9]{64}$`, 'u'));

  const daily = await readDaily(root);
  const entries = parseValidatedSummaryDocument(daily);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].eventId, eventId);
  assert.match(entries[0].body, /^## Weekly cleanup \(1\/1\)$/mu);
  assert.match(entries[0].body, /^- Tags: `thread-review`$/mu);
  assert.match(entries[0].body, /^Bulk thread review: 1 resolved, 1 updated, 2 opened\.$/mu);
  assert.match(entries[0].body, /^- `alpha-done` — resolved$/mu);
  assert.doesNotMatch(entries[0].body, /ghost-thread/u);
  const threads = await readFile(path.join(root, 'memory', 'threads.md'), 'utf8');
  assert.match(threads, /^- `beta-active` — Beta now waits for review\.$/mu);
  assert.doesNotMatch(threads, /alpha-done/u);
  assert.match(threads, new RegExp(`Merged transactionally through validated event \`${eventId}\``, 'u'));

  const undo = JSON.parse(await readFile(undoPath, 'utf8'));
  assert.deepEqual(undo, {
    title: 'Undo: Weekly cleanup',
    operations: [
      { id: 'alpha-done', operation: 'open', text: 'Finish alpha-done.' },
      { id: 'beta-active', operation: 'update', text: 'Finish beta-active.' },
      { id: 'delta-new', operation: 'resolve', text: '' },
      { id: 'epsilon-reopen', operation: 'update', text: 'Old epsilon text.' },
    ],
  });
  const reverted = await applyThreadReview(root, undo, options);
  assert.equal(reverted.entriesAccepted, 1);
  assert.deepEqual((await readState(root)).activeThreads.map(({ id, text }) => ({ id, text })), original.sort((a, b) => a.id.localeCompare(b.id)));
});

test('large reviews split deterministically under the thread-update cap and the entry character limit', async () => {
  const resolved = Array.from({ length: 250 }, (_, index) => thread(`bulk-resolve-${String(index).padStart(3, '0')}`));
  const updated = Array.from({ length: 60 }, (_, index) => thread(`bulk-update-${String(index).padStart(3, '0')}`));
  const { root, options } = await createVault([...resolved, ...updated]);
  const value = {
    title: 'Large cleanup',
    operations: [
      ...resolved.map(({ id }) => ({ id, operation: 'resolve' })),
      ...updated.map(({ id }, index) => ({ id, operation: 'update', text: `${index} ${'w'.repeat(990)}`.slice(0, 1_000) })),
    ],
  };
  const plan = await planThreadReview(root, value, options);
  const report = await applyThreadReview(root, value, options);
  assert.equal(report.planDigest, plan.planDigest);
  assert.equal(report.entries.total, plan.entries.total);
  const entries = parseValidatedSummaryDocument(await readDaily(root));
  assert.equal(entries.length, report.entries.total);
  assert.equal(report.entriesAccepted, entries.length);
  // The first two entries are cut by the 100-update cap; the third, holding the last 50 resolves and
  // the first near-limit updates, is cut by the character limit, and the rest spill into a fourth.
  const total = entries.length;
  assert.equal(total, 4);
  const counts = entries.map((entry, index) => {
    assert.ok(entry.eventId.startsWith(`${REVIEW_EVENT_PREFIX}${report.planDigest}:`));
    assert.match(entry.body, new RegExp(`^## Large cleanup \\(${index + 1}/${total}\\)$`, 'mu'));
    return entry.body.split('\n').filter((line) => /^- `bulk-/u.test(line)).length;
  });
  assert.deepEqual(counts.slice(0, 2), [REVIEW_UPDATES_PER_ENTRY, REVIEW_UPDATES_PER_ENTRY]);
  assert.ok(counts[2] > 50 && counts[2] < REVIEW_UPDATES_PER_ENTRY, `third entry has ${counts[2]} updates`);
  assert.equal(counts.reduce((sum, value) => sum + value, 0), 310);
  const daily = await readDaily(root);
  for (const match of daily.matchAll(/<!-- firstbrain:summary-entry:begin [^\n]+ -->\n[\s\S]*?<!-- firstbrain:summary-entry:end [^\n]+ -->\n/gu)) {
    assert.ok(match[0].length <= AUTOMATION_LIMITS.compileSummaryCharacters, `entry has ${match[0].length} characters`);
  }
  const state = await readState(root);
  assert.equal(state.activeThreads.length, 60);
  assert.equal(Object.keys(state.eventIds).length, total);
});

test('re-applying the same review is a deduplicated no-op, and inactive IDs are skipped', async () => {
  const { root, options } = await createVault([thread('alpha-done'), thread('beta-active')]);
  const value = { title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'resolve' }, { id: 'beta-active', operation: 'update', text: 'Beta changed.' }] };
  const first = await applyThreadReview(root, value, options);
  assert.equal(first.entriesAccepted, 1);
  const before = await snapshot(root);
  const again = await applyThreadReview(root, value, options);
  assert.equal(again.entriesAccepted, 0);
  assert.deepEqual(again.entries, { total: 1, write: 0, alreadyApplied: 1, nothingToChange: 0, alreadyAppliedOperations: 2 });
  assert.deepEqual(again.unknown, []);
  assert.deepEqual(await snapshot(root), before);

  // A different review whose IDs are all inactive has nothing to write.
  const stale = await applyThreadReview(root, { title: 'Stale', operations: [{ id: 'alpha-done', operation: 'resolve' }, { id: 'zeta-gone', operation: 'update', text: 'Gone.' }] }, options);
  assert.equal(stale.entriesAccepted, 0);
  assert.deepEqual(stale.entries, { total: 1, write: 0, alreadyApplied: 0, nothingToChange: 1, alreadyAppliedOperations: 0 });
  assert.deepEqual(stale.unknown.map((item) => item.id), ['alpha-done', 'zeta-gone']);
  assert.deepEqual(await snapshot(root), before);
});

test('compilation records review entries as processed without sending them to the model', async () => {
  const { root, config } = await createVault([thread('alpha-done'), thread('beta-active')]);
  await persistValidatedSummaryBatch(root, [normalSummary('claude:session-one:part-one')]);
  await applyThreadReview(root, { title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'resolve' }] }, { config, clock });
  const inputs = [];
  const ctx = {
    root, runtime, config, limits: AUTOMATION_LIMITS, clock,
    invoke: async (_kind, _system, input) => { inputs.push(input); return JSON.stringify({ operations: [] }); },
  };
  const mixed = await forceCompile(ctx);
  assert.equal(mixed.executed, true);
  assert.equal(mixed.processed, 2);
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].pendingSummaries.map((item) => item.eventId), ['claude:session-one:part-one']);
  assert.doesNotMatch(JSON.stringify(inputs[0]), /review:|thread-review|Bulk thread review/u);
  let ledger = await readProcessedDailyLedger(root);
  assert.equal(ledger.processed.length, 2);
  assert.ok(ledger.processed.some((item) => item.eventId.startsWith(REVIEW_EVENT_PREFIX)));

  // Review-only pending work is processed without a model call and counts as a successful compile.
  await applyThreadReview(root, { title: 'Second cleanup', operations: [{ id: 'beta-active', operation: 'resolve' }] }, { config, clock });
  const reviewOnly = await forceCompile(ctx);
  assert.equal(inputs.length, 1);
  assert.deepEqual({ executed: reviewOnly.executed, outcome: reviewOnly.outcome, processed: reviewOnly.processed }, { executed: true, outcome: 'no-content', processed: 1 });
  assert.ok(reviewOnly.checkpointPaths.map((item) => item.split(path.sep).join('/')).includes(`memory/daily/${DATE}.md`));
  ledger = await readProcessedDailyLedger(root);
  assert.equal(ledger.processed.length, 3);
  const compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.equal(compileState.lastSuccessfulLocalDate, DATE);
  assert.deepEqual(await forceCompile(ctx), { executed: false, reason: 'no-pending-summaries', paths: [] });

  // The automatic checkpoint accepts the ledger's review pairs and the review daily file.
  execFileSync('git', ['init', '-q'], { cwd: root });
  const checkpoint = await createCheckpoint(root, { mode: 'automatic', now: clock(), paths: reviewOnly.checkpointPaths });
  assert.equal(checkpoint.committed, true);
  const committed = execFileSync('git', ['show', '--pretty=', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.match(committed, /memory\/daily\/2026-10-25\.md/u);
  assert.match(committed, /memory\/processed-daily\.json/u);

  // The doctor's ledger provenance check accepts the review pairs.
  const doctorCommon = await import('../../release/payload/.brain/runtime/doctor/brain-common.mjs');
  assert.equal(doctorCommon.assertBrainProcessedDailyLedgerMatchesDaily(root).count, 3);
});

test('unprocessed review entries never count as waiting or stalled compilation', async () => {
  const { root, config } = await createVault([thread('alpha-done'), thread('beta-active')]);
  const old = () => new Date(2026, 9, 18, 12, 0, 0);
  const at = new Date(2026, 9, 17, 19, 0, 0);
  await writeFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), `${JSON.stringify({
    schemaVersion: 2, lastSuccessfulLocalDate: '2026-10-17', lastSuccessfulAt: at.toISOString(),
  })}\n`);
  await applyThreadReview(root, { title: 'Old cleanup', operations: [{ id: 'alpha-done', operation: 'resolve' }] }, { config, clock: old });
  const ctx = { root, runtime, config, limits: AUTOMATION_LIMITS, clock };
  // A week-old daily file holding only an unprocessed review entry is not a stall.
  assert.deepEqual(await runtime.compileNotice(ctx), { context: '', message: '' });
  // The same file with an unprocessed ordinary summary is.
  await persistValidatedSummaryBatch(root, [{ ...normalSummary('claude:session-old:part-one'), date: '2026-10-18' }]);
  assert.match((await runtime.compileNotice(ctx)).context, /Compilation has not succeeded since 2026-10-17/u);
});

test('recent sessions leave out review entries', async () => {
  const { root, options } = await createVault([thread('alpha-done')]);
  await applyThreadReview(root, { title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'resolve' }, { id: 'new-work', operation: 'open', text: 'New work.' }] }, options);
  const recent = await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8');
  assert.match(recent, /No validated session with facts, decisions, or thread updates was found/u);
  assert.doesNotMatch(recent, /Cleanup|review/u);

  await persistValidatedSummaryBatch(root, [normalSummary('claude:session-two:part-one', 'Harbor planning')]);
  const daily = await readDaily(root);
  const body = recentSessionsBody([{ date: DATE, content: daily }]);
  assert.match(body, /^- 2026-10-25 · claude · Harbor planning · /mu);
  assert.doesNotMatch(body, /Cleanup|review/u);
  assert.equal((await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8')).includes('Harbor planning'), true);
});

test('review event IDs pass every event ID validator and continuity parser', async () => {
  const eventId = `${REVIEW_EVENT_PREFIX}${'a'.repeat(64)}:${'b'.repeat(64)}`;
  const sourceDigest = digest(eventId);
  const summary = {
    eventId, sourceDigest, date: DATE, title: 'Cleanup (1/1)', summary: 'Bulk thread review: 0 resolved, 1 updated, 0 opened.',
    facts: [], decisions: [], projects: [], people: [], threadUpdates: [{ id: 'beta-active', operation: 'update', text: 'Beta changed.' }], tags: ['thread-review'],
  };
  assert.equal(validateSummary(summary).eventId, eventId);
  assert.ok(serializedValidatedSummaryEntryCharacters(summary) < AUTOMATION_LIMITS.compileSummaryCharacters);
  const schema = JSON.parse(await readFile(path.join(payload, '.brain', 'runtime', 'schemas', 'summary.schema.json'), 'utf8'));
  assert.match(eventId, new RegExp(schema.properties.eventId.pattern, 'u'));
  assert.ok(eventId.length <= schema.properties.eventId.maxLength);
  assert.equal(validateProcessedDailyLedger({ $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [{ eventId, sourceDigest }] }).processed[0].eventId, eventId);
  assert.equal(summarySessionIdentity(eventId).harness, 'review');

  // Continuity orders the updated thread as recently touched from the review entry.
  const { root, config } = await createVault([thread('beta-active'), thread('quiet-thread')]);
  await applyThreadReview(root, { title: 'Cleanup', operations: [{ id: 'beta-active', operation: 'update', text: 'Beta changed.' }] }, { config, clock });
  const memory = await boundedMemory({ root, runtime, config, clock }, ['threads.md'], 4_000);
  assert.match(memory, /^## Active threads, newest first \(memory\/threads\.md\): 1 of 1 shown\n- `beta-active` — Beta changed\.$/mu);
});

test('the CLI plans and applies from the vault root and exits non-zero on bad input', async () => {
  const { root } = await createVault([thread('alpha-done')]);
  const script = path.join('.brain', 'runtime', 'thread-review.mjs');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  await writeFile(path.join(root, 'review.json'), `﻿${JSON.stringify({ title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'resolve' }, { id: 'ghost', operation: 'resolve' }] })}`);
  await writeFile(path.join(root, 'bad.json'), JSON.stringify({ title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'resolve', text: 'x' }] }));

  const before = await snapshot(root);
  const plan = run('plan', 'review.json');
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /^FirstBrain thread review plan: Cleanup$/mu);
  assert.match(plan.stdout, /^Warning: 1 resolve\/update ID\(s\) are not active and are skipped:\n {2}- ghost \(resolve\)$/mu);
  assert.match(plan.stdout, /^Would write 1 daily entry: /mu);
  assert.deepEqual(await snapshot(root), before);

  const bad = run('plan', 'bad.json');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /must be empty or absent for resolve/u);
  assert.equal(run('plan').status, 2);
  assert.equal(run('remove', 'review.json').status, 2);

  const apply = run('apply', 'review.json', '--json', '--undo', 'undo.json');
  assert.equal(apply.status, 0, apply.stderr);
  const report = JSON.parse(apply.stdout);
  assert.equal(report.entriesAccepted, 1);
  assert.equal(report.undoPath, path.join(root, 'undo.json'));
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'undo.json'), 'utf8')).operations, [{ id: 'alpha-done', operation: 'open', text: 'Finish alpha-done.' }]);
  assert.match(run('apply', 'review.json').stdout, /^Nothing was written\.$/mu);
});

test('main reports a missing installation as a failure without writing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-review-empty-'));
  temporaryRoots.push(root);
  await writeFile(path.join(root, 'review.json'), JSON.stringify({ title: 'Cleanup', operations: [{ id: 'alpha-done', operation: 'resolve' }] }));
  let stderr = '';
  const code = await main(['plan', 'review.json'], { cwd: root, stdout: { write() {} }, stderr: { write(text) { stderr += text; } } });
  assert.equal(code, 1);
  assert.match(stderr, /PLUGIN_COMPATIBILITY_FAILURE at installed-markers/u);
  assert.deepEqual(await readdir(root), ['review.json']);
});
