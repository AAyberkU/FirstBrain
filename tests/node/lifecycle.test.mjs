// Full-route interaction with the Fast route on temporary vaults (no release archive needed): the
// current release is installed with its own installer, a real Fast overlay of the current version is
// applied with the current source's scripts/local-update.mjs (replaced, added, and removed managed
// paths and a reviewed data step), and the synthetic next release of tests/node/helpers/next-release.mjs
// upgrades it. A pending overlay blocks Full; the updater absorbs an active overlay, a failed Apply
// restores the overlaid bytes and ledger, and Finalize leaves official next-release bytes; a Fast
// overlay of the next version works on the upgraded vault and rolls back exactly; an overlay data step
// the edge does not declare is refused. The live-shaped 0.4.2 -> 1.0.0 cases are in upgrade-*.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';

import { convertToPackageCanonicalJson } from '../../scripts/lib/canonical-json.mjs';
import { assertPackageFastExpectedFiles, getPackageFastExpectedState, readPackageFastLedger } from '../../scripts/lib/package-fast.mjs';
import { grantGate, sameSnapshot, snapshot } from './helpers/fast-fixture.mjs';
import {
  buildNextUpdater,
  createCurrentBase,
  createNextContext,
  createOverlaidBase,
  CURRENT_VERSION,
  NEXT_ADDED,
  NEXT_DATA_FILES,
  NEXT_REMOVED,
  NEXT_STEP_ID,
  NEXT_VERSION,
  OVERLAY_ADDED,
  OVERLAY_LEDGER,
  OVERLAY_REMOVED,
  OVERLAY_REPLACED,
  releaseManaged,
} from './helpers/next-release.mjs';
import {
  copyFixture,
  disposeUpdaterContext,
  fileSha,
  git,
  marker,
  pathExists,
  readJson,
  readText,
  runNode,
  sha256,
  update,
  writeText,
} from './helpers/updater-fixture.mjs';
import { copyTree, doctorRow, writeKiloMock, writePluginHealth } from './helpers/vault-fixture.mjs';

const PENDING = '.brain/runtime/state/dev-overlay-pending.json';
let context;
let base;
let overlaid;
let ledger;
let watched;

before(() => {
  context = createNextContext('firstbrain-lifecycle-');
  base = createCurrentBase(context);
  ({ vault: overlaid, ledger } = createOverlaidBase(context, base));
  const managed = (release) => releaseManaged(release).map((record) => String(record.installPath));
  watched = [...new Set([
    ...managed(context.current), ...managed(context.release), OVERLAY_LEDGER, '.brain/config.json', '.firstbrain-version',
    '.brain/managed/installed-manifest.json', ...NEXT_DATA_FILES, 'memory/daily/2026-09-16.md', 'memory/processed-daily.json', '.gitignore',
  ])];
});

after(() => disposeUpdaterContext(context));

const run = (vault, script, args, extra = {}) => runNode(context, vault, script, args, extra);

function doctor(vault) {
  return run(vault, path.join(vault, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify', '--harness', 'kilo'], { CLAUDECODE: null });
}

test(`The ${CURRENT_VERSION} and ${NEXT_VERSION} release manifests verify every file hash and ship no PowerShell file`, async () => {
  for (const release of [context.current, context.release]) {
    const library = await import(pathToFileURL(path.join(release, 'scripts', 'lib', 'package-common.mjs')).href);
    const manifest = library.getPackageReleaseManifest(release);
    assert.ok(manifest.files.length > 0, 'The release manifest verified no files.');
    assert.equal(manifest.files.some((record) => /\.ps1$/iu.test(String(record.path))), false, 'The release ships a PowerShell file.');
  }
});

test(`A pending ${CURRENT_VERSION} overlay blocks every Full mode until it is recovered`, () => {
  const vault = copyFixture(context, base, 'pending');
  // A Fast Apply that crashed after its first mutation: the pending marker and one overlaid file.
  const agents = path.join(vault, 'AGENTS.md');
  const original = fs.readFileSync(agents);
  fs.appendFileSync(agents, '\nFast fixture.\n');
  writeText(vault, PENDING, `${convertToPackageCanonicalJson({ schemaVersion: 2, package: 'firstbrain', operation: 'apply', journal: 'synthetic', revisionSha256: 'a'.repeat(64) })}\n`);
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const result = update(context, vault, mode);
    assert.notEqual(result.exitCode, 0, `Full ${mode} ignored a pending overlay.`);
    assert.match(result.stderr, /^A pending or interrupted DEV overlay transaction blocks the Full update; recover it first with the Rollback of the Fast route that applied it/u);
  }
  // What the Fast rollback does: restore the journaled bytes and remove the pending marker.
  fs.writeFileSync(agents, original);
  fs.rmSync(path.join(vault, ...PENDING.split('/')));
  const plan = update(context, vault, 'plan');
  assert.equal(plan.exitCode, 0, `Full Plan failed after recovery: ${plan.output}`);
  assert.match(plan.stdout, /^DEV overlay: none active\.$/mu);
});

test(`The Fast overlay fixture is a real ${CURRENT_VERSION} overlay: replaced, added, removed paths and a recorded data step`, () => {
  assert.equal(ledger.package, 'firstbrain');
  assert.equal(ledger.officialVersion, CURRENT_VERSION);
  assert.equal(ledger.status, 'active');
  const byPath = new Map(ledger.files.map((record) => [record.path, record]));
  for (const relative of OVERLAY_REPLACED) assert.ok(byPath.get(relative)?.baseSha256 && byPath.get(relative)?.targetSha256, `${relative} is not a replacement.`);
  for (const relative of OVERLAY_ADDED) assert.ok(byPath.get(relative) && byPath.get(relative).baseSha256 === null, `${relative} is not an addition.`);
  for (const relative of OVERLAY_REMOVED) assert.ok(byPath.get(relative) && byPath.get(relative).targetSha256 === null, `${relative} is not a removal.`);
  assert.deepEqual(ledger.dataSteps.map((step) => step.id).sort(), ['2026-10-25-recent-sessions', NEXT_STEP_ID].sort());
  for (const relative of OVERLAY_REMOVED) assert.ok(!pathExists(overlaid, relative));
});

let absorbVault;

test(`Full ${NEXT_VERSION} absorbs the ${CURRENT_VERSION} overlay; a failed Apply restores the overlaid bytes and ledger`, () => {
  absorbVault = copyFixture(context, overlaid, 'absorb');
  const before = snapshot(absorbVault, watched);
  const plan = update(context, absorbVault, 'plan');
  assert.equal(plan.exitCode, 0, plan.output);
  assert.match(plan.stdout, new RegExp(`absorbing revision ${ledger.revisionSha256} \\(ledger schema 2\\): ${OVERLAY_REPLACED.length} replaced, ${OVERLAY_ADDED.length} added, ${OVERLAY_REMOVED.length} removed`, 'u'), `Full Plan did not absorb the overlay: ${plan.output}`);
  assert.match(plan.stdout, /^Managed removals \(backed up, restored by rollback\): 2$/mu);
  // The overlay applied both data steps, so nothing is left for them to change.
  assert.match(plan.stdout, new RegExp(`^Migration data steps: 2 declared, 0 file\\(s\\) still to change \\(already-applied steps are no-ops\\)\\.\\n  \\* 2026-10-25-recent-sessions: 0 file\\(s\\)\\n  \\* ${NEXT_STEP_ID}: 0 file\\(s\\)$`, 'mu'));
  // An installed Kilo CLI other than the tested version is reported, never a blocker.
  const newerKilo = writeKiloMock(context.scratch, { name: 'kilo-7.8.8.mjs', version: '7.8.8' });
  const warned = update(context, absorbVault, 'plan', { FIRSTBRAIN_TEST_KILO_EXE: newerKilo });
  assert.equal(warned.exitCode, 0, warned.output);
  assert.match(warned.stdout, /WARNING: installed Kilo 7\.8\.8 differs from the tested 7\.8\.1/u);
  // Mutations: 1 pending marker, 47 replacements, the overlay-added path (replaced from its overlay
  // bytes) and the other addition, the one removal the overlay did not make, the ledger retirement,
  // and the configuration (53). A fault after the last one rolls every one of them back.
  const failed = update(context, absorbVault, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: '53' });
  assert.notEqual(failed.exitCode, 0);
  assert.equal(failed.stderr, 'Injected update failure after mutation 53.\n');
  assert.equal(sameSnapshot(before, snapshot(absorbVault, watched)), '', 'Full rollback did not restore the exact overlaid state.');
  for (const removed of NEXT_REMOVED.filter((item) => !OVERLAY_REMOVED.includes(item))) assert.ok(pathExists(absorbVault, removed), `Rollback did not recreate ${removed}.`);
  assert.ok(!pathExists(absorbVault, NEXT_ADDED[1]), 'Rollback left a created path.');
  // The restored overlay still verifies against its hash-bound ledger.
  const installedPath = path.join(absorbVault, '.brain', 'managed', 'installed-manifest.json');
  const installed = readJson(absorbVault, '.brain/managed/installed-manifest.json');
  const restored = readPackageFastLedger(absorbVault, installed, sha256(installedPath));
  assert.equal(restored.revisionSha256, ledger.revisionSha256);
  assertPackageFastExpectedFiles(absorbVault, getPackageFastExpectedState(installed, restored));
});

test(`Full Apply, Verify, and Finalize complete ${NEXT_VERSION} from the overlaid state with official bytes`, () => {
  const preHead = git(absorbVault, ['rev-parse', 'HEAD']);
  const configBefore = readJson(absorbVault, '.brain/config.json');
  for (const mode of ['apply', 'verify', 'finalize']) {
    const result = update(context, absorbVault, mode);
    assert.equal(result.exitCode, 0, `Full ${mode} failed: ${result.output}`);
  }
  assert.equal(marker(absorbVault), NEXT_VERSION);
  assert.ok(!pathExists(absorbVault, OVERLAY_LEDGER), 'Finalize left the absorbed overlay ledger.');
  for (const entry of releaseManaged(context.release)) {
    assert.equal(fileSha(absorbVault, entry.installPath), String(entry.sha256).toLowerCase(), `Managed file does not hold the release bytes: ${entry.installPath}`);
  }
  for (const removed of NEXT_REMOVED) assert.ok(!pathExists(absorbVault, removed), `Finalize left ${removed}.`);
  const changes = git(absorbVault, ['show', '--no-renames', '--pretty=', '--name-status', 'HEAD']).split(/\r?\n/u);
  for (const removed of NEXT_REMOVED.filter((item) => !OVERLAY_REMOVED.includes(item))) assert.ok(changes.includes(`D\t${removed}`), `The upgrade commit did not delete ${removed}.`);
  // The overlay-added path was committed by the checkpoint after the Fast Apply, so the upgrade
  // commit modifies it; the other addition is new.
  assert.ok(changes.includes(`M\t${OVERLAY_ADDED[0]}`), `The upgrade commit did not replace the overlay-added ${OVERLAY_ADDED[0]}: ${changes.join(', ')}`);
  assert.ok(changes.includes(`A\t${NEXT_ADDED[1]}`), `The upgrade commit did not add ${NEXT_ADDED[1]}.`);
  assert.deepEqual(readJson(absorbVault, '.brain/config.json'), { ...configBefore, brainVersion: NEXT_VERSION });
  assert.equal(git(absorbVault, ['rev-parse', 'HEAD^']), preHead);
  assert.equal(git(absorbVault, ['log', '-1', '--format=%s']), `Upgrade FirstBrain ${CURRENT_VERSION} to ${NEXT_VERSION}`);
  assert.equal(git(absorbVault, ['status', '--porcelain']), '', 'The upgraded vault has uncommitted changes.');
  writePluginHealth(absorbVault, { version: NEXT_VERSION });
  const verdict = doctor(absorbVault);
  assert.equal(verdict.exitCode, 0, `The upgraded vault is not healthy: ${verdict.output}`);
  assert.match(verdict.stdout, new RegExp(`^Installed version: ${NEXT_VERSION.replaceAll('.', '\\.')} \\(official release bytes\\)$`, 'mu'));
  assert.equal(doctorRow(verdict.stdout, 'Accepted configuration').status, 'PASS');
  const noop = update(context, absorbVault, 'apply');
  assert.equal(noop.exitCode, 0, noop.output);
  assert.match(noop.stdout, /NO-OP/u, 'A repeated Full Apply was not a no-op.');
});

test(`A ${NEXT_VERSION} Fast overlay works on the upgraded vault, then rolls back exactly`, () => {
  const source = path.join(context.scratch, `fast-source-${NEXT_VERSION}`);
  copyTree(context.release, source);
  copyTree(path.join(context.nextSource, 'src'), path.join(source, 'src'));
  const fast = path.join(source, 'scripts', 'local-update.mjs');
  const managed = releaseManaged(context.release).map((record) => String(record.installPath));
  const official = snapshot(absorbVault, [...managed, OVERLAY_LEDGER]);
  fs.appendFileSync(path.join(source, 'release', 'payload', '.claude', 'settings.json'), '\n');
  fs.appendFileSync(path.join(source, 'release', 'payload', '.brain', 'runtime', 'lib', 'validate.mjs'), '\n// Fast lifecycle fixture\n');
  fs.appendFileSync(path.join(source, 'release', 'payload', '.brain', 'runtime', 'doctor', 'table.mjs'), '\n// Fast lifecycle fixture\n');
  const plan = run(absorbVault, fast, ['--mode', 'plan']);
  assert.equal(plan.exitCode, 0, `Fast Plan failed on the upgraded vault: ${plan.output}`);
  assert.match(plan.stdout, /0 added, 3 changed, 0 removed/u);
  assert.match(plan.stdout, /new Claude Code session/u);
  assert.match(plan.stdout, /Doctor: changed doctor code runs on the next doctor invocation\./u);
  grantGate(source, context.env);
  const apply = run(absorbVault, fast, ['--mode', 'apply']);
  assert.equal(apply.exitCode, 0, `Fast Apply failed on the upgraded vault: ${apply.output}`);
  writePluginHealth(absorbVault, { version: NEXT_VERSION });
  const verdict = doctor(absorbVault);
  assert.equal(verdict.exitCode, 0, `Doctor rejected the Fast overlay: ${verdict.output}`);
  assert.match(verdict.stdout, new RegExp(`^Installed version: ${NEXT_VERSION.replaceAll('.', '\\.')} \\+ DEV overlay`, 'mu'));
  const current = update(context, absorbVault, 'plan');
  assert.equal(current.exitCode, 0, current.output);
  assert.match(current.stdout, /^State: Current$/mu);
  assert.match(current.stdout, /is intact\.$/mu);
  const rollback = run(absorbVault, fast, ['--mode', 'rollback']);
  assert.equal(rollback.exitCode, 0, `Fast rollback failed: ${rollback.output}`);
  assert.match(rollback.stdout, /new Claude Code session/u);
  assert.equal(sameSnapshot(official, snapshot(absorbVault, [...managed, OVERLAY_LEDGER])), '', `Fast rollback did not restore the official ${NEXT_VERSION} bytes.`);
});

test('An overlay data step the edge does not declare is refused; a declared one is absorbed', () => {
  const undeclaredUpdater = buildNextUpdater(context, 'undeclared-step', { mutateSpec: (edge) => { edge.dataSteps = edge.dataSteps.filter((id) => id !== NEXT_STEP_ID); } });
  const vault = copyFixture(context, overlaid, 'step-undeclared');
  const before = snapshot(vault, watched);
  const undeclared = update(context, vault, 'plan', {}, { script: undeclaredUpdater });
  assert.notEqual(undeclared.exitCode, 0);
  assert.match(undeclared.stderr, new RegExp(`applied data step ${NEXT_STEP_ID}, which`, 'u'), `Full absorbed an overlay data step its migration does not declare: ${undeclared.output}`);
  assert.equal(sameSnapshot(before, snapshot(vault, watched)), '');
  const declared = update(context, vault, 'plan');
  assert.equal(declared.exitCode, 0, declared.output);
  assert.match(declared.stdout, /absorbing revision/u);
  // The data step's block is present exactly once in each project note before and after the upgrade.
  for (const mode of ['apply', 'verify', 'finalize']) assert.equal(update(context, vault, mode).exitCode, 0);
  for (const note of ['projects/Alpha.md', 'projects/_index.md']) assert.equal(readText(vault, note).split('<!-- firstbrain:next-fixture:start -->').length - 1, 1, note);
});
