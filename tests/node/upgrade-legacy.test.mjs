// The real 0.4.2 -> 1.0.0 upgrade (scripts/update.mjs), which also moves the package to its 1.0.0
// identity, on the 0.4.2 predecessor replayed from the releases/0.4.2 archive (and releases/0.4.1 for
// the older-vault case). These cases are specific to that edge and skip when releases/ is absent; the
// generic updater behavior is covered without archives by updater*.test.mjs and lifecycle.test.mjs.
// Covered here: the archive fixture, the version-and-defaults configuration rule (the reply language
// is added), the identity rename of generated markers, the ledger, and .gitignore with every other
// user byte preserved, the removals of the edge with the marker move in the upgrade commit, the
// identity contract of the edge, an older vault refused, and a plain predecessor overlay absorbed.
// tests/node/upgrade-firstbrain.test.mjs covers the live-shaped vault and byte-exact rollback, and
// tests/node/upgrade-legacy-faults.test.mjs the fault loops of this edge.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { installArchivedRelease, archivedRelease } from './helpers/archived-install.mjs';
import { archiveSkip } from './helpers/release-archives.mjs';
import { doctorRow, writePluginHealth } from './helpers/vault-fixture.mjs';
import {
  applyPredecessorOverlay,
  buildRelease,
  commitAll,
  copyFixture,
  copyLegacySource,
  createPredecessorBase,
  createUpdaterContext,
  LEGACY_ARCHIVES,
  disposeUpdaterContext,
  editMigration,
  fileSha,
  findJournals,
  FIXTURE_EVENT,
  git,
  lifecycle,
  marker,
  pathExists,
  PREDECESSOR_VERSION,
  readJson,
  readText,
  RELEASE_PLUGIN_ADDED,
  RELEASE_REMOVED,
  runNode,
  sha256,
  TARGET_VERSION,
  targetDigest,
  update,
  writeJson,
  writeText,
} from './helpers/updater-fixture.mjs';

const REMOVED = RELEASE_REMOVED;
const PENDING = '.brain/runtime/state/package-update-pending.json';
let context;
let base;
const NO_ARCHIVE = archiveSkip(...LEGACY_ARCHIVES);
const NO_OLDER_ARCHIVE = archiveSkip(...LEGACY_ARCHIVES, '0.4.1');

before(() => {
  if (NO_ARCHIVE) return;
  context = createUpdaterContext('firstbrain-upgrade-legacy-', { legacy: true });
  base = createPredecessorBase(context);
});

after(() => disposeUpdaterContext(context));

function doctor(target, environment) {
  return runNode(context, target, path.join(target, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify'], { CLAUDECODE: environment === 'ClaudeCode' ? '1' : null });
}

test(`Immutable ${PREDECESSOR_VERSION} archive creates the predecessor upgrade fixture`, { skip: NO_ARCHIVE }, () => {
  assert.equal(marker(base), PREDECESSOR_VERSION, 'Archive fixture version is wrong.');
  const installed = readJson(base, '.brain/managed/installed-manifest.json');
  assert.equal(installed.version, PREDECESSOR_VERSION, 'Archive fixture installed manifest version is wrong.');
  assert.ok(Object.hasOwn(readJson(base, '.brain/config.json'), 'harnesses'), 'Predecessor fixture configuration lacks the harnesses block.');
  assert.equal(installed.files.length, 42, 'Predecessor fixture must record the 42 managed predecessor paths.');
  for (const present of ['CLAUDE.md', '.claude/settings.json', '.brain/runtime/claude/adapter.mjs']) {
    assert.ok(fs.statSync(path.join(base, ...present.split('/'))).isFile(), `Predecessor fixture lacks ${present}.`);
  }
});

test(`Existing ${PREDECESSOR_VERSION} defaults change only brainVersion and gain the reply language Turkish`, { skip: NO_ARCHIVE }, () => {
  const target = copyFixture(context, base, 'upgrade-default-models');
  const sourceConfig = readJson(target, '.brain/config.json');
  assert.equal(Object.hasOwn(sourceConfig, 'language'), false);
  const sourceText = readText(target, '.brain/config.json');
  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, `Default upgrade Plan failed: ${plan.output}`);
  assert.match(plan.stdout, /Managed replacements: 36\n/u);
  assert.match(plan.stdout, /Managed additions \(create-only, never overwritten\): 13\n/u);
  assert.match(plan.stdout, /Managed removals \(backed up, restored by rollback\): 6\n/u);
  assert.match(plan.stdout, new RegExp(`\\nConfiguration: brainVersion -> ${TARGET_VERSION.replaceAll('.', '\\.')}; language = "Turkish" added after brainVersion when absent \\(keeps the reply language the vault used\\); every other property, including secrets, git\\.backup, the harnesses block, and all model values, is preserved\\.\\n`, 'u'));
  lifecycle(context, target);
  const config = readJson(target, '.brain/config.json');
  assert.equal(config.brainVersion, TARGET_VERSION, 'The migration did not promote the configuration version.');
  assert.equal(config.language, 'Turkish', 'The migration did not add the reply language every 0.4.2 vault used.');
  const expectedKeys = Object.keys(sourceConfig);
  expectedKeys.splice(expectedKeys.indexOf('brainVersion') + 1, 0, 'language');
  assert.deepEqual(Object.keys(config), expectedKeys, 'The migration changed configuration property order.');
  for (const name of Object.keys(sourceConfig)) {
    if (name === 'brainVersion') continue;
    assert.deepEqual(config[name], sourceConfig[name], `The migration changed ${name}.`);
  }
  // Byte level: only the brainVersion value changes and one language line follows it.
  const newline = sourceText.includes('\r\n') ? '\r\n' : '\n';
  const versionLine = /^([ \t]*)"brainVersion": "0\.4\.2",(\r?\n)/mu.exec(sourceText);
  assert.ok(versionLine, 'The predecessor configuration has no brainVersion line.');
  assert.equal(readText(target, '.brain/config.json'), sourceText.replace(versionLine[0], `${versionLine[1]}"brainVersion": "${TARGET_VERSION}",${newline}${versionLine[1]}"language": "Turkish",${newline}`));
  // The vault's harness selection is kept (0.4.2 vaults have both harnesses enabled by default), unlike
  // a fresh 1.0.0 installation, which enables only Claude Code unless asked.
  assert.deepEqual(config.harnesses, sourceConfig.harnesses);
  assert.equal(marker(target), TARGET_VERSION, 'The migration did not finalize the target marker.');
});

test(`Reviewed ${PREDECESSOR_VERSION}-to-${TARGET_VERSION} upgrade preserves custom models, user bytes, and the exact processed ledger`, { skip: NO_ARCHIVE }, () => {
  const target = copyFixture(context, base, 'upgrade-immutable-lifecycle');
  const prefix = '# Fixture custom prefix\nfixture-before/\n\n';
  const suffix = '\n\n# Fixture custom suffix\nfixture-after/\n';
  const predecessorIgnore = readText(target, '.gitignore');
  writeText(target, '.gitignore', prefix + predecessorIgnore + suffix);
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
  // brainVersion changes in place and language (Turkish, the language every 0.4.2 vault used) is added
  // directly after it; every other property keeps its value and position.
  const expectedConfig = {};
  for (const [key, value] of Object.entries(config)) {
    expectedConfig[key] = key === 'brainVersion' ? TARGET_VERSION : value;
    if (key === 'brainVersion') expectedConfig.language = 'Turkish';
  }
  writeText(target, 'workspace/Independent/source.txt', 'independent source bytes\n');
  git(path.join(target, 'workspace', 'Independent'), ['init', '-q']);
  writeText(target, '.gitignore', readText(target, '.gitignore').replace('# kilo-brain:workspace-independent:end', '/workspace/Independent/\n# kilo-brain:workspace-independent:end'));
  // The identity step renames exactly the 10-byte family token of each generated marker line (and the
  // seeded .gitignore comment and the ledger $schema); every other byte is kept.
  const priorIgnore = readText(target, '.gitignore');
  const priorLedger = readText(target, 'memory/processed-daily.json');
  const priorDaily = readText(target, 'memory/daily/2026-09-16.md');
  assert.equal((priorIgnore.match(/^# kilo-brain:workspace-independent:(?:start|end)$/gmu) ?? []).length, 2);
  assert.equal((priorIgnore.match(/^# Kilo Brain local runtime state$/gmu) ?? []).length, 1);
  assert.equal((priorDaily.match(/^<!-- kilo-brain:summary-entry:(?:begin|end) /gmu) ?? []).length, 2);
  const expectedIgnore = priorIgnore.replace(/^# kilo-brain:workspace-independent:/gmu, '# firstbrain:workspace-independent:').replace(/^# Kilo Brain local runtime state$/mu, '# FirstBrain local runtime state');
  const expectedLedger = priorLedger.replace('"kilo-brain://processed-daily/v1"', '"firstbrain://processed-daily/v1"');
  const expectedDaily = priorDaily.replace(/^<!-- kilo-brain:summary-entry:/gmu, '<!-- firstbrain:summary-entry:');
  assert.notEqual(expectedLedger, priorLedger);
  commitAll(target, 'Fixture user customization');
  writeText(target, '.obsidian/workspace.json', '{"user":true}\n');
  // A 0.4.2 template created generated-images/; 1.0.0 no longer ships it, so the upgrade keeps it as
  // ordinary user content (neither deleted nor required).
  assert.ok(pathExists(target, 'generated-images/.gitkeep'), 'The 0.4.2 fixture lacks its generated-images folder.');
  const preserved = new Map(['memory/profile.md', 'templates/Note.md', 'workspace/Independent/source.txt', '.obsidian/workspace.json', 'generated-images/.gitkeep'].map((item) => [item, fileSha(target, item)]));
  assert.equal(marker(target), PREDECESSOR_VERSION);
  assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, PREDECESSOR_VERSION);
  const builtManaged = readJson(context.release, 'release/manifest.json').files.filter((record) => record.managed === true);

  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, `Upgrade Plan failed: ${plan.output}`);
  assert.match(plan.stdout, /\nManaged replacements: 36\nManaged additions \(create-only, never overwritten\): 13\nManaged removals \(backed up, restored by rollback\): 6\n/u);
  assert.match(plan.stdout, /\nPackage identity: kilo-brain -> firstbrain \(pre-1.0 identity moves to FirstBrain\)\.\n/u);
  assert.match(plan.stdout, /\nKilo plugin files: \.kilo\/plugin\/kilo-brain\.js, \.kilo\/plugin\/kilo-brain\.mjs -> \.kilo\/plugin\/firstbrain\.js, \.kilo\/plugin\/firstbrain\.mjs /u);
  assert.match(plan.stdout, /\nVersion marker: \.beyin-version stays 0\.4\.2 through Verify; Finalize commits \.firstbrain-version = 1\.0\.0 with the deletion of \.beyin-version/u);
  assert.match(plan.stdout, /\nConfiguration: brainVersion -> 1\.0\.0; language = "Turkish" added after brainVersion when absent /u);
  assert.match(plan.stdout, /Migration data steps: 3 declared, 4 file\(s\) still to change \(already-applied steps are no-ops\)\.\n  \* 2026-10-25-recent-sessions: 1 file\(s\)\n      ~ memory\/recent-sessions\.md\n  \* 2026-10-25-knowledge-duplicate-sections: 0 file\(s\)\n  \* 2026-12-10-firstbrain-identity: 3 file\(s\)\n      ~ \.gitignore\n      ~ memory\/daily\/2026-09-16\.md\n      ~ memory\/processed-daily\.json\n/u);
  assert.match(plan.stdout, /Harness gates: Kilo 7\.8\.1 \(tested\) and configured models verified; Claude Code 2\.1\.285 >= 2\.1\.277 verified/u);
  const apply = update(context, target, 'apply');
  assert.equal(apply.exitCode, 0, `Upgrade Apply failed: ${apply.output}`);
  assert.equal(marker(target), PREDECESSOR_VERSION, 'Apply changed the predecessor marker.');
  assert.ok(pathExists(target, PENDING), 'Apply did not leave the pending marker for Verify and Finalize.');
  assert.equal(readJson(target, '.brain/managed/installed-manifest.json').version, PREDECESSOR_VERSION, 'Apply promoted the installed manifest early.');
  for (const record of builtManaged) assert.equal(fileSha(target, record.installPath), String(record.sha256).toLowerCase(), `Apply left ${record.installPath} with non-release bytes.`);
  assert.equal(readJson(target, '.brain/config.json').brainVersion, TARGET_VERSION, 'Apply did not promote the target configuration.');
  assert.equal(readText(target, '.gitignore'), expectedIgnore, 'Apply changed the hybrid .gitignore beyond the identity tokens.');
  const ledger = readJson(target, 'memory/processed-daily.json');
  assert.equal(ledger.$schema, 'firstbrain://processed-daily/v1');
  assert.deepEqual(ledger.processed, [{ eventId: FIXTURE_EVENT, sourceDigest: ledger.processed[0].sourceDigest }]);
  assert.equal(readText(target, 'memory/processed-daily.json'), expectedLedger, 'Apply changed the processed-daily ledger beyond its identity.');
  assert.equal(readText(target, 'memory/daily/2026-09-16.md'), expectedDaily, 'Apply changed the daily summary beyond its marker family.');
  for (const removed of RELEASE_REMOVED) assert.ok(!pathExists(target, removed), `Apply left ${removed}.`);
  for (const added of RELEASE_PLUGIN_ADDED) assert.ok(pathExists(target, added), `Apply did not create ${added}.`);
  const verify = update(context, target, 'verify');
  assert.equal(verify.exitCode, 0, `Upgrade Verify failed: ${verify.output}`);
  assert.equal(marker(target), PREDECESSOR_VERSION, 'Verify changed the predecessor marker.');
  assert.ok(pathExists(target, PENDING), 'Verify removed the pending marker before Finalize.');
  const finalize = update(context, target, 'finalize');
  assert.equal(finalize.exitCode, 0, `Upgrade Finalize failed: ${finalize.output}`);
  assert.ok(!pathExists(target, PENDING), 'Finalize left the pending marker.');
  assert.equal(marker(target), TARGET_VERSION, 'Upgrade final marker is wrong.');
  assert.equal(readText(target, '.firstbrain-version'), `${TARGET_VERSION}\n`);
  assert.ok(!pathExists(target, '.beyin-version'), 'Finalize left the pre-1.0 version marker.');
  assert.equal(git(target, ['show', 'HEAD:.firstbrain-version']), TARGET_VERSION, 'Upgrade HEAD marker is wrong.');
  assert.equal(git(target, ['ls-tree', '--name-only', 'HEAD', '--', '.beyin-version']), '', 'The upgrade commit kept .beyin-version.');
  assert.equal(git(target, ['log', '-1', '--format=%s%n%an <%ae>']), `Upgrade to FirstBrain ${TARGET_VERSION} from Kilo Brain ${PREDECESSOR_VERSION}\nFirstBrain Updater <firstbrain@localhost>`);
  const upgradeFiles = git(target, ['-c', 'core.quotepath=off', 'show', '--no-renames', '--pretty=', '--name-only', 'HEAD']).split(/\r?\n/u);
  for (const changed of ['.brain/runtime/VERSION', '.brain/managed/installed-manifest.json', '.brain/config.json', '.beyin-version', '.firstbrain-version', '.gitignore', ...RELEASE_PLUGIN_ADDED]) assert.ok(upgradeFiles.includes(changed), `Upgrade commit did not stage ${changed}.`);
  // The portable files the upgrade commits are the ones the declared data steps change: the
  // recent-sessions file the recent-sessions step creates and the daily file and processed-daily
  // ledger whose identity the identity step renames; the 0.4.2 template memory/last-session.md has no
  // generated block, so it is kept.
  assert.equal(upgradeFiles.some((item) => item.startsWith('generated-images/')), false, 'The upgrade commit touched generated-images/.');
  assert.deepEqual(upgradeFiles.filter((item) => item.startsWith('memory/') || item.startsWith('workspace/')).sort(), ['memory/daily/2026-09-16.md', 'memory/processed-daily.json', 'memory/recent-sessions.md'], 'Upgrade commit staged portable memory or workspace content beyond the data steps.');
  assert.match(readText(target, 'memory/recent-sessions.md'), /^<!-- firstbrain:generated-continuity:start -->$/mu);
  assert.ok(pathExists(target, 'memory/last-session.md'), 'The data step deleted a last-session.md without a generated block.');
  for (const removed of RELEASE_REMOVED) {
    assert.ok(!pathExists(target, removed), `Upgrade left the removed managed path ${removed}.`);
    assert.ok(upgradeFiles.includes(removed), `Upgrade commit did not stage the removal of ${removed}.`);
  }
  assert.ok(!pathExists(target, '.brain/runtime/powershell'), 'Upgrade left the emptied PowerShell runtime directory.');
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
  const migrated = readJson(target, '.brain/config.json');
  assert.deepEqual(migrated, expectedConfig, 'Upgrade changed configuration properties beyond brainVersion.');
  assert.deepEqual(Object.keys(migrated), Object.keys(expectedConfig), 'Upgrade changed the configuration property order.');
  assert.equal(readText(target, 'memory/processed-daily.json'), expectedLedger, 'Finalize changed the processed-daily ledger bytes.');
  assert.equal(readText(target, 'memory/daily/2026-09-16.md'), expectedDaily, 'Finalize changed the validated daily summary bytes.');
  assert.equal(readText(target, '.gitignore'), expectedIgnore, 'Finalize changed the existing hybrid .gitignore.');
  const targetInstalled = readJson(target, '.brain/managed/installed-manifest.json');
  assert.equal(targetInstalled.version, TARGET_VERSION);
  assert.equal(targetInstalled.files.length, builtManaged.length, 'Target installed manifest does not record exactly the release managed set.');
  assert.equal(git(target, ['remote']), '', 'Upgrade created a Git remote.');
  assert.equal(git(target, ['ls-files', '--stage', '--', 'workspace/Independent']), '', 'Root Git indexed independent workspace files.');
  assert.equal(git(target, ['ls-files', '--stage']).split(/\r?\n/u).filter((line) => /^160000\s/u.test(line)).length, 0, 'Root Git indexed a gitlink.');
  assert.equal(git(target, ['status', '--porcelain']), '', 'Upgrade fixture is not clean after Finalize.');
  // The healthy record the 1.0.0 plugin would write (the doctor of the upgraded vault is the 1.0.0 one).
  writePluginHealth(target, { version: TARGET_VERSION });
  const kilo = doctor(target, 'Kilo');
  assert.equal(kilo.exitCode, 0, `Migrated Doctor failed in Kilo mode: ${kilo.output}`);
  assert.match(kilo.stdout, /VERDICT: HEALTHY/u);
  const coverage = doctorRow(kilo.stdout, 'Workspace search coverage');
  assert.equal(coverage.status, 'WARN');
  assert.match(coverage.detail, /Root-wide Grep skips these; search them by explicit path: workspace\/Independent/u);
  fs.rmSync(path.join(target, '.brain', 'runtime', 'state', 'plugin-health.json'));
  const claude = doctor(target, 'ClaudeCode');
  assert.equal(claude.exitCode, 0, `Migrated Doctor failed in Claude Code mode: ${claude.output}`);
  assert.match(claude.stdout, /VERDICT: HEALTHY/u);
});

test(`removeManagedPaths: the ${PREDECESSOR_VERSION} -> ${TARGET_VERSION} edge backs up, removes, and commits the deletion of retired managed paths`, { skip: NO_ARCHIVE }, () => {
  const target = copyFixture(context, base, 'removal-lifecycle');
  const removedHashes = new Map(REMOVED.map((item) => [item, fileSha(target, item)]));
  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, plan.output);
  assert.match(plan.stdout, new RegExp(`^Reviewed edge: ${PREDECESSOR_VERSION.replaceAll('.', '\\.')} -> ${TARGET_VERSION.replaceAll('.', '\\.')}$`, 'mu'));
  assert.match(plan.stdout, /^Managed replacements: 36$/mu);
  assert.match(plan.stdout, /^Managed additions \(create-only, never overwritten\): 13$/mu);
  assert.match(plan.stdout, /^Managed removals \(backed up, restored by rollback\): 6$/mu);
  const apply = update(context, target, 'apply');
  assert.equal(apply.exitCode, 0, apply.output);
  for (const item of REMOVED) assert.ok(!pathExists(target, item), `Apply did not remove ${item}.`);
  assert.ok(!pathExists(target, '.brain/runtime/powershell'), 'Apply kept the directory the removals left empty.');
  assert.ok(pathExists(target, '.brain/managed/scripts/brain-checkpoint.mjs'), 'Apply removed a managed file the release ships.');
  const nextJournal = findJournals(context, target)[0].journal;
  const retired = nextJournal.mutations.filter((mutation) => mutation.kind === 'retire');
  assert.deepEqual(retired.map((mutation) => mutation.path), REMOVED);
  for (const mutation of retired) {
    assert.equal(mutation.status, 'Applied');
    assert.equal(mutation.priorSha256, removedHashes.get(mutation.path));
    assert.equal(sha256(mutation.backup), removedHashes.get(mutation.path), 'The external backup does not hold the removed bytes.');
  }
  assert.deepEqual(nextJournal.removedDirectories, ['.brain/runtime/powershell']);
  const verify = update(context, target, 'verify');
  assert.equal(verify.exitCode, 0, verify.output);
  const finalize = update(context, target, 'finalize');
  assert.equal(finalize.exitCode, 0, finalize.output);
  assert.equal(marker(target), TARGET_VERSION);
  assert.equal(git(target, ['log', '-1', '--format=%s']), `Upgrade to FirstBrain ${TARGET_VERSION} from Kilo Brain ${PREDECESSOR_VERSION}`);
  const changes = git(target, ['show', '--no-renames', '--pretty=', '--name-status', 'HEAD']).split(/\r?\n/u);
  for (const item of REMOVED) assert.ok(changes.includes(`D\t${item}`), `The upgrade commit did not stage the deletion of ${item}: ${changes.join(', ')}`);
  assert.ok(changes.includes('D\t.beyin-version') && changes.includes('A\t.firstbrain-version'), `The upgrade commit did not move the version marker: ${changes.join(', ')}`);
  for (const item of REMOVED) assert.equal(git(target, ['ls-files', '--', item]), '', `${item} is still tracked.`);
  assert.equal(git(target, ['status', '--porcelain']), '', 'The upgraded vault is not clean.');
  const installed = readJson(target, '.brain/managed/installed-manifest.json');
  assert.equal(installed.version, TARGET_VERSION);
  assert.equal(installed.files.length, 49);
  for (const item of REMOVED) assert.equal(installed.files.filter((record) => record.path === item).length, 0, `The installed manifest still records ${item}.`);
  const noop = update(context, target, 'apply');
  assert.equal(noop.exitCode, 0, noop.output);
  assert.match(noop.stdout, /NO-OP/u);
});

test('the rename edge accepts only the reviewed predecessor identity, with the identity step last', { skip: NO_ARCHIVE }, () => {
  for (const [name, mutate, expected] of [
    ['unknown-package', (spec) => { spec.identity.fromPackage = 'other-brain'; }, 'Migration identity contract is invalid.'],
    ['wrong-old-marker', (spec) => { spec.identity.fromVersionMarker = '.brain-version'; }, 'Migration identity contract is invalid.'],
    ['wrong-new-marker', (spec) => { spec.identity.toVersionMarker = '.beyin-version'; }, 'Migration identity contract is invalid.'],
    ['extra-key', (spec) => { spec.identity.note = 'x'; }, null],
    ['no-identity', (spec) => { delete spec.identity; }, `The ${PREDECESSOR_VERSION} to ${TARGET_VERSION} migration must declare the predecessor identity block.`],
    ['identity-step-not-last', (spec) => { spec.dataSteps = [spec.dataSteps[2], spec.dataSteps[0], spec.dataSteps[1]]; }, 'Migration data step 2026-12-10-firstbrain-identity must be declared once, last, and only on an edge with a predecessor identity block.'],
  ]) {
    const source = copyLegacySource(path.join(context.scratch, `identity-${name}-source`));
    editMigration(source, mutate);
    const updater = path.join(buildRelease(path.join(context.scratch, `identity-${name}-built`), source), 'scripts', 'update.mjs');
    const target = copyFixture(context, base, `identity-${name}`);
    const before = targetDigest(target);
    for (const mode of ['plan', 'apply']) {
      const result = update(context, target, mode, {}, { script: updater });
      assert.notEqual(result.exitCode, 0, `${name} ${mode} accepted an invalid identity contract.`);
      if (expected) assert.equal(result.stderr, `${expected}\n`, name);
      else assert.match(result.stderr, /Migration identity contract/u, name);
    }
    assert.equal(targetDigest(target), before, `${name} mutated the target.`);
  }
});

test('the predecessor identity is accepted only on the 0.4.2 side: another package id or marker name is refused, and so is kilo-brain after the upgrade', { skip: NO_ARCHIVE }, () => {
  // A 0.4.2 manifest that names another package, and a predecessor whose marker already has the new name.
  const otherPackage = copyFixture(context, base, 'identity-other-package');
  const installed = readJson(otherPackage, '.brain/managed/installed-manifest.json');
  installed.package = 'firstbrain';
  writeText(otherPackage, '.brain/managed/installed-manifest.json', `${JSON.stringify(installed, null, 2)}\n`);
  commitAll(otherPackage, 'Fixture manifest with the new package id at 0.4.2');
  assert.notEqual(update(context, otherPackage, 'plan').exitCode, 0, 'Plan accepted a 0.4.2 manifest without the kilo-brain identity.');
  const newMarker = copyFixture(context, base, 'identity-new-marker-name');
  fs.renameSync(path.join(newMarker, '.beyin-version'), path.join(newMarker, '.firstbrain-version'));
  commitAll(newMarker, 'Fixture 0.4.2 marker under the new name');
  const refused = update(context, newMarker, 'plan');
  assert.notEqual(refused.exitCode, 0, 'Plan accepted a 0.4.2 version under the new marker name.');
  // Both markers at once (an interrupted manual edit) is not a recognized predecessor either.
  const both = copyFixture(context, base, 'identity-both-markers');
  writeText(both, '.firstbrain-version', `${PREDECESSOR_VERSION}\n`);
  assert.notEqual(update(context, both, 'plan').exitCode, 0, 'Plan accepted both version markers.');

  // After the upgrade, the Current state accepts only firstbrain.
  const upgraded = copyFixture(context, base, 'identity-current');
  lifecycle(context, upgraded);
  assert.match(update(context, upgraded, 'plan').stdout, /^State: Current$/mu);
  const manifest = readJson(upgraded, '.brain/managed/installed-manifest.json');
  manifest.package = 'kilo-brain';
  writeText(upgraded, '.brain/managed/installed-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  const current = update(context, upgraded, 'plan');
  assert.notEqual(current.exitCode, 0, 'The Current state accepted a kilo-brain installed manifest.');
});

test(`An older vault is refused: ${TARGET_VERSION} upgrades only from ${PREDECESSOR_VERSION}, release by release`, { skip: NO_OLDER_ARCHIVE }, () => {
  const older = installArchivedRelease(archivedRelease('0.4.1'), path.join(context.scratch, 'older-vault')).target;
  for (const mode of ['plan', 'apply']) {
    const result = update(context, older, mode);
    assert.notEqual(result.exitCode, 0, `Full ${mode} accepted a 0.4.1 vault.`);
    assert.equal(result.stderr, `No reviewed migration exists from '0.4.1' to ${TARGET_VERSION}.\n`);
  }
  assert.equal(marker(older), '0.4.1');
});

test(`Full ${TARGET_VERSION} also absorbs a ${PREDECESSOR_VERSION} overlay that only replaced files and applied no data step`, { skip: NO_ARCHIVE }, () => {
  const vault = copyFixture(context, base, 'absorb-plain');
  const ledger = applyPredecessorOverlay(vault);
  const plan = update(context, vault, 'plan');
  assert.equal(plan.exitCode, 0, plan.output);
  assert.match(plan.stdout, new RegExp(`absorbing revision ${ledger.revisionSha256} \\(ledger schema 2\\): 3 replaced, 0 added, 0 removed`, 'u'));
  // The recent-sessions data step still has to create memory/recent-sessions.md here (in the new
  // family, so the identity step has nothing to rename in it).
  assert.match(plan.stdout, /^Migration data steps: 3 declared, 4 file\(s\) still to change \(already-applied steps are no-ops\)\.\n  \* 2026-10-25-recent-sessions: 1 file\(s\)\n      ~ memory\/recent-sessions\.md\n  \* 2026-10-25-knowledge-duplicate-sections: 0 file\(s\)\n  \* 2026-12-10-firstbrain-identity: 3 file\(s\)$/mu);
  for (const mode of ['apply', 'verify', 'finalize']) {
    const result = update(context, vault, mode);
    assert.equal(result.exitCode, 0, `Full ${mode} failed: ${result.output}`);
  }
  assert.ok(pathExists(vault, 'memory/recent-sessions.md'));
  assert.equal(git(vault, ['status', '--porcelain']), '');
});
