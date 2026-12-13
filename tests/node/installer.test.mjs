// The installer (scripts/install.mjs) and package doctor (scripts/doctor.mjs) on a release built by
// scripts/build-release.mjs: fresh installation, recovery, Finalize refusals, and the package doctor
// (the vault doctor and checkpoint cases live in brain-doctor.test.mjs and brain-checkpoint.test.mjs).
// Runs on every operating system with Node test doubles for the Kilo and Claude Code CLIs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { parseDoctorArguments } from '../../scripts/doctor.mjs';
import { parseInstallArguments } from '../../scripts/install.mjs';
import { getPackagePathKey } from '../../scripts/lib/package-common.mjs';
import {
  cleanEnv,
  copyTree,
  git,
  PACKAGE_VERSION,
  readJson,
  removeDirectory,
  sha256,
  SOURCE_ROOT,
  tempDirectory,
  updateConfig,
  writeClaudeMock,
  writeGhMock,
  writeKiloMock,
  writePluginHealth,
  writeText,
} from './helpers/vault-fixture.mjs';

const isWindows = process.platform === 'win32';
let scratch;
let release;
let installer;
let baseEnv;
let targetCount = 0;

function newTarget(name) {
  targetCount += 1;
  const target = path.join(scratch, 'targets', `${String(targetCount).padStart(2, '0')}-${name}`);
  fs.mkdirSync(target, { recursive: true });
  return target;
}

// Runs a Node script with `cwd` as the current directory; `null` values remove variables.
function runScript(cwd, script, args, extra = {}) {
  const env = { ...baseEnv };
  for (const [name, value] of Object.entries(extra)) {
    if (value === null) delete env[name]; else env[name] = value;
  }
  const result = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}` };
}

const install = (target, mode, extra = {}, script = installer) => runScript(target, script, ['--mode', mode], extra);
// An installer run with extra options, e.g. ['--harness', 'both'] or ['--language', 'Turkish'].
const installWith = (target, mode, options, extra = {}) => runScript(target, installer, ['--mode', mode, ...options], extra);

function lifecycle(target) {
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const result = install(target, mode);
    assert.equal(result.exitCode, 0, `${mode} failed: ${result.output}`);
  }
}

function entries(directory) {
  return fs.readdirSync(directory);
}

function listFiles(root, { skipGit = false } = {}) {
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (skipGit && entry.name === '.git' && directory === root) continue;
        walk(full);
      } else files.push(full);
    }
  };
  walk(root);
  return files;
}

// Directories and file hashes outside .git and runtime state.
function targetDigest(root) {
  const lines = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (relative === '.git' || relative === '.brain/runtime/state') continue;
      if (entry.isDirectory()) { lines.push(`dir:${relative}`); walk(full); } else lines.push(`${relative}=${sha256(full)}`);
    }
  };
  walk(root);
  return lines.join('\n');
}

before(() => {
  scratch = tempDirectory('firstbrain-installer-tests-');
  const built = spawnSync(process.execPath, [path.join(SOURCE_ROOT, 'scripts', 'build-release.mjs'), '--output-directory', path.join(scratch, 'built')], {
    cwd: SOURCE_ROOT, encoding: 'utf8', windowsHide: true, env: cleanEnv(),
  });
  assert.equal(built.status, 0, `Release build failed: ${built.stdout}${built.stderr}`);
  release = path.join(scratch, 'built', `firstbrain-${PACKAGE_VERSION}`);
  installer = path.join(release, 'scripts', 'install.mjs');
  assert.ok(fs.statSync(installer).isFile(), 'Built installer is missing.');
  baseEnv = cleanEnv({
    FIRSTBRAIN_TRANSACTION_ROOT: path.join(scratch, 'external', 'transactions'),
    FIRSTBRAIN_BACKUP_ROOT: path.join(scratch, 'external', 'backups'),
    FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { name: 'default-kilo.mjs' }),
    FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch, { name: 'claude-current.mjs' }),
  });
  delete baseEnv.FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES;
});

after(() => {
  removeDirectory(scratch);
});

test('command-line arguments', () => {
  const none = { backup: null, secrets: null, scheduledDoctor: null, autoHint: null, review: null };
  assert.deepEqual(parseInstallArguments(['--mode', 'plan']), { mode: 'Plan', recoverPrevious: false, language: null, harness: null, ...none });
  assert.deepEqual(parseInstallArguments(['--MODE=Apply', '--recover-previous']), { mode: 'Apply', recoverPrevious: true, language: null, harness: null, ...none });
  assert.deepEqual(parseInstallArguments(['--mode', 'apply', '--language', 'Brazilian Portuguese', '--harness=BOTH']), { mode: 'Apply', recoverPrevious: false, language: 'Brazilian Portuguese', harness: 'both', ...none });
  // The feature choices: every one is null (its default) unless given.
  assert.deepEqual(parseInstallArguments(['--mode', 'plan', '--backup', 'create:my-brain', '--secrets=BLOCK', '--scheduled-doctor', 'off', '--auto-hint', 'On', '--review=no']),
    { mode: 'Plan', recoverPrevious: false, language: null, harness: null, backup: { mode: 'create', name: 'my-brain', url: null }, secrets: 'block', scheduledDoctor: false, autoHint: true, review: false });
  assert.deepEqual(parseInstallArguments(['--mode', 'apply', '--backup', 'url:https://github.com/owner/brain.git']).backup, { mode: 'url', name: null, url: 'https://github.com/owner/brain.git' });
  assert.deepEqual(parseInstallArguments(['--mode', 'apply', '--backup=OFF']).backup, { mode: 'off', name: null, url: null });
  assert.deepEqual(parseInstallArguments(['--mode', 'apply', '--backup', 'create']).backup, { mode: 'create', name: null, url: null });
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--backup', 'yes']), /^Error: Invalid --backup value 'yes'; expected create, create:<name>, url:<url>, or off.$/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--backup', 'url:https://user:token@github.com/o/b.git']), /^Error: Invalid --backup URL: /u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--backup', 'create:bad name']), /^Error: Invalid --backup repository name 'bad name'/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--secrets', 'plain']), /^Error: Invalid --secrets value 'plain'; expected vault or block.$/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--review', 'maybe']), /^Error: Invalid --review value 'maybe'; expected on or off.$/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--auto-hint', 'off', '--auto-hint', 'on']), /^Error: The option --auto-hint is given more than once: --auto-hint$/u);
  for (const [flag, value] of [['--backup', 'off'], ['--secrets', 'vault'], ['--scheduled-doctor', 'on'], ['--auto-hint', 'on'], ['--review', 'off']]) {
    assert.throws(() => parseInstallArguments(['--mode', 'verify', flag, value]), new RegExp(`^Error: ${flag} is valid only with --mode plan or apply\\.$`, 'u'));
  }
  assert.deepEqual(parseInstallArguments(['--mode=plan', '--harness', 'kilo']).harness, 'kilo');
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--harness', 'claude-code']), /^Error: Invalid --harness value 'claude-code'; expected claude, kilo, or both\.$/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--language', 'Tur  kish']), /^Error: Invalid --language value 'Tur {2}kish'; /u);
  for (const mode of ['verify', 'finalize']) {
    assert.throws(() => parseInstallArguments(['--mode', mode, '--harness', 'both']), /^Error: --harness is valid only with --mode plan or apply\.$/u);
    assert.throws(() => parseInstallArguments(['--mode', mode, '--language', 'Turkish']), /^Error: --language is valid only with --mode plan or apply\.$/u);
  }
  assert.throws(() => parseInstallArguments([]), /^Error: Missing required argument --mode\./u);
  assert.throws(() => parseInstallArguments(['-Mode', 'Plan']), /^Error: Unknown argument: -Mode$/u);
  assert.throws(() => parseInstallArguments(['--mode', 'upgrade']), /^Error: Invalid --mode value 'upgrade'; expected plan, apply, verify, or finalize\.$/u);
  assert.throws(() => parseInstallArguments(['--mode']), /^Error: Missing a value for --mode\./u);
  assert.deepEqual(parseDoctorArguments([]), { mode: 'Verify', harness: 'Auto' });
  assert.deepEqual(parseDoctorArguments(['--mode=PLAN', '--harness', 'claude-code']), { mode: 'Plan', harness: 'ClaudeCode' });
  assert.deepEqual(parseDoctorArguments(['--harness', 'ClaudeCode']), { mode: 'Verify', harness: 'ClaudeCode' });
  assert.throws(() => parseDoctorArguments(['--mode', 'integrity']), /^Error: Invalid --mode value 'integrity'; expected plan or verify\.$/u);
  assert.throws(() => parseDoctorArguments(['-Harness', 'Kilo']), /^Error: Unknown argument: -Harness$/u);

  const target = newTarget('cli');
  const unknown = runScript(target, installer, ['-Mode', 'Plan']);
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.stderr, 'Unknown argument: -Mode\n');
  const recover = runScript(target, installer, ['--mode', 'plan', '--recover-previous']);
  assert.equal(recover.exitCode, 1);
  assert.equal(recover.stderr, '--recover-previous is valid only with --mode apply.\n');
  assert.deepEqual(entries(target), []);
});

test('Plan with the Kilo harness fails for a missing Kilo CLI or incomplete catalog and only warns about an untested Kilo version', () => {
  const target = newTarget('kilo-gate');
  for (const harness of ['kilo', 'both']) {
    const plan = (kilo) => installWith(target, 'plan', ['--harness', harness], { FIRSTBRAIN_TEST_KILO_EXE: kilo });
    const missing = plan(path.join(scratch, 'missing-kilo.mjs'));
    assert.equal(missing.exitCode, 1, 'Plan accepted a missing Kilo executable.');
    assert.equal(missing.stderr, 'The test Kilo executable override is missing.\n');
    const old = plan(writeKiloMock(scratch, { name: 'old-kilo.mjs', version: '7.4.9' }));
    assert.equal(old.exitCode, 0, old.output);
    assert.match(old.stdout, /^INSTALL PLAN: PASS \(read-only\)\nWARNING: installed Kilo 7\.4\.9 differs from the tested 7\.8\.1; continuing \(the Kilo version is not a hard gate\)\.\n/u);
    const newer = plan(writeKiloMock(scratch, { name: 'newer-kilo.mjs', version: '7.8.8' }));
    assert.equal(newer.exitCode, 0, newer.output);
    assert.match(newer.stdout, /installed Kilo 7\.8\.8 differs/u);
    const catalog = plan(writeKiloMock(scratch, { name: 'missing-model.mjs', models: ['openai/gpt-6-luna', 'openai/gpt-5.6-luna', 'openai/gpt-5.6-sol'] }));
    assert.equal(catalog.exitCode, 1, 'Plan accepted a missing required model alias.');
    assert.equal(catalog.stderr, 'Configured model is unavailable: openai/gpt-6-sol\n');
    const config = plan(writeKiloMock(scratch, { name: 'config-fails.mjs', failConfig: true }));
    assert.equal(config.exitCode, 1);
    assert.equal(config.stderr, 'Kilo rejected the required project configuration.\n');
  }
  // The default (Claude Code only) never runs or requires the Kilo CLI.
  const claudeOnly = install(target, 'plan', { FIRSTBRAIN_TEST_KILO_EXE: path.join(scratch, 'missing-kilo.mjs') });
  assert.equal(claudeOnly.exitCode, 0, claudeOnly.output);
  assert.match(claudeOnly.stdout, /\nKilo harness: disabled \(not checked; install with --harness kilo or both to enable it\)\n/u);
  assert.deepEqual(entries(target), []);
});

test('Fresh install Plan requires no harness CLI and warns about an absent or old Claude Code CLI', () => {
  const target = newTarget('claude-optional');
  const missing = install(target, 'plan', { FIRSTBRAIN_TEST_CLAUDE_EXE: path.join(scratch, 'missing-claude.mjs') });
  assert.equal(missing.exitCode, 0, `Fresh Plan required Claude Code: ${missing.output}`);
  assert.match(missing.stdout, /\nWARNING: Claude Code harness unavailable: The test Claude Code executable override is missing\. Install Claude Code 2\.1\.277 or later before using it\.\n$/u);
  const both = installWith(target, 'plan', ['--harness', 'both'], { FIRSTBRAIN_TEST_CLAUDE_EXE: path.join(scratch, 'missing-claude.mjs') });
  assert.equal(both.exitCode, 0, both.output);
  assert.match(both.stdout, /\nWARNING: Claude Code harness unavailable: .+ Install Claude Code 2\.1\.277 or later before using it; Kilo is unaffected\.\n$/u);
  // With only Kilo, Claude Code is not reported at all.
  const kiloOnly = installWith(target, 'plan', ['--harness', 'kilo'], { FIRSTBRAIN_TEST_CLAUDE_EXE: path.join(scratch, 'missing-claude.mjs') });
  assert.equal(kiloOnly.exitCode, 0, kiloOnly.output);
  assert.doesNotMatch(kiloOnly.stdout, /Claude Code harness/u);
  assert.match(kiloOnly.stdout, /\nHarnesses: kilo \(Kilo\) \(written to \.brain\/config\.json by Apply\)\nKilo harness: CLI, model catalog, and project configuration checked\n/u);
  // Brain-review runs only in Claude Code: off by default for Kilo alone, and on is refused.
  assert.match(kiloOnly.stdout, /\nBrain-review: off\n/u);
  const kiloReview = installWith(target, 'plan', ['--harness', 'kilo', '--review', 'on']);
  assert.equal(kiloReview.exitCode, 1);
  assert.equal(kiloReview.stderr, '--review on needs the Claude Code harness (brain-review runs only in Claude Code); use --harness claude or both, or --review off.\n');
  const old = install(target, 'plan', { FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch, { name: 'claude-old.mjs', versionLine: '2.1.276 (Claude Code)' }) });
  assert.equal(old.exitCode, 0, old.output);
  assert.match(old.stdout, /Claude Code CLI 2\.1\.276 is older than the required 2\.1\.277\./u);
  const current = install(target, 'plan');
  assert.equal(current.exitCode, 0, current.output);
  assert.equal(current.stdout, [
    'INSTALL PLAN: PASS (read-only)',
    `Target (current directory only): ${target}`,
    `Package: ${release}`,
    `Version: ${PACKAGE_VERSION}`,
    'Target state: Fresh',
    `Payload files: ${readJson(release, 'release/manifest.json').files.filter((entry) => entry.installPath).length}`,
    'Required plugin: release/payload/.kilo/plugin/firstbrain.mjs (SHA-256 verified)',
    'Reply language: English (written to .brain/config.json by Apply)',
    'Harnesses: claude (Claude Code) (written to .brain/config.json by Apply)',
    'Kilo harness: disabled (not checked; install with --harness kilo or both to enable it)',
    'Feature choices (written to .brain/config.json by Apply; change them with --backup, --secrets, --scheduled-doctor, --auto-hint, and --review):',
    'WARNING: Backup skipped: the GitHub CLI (gh) is not installed. Install gh and run gh auth login, or pass --backup url:<url>; the installation continues without a backup.',
    'Secrets: vault (credentials the user gives are kept as plain text in secrets/; --secrets block refuses them)',
    'Scheduled doctor: on (daily, read-only; registered by Finalize)',
    'Auto-hint: on (search.autoContext; at most two matching passages, 2,000 characters, per prompt)',
    'Brain-review: on (review.enabled; monthly, hourly check registered by Finalize)',
    'Version marker action: Finalize only, after baseline commit',
    'Claude Code harness: Claude Code CLI 2.1.285 meets the minimum 2.1.277.',
    '',
  ].join('\n'));
  const turkish = installWith(target, 'plan', ['--language', 'Turkish', '--harness', 'both']);
  assert.equal(turkish.exitCode, 0, turkish.output);
  assert.match(turkish.stdout, /\nReply language: Turkish \(written to \.brain\/config\.json by Apply\)\nHarnesses: both \(Claude Code and Kilo\) \(written to \.brain\/config\.json by Apply\)\nKilo harness: CLI, model catalog, and project configuration checked\n/u);
  assert.deepEqual(entries(target), [], 'Fresh Plan mutated the target.');
});

test('Plan with the Kilo harness rejects effective-config override environments without printing their content', () => {
  const target = newTarget('config-override');
  const install = (dir, mode, extra) => installWith(dir, mode, ['--harness', 'both'], extra);
  const content = install(target, 'plan', { KILO_CONFIG_CONTENT: '{"share":"auto","privateToken":"DO_NOT_PRINT_OVERRIDE_SECRET"}' });
  assert.equal(content.exitCode, 1, 'Plan accepted KILO_CONFIG_CONTENT override.');
  assert.doesNotMatch(content.output, /DO_NOT_PRINT_OVERRIDE_SECRET/u);
  assert.equal(content.stderr, 'KILO_CONFIG_CONTENT is unsupported because it can override required project policy.\n');
  for (const [name, message] of [
    ['KILO_PURE', 'KILO_PURE=1 disables the required FirstBrain plugin.'],
    ['KILO_DISABLE_PROJECT_CONFIG', 'KILO_DISABLE_PROJECT_CONFIG prevents effective project policy enforcement.'],
    ['KILO_CONFIG_DIR', 'KILO_CONFIG_DIR is unsupported because it can add overriding project configuration.'],
  ]) {
    const result = install(target, 'plan', { [name]: '1' });
    assert.equal(result.exitCode, 1, `Plan accepted ${name}.`);
    assert.equal(result.stderr, `${message}\n`);
  }
});

test('Plan fails when the required plugin is missing or unhashed', () => {
  const damaged = copyTree(release, path.join(scratch, 'damaged-release'));
  fs.rmSync(path.join(damaged, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs'));
  const target = newTarget('damaged');
  const missing = install(target, 'plan', {}, path.join(damaged, 'scripts', 'install.mjs'));
  assert.equal(missing.exitCode, 1, 'Plan unexpectedly accepted a missing plugin.');
  assert.equal(missing.stderr, 'Release file is missing: release/payload/.kilo/plugin/firstbrain.mjs\n');
  fs.writeFileSync(path.join(damaged, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs'), '// tampered\n');
  const tampered = install(target, 'plan', {}, path.join(damaged, 'scripts', 'install.mjs'));
  assert.equal(tampered.exitCode, 1);
  assert.equal(tampered.stderr, 'Release SHA-256 mismatch: release/payload/.kilo/plugin/firstbrain.mjs\n');
  fs.rmSync(path.join(damaged, 'release', 'manifest.json'));
  const source = install(target, 'plan', {}, path.join(damaged, 'scripts', 'install.mjs'));
  assert.equal(source.stderr, 'Release manifest is missing. This is a source package or incomplete build; run build-release.mjs with the reviewed plugin.\n');
  assert.deepEqual(entries(target), []);
});

test('Package-inside-target path policy fails before mutation', () => {
  const target = newTarget('containment');
  const nested = copyTree(release, path.join(target, 'release-package'));
  const result = install(target, 'plan', {}, path.join(nested, 'scripts', 'install.mjs'));
  assert.equal(result.exitCode, 1, 'Containment plan unexpectedly succeeded.');
  assert.equal(result.stderr, `The package is inside the target. Move the built release outside the target: ${nested}\n`);
  assert.deepEqual(entries(target), ['release-package']);
  const inside = path.join(release, 'docs');
  const reverse = install(inside, 'plan');
  assert.equal(reverse.stderr, `The target is inside the package. Use an external empty target: ${inside}\n`);
  const same = install(release, 'plan');
  assert.equal(same.stderr, 'Package and target paths must be different.\n');
  const root = install(path.parse(scratch).root, 'plan');
  assert.equal(root.stderr, `A drive root cannot be the installation target: ${path.parse(scratch).root}\n`);
});

test('Fresh install refuses to overwrite a non-empty target', () => {
  const target = newTarget('non-empty');
  fs.copyFileSync(path.join(SOURCE_ROOT, 'tests', 'fixtures', 'targets', 'non-empty', 'AGENTS.md'), path.join(target, 'AGENTS.md'));
  const before = fs.readFileSync(path.join(target, 'AGENTS.md'));
  const plan = install(target, 'plan');
  assert.equal(plan.stderr, 'Fresh installation target is not empty. No existing file will be overwritten.\n');
  const result = install(target, 'apply');
  assert.equal(result.exitCode, 1, 'Apply unexpectedly accepted a non-empty target.');
  assert.equal(result.stderr, 'Fresh installation target is not empty. Apply refuses every overwrite.\n');
  assert.deepEqual(fs.readFileSync(path.join(target, 'AGENTS.md')), before, 'Existing AGENTS.md changed.');
  assert.deepEqual(entries(target), ['AGENTS.md']);
  const verify = install(target, 'verify');
  assert.equal(verify.stderr, 'No applied FirstBrain payload exists in the current directory.\n');
  const finalize = install(target, 'finalize');
  assert.equal(finalize.stderr, 'Finalize requires an applied and verified payload.\n');
});

test('Wrong version fails closed without overwrite', () => {
  const target = newTarget('wrong-version');
  fs.copyFileSync(path.join(SOURCE_ROOT, 'tests', 'fixtures', 'targets', 'wrong-version', '.firstbrain-version'), path.join(target, '.firstbrain-version'));
  for (const mode of ['plan', 'apply']) {
    const result = install(target, mode);
    assert.equal(result.exitCode, 1, `${mode} unexpectedly accepted an incompatible version.`);
    assert.equal(result.stderr, "Incompatible brain version '9.9.9' in the current directory. Fresh installation will not overwrite it.\n");
  }
  assert.equal(fs.readFileSync(path.join(target, '.firstbrain-version'), 'utf8').trim(), '9.9.9');
  assert.deepEqual(entries(target), ['.firstbrain-version']);
});

test('A pre-1.0 (Kilo Brain) installation is refused and pointed at the updater', () => {
  const target = newTarget('legacy-marker');
  fs.copyFileSync(path.join(SOURCE_ROOT, 'tests', 'fixtures', 'targets', 'legacy-marker', '.beyin-version'), path.join(target, '.beyin-version'));
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const result = install(target, mode);
    assert.equal(result.exitCode, 1, `${mode} unexpectedly accepted a pre-1.0 installation.`);
    assert.equal(result.stderr, 'The current directory holds a Kilo Brain installation (.beyin-version). Fresh installation will not overwrite it; upgrade it with update.mjs instead.\n');
  }
  assert.equal(fs.readFileSync(path.join(target, '.beyin-version'), 'utf8'), '0.4.2\n');
  assert.deepEqual(entries(target), ['.beyin-version']);
});

test('Apply journals destination before injected partial copy and rolls back completely', () => {
  const target = newTarget('partial-copy');
  const result = install(target, 'apply', { FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES: '8' });
  assert.equal(result.exitCode, 1, 'Injected partial copy unexpectedly succeeded.');
  assert.equal(result.stderr, 'Injected partial-copy failure.\n');
  assert.deepEqual(entries(target), [], 'Partial copy left target content outside rollback coverage.');
  const journalPath = path.join(baseEnv.FIRSTBRAIN_TRANSACTION_ROOT, ...pathKeyDirectory(target), `install-${PACKAGE_VERSION}.json`);
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.status, 'RolledBack');
  assert.equal(journal.error, 'Injected partial-copy failure.');
  // The configuration is written (not copied), so the copy fault hits the first copied file after it.
  const installPaths = readJson(release, 'release/manifest.json').files.filter((entry) => entry.installPath).map((entry) => entry.installPath);
  const configAt = installPaths.indexOf('.brain/config.json');
  assert.ok(configAt === 0 || configAt === 1, `.brain/config.json is install entry ${configAt}`);
  assert.deepEqual(journal.createdFiles, installPaths.slice(0, configAt === 0 ? 2 : 1));
  assert.equal(journal.target, target);
  // A rolled-back journal does not block a new Apply.
  const retry = install(target, 'apply');
  assert.equal(retry.exitCode, 0, retry.output);
  assert.match(retry.stdout, new RegExp(`^INSTALL APPLY: PASS\\nExternal journal: .+install-${PACKAGE_VERSION.replaceAll('.', '\\.')}\\.json\\nExternal backup root: .+\\nReply language: English\\nHarnesses: claude \\(Claude Code\\)\\nWARNING: Backup skipped: .+\\nSecrets: vault .+\\nScheduled doctor: on .+\\nAuto-hint: on .+\\nBrain-review: on .+\\nVersion marker: intentionally absent\\n$`, 'u'));
});

test('An interrupted Apply blocks a new Apply until --recover-previous removes only its recorded paths', () => {
  const target = newTarget('recover');
  const apply = install(target, 'apply');
  assert.equal(apply.exitCode, 0, apply.output);
  const journalPath = /External journal: (.+)\n/u.exec(apply.stdout)[1];
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  journal.status = 'Applying';
  fs.writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  fs.rmSync(path.join(target, '.brain', 'managed', 'installed-manifest.json'));
  writeText(target, 'projects/user-note.md', 'user bytes\n');
  const blocked = install(target, 'apply');
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.stderr, `Fresh installation target is not empty. Apply refuses every overwrite.\n`);
  const recovered = runScript(target, installer, ['--mode', 'apply', '--recover-previous']);
  assert.equal(recovered.exitCode, 1, 'Recovery followed by Apply should still refuse the user file.');
  assert.equal(recovered.stdout, `Recovered prior transaction by removing only its recorded created paths: ${journalPath}\n`);
  assert.equal(recovered.stderr, 'Fresh installation target is not empty. Apply refuses every overwrite.\n');
  assert.deepEqual(entries(target), ['projects']);
  assert.deepEqual(entries(path.join(target, 'projects')), ['user-note.md']);
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).status, 'RolledBack');
  const again = runScript(target, installer, ['--mode', 'apply', '--recover-previous']);
  assert.equal(again.stderr, "Transaction status 'RolledBack' is not recoverable by rollback.\n");

  const fresh = newTarget('recover-fresh');
  const first = install(fresh, 'apply');
  const freshJournal = /External journal: (.+)\n/u.exec(first.stdout)[1];
  const data = JSON.parse(fs.readFileSync(freshJournal, 'utf8'));
  data.status = 'Applying';
  fs.writeFileSync(freshJournal, `${JSON.stringify(data, null, 2)}\n`);
  // The target is empty again (as after a crash before the first copy completed).
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.mkdirSync(fresh);
  const incomplete = install(fresh, 'apply');
  assert.equal(incomplete.stderr, `An incomplete external transaction exists at ${freshJournal}. Inspect it and rerun Apply with --recover-previous.\n`);
  const resumed = runScript(fresh, installer, ['--mode', 'apply', '--recover-previous']);
  assert.equal(resumed.exitCode, 0, resumed.output);
  assert.match(resumed.stdout, /^Recovered prior transaction by removing only its recorded created paths: .+\nINSTALL APPLY: PASS\n/u);
});

// The external state folder of a target (Get-PackagePathKey).
function pathKeyDirectory(target) {
  return [getPackagePathKey(target)];
}

function applyAndVerify(name) {
  const target = newTarget(name);
  for (const mode of ['apply', 'verify']) {
    const result = install(target, mode);
    assert.equal(result.exitCode, 0, `${mode} failed: ${result.output}`);
  }
  return target;
}

test('Fresh Finalize refuses post-Apply staged files and repositories without absorbing or deleting them', () => {
  const target = applyAndVerify('finalize-post-apply');
  const userFile = writeText(target, 'projects/post-apply-user.md', 'post-Apply user bytes\n');
  const repository = path.join(target, 'workspace', 'PostApplyRepository');
  const repositoryFile = writeText(target, 'workspace/PostApplyRepository/source.txt', 'post-Apply repository bytes\n');
  git(repository, ['init', '-q']);
  git(target, ['init', '-q']);
  git(target, ['add', '--', 'projects/post-apply-user.md']);
  const indexHash = sha256(path.join(target, '.git', 'index'));
  const userHash = sha256(userFile);
  const repositoryHash = sha256(repositoryFile);
  const finalize = install(target, 'finalize');
  assert.equal(finalize.exitCode, 1, 'Finalize absorbed content created after Apply.');
  assert.equal(finalize.stderr, 'Fresh-install Finalize refuses a pre-existing staged index.\n');
  assert.equal(sha256(userFile), userHash);
  assert.equal(sha256(repositoryFile), repositoryHash);
  assert.ok(fs.existsSync(path.join(repository, '.git')), 'Rejected Finalize deleted the post-Apply repository.');
  assert.match(git(target, ['diff', '--cached', '--name-only']).stdout, /projects\/post-apply-user\.md/u);
  assert.equal(sha256(path.join(target, '.git', 'index')), indexHash, 'Rejected Finalize changed the exact pre-existing index bytes.');
  assert.equal(git(target, ['ls-files', '--stage', '--', 'workspace/PostApplyRepository']).stdout.trim(), '');
});

test('Fresh Finalize refuses a pre-existing root commit', () => {
  const target = applyAndVerify('finalize-root-commit');
  writeText(target, 'projects/preexisting-root.md', 'pre-existing root commit bytes\n');
  git(target, ['init', '-q']);
  git(target, ['add', '--', 'projects/preexisting-root.md']);
  git(target, ['commit', '-q', '-m', 'pre-existing root commit']);
  const beforeHead = git(target, ['rev-parse', 'HEAD']).stdout.trim();
  const finalize = install(target, 'finalize');
  assert.equal(finalize.exitCode, 1, 'Fresh Finalize accepted a pre-existing root commit.');
  assert.equal(finalize.stderr, 'Fresh-install Finalize refuses a pre-existing Git commit.\n');
  assert.equal(git(target, ['rev-parse', 'HEAD']).stdout.trim(), beforeHead);
  assert.ok(!fs.existsSync(path.join(target, '.firstbrain-version')));
});

test('Fresh Finalize refuses commits retained only by non-current refs', () => {
  const target = applyAndVerify('finalize-noncurrent-ref');
  git(target, ['init', '-q']);
  const emptyTree = spawnSync('git', ['-C', target, 'hash-object', '-t', 'tree', '-w', '--stdin'], { input: '', encoding: 'utf8', windowsHide: true }).stdout.trim();
  assert.match(emptyTree, /^[0-9a-f]{40}$/u);
  const retained = git(target, ['commit-tree', emptyTree, '-m', 'retained non-current commit']).stdout.trim();
  git(target, ['update-ref', 'refs/tags/retained-before-install', retained]);
  const finalize = install(target, 'finalize');
  assert.equal(finalize.exitCode, 1, 'Fresh Finalize accepted a commit reachable from a non-current ref.');
  assert.equal(finalize.stderr, 'Fresh-install Finalize refuses pre-existing Git refs.\n');
  assert.equal(git(target, ['rev-parse', 'refs/tags/retained-before-install']).stdout.trim(), retained);
  assert.ok(!fs.existsSync(path.join(target, '.firstbrain-version')));
});

test('Finalize requires a verified journal and an applied payload', () => {
  const target = newTarget('finalize-before-verify');
  assert.equal(install(target, 'apply').exitCode, 0);
  const early = install(target, 'finalize');
  assert.equal(early.exitCode, 1);
  assert.equal(early.stderr, 'Verify must complete before Finalize. Current transaction status: Applied\n');
  const journalPath = path.join(baseEnv.FIRSTBRAIN_TRANSACTION_ROOT, ...pathKeyDirectory(target), `install-${PACKAGE_VERSION}.json`);
  fs.rmSync(journalPath);
  const missing = install(target, 'finalize');
  assert.equal(missing.stderr, 'External install transaction journal is missing.\n');
  assert.ok(!fs.existsSync(path.join(target, '.git')));
});

test('Exact marker without committed Git baseline fails Verify and Finalize', () => {
  const target = newTarget('marker-only');
  assert.equal(install(target, 'apply').exitCode, 0);
  writeText(target, '.firstbrain-version', `${PACKAGE_VERSION}\n`);
  const verify = install(target, 'verify');
  assert.equal(verify.exitCode, 1, 'Verify accepted a marker without Git baseline.');
  assert.equal(verify.stderr, 'Finalized version marker requires a local Git repository.\n');
  const finalize = install(target, 'finalize');
  assert.equal(finalize.exitCode, 1, 'Finalize accepted a marker without Git baseline.');
});

test('Exact marker with mismatched HEAD version fails closed', () => {
  const target = newTarget('damaged-baseline');
  assert.equal(install(target, 'apply').exitCode, 0);
  git(target, ['init', '-q']);
  writeText(target, '.firstbrain-version', '9.9.9\n');
  git(target, ['add', '--', '.firstbrain-version']);
  git(target, ['commit', '-q', '-m', 'damaged baseline']);
  writeText(target, '.firstbrain-version', `${PACKAGE_VERSION}\n`);
  for (const mode of ['verify', 'finalize']) {
    const result = install(target, mode);
    assert.equal(result.exitCode, 1, `${mode} accepted mismatched HEAD:.firstbrain-version.`);
    assert.equal(result.stderr, 'HEAD:.firstbrain-version does not match the finalized marker.\n');
  }
});

test('Plan rejects a junction or reparse-point target before mutation (Windows)', { skip: isWindows ? false : 'POSIX processes start in the physical directory, so a linked target is never seen' }, () => {
  const real = newTarget('junction-real');
  const junction = path.join(scratch, 'targets', 'junction-target');
  fs.symlinkSync(real, junction, 'junction');
  const result = install(junction, 'plan');
  assert.equal(result.exitCode, 1, 'Plan accepted a reparse-point target.');
  assert.equal(result.stderr, `Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ${junction}\n`);
  assert.deepEqual(entries(real), []);
});

// Node resolves the main module to its real path; the scripts must still see a link on the way to the
// release and refuse it.
test('install and the package doctor refuse a release reached through a junction or symbolic link', () => {
  const link = path.join(scratch, 'linked-release');
  fs.symlinkSync(release, link, isWindows ? 'junction' : 'dir');
  try {
    const target = newTarget('linked-release');
    const message = `Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ${link}\n`;
    const runs = [
      ['install.mjs', ['--mode', 'plan']],
      ['install.mjs', ['--mode', 'apply']],
      ['doctor.mjs', ['--mode', 'plan']],
      ['doctor.mjs', ['--mode', 'verify']],
    ];
    for (const [script, args] of runs) {
      const result = runScript(target, path.join(link, 'scripts', script), args);
      assert.equal(result.exitCode, 1, `${script} ${args.join(' ')} accepted a linked release: ${result.output}`);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, message);
    }
    // A relative spelling through the link is refused the same way.
    const relative = runScript(target, path.relative(target, path.join(link, 'scripts', 'install.mjs')), ['--mode', 'plan']);
    assert.equal(relative.exitCode, 1, relative.output);
    assert.equal(relative.stderr, message);
    assert.deepEqual(entries(target), [], 'A refused run mutated the target.');
    // The real release path still works.
    assert.equal(install(target, 'plan').exitCode, 0);
  } finally {
    fs.rmSync(link, { force: true, recursive: false });
  }
});

// Fakes an older Node for the child process: the Node version gate must refuse with exit 1 before any work.
const OLD_NODE_PRELOAD = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.10.0' } });")}`;

test('a Node.js older than 20.11 is refused with exit 1 before any work', () => {
  const target = newTarget('old-node');
  const doctor = path.join(release, 'scripts', 'doctor.mjs');
  const runs = [[installer, ['--mode', 'apply']], [installer, ['--mode', 'bogus']], [doctor, ['--mode', 'verify']]];
  for (const [script, args] of runs) {
    const result = spawnSync(process.execPath, ['--import', OLD_NODE_PRELOAD, script, ...args], { cwd: target, env: baseEnv, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1, `${path.basename(script)} ${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Node.js 20.11 or later is required.\n');
  }
  assert.deepEqual(entries(target), [], 'The refused run mutated the target.');
  // import.meta.filename and import.meta.dirname do not exist before Node 20.11; an entry check built on
  // them skipped main and exited 0 without output, so the gate could never refuse. Only import.meta.url
  // may locate the scripts.
  for (const file of ['scripts/install.mjs', 'scripts/doctor.mjs', 'scripts/build-release.mjs', 'scripts/lib/package-common.mjs', 'scripts/lib/compat.mjs']) {
    assert.doesNotMatch(fs.readFileSync(path.join(release, ...file.split('/')), 'utf8'), /import\.meta\.(?:filename|dirname)/u, file);
  }
  // A real older Node, when one is provided (for example a portable Node 18 or 20.10).
  const oldNode = process.env.FIRSTBRAIN_TEST_OLD_NODE;
  if (oldNode) {
    for (const [script, args] of runs) {
      const result = spawnSync(oldNode, [script, ...args], { cwd: target, env: baseEnv, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 1, `${oldNode} ${path.basename(script)}: ${result.stdout}${result.stderr}`);
      assert.equal(result.stderr, 'Node.js 20.11 or later is required.\n');
    }
    assert.deepEqual(entries(target), []);
  }
});

// The InstallDoctor lifecycle: one target goes through Plan, Apply, Verify, and Finalize, and the
// later cases run against the finalized vault.
let lifecycleTarget;

// It is installed with both harnesses (--harness both), so the Kilo checks are covered too.
test('Plan uses only the current working directory', () => {
  lifecycleTarget = newTarget('lifecycle');
  const result = installWith(lifecycleTarget, 'plan', ['--harness', 'both']);
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(result.stdout.includes(`Target (current directory only): ${lifecycleTarget}\n`));
  assert.deepEqual(entries(lifecycleTarget), [], 'Plan mutated the target.');
});

test('Apply copies payload but withholds version and Git', () => {
  const result = installWith(lifecycleTarget, 'apply', ['--harness', 'both']);
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(!fs.existsSync(path.join(lifecycleTarget, 'generated-images')), 'Apply created an owner-specific generated-images folder.');
  for (const relative of ['AGENTS.md', 'templates/Note.md', '.kilo/plugin/firstbrain.mjs', 'CLAUDE.md', '.claude/settings.json',
    '.brain/runtime/claude/brain-claude.mjs', '.brain/managed/installed-manifest.json', '.brain/managed/scripts/brain-doctor.mjs',
    '.brain/runtime/doctor/brain-doctor-core.mjs']) {
    assert.ok(fs.statSync(path.join(lifecycleTarget, ...relative.split('/'))).isFile(), `${relative} is missing.`);
  }
  const manifest = readJson(release, 'release/manifest.json');
  const installed = readJson(lifecycleTarget, '.brain/managed/installed-manifest.json');
  assert.equal(installed.version, PACKAGE_VERSION);
  assert.equal(installed.package, 'firstbrain');
  assert.match(installed.installedAtUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/u);
  assert.deepEqual(installed.files, manifest.files.filter((entry) => entry.managed).map((entry) => ({ path: entry.installPath, sha256: entry.sha256, size: entry.size })));
  for (const entry of manifest.files.filter((item) => item.installPath && item.installPath !== '.brain/config.json')) {
    assert.equal(sha256(path.join(lifecycleTarget, ...entry.installPath.split('/'))), entry.sha256, entry.installPath);
  }
  // The configuration is the payload configuration plus the reply language line, both harnesses on,
  // and the default feature choices (the backup is skipped: the test GitHub CLI is not installed).
  const payloadConfig = fs.readFileSync(path.join(release, 'release', 'payload', '.brain', 'config.json'), 'utf8');
  assert.equal(fs.readFileSync(path.join(lifecycleTarget, '.brain', 'config.json'), 'utf8'),
    payloadConfig.replace(`"brainVersion": "${PACKAGE_VERSION}",\n`, `"brainVersion": "${PACKAGE_VERSION}",\n  "language": "English",\n`).replace('"kilo": {\n      "enabled": false', '"kilo": {\n      "enabled": true')
      .replace(/\n\}\n$/u, ',\n  "secrets": {\n    "mode": "vault"\n  },\n  "search": {\n    "autoContext": true\n  },\n  "review": {\n    "enabled": true\n  }\n}\n'));
  // Besides the payload: the installed manifest and the feature-offer record (ignored by Git).
  assert.equal(listFiles(lifecycleTarget).length, manifest.files.filter((entry) => entry.installPath).length + 2, 'Apply copied files outside the payload.');
  const offer = readJson(lifecycleTarget, '.brain/runtime/state/feature-offer.json');
  assert.deepEqual([offer.schemaVersion, offer.status, offer.version], [1, 'chosen-at-install', PACKAGE_VERSION]);
  assert.deepEqual(offer.choices, { backup: false, backupRepository: null, secrets: 'vault', scheduledDoctor: true, autoHint: true, review: true });
  const config = readJson(lifecycleTarget, '.brain/config.json');
  assert.equal(config.brainVersion, PACKAGE_VERSION);
  assert.equal(config.language, 'English');
  assert.equal(config.harnesses.kilo.enabled, true);
  assert.equal(config.harnesses.claudeCode.enabled, true);
  assert.ok(!fs.existsSync(path.join(lifecycleTarget, '.firstbrain-version')), 'Apply copied the version marker too early.');
  assert.ok(!fs.existsSync(path.join(lifecycleTarget, '.git')), 'Apply initialized Git before finalization.');
  assert.ok(fs.statSync(baseEnv.FIRSTBRAIN_TRANSACTION_ROOT).isDirectory());
  assert.ok(fs.statSync(baseEnv.FIRSTBRAIN_BACKUP_ROOT).isDirectory());
  const journal = JSON.parse(fs.readFileSync(/External journal: (.+)\n/u.exec(result.stdout)[1], 'utf8'));
  assert.deepEqual(Object.keys(journal), ['schemaVersion', 'package', 'version', 'operation', 'target', 'status', 'startedUtc', 'updatedUtc', 'backupRoot', 'createdFiles', 'createdDirectories', 'language', 'harness', 'choices']);
  assert.deepEqual([journal.package, journal.language, journal.harness], ['firstbrain', 'English', 'both']);
  assert.deepEqual(journal.choices, { backup: 'skipped', backupRepository: null, secrets: 'vault', scheduledDoctor: true, autoHint: true, review: true });
  assert.equal(journal.createdFiles.at(-2), '.brain/runtime/state/feature-offer.json');
  assert.equal(journal.status, 'Applied');
  assert.equal(journal.operation, 'install');
  assert.equal(journal.createdFiles.at(-1), '.brain/managed/installed-manifest.json');
});

test('Verify accepts applied payload while marker remains absent', () => {
  const result = install(lifecycleTarget, 'verify');
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.stdout, [
    'INSTALL VERIFY: PASS (target read-only)',
    'Target state: Applied',
    'Release hashes, installed hashes, plugin, config, version state, and no-remote policy passed.',
    'Kilo harness: enabled; CLI, model catalog, and project configuration passed',
    'Claude Code harness: Claude Code CLI 2.1.285 meets the minimum 2.1.277.',
    '',
  ].join('\n'));
  assert.ok(!fs.existsSync(path.join(lifecycleTarget, '.firstbrain-version')), 'Verify wrote the version marker.');
});

test('Finalize creates local baseline and writes version last', () => {
  const result = install(lifecycleTarget, 'finalize');
  assert.equal(result.exitCode, 0, result.output);
  const head = git(lifecycleTarget, ['rev-parse', 'HEAD']).stdout.trim();
  assert.match(result.stdout, new RegExp(`^INSTALL FINALIZE: PASS\\nBaseline commit: ${head}\\nGit remotes: 0\\nVersion marker: ${PACKAGE_VERSION.replaceAll('.', '\\.')} \\(final target write\\)\\nScheduled doctor: registered \\(task=.+ daily=09:00\\)\\nBrain-review schedule: registered \\(task=.+ hourly\\)\\n$`, 'u'));
  const marker = path.join(lifecycleTarget, '.firstbrain-version');
  assert.equal(fs.readFileSync(marker, 'utf8'), `${PACKAGE_VERSION}\n`);
  const markerTime = fs.statSync(marker).mtimeMs;
  const newer = listFiles(lifecycleTarget).filter((file) => fs.statSync(file).mtimeMs > markerTime);
  assert.deepEqual(newer, [], 'Version marker was not the final target filesystem write.');
  assert.equal(git(lifecycleTarget, ['remote']).stdout.trim(), '', 'Installer configured a Git remote.');
  assert.equal(git(lifecycleTarget, ['show', 'HEAD:.firstbrain-version']).stdout.trim(), PACKAGE_VERSION);
  assert.equal(git(lifecycleTarget, ['status', '--porcelain']).stdout.trim(), '', 'Finalized working tree is not clean.');
  assert.equal(git(lifecycleTarget, ['rev-list', '--count', 'HEAD']).stdout.trim(), '1');
  assert.equal(git(lifecycleTarget, ['log', '--format=%s|%an <%ae>']).stdout.trim(), `Install FirstBrain ${PACKAGE_VERSION} baseline|FirstBrain Installer <firstbrain@localhost>`);
  const journal = JSON.parse(fs.readFileSync(path.join(baseEnv.FIRSTBRAIN_TRANSACTION_ROOT, ...pathKeyDirectory(lifecycleTarget), `install-${PACKAGE_VERSION}.json`), 'utf8'));
  assert.equal(journal.status, 'Complete');
});

test('Apply, Verify, and Finalize are idempotent after installation', () => {
  const beforeDigest = targetDigest(lifecycleTarget);
  const beforeHead = git(lifecycleTarget, ['rev-parse', 'HEAD']).stdout.trim();
  const apply = install(lifecycleTarget, 'apply');
  assert.equal(apply.stdout, 'INSTALL APPLY: NO-OP (exact healthy version already installed)\n');
  const verify = install(lifecycleTarget, 'verify');
  assert.equal(verify.exitCode, 0, verify.output);
  assert.match(verify.stdout, /\nTarget state: Installed\n/u);
  const finalize = install(lifecycleTarget, 'finalize');
  assert.equal(finalize.stdout, `INSTALL FINALIZE: NO-OP (already finalized at ${beforeHead})\n`);
  const plan = install(lifecycleTarget, 'plan');
  assert.equal(plan.exitCode, 0, plan.output);
  assert.match(plan.stdout, /\nTarget state: Installed\n/u);
  assert.equal(targetDigest(lifecycleTarget), beforeDigest, 'Idempotent stages changed installed files.');
  assert.equal(git(lifecycleTarget, ['rev-parse', 'HEAD']).stdout.trim(), beforeHead, 'Idempotent stages created another commit.');
  writeText(lifecycleTarget, 'projects/uncommitted.md', 'uncommitted\n');
  const dirty = install(lifecycleTarget, 'finalize');
  assert.equal(dirty.stderr, 'Existing installation is not clean; idempotent finalization will not commit unrelated changes.\n');
  fs.rmSync(path.join(lifecycleTarget, 'projects', 'uncommitted.md'));
});

test('Package doctor verifies the installed vault against the release', () => {
  writePluginHealth(lifecycleTarget);
  const doctor = path.join(release, 'scripts', 'doctor.mjs');
  const plan = runScript(lifecycleTarget, doctor, ['--mode', 'plan', '--harness', 'claude-code']);
  assert.equal(plan.exitCode, 0, plan.output);
  assert.equal(plan.stdout, [
    'PACKAGE DOCTOR PLAN: PASS (read-only)',
    `Target (current directory only): ${lifecycleTarget}`,
    'Harness selection: ClaudeCode (Auto uses ClaudeCode when CLAUDECODE=1, otherwise Kilo)',
    'Checks: release hashes, installed hashes, version, accepted config and harnesses, Kilo plugin (when enabled), Claude Code adapter (when enabled), portable folders, Git baseline, zero remotes, status, runtime hygiene.',
    '',
  ].join('\n'));
  const result = runScript(lifecycleTarget, doctor, []);
  assert.equal(result.exitCode, 0, `Package doctor failed: ${result.output}`);
  assert.match(result.stdout, /^FirstBrain doctor verification\nTarget: .+\nInstalled version: \d+\.\d+\.\d+ \(official release bytes\)\n/u);
  assert.match(result.stdout, /\nVERDICT: HEALTHY\nPACKAGE DOCTOR: PASS\n$/u);

  const unhealthy = runScript(lifecycleTarget, doctor, ['--mode', 'verify'], { KILO_PURE: '1' });
  assert.equal(unhealthy.exitCode, 1);
  assert.match(unhealthy.stdout, /\nVERDICT: FAILED\n$/u);
  assert.doesNotMatch(unhealthy.stdout, /PACKAGE DOCTOR: PASS/u);

  const agents = path.join(lifecycleTarget, 'AGENTS.md');
  const original = fs.readFileSync(agents);
  try {
    fs.appendFileSync(agents, '\nTampered.\n');
    const tampered = runScript(lifecycleTarget, doctor, ['--mode', 'verify']);
    assert.equal(tampered.exitCode, 1);
    assert.equal(tampered.stdout, '');
    assert.equal(tampered.stderr, 'Installed payload SHA-256 mismatch: AGENTS.md\n');
  } finally {
    fs.writeFileSync(agents, original);
  }
  const pending = writeText(lifecycleTarget, '.brain/runtime/state/dev-overlay-pending.json', '{}\n');
  try {
    const blocked = runScript(lifecycleTarget, doctor, ['--mode', 'verify']);
    assert.equal(blocked.stderr, 'DEV overlay pending transaction requires explicit recovery (local-update.mjs --mode rollback).\n');
  } finally {
    fs.rmSync(pending);
  }
  const wrongArgument = runScript(lifecycleTarget, doctor, ['-Mode', 'Plan']);
  assert.equal(wrongArgument.exitCode, 1);
  assert.equal(wrongArgument.stderr, 'Unknown argument: -Mode\n');
  const fresh = newTarget('doctor-fresh');
  const notInstalled = runScript(fresh, doctor, []);
  assert.equal(notInstalled.exitCode, 1);
  assert.match(notInstalled.stderr, /^Required JSON file is missing: .+installed-manifest\.json\n$/u);
});

function withConfig(mutate, callback) {
  const configPath = path.join(lifecycleTarget, '.brain', 'config.json');
  const original = fs.readFileSync(configPath);
  try {
    updateConfig(lifecycleTarget, mutate);
    return callback();
  } finally {
    fs.writeFileSync(configPath, original);
  }
}

test('Installer Verify rejects a configuration with both harnesses disabled or invalid harness values', () => {
  withConfig((config) => { config.harnesses.kilo.enabled = false; config.harnesses.claudeCode.enabled = false; }, () => {
    const verify = install(lifecycleTarget, 'verify');
    assert.equal(verify.exitCode, 1);
    assert.equal(verify.stderr, 'Installed configuration violates accepted requirements: at least one harness must be enabled\n');
  });
  for (const [name, value, failure] of [
    ['summaryModel', 'gpt-6', 'Claude Code models must be Claude aliases or claude- model IDs'],
    ['compileModel', 'Opus', 'Claude Code models must be Claude aliases or claude- model IDs'],
    ['useExistingClaudeAuthentication', false, 'Claude Code must use the existing Claude login'],
    ['summaryMinCharacters', 24001, 'summaryMinCharacters must be an integer from 0 through 24000'],
    ['summaryMinCharacters', '6000', 'summaryMinCharacters must be an integer from 0 through 24000'],
  ]) {
    withConfig((config) => { config.harnesses.claudeCode[name] = value; }, () => {
      const verify = install(lifecycleTarget, 'verify');
      assert.equal(verify.exitCode, 1, `Installer accepted invalid harnesses.claudeCode.${name}.`);
      assert.equal(verify.stderr, `Installed configuration violates accepted requirements: ${failure}\n`);
    });
  }
});

test('Installer Verify validates exact custom configured model references', () => {
  withConfig((config) => { config.models.summary = 'custom-provider/summary-model'; config.models.compile = 'other-provider/compile-model'; }, () => {
    const available = install(lifecycleTarget, 'verify', { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { name: 'custom-models.mjs', models: ['custom-provider/summary-model', 'other-provider/compile-model'] }) });
    assert.equal(available.exitCode, 0, `Installer rejected available custom models: ${available.output}`);
    const missing = install(lifecycleTarget, 'verify', { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { name: 'custom-model-missing.mjs', models: ['custom-provider/summary-model'] }) });
    assert.equal(missing.exitCode, 1, 'Installer accepted an unavailable configured compile model.');
    assert.equal(missing.stderr, 'Configured model is unavailable: other-provider/compile-model\n');
  });
});

test('Installer Verify rejects every tampered fixed Git invariant', () => {
  for (const [name, value] of [
    ['localOnly', false], ['allowRemote', true], ['baselineCommitOnInstall', false],
    ['manualCommitsRequireExplicitRequest', false], ['automaticCheckpoint', false], ['maxAutomaticCheckpointsPerLocalDay', 2],
  ]) {
    withConfig((config) => { config.git[name] = value; }, () => {
      const verify = install(lifecycleTarget, 'verify');
      assert.equal(verify.exitCode, 1, `Installer accepted tampered Git invariant ${name}.`);
      assert.equal(verify.stderr, 'Installed configuration violates accepted requirements: all fixed local Git checkpoint invariants\n');
    });
  }
  const verify = install(lifecycleTarget, 'verify');
  assert.equal(verify.exitCode, 0, verify.output);
});

test('Installer Verify rejects a Git remote and a tampered managed file of a finalized vault', () => {
  git(lifecycleTarget, ['remote', 'add', 'origin', 'https://example.com/owner/brain.git']);
  try {
    const remote = install(lifecycleTarget, 'verify');
    assert.equal(remote.stderr, 'Git remotes are forbidden: origin\n');
  } finally {
    git(lifecycleTarget, ['remote', 'remove', 'origin']);
  }
  const settings = path.join(lifecycleTarget, '.claude', 'settings.json');
  const original = fs.readFileSync(settings);
  try {
    fs.appendFileSync(settings, '\n');
    const tampered = install(lifecycleTarget, 'verify');
    assert.equal(tampered.stderr, 'Installed payload SHA-256 mismatch: .claude/settings.json\n');
  } finally {
    fs.writeFileSync(settings, original);
  }
  assert.equal(install(lifecycleTarget, 'verify').exitCode, 0);
});

test('A default installation enables only Claude Code, needs no Kilo CLI, and writes the chosen reply language', () => {
  const target = newTarget('claude-default');
  const noKilo = { FIRSTBRAIN_TEST_KILO_EXE: path.join(scratch, 'no-kilo-installed.mjs') };
  for (const mode of ['plan', 'apply']) {
    const result = installWith(target, mode, ['--language', 'Turkish'], noKilo);
    assert.equal(result.exitCode, 0, `${mode} failed: ${result.output}`);
  }
  const config = readJson(target, '.brain/config.json');
  assert.deepEqual(Object.keys(config).slice(0, 4), ['$schema', 'schemaVersion', 'brainVersion', 'language']);
  assert.equal(config.language, 'Turkish');
  assert.deepEqual([config.harnesses.kilo.enabled, config.harnesses.claudeCode.enabled], [false, true]);
  const verify = install(target, 'verify', noKilo);
  assert.equal(verify.exitCode, 0, verify.output);
  assert.match(verify.stdout, /\nKilo harness: disabled \(not checked\)\nClaude Code harness: /u);
  const finalize = install(target, 'finalize', noKilo);
  assert.equal(finalize.exitCode, 0, finalize.output);
  assert.equal(fs.readFileSync(path.join(target, '.firstbrain-version'), 'utf8'), `${PACKAGE_VERSION}\n`);
  assert.ok(!fs.existsSync(path.join(target, '.beyin-version')));
  const doctor = runScript(target, path.join(target, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify'], noKilo);
  assert.equal(doctor.exitCode, 0, doctor.output);
  assert.match(doctor.stdout, /\nActive harness: ClaudeCode \(Kilo disabled\)|\nEnabled harnesses: claudeCode\n/u);
  assert.match(doctor.stdout, /\nVERDICT: HEALTHY\n$/u);
  // A configuration edited to another harness selection or reply language is still accepted.
  updateConfig(target, (value) => { value.language = 'English'; });
  assert.equal(install(target, 'verify', noKilo).exitCode, 0);
});

// --- Feature choices: the GitHub backup, the schedules, and every feature turned off ---

function schedulerLog(name) {
  const file = path.join(scratch, `${name}-scheduler.log`);
  fs.writeFileSync(file, '');
  return file;
}

function schedulerEntries(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function ghCalls(gh) {
  return fs.existsSync(gh.log) ? fs.readFileSync(gh.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

test('The default installation creates a private GitHub backup with gh and registers both schedules', () => {
  const target = newTarget('gh-create');
  const repository = `octo-user/${path.basename(target)}-backup`;
  const gh = writeGhMock(scratch, {}, { name: 'gh-create.mjs' });
  const log = schedulerLog('gh-create');
  const extra = { FIRSTBRAIN_TEST_GH_EXE: gh.file, FIRSTBRAIN_TEST_SCHEDULER_LOG: log };
  const plan = install(target, 'plan', extra);
  assert.equal(plan.exitCode, 0, plan.output);
  assert.ok(plan.stdout.includes(`\nBackup: on; Apply creates the private GitHub repository ${repository} with gh as git.backup (remote "backup"); the daily checkpoint pushes to it\n`), plan.stdout);
  assert.ok(!ghCalls(gh).some((args) => args[1] === 'create'), 'Plan created a repository.');
  assert.deepEqual(entries(target), []);
  const apply = install(target, 'apply', extra);
  assert.equal(apply.exitCode, 0, apply.output);
  assert.match(apply.stdout, new RegExp(`\\nBackup: on \\(created the private GitHub repository ${repository}, remote "backup"\\); the first daily checkpoint adds the remote and pushes\\.`, 'u'));
  const creates = ghCalls(gh).filter((args) => args[0] === 'repo' && args[1] === 'create');
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].slice(0, 4), ['repo', 'create', repository, '--private']);
  const config = readJson(target, '.brain/config.json');
  assert.deepEqual(config.git.backup, { enabled: true, remote: 'backup', url: `https://github.com/${repository}.git`, pushAfterCheckpoint: true });
  assert.deepEqual([config.secrets, config.search, config.review], [{ mode: 'vault' }, { autoContext: true }, { enabled: true }]);
  assert.equal(readJson(target, '.brain/runtime/state/feature-offer.json').choices.backup, true);
  assert.equal(install(target, 'verify', extra).exitCode, 0);
  const finalize = install(target, 'finalize', extra);
  assert.equal(finalize.exitCode, 0, finalize.output);
  assert.match(finalize.stdout, /\nGit remotes: 0\n.*\nBackup remote: "backup" from git\.backup; the first daily checkpoint adds it and pushes\nScheduled doctor: registered \(task=.+ daily=09:00\)\nBrain-review schedule: registered \(task=.+ hourly\)\n$/u);
  assert.equal(git(target, ['remote']).stdout.trim(), '', 'Finalize added a remote; only the checkpoint does.');
  assert.deepEqual(schedulerEntries(log).map((entry) => [entry.action, entry.platform]), [['register', process.platform], ['register', process.platform]]);
  assert.match(schedulerEntries(log)[0].taskName, /doctor/u);
  assert.match(schedulerEntries(log)[1].taskName, /review/u);
  // The vault doctor reports the private repository, and a public one as a warning only.
  writePluginHealth(target);
  const doctorScript = path.join(target, '.brain', 'managed', 'scripts', 'brain-doctor.mjs');
  const privateRow = runScript(target, doctorScript, ['--mode', 'verify', '--harness', 'claude-code'], extra);
  assert.equal(privateRow.exitCode, 0, privateRow.output);
  assert.match(privateRow.stdout, new RegExp(`\\nBackup repository visibility +PASS +The backup repository ${repository} is private\\.`, 'u'));
  const state = JSON.parse(fs.readFileSync(gh.statePath, 'utf8'));
  state.repos[repository].visibility = 'PUBLIC';
  fs.writeFileSync(gh.statePath, JSON.stringify(state));
  const publicRow = runScript(target, doctorScript, ['--mode', 'verify', '--harness', 'claude-code'], extra);
  assert.equal(publicRow.exitCode, 0, publicRow.output);
  assert.match(publicRow.stdout, new RegExp(`\\nBackup repository visibility +WARN +The backup repository ${repository} is PUBLIC`, 'u'));
  assert.match(publicRow.stdout, /\nVERDICT: HEALTHY\n$/u);
});

test('The backup reuses a private repository, uses the SSH URL gh is set up for, and skips a public one', () => {
  const reuse = newTarget('gh-reuse');
  const gh = writeGhMock(scratch, { protocol: 'ssh', repos: { 'octo-user/my-brain': { visibility: 'PRIVATE' }, 'octo-user/open-brain': { visibility: 'PUBLIC' } } }, { name: 'gh-reuse.mjs' });
  const extra = { FIRSTBRAIN_TEST_GH_EXE: gh.file };
  const plan = installWith(reuse, 'plan', ['--backup', 'create:my-brain'], extra);
  assert.match(plan.stdout, /\nBackup: on; reuse the existing private GitHub repository octo-user\/my-brain as git\.backup/u);
  const apply = installWith(reuse, 'apply', ['--backup', 'create:my-brain'], extra);
  assert.equal(apply.exitCode, 0, apply.output);
  assert.match(apply.stdout, /\nBackup: on \(reused the private GitHub repository octo-user\/my-brain, remote "backup"\)/u);
  assert.equal(readJson(reuse, '.brain/config.json').git.backup.url, 'git@github.com:octo-user/my-brain.git');
  assert.ok(!ghCalls(gh).some((args) => args[1] === 'create'), 'An existing repository was created again.');

  for (const [name, option] of [['gh-public-create', 'create:open-brain'], ['gh-public-url', 'url:https://github.com/octo-user/open-brain.git']]) {
    const target = newTarget(name);
    const result = installWith(target, 'apply', ['--backup', option], extra);
    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.stdout, /\nWARNING: Backup skipped: the (?:supplied )?GitHub repository octo-user\/open-brain (?:already exists and )?is public/u);
    assert.equal(readJson(target, '.brain/config.json').git.backup, undefined);
  }
});

test('Without a logged-in gh, or when gh repo create fails, the backup is skipped and the installation still succeeds', () => {
  for (const [name, state, warning] of [
    ['gh-logged-out', { authenticated: false }, /\nWARNING: Backup skipped: gh is not logged in to github\.com \(run gh auth login\)\. /u],
    ['gh-create-fails', { failCreate: true }, /\nWARNING: Backup skipped: gh repo create failed: HTTP 422: name already exists on this account\. /u],
  ]) {
    const target = newTarget(name);
    const gh = writeGhMock(scratch, state, { name: `${name}.mjs` });
    const extra = { FIRSTBRAIN_TEST_GH_EXE: gh.file };
    for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
      const result = install(target, mode, extra);
      assert.equal(result.exitCode, 0, `${mode} failed: ${result.output}`);
      if (mode === 'apply') assert.match(result.stdout, warning);
    }
    assert.equal(readJson(target, '.brain/config.json').git.backup, undefined);
    assert.equal(readJson(target, '.brain/runtime/state/feature-offer.json').choices.backup, false);
  }
});

test('Every feature can be turned off, and a supplied URL becomes git.backup without gh', () => {
  const target = newTarget('all-off');
  const log = schedulerLog('all-off');
  const gh = writeGhMock(scratch, {}, { name: 'gh-all-off.mjs' });
  const extra = { FIRSTBRAIN_TEST_GH_EXE: gh.file, FIRSTBRAIN_TEST_SCHEDULER_LOG: log };
  const off = ['--backup', 'off', '--secrets', 'block', '--scheduled-doctor', 'off', '--auto-hint', 'off', '--review', 'off'];
  const plan = installWith(target, 'plan', off, extra);
  assert.match(plan.stdout, /\nBackup: off \(--backup off; set git\.backup in \.brain\/config\.json later to enable it\)\nSecrets: block \(credential material is refused in every persisted text\)\nScheduled doctor: off\nAuto-hint: off \(search\.autoContext\)\nBrain-review: off\n/u);
  assert.equal(installWith(target, 'apply', off, extra).exitCode, 0);
  const config = readJson(target, '.brain/config.json');
  assert.equal(config.git.backup, undefined);
  assert.deepEqual([config.secrets, config.search, config.review], [{ mode: 'block' }, { autoContext: false }, { enabled: false }]);
  assert.equal(install(target, 'verify', extra).exitCode, 0);
  const finalize = install(target, 'finalize', extra);
  assert.equal(finalize.exitCode, 0, finalize.output);
  assert.match(finalize.stdout, /\nScheduled doctor: off\nBrain-review schedule: off\n$/u);
  assert.deepEqual(schedulerEntries(log), []);
  assert.deepEqual(ghCalls(gh), [], 'gh was called although the backup is off.');

  const url = newTarget('backup-url');
  const bare = path.join(scratch, 'backup-url.git');
  git(scratch, ['init', '-q', '--bare', bare]);
  const apply = installWith(url, 'apply', ['--backup', `url:${bare}`], { FIRSTBRAIN_TEST_GH_EXE: gh.file });
  assert.equal(apply.exitCode, 0, apply.output);
  assert.match(apply.stdout, /\nBackup: on \(the supplied repository URL, remote "backup"\); the first daily checkpoint adds the remote and pushes\n/u);
  assert.deepEqual(readJson(url, '.brain/config.json').git.backup, { enabled: true, remote: 'backup', url: bare, pushAfterCheckpoint: true });
  assert.doesNotMatch(apply.output, new RegExp(bare.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&'), 'u'), 'Apply printed the backup URL.');
});

test('A failed schedule registration is a warning with the manual command, and Finalize still passes', () => {
  const target = applyAndVerify('schedule-fails');
  // A scheduler log in a missing directory makes the simulated registration fail.
  const result = install(target, 'finalize', { FIRSTBRAIN_TEST_SCHEDULER_LOG: path.join(scratch, 'missing-directory', 'scheduler.log') });
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.stdout, /\nWARNING: Scheduled doctor not registered: .+\. Register it later from the vault root: node \.brain\/managed\/scripts\/brain-doctor\.mjs --mode register-schedule\n/u);
  assert.match(result.stdout, /\nWARNING: Brain-review schedule not registered: .+\. Register it later from the vault root: node \.brain\/runtime\/claude\/brain-claude\.mjs review register-schedule\n$/u);
  assert.equal(fs.readFileSync(path.join(target, '.firstbrain-version'), 'utf8'), `${PACKAGE_VERSION}\n`);
});
