// Fast route (DEV overlay) scenarios for scripts/local-update.mjs. They run against an official
// installation of this source (tests/node/helpers/vault-fixture.mjs) and a source copy shaped like a
// built release, in temporary directories only. The scenarios share one fixture and run in order.
//
// The Full updater's reactions to a Fast pending marker or the Fast lock are covered by the updater
// and lifecycle tests; the package doctor is exercised below.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  createArchivedVault,
  createFastSource,
  createFastVault,
  grantGate,
  runLocalUpdate,
  sameSnapshot,
  sha256File,
  snapshot,
} from './helpers/fast-fixture.mjs';
import { archiveSkip } from './helpers/release-archives.mjs';
import { cleanEnv, git, PACKAGE_VERSION, removeDirectory, runDoctor, SOURCE_ROOT, tempDirectory, writeClaudeMock, writeKiloMock, writePluginHealth } from './helpers/vault-fixture.mjs';
import { getPackagePathKey } from '../../scripts/lib/package-common.mjs';

const PREDECESSOR = '0.4.2';
const ADDED_SKILL = '.claude/skills/brain-extra/SKILL.md';
const ADDED_MODULE = '.brain/runtime/lib/fast-extra.mjs';
const REMOVED_COMMAND = '.kilo/command/brain-capture.md';
// Formerly Full-only paths: doctor code, Claude Code settings, a lib/** validator, and a store.
const FULL_ONLY = ['.brain/runtime/doctor/brain-doctor-core.mjs', '.claude/settings.json', '.brain/runtime/lib/validate.mjs', '.brain/runtime/memory-store.mjs'];
const STEP_ID = '2026-10-24-fixture-block';

let scratch;
let source;
let packageDoctor;
let vault;
let local;
let env;
let payload;
let officialPath;
let officialHash;
let markerHash;
let head;
let ledgerPath;
let pendingPath;
let watched;
let officialState;
let removedBytes;
let layer1;
let stepRoot;

const at = (root, relative) => path.join(root, ...relative.split('/'));
const run = (args, extra = {}, script = local, directory = vault) => runLocalUpdate(directory, script, args, { ...env, ...extra });
const doctor = (args = ['--mode', 'verify', '--harness', 'kilo']) => runDoctor(vault, args, env);
const append = (file, text) => writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from(text, 'utf8')]));
const payloadOriginal = (relative) => at(path.join(SOURCE_ROOT, 'release', 'payload'), relative);
const unchanged = (message) => assert.equal(sameSnapshot(officialState, snapshot(vault, watched)), '', message);
const readLedger = () => JSON.parse(readFileSync(ledgerPath, 'utf8'));
const gate = (name = 'full') => grantGate(source, env, name);
const REPARSE = /Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: /u;

/** A directory junction (Windows) or symbolic link (elsewhere) to `target`; null when links are unavailable. */
function linkTo(target, link) {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return link;
  } catch {
    return null;
  }
}

function unlink(link) {
  if (link && lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
}

describe('Fast route (local-update.mjs)', { concurrency: false }, () => {
  before(() => {
    scratch = tempDirectory('firstbrain-fast-');
    const external = path.join(scratch, 'external');
    env = {
      FIRSTBRAIN_TRANSACTION_ROOT: path.join(external, 'transactions'),
      FIRSTBRAIN_BACKUP_ROOT: path.join(external, 'backups'),
      FIRSTBRAIN_TEST_PASS_ROOT: path.join(external, 'test-passes'),
      FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch),
      FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch),
    };
    source = createFastSource(path.join(scratch, 'current-source'));
    // The package doctor runs from the official release the vault was installed from; the Fast source
    // is not a built release and its doctor refuses to run.
    const built = spawnSync(process.execPath, [path.join(SOURCE_ROOT, 'scripts', 'build-release.mjs'), '--output-directory', path.join(scratch, 'official-release')], {
      cwd: SOURCE_ROOT, encoding: 'utf8', windowsHide: true, env: cleanEnv(),
    });
    assert.equal(built.status, 0, `Release build failed: ${built.stdout}${built.stderr}`);
    packageDoctor = path.join(scratch, 'official-release', `firstbrain-${PACKAGE_VERSION}`, 'scripts', 'doctor.mjs');
    vault = createFastVault(path.join(scratch, 'current-vault'));
    local = path.join(source, 'scripts', 'local-update.mjs');
    payload = path.join(source, 'release', 'payload');
    officialPath = at(vault, '.brain/managed/installed-manifest.json');
    officialHash = sha256File(officialPath);
    markerHash = sha256File(at(vault, '.firstbrain-version'));
    head = git(vault, ['rev-parse', 'HEAD']).stdout.trim();
    ledgerPath = at(vault, '.brain/runtime/state/dev-overlay.json');
    pendingPath = at(vault, '.brain/runtime/state/dev-overlay-pending.json');
    const installed = JSON.parse(readFileSync(officialPath, 'utf8'));
    watched = [...installed.files.map((record) => record.path), ADDED_SKILL, ADDED_MODULE, 'memory/profile.md', 'memory/rules.md', '.brain/config.json', '.brain/runtime/state/dev-overlay.json'];
    officialState = snapshot(vault, watched);
    stepRoot = path.join(source, 'data-steps', STEP_ID);
  });

  after(() => removeDirectory(scratch));

  test(`Immutable ${PREDECESSOR} official installation cannot use ${PACKAGE_VERSION} Fast`, { skip: archiveSkip(PREDECESSOR) }, () => {
    const predecessor = createArchivedVault(PREDECESSOR, path.join(scratch, 'predecessor-vault'));
    const manifest = at(predecessor, '.brain/managed/installed-manifest.json');
    const before = sha256File(manifest);
    const result = run(['--mode', 'plan'], {}, local, predecessor);
    assert.ok(result.code !== 0 && /matching this source package/u.test(result.text), `${PREDECESSOR} unexpectedly accepted ${PACKAGE_VERSION} Fast: ${result.text}`);
    assert.equal(sha256File(manifest), before);
    assert.equal(readFileSync(at(predecessor, '.beyin-version'), 'utf8').trim(), PREDECESSOR);
  });

  test('An unchanged source is a Fast no-op', () => {
    for (const mode of ['plan', 'apply']) {
      const result = run(['--mode', mode]);
      assert.ok(result.code === 0 && /NO-OP/u.test(result.text), `Unchanged source was not a no-op for ${mode}: ${result.text}`);
    }
    const rollback = run(['--mode', 'rollback']);
    assert.ok(rollback.code === 0 && /ROLLBACK: NO-OP/u.test(rollback.text), `Rollback without an overlay was not a no-op: ${rollback.text}`);
    unchanged('A no-op changed the target.');
  });

  test('Plan is read-only and lists added, changed, and removed paths with activation', () => {
    // Layer 1: formerly Full-only paths, a brand-new skill and lib module, and a removed Kilo command.
    for (const relative of FULL_ONLY) append(at(payload, relative), relative.endsWith('.json') ? '\n' : '\n// DEV fixture layer 1\n');
    mkdirSync(path.dirname(at(payload, ADDED_SKILL)), { recursive: true });
    writeFileSync(at(payload, ADDED_SKILL), '---\nname: brain-extra\ndescription: DEV fixture skill.\n---\n');
    writeFileSync(at(payload, ADDED_MODULE), 'export const fastExtra = true;\n');
    removedBytes = readFileSync(at(payload, REMOVED_COMMAND));
    rmSync(at(payload, REMOVED_COMMAND));

    const result = run(['--mode', 'plan']);
    assert.ok(result.code === 0 && /PLAN: PASS \(read-only; 2 added, 4 changed, 1 removed/u.test(result.text), `Plan failed or miscounted: ${result.text}`);
    for (const relative of FULL_ONLY) {
      assert.ok(result.text.includes(`~ ${relative}: ${officialState.get(relative)} -> ${sha256File(at(payload, relative))}`), `Plan omitted ${relative}: ${result.text}`);
    }
    assert.ok(result.text.includes(`+ ${ADDED_SKILL}: (absent) -> `) && result.text.includes(`+ ${ADDED_MODULE}: (absent) -> `), `Plan omitted added paths: ${result.text}`);
    assert.ok(result.text.includes(`- ${REMOVED_COMMAND}: ${officialState.get(REMOVED_COMMAND)} -> (absent)`), `Plan omitted the removed path: ${result.text}`);
    assert.match(result.text, /Test gate: NOT SATISFIED/u);
    for (const pattern of [/settings\.json \(hooks and permissions\)/u, /new Claude Code session/u, /restart Kilo/u, /next hook invocation/u, /Doctor: changed doctor code/u]) assert.match(result.text, pattern);
    unchanged('Plan mutated the target.');
  });

  test('Fast Plan follows the Brain-root backup remote policy', () => {
    const configPath = at(vault, '.brain/config.json');
    const configBytes = readFileSync(configPath);
    const bareRoot = tempDirectory('firstbrain-fast-backup-');
    const bare = path.join(bareRoot, 'vault.git');
    git(bareRoot, ['init', '-q', '--bare', bare]);
    try {
      git(vault, ['remote', 'add', 'backup', bare]);
      const forbidden = run(['--mode', 'plan']);
      assert.ok(forbidden.code !== 0 && /Git remotes are forbidden: backup/u.test(forbidden.text), `Plan accepted a remote while git.backup is absent: ${forbidden.text}`);
      const config = JSON.parse(configBytes.toString('utf8'));
      config.git.backup = { enabled: true, remote: 'backup', url: bare, pushAfterCheckpoint: true };
      writeFileSync(configPath, JSON.stringify(config, null, 2));
      const allowed = run(['--mode', 'plan']);
      assert.ok(allowed.code === 0 && /PLAN: PASS/u.test(allowed.text), `Plan rejected the configured backup remote: ${allowed.text}`);
      git(vault, ['remote', 'add', 'origin', 'https://example.invalid/extra.git']);
      const extra = run(['--mode', 'plan']);
      assert.ok(extra.code !== 0 && /other than the configured backup remote/u.test(extra.text), `Plan accepted a second remote: ${extra.text}`);
    } finally {
      for (const name of git(vault, ['remote']).stdout.split(/\r?\n/u).filter(Boolean)) git(vault, ['remote', 'remove', name]);
      writeFileSync(configPath, configBytes);
      removeDirectory(bareRoot);
    }
    unchanged('The backup policy case changed the target.');
  });

  test('Apply refuses without a test pass for the exact source tree', () => {
    const result = run(['--mode', 'apply']);
    assert.ok(result.code !== 0 && /Test gate: no tests\/run-all\.mjs pass/u.test(result.text), `Apply ignored the missing test pass: ${result.text}`);
    gate();
    const plan = run(['--mode', 'plan']);
    assert.ok(plan.code === 0 && /Test gate: PASS/u.test(plan.text), `Plan did not report the satisfied gate: ${plan.text}`);
    const release = path.join(source, 'docs', 'RELEASE.md');
    append(release, '\nUntested edit.\n');
    try {
      const stale = run(['--mode', 'apply']);
      assert.ok(stale.code !== 0 && /different source tree/u.test(stale.text), `Apply accepted a pass recorded for another tree: ${stale.text}`);
    } finally {
      copyFileSync(path.join(SOURCE_ROOT, 'docs', 'RELEASE.md'), release);
    }
    unchanged('Refused Apply mutated the target.');
  });

  test('Conflicting live managed bytes refuse Apply before mutation', () => {
    const tracked = at(vault, '.brain/runtime/git-checkpoint.mjs');
    append(tracked, '\n// live conflict\n');
    try {
      const conflictHash = sha256File(tracked);
      const result = run(['--mode', 'apply']);
      assert.ok(result.code !== 0 && /baseline conflict/u.test(result.text), `Conflict not refused: ${result.text}`);
      assert.equal(sha256File(tracked), conflictHash, 'Conflict changed existing bytes.');
    } finally {
      copyFileSync(payloadOriginal('.brain/runtime/git-checkpoint.mjs'), tracked);
    }
    const collision = at(vault, ADDED_MODULE);
    writeFileSync(collision, 'user file');
    try {
      const result = run(['--mode', 'plan']);
      assert.ok(result.code !== 0 && /refuses to overwrite an unmanaged file/u.test(result.text), `Fast would overwrite an unmanaged file: ${result.text}`);
    } finally {
      rmSync(collision);
    }
  });

  test('Started through a junction or symbolic link, the script refuses instead of exiting silently', (t) => {
    const link = linkTo(source, path.join(scratch, 'source-link'));
    if (link === null) { t.skip('directory links are unavailable here'); return; }
    try {
      const script = path.join(link, 'scripts', 'local-update.mjs');
      for (const args of [['--mode', 'plan'], ['--mode', 'apply'], ['--mode', 'rollback', '--all'], ['--mode', 'verify']]) {
        const result = run(args, {}, script);
        assert.ok(result.code === 1 && REPARSE.test(result.text) && result.text.includes(link), `${args.join(' ')} through a link did not refuse: ${result.code} ${result.text}`);
      }
      const invalid = run(['--mode', 'bogus'], {}, script);
      assert.ok(invalid.code === 1 && /^Invalid --mode value 'bogus'/u.test(invalid.text), `An invalid mode through a link was not refused: ${invalid.code} ${invalid.text}`);
      const repeated = run(['--mode', 'plan', '--mode', 'apply']);
      assert.ok(repeated.code === 1 && /--mode is specified more than once/u.test(repeated.text), `A repeated --mode was accepted: ${repeated.text}`);
    } finally {
      unlink(link);
    }
    unchanged('A refused run through a link changed the target.');
  });

  test('Concurrent mutation and pending Full updates are refused', () => {
    // The Node replacement of the named mutex: <transactions>/<pathKey>/update.lock owned by a live process.
    const lock = path.join(env.FIRSTBRAIN_TRANSACTION_ROOT, getPackagePathKey(vault), 'update.lock');
    mkdirSync(lock, { recursive: true });
    const owner = { schemaVersion: 1, pid: process.pid, nonce: 'b'.repeat(32), processStartedAt: new Date().toISOString(), acquiredAt: new Date().toISOString() };
    writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify(owner)}\n`);
    try {
      for (const mode of ['apply', 'rollback']) {
        const result = run(['--mode', mode]);
        assert.ok(result.code !== 0 && /concurrent mutation is forbidden/u.test(result.text) && result.text.includes(`Target lock: ${lock} `), `Concurrent ${mode} was not refused: ${result.text}`);
      }
      // A lock whose owner process is gone is reclaimed and released again.
      writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify({ ...owner, pid: 999999 })}\n`);
      const reclaimed = run(['--mode', 'rollback']);
      assert.ok(reclaimed.code === 0 && /ROLLBACK: NO-OP/u.test(reclaimed.text), `A dead owner's lock was not reclaimed: ${reclaimed.text}`);
      assert.equal(existsSync(lock), false, 'The reclaimed target lock was not released.');
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
    const fullPending = at(vault, '.brain/runtime/state/package-update-pending.json');
    writeFileSync(fullPending, '{}');
    try {
      for (const mode of ['plan', 'apply', 'rollback']) {
        const result = run(['--mode', mode]);
        assert.ok(result.code !== 0 && /Full update is pending/u.test(result.text), `Fast ${mode} ignored Full pending state: ${result.text}`);
      }
    } finally {
      rmSync(fullPending);
    }
    unchanged('Refused mutation changed the target.');
  });

  test('An injected Apply failure restores the exact prior bytes', () => {
    const result = run(['--mode', 'apply'], { FIRSTBRAIN_TEST_FAIL_DEV_AFTER: '6' });
    assert.ok(result.code !== 0 && /Injected/u.test(result.text), `Partial failure not injected: ${result.text}`);
    assert.equal(existsSync(pendingPath), false, 'Handled failure left the pending marker.');
    unchanged('Partial failure was not rolled back exactly.');
    assert.equal(existsSync(at(vault, '.claude/skills/brain-extra')), false, 'Rollback left a created directory.');
  });

  test('A crash mid-Apply leaves a pending marker that blocks everything until Rollback recovers it', () => {
    const result = run(['--mode', 'apply'], { FIRSTBRAIN_TEST_TERMINATE_DEV_AFTER: '7' });
    assert.ok(result.code !== 0 && existsSync(pendingPath), `Terminated Apply did not leave pending recovery evidence: ${result.text}`);
    const verify = doctor(['--mode', 'verify']);
    assert.ok(verify.exitCode !== 0 && /DEV overlay pending transaction/u.test(verify.output), `Doctor did not identify the interrupted transaction: ${verify.output}`);
    for (const mode of ['plan', 'apply', 'verify']) {
      const refused = run(['--mode', mode]);
      assert.ok(refused.code !== 0 && /pending or was interrupted/u.test(refused.text), `Fast ${mode} accepted an interrupted transaction: ${refused.text}`);
    }
    // A crash during recovery is itself recoverable.
    const crashed = run(['--mode', 'rollback'], { FIRSTBRAIN_TEST_TERMINATE_DEV_ROLLBACK_AFTER: '1' });
    assert.ok(crashed.code !== 0 && existsSync(pendingPath), `Terminated Rollback did not keep pending evidence: ${crashed.text}`);
    const rollback = run(['--mode', 'rollback']);
    assert.ok(rollback.code === 0 && /ROLLBACK: PASS/u.test(rollback.text), `Crash recovery failed: ${rollback.text}`);
    unchanged('Crash recovery did not restore exact bytes.');
    assert.equal(existsSync(pendingPath), false);
  });

  test('A crash during post-Apply verification stays recoverable, and an unreadable pending marker fails closed', () => {
    const result = run(['--mode', 'apply'], { FIRSTBRAIN_TEST_TERMINATE_DEV_AFTER: '9' });
    assert.ok(result.code !== 0 && existsSync(pendingPath) && existsSync(ledgerPath), `A crash before verification did not keep the pending marker: ${result.text}`);
    assert.equal(JSON.parse(readFileSync(pendingPath, 'utf8')).operation, 'verify');
    const verify = doctor(['--mode', 'verify']);
    assert.ok(verify.exitCode !== 0 && /DEV overlay pending transaction/u.test(verify.output), 'Doctor Verify accepted a layer that was never verified.');
    const pendingBytes = readFileSync(pendingPath);
    writeFileSync(pendingPath, 'not json');
    try {
      const refused = run(['--mode', 'rollback']);
      assert.ok(refused.code !== 0 && /pending marker is unreadable/u.test(refused.text), `Rollback guessed a journal for an unreadable pending marker: ${refused.text}`);
    } finally {
      writeFileSync(pendingPath, pendingBytes);
    }
    const rollback = run(['--mode', 'rollback']);
    assert.equal(rollback.code, 0, `Rollback of an unverified layer failed: ${rollback.text}`);
    unchanged('Recovery of an unverified layer was not exact.');
    assert.equal(existsSync(pendingPath), false);
  });

  test('Apply waits for Brain automation runtime locks, refuses while one is held, and reclaims a dead owner', () => {
    const lockRoot = at(vault, '.brain/runtime/state/locks');
    mkdirSync(lockRoot, { recursive: true });
    const name = createSha('validated-memory');
    const lock = path.join(lockRoot, `${name}.lock`);
    mkdirSync(lock);
    const owner = { schemaVersion: 1, key: 'validated-memory', pid: process.pid, nonce: 'a'.repeat(32), processStartedAt: new Date().toISOString(), acquiredAt: new Date().toISOString(), leaseMs: 30000 };
    writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner, null, 4));
    const timeout = { FIRSTBRAIN_TEST_RUNTIME_LOCK_TIMEOUT: '2' };
    const refused = run(['--mode', 'apply'], timeout);
    assert.ok(refused.code !== 0 && /holds the runtime lock 'validated-memory'/u.test(refused.text), `Apply ignored a live runtime lock: ${refused.text}`);
    unchanged('Apply mutated the target while a runtime lock was held.');
    assert.deepEqual(readdirSync(lockRoot).filter((entry) => entry !== `${name}.lock`), [], 'A refused Apply left runtime locks behind.');
    // A lock whose owner process is gone is reclaimed exactly like the runtime does.
    writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ ...owner, pid: 999999 }, null, 4));
    const apply = run(['--mode', 'apply'], timeout);
    assert.equal(apply.code, 0, `Apply did not reclaim a dead-owner lock: ${apply.text}`);
    assert.deepEqual(readdirSync(lockRoot), [], 'Apply did not release every runtime lock.');
    const rollback = run(['--mode', 'rollback'], timeout);
    assert.ok(rollback.code === 0 && readdirSync(lockRoot).length === 0, `Rollback did not release its runtime locks: ${rollback.text}`);
    unchanged('Lock scenario rollback was not exact.');
  });

  test('Apply overlays doctor, settings, lib, store, new and removed paths; official metadata and Git stay unchanged', () => {
    const preIndex = sha256File(at(vault, '.git/index'));
    const apply = run(['--mode', 'apply']);
    assert.ok(apply.code === 0 && /APPLY: PASS/u.test(apply.text) && /newly applied Doctor verified/u.test(apply.text), `Apply failed: ${apply.text}`);
    assert.match(apply.text, /Self-contained rollback/u);
    for (const relative of [...FULL_ONLY, ADDED_SKILL, ADDED_MODULE]) assert.equal(sha256File(at(vault, relative)), sha256File(at(payload, relative)), `Apply did not install ${relative}`);
    assert.equal(existsSync(at(vault, REMOVED_COMMAND)), false, 'Apply did not remove the dropped command.');
    assert.equal(sha256File(officialPath), officialHash, 'Official manifest changed.');
    assert.equal(sha256File(at(vault, '.firstbrain-version')), markerHash, 'Official marker changed.');
    assert.equal(git(vault, ['rev-parse', 'HEAD']).stdout.trim(), head, 'Fast changed Git HEAD.');
    assert.equal(sha256File(at(vault, '.git/index')), preIndex, 'Fast changed the Git index.');
    const ledger = readLedger();
    assert.ok(ledger.schemaVersion === 2 && ledger.layer === 1 && ledger.previousRevisionSha256 === '' && ledger.files.length === 7, `Unexpected layer 1 ledger: ${readFileSync(ledgerPath, 'utf8')}`);
    assert.deepEqual(ledger.testGate, { gate: 'full', override: 'none' });
    assert.equal(ledger.files.filter((entry) => entry.path === REMOVED_COMMAND && entry.targetSha256 === null).length, 1);
    assert.equal(ledger.files.filter((entry) => entry.path === ADDED_SKILL && entry.baseSha256 === null).length, 1);
    const verify = run(['--mode', 'verify']);
    assert.ok(verify.code === 0 && new RegExp(`Installed: ${PACKAGE_VERSION.replaceAll('.', '\\.')} \\+ DEV overlay [a-f0-9]{8} \\(layer 1`, 'u').test(verify.text) && /matches the installed state/u.test(verify.text), `Verify failed: ${verify.text}`);
    layer1 = { state: snapshot(vault, watched), ledgerHash: sha256File(ledgerPath), revision: ledger.revisionSha256 };
  });

  test('Installed (and package) doctors accept the ledger-bound bytes and reject tamper', () => {
    writePluginHealth(vault, { updatedAt: new Date(Date.now() + 1000).toISOString() });
    const doctors = () => [doctor(), runPackageDoctor(packageDoctor)];
    for (const result of doctors()) assert.ok(result.exitCode === 0 && /VERDICT: HEALTHY/u.test(result.output), `Doctor rejected a valid overlay: ${result.output}`);
    assert.match(doctor().output, new RegExp(`Installed version: ${PACKAGE_VERSION.replaceAll('.', '\\.')} \\+ DEV overlay [a-f0-9]{8} \\(layer 1, source commit`, 'u'));
    const settings = at(vault, '.claude/settings.json');
    const settingsBytes = readFileSync(settings);
    try {
      append(settings, '\n');
      for (const result of doctors()) assert.notEqual(result.exitCode, 0, `Doctor accepted unrecorded settings tamper: ${result.output}`);
    } finally {
      writeFileSync(settings, settingsBytes);
    }
    const reappeared = at(vault, REMOVED_COMMAND);
    writeFileSync(reappeared, removedBytes);
    try {
      const result = doctor();
      assert.ok(result.exitCode !== 0 && /removed path present/u.test(result.output), `Doctor accepted a reappeared removed path: ${result.output}`);
    } finally {
      rmSync(reappeared);
    }
    const ledgerBytes = readFileSync(ledgerPath);
    try {
      const forged = readLedger();
      forged.baseManifestSha256 = 'a'.repeat(64);
      writeFileSync(ledgerPath, `${JSON.stringify(forged, null, 4)}\n`);
      for (const result of doctors()) assert.notEqual(result.exitCode, 0, 'Doctor accepted a forged official base digest.');
      rmSync(ledgerPath);
      assert.notEqual(doctor().exitCode, 0, 'Doctor accepted overlaid bytes without a ledger.');
    } finally {
      writeFileSync(ledgerPath, ledgerBytes);
    }
  });

  test('A second Fast stacks on the active overlay with a data step', () => {
    // Layer 2: AGENTS.md changes, validate.mjs returns to its official bytes, and a data step adds a
    // generated block to existing memory Markdown.
    append(at(payload, 'AGENTS.md'), '\nDEV layer 2 instruction.\n');
    copyFileSync(payloadOriginal('.brain/runtime/lib/validate.mjs'), at(payload, '.brain/runtime/lib/validate.mjs'));
    mkdirSync(stepRoot, { recursive: true });
    const block = { begin: '<!-- firstbrain:fixture:start -->', end: '<!-- firstbrain:fixture:end -->', content: 'Fixture line one.\nFixture line two.', placement: 'end' };
    const step = {
      schemaVersion: 1, package: 'firstbrain', id: STEP_ID, description: 'Fixture: add a generated block to memory Markdown.',
      writes: ['memory/p*.md', 'memory/rules.md', '.brain/config.json'],
      operations: [
        { op: 'markdown-ensure-block', glob: 'memory/p*.md', ...block },
        { op: 'markdown-ensure-block', glob: 'memory/rules.md', ...block },
        { op: 'json-add-property', path: '.brain/config.json', pointer: ['automation', 'enabled'], value: false },
      ],
    };
    writeFileSync(path.join(stepRoot, 'step.json'), `${JSON.stringify(step, null, 2)}\n`);
    writeFileSync(path.join(source, 'data-steps', 'index.json'), `{\n  "schemaVersion": 1,\n  "package": "firstbrain",\n  "steps": ["${STEP_ID}"]\n}\n`);
    const memoryFiles = ['memory/profile.md', 'memory/rules.md'];
    for (const relative of memoryFiles) assert.ok(existsSync(at(vault, relative)), `Fixture vault lacks ${relative}.`);
    assert.deepEqual(readdirSync(at(vault, 'memory')).filter((name) => /^p.*\.md$/iu.test(name)), ['profile.md'], 'The fixture glob memory/p*.md must match exactly profile.md.');
    const plan = run(['--mode', 'plan']);
    assert.ok(plan.code === 0 && /PLAN: PASS \(read-only; 0 added, 2 changed, 0 removed managed path\(s\); /u.test(plan.text) && /\* 2026-10-24-fixture-block/u.test(plan.text), `Layer 2 Plan failed: ${plan.text}`);
    assert.ok(/layer 2;/u.test(plan.text) && plan.text.includes('~ memory/profile.md:'), `Layer 2 Plan did not list the stacked layer and data files: ${plan.text}`);
    gate();
    const apply = run(['--mode', 'apply']);
    assert.equal(apply.code, 0, `Layer 2 Apply failed: ${apply.text}`);
    const ledger = readLedger();
    assert.ok(ledger.layer === 2 && ledger.previousRevisionSha256 === layer1.revision && ledger.dataSteps.length === 1
      && ledger.files.filter((entry) => entry.path === '.brain/runtime/lib/validate.mjs').length === 0, `Unexpected layer 2 ledger: ${readFileSync(ledgerPath, 'utf8')}`);
    assert.equal(sha256File(at(vault, '.brain/runtime/lib/validate.mjs')), officialState.get('.brain/runtime/lib/validate.mjs'), 'Layer 2 did not restore the official validate.mjs bytes.');
    for (const relative of memoryFiles) {
      const text = readFileSync(at(vault, relative), 'utf8');
      assert.ok(text.includes('<!-- firstbrain:fixture:start -->') && text.includes('Fixture line two.'), `Data step did not update ${relative}`);
    }
    assert.equal(sha256File(at(vault, '.brain/config.json')), officialState.get('.brain/config.json'), 'json-add-property overwrote an existing configuration value.');
    const again = run(['--mode', 'plan']);
    assert.ok(again.code === 0 && /NO-OP/u.test(again.text), `A recorded data step was not idempotent: ${again.text}`);
    const stepPath = path.join(stepRoot, 'step.json');
    const stepBytes = readFileSync(stepPath);
    try {
      append(stepPath, '\n');
      const edited = run(['--mode', 'plan']);
      assert.ok(edited.code !== 0 && /changed after it was applied/u.test(edited.text), `An edited applied step was accepted: ${edited.text}`);
    } finally {
      writeFileSync(stepPath, stepBytes);
    }
  });

  test('Rollback returns to the previous layer and keeps a data-step file edited after Apply', () => {
    const profile = at(vault, 'memory/profile.md');
    append(profile, '\nUser edit after the Fast data step.\n');
    const edited = sha256File(profile);
    const rollback = run(['--mode', 'rollback']);
    assert.ok(rollback.code === 0 && /ROLLBACK: PASS \(1 layer/u.test(rollback.text) && /layer 1/u.test(rollback.text), `Layer 2 rollback failed: ${rollback.text}`);
    assert.match(rollback.text, /WARNING: data-step file memory\/profile\.md \(edited after Apply, kept; pre-step bytes: /u);
    assert.equal(sha256File(profile), edited, 'Rollback overwrote a data-step file edited after Apply.');
    assert.equal(existsSync(pendingPath), false, 'Rollback with a kept data file left a pending marker.');
    // Every other path, including the untouched data-step file and the ledger, is exactly layer 1.
    const restored = snapshot(vault, watched);
    restored.set('memory/profile.md', layer1.state.get('memory/profile.md'));
    assert.equal(sameSnapshot(layer1.state, restored), '', 'Rollback did not restore layer 1 exactly.');
    assert.equal(sha256File(ledgerPath), layer1.ledgerHash);
    copyFileSync(payloadOriginal('memory/profile.md'), profile);
    assert.equal(sha256File(profile), layer1.state.get('memory/profile.md'));
  });

  test('Rollback works from the frozen tools copy even when doctor code is broken', () => {
    const journals = [];
    for (const key of readdirSync(env.FIRSTBRAIN_TRANSACTION_ROOT)) {
      const directory = path.join(env.FIRSTBRAIN_TRANSACTION_ROOT, key, 'dev-overlay');
      if (!existsSync(directory)) continue;
      for (const name of readdirSync(directory)) journals.push(JSON.parse(readFileSync(path.join(directory, name), 'utf8')));
    }
    const layer = journals.filter((journal) => journal.status === 'Complete' && journal.revisionSha256 === layer1.revision);
    assert.equal(layer.length, 1, 'Layer 1 journal was not found.');
    const frozen = path.join(layer[0].toolsRoot, 'scripts', 'local-update.mjs');
    assert.ok(existsSync(frozen), 'Frozen rollback tools are missing.');
    // Break the source checkout's doctor modules: Rollback must not load them.
    const broken = ['brain-doctor-core.mjs', 'brain-common.mjs', 'dev-overlay.mjs'].map((name) => at(payload, `.brain/runtime/doctor/${name}`));
    const saved = broken.map((file) => readFileSync(file));
    for (const file of broken) writeFileSync(file, "throw new Error('broken source Doctor');\n");
    try {
      // The frozen copy started through a link is refused like the source checkout, never skipped silently.
      const toolsLink = linkTo(layer[0].toolsRoot, path.join(scratch, 'tools-link'));
      if (toolsLink !== null) {
        const before = snapshot(vault, watched);
        try {
          const linked = run(['--mode', 'rollback', '--all'], {}, path.join(toolsLink, 'scripts', 'local-update.mjs'));
          assert.ok(linked.code === 1 && REPARSE.test(linked.text), `Frozen rollback through a link did not refuse: ${linked.code} ${linked.text}`);
        } finally {
          unlink(toolsLink);
        }
        assert.equal(sameSnapshot(before, snapshot(vault, watched)), '', 'A refused frozen rollback through a link changed the target.');
      }
      const rollback = run(['--mode', 'rollback', '--all'], {}, frozen);
      assert.ok(rollback.code === 0 && /ROLLBACK: PASS/u.test(rollback.text) && /official release bytes/u.test(rollback.text), `Frozen rollback failed: ${rollback.text}`);
    } finally {
      broken.forEach((file, index) => writeFileSync(file, saved[index]));
    }
    unchanged('Rollback did not restore the official bytes exactly.');
    assert.ok(!existsSync(at(vault, '.claude/skills/brain-extra')) && statSync(at(vault, REMOVED_COMMAND)).isFile(), 'Rollback did not remove the added directory or restore the removed command.');
    assert.equal(sha256File(officialPath), officialHash);
    assert.equal(git(vault, ['rev-parse', 'HEAD']).stdout.trim(), head);
  });

  test('Rollback --all returns from two stacked layers to the official bytes', () => {
    gate();
    const first = run(['--mode', 'apply']);
    assert.equal(first.code, 0, `Re-apply failed: ${first.text}`);
    append(at(payload, 'CLAUDE.md'), '\nDEV layer 3.\n');
    gate();
    const second = run(['--mode', 'apply']);
    assert.ok(second.code === 0 && /layer 2/u.test(second.text), `Stacked re-apply failed: ${second.text}`);
    const all = run(['--mode', 'rollback', '--all']);
    assert.ok(all.code === 0 && /ROLLBACK: PASS \(2 layer/u.test(all.text), `Rollback --all failed: ${all.text}`);
    unchanged('Rollback --all did not restore the official bytes exactly.');
  });

  test('Data steps fail closed on contract violations and forbidden paths', () => {
    // Reset the source to the official release before the remaining focused scenarios.
    for (const relative of [...FULL_ONLY, 'AGENTS.md', 'CLAUDE.md']) copyFileSync(payloadOriginal(relative), at(payload, relative));
    for (const relative of [ADDED_SKILL, ADDED_MODULE]) rmSync(at(payload, relative));
    rmSync(path.dirname(at(payload, ADDED_SKILL)), { recursive: true });
    writeFileSync(at(payload, REMOVED_COMMAND), removedBytes);
    rmSync(stepRoot, { recursive: true });
    copyFileSync(path.join(SOURCE_ROOT, 'data-steps', 'index.json'), path.join(source, 'data-steps', 'index.json'));

    const badStep = path.join(source, 'data-steps', '2026-10-24-bad-config');
    mkdirSync(badStep, { recursive: true });
    writeFileSync(path.join(source, 'data-steps', 'index.json'), '{\n  "schemaVersion": 1,\n  "package": "firstbrain",\n  "steps": ["2026-10-24-bad-config"]\n}\n');
    const step = { schemaVersion: 1, package: 'firstbrain', id: '2026-10-24-bad-config', description: 'Fixture: a key the contract rejects.', writes: ['.brain/config.json'],
      operations: [{ op: 'json-add-property', path: '.brain/config.json', pointer: ['harnesses', 'claudeCode', 'unsupported'], value: 1 }] };
    const attempt = (writes, operations, pattern, message) => {
      writeFileSync(path.join(badStep, 'step.json'), `${JSON.stringify({ ...step, writes, operations }, null, 2)}\n`);
      const result = run(['--mode', 'plan']);
      assert.ok(result.code !== 0 && pattern.test(result.text), `${message}: ${result.text}`);
    };
    const block = (glob) => ({ op: 'markdown-ensure-block', glob, begin: '<!-- a -->', end: '<!-- b -->', content: 'x', placement: 'end' });
    try {
      attempt(step.writes, step.operations, /configuration contract rejects the vault configuration after data steps/u, 'A contract-violating config step was accepted');
      attempt(['AGENTS.md'], [block('AGENTS.md')], /forbidden or unsafe write path/u, 'A data step writing a managed path was accepted');
      attempt(['memory/processed-daily.json'], [{ op: 'json-add-property', path: 'memory/processed-daily.json', pointer: ['extra'], value: 1 }], /forbidden or unsafe write path/u, 'A data step writing the processed-daily ledger was accepted');
      attempt(['memory/*.md'], [block('memory/*.md')], /matched a forbidden path: memory\/(recent-sessions|threads)\.md/u, 'A glob reaching generated continuity files was accepted');
      attempt(['memory/recent-sessions.md'], [block('memory/recent-sessions.md')], /forbidden or unsafe write path/u, 'A generic step naming the recent-sessions file was accepted');
      attempt(['memory/*.md'], [block('projects/*.md')], /not declared in writes/u, 'An undeclared write target was accepted');
    } finally {
      rmSync(badStep, { recursive: true, force: true });
      copyFileSync(path.join(SOURCE_ROOT, 'data-steps', 'index.json'), path.join(source, 'data-steps', 'index.json'));
    }
    unchanged('Refused data steps changed the target.');
  });

  test('The recent-sessions data step creates the file, retires a generated last-session.md, is idempotent, and rolls back exactly', () => {
    const recentPath = at(vault, 'memory/recent-sessions.md');
    const legacyPath = at(vault, 'memory/last-session.md');
    const dailyPath = at(vault, 'memory/daily/2026-10-20.md');
    const continuity = ['memory/recent-sessions.md', 'memory/last-session.md', 'memory/daily/2026-10-20.md'];
    assert.ok(existsSync(recentPath) && !existsSync(legacyPath), 'A fresh install must ship recent-sessions.md and no last-session.md.');
    const officialRecent = readFileSync(recentPath);
    const dash = '—';
    const digest = 'a'.repeat(64);
    const eventId = `claude:${'b'.repeat(64)}:${'c'.repeat(64)}`;
    const entry = [
      `# Validated Session Summaries ${dash} 2026-10-20`, '',
      `<!-- kilo-brain:summary-entry:begin eventId=${eventId} sourceDigest=${digest} -->`,
      '## Fixture session title', '', `- Event ID: \`${eventId}\``, `- Source digest: \`${digest}\``, '- Tags: none', '',
      'The fixture session did durable work. A second sentence follows.', '',
      '### Explicit facts', '', '- A fixture fact.', '', '### Decisions', '', '- None recorded', '', '### Projects', '', '- None recorded', '',
      '### People', '', '- None recorded', '', '### Thread updates', '', `- \`fixture-thread\` ${dash} open: Finish the fixture.`,
      `<!-- kilo-brain:summary-entry:end eventId=${eventId} sourceDigest=${digest} -->`, ''].join('\n');
    // An existing vault as the pre-1.0 runtime left it: no recent sessions, a generated last-session.md, and
    // kilo-brain markers (the identity step renames the daily file's markers in the same Fast Apply).
    rmSync(recentPath);
    writeFileSync(legacyPath, '# Last Session\n\n<!-- kilo-brain:generated-continuity:start -->\nOld boundary.\n<!-- kilo-brain:generated-continuity:end -->\n');
    mkdirSync(path.dirname(dailyPath), { recursive: true });
    writeFileSync(dailyPath, entry);
    try {
      const before = snapshot(vault, continuity);
      const plan = run(['--mode', 'plan']);
      assert.ok(plan.code === 0 && /\* 2026-10-25-recent-sessions/u.test(plan.text) && /~ memory\/recent-sessions\.md: \(absent\) -> [a-f0-9]{64}/u.test(plan.text)
        && /~ memory\/last-session\.md: [a-f0-9]{64} -> \(absent\)/u.test(plan.text), `Plan did not list the recent-sessions data step: ${plan.text}`);
      // The identity step renames the pre-1.0 markers of the daily file in the same Apply.
      assert.match(plan.text, /\* 2026-12-10-firstbrain-identity\n\s+~ memory\/daily\/2026-10-20\.md: [a-f0-9]{64} -> [a-f0-9]{64}\n/u);
      assert.equal(sameSnapshot(before, snapshot(vault, continuity)), '', 'Plan changed continuity files.');
      gate();
      const apply = run(['--mode', 'apply']);
      assert.equal(apply.code, 0, `Recent-sessions data step Apply failed: ${apply.text}`);
      assert.equal(existsSync(legacyPath), false, 'Apply kept a generated last-session.md.');
      const recent = readFileSync(recentPath, 'utf8');
      assert.ok(recent.startsWith('# Recent Sessions') && /- 2026-10-20 \S claude \S Fixture session title \S \[\[memory\/daily\/2026-10-20\|daily\]\]/u.test(recent)
        && /\n {2}The fixture session did durable work\.\n {2}Threads: `fixture-thread`\n/u.test(recent), `Apply rendered unexpected recent sessions: ${recent}`);
      assert.equal(readLedger().dataSteps.filter((item) => item.id === '2026-10-25-recent-sessions').length, 1);
      assert.equal(readLedger().dataSteps.filter((item) => item.id === '2026-12-10-firstbrain-identity').length, 1);
      assert.equal(readFileSync(dailyPath, 'utf8'), entry.replaceAll('<!-- kilo-brain:summary-entry:', '<!-- firstbrain:summary-entry:'), 'The identity step changed more than the marker family.');
      const again = run(['--mode', 'plan']);
      assert.ok(again.code === 0 && /NO-OP/u.test(again.text), `The applied recent-sessions step was not idempotent: ${again.text}`);
      const rollback = run(['--mode', 'rollback']);
      assert.equal(rollback.code, 0, `Recent-sessions rollback failed: ${rollback.text}`);
      assert.equal(sameSnapshot(before, snapshot(vault, continuity)), '', 'Rollback did not restore the continuity files exactly.');
      assert.equal(existsSync(ledgerPath), false);
      // A last-session.md without the generated block is user text: kept and reported, never deleted.
      // (The rolled-back daily file holds pre-1.0 markers again, so only the identity step has work.)
      writeFileSync(recentPath, officialRecent);
      writeFileSync(legacyPath, '# Last Session\n\nOwn notes.\n');
      const guarded = run(['--mode', 'plan']);
      assert.ok(guarded.code === 0 && /\(already satisfied, no change: 2026-10-25-recent-sessions, 2026-10-25-knowledge-duplicate-sections\)/u.test(guarded.text)
        && /NOTE: 2026-10-25-recent-sessions: memory\/last-session\.md has no generated-continuity block, so it is kept/u.test(guarded.text), `The marker guard did not keep and report a user-owned last-session.md: ${guarded.text}`);
      assert.match(guarded.text, /Data steps \(1 new\):\n\s+\* 2026-12-10-firstbrain-identity\n\s+~ memory\/daily\/2026-10-20\.md: /u);
    } finally {
      rmSync(legacyPath, { force: true });
      rmSync(dailyPath, { force: true });
      writeFileSync(recentPath, officialRecent);
    }
    unchanged('The recent-sessions scenario changed the official state.');
  });

  test('The knowledge duplicate-sections data step cleans compiled notes, skips unparseable ones, is idempotent, and rolls back exactly', () => {
    const concepts = at(vault, 'knowledge/concepts');
    mkdirSync(concepts, { recursive: true });
    const digest = 'd'.repeat(64);
    const front = ['---', 'title: "Fixture harbor"', 'updated: 2026-10-25', 'type: compiled-knowledge', `source-digests: ["${digest}"]`, 'tags: []', '---', '', '# Fixture harbor', ''];
    const footer = ['', '## Source digests', '', `- \`${digest}\``, ''];
    const clean = [...front, 'The fixture harbor has a blue crane.', ...footer].join('\n');
    // As the previous runtime wrote it: the model repeated the title heading and its own digest list.
    const duplicated = [...front, '# Fixture harbor', '', 'The fixture harbor has a blue crane.', '', '## Source digests', '', `- \`${digest}\``, ...footer].join('\n');
    const knowledgePaths = ['knowledge/concepts/fixture-harbor.md', 'knowledge/concepts/fixture-user.md', 'knowledge/index.md'];
    writeFileSync(path.join(concepts, 'fixture-harbor.md'), duplicated);
    writeFileSync(path.join(concepts, 'fixture-user.md'), '# Fixture harbor\n\n# Fixture harbor\n');
    try {
      const before = snapshot(vault, knowledgePaths);
      const plan = run(['--mode', 'plan']);
      assert.ok(plan.code === 0 && /\* 2026-10-25-knowledge-duplicate-sections/u.test(plan.text)
        && /~ knowledge\/concepts\/fixture-harbor\.md: [a-f0-9]{64} -> [a-f0-9]{64}/u.test(plan.text) && !/fixture-user\.md/u.test(plan.text), `Plan did not list exactly the duplicated note: ${plan.text}`);
      assert.equal(sameSnapshot(before, snapshot(vault, knowledgePaths)), '', 'Plan changed knowledge files.');
      gate();
      const apply = run(['--mode', 'apply']);
      assert.equal(apply.code, 0, `Knowledge data step Apply failed: ${apply.text}`);
      assert.equal(readFileSync(path.join(concepts, 'fixture-harbor.md'), 'utf8'), clean, 'Apply did not remove exactly the duplicated heading and digest section.');
      const afterApply = snapshot(vault, knowledgePaths);
      assert.equal(afterApply.get('knowledge/concepts/fixture-user.md'), before.get('knowledge/concepts/fixture-user.md'));
      assert.equal(afterApply.get('knowledge/index.md'), before.get('knowledge/index.md'));
      assert.equal(readLedger().dataSteps.filter((item) => item.id === '2026-10-25-knowledge-duplicate-sections').length, 1);
      const again = run(['--mode', 'plan']);
      assert.ok(again.code === 0 && /NO-OP/u.test(again.text), `The applied knowledge step was not idempotent: ${again.text}`);
      const rollback = run(['--mode', 'rollback']);
      assert.equal(rollback.code, 0, `Knowledge data step rollback failed: ${rollback.text}`);
      assert.equal(sameSnapshot(before, snapshot(vault, knowledgePaths)), '', 'Rollback did not restore the knowledge notes exactly.');
      assert.equal(existsSync(ledgerPath), false);
    } finally {
      rmSync(path.join(concepts, 'fixture-harbor.md'), { force: true });
      rmSync(path.join(concepts, 'fixture-user.md'), { force: true });
    }
    unchanged('The knowledge scenario changed the official state.');
  });

  test('A newly applied doctor that rejects the overlay triggers automatic rollback', () => {
    const sourceDoctor = at(payload, '.brain/runtime/doctor/brain-doctor-core.mjs');
    const original = readFileSync(sourceDoctor, 'utf8');
    // The overlaid doctor parses but reports an integrity failure for every installation.
    const broken = original.replace("row('Managed file SHA-256', 'PASS'", "row('Managed file SHA-256', 'FAIL'");
    assert.notEqual(broken, original, 'Fixture could not derive the rejecting doctor.');
    writeFileSync(sourceDoctor, broken);
    try {
      gate();
      const result = run(['--mode', 'apply']);
      assert.ok(result.code !== 0 && /newly applied Doctor rejected the overlay; the layer was rolled back/u.test(result.text), `A rejecting doctor did not roll the layer back: ${result.text}`);
    } finally {
      copyFileSync(payloadOriginal('.brain/runtime/doctor/brain-doctor-core.mjs'), sourceDoctor);
    }
    unchanged('Automatic rollback was not exact.');
    assert.equal(existsSync(pendingPath), false);
  });

  test('Fast refuses mismatched source declarations and official marker', () => {
    const declaration = path.join(source, 'scripts', 'lib', 'package-common.mjs');
    const originalDeclaration = readFileSync(declaration);
    try {
      const text = originalDeclaration.toString('utf8');
      const changed = text.replace(`PACKAGE_VERSION = '${PACKAGE_VERSION}'`, "PACKAGE_VERSION = '9.9.9'");
      assert.notEqual(changed, text);
      writeFileSync(declaration, changed);
      const wrongSource = run(['--mode', 'plan']);
      assert.ok(wrongSource.code !== 0 && /matching this source package/u.test(wrongSource.text), `Plan accepted a mismatched package declaration: ${wrongSource.text}`);
    } finally {
      writeFileSync(declaration, originalDeclaration);
    }
    const runtimeVersion = at(payload, '.brain/runtime/VERSION');
    const originalRuntime = readFileSync(runtimeVersion);
    try {
      writeFileSync(runtimeVersion, '9.9.9\n');
      const result = run(['--mode', 'plan']);
      assert.ok(result.code !== 0 && /Cut a Full release/u.test(result.text), `Plan accepted a changed runtime VERSION: ${result.text}`);
    } finally {
      writeFileSync(runtimeVersion, originalRuntime);
    }
    const marker = at(vault, '.firstbrain-version');
    const originalMarker = readFileSync(marker);
    try {
      writeFileSync(marker, `${PREDECESSOR}\n`);
      const wrongMarker = run(['--mode', 'plan']);
      assert.ok(wrongMarker.code !== 0 && /matching this source package/u.test(wrongMarker.text), 'Plan accepted a mismatched official marker.');
    } finally {
      writeFileSync(marker, originalMarker);
    }
    const stray = at(payload, '.kilo/command/notes.log');
    writeFileSync(stray, 'debug');
    try {
      const result = run(['--mode', 'plan']);
      assert.ok(result.code !== 0 && /credential-like, log, or temporary file/u.test(result.text), `Plan accepted a stray payload log file: ${result.text}`);
    } finally {
      rmSync(stray);
    }
    // In a Git checkout, a payload file that Git ignores is outside the test-gate digest; Fast refuses it.
    const gitSource = createFastSource(path.join(scratch, 'git-source'));
    git(gitSource, ['init', '-q']);
    writeFileSync(path.join(gitSource, '.gitignore'), 'ignored-notes/\n');
    const ignoredFile = path.join(gitSource, 'release', 'payload', '.kilo', 'command', 'ignored-notes', 'extra.md');
    mkdirSync(path.dirname(ignoredFile), { recursive: true });
    writeFileSync(ignoredFile, 'hidden');
    const ignored = run(['--mode', 'plan'], {}, path.join(gitSource, 'scripts', 'local-update.mjs'));
    assert.ok(ignored.code !== 0 && /ignored by Git, so the test gate does not cover it/u.test(ignored.text), `Plan accepted a Git-ignored payload file: ${ignored.text}`);
    const reserved = at(payload, '.claude/settings.local.json');
    writeFileSync(reserved, '{}');
    try {
      const result = run(['--mode', 'plan']);
      assert.ok(result.code !== 0 && /reserved or user-owned path/u.test(result.text), `Plan accepted a user-owned payload path: ${result.text}`);
    } finally {
      rmSync(reserved);
    }
  });

  test('A plugin overlay requires a post-Apply startup health record', () => {
    const pluginSource = path.join(source, 'src', 'firstbrain.mjs');
    const pluginBytes = readFileSync(pluginSource);
    append(pluginSource, '\n// DEV plugin restart test\n');
    try {
      writePluginHealth(vault, { updatedAt: new Date(Date.now() - 60000).toISOString() });
      gate();
      const apply = run(['--mode', 'apply']);
      assert.equal(apply.code, 0, `Plugin Apply failed: ${apply.text}`);
      const before = doctor();
      assert.ok(before.exitCode !== 0 && /DEV plugin overlay requires a fresh/u.test(before.output), `Doctor accepted pre-Apply plugin health: ${before.output}`);
      writePluginHealth(vault, { updatedAt: new Date(Date.now() + 1000).toISOString() });
      const afterHealth = doctor();
      assert.equal(afterHealth.exitCode, 0, `Doctor rejected a fresh plugin startup: ${afterHealth.output}`);
      const rollback = run(['--mode', 'rollback']);
      assert.ok(rollback.code === 0 && /restart Kilo/u.test(rollback.text), `Plugin rollback failed: ${rollback.text}`);
    } finally {
      writeFileSync(pluginSource, pluginBytes);
    }
    unchanged('Plugin rollback was not exact.');
  });

  test('Explicit --skip-tests and --skip-slow-tests overrides apply with warnings, are recorded, and roll back', () => {
    const agents = at(payload, 'AGENTS.md');
    const agentsBytes = readFileSync(agents);
    append(agents, '\nUntested override fixture.\n');
    try {
      const refused = run(['--mode', 'apply']);
      assert.ok(refused.code !== 0 && /Test gate/u.test(refused.text), `Apply without a pass or an override was not refused: ${refused.text}`);
      const misused = run(['--mode', 'rollback', '--skip-tests']);
      assert.ok(misused.code !== 0 && /valid only with --mode plan or apply/u.test(misused.text), `An override was accepted for Rollback: ${misused.text}`);
      const plan = run(['--mode', 'plan', '--skip-tests']);
      assert.ok(plan.code === 0 && /WARNING: --skip-tests/u.test(plan.text) && /Apply would record test gate 'skipped' \(override: skip-tests\)/u.test(plan.text), `Plan did not warn about --skip-tests: ${plan.text}`);
      unchanged('Plan with an override mutated the target.');
      const apply = run(['--mode', 'apply', '--skip-tests']);
      assert.ok(apply.code === 0 && /WARNING: --skip-tests/u.test(apply.text) && /Test gate recorded in the ledger: skipped \(override: skip-tests\)/u.test(apply.text), `Apply --skip-tests failed or did not warn: ${apply.text}`);
      assert.deepEqual(readLedger().testGate, { gate: 'skipped', override: 'skip-tests' });
      writePluginHealth(vault, { updatedAt: new Date(Date.now() + 1000).toISOString() });
      const verdict = doctor();
      assert.ok(verdict.exitCode === 0 && /VERDICT: HEALTHY/u.test(verdict.output) && /DEV overlay test gate\s+INFO\s+The latest Fast layer was applied with --skip-tests/u.test(verdict.output), `Doctor did not report the override as informational: ${verdict.output}`);
      const rollback = run(['--mode', 'rollback']);
      assert.equal(rollback.code, 0, rollback.text);
      unchanged('Rollback after --skip-tests was not exact.');

      gate('minimal');
      const minimal = run(['--mode', 'apply']);
      assert.ok(minimal.code !== 0 && /only the minimal gate passed/u.test(minimal.text), `A minimal pass was accepted without --skip-slow-tests: ${minimal.text}`);
      const slow = run(['--mode', 'apply', '--skip-slow-tests']);
      assert.ok(slow.code === 0 && /WARNING: --skip-slow-tests/u.test(slow.text), `Apply --skip-slow-tests failed or did not warn: ${slow.text}`);
      assert.deepEqual(readLedger().testGate, { gate: 'minimal', override: 'skip-slow-tests' });
      const rollbackSlow = run(['--mode', 'rollback']);
      assert.equal(rollbackSlow.code, 0, rollbackSlow.text);
      unchanged('Rollback after --skip-slow-tests was not exact.');
    } finally {
      writeFileSync(agents, agentsBytes);
    }
  });
});

function createSha(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function runPackageDoctor(script) {
  const result = spawnSync(process.execPath, [script, '--mode', 'verify', '--harness', 'kilo'], { cwd: vault, encoding: 'utf8', windowsHide: true, env: cleanEnv(env) });
  return { exitCode: result.status, output: `${result.stdout}${result.stderr}` };
}
