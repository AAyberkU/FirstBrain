import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';

const NOW = new Date(2026, 9, 25, 19, 0, 0);
const DIGEST = 'a'.repeat(64);
const temporaryRoots = [];

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

// `daily` maps a local date to the event IDs of its validated summary entries; `processed` lists the
// event IDs already in the processed ledger.
async function vault({ state, daily = {}, processed = [], compile = true, now = NOW } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-notice-'));
  temporaryRoots.push(root);
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  for (const [date, events] of Object.entries(daily)) {
    const entries = events.map((eventId) => `<!-- firstbrain:summary-entry:begin eventId=${eventId} sourceDigest=${DIGEST} -->\n## Entry\n<!-- firstbrain:summary-entry:end -->`);
    await writeFile(path.join(root, 'memory', 'daily', `${date}.md`), `# Daily\n\n${entries.join('\n\n')}\n`);
  }
  await writeFile(path.join(root, 'memory', 'processed-daily.json'), JSON.stringify({
    $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: processed.map((eventId) => ({ eventId, sourceDigest: DIGEST })),
  }));
  if (state) await writeFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), JSON.stringify({ schemaVersion: 2, ...state }));
  return {
    root, runtime, clock: () => now,
    config: { automation: { compileValidatedMemory: compile, compileLocalHour: 18 } },
    limits: runtime.AUTOMATION_LIMITS,
  };
}

const success = (year, month, day, hour, minute = 0) => {
  const at = new Date(year, month - 1, day, hour, minute);
  return { lastSuccessfulLocalDate: runtime.localDate(at), lastSuccessfulAt: at.toISOString() };
};
const none = { context: '', message: '' };

test('compile notice is empty while compilation is healthy or disabled', async () => {
  const healthy = await vault({ state: success(2026, 10, 24, 18, 30), daily: { '2026-10-24': ['e1'], '2026-10-25': ['e2'] }, processed: ['e1'] });
  assert.deepEqual(await runtime.compileNotice(healthy), none);
  const disabled = await vault({ daily: { '2026-10-01': ['e1'] }, compile: false });
  assert.deepEqual(await runtime.compileNotice(disabled), none);
  // An old success with nothing unprocessed is idle, not stalled, even without a compile state.
  const idle = await vault({ state: success(2026, 10, 1, 18), daily: { '2026-10-01': ['e1'] }, processed: ['e1'] });
  assert.deepEqual(await runtime.compileNotice(idle), none);
  const processedWithoutState = await vault({ daily: { '2026-10-01': ['e1'] }, processed: ['e1'] });
  assert.deepEqual(await runtime.compileNotice(processedWithoutState), none);
});

test('compile notice does not treat new work after a few idle days as a stall', async () => {
  // Success on Friday evening, nothing on the weekend, new summaries on Monday morning.
  const ctx = await vault({
    state: success(2026, 10, 23, 18, 10), daily: { '2026-10-23': ['e1'], '2026-10-26': ['e2', 'e3'] }, processed: ['e1'],
    now: new Date(2026, 9, 26, 12, 0),
  });
  assert.deepEqual(await runtime.compileNotice(ctx), none);
});

test('compile notice reports a stall older than 48 hours with the last failure', async () => {
  const ctx = await vault({
    state: {
      ...success(2026, 10, 20, 16, 32),
      lastFailure: { code: 'COMPILE_CATALOG_LIMIT', stage: 'compile-catalog-limit', at: new Date(2026, 9, 25, 18, 22).toISOString() },
    },
    daily: { '2026-10-20': ['e0'], '2026-10-21': ['e1', 'e2'], '2026-10-22': ['e3'], '2026-10-25': ['e4'] },
    processed: ['e0'],
  });
  const notice = await runtime.compileNotice(ctx);
  assert.match(notice.context, /^## Brain compile warning\n/u);
  assert.match(notice.context, /Compilation has not succeeded since 2026-10-20; 4 session summaries in 3 daily file\(s\)/u);
  assert.match(notice.context, /Last failure: COMPILE_CATALOG_LIMIT at compile-catalog-limit \(2026-10-25\)\./u);
  assert.match(notice.message, /since 2026-10-20 \(4 session summaries waiting\); run \/brain-doctor\./u);
});

test('compile notice reports a vault that never compiled once its oldest waiting summary is two days old', async () => {
  const recent = await vault({ daily: { '2026-10-24': ['e1'] } });
  assert.deepEqual(await runtime.compileNotice(recent), none);
  const stalled = await vault({ daily: { '2026-10-23': ['e1'], '2026-10-24': ['e2'] } });
  const notice = await runtime.compileNotice(stalled);
  assert.match(notice.context, /Compilation has not succeeded yet; 2 session summaries in 2 daily file\(s\)/u);
  assert.match(notice.context, /No compile failure is recorded since then; compilation runs at the first session event after 18:00 local time\./u);
});

test('compile notice warns above half of the model window and when concepts were left out', async () => {
  const at = NOW.toISOString();
  const small = await vault({ state: { ...success(2026, 10, 25, 18), lastCatalog: { characters: 70_000, concepts: 220, shownConcepts: 220, at } } });
  assert.deepEqual(await runtime.compileNotice(small), none);
  const large = await vault({ state: { ...success(2026, 10, 25, 18), lastCatalog: { characters: 1_000_000, concepts: 3_000, shownConcepts: 3_000, at } } });
  const warned = await runtime.compileNotice(large);
  assert.match(warned.context, /about 56% of the compile model window \(3000 concepts\)/u);
  assert.doesNotMatch(warned.context, /left out the/u);
  assert.match(warned.message, /about 56% of the model window\./u);
  const trimmed = await vault({ state: {
    ...success(2026, 10, 25, 18),
    lastCatalog: { characters: 1_500_000, concepts: 4_500, shownConcepts: 4_000, at },
    lastSkippedKnowledge: [{ slug: 'old-concept', reason: 'hidden-catalog-slug' }],
  } });
  const left = await runtime.compileNotice(trimmed);
  assert.match(left.context, /about 83% .*The last compile left out the 500 least relevant of 4500 concepts\. It skipped 1 knowledge update\(s\)/u);
  assert.match(left.message, /500 concept\(s\) were left out; 1 update\(s\) skipped/u);
});

test('compile notice names a failing automatic checkpoint and its reason', async () => {
  const failure = {
    code: 'GIT_FAILURE', stage: 'checkpoint', at: new Date(2026, 9, 24, 18, 5).toISOString(),
    message: 'Workspace independent-child ignore entries are stale; missing: /workspace/NewRepo/',
  };
  // A recorded failure without waiting paths was cleared by a later success and is not reported.
  const cleared = await vault({ state: { ...success(2026, 10, 25, 18), lastCheckpointFailure: failure } });
  assert.deepEqual(await runtime.compileNotice(cleared), none);
  // Waiting paths without a failure are an ordinary pending checkpoint (for example after /brain-compile).
  const waiting = await vault({ state: { ...success(2026, 10, 25, 18), pendingCheckpointPaths: ['knowledge/index.md'] } });
  assert.deepEqual(await runtime.compileNotice(waiting), none);

  const failing = await vault({
    state: { ...success(2026, 10, 25, 18), pendingCheckpointPaths: ['knowledge/index.md', 'memory/threads.md'], lastCheckpointFailure: failure },
  });
  const notice = await runtime.compileNotice(failing);
  assert.match(notice.context, /^## Brain compile warning\n/u);
  assert.match(notice.context, /The automatic Git checkpoint failed on 2026-10-24 \(GIT_FAILURE at checkpoint\): Workspace independent-child ignore entries are stale; missing: \/workspace\/NewRepo\/ 2 compiled file\(s\) are not committed yet\./u);
  assert.match(notice.message, /automatic checkpoint is failing \(2 compiled file\(s\) not committed\); run \/brain-doctor\./u);

  // During a stall the misleading "no compile failure" line points at the checkpoint instead.
  const stalled = await vault({
    state: { ...success(2026, 10, 20, 16), pendingCheckpointPaths: ['knowledge/index.md'], lastCheckpointFailure: failure },
    daily: { '2026-10-21': ['e1'] },
  });
  const stallNotice = await runtime.compileNotice(stalled);
  assert.match(stallNotice.context, /No compile failure is recorded since then, but the automatic checkpoint is failing \(see below\)\./u);
  assert.doesNotMatch(stallNotice.context, /compilation runs at the first session event/u);
});

test('checkpoint failure message is one bounded line from the underlying error', () => {
  const cause = new Error(`first line\nsecond\tline ${'x'.repeat(400)}`);
  const wrapped = new runtime.BrainError('GIT_FAILURE', 'checkpoint', cause);
  const message = runtime.checkpointFailureMessage(wrapped);
  assert.ok(message.startsWith('first line second line x'));
  assert.ok(!/[\n\t]/u.test(message));
  assert.equal(message.length, 300);
  assert.ok(message.endsWith('...'));
});
