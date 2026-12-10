// The Full updater (scripts/update.mjs) on the generic edge of tests/node/helpers/next-release.mjs: the
// process is killed (SIGKILL) at every Finalize mutation boundary; the next Finalize must recover
// deterministically to a clean, committed target with exactly one Complete journal. Runs on an
// official predecessor and on one with an absorbed Fast overlay (whose deletion of a removed managed
// path is committed by Finalize). The marker-move boundary of the 0.4.2 -> 1.0.0 identity upgrade is
// covered by upgrade-legacy-faults.test.mjs. FIRSTBRAIN_TEST_SLICE=k/n splits the boundaries.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import {
  createCurrentBase,
  createNextContext,
  createOverlaidBase,
  NEXT_REMOVED,
  NEXT_VERSION,
  OVERLAY_LEDGER,
} from './helpers/next-release.mjs';
import {
  copyFixture,
  disposeUpdaterContext,
  findJournals,
  git,
  lifecycle,
  marker,
  pathExists,
  readJson,
  readText,
  testSlice,
  update,
} from './helpers/updater-fixture.mjs';

let context;
let fixtures;

before(() => {
  context = createNextContext('firstbrain-updater-finalize-faults-');
  const base = createCurrentBase(context);
  fixtures = [['official', base], ['overlaid', createOverlaidBase(context, base).vault]];
});

after(() => disposeUpdaterContext(context));

const FINALIZE_BOUNDARIES = [
  'finalizing-journaled',
  'manifest-promoted',
  'manifest-journaled',
  'alternate-index-created',
  'alternate-index-added',
  'alternate-index-version-updated',
  'index-staged',
  'commit-created',
  'index-promoted',
  'commit-journaled',
  'pending-removed',
  'marker-promoted',
];

test('Abrupt termination at every Finalize mutation boundary recovers deterministically', () => {
  const slice = testSlice();
  let ran = 0;
  let index = 0;
  for (const [name, fixture] of fixtures) {
    for (const boundary of FINALIZE_BOUNDARIES) {
      index += 1;
      if ((index - 1) % slice.count !== slice.index) continue;
      ran += 1;
      const label = `${name} Finalize boundary ${boundary}`;
      const target = copyFixture(context, fixture, `${name}-finalize-termination-${boundary}`);
      const commitsBefore = Number(git(target, ['rev-list', '--count', 'HEAD']));
      lifecycle(context, target, { modes: ['plan', 'apply', 'verify'] });
      const terminated = update(context, target, 'finalize', { FIRSTBRAIN_TEST_TERMINATE_UPDATE_FINALIZE_AT: boundary });
      assert.notEqual(terminated.exitCode, 0, `${label} did not terminate its child process.`);
      assert.equal(terminated.stdout, '', `${label} printed a result before terminating.`);
      if (boundary === 'marker-promoted') assert.equal(readText(target, '.firstbrain-version'), `${NEXT_VERSION}\n`, 'The commit point did not write the target marker.');
      const retry = update(context, target, 'finalize');
      assert.equal(retry.exitCode, 0, `${label} did not recover: ${retry.output}`);
      assert.equal(marker(target), NEXT_VERSION, `${label} did not promote the target marker.`);
      assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, NEXT_VERSION, `${label} did not promote the installed manifest.`);
      assert.equal(git(target, ['show', 'HEAD:.firstbrain-version']), NEXT_VERSION, `${label} did not promote the Git marker.`);
      for (const removed of NEXT_REMOVED) assert.equal(git(target, ['ls-files', '--', removed]), '', `${label} kept ${removed} tracked.`);
      assert.ok(!pathExists(target, OVERLAY_LEDGER), `${label} left the absorbed overlay ledger.`);
      assert.equal(git(target, ['status', '--porcelain']), '', `${label} left a dirty worktree.`);
      assert.equal(Number(git(target, ['rev-list', '--count', 'HEAD'])), commitsBefore + 1, `${label} did not create exactly one upgrade commit.`);
      const journals = findJournals(context, target);
      assert.equal(journals.length, 1, `${label} did not retain exactly one journal.`);
      assert.equal(journals[0].journal.status, 'Complete', `${label} did not complete the journal.`);
    }
  }
  assert.ok(ran > 0, 'The slice ran no boundary.');
});
