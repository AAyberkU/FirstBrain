// The Full updater (scripts/update.mjs) on the generic edge of tests/node/helpers/next-release.mjs and
// on edited copies of it (no release archive needed): create-only additions (collisions, ignored
// paths, an interrupted created-file rollback), removeManagedPaths (journaled backups, the directories
// a removal empties, an interrupted rollback, drift, a reappeared path, a removal an absorbed overlay
// already made, and the validation of the removal list), and the identity rules of an edge that keeps
// the package identity (an identity block or the identity data step is refused there, and so is a
// predecessor that still carries the pre-1.0 identity).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { convertToPackageCanonicalJson } from '../../scripts/lib/canonical-json.mjs';
import { dotnetUtcNow } from '../../scripts/lib/compat.mjs';
import { getPackageFastDigest } from '../../scripts/lib/package-fast.mjs';
import {
  buildNextUpdater,
  createCurrentBase,
  createNextContext,
  CURRENT_VERSION,
  NEXT_ADDED,
  NEXT_REMOVED,
  NEXT_REMOVED_DIRECTORIES,
  NEXT_VERSION,
  nextMigrationSpec,
} from './helpers/next-release.mjs';
import {
  commitAll,
  copyFixture,
  disposeUpdaterContext,
  fileSha,
  findJournals,
  git,
  lifecycle,
  marker,
  pathExists,
  readJson,
  sha256,
  targetDigest,
  update,
  writeJson,
  writeText,
} from './helpers/updater-fixture.mjs';

const PENDING = '.brain/runtime/state/package-update-pending.json';
const ADDED_SKILL = NEXT_ADDED[1];
let context;
let base;

before(() => {
  context = createNextContext('firstbrain-updater-synthetic-');
  base = createCurrentBase(context);
});

after(() => disposeUpdaterContext(context));

// Fault numbering of the edge: 1 pending marker, the replacements, the additions, the removals, the
// data-step files, the configuration.
const spec = nextMigrationSpec();
const LAST_ADDITION = 1 + spec.replaceManagedPaths.length + spec.addManagedPaths.length;
const LAST_MUTATION = LAST_ADDITION + spec.removeManagedPaths.length + 3 + 1;

// ---------------------------------------------------------------------------------------------
// addManagedPaths
// ---------------------------------------------------------------------------------------------

test('Existing or ignored file at a create-only managed path fails closed before mutation', () => {
  for (const [name, ignore, expected] of [
    ['collision', false, new RegExp(`^New managed path already exists in the target; the upgrade only creates absent paths and never overwrites: ${ADDED_SKILL.replaceAll('.', '\\.')}$`, 'u')],
    ['ignored', true, new RegExp(`^New managed path is ignored by the user-owned \\.gitignore and could not be committed: ${ADDED_SKILL.replaceAll('.', '\\.')}$`, 'u')],
  ]) {
    const target = copyFixture(context, base, `add-${name}`);
    if (ignore) {
      fs.appendFileSync(path.join(target, '.gitignore'), `\n# user choice\n/${path.posix.dirname(ADDED_SKILL)}/\n`);
      commitAll(target, 'Fixture ignores a create-only skill directory');
    } else {
      writeText(target, ADDED_SKILL, '# User-authored skill\n');
    }
    const before = targetDigest(target);
    for (const mode of ['plan', 'apply']) {
      const result = update(context, target, mode);
      assert.notEqual(result.exitCode, 0, `${mode} accepted the ${name} create-only path.`);
      assert.match(result.stderr.trim(), expected);
    }
    assert.equal(targetDigest(target), before, `Create-only ${name} rejection mutated the target.`);
    assert.ok(!pathExists(target, PENDING), `Create-only ${name} rejection wrote a pending marker.`);
    assert.equal(findJournals(context, target).length, 0, `Create-only ${name} rejection created an update journal.`);
  }
});

test('An interrupted created-file rollback is recovered explicitly, then the upgrade completes', () => {
  const target = copyFixture(context, base, 'add-rollback-termination');
  const before = targetDigest(target);
  const terminated = update(context, target, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(LAST_ADDITION), FIRSTBRAIN_TEST_TERMINATE_UPDATE_ROLLBACK_AT: 'created-removed-before-journal' });
  assert.notEqual(terminated.exitCode, 0, 'Created-file rollback termination fixture did not terminate.');
  const refused = update(context, target, 'plan');
  assert.notEqual(refused.exitCode, 0);
  assert.match(refused.stderr, /inactive-owner recovery/u, 'Plan did not require explicit recovery after an interrupted created-file rollback.');
  const recovered = update(context, target, 'apply', {}, { recover: true });
  assert.equal(recovered.exitCode, 0, `Created-file rollback recovery and re-Apply failed: ${recovered.output}`);
  assert.notEqual(targetDigest(target), before);
  lifecycle(context, target, { modes: ['verify', 'finalize'] });
  assert.equal(marker(target), NEXT_VERSION, 'Recovered update did not reach the target marker.');
  assert.equal(git(target, ['status', '--porcelain']), '');
});

// ---------------------------------------------------------------------------------------------
// removeManagedPaths
// ---------------------------------------------------------------------------------------------

test('removeManagedPaths: Apply backs up each removed file and journals the directories it empties', () => {
  const target = copyFixture(context, base, 'removal-journal');
  const removedHashes = new Map(NEXT_REMOVED.map((item) => [item, fileSha(target, item)]));
  const apply = update(context, target, 'apply');
  assert.equal(apply.exitCode, 0, apply.output);
  const journal = findJournals(context, target)[0].journal;
  const retired = journal.mutations.filter((mutation) => mutation.kind === 'retire');
  assert.deepEqual(retired.map((mutation) => mutation.path), NEXT_REMOVED);
  for (const mutation of retired) {
    assert.equal(mutation.status, 'Applied');
    assert.equal(mutation.priorSha256, removedHashes.get(mutation.path));
    assert.equal(sha256(mutation.backup), removedHashes.get(mutation.path), 'The external backup does not hold the removed bytes.');
  }
  assert.deepEqual(journal.removedDirectories, NEXT_REMOVED_DIRECTORIES);
  assert.ok(pathExists(target, '.kilo'), 'Apply removed a top-level folder.');
  const rollback = update(context, target, 'rollback');
  assert.equal(rollback.exitCode, 0, rollback.output);
  for (const [item, hash] of removedHashes) assert.equal(fileSha(target, item), hash, `--mode rollback did not recreate ${item}.`);
  assert.equal(git(target, ['status', '--porcelain']), '', '--mode rollback did not restore the exact predecessor.');
});

test('removeManagedPaths: an interrupted rollback after removals is recovered, then the upgrade completes', () => {
  const target = copyFixture(context, base, 'removal-rollback-termination');
  const terminated = update(context, target, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(LAST_MUTATION), FIRSTBRAIN_TEST_TERMINATE_UPDATE_ROLLBACK_AT: 'restoring-journaled' });
  assert.notEqual(terminated.exitCode, 0, 'The rollback was not terminated.');
  // Rollback runs in reverse: the configuration restore (the last mutation) is terminated, so the
  // removed paths are still absent and their journal entries are still Applied for the recovery.
  for (const item of NEXT_REMOVED) assert.ok(!pathExists(target, item), `Rollback reached ${item} before the termination boundary.`);
  assert.deepEqual(findJournals(context, target)[0].journal.mutations.filter((mutation) => mutation.kind === 'retire').map((mutation) => mutation.status), NEXT_REMOVED.map(() => 'Applied'));
  const refused = update(context, target, 'plan');
  assert.match(refused.stderr, /inactive-owner recovery/u);
  const recovered = update(context, target, 'apply', {}, { recover: true });
  assert.equal(recovered.exitCode, 0, recovered.output);
  lifecycle(context, target, { modes: ['verify', 'finalize'] });
  assert.equal(marker(target), NEXT_VERSION);
  assert.equal(git(target, ['status', '--porcelain']), '');
});

test('removeManagedPaths: drifted bytes at a removed path and a reappeared removed path fail closed', () => {
  const drifted = copyFixture(context, base, 'removal-drifted');
  fs.appendFileSync(path.join(drifted, ...NEXT_REMOVED[1].split('/')), '\nlocal drift\n');
  const before = targetDigest(drifted);
  const plan = update(context, drifted, 'plan');
  assert.notEqual(plan.exitCode, 0, 'Plan accepted unrecognized bytes at a path the release removes.');
  assert.equal(plan.stderr, `Installed predecessor managed size mismatch: ${NEXT_REMOVED[1]}\n`);
  assert.equal(targetDigest(drifted), before);

  const reappeared = copyFixture(context, base, 'removal-reappeared');
  assert.equal(update(context, reappeared, 'apply').exitCode, 0);
  writeText(reappeared, NEXT_REMOVED[0], 'recreated by the user\n');
  const verify = update(context, reappeared, 'verify');
  assert.notEqual(verify.exitCode, 0);
  assert.equal(verify.stderr, `A removed managed path reappeared during the pending update: ${NEXT_REMOVED[0]}\n`);
});

test('removeManagedPaths: a retired path that an absorbed DEV overlay already deleted (uncommitted) is staged by Finalize', () => {
  const target = copyFixture(context, base, 'removal-overlay-removed');
  const relative = NEXT_REMOVED[0];
  const installedPath = path.join(target, '.brain', 'managed', 'installed-manifest.json');
  const record = readJson(target, '.brain/managed/installed-manifest.json').files.find((item) => item.path === relative);
  fs.rmSync(path.join(target, ...relative.split('/')));
  const files = [{ path: relative, baseSha256: record.sha256, targetSha256: null, targetSize: null }];
  const ledger = {
    schemaVersion: 2,
    package: 'firstbrain',
    officialVersion: CURRENT_VERSION,
    baseManifestSha256: sha256(installedPath),
    revisionSha256: getPackageFastDigest(files, []),
    previousRevisionSha256: '',
    layer: 1,
    appliedUtc: dotnetUtcNow(new Date(Date.now() - 60000)),
    status: 'active',
    source: { commit: '', dirty: false, treeSha256: '0'.repeat(64) },
    testGate: { gate: 'full', override: 'none' },
    files,
    dataSteps: [],
  };
  writeText(target, '.brain/runtime/state/dev-overlay.json', `${convertToPackageCanonicalJson(ledger)}\n`);
  assert.match(git(target, ['status', '--porcelain', '--', relative]), /^\s?D /u, 'The overlay deletion should be uncommitted.');
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const result = update(context, target, mode);
    assert.equal(result.exitCode, 0, `${mode}: ${result.output}`);
  }
  assert.equal(marker(target), NEXT_VERSION);
  for (const item of NEXT_REMOVED) assert.equal(git(target, ['ls-files', '--', item]), '', `${item} is still tracked.`);
  const changes = git(target, ['show', '--no-renames', '--pretty=', '--name-status', 'HEAD']).split(/\r?\n/u);
  assert.ok(changes.includes(`D\t${relative}`), `The upgrade commit did not stage the overlay deletion: ${changes.join(', ')}`);
  assert.equal(git(target, ['status', '--porcelain']), '', 'The upgraded vault is not clean.');
});

test('Removal paths that are also replaced, added, listed twice, or not package-managed are refused before mutation', () => {
  for (const [name, mutate, expected] of [
    ['replaced', (edge) => { edge.removeManagedPaths.push('AGENTS.md'); }, 'Migration remove path is also a replacement path: AGENTS.md'],
    ['added', (edge) => { edge.removeManagedPaths.push(edge.addManagedPaths[0]); }, `Migration remove path is also an added path: ${NEXT_ADDED[0]}`],
    ['portable', (edge) => { edge.removeManagedPaths.push('memory/profile.md'); }, 'Migration remove path is not a package-managed path: memory/profile.md'],
    ['duplicate', (edge) => { edge.removeManagedPaths.push(edge.removeManagedPaths[0]); }, `Migration remove path is listed more than once: ${NEXT_REMOVED[0]}`],
  ]) {
    const updater = buildNextUpdater(context, `removal-${name}`, { mutateSpec: mutate });
    const target = copyFixture(context, base, `removal-${name}`);
    const before = targetDigest(target);
    for (const mode of ['plan', 'apply']) {
      const result = update(context, target, mode, {}, { script: updater });
      assert.notEqual(result.exitCode, 0, `${name} ${mode} accepted an invalid removal path.`);
      assert.equal(result.stderr, `${expected}\n`, name);
    }
    assert.equal(targetDigest(target), before);
  }
});

// ---------------------------------------------------------------------------------------------
// Identity rules of an edge that keeps the package identity
// ---------------------------------------------------------------------------------------------

test('An edge that keeps the package identity refuses an identity block and the identity data step', () => {
  for (const [name, mutate, expected] of [
    ['identity-block', (edge) => { edge.identity = { fromPackage: 'kilo-brain', fromVersionMarker: '.beyin-version', toVersionMarker: '.firstbrain-version' }; }, 'Migration identity contract is invalid.'],
    ['identity-step', (edge) => { edge.dataSteps = [...edge.dataSteps, '2026-12-10-firstbrain-identity']; }, 'Migration data step 2026-12-10-firstbrain-identity must be declared once, last, and only on an edge with a predecessor identity block.'],
  ]) {
    const updater = buildNextUpdater(context, `identity-${name}`, { mutateSpec: mutate });
    const target = copyFixture(context, base, `identity-${name}`);
    const before = targetDigest(target);
    for (const mode of ['plan', 'apply']) {
      const result = update(context, target, mode, {}, { script: updater });
      assert.notEqual(result.exitCode, 0, `${name} ${mode} accepted an invalid identity contract.`);
      assert.equal(result.stderr, `${expected}\n`, name);
    }
    assert.equal(targetDigest(target), before, `${name} mutated the target.`);
  }
});

test('A predecessor that carries the pre-1.0 package id or marker name is refused by a same-identity edge', () => {
  const otherPackage = copyFixture(context, base, 'identity-legacy-package');
  const installed = readJson(otherPackage, '.brain/managed/installed-manifest.json');
  installed.package = 'kilo-brain';
  writeJson(otherPackage, '.brain/managed/installed-manifest.json', installed);
  commitAll(otherPackage, 'Fixture manifest with the pre-1.0 package id');
  const refusedPackage = update(context, otherPackage, 'plan');
  assert.notEqual(refusedPackage.exitCode, 0, 'Plan accepted a predecessor manifest with the pre-1.0 package id.');
  assert.equal(refusedPackage.stderr, 'Installed predecessor manifest identity, schema, or version is invalid.\n');

  const legacyMarker = copyFixture(context, base, 'identity-legacy-marker');
  fs.renameSync(path.join(legacyMarker, '.firstbrain-version'), path.join(legacyMarker, '.beyin-version'));
  commitAll(legacyMarker, 'Fixture marker under the pre-1.0 name');
  const refusedMarker = update(context, legacyMarker, 'plan');
  assert.notEqual(refusedMarker.exitCode, 0, 'Plan accepted a predecessor marker under the pre-1.0 name.');
  assert.equal(marker(legacyMarker), CURRENT_VERSION);
});
