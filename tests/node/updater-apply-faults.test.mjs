// The Full updater (scripts/update.mjs) on the generic edge of tests/node/helpers/next-release.mjs (the
// current release upgraded to a synthetic next release; no release archive needed): an injected
// failure after every Apply mutation (the pending marker, each replacement, each create-only addition,
// each removal, each data-step file, a created one included, an absorbed overlay ledger, and the
// configuration) must roll the vault back byte-identically, keep Git HEAD and the predecessor marker,
// and leave no pending marker. The loop runs on two predecessors: an official installation and one
// with an active Fast overlay that replaced, added, and removed managed paths and applied a data step.
// The real 0.4.2 -> 1.0.0 identity upgrade has its own loop in upgrade-legacy-faults.test.mjs.
// FIRSTBRAIN_TEST_SLICE=k/n runs every n-th fault (offset k), so the loop can be split across processes.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import {
  CURRENT_VERSION,
  createCurrentBase,
  createNextContext,
  createOverlaidBase,
  nextMutationCount,
  OVERLAY_LEDGER,
} from './helpers/next-release.mjs';
import {
  copyFixture,
  disposeUpdaterContext,
  findJournals,
  git,
  marker,
  pathExists,
  targetDigest,
  testSlice,
  update,
} from './helpers/updater-fixture.mjs';

let context;
let fixtures;

before(() => {
  context = createNextContext('firstbrain-updater-apply-faults-');
  const base = createCurrentBase(context);
  const { vault } = createOverlaidBase(context, base);
  fixtures = [['official', base], ['overlaid', vault]];
});

after(() => disposeUpdaterContext(context));

/** The number of Apply mutations of a fixture: the journal entries of one successful Apply plus the pending marker. */
function faultCount(name, fixture) {
  const probe = copyFixture(context, fixture, `count-${name}`);
  const applied = update(context, probe, 'apply');
  assert.equal(applied.exitCode, 0, applied.output);
  return findJournals(context, probe)[0].journal.mutations.length + 1;
}

test(`Every Apply mutation fault rolls back byte-identically and retains ${CURRENT_VERSION}`, () => {
  const counts = new Map(fixtures.map(([name, fixture]) => [name, faultCount(name, fixture)]));
  // The official predecessor: pending marker, 47 replacements, 2 additions, 2 removals, 3 data-step
  // files (one created), and the configuration.
  assert.equal(counts.get('official'), nextMutationCount());
  assert.equal(counts.get('official'), 56);
  // The overlaid predecessor: its overlay-added path is replaced from the overlay bytes, its
  // overlay-removed path needs no mutation, its data steps are already applied, and the ledger is
  // retired: pending marker, 48 replacements, 1 addition, 1 removal, the ledger, the configuration.
  assert.equal(counts.get('overlaid'), 53);
  const slice = testSlice();
  let ran = 0;
  let index = 0;
  for (const [name, fixture] of fixtures) {
    for (let fault = 1; fault <= counts.get(name); fault += 1) {
      index += 1;
      if ((index - 1) % slice.count !== slice.index) continue;
      ran += 1;
      const target = copyFixture(context, fixture, `${name}-fault-${fault}`);
      const beforeDigest = targetDigest(target);
      const beforeHead = git(target, ['rev-parse', 'HEAD']);
      const overlaid = pathExists(target, OVERLAY_LEDGER);
      const result = update(context, target, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(fault) });
      const label = `${name} Apply fault ${fault}`;
      assert.notEqual(result.exitCode, 0, `${label} unexpectedly succeeded.`);
      assert.equal(result.stderr, `Injected update failure after mutation ${fault}.\n`, label);
      assert.equal(targetDigest(target), beforeDigest, `${label} did not restore the target bytes and directories.`);
      assert.equal(git(target, ['rev-parse', 'HEAD']), beforeHead, `${label} changed Git HEAD.`);
      assert.equal(marker(target), CURRENT_VERSION, `${label} changed the marker.`);
      assert.equal(pathExists(target, OVERLAY_LEDGER), overlaid, `${label} did not restore the overlay ledger.`);
      assert.ok(!pathExists(target, '.brain/runtime/state/package-update-pending.json'), `${label} left a pending marker.`);
      const journals = findJournals(context, target);
      assert.equal(journals.length, 1);
      assert.equal(journals[0].journal.status, 'RolledBack', `${label} did not journal its rollback.`);
      assert.equal(journals[0].journal.error, `Injected update failure after mutation ${fault}.`);
      assert.equal(journals[0].journal.mutations.filter((mutation) => !['Planned', 'RolledBack'].includes(mutation.status)).length, 0, `${label} left an unrestored mutation.`);
    }
  }
  assert.ok(ran > 0, 'The slice ran no fault.');
});
