// The Full updater (scripts/update.mjs) on the generic edge of tests/node/helpers/next-release.mjs (the
// current release, installed with its own installer, upgraded to a synthetic next release; no release
// archive needed): predecessor gates, the complete lifecycle with user data, configuration, ledger,
// and workspace preservation (replacements, create-only additions, removals with the directories they
// empty, and data steps), Finalize refusals, and exact-version idempotence. Runs on every operating
// system with Node test doubles. The real 0.4.2 -> 1.0.0 identity upgrade is covered by the
// upgrade-*.test.mjs files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { doctorRow, writePluginHealth } from './helpers/vault-fixture.mjs';
import {
  createCurrentBase,
  createNextContext,
  CURRENT_VERSION,
  installCurrent,
  NEXT_ADDED,
  NEXT_CHANGED,
  NEXT_DATA_FILES,
  NEXT_REMOVED,
  NEXT_REMOVED_DIRECTORIES,
  NEXT_VERSION,
  releaseManaged,
} from './helpers/next-release.mjs';
import {
  commitAll,
  copyFixture,
  disposeUpdaterContext,
  fileSha,
  FIXTURE_EVENT,
  git,
  lifecycle,
  marker,
  newTargetPath,
  pathExists,
  readJson,
  readText,
  runNode,
  targetDigest,
  update,
  updateInstalledRecord,
  writeJson,
  writeText,
} from './helpers/updater-fixture.mjs';

let context;
let base;
const PENDING = '.brain/runtime/state/package-update-pending.json';
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

before(() => {
  context = createNextContext('firstbrain-updater-');
  base = createCurrentBase(context);
});

after(() => disposeUpdaterContext(context));

function doctor(target, environment) {
  return runNode(context, target, path.join(target, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify'], { CLAUDECODE: environment === 'ClaudeCode' ? '1' : null });
}

test(`Updater modes are idempotent for exact ${CURRENT_VERSION}`, () => {
  const target = installCurrent(context, newTargetPath(context, 'exact-current'), { harness: 'claude' });
  const updater = path.join(context.current, 'scripts', 'update.mjs');
  const beforeHead = git(target, ['rev-parse', 'HEAD']);
  const expected = {
    plan: /^UPDATE PLAN: PASS \(read-only target\)$/mu,
    apply: new RegExp(`^UPDATE APPLY: NO-OP \\(exact healthy ${escape(CURRENT_VERSION)} is already current\\)$`, 'mu'),
    verify: /^UPDATE VERIFY: PASS \(exact healthy .* no-op\)$/mu,
    finalize: /^UPDATE FINALIZE: NO-OP \(version marker remains .*\)$/mu,
  };
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const result = update(context, target, mode, {}, { script: updater });
    assert.equal(result.exitCode, 0, `Updater ${mode} failed: ${result.output}`);
    assert.match(result.stdout, expected[mode]);
  }
  assert.match(update(context, target, 'plan', {}, { script: updater }).stdout, /^State: Current$/mu);
  assert.equal(git(target, ['rev-parse', 'HEAD']), beforeHead, 'Exact-version updater created a commit.');
});

test('Upgrade Plan rejects a missing processed ledger before mutation', () => {
  const target = copyFixture(context, base, 'upgrade-missing-ledger');
  fs.rmSync(path.join(target, 'memory', 'processed-daily.json'));
  const before = targetDigest(target);
  const beforeManifest = fileSha(target, '.brain/managed/installed-manifest.json');
  const plan = update(context, target, 'plan');
  assert.notEqual(plan.exitCode, 0, 'Upgrade Plan accepted a missing processed-daily ledger.');
  assert.equal(plan.stderr, 'The processed-daily ledger must exist before its preservation migration.\n');
  assert.equal(targetDigest(target), before, 'Rejected ledger Plan mutated the target.');
  assert.equal(marker(target), CURRENT_VERSION);
  assert.equal(fileSha(target, '.brain/managed/installed-manifest.json'), beforeManifest);
});

test('Upgrade Plan rejects a pre-existing pending marker without deleting it', () => {
  const target = copyFixture(context, base, 'upgrade-preexisting-pending');
  const content = '{"foreign":true}\n';
  writeText(target, PENDING, content);
  const plan = update(context, target, 'plan');
  assert.notEqual(plan.exitCode, 0, 'Upgrade Plan accepted a pre-existing pending marker.');
  assert.match(plan.stderr, /pending marker already exists/u);
  assert.equal(readText(target, PENDING), content, 'Rejected Plan changed or deleted a foreign pending marker.');
});

test('Full upgrade refuses a pending or malformed predecessor DEV overlay before mutation', () => {
  // An intact active overlay is absorbed (lifecycle.test.mjs); a pending transaction or a ledger that
  // is not hash-bound to the predecessor manifest still fails closed without mutation.
  for (const [name, pattern] of [['dev-overlay-pending.json', /pending or interrupted DEV overlay/u], ['dev-overlay.json', /DEV overlay ledger/u]]) {
    const target = copyFixture(context, base, `upgrade-dev-gate-${name}`);
    writeText(target, `.brain/runtime/state/${name}`, '{"synthetic":true}\n');
    const before = targetDigest(target);
    for (const mode of ['plan', 'apply']) {
      const result = update(context, target, mode);
      assert.notEqual(result.exitCode, 0, `Upgrade ${mode} accepted ${name}`);
      assert.match(result.stderr, pattern);
    }
    assert.equal(targetDigest(target), before, `Refused upgrade changed ${name} predecessor bytes.`);
  }
});

test('Upgrade Plan rejects indented and inline malformed daily markers', () => {
  for (const [name, line] of [
    ['indented', '  <!-- firstbrain:summary-entry:begin eventId=bad sourceDigest=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->'],
    ['inline', 'prefix <!-- firstbrain:summary-entry:end eventId=bad sourceDigest=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->'],
  ]) {
    const target = copyFixture(context, base, `upgrade-malformed-marker-${name}`);
    const ledgerHash = fileSha(target, 'memory/processed-daily.json');
    fs.appendFileSync(path.join(target, 'memory', 'daily', '2026-09-16.md'), `${line}\n`);
    const plan = update(context, target, 'plan');
    assert.notEqual(plan.exitCode, 0, `Upgrade Plan accepted ${name} malformed marker text.`);
    assert.equal(plan.stderr, `Daily memory contains an invalid summary marker: ${path.join(target, 'memory', 'daily', '2026-09-16.md')}\n`);
    assert.equal(fileSha(target, 'memory/processed-daily.json'), ledgerHash);
  }
});

test(`Reviewed ${CURRENT_VERSION}-to-${NEXT_VERSION} upgrade preserves custom models, user bytes, and the exact processed ledger`, () => {
  const target = copyFixture(context, base, 'upgrade-lifecycle');
  const prefix = '# Fixture custom prefix\nfixture-before/\n\n';
  const suffix = '\n\n# Fixture custom suffix\nfixture-after/\n';
  writeText(target, '.gitignore', prefix + readText(target, '.gitignore') + suffix);
  fs.appendFileSync(path.join(target, 'memory', 'profile.md'), '\n- Durable user fixture\n');
  fs.appendFileSync(path.join(target, 'templates', 'Note.md'), '\nUser-owned template extension.\n');
  const config = readJson(target, '.brain/config.json');
  config.models.summary = 'kilo/~openai/gpt-mini-latest';
  config.models.compile = 'kilo/~openai/gpt-latest';
  config.automation.compileLocalHour = 7;
  config.automation.maxChunksPerIdle = 5;
  config.harnesses.claudeCode.summaryModel = 'haiku';
  config.harnesses.claudeCode.compileModel = 'claude-opus-4-1';
  config.harnesses.claudeCode.summaryMinCharacters = 2500;
  writeJson(target, '.brain/config.json', config);
  // Version-only: brainVersion changes in place; every other property keeps its value and position.
  const expectedConfig = { ...config, brainVersion: NEXT_VERSION };
  writeText(target, 'workspace/Independent/source.txt', 'independent source bytes\n');
  git(path.join(target, 'workspace', 'Independent'), ['init', '-q']);
  writeText(target, '.gitignore', readText(target, '.gitignore').replace('# firstbrain:workspace-independent:end', '/workspace/Independent/\n# firstbrain:workspace-independent:end'));
  commitAll(target, 'Fixture user customization');
  writeText(target, '.obsidian/workspace.json', '{"user":true}\n');
  const preservedPaths = ['memory/profile.md', 'templates/Note.md', 'workspace/Independent/source.txt', '.obsidian/workspace.json', '.gitignore', 'memory/processed-daily.json', 'memory/daily/2026-09-16.md'];
  const preserved = new Map(preservedPaths.map((item) => [item, fileSha(target, item)]));
  assert.equal(marker(target), CURRENT_VERSION);
  assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, CURRENT_VERSION);
  const builtManaged = releaseManaged(context.release);

  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, `Upgrade Plan failed: ${plan.output}`);
  assert.match(plan.stdout, new RegExp(`^Reviewed edge: ${escape(CURRENT_VERSION)} -> ${escape(NEXT_VERSION)}$`, 'mu'));
  assert.match(plan.stdout, /\nManaged replacements: 47\nManaged additions \(create-only, never overwritten\): 2\nManaged removals \(backed up, restored by rollback\): 2\n/u);
  assert.match(plan.stdout, new RegExp(`\\nConfiguration: brainVersion -> ${escape(NEXT_VERSION)} only; `, 'u'));
  assert.doesNotMatch(plan.stdout, /Package identity:|Version marker:/u, 'A same-identity edge printed an identity or marker move.');
  assert.match(plan.stdout, /Migration data steps: 2 declared, 3 file\(s\) still to change \(already-applied steps are no-ops\)\.\n  \* 2026-10-25-recent-sessions: 1 file\(s\)\n      ~ memory\/recent-sessions\.md\n  \* 2099-01-01-next-release-fixture: 2 file\(s\)\n      ~ projects\/Alpha\.md\n      ~ projects\/_index\.md\n/u);
  assert.match(plan.stdout, /Harness gates: Kilo 7\.8\.1 \(tested\) and configured models verified; Claude Code 2\.1\.285 >= 2\.1\.277 verified/u);
  const apply = update(context, target, 'apply');
  assert.equal(apply.exitCode, 0, `Upgrade Apply failed: ${apply.output}`);
  assert.equal(marker(target), CURRENT_VERSION, 'Apply changed the predecessor marker.');
  assert.ok(pathExists(target, PENDING), 'Apply did not leave the pending marker for Verify and Finalize.');
  assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, CURRENT_VERSION, 'Apply promoted the installed manifest early.');
  for (const record of builtManaged) assert.equal(fileSha(target, record.installPath), String(record.sha256).toLowerCase(), `Apply left ${record.installPath} with non-release bytes.`);
  for (const changed of NEXT_CHANGED) assert.match(readText(target, changed), /[Nn]ext-release fixture/u, `Apply did not replace ${changed}.`);
  assert.equal(readJson(target, '.brain/config.json').brainVersion, NEXT_VERSION, 'Apply did not promote the target configuration.');
  for (const removed of NEXT_REMOVED) assert.ok(!pathExists(target, removed), `Apply left ${removed}.`);
  for (const directory of NEXT_REMOVED_DIRECTORIES) assert.ok(!pathExists(target, directory), `Apply kept the emptied directory ${directory}.`);
  for (const added of NEXT_ADDED) assert.ok(pathExists(target, added), `Apply did not create ${added}.`);
  const verify = update(context, target, 'verify');
  assert.equal(verify.exitCode, 0, `Upgrade Verify failed: ${verify.output}`);
  assert.equal(marker(target), CURRENT_VERSION, 'Verify changed the predecessor marker.');
  assert.ok(pathExists(target, PENDING), 'Verify removed the pending marker before Finalize.');
  const finalize = update(context, target, 'finalize');
  assert.equal(finalize.exitCode, 0, `Upgrade Finalize failed: ${finalize.output}`);
  assert.ok(!pathExists(target, PENDING), 'Finalize left the pending marker.');
  assert.equal(marker(target), NEXT_VERSION, 'Upgrade final marker is wrong.');
  assert.equal(readText(target, '.firstbrain-version'), `${NEXT_VERSION}\n`);
  assert.equal(git(target, ['show', 'HEAD:.firstbrain-version']), NEXT_VERSION, 'Upgrade HEAD marker is wrong.');
  assert.equal(git(target, ['log', '-1', '--format=%s%n%an <%ae>']), `Upgrade FirstBrain ${CURRENT_VERSION} to ${NEXT_VERSION}\nFirstBrain Updater <firstbrain@localhost>`);
  const changes = git(target, ['-c', 'core.quotepath=off', 'show', '--no-renames', '--pretty=', '--name-status', 'HEAD']).split(/\r?\n/u);
  const upgradeFiles = changes.map((line) => line.split('\t')[1]);
  for (const changed of ['.brain/runtime/VERSION', '.brain/managed/installed-manifest.json', '.brain/config.json', '.firstbrain-version', ...NEXT_CHANGED, ...NEXT_DATA_FILES]) assert.ok(upgradeFiles.includes(changed), `Upgrade commit did not stage ${changed}.`);
  for (const added of NEXT_ADDED) assert.ok(changes.includes(`A\t${added}`), `Upgrade commit did not add ${added}.`);
  for (const removed of NEXT_REMOVED) assert.ok(changes.includes(`D\t${removed}`), `Upgrade commit did not delete ${removed}.`);
  // The portable files the upgrade commits are exactly the data-step files.
  const portable = upgradeFiles.filter((item) => !/^(?:\.brain\/|\.claude\/|\.kilo\/|AGENTS\.md$|CLAUDE\.md$|\.firstbrain-version$)/u.test(item));
  assert.deepEqual(portable.sort(), [...NEXT_DATA_FILES].sort(), 'Upgrade commit staged portable content beyond the data steps.');
  assert.match(readText(target, 'memory/recent-sessions.md'), /^<!-- firstbrain:generated-continuity:start -->$/mu);
  for (const note of ['projects/Alpha.md', 'projects/_index.md']) assert.equal(readText(target, note).split('<!-- firstbrain:next-fixture:start -->').length - 1, 1, `The data step did not change ${note} exactly once.`);
  const markerTime = fs.statSync(path.join(target, '.firstbrain-version')).mtimeMs;
  const newer = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) walk(full); else if (fs.statSync(full).mtimeMs > markerTime) newer.push(full);
    }
  };
  walk(target);
  assert.deepEqual(newer, [], 'Upgrade marker was not the final target filesystem write.');
  for (const [item, hash] of preserved) assert.equal(fileSha(target, item), hash, `Upgrade changed user-owned bytes at ${item}`);
  const ledger = readJson(target, 'memory/processed-daily.json');
  assert.deepEqual(ledger.processed.map((pair) => pair.eventId), [FIXTURE_EVENT]);
  const migrated = readJson(target, '.brain/config.json');
  assert.deepEqual(migrated, expectedConfig, 'Upgrade changed configuration properties beyond brainVersion.');
  assert.deepEqual(Object.keys(migrated), Object.keys(expectedConfig), 'Upgrade changed the configuration property order.');
  const targetInstalled = readJson(target, '.brain/managed/installed-manifest.json');
  assert.equal(targetInstalled.version, NEXT_VERSION);
  assert.equal(targetInstalled.files.length, builtManaged.length, 'Target installed manifest does not record exactly the release managed set.');
  assert.equal(git(target, ['remote']), '', 'Upgrade created a Git remote.');
  assert.equal(git(target, ['ls-files', '--stage', '--', 'workspace/Independent']), '', 'Root Git indexed independent workspace files.');
  assert.equal(git(target, ['ls-files', '--stage']).split(/\r?\n/u).filter((line) => /^160000\s/u.test(line)).length, 0, 'Root Git indexed a gitlink.');
  assert.equal(git(target, ['status', '--porcelain']), '', 'Upgrade fixture is not clean after Finalize.');
  writePluginHealth(target, { version: NEXT_VERSION });
  const kilo = doctor(target, 'Kilo');
  assert.equal(kilo.exitCode, 0, `Migrated Doctor failed in Kilo mode: ${kilo.output}`);
  assert.match(kilo.stdout, /VERDICT: HEALTHY/u);
  assert.match(kilo.stdout, new RegExp(`^Installed version: ${escape(NEXT_VERSION)} \\(official release bytes\\)$`, 'mu'));
  const coverage = doctorRow(kilo.stdout, 'Workspace search coverage');
  assert.equal(coverage.status, 'WARN');
  assert.match(coverage.detail, /Root-wide Grep skips these; search them by explicit path: workspace\/Independent/u);
  fs.rmSync(path.join(target, '.brain', 'runtime', 'state', 'plugin-health.json'));
  const claude = doctor(target, 'ClaudeCode');
  assert.equal(claude.exitCode, 0, `Migrated Doctor failed in Claude Code mode: ${claude.output}`);
  assert.match(claude.stdout, /VERDICT: HEALTHY/u);
  const noop = update(context, target, 'apply');
  assert.equal(noop.exitCode, 0, noop.output);
  assert.match(noop.stdout, /NO-OP/u, 'A repeated Full Apply was not a no-op.');
});

test(`Self-consistent hotfixed ${CURRENT_VERSION} manifest is accepted without release hash equality`, () => {
  const target = copyFixture(context, base, 'upgrade-hotfixed-lifecycle');
  const releaseManifestHash = fileSha(target, '.brain/managed/installed-manifest.json');
  fs.appendFileSync(path.join(target, 'AGENTS.md'), '\nReviewed local predecessor hotfix.\n');
  updateInstalledRecord(target, 'AGENTS.md');
  assert.notEqual(fileSha(target, '.brain/managed/installed-manifest.json'), releaseManifestHash);
  commitAll(target, 'Fixture reviewed managed hotfix');
  lifecycle(context, target);
  assert.equal(marker(target), NEXT_VERSION, 'Hotfixed fixture did not upgrade.');
  assert.doesNotMatch(readText(target, 'AGENTS.md'), /Reviewed local predecessor hotfix/u, 'Target managed AGENTS.md was not replaced.');
});

// Regression: the updater replaces a read-only managed file and the version marker; Windows refuses a
// plain rename over a ReadOnly file, so the updater clears the attribute first instead of failing
// Apply and rolling back.
test('Read-only managed files and version marker are replaced', () => {
  const target = copyFixture(context, base, 'upgrade-readonly-managed');
  for (const relative of ['AGENTS.md', NEXT_REMOVED[0], '.firstbrain-version']) fs.chmodSync(path.join(target, ...relative.split('/')), 0o444);
  if (process.platform === 'win32') {
    assert.equal(fs.statSync(path.join(target, 'AGENTS.md')).mode & 0o200, 0, 'The fixture did not set the ReadOnly attribute.');
  }
  lifecycle(context, target);
  assert.equal(marker(target), NEXT_VERSION, 'A read-only managed file blocked the upgrade.');
  assert.equal(fileSha(target, 'AGENTS.md'), fileSha(path.join(context.release, 'release', 'payload'), 'AGENTS.md'), 'The read-only managed file was not replaced.');
  assert.ok(!pathExists(target, NEXT_REMOVED[0]), 'A read-only removed managed file was kept.');
  assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, NEXT_VERSION);
});

test('Dirty predecessor managed file is rejected against its installed manifest', () => {
  const target = copyFixture(context, base, 'upgrade-dirty-managed');
  fs.appendFileSync(path.join(target, 'AGENTS.md'), '\nUnrecorded managed drift.\n');
  const before = readText(target, '.firstbrain-version');
  const result = update(context, target, 'plan');
  assert.notEqual(result.exitCode, 0, 'Updater accepted a dirty managed predecessor file.');
  assert.equal(result.stderr, 'Installed predecessor managed size mismatch: AGENTS.md\n');
  assert.equal(readText(target, '.firstbrain-version'), before);
});

test('Unsupported, missing, partial, and newer markers fail closed', () => {
  for (const [name, version] of [['missing', ''], ['partial', '1.0'], ['unsupported-direct', '0.9.0'], ['older', '0.4.2'], ['newer', '9.0.0']]) {
    const target = newTargetPath(context, `upgrade-marker-${name}`);
    fs.mkdirSync(target, { recursive: true });
    if (version) writeText(target, '.firstbrain-version', `${version}\n`);
    const result = update(context, target, 'plan');
    assert.notEqual(result.exitCode, 0, `Updater accepted ${name} marker state.`);
    if (version) {
      assert.equal(result.stderr, `No reviewed migration exists from '${version}' to ${NEXT_VERSION}.\n`);
      assert.equal(marker(target), version);
    } else {
      assert.equal(result.stderr, 'Updater requires a complete finalized version marker in the current directory.\n');
    }
  }
});

test('Unrelated staged and unstaged user work blocks Finalize without loss', () => {
  const target = copyFixture(context, base, 'upgrade-dirty-finalize');
  lifecycle(context, target, { modes: ['apply', 'verify'] });
  writeText(target, 'projects/unstaged-user.md', 'unstaged user bytes\n');
  writeText(target, 'projects/staged-user.md', 'staged user bytes\n');
  git(target, ['add', '--', 'projects/staged-user.md']);
  const unstagedHash = fileSha(target, 'projects/unstaged-user.md');
  const stagedHash = fileSha(target, 'projects/staged-user.md');
  const result = update(context, target, 'finalize');
  assert.notEqual(result.exitCode, 0, 'Finalize accepted unrelated user work.');
  assert.equal(result.stderr, 'Finalize refuses pre-existing staged changes: projects/staged-user.md\n');
  assert.equal(fileSha(target, 'projects/unstaged-user.md'), unstagedHash);
  assert.equal(fileSha(target, 'projects/staged-user.md'), stagedHash);
  assert.match(git(target, ['diff', '--cached', '--name-only']), /staged-user\.md/u, 'Finalize lost the pre-existing staged entry.');
  assert.equal(marker(target), CURRENT_VERSION);
  assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, CURRENT_VERSION);
  git(target, ['reset', '-q', '--', 'projects/staged-user.md']);
  const unstaged = update(context, target, 'finalize');
  assert.notEqual(unstaged.exitCode, 0);
  assert.equal(unstaged.stderr, 'Finalize refuses unrelated untracked changes: projects/staged-user.md, projects/unstaged-user.md\n');
});

test('Post-Apply configuration edits are rejected instead of entering the upgrade commit', () => {
  const target = copyFixture(context, base, 'upgrade-config-after-apply');
  lifecycle(context, target, { modes: ['apply'] });
  const config = readJson(target, '.brain/config.json');
  config.automation.compileLocalHour = (config.automation.compileLocalHour + 1) % 24;
  writeJson(target, '.brain/config.json', config);
  const editedHash = fileSha(target, '.brain/config.json');
  const verify = update(context, target, 'verify');
  assert.notEqual(verify.exitCode, 0, 'Verify accepted a valid post-Apply configuration edit.');
  assert.equal(verify.stderr, 'The migrated configuration changed during the pending update.\n');
  assert.equal(fileSha(target, '.brain/config.json'), editedHash, 'Rejected Verify overwrote the post-Apply configuration edit.');
  assert.equal(marker(target), CURRENT_VERSION);
});
