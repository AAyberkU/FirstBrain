// The Full updater (scripts/update.mjs) on the generic edge of tests/node/helpers/next-release.mjs:
// rollback resumption after termination, Finalize fault recovery, refusal to overwrite a post-crash
// index or to absorb a substituted commit, and the active owner guard; plus the owner-identity rules.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { getOwnerBeacon, getProcessImageName, processStartedUtc, testOwnerBeaconAlive, testOwnerPidReused } from '../../scripts/lib/package-fast.mjs';
import { getOwnerProcessStartedUtc, getProcessStartTime, getUpdateOwner, renameOverFile, testUpdateOwnerActive } from '../../scripts/lib/package-update.mjs';
import {
  createCurrentBase,
  createNextContext,
  CURRENT_VERSION,
  NEXT_VERSION,
} from './helpers/next-release.mjs';
import {
  copyFixture,
  disposeUpdaterContext,
  fileSha,
  findJournals,
  git,
  lifecycle,
  marker,
  pathExists,
  readJson,
  readText,
  update,
  writeText,
} from './helpers/updater-fixture.mjs';

let context;
let base;
const PENDING = '.brain/runtime/state/package-update-pending.json';

// The generic edge of tests/node/helpers/next-release.mjs: the current release upgraded to a synthetic
// next release (no release archive needed).
before(() => {
  context = createNextContext('firstbrain-updater-recovery-');
  base = createCurrentBase(context);
});

after(() => disposeUpdaterContext(context));

test('Rollback resumes Restoring states after abrupt process termination', () => {
  const migration = readJson(context.release, `migrations/${CURRENT_VERSION}-to-${NEXT_VERSION}/migration.json`);
  // Fault numbering: 1 pending marker, then each replacement. The Restoring boundaries fault after
  // .brain/runtime/VERSION, whose bytes always differ between versions, so rollback must restore (not
  // merely re-journal) that file. The created-file boundary is in updater-synthetic.test.mjs.
  const afterVersionReplace = 2 + migration.replaceManagedPaths.indexOf('.brain/runtime/VERSION');
  assert.ok(afterVersionReplace >= 2, 'The reviewed replacement set must include .brain/runtime/VERSION.');
  for (const boundary of ['restoring-journaled', 'restored-before-journal']) {
    const target = copyFixture(context, base, `upgrade-rollback-${boundary}`);
    const terminated = update(context, target, 'apply', {
      FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(afterVersionReplace),
      FIRSTBRAIN_TEST_TERMINATE_UPDATE_ROLLBACK_AT: boundary,
    });
    assert.notEqual(terminated.exitCode, 0, `Rollback termination fixture did not terminate at ${boundary}.`);
    assert.ok(pathExists(target, PENDING), `Terminated rollback at ${boundary} did not retain the pending marker.`);
    assert.equal(findJournals(context, target)[0].journal.status, 'RollingBack');
    const refused = update(context, target, 'plan');
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /^An incomplete update transaction requires explicit inactive-owner recovery: /u);
    const recovered = update(context, target, 'apply', {}, { recover: true });
    assert.equal(recovered.exitCode, 0, `Restoring-state recovery and re-Apply failed at ${boundary}: ${recovered.output}`);
    assert.match(recovered.stdout, /^Recovered the abandoned update by restoring only journaled destinations: /mu);
    lifecycle(context, target, { modes: ['verify', 'finalize'] });
    assert.equal(marker(target), NEXT_VERSION, `Recovered update did not reach the target marker at ${boundary}.`);
    assert.equal(git(target, ['status', '--porcelain']), '', `Recovered update left a dirty worktree at ${boundary}.`);
  }
});

test(`Finalize faults retain ${CURRENT_VERSION} and resume deterministically`, () => {
  const afterManifest = copyFixture(context, base, 'upgrade-finalize-manifest-fault');
  lifecycle(context, afterManifest, { modes: ['apply', 'verify'] });
  const failedManifest = update(context, afterManifest, 'finalize', { FIRSTBRAIN_TEST_FAIL_UPDATE_FINALIZE_AFTER_MANIFEST: '1' });
  assert.notEqual(failedManifest.exitCode, 0, 'Installed-manifest Finalize fault unexpectedly succeeded.');
  assert.equal(failedManifest.stderr, 'Injected Finalize failure after installed-manifest promotion.\n');
  assert.equal(marker(afterManifest), CURRENT_VERSION, 'Installed-manifest fault changed marker.');
  assert.equal(readJson(afterManifest, '.brain/managed/installed-manifest.json').version, CURRENT_VERSION, 'Installed-manifest fault did not restore the predecessor manifest.');
  assert.equal(findJournals(context, afterManifest)[0].journal.status, 'Verified');
  const retryManifest = update(context, afterManifest, 'finalize');
  assert.equal(retryManifest.exitCode, 0, `Installed-manifest Finalize retry failed: ${retryManifest.output}`);

  const beforeMarker = copyFixture(context, base, 'upgrade-finalize-marker-fault');
  lifecycle(context, beforeMarker, { modes: ['apply', 'verify'] });
  const failedMarker = update(context, beforeMarker, 'finalize', { FIRSTBRAIN_TEST_FAIL_UPDATE_FINALIZE_BEFORE_MARKER: '1' });
  assert.notEqual(failedMarker.exitCode, 0, 'Pre-marker Finalize fault unexpectedly succeeded.');
  assert.equal(failedMarker.stderr, 'Injected Finalize failure before version-marker promotion.\n');
  assert.equal(marker(beforeMarker), CURRENT_VERSION, 'Pre-marker fault changed marker.');
  assert.equal(readText(beforeMarker, '.firstbrain-version'), `${CURRENT_VERSION}\n`, 'Pre-marker fault rewrote the working marker.');
  assert.equal(git(beforeMarker, ['show', 'HEAD:.firstbrain-version']), NEXT_VERSION, 'Pre-marker fault did not retain the recoverable upgrade commit.');
  assert.ok(Object.hasOwn(readJson(beforeMarker, PENDING), 'recreatedUtc'), 'Pre-marker fault did not recreate the pending marker.');
  const retryMarker = update(context, beforeMarker, 'finalize');
  assert.equal(retryMarker.exitCode, 0, `Pre-marker Finalize retry failed: ${retryMarker.output}`);
  assert.equal(marker(beforeMarker), NEXT_VERSION, 'Pre-marker retry did not finalize target.');
});

function terminateAtIndexStaged(name) {
  const target = copyFixture(context, base, name);
  lifecycle(context, target, { modes: ['apply', 'verify'] });
  const terminated = update(context, target, 'finalize', { FIRSTBRAIN_TEST_TERMINATE_UPDATE_FINALIZE_AT: 'index-staged' });
  assert.notEqual(terminated.exitCode, 0, `${name} fixture did not terminate.`);
  return target;
}

test('Finalize recovery refuses post-crash staged index changes', () => {
  const target = terminateAtIndexStaged('finalize-index-tamper');
  writeText(target, 'projects/post-crash-staged.md', '# Post-crash staged work\n');
  git(target, ['add', '--', 'projects/post-crash-staged.md']);
  const reported = git(target, ['rev-parse', '--git-path', 'index']);
  const indexPath = path.isAbsolute(reported) ? reported : path.join(target, reported);
  const indexBefore = fileSha(path.dirname(indexPath), path.basename(indexPath));
  const retry = update(context, target, 'finalize');
  assert.notEqual(retry.exitCode, 0, 'Finalize recovery overwrote a post-crash staged index.');
  assert.equal(retry.stderr, 'Git index is not a recognized updater state; recovery refuses to overwrite it.\n');
  assert.equal(fileSha(path.dirname(indexPath), path.basename(indexPath)), indexBefore, 'Rejected Finalize recovery changed the staged index.');
  assert.ok(git(target, ['diff', '--cached', '--name-only']).split(/\r?\n/u).includes('projects/post-crash-staged.md'), 'Rejected Finalize recovery lost staged user work.');
});

test('Finalize recovery rejects a substituted child commit', () => {
  // A substitute that carries the target marker version but not the journaled tree.
  const target = terminateAtIndexStaged('finalize-commit-substitution');
  writeText(target, 'projects/substituted.md', '# Unrelated substituted content\n');
  writeText(target, '.firstbrain-version', `${NEXT_VERSION}\n`);
  git(target, ['add', '-A']);
  git(target, ['-c', 'user.name=FirstBrain Tests', '-c', 'user.email=firstbrain-tests@localhost', 'commit', '-q', '-m', 'Substitute unrelated upgrade commit']);
  const substituteHead = git(target, ['rev-parse', 'HEAD']);
  writeText(target, '.firstbrain-version', `${CURRENT_VERSION}\n`);
  const retry = update(context, target, 'finalize');
  assert.notEqual(retry.exitCode, 0, 'Finalize recovery accepted an unrelated replacement commit.');
  assert.equal(retry.stderr, 'Finalize recovery found an unexpected Git HEAD.\n');
  assert.equal(git(target, ['rev-parse', 'HEAD']), substituteHead, 'Rejected recovery changed the substituted commit.');
  assert.equal(marker(target), CURRENT_VERSION, 'Rejected recovery changed the predecessor working marker.');
});

test('Recovery refuses an active transaction owner', () => {
  // Owners written by this updater carry a Windows beacon; older journals (the 0.4.x updater) carry
  // only a pid and start time.
  for (const variant of ['node-beacon', 'pid-only']) {
    const target = copyFixture(context, base, `upgrade-active-owner-${variant}`);
    const failed = update(context, target, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: '1' });
    assert.notEqual(failed.exitCode, 0, 'Active-owner fixture fault unexpectedly succeeded.');
    const journals = findJournals(context, target);
    assert.equal(journals.length, 1, 'Active-owner fixture journal was not found.');
    const { file, journal } = journals[0];
    if (process.platform === 'win32') assert.match(String(journal.owner.beacon), /^firstbrain-owner-[a-f0-9]{32}$/u, 'A Node owner record lacks its beacon.');
    // This test process is alive: its pid, start time, and (on Windows) beacon make the owner active.
    journal.status = 'Applying';
    journal.owner = { pid: process.pid, processStartedUtc: getOwnerProcessStartedUtc(), nonce: journal.owner.nonce };
    const beacon = getOwnerBeacon();
    if (variant === 'node-beacon' && beacon !== null) journal.owner.beacon = beacon;
    fs.writeFileSync(file, `${JSON.stringify(journal, null, 2)}\n`);
    const recovery = update(context, target, 'apply', {}, { recover: true });
    assert.notEqual(recovery.exitCode, 0, `Recovery reclaimed a transaction whose owner is active (${variant}).`);
    assert.equal(recovery.stderr, 'The update transaction owner is still active; recovery is forbidden.\n');
    assert.equal(marker(target), CURRENT_VERSION, 'Active-owner rejection changed marker.');
  }
});

test('Owner beacon: alive while its process runs, absent otherwise (Windows)', { skip: process.platform !== 'win32' && 'beacons exist only on Windows' }, () => {
  const beacon = getOwnerBeacon();
  assert.match(beacon, /^firstbrain-owner-[a-f0-9]{32}$/u);
  assert.equal(getOwnerBeacon(), beacon, 'A process has one beacon.');
  assert.equal(testOwnerBeaconAlive(beacon), true);
  assert.equal(testOwnerBeaconAlive(`firstbrain-owner-${'0'.repeat(32)}`), false);
  // A beacon a 0.4.x owner created under the pre-1.0 name is still recognized (not alive here).
  assert.equal(testOwnerBeaconAlive(`kilo-brain-owner-${'0'.repeat(32)}`), false);
  assert.equal(testOwnerBeaconAlive('not-a-beacon'), null);
  assert.equal(testUpdateOwnerActive({ pid: 2147483646, processStartedUtc: '2000-01-01T00:00:00.0000000Z', nonce: 'a', beacon }), true, 'A live beacon outranks the pid rules.');
  assert.equal(testUpdateOwnerActive({ pid: process.ppid, processStartedUtc: processStartedUtc(), nonce: 'a', beacon: `firstbrain-owner-${'0'.repeat(32)}` }), false, 'A missing beacon means the owner is gone even when its pid was reused.');
});

test('Owner identity: a dead pid, this process, or a start time before boot is inactive', () => {
  assert.equal(testUpdateOwnerActive({ pid: process.pid, processStartedUtc: processStartedUtc(), nonce: 'a' }), false, 'This process can only own a journal it never read at startup.');
  assert.equal(testUpdateOwnerActive({ pid: 2147483646, processStartedUtc: processStartedUtc(), nonce: 'a' }), false);
  assert.equal(testUpdateOwnerActive({ pid: process.ppid, processStartedUtc: '2000-01-01T00:00:00.0000000Z', nonce: 'a' }), false, 'A start time before this boot names a reused pid.');
  assert.equal(testUpdateOwnerActive({ pid: 'not-a-pid' }), false);
});

test('Owner identity: a live pid reused by another program is recognized on Windows only', () => {
  const tasklist = (image) => () => ({ exitCode: 0, stdout: `"${image}","4242","Console","1","10,000 K"\r\n` });
  assert.equal(getProcessImageName(4242, tasklist('node.exe'), 'win32'), 'node.exe');
  assert.equal(getProcessImageName(4242, tasklist('node.exe'), 'linux'), null);
  assert.equal(getProcessImageName(4242, () => ({ exitCode: 1, stdout: '' }), 'win32'), null);
  assert.equal(getProcessImageName(4242, () => ({ exitCode: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' }), 'win32'), null);
  assert.equal(testOwnerPidReused(4242, ['node.exe'], tasklist('svchost.exe'), 'win32'), true);
  assert.equal(testOwnerPidReused(4242, ['node.exe'], tasklist('NODE.EXE'), 'win32'), false);
  assert.equal(testOwnerPidReused(4242, ['node.exe'], () => ({ exitCode: 1, stdout: '' }), 'win32'), false, 'An unknown image must never free a lock.');
  if (process.platform === 'win32') {
    assert.equal(getProcessImageName(process.pid)?.toLowerCase(), path.basename(process.execPath).toLowerCase());
  }
});

// Regression (wave-3a review): the owner's recorded start time comes from the source the liveness
// check reads back, so a live owner never looks inactive because Node's own start estimate runs
// late against the whole-second `ps -o lstart` value (macOS) or a slow start (Linux).
test('Owner start time: recorded from the same source the liveness check reads', { skip: process.platform === 'win32' && 'Windows has no start-time source; the beacon decides' }, () => {
  const own = getProcessStartTime(process.pid);
  assert.notEqual(own, null, 'This platform must report a process start time.');
  assert.ok(Math.abs(Date.parse(getOwnerProcessStartedUtc()) - own.time) < 1, 'The recorded start time differs from the value read back.');
  assert.equal(getUpdateOwner().processStartedUtc, getOwnerProcessStartedUtc());
});

test('Owner identity: a live owner in another process is active', async () => {
  const moduleUrl = new URL('../../scripts/lib/package-update.mjs', import.meta.url).href;
  const script = `const m = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify(m.getUpdateOwner()) + '\\n'); process.stdin.resume();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    const line = await new Promise((resolve, reject) => {
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end >= 0) resolve(buffer.slice(0, end));
      });
      child.on('exit', (code) => reject(new Error(`The owner child exited early (${code}).`)));
    });
    const owner = JSON.parse(line);
    assert.equal(owner.pid, child.pid);
    // Many reads, so a one-off tolerance miss cannot hide behind a lucky sample.
    for (let index = 0; index < 20; index += 1) assert.equal(testUpdateOwnerActive(owner), true, 'A live owner was reported inactive.');
    delete owner.beacon;
    assert.equal(testUpdateOwnerActive(owner), true, 'The pid and start-time rules rejected a live owner.');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

// Regression: Windows refuses a rename over a ReadOnly file; the 0.4.x updater replaced such a file,
// and so must the promotion, rollback, and Finalize helper.
test('renameOverFile replaces a read-only destination', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'firstbrain-readonly-')));
  try {
    const destination = path.join(root, 'managed.md');
    const temporary = path.join(root, 'managed.md.tmp');
    fs.writeFileSync(destination, 'old\n');
    fs.chmodSync(destination, 0o444);
    fs.writeFileSync(temporary, 'new\n');
    renameOverFile(temporary, destination);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'new\n');
    assert.equal(fs.existsSync(temporary), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
