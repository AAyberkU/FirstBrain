// The Full updater (scripts/update.mjs) on the generic edge of tests/node/helpers/next-release.mjs (the
// current release, installed with its own installer, upgraded to a synthetic next release; no release
// archive needed): the predecessor fixture, configuration preservation (the reply language, the
// optional git.backup and secrets blocks included), Kilo model gates, the advisory Claude Code gate,
// and the command-line contract. Runs on every operating system with Node test doubles. The
// configuration rules of the real 0.4.2 -> 1.0.0 edge are covered by upgrade-legacy.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { parseUpdateArguments } from '../../scripts/update.mjs';
import { cleanEnv, doctorRow, writeClaudeMock, writeKiloMock, writePluginHealth } from './helpers/vault-fixture.mjs';
import {
  createCurrentBase,
  createNextContext,
  CURRENT_VERSION,
  currentManagedPaths,
  NEXT_VERSION,
} from './helpers/next-release.mjs';
import {
  commitAll,
  copyFixture,
  disposeUpdaterContext,
  git,
  lifecycle,
  liveLikeConfig,
  marker,
  readJson,
  readText,
  runNode,
  targetDigest,
  update,
  writeJson,
} from './helpers/updater-fixture.mjs';

let context;
let base;

before(() => {
  context = createNextContext('firstbrain-updater-config-');
  base = createCurrentBase(context);
});

after(() => disposeUpdaterContext(context));

function editConfig(target, mutate, message) {
  const config = readJson(target, '.brain/config.json');
  mutate(config);
  writeJson(target, '.brain/config.json', config);
  if (message) commitAll(target, message);
  return config;
}

function doctor(target, extra = {}) {
  return runNode(context, target, path.join(target, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify'], { CLAUDECODE: null, ...extra });
}

/** The source configuration with only brainVersion promoted (the version-only contract). */
function versionOnly(sourceConfig) {
  const expected = {};
  for (const [key, value] of Object.entries(sourceConfig)) expected[key] = key === 'brainVersion' ? NEXT_VERSION : value;
  return expected;
}

test('command-line arguments', () => {
  assert.deepEqual(parseUpdateArguments(['--mode', 'plan']), { mode: 'Plan', recoverPrevious: false });
  assert.deepEqual(parseUpdateArguments(['--MODE=Apply', '--recover-previous']), { mode: 'Apply', recoverPrevious: true });
  assert.deepEqual(parseUpdateArguments(['--mode', 'ROLLBACK']), { mode: 'Rollback', recoverPrevious: false });
  assert.throws(() => parseUpdateArguments([]), /^Error: Missing required argument --mode\./u);
  assert.throws(() => parseUpdateArguments(['-Mode', 'Plan']), /^Error: Unknown argument: -Mode$/u);
  assert.throws(() => parseUpdateArguments(['--mode', 'upgrade']), /^Error: Invalid --mode value 'upgrade'; expected plan, apply, verify, finalize, or rollback\.$/u);
  assert.throws(() => parseUpdateArguments(['--mode']), /^Error: Missing a value for --mode\./u);
  assert.throws(() => parseUpdateArguments(['--mode', 'plan', '--mode', 'apply']), /^Error: The option --mode is given more than once: --mode$/u);
});

test('refused command lines leave the predecessor unchanged', () => {
  const target = copyFixture(context, base, 'cli');
  const before = targetDigest(target);
  const plan = update(context, target, 'plan', {}, { script: context.updater });
  assert.equal(plan.exitCode, 0, plan.output);
  const flag = runNode(context, target, context.updater, ['-Mode', 'Plan']);
  assert.equal(flag.exitCode, 1);
  assert.equal(flag.stderr, 'Unknown argument: -Mode\n');
  const recover = runNode(context, target, context.updater, ['--mode', 'plan', '--recover-previous']);
  assert.equal(recover.exitCode, 1);
  assert.equal(recover.stderr, '--recover-previous is valid only with --mode apply.\n');
  assert.equal(targetDigest(target), before, 'Refused invocations changed the target.');
});

test(`The ${CURRENT_VERSION} installer creates the predecessor upgrade fixture`, () => {
  assert.equal(marker(base), CURRENT_VERSION, 'Predecessor fixture version is wrong.');
  const installed = readJson(base, '.brain/managed/installed-manifest.json');
  assert.equal(installed.package, 'firstbrain');
  assert.equal(installed.version, CURRENT_VERSION, 'Predecessor fixture installed manifest version is wrong.');
  assert.deepEqual(installed.files.map((record) => record.path).sort(), currentManagedPaths(), 'The installed manifest does not record exactly the current managed set.');
  const config = readJson(base, '.brain/config.json');
  assert.deepEqual([config.harnesses.kilo.enabled, config.harnesses.claudeCode.enabled], [true, true], 'The fixture must enable both harnesses so both gates run.');
  assert.equal(config.language, 'English');
  assert.equal(git(base, ['status', '--porcelain']), '');
});

test(`Existing ${CURRENT_VERSION} defaults change only brainVersion, byte for byte`, () => {
  const target = copyFixture(context, base, 'upgrade-default-models');
  const sourceConfig = readJson(target, '.brain/config.json');
  const sourceText = readText(target, '.brain/config.json');
  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, `Default upgrade Plan failed: ${plan.output}`);
  assert.match(plan.stdout, new RegExp(`\\nConfiguration: brainVersion -> ${NEXT_VERSION.replaceAll('.', '\\.')} only; every other property, including the harnesses block and all Kilo and Claude Code model values, is preserved\\.\\n`, 'u'));
  lifecycle(context, target);
  const config = readJson(target, '.brain/config.json');
  assert.deepEqual(config, versionOnly(sourceConfig), 'The migration changed more than brainVersion.');
  assert.deepEqual(Object.keys(config), Object.keys(sourceConfig), 'The migration changed configuration property order.');
  assert.equal(config.language, 'English', 'The migration changed the reply language.');
  const versionLine = new RegExp(`^([ \\t]*)"brainVersion": "${CURRENT_VERSION.replaceAll('.', '\\.')}",(\\r?\\n)`, 'mu').exec(sourceText);
  assert.ok(versionLine, 'The predecessor configuration has no brainVersion line.');
  assert.equal(readText(target, '.brain/config.json'), sourceText.replace(versionLine[0], `${versionLine[1]}"brainVersion": "${NEXT_VERSION}",${versionLine[2]}`));
  assert.equal(marker(target), NEXT_VERSION, 'The migration did not finalize the target marker.');
});

test('A custom reply language survives the upgrade', () => {
  const target = copyFixture(context, base, 'upgrade-custom-language');
  editConfig(target, (config) => { config.language = 'Brazilian Portuguese'; }, 'Fixture custom reply language');
  lifecycle(context, target);
  assert.equal(readJson(target, '.brain/config.json').language, 'Brazilian Portuguese');
});

test('Earlier model selections remain unchanged when the catalog has them', () => {
  const target = copyFixture(context, base, 'upgrade-legacy-model-selections');
  editConfig(target, (config) => {
    config.models.summary = 'openai/gpt-5.6-luna';
    config.models.compile = 'openai/gpt-5.6-sol';
    config.automation.compileLocalHour = 6;
  }, 'Fixture retained earlier model selections');
  lifecycle(context, target);
  const migrated = readJson(target, '.brain/config.json');
  assert.equal(migrated.brainVersion, NEXT_VERSION);
  assert.equal(migrated.models.summary, 'openai/gpt-5.6-luna', 'The summary selection was remapped.');
  assert.equal(migrated.models.compile, 'openai/gpt-5.6-sol', 'The compile selection was remapped.');
  assert.equal(migrated.automation.compileLocalHour, 6, 'Custom configuration setting changed.');
});

test('Unavailable configured predecessor model fails before upgrade mutation', () => {
  const target = copyFixture(context, base, 'upgrade-unavailable-model');
  editConfig(target, (config) => { config.models.compile = 'openai/gpt-5.6-sol'; }, 'Fixture unavailable configured model');
  const before = targetDigest(target);
  const kilo = writeKiloMock(context.scratch, { name: 'gpt6-only-unavailable.mjs', models: ['openai/gpt-6-luna', 'openai/gpt-6-sol'] });
  const result = update(context, target, 'plan', { FIRSTBRAIN_TEST_KILO_EXE: kilo });
  assert.notEqual(result.exitCode, 0, 'Upgrade silently mapped an unavailable configured predecessor model.');
  assert.equal(result.stderr, 'Configured model is unavailable: openai/gpt-5.6-sol\n');
  assert.equal(targetDigest(target), before, 'Rejected model Plan changed target bytes.');
});

test('A catalog with only the default models upgrades the default selections', () => {
  const target = copyFixture(context, base, 'upgrade-gpt6-only-catalog');
  const kilo = writeKiloMock(context.scratch, { name: 'gpt6-only.mjs', models: ['openai/gpt-6-luna', 'openai/gpt-6-sol'] });
  lifecycle(context, target, { extra: { FIRSTBRAIN_TEST_KILO_EXE: kilo } });
  const config = readJson(target, '.brain/config.json');
  assert.equal(config.models.summary, 'openai/gpt-6-luna');
  assert.equal(config.models.compile, 'openai/gpt-6-sol');
});

test('Custom summary model and existing compile model are both preserved', () => {
  const target = copyFixture(context, base, 'upgrade-mixed-models');
  editConfig(target, (config) => { config.models.summary = 'kilo/~openai/gpt-mini-latest'; }, 'Fixture mixed model customization');
  lifecycle(context, target);
  const migrated = readJson(target, '.brain/config.json');
  assert.equal(migrated.models.summary, 'kilo/~openai/gpt-mini-latest', 'Custom summary model was not preserved independently.');
  assert.equal(migrated.models.compile, 'openai/gpt-6-sol', 'Existing compile model was not preserved.');
});

test('Upgrade only warns about an absent, old, or unparseable Claude Code CLI', () => {
  const target = copyFixture(context, base, 'upgrade-claude-advisory');
  const before = targetDigest(target);
  for (const [name, mock] of [
    ['old', writeClaudeMock(context.scratch, { name: 'claude-2.1.276.mjs', versionLine: '2.1.276 (Claude Code)' })],
    ['malformed', writeClaudeMock(context.scratch, { name: 'claude-malformed.mjs', versionLine: 'Claude Code (unknown build)' })],
    ['failing', writeClaudeMock(context.scratch, { name: 'claude-failing.mjs', exitCode: 3 })],
  ]) {
    const result = update(context, target, 'plan', { FIRSTBRAIN_TEST_CLAUDE_EXE: mock });
    assert.equal(result.exitCode, 0, `Upgrade Plan blocked on a ${name} Claude Code CLI: ${result.output}`);
    assert.match(result.stdout, /WARNING: Claude Code harness unavailable/u, `Upgrade Plan did not warn about a ${name} Claude Code CLI.`);
    assert.match(result.stdout, /Claude Code CLI not verified \(warning only\)/u);
  }
  assert.equal(targetDigest(target), before, 'Advisory Claude Code Plans changed target bytes.');
  const minimumMock = writeClaudeMock(context.scratch, { name: 'claude-2.1.277.mjs', versionLine: '2.1.277' });
  const minimum = update(context, target, 'plan', { FIRSTBRAIN_TEST_CLAUDE_EXE: minimumMock });
  assert.equal(minimum.exitCode, 0, minimum.output);
  assert.match(minimum.stdout, /Claude Code 2\.1\.277 >= 2\.1\.277 verified/u);
  assert.doesNotMatch(minimum.stdout, /WARNING: Claude Code/u, 'Upgrade Plan warned about a supported Claude Code CLI.');

  // A Kilo-only machine upgrades a vault that enables both harnesses.
  const missing = path.join(context.scratch, 'missing-claude-upgrade.mjs');
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const stage = update(context, target, mode, { FIRSTBRAIN_TEST_CLAUDE_EXE: missing });
    assert.equal(stage.exitCode, 0, `Kilo-only upgrade ${mode} failed without Claude Code: ${stage.output}`);
    assert.match(stage.stdout, /WARNING: Claude Code harness unavailable: The test Claude Code executable override is missing\./u, `Kilo-only upgrade ${mode} did not warn.`);
  }
  assert.equal(marker(target), NEXT_VERSION, 'Kilo-only upgrade did not finalize.');
  assert.equal(readJson(target, '.brain/config.json').harnesses.claudeCode.enabled, true, 'Kilo-only upgrade must keep the enabled Claude Code harness.');
  writePluginHealth(target, { version: NEXT_VERSION });
  const failed = doctor(target, { FIRSTBRAIN_TEST_CLAUDE_EXE: missing });
  assert.notEqual(failed.exitCode, 0, 'Doctor accepted an enabled Claude Code harness without a Claude Code CLI.');
  const row = doctorRow(failed.stdout, 'Claude Code adapter');
  assert.equal(row.status, 'FAIL');
  assert.match(row.detail, /CLAUDE ADAPTER: FAILED code=CLAUDE_CLI_FAILURE/u, failed.output);
  editConfig(target, (config) => { config.harnesses.kilo.enabled = true; config.harnesses.claudeCode.enabled = false; });
  const disabled = doctor(target, { FIRSTBRAIN_TEST_CLAUDE_EXE: missing });
  assert.equal(disabled.exitCode, 0, `Doctor failed after disabling the Claude Code harness: ${disabled.output}`);
});

test('Custom harness preferences survive the version-only upgrade unchanged', () => {
  const target = copyFixture(context, base, 'upgrade-custom-harnesses');
  const config = editConfig(target, (value) => {
    value.harnesses.claudeCode.enabled = false;
    value.harnesses.claudeCode.summaryModel = 'haiku';
    value.harnesses.claudeCode.compileModel = 'claude-opus-4-1';
    value.harnesses.claudeCode.summaryMinCharacters = 1234;
  }, 'Fixture custom harness preferences');
  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, plan.output);
  assert.match(plan.stdout, /Claude Code harness disabled \(check skipped\)/u);
  lifecycle(context, target);
  const migrated = readJson(target, '.brain/config.json');
  assert.equal(migrated.brainVersion, NEXT_VERSION);
  assert.deepEqual(migrated.harnesses, config.harnesses, 'Upgrade changed custom harness preferences.');
});

test('Predecessor configuration without the harnesses block is rejected before mutation', () => {
  const target = copyFixture(context, base, 'upgrade-missing-harnesses');
  editConfig(target, (config) => { delete config.harnesses; }, 'Fixture predecessor configuration without harnesses');
  const before = targetDigest(target);
  const result = update(context, target, 'plan');
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.stderr, 'Brain configuration contains missing or unsupported properties.\n');
  assert.equal(targetDigest(target), before, 'Missing-harness rejection mutated the target.');
});

/** A bare repository for an enabled git.backup block (never pushed to here). */
function bareRemote(name) {
  const remote = path.join(context.scratch, `${name}-backup.git`);
  const result = spawnSync('git', ['init', '--bare', '-q', remote], { encoding: 'utf8', windowsHide: true, env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  return remote;
}

test('The optional git.backup block and the secrets block (vault mode) survive the upgrade unchanged', () => {
  const target = copyFixture(context, base, 'upgrade-backup-secrets');
  const remote = bareRemote('upgrade-backup-secrets');
  const sourceConfig = liveLikeConfig(target, remote);
  git(target, ['remote', 'add', 'backup', remote]);
  commitAll(target, 'Fixture backup remote and secrets vault mode');
  assert.deepEqual(Object.keys(sourceConfig).slice(-2), ['secrets', 'paths']);
  const plan = update(context, target, 'plan');
  assert.equal(plan.exitCode, 0, `Plan refused the git.backup and secrets blocks: ${plan.output}`);
  lifecycle(context, target);
  const migrated = readJson(target, '.brain/config.json');
  assert.deepEqual(migrated, versionOnly(sourceConfig), 'The upgrade changed more than brainVersion.');
  assert.deepEqual(Object.keys(migrated), Object.keys(sourceConfig), 'The upgrade changed the property order.');
  assert.deepEqual(migrated.secrets, { mode: 'vault' });
  assert.deepEqual(migrated.git.backup, sourceConfig.git.backup);
  assert.equal(git(target, ['remote']), 'backup');
  assert.equal(git(target, ['config', '--get', 'remote.backup.url']), remote);
  writePluginHealth(target, { version: NEXT_VERSION });
  const verdict = doctor(target);
  assert.equal(verdict.exitCode, 0, verdict.output);
  assert.match(verdict.stdout, /^Secrets mode: vault$/mu);
  assert.equal(doctorRow(verdict.stdout, 'Accepted configuration').status, 'PASS');
});

test('The secrets block in block mode and a disabled git.backup without a remote are accepted', () => {
  const target = copyFixture(context, base, 'upgrade-secrets-block');
  editConfig(target, (config) => {
    config.git.backup = { enabled: false, remote: 'backup', url: '', pushAfterCheckpoint: false };
    config.secrets = { mode: 'block' };
  }, 'Fixture explicit block mode and a disabled backup');
  lifecycle(context, target);
  const migrated = readJson(target, '.brain/config.json');
  assert.deepEqual(migrated.secrets, { mode: 'block' });
  assert.deepEqual(migrated.git.backup, { enabled: false, remote: 'backup', url: '', pushAfterCheckpoint: false });
});

test('Invalid secrets, git.backup, or language values are rejected before mutation, like the runtime rejects them', () => {
  const contract = `Configuration violates the accepted ${CURRENT_VERSION} contract`;
  for (const [name, mutate, expected] of [
    ['secrets-mode', (config) => { config.secrets = { mode: 'cloud' }; }, `${contract}: secrets policy\n`],
    ['secrets-extra', (config) => { config.secrets = { mode: 'vault', path: 'secrets' }; }, `${contract}: secrets policy\n`],
    ['secrets-case', (config) => { config.secrets = { mode: 'Vault' }; }, `${contract}: secrets policy\n`],
    ['backup-url', (config) => { config.git.backup = { enabled: true, remote: 'backup', url: 'https://user:token@example.com/brain.git', pushAfterCheckpoint: true }; }, `${contract}: git backup policy\n`],
    ['unknown-top-level', (config) => { config.telemetry = { enabled: false }; }, 'Brain configuration contains missing or unsupported properties.\n'],
  ]) {
    const target = copyFixture(context, base, `upgrade-invalid-${name}`);
    editConfig(target, mutate, `Fixture invalid ${name}`);
    const before = targetDigest(target);
    const result = update(context, target, 'plan');
    assert.notEqual(result.exitCode, 0, `Plan accepted ${name}.`);
    assert.equal(result.stderr, expected, name);
    assert.equal(targetDigest(target), before, `${name} rejection mutated the target.`);
  }
  const language = copyFixture(context, base, 'upgrade-invalid-language');
  editConfig(language, (config) => { config.language = 'English; rm -rf /'; }, 'Fixture invalid language');
  const refused = update(context, language, 'plan');
  assert.notEqual(refused.exitCode, 0, 'Plan accepted an invalid reply language.');
  assert.match(refused.stderr, new RegExp(`^${contract}: `, 'u'));
});

test('A predecessor without a reply language upgrades and stays without one', () => {
  const target = copyFixture(context, base, 'upgrade-no-language');
  editConfig(target, (config) => { delete config.language; }, 'Fixture configuration without a reply language');
  lifecycle(context, target);
  assert.equal(Object.hasOwn(readJson(target, '.brain/config.json'), 'language'), false, 'The version-only edge added a language.');
  assert.ok(fs.existsSync(path.join(target, '.firstbrain-version')));
});
