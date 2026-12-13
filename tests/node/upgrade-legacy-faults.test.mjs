// The real 0.4.2 -> 1.0.0 identity upgrade (scripts/update.mjs) under faults, on the 0.4.2 predecessor
// replayed from the releases/0.4.2 archive (skipped when releases/ is absent; the generic loops in
// updater-apply-faults.test.mjs and updater-finalize-faults.test.mjs run everywhere):
// - an injected failure after every Apply mutation (the pending marker, each replacement, addition, and
//   removal, the four data-step files of the edge, the identity renames among them, and the
//   configuration) rolls the vault back byte-identically, keeps Git HEAD and the 0.4.2 marker, and
//   leaves no pending marker;
// - a SIGKILL at every Finalize boundary, the deletion of the pre-1.0 version marker included, recovers
//   to a clean committed 1.0.0 vault with exactly one Complete journal.
// FIRSTBRAIN_TEST_SLICE=k/n runs every n-th case (offset k) of both loops.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { archiveSkip } from './helpers/release-archives.mjs';
import {
  copyFixture,
  createPredecessorBase,
  createUpdaterContext,
  LEGACY_ARCHIVES,
  disposeUpdaterContext,
  findJournals,
  git,
  lifecycle,
  marker,
  pathExists,
  PREDECESSOR_VERSION,
  readJson,
  readText,
  TARGET_VERSION,
  targetDigest,
  testSlice,
  update,
} from './helpers/updater-fixture.mjs';

const LEGACY_MARKER = '.beyin-version';
let context;
let base;
const NO_ARCHIVE = archiveSkip(...LEGACY_ARCHIVES);

before(() => {
  if (NO_ARCHIVE) return;
  context = createUpdaterContext('firstbrain-upgrade-legacy-faults-', { legacy: true });
  base = createPredecessorBase(context);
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
  // After .firstbrain-version is written, the pre-1.0 marker is deleted; any later update.mjs run
  // completes that cleanup.
  'legacy-marker-removed',
];

test(`Every Apply mutation fault of the ${PREDECESSOR_VERSION} -> ${TARGET_VERSION} upgrade rolls back byte-identically`, { skip: NO_ARCHIVE }, () => {
  const migration = readJson(context.release, `migrations/${PREDECESSOR_VERSION}-to-${TARGET_VERSION}/migration.json`);
  // The pending marker, every replacement, addition, and removal, the four data-step files of this
  // fixture (the recent-sessions file the recent-sessions step creates, then the .gitignore, daily
  // file, and processed-daily ledger the identity step renames), and the mutable config.
  const dataFiles = 4;
  const mutationCount = 1 + migration.replaceManagedPaths.length + migration.addManagedPaths.length + migration.removeManagedPaths.length + dataFiles + 1;
  assert.equal(mutationCount, 61);
  const slice = testSlice();
  let ran = 0;
  for (let fault = 1; fault <= mutationCount; fault += 1) {
    if ((fault - 1) % slice.count !== slice.index) continue;
    ran += 1;
    const target = copyFixture(context, base, `upgrade-fault-${fault}`);
    const beforeDigest = targetDigest(target);
    const beforeHead = git(target, ['rev-parse', 'HEAD']);
    const result = update(context, target, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(fault) });
    assert.notEqual(result.exitCode, 0, `Injected Apply fault ${fault} unexpectedly succeeded.`);
    assert.equal(result.stderr, `Injected update failure after mutation ${fault}.\n`);
    assert.equal(targetDigest(target), beforeDigest, `Apply fault ${fault} did not restore target bytes.`);
    assert.equal(git(target, ['rev-parse', 'HEAD']), beforeHead, `Apply fault ${fault} changed Git HEAD.`);
    assert.equal(marker(target), PREDECESSOR_VERSION, `Apply fault ${fault} changed the marker.`);
    assert.ok(!pathExists(target, '.firstbrain-version'), `Apply fault ${fault} wrote the target marker.`);
    assert.ok(!pathExists(target, '.brain/runtime/state/package-update-pending.json'), `Apply fault ${fault} left a pending marker.`);
    const journals = findJournals(context, target);
    assert.equal(journals.length, 1);
    assert.equal(journals[0].journal.status, 'RolledBack', `Apply fault ${fault} did not journal its rollback.`);
    assert.equal(journals[0].journal.error, `Injected update failure after mutation ${fault}.`);
    assert.equal(journals[0].journal.mutations.filter((mutation) => !['Planned', 'RolledBack'].includes(mutation.status)).length, 0, `Apply fault ${fault} left an unrestored mutation.`);
  }
  assert.ok(ran > 0, 'The slice ran no fault.');
});

test(`Abrupt termination at every Finalize boundary of the ${PREDECESSOR_VERSION} -> ${TARGET_VERSION} upgrade recovers deterministically`, { skip: NO_ARCHIVE }, () => {
  const slice = testSlice();
  let ran = 0;
  for (const [index, boundary] of FINALIZE_BOUNDARIES.entries()) {
    if (index % slice.count !== slice.index) continue;
    ran += 1;
    const target = copyFixture(context, base, `finalize-termination-${boundary}`);
    lifecycle(context, target, { modes: ['plan', 'apply', 'verify'] });
    const terminated = update(context, target, 'finalize', { FIRSTBRAIN_TEST_TERMINATE_UPDATE_FINALIZE_AT: boundary });
    assert.notEqual(terminated.exitCode, 0, `Finalize boundary ${boundary} did not terminate its child process.`);
    assert.equal(terminated.stdout, '', `Finalize boundary ${boundary} printed a result before terminating.`);
    if (boundary === 'marker-promoted') {
      // The commit point has passed: the target marker is written and the old one still exists.
      assert.equal(readText(target, '.firstbrain-version'), `${TARGET_VERSION}\n`);
      assert.ok(pathExists(target, LEGACY_MARKER), 'The old marker was deleted before its boundary.');
    }
    if (boundary === 'legacy-marker-removed') assert.ok(!pathExists(target, LEGACY_MARKER));
    const retry = update(context, target, 'finalize');
    assert.equal(retry.exitCode, 0, `Finalize boundary ${boundary} did not recover: ${retry.output}`);
    assert.equal(marker(target), TARGET_VERSION, `Finalize boundary ${boundary} did not promote the target marker.`);
    assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, TARGET_VERSION, `Finalize boundary ${boundary} did not promote the installed manifest.`);
    assert.equal(git(target, ['show', 'HEAD:.firstbrain-version']), TARGET_VERSION, `Finalize boundary ${boundary} did not promote the Git marker.`);
    assert.equal(git(target, ['ls-tree', '--name-only', 'HEAD', '--', LEGACY_MARKER]), '', `Finalize boundary ${boundary} kept the old marker in HEAD.`);
    assert.ok(!pathExists(target, LEGACY_MARKER), `Finalize boundary ${boundary} left the old version marker.`);
    assert.equal(git(target, ['status', '--porcelain']), '', `Finalize boundary ${boundary} left a dirty worktree.`);
    assert.equal(git(target, ['rev-list', '--count', 'HEAD']), '3', `Finalize boundary ${boundary} created more than one upgrade commit.`);
    const journals = findJournals(context, target);
    assert.equal(journals.length, 1, `Finalize boundary ${boundary} did not retain exactly one journal.`);
    assert.equal(journals[0].journal.status, 'Complete', `Finalize boundary ${boundary} did not complete the journal.`);
  }
  assert.ok(ran > 0, 'The slice ran no boundary.');
});
