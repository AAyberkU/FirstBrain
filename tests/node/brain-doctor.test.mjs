// The vault doctor (release/payload/.brain/managed/scripts/brain-doctor.mjs) on installed fixture
// vaults: every row, status, and verdict, the harness selection, and the command line.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  cleanEnv,
  copyVault,
  createDanglingLink,
  createInstalledVault,
  doctorRow,
  doctorRows,
  git,
  PACKAGE_VERSION,
  removeDirectory,
  runDoctor,
  tempDirectory,
  updateConfig,
  writeClaudeHealth,
  writeClaudeMock,
  writeJson,
  writeKiloMock,
  writePluginHealth,
  writeText,
} from './helpers/vault-fixture.mjs';

let scratch;
let base;
let env;
const vaults = [];

before(() => {
  scratch = tempDirectory('firstbrain-doctor-tests-');
  base = createInstalledVault(path.join(scratch, 'base'));
  env = { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch), FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch) };
});

after(() => {
  removeDirectory(scratch);
});

function vault({ health = true } = {}) {
  const target = copyVault(base, path.join(scratch, `v${vaults.length}`));
  vaults.push(target);
  if (health) writePluginHealth(target);
  return target;
}

const verify = (root, extra = {}, args = ['--mode', 'verify']) => runDoctor(root, args, { ...env, ...extra });
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();

test('a finalized fixture vault is healthy and the doctor changes nothing', () => {
  const root = vault();
  const status = git(root, ['status', '--porcelain']).stdout;
  const result = verify(root);
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.stdout, /^FirstBrain doctor verification\nTarget: .+\nInstalled version: \d+\.\d+\.\d+ \(official release bytes\)\nActive harness: Kilo \(auto-detected; CLAUDECODE is not 1\)\nEnabled harnesses: kilo, claudeCode\nSecrets mode: block\n\nCheck +Status Detail/u);
  assert.match(result.stdout, /\n\n\n\nVERDICT: HEALTHY\n$/u);
  // The Kilo plugin filters doctor output with this expression (src/firstbrain.mjs).
  assert.match(result.stdout.trimEnd(), /^FirstBrain doctor verification\r?\nTarget: [^\r\n]+[\s\S]*\r?\nVERDICT: (?:HEALTHY|FAILED)$/u);
  assert.equal(git(root, ['status', '--porcelain']).stdout, status);
  const rows = doctorRows(result.stdout);
  assert.deepEqual(rows.map((row) => row.check), [
    'Current-directory markers', 'Installed managed manifest', 'Official version marker', 'Accepted configuration',
    'Kilo project configuration', 'Kilo CLI and model catalog', 'Production plugin', 'Kilo plugin health', 'KILO_PURE mode',
    'Claude Code adapter', 'Claude adapter health', 'Workspace search coverage', 'Managed path reparse safety',
    'Git ignore safety rules', 'Portable Markdown folders', 'DEV overlay ledger', 'DEV overlay plugin restart',
    'Managed file SHA-256', 'Local Git repository', 'Workspace repository boundary', 'Git remote policy',
    'Baseline contains version marker', 'Working tree status', 'Runtime-state transcript hygiene', 'Processed-daily ledger',
    'Legacy identity markers', 'Compile freshness', 'Compile catalog size', 'Generated content and staged-checkpoint privacy', 'Generated person blocks',
    'Automatic checkpoint limit', 'Automatic checkpoint status', 'Backup push status', 'Backup repository visibility',
    'Rules file size', 'Instruction links', 'Inbox note age', 'Unreadable notes', 'Unsummarized sessions', 'Scheduled doctor',
  ]);
  assert.deepEqual(doctorRow(result.stdout, 'Backup repository visibility'), { check: 'Backup repository visibility', status: 'PASS', detail: 'No backup remote is configured.' });
  for (const check of ['Rules file size', 'Instruction links', 'Inbox note age', 'Unreadable notes', 'Unsummarized sessions', 'Scheduled doctor']) {
    assert.equal(doctorRow(result.stdout, check).status, 'PASS', check);
  }
  assert.match(doctorRow(result.stdout, 'Claude Code adapter').detail, new RegExp(`^CLAUDE ADAPTER: READY version=${PACKAGE_VERSION.replaceAll('.', '\\.')} claude=2\\.1\\.285`, 'u'));
  assert.equal(doctorRow(result.stdout, 'Claude adapter health').status, 'WARN');
});

test('Plan and Integrity modes, flag forms, and argument errors', () => {
  const root = vault();
  const plan = runDoctor(root, ['--mode', 'Plan'], env);
  assert.equal(plan.exitCode, 0);
  assert.match(plan.stdout, /^FirstBrain doctor plan \(read-only\)\nTarget: .+\nModes: Verify \(all checks\), Integrity \(manifest, DEV overlay ledger, managed hashes, configuration only\)\.\nActive harness: Kilo \(auto-detected; CLAUDECODE is not 1\)\nEnabled harnesses: kilo, claudeCode\nSecrets mode: block\n- Current-directory markers\n/u);
  assert.match(plan.stdout, /- DEV overlay test gate \(informational\)\n/u);
  const explicit = runDoctor(root, ['--mode=plan', '--harness', 'claude-code'], env);
  assert.match(explicit.stdout, /Active harness: ClaudeCode \(selected with --harness\)/u);
  assert.match(runDoctor(root, ['--mode=plan', '--harness=claudecode'], env).stdout, /Active harness: ClaudeCode/u);
  // The single-dash flags of the retired PowerShell doctor are unknown arguments now.
  const retired = runDoctor(root, ['-Mode', 'Plan'], env);
  assert.equal(retired.exitCode, 1);
  assert.equal(retired.stderr, 'Unknown argument: -Mode\n');
  const integrity = runDoctor(root, ['--mode', 'integrity'], env);
  assert.equal(integrity.exitCode, 0, integrity.output);
  assert.match(integrity.stdout, /^FirstBrain doctor integrity check\nTarget: .+\nInstalled version: .+\n\nCheck/u);
  assert.match(integrity.stdout, /VERDICT: INTEGRITY PASS\n$/u);
  assert.deepEqual(doctorRows(integrity.stdout).map((row) => row.check), ['Current-directory markers', 'Installed managed manifest', 'DEV overlay ledger', 'Managed file SHA-256', 'Accepted configuration']);
  const unknown = runDoctor(root, ['--bogus'], env);
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.stderr, 'Unknown argument: --bogus\n');
  const invalid = runDoctor(root, ['--mode', 'later'], env);
  assert.equal(invalid.exitCode, 1);
  assert.equal(invalid.stderr, "Invalid --mode value 'later'; expected plan, verify, integrity, scheduled, register-schedule, or unregister-schedule.\n");
  const missing = runDoctor(root, ['--harness'], env);
  assert.equal(missing.stderr, 'Missing a value for --harness.\n');
  // The entry loads the core of the vault in the current directory.
  const elsewhere = spawnSync(process.execPath, [path.join(root, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), '--mode', 'verify'], { cwd: scratch, encoding: 'utf8', windowsHide: true, env: cleanEnv(env) });
  assert.equal(elsewhere.status, 1);
  // (macOS reports the temp directory through /private, so match the suffix only.)
  assert.match(elsewhere.stderr, /^Doctor core is missing: .+[\\/]\.brain[\\/]runtime[\\/]doctor[\\/]brain-doctor-core\.mjs\n$/u);
});

test('doctor rejects absent, stale, and degraded plugin health and KILO_PURE', () => {
  const root = vault();
  rmSync(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'));
  assert.equal(verify(root).exitCode, 1);
  writePluginHealth(root, { updatedAt: hoursAgo(2) });
  const stale = verify(root);
  assert.equal(stale.exitCode, 1);
  assert.equal(doctorRow(stale.stdout, 'Kilo plugin health').detail, 'Plugin health is stale; restart Kilo and rerun doctor within 30 minutes.');
  writePluginHealth(root, { status: 'degraded', code: 'API_FAILURE', stage: 'idle' });
  assert.equal(doctorRow(verify(root).stdout, 'Kilo plugin health').detail, 'Plugin health is absent from the healthy READY state.');
  writePluginHealth(root);
  assert.equal(verify(root).exitCode, 0);
  const pure = verify(root, { KILO_PURE: '1' });
  assert.equal(pure.exitCode, 1);
  assert.equal(doctorRow(pure.stdout, 'KILO_PURE mode').detail, 'KILO_PURE=1 disables the FirstBrain plugin.');
  assert.equal(doctorRow(pure.stdout, 'Kilo CLI and model catalog').detail, 'Kilo environment disables or can override required project policy.');
});

test('doctor warns on an untested Kilo version and fails on a missing model', () => {
  const root = vault();
  const newer = verify(root, { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { version: '7.8.8', name: 'kilo-788.mjs' }) }, ['--mode', 'verify', '--harness', 'kilo']);
  assert.equal(newer.exitCode, 0, newer.output);
  assert.deepEqual(doctorRow(newer.stdout, 'Kilo CLI and model catalog'), {
    check: 'Kilo CLI and model catalog', status: 'WARN',
    detail: 'Installed Kilo 7.8.8 differs from the tested 7.8.1; configured model references and project configuration are valid. This is not a failure.',
  });
  const missing = verify(root, { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { models: ['openai/gpt-6-luna'], name: 'kilo-missing.mjs' }) });
  assert.equal(missing.exitCode, 1);
  assert.equal(doctorRow(missing.stdout, 'Kilo CLI and model catalog').detail, 'Configured model is unavailable: openai/gpt-6-sol');
  const failing = verify(root, { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { failConfig: true, name: 'kilo-config.mjs' }) });
  assert.equal(doctorRow(failing.stdout, 'Kilo CLI and model catalog').detail, 'Kilo project configuration check failed.');
  const absent = verify(root, { FIRSTBRAIN_TEST_KILO_EXE: path.join(scratch, 'absent.mjs') });
  assert.equal(doctorRow(absent.stdout, 'Kilo CLI and model catalog').detail, 'Test Kilo executable override is missing.');
  updateConfig(root, (config) => { config.models.summary = 'custom-provider/summary-model'; config.models.compile = 'other-provider/compile-model'; });
  const custom = verify(root, { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { models: ['custom-provider/summary-model', 'other-provider/compile-model'], name: 'kilo-custom.mjs' }) });
  assert.equal(custom.exitCode, 0, custom.output);
  const customMissing = verify(root, { FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { models: ['custom-provider/summary-model'], name: 'kilo-custom-missing.mjs' }) });
  assert.equal(customMissing.exitCode, 1);
});

test('doctor reports harnesses and treats the inactive harness as advisory', () => {
  const root = vault();
  const claude = verify(root, { CLAUDECODE: '1' });
  assert.match(claude.stdout, /Active harness: ClaudeCode \(auto-detected from CLAUDECODE=1\)\nEnabled harnesses: kilo, claudeCode/u);
  writePluginHealth(root, { updatedAt: hoursAgo(72) });
  writeClaudeHealth(root);
  const advisory = verify(root, { CLAUDECODE: '1' });
  assert.equal(advisory.exitCode, 0, advisory.output);
  assert.match(doctorRow(advisory.stdout, 'Kilo plugin health').detail, /^Kilo is not the active harness; the last healthy plugin record is \d+ minute\(s\) old\.$/u);
  assert.match(doctorRow(advisory.stdout, 'Claude adapter health').detail, /^Claude Code is active; adapter health is healthy code=READY stage=session-start, \d+ minute\(s\) old\.$/u);
  assert.equal(doctorRow(advisory.stdout, 'KILO_PURE mode').detail, 'Not applicable: Kilo is not the active harness.');
  rmSync(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'));
  const absent = verify(root, { CLAUDECODE: '1' });
  assert.equal(absent.exitCode, 0);
  assert.equal(doctorRow(absent.stdout, 'Kilo plugin health').detail, 'Kilo is not the active harness; no plugin health record exists yet. Restart Kilo before relying on it.');
  writeClaudeHealth(root, { status: 'failed', code: 'AUTH_FAILURE', stage: 'summary' });
  const failed = verify(root, { CLAUDECODE: '1' });
  assert.equal(failed.exitCode, 1);
  assert.match(doctorRow(failed.stdout, 'Claude adapter health').detail, /^Claude Code is active; adapter health is failed code=AUTH_FAILURE stage=summary/u);
  writeClaudeHealth(root, { lastFailure: { code: 'SOURCE_READ_FAILURE', stage: 'source-read', at: hoursAgo(0.1), context: 'hook', detail: { reason: 'missing', osCode: 'ENOENT', sessionId: 'session-aaaa-0001' } } });
  const recovered = verify(root, { CLAUDECODE: '1' });
  assert.equal(recovered.exitCode, 0);
  assert.match(doctorRow(recovered.stdout, 'Claude adapter health').detail.replace(/\s+/gu, ' '), /last failure SOURCE_READ_FAILURE at source-read \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\) \[reason=missing osCode=ENOENT sessionId=session-aaaa-0001\]/u);
  writePluginHealth(root);
  writeClaudeHealth(root, { status: 'degraded', code: 'API_FAILURE', stage: 'summary' });
  const kiloMode = verify(root);
  assert.equal(kiloMode.exitCode, 0);
  assert.match(doctorRow(kiloMode.stdout, 'Claude adapter health').detail, /^Claude Code is not the active harness; adapter health is degraded code=API_FAILURE stage=summary/u);
});

test('the Claude adapter self-check fails closed on an unsupported Claude Code CLI', () => {
  const root = vault();
  const result = verify(root, { FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch, { versionLine: '2.1.276 (Claude Code)', name: 'claude-old.mjs' }) });
  assert.equal(result.exitCode, 1);
  const row = doctorRow(result.stdout, 'Claude Code adapter');
  assert.equal(row.status, 'FAIL');
  assert.match(row.detail, /^Adapter self-check exited 1: CLAUDE ADAPTER: FAILED code=CLAUDE_CLI_FAILURE stage=claude-version-minimum/u);
});

test('disabled harnesses skip their checks; both disabled or invalid values fail', () => {
  const root = vault();
  updateConfig(root, (config) => { config.harnesses.claudeCode.enabled = false; });
  const noClaude = verify(root, { FIRSTBRAIN_TEST_CLAUDE_EXE: path.join(scratch, 'claude-must-not-run.mjs') });
  assert.equal(noClaude.exitCode, 0, noClaude.output);
  assert.match(noClaude.stdout, /Enabled harnesses: kilo\n/u);
  for (const check of ['Claude Code adapter', 'Claude adapter health', 'Workspace search coverage']) {
    assert.deepEqual(doctorRow(noClaude.stdout, check), { check, status: 'PASS', detail: 'Claude Code harness disabled.' });
  }
  updateConfig(root, (config) => { config.harnesses.claudeCode.enabled = true; config.harnesses.kilo.enabled = false; });
  writePluginHealth(root, { status: 'disabled', code: 'HARNESS_DISABLED', updatedAt: hoursAgo(24) });
  for (const extra of [{}, { CLAUDECODE: '1' }]) {
    const noKilo = verify(root, { ...extra, FIRSTBRAIN_TEST_KILO_EXE: path.join(scratch, 'kilo-must-not-run.mjs') });
    assert.equal(noKilo.exitCode, 0, noKilo.output);
    for (const check of ['Kilo project configuration', 'Kilo CLI and model catalog', 'Production plugin']) assert.equal(doctorRow(noKilo.stdout, check).detail, 'Kilo harness disabled.');
    assert.equal(doctorRow(noKilo.stdout, 'Kilo plugin health').detail, 'Kilo harness disabled; the plugin recorded HARNESS_DISABLED.');
  }
  updateConfig(root, (config) => { config.harnesses.kilo.enabled = false; config.harnesses.claudeCode.enabled = false; });
  const none = verify(root);
  assert.equal(none.exitCode, 1);
  assert.match(none.stdout, /at least one harness must be enabled/u);
  assert.match(none.stdout, /Enabled harnesses: unknown \(configuration is invalid; checking both\)/u);
  for (const [key, value] of [['summaryModel', 'gpt-6'], ['compileModel', 'Opus'], ['useExistingClaudeAuthentication', false], ['summaryMinCharacters', 24001], ['summaryMinCharacters', '6000']]) {
    updateConfig(root, (config) => { config.harnesses.kilo.enabled = true; config.harnesses.claudeCode.enabled = true; config.harnesses.claudeCode = { ...config.harnesses.claudeCode, summaryModel: 'sonnet', compileModel: 'opus', useExistingClaudeAuthentication: true, summaryMinCharacters: 6000, [key]: value }; });
    assert.equal(verify(root).exitCode, 1, `harnesses.claudeCode.${key}`);
  }
});

test('every tampered fixed Git invariant fails; a missing section is reported with the StrictMode message', () => {
  const root = vault();
  const original = readFileSync(path.join(root, '.brain', 'config.json'));
  for (const [key, value] of [['localOnly', false], ['allowRemote', true], ['baselineCommitOnInstall', false], ['manualCommitsRequireExplicitRequest', false], ['automaticCheckpoint', false], ['maxAutomaticCheckpointsPerLocalDay', 2]]) {
    writeFileSync(path.join(root, '.brain', 'config.json'), original);
    updateConfig(root, (config) => { config.git[key] = value; });
    assert.equal(verify(root).exitCode, 1, key);
  }
  writeFileSync(path.join(root, '.brain', 'config.json'), original);
  updateConfig(root, (config) => { delete config.scope; });
  const missing = verify(root);
  assert.equal(doctorRow(missing.stdout, 'Accepted configuration').detail, "The property 'scope' cannot be found on this object. Verify that the property exists.");
  writeFileSync(path.join(root, '.brain', 'config.json'), original);
  updateConfig(root, (config) => { delete config.git; });
  const crash = verify(root);
  assert.equal(crash.exitCode, 1);
  assert.equal(crash.stderr, "The property 'git' cannot be found on this object. Verify that the property exists.\n");
});

test('backup remote policy and the last push are checked offline', () => {
  const root = vault();
  const bare = path.join(scratch, 'doctor-backup.git');
  git(scratch, ['init', '-q', '--bare', bare]);
  assert.equal(doctorRow(verify(root).stdout, 'Git remote policy').detail, 'No remote is configured.');
  assert.equal(doctorRow(verify(root).stdout, 'Backup push status').detail, 'The backup remote is disabled (git.backup absent or not enabled).');
  git(root, ['remote', 'add', 'backup', bare]);
  const forbidden = verify(root);
  assert.equal(forbidden.exitCode, 1);
  assert.deepEqual(doctorRow(forbidden.stdout, 'Git remote policy'), { check: 'Git remote policy', status: 'FAIL', detail: 'Git remotes are forbidden: backup' });
  git(root, ['remote', 'remove', 'backup']);
  updateConfig(root, (config) => { config.git.backup = { enabled: true, remote: 'backup', url: bare, pushAfterCheckpoint: true }; });
  const missing = verify(root);
  assert.equal(missing.exitCode, 0, missing.output);
  assert.equal(doctorRow(missing.stdout, 'Git remote policy').status, 'WARN');
  assert.equal(git(root, ['remote']).stdout, '');
  assert.match(doctorRow(missing.stdout, 'Backup push status').detail, /^No push to the backup remote "backup" is recorded yet/u);
  assert.deepEqual(doctorRow(missing.stdout, 'Backup repository visibility'), { check: 'Backup repository visibility', status: 'INFO', detail: 'The backup remote "backup" is not a GitHub repository; its visibility is not checked. Keep it private: it holds the whole brain.' });
  git(root, ['remote', 'add', 'backup', bare]);
  const head = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  writeJson(root, '.brain/runtime/state/backup-state.json', { schemaVersion: 1, lastBackupPush: { at: new Date().toISOString(), date: '2026-12-09', ok: true, remote: 'backup', branch: 'main', commit: head } });
  const healthy = verify(root);
  assert.equal(healthy.exitCode, 0);
  assert.equal(doctorRow(healthy.stdout, 'Git remote policy').detail, 'Only the configured backup remote "backup" exists.');
  assert.match(doctorRow(healthy.stdout, 'Backup push status').detail, new RegExp(`^The last push to "backup" succeeded at \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} \\(commit ${head.slice(0, 12)}\\)\\.$`, 'u'));
  assert.equal(git(bare, ['for-each-ref']).stdout, '');
  writeJson(root, '.brain/runtime/state/backup-state.json', { schemaVersion: 1, lastBackupPush: { at: new Date().toISOString(), date: '2026-12-09', ok: false, remote: 'backup', branch: 'main', reason: 'authentication failed' } });
  const failedPush = verify(root);
  assert.equal(failedPush.exitCode, 0);
  assert.match(doctorRow(failedPush.stdout, 'Backup push status').detail.replace(/\s+/gu, ' '), /^The last push to "backup" failed at [0-9-]+ [0-9:]+: authentication failed\. Commits stay local; the next checkpoint retries\.$/u);
  git(root, ['remote', 'set-url', 'backup', 'https://example.invalid/other-secret-token.git']);
  const wrongUrl = verify(root);
  assert.equal(wrongUrl.exitCode, 1);
  assert.equal(doctorRow(wrongUrl.stdout, 'Git remote policy').status, 'FAIL');
  assert.doesNotMatch(wrongUrl.output, /other-secret-token/u);
  git(root, ['remote', 'set-url', 'backup', bare]);
  git(root, ['remote', 'add', 'origin', 'https://example.invalid/extra.git']);
  assert.match(doctorRow(verify(root).stdout, 'Git remote policy').detail, /^Git remotes other than the configured backup remote "backup" are forbidden: origin$/u);
});

function setWorkspaceEntries(root, entries) {
  const file = path.join(root, '.gitignore');
  const begin = '# firstbrain:workspace-independent:start';
  const end = '# firstbrain:workspace-independent:end';
  const text = readFileSync(file, 'utf8');
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  writeFileSync(file, text.replace(new RegExp(`${begin}[\\s\\S]*?${end}`, 'u'), [begin, ...[...entries].sort(), end].join(newline)));
}

test('hybrid workspace ownership, search coverage, and gitlinks', () => {
  const root = vault();
  mkdirSync(path.join(root, 'workspace', 'DirectoryRepo'), { recursive: true });
  git(path.join(root, 'workspace', 'DirectoryRepo'), ['init', '-q']);
  writeText(root, 'workspace/FileRepo/.git', 'gitdir: C:/synthetic/fixture\n');
  writeText(root, 'workspace/RootOwned/source.txt', 'Brain-root-owned source\n');
  setWorkspaceEntries(root, ['/workspace/DirectoryRepo/', '/workspace/FileRepo/']);
  const valid = verify(root);
  assert.equal(valid.exitCode, 0, valid.output);
  assert.match(doctorRow(valid.stdout, 'Workspace repository boundary').detail, /^Independent direct children are explicitly ignored/u);
  setWorkspaceEntries(root, ['/workspace/DirectoryRepo/']);
  const gitignore = readFileSync(path.join(root, '.gitignore'));
  const stale = verify(root);
  assert.equal(stale.exitCode, 0);
  assert.match(doctorRow(stale.stdout, 'Workspace repository boundary').detail.replace(/\s+/gu, ' '), /new repositories: \/workspace\/FileRepo\/\); the next checkpoint updates it automatically\.$/u);
  assert.deepEqual(readFileSync(path.join(root, '.gitignore')), gitignore);
  setWorkspaceEntries(root, ['/workspace/DirectoryRepo/', '/workspace/FileRepo/', '/workspace/RootOwned/']);
  const blocked = verify(root);
  assert.equal(blocked.exitCode, 1);
  assert.match(doctorRow(blocked.stdout, 'Workspace repository boundary').detail.replace(/\s+/gu, ' '), /ignore entries are stale/u);
  setWorkspaceEntries(root, ['/workspace/DirectoryRepo/', '/workspace/FileRepo/']);
  writeClaudeHealth(root);
  const uncovered = verify(root, { CLAUDECODE: '1' });
  assert.equal(uncovered.exitCode, 0);
  assert.match(doctorRow(uncovered.stdout, 'Workspace search coverage').detail, /^Root-wide Grep skips these; search them by explicit path: workspace\/DirectoryRepo, workspace\/FileRepo\./u);
  writeText(root, '.ignore', '# user-owned ripgrep overrides\n!/workspace/DirectoryRepo/\n!/workspace/FileRepo/\n');
  assert.equal(doctorRow(verify(root, { CLAUDECODE: '1' }).stdout, 'Workspace search coverage').detail, 'The vault-root .ignore re-includes all 2 independent workspace repositories for root-wide search.');
  const gitlinked = vault();
  git(gitlinked, ['update-index', '--add', '--cacheinfo', `160000,${git(gitlinked, ['rev-parse', 'HEAD']).stdout.trim()},workspace/InjectedGitlink`]);
  const gitlinkResult = verify(gitlinked);
  assert.equal(gitlinkResult.exitCode, 1);
  assert.match(gitlinkResult.stdout, /mode-160000 gitlinks/u);
});

test('processed ledger, generated memory privacy, person blocks, and secrets mode', () => {
  const root = vault();
  const ledger = path.join(root, 'memory', 'processed-daily.json');
  const original = readFileSync(ledger);
  for (const content of [null, '{"schemaVersion":1}', '{"$schema":"firstbrain://processed-daily/v1","schemaVersion":"1","processed":[]}', `{"$schema":"firstbrain://processed-daily/v1","schemaVersion":1,"processed":[{"eventId":"orphan-event","sourceDigest":"${'a'.repeat(64)}"}]}`]) {
    if (content === null) rmSync(ledger); else writeFileSync(ledger, `${content}\n`);
    const result = verify(root);
    assert.equal(result.exitCode, 1);
    assert.equal(doctorRow(result.stdout, 'Processed-daily ledger').status, 'FAIL');
    writeFileSync(ledger, original);
  }
  const recent = path.join(root, 'memory', 'recent-sessions.md');
  const recentOriginal = readFileSync(recent);
  writeText(root, 'memory/recent-sessions.md', '# Recent Sessions\n\nUser: PRIVATE_FIRST Assistant: PRIVATE_SECOND\n');
  const transcript = verify(root);
  assert.equal(transcript.exitCode, 1);
  assert.doesNotMatch(transcript.output, /PRIVATE_FIRST|PRIVATE_SECOND/u);
  assert.equal(doctorRow(transcript.stdout, 'Generated content and staged-checkpoint privacy').detail, 'memory\\recent-sessions.md contains transcript-shaped speaker turns.');
  writeFileSync(recent, recentOriginal);
  const start = '<!-- firstbrain:generated-person:start -->';
  const end = '<!-- firstbrain:generated-person:end -->';
  assert.match(doctorRow(verify(root).stdout, 'Generated person blocks').detail, /^0 generated person block/u);
  writeText(root, 'people/Doctor Sample.md', `# Doctor Sample\n\n## Notes\n\n${start}\nfirst\n${end}\n${start}\nsecond\n${end}\n`);
  const duplicated = verify(root);
  assert.equal(duplicated.exitCode, 1);
  assert.match(duplicated.stdout.replace(/\s+/gu, ' '), /people\/Doctor Sample\.md: duplicated generated markers/u);
  writeText(root, 'people/Doctor Sample.md', `# Doctor Sample\n\n## Notes\n\n${start}\n## Brain profile\n${end}\n`);
  assert.match(doctorRow(verify(root).stdout, 'Generated person blocks').detail, /^1 generated person block/u);
  writeText(root, 'memory/last-session.md', '# Last session\n');
  assert.equal(doctorRow(verify(root).stdout, 'Retired continuity file').status, 'WARN');
  rmSync(path.join(root, 'memory', 'last-session.md'));

  const secrets = vault();
  writeText(secrets, 'secrets/github.md', `---\nsensitivity: secret\ntags: [secret]\n---\n\n- value: github_pat_${'F'.repeat(30)}\n`);
  writeText(secrets, 'secrets/deploy.key', 'synthetic placeholder key\n');
  git(secrets, ['add', '-f', '--', 'secrets/github.md', 'secrets/deploy.key']);
  const privacy = 'Generated content and staged-checkpoint privacy';
  const blockMode = verify(secrets);
  assert.match(blockMode.stdout, /Secrets mode: block/u);
  assert.deepEqual(doctorRow(blockMode.stdout, privacy), { check: privacy, status: 'FAIL', detail: 'Sensitive staged paths are forbidden: secrets/deploy.key' });
  assert.doesNotMatch(blockMode.output, /github_pat_/u);
  updateConfig(secrets, (config) => { config.secrets = { mode: 'open' }; });
  assert.match(doctorRow(verify(secrets).stdout, 'Accepted configuration').detail, /secrets must be absent or contain only mode/u);
  updateConfig(secrets, (config) => { config.secrets = { mode: 'vault' }; });
  assert.match(runDoctor(secrets, ['--mode', 'plan'], env).stdout, /Secrets mode: vault/u);
  const vaultMode = verify(secrets);
  assert.match(vaultMode.stdout, /Secrets mode: vault/u);
  assert.equal(doctorRow(vaultMode.stdout, 'Accepted configuration').status, 'PASS');
  assert.equal(doctorRow(vaultMode.stdout, privacy).status, 'PASS');
});

test('editable seed Markdown is not managed corruption; managed tampering is', () => {
  const root = vault();
  writeFileSync(path.join(root, 'memory', 'profile.md'), `${readFileSync(path.join(root, 'memory', 'profile.md'), 'utf8')}\n- User-owned fixture edit\n`);
  const seed = verify(root);
  assert.equal(seed.exitCode, 0, seed.output);
  assert.match(seed.stdout, /VERDICT: HEALTHY/u);
  assert.equal(doctorRow(seed.stdout, 'Working tree status').status, 'WARN');
  writeText(root, '.kilo/command/brain-status.md', '# tampered\n');
  const tampered = verify(root);
  assert.equal(tampered.exitCode, 1);
  assert.equal(doctorRow(tampered.stdout, 'Managed file SHA-256').detail, 'modified: .kilo/command/brain-status.md');
  assert.match(runDoctor(root, ['--mode', 'integrity'], env).stdout, /VERDICT: INTEGRITY FAILED\n$/u);
});

test('a DEV overlay ledger is validated and reported', async () => {
  const { createHash } = await import('node:crypto');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const root = vault();
  const manifestPath = path.join(root, '.brain', 'managed', 'installed-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const record = manifest.files.find((item) => item.path === '.kilo/command/brain-status.md');
  const content = '# Overlaid status command\n';
  writeText(root, '.kilo/command/brain-status.md', content);
  const files = [{ path: '.kilo/command/brain-status.md', baseSha256: record.sha256, targetSha256: sha(content), targetSize: Buffer.byteLength(content) }];
  const revision = sha(`file\t${files[0].path}\t${files[0].baseSha256}\t${files[0].targetSha256}\t${files[0].targetSize}\n`);
  const ledger = {
    schemaVersion: 2, package: 'firstbrain', officialVersion: PACKAGE_VERSION, baseManifestSha256: sha(readFileSync(manifestPath)),
    revisionSha256: revision, previousRevisionSha256: '', layer: 1, appliedUtc: new Date(Date.now() - 60_000).toISOString().replace('Z', '0000Z'),
    status: 'active', source: { commit: 'a'.repeat(40), dirty: false, treeSha256: 'b'.repeat(64) }, testGate: { gate: 'quick', override: 'none' }, files, dataSteps: [],
  };
  writeJson(root, '.brain/runtime/state/dev-overlay.json', ledger);
  const result = verify(root);
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.stdout, new RegExp(`Installed version: ${PACKAGE_VERSION.replaceAll('.', '\\.')} \\+ DEV overlay ${revision.slice(0, 8)} \\(layer 1, source commit aaaaaaa\\)`, 'u'));
  assert.deepEqual(doctorRow(result.stdout, 'DEV overlay test gate'), { check: 'DEV overlay test gate', status: 'INFO', detail: 'The latest Fast layer passed the quick source test gate.' });
  assert.match(doctorRow(result.stdout, 'DEV overlay ledger').detail.replace(/\s+/gu, ' '), /1 changed, 0 added, 0 removed path\(s\), 0 data step\(s\); official version remains/u);
  writeJson(root, '.brain/runtime/state/dev-overlay.json', { ...ledger, testGate: { gate: 'skipped', override: 'skip-tests' } });
  assert.match(doctorRow(verify(root).stdout, 'DEV overlay test gate').detail, /applied with --skip-tests: no source test gate ran/u);
  writeJson(root, '.brain/runtime/state/dev-overlay.json', { ...ledger, revisionSha256: 'f'.repeat(64) });
  const corrupt = verify(root);
  assert.equal(corrupt.exitCode, 1);
  assert.equal(doctorRow(corrupt.stdout, 'DEV overlay ledger').detail, 'DEV overlay revision digest is invalid.');
  writeJson(root, '.brain/runtime/state/dev-overlay.json', ledger);
  writeJson(root, '.brain/runtime/state/dev-overlay-pending.json', { schemaVersion: 2, package: 'firstbrain', operation: 'verify', journal: 'x', revisionSha256: revision });
  assert.equal(doctorRow(verify(root).stdout, 'DEV overlay ledger').detail, 'DEV overlay pending transaction requires explicit recovery (local-update.mjs --mode rollback).');
  const integrity = runDoctor(root, ['--mode', 'integrity'], env);
  assert.equal(integrity.exitCode, 0, integrity.output);
  assert.match(integrity.stdout, /VERDICT: INTEGRITY PASS/u);
});

test('a dangling junction in workspace/ or at a managed path fails the doctor', () => {
  const root = vault();
  const junction = path.join(root, 'workspace', 'DeadJunction');
  assert.equal(createDanglingLink(junction, 'junction'), true);
  const result = verify(root);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.stdout, /\nVERDICT: FAILED\n$/u);
  const boundary = doctorRow(result.stdout, 'Workspace repository boundary');
  assert.equal(boundary.status, 'FAIL');
  assert.equal(boundary.detail.replace(/\s+/gu, ''), `Reparse point in managed path: ${junction}`.replace(/\s+/gu, ''));
  const managed = vault();
  rmSync(path.join(managed, '.kilo'), { recursive: true, force: true });
  assert.equal(createDanglingLink(path.join(managed, '.kilo'), 'junction'), true);
  const kilo = verify(managed);
  assert.equal(kilo.exitCode, 1);
  assert.equal(doctorRow(kilo.stdout, 'Managed path reparse safety').status, 'FAIL');
  assert.match(kilo.stdout, /\nVERDICT: FAILED\n$/u);
});

test('the doctor never loads runtime modules: missing or corrupt ones are reported in the full table', () => {
  for (const damage of ['delete', 'corrupt']) {
    const root = vault();
    const validate = path.join(root, '.brain', 'runtime', 'lib', 'validate.mjs');
    const checkpoint = path.join(root, '.brain', 'runtime', 'git-checkpoint.mjs');
    if (damage === 'delete') { rmSync(validate); rmSync(checkpoint); }
    else { writeFileSync(validate, 'export const = ;\n'); writeFileSync(checkpoint, 'throw new Error("corrupt runtime module");\n'); }
    const expected = damage === 'delete'
      ? 'missing: .brain/runtime/git-checkpoint.mjs; missing: .brain/runtime/lib/validate.mjs'
      : 'modified: .brain/runtime/git-checkpoint.mjs; modified: .brain/runtime/lib/validate.mjs';
    const result = verify(root);
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /^FirstBrain doctor verification\nTarget: /u);
    assert.match(result.stdout, /\nVERDICT: FAILED\n$/u);
    assert.equal(doctorRows(result.stdout).length >= 30, true);
    const hashes = doctorRow(result.stdout, 'Managed file SHA-256');
    assert.equal(hashes.status, 'FAIL');
    assert.equal(hashes.detail.replace(/\s+/gu, ' ').split('; ').sort().join('; '), expected);
    const integrity = runDoctor(root, ['--mode', 'integrity'], env);
    assert.equal(integrity.exitCode, 1, integrity.output);
    assert.deepEqual(doctorRows(integrity.stdout).map((row) => row.check), ['Current-directory markers', 'Installed managed manifest', 'DEV overlay ledger', 'Managed file SHA-256', 'Accepted configuration']);
    assert.equal(doctorRow(integrity.stdout, 'Managed file SHA-256').status, 'FAIL');
    assert.match(integrity.stdout, /\nVERDICT: INTEGRITY FAILED\n$/u);
  }
});

// The FirstBrain 1.0.0 rename: pre-1.0 (Kilo Brain) identities the doctor reports instead of
// misreading them as malformed.
test('pre-1.0 identity leftovers: legacy markers and ledger warn, a lone .beyin-version fails, both markers warn', () => {
  const root = vault();
  const digest = 'a'.repeat(64);
  writeText(root, 'memory/daily/2026-01-01.md', [
    '# 2026-01-01', '',
    `<!-- kilo-brain:summary-entry:begin eventId=claude:legacy-one sourceDigest=${digest} -->`,
    '## Restored from a pre-1.0 copy', '', '- Event ID: `claude:legacy-one`', `- Source digest: \`${digest}\``, '',
    '### Explicit facts', '', '- None.', '', '### Decisions', '', '- None.', '', '### Projects', '', '- None.', '',
    '### People', '', '- None.', '', '### Thread updates', '', '- None.', '',
    `<!-- kilo-brain:summary-entry:end eventId=claude:legacy-one sourceDigest=${digest} -->`, '',
  ].join('\n'));
  writeJson(root, 'memory/processed-daily.json', { $schema: 'kilo-brain://processed-daily/v1', schemaVersion: 1, processed: [{ eventId: 'claude:legacy-one', sourceDigest: digest }] });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'restore a pre-1.0 daily file']);
  const legacy = verify(root);
  assert.equal(legacy.exitCode, 0, legacy.output);
  const markers = doctorRow(legacy.stdout, 'Legacy identity markers');
  assert.equal(markers.status, 'WARN');
  assert.match(markers.detail.replace(/\s+/gu, ' '), /^3 pre-1\.0 kilo-brain marker line\(s\) in memory\/daily\/2026-01-01\.md \(2\), memory\/processed-daily\.json \(1\): /u);
  const ledger = doctorRow(legacy.stdout, 'Processed-daily ledger');
  assert.equal(ledger.status, 'WARN');
  assert.match(ledger.detail.replace(/\s+/gu, ' '), /still carries the pre-1\.0 kilo-brain identity/u);
  assert.match(legacy.stdout, /\nVERDICT: HEALTHY\n$/u);

  const healthy = vault();
  assert.equal(doctorRow(verify(healthy).stdout, 'Legacy identity markers').status, 'PASS');
  writeText(healthy, '.beyin-version', '0.4.2\n');
  const both = verify(healthy);
  assert.equal(doctorRow(both.stdout, 'Official version marker').status, 'WARN');
  assert.match(doctorRow(both.stdout, 'Official version marker').detail.replace(/\s+/gu, ' '), /the pre-1\.0 \.beyin-version still exists; any update\.mjs mode completes the upgrade cleanup\./u);
  rmSync(path.join(healthy, '.firstbrain-version'));
  const only = verify(healthy);
  assert.equal(only.exitCode, 1);
  const row = doctorRow(only.stdout, 'Official version marker');
  assert.equal(row.status, 'FAIL');
  assert.equal(row.detail.replace(/\s+/gu, ' '), 'Only the pre-1.0 .beyin-version exists (pre-1.0 vault or interrupted upgrade): run update.mjs.');
});

test('pre-1.0 health records warn instead of failing, and a leftover pre-1.0 plugin file fails', () => {
  const root = vault({ health: false });
  writePluginHealth(root, { plugin: 'kilo-brain', version: '0.4.2' });
  writeClaudeHealth(root, { adapter: 'kilo-brain-claude', version: '0.4.2' });
  const result = verify(root);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(doctorRow(result.stdout, 'Kilo plugin health').status, 'WARN');
  assert.match(doctorRow(result.stdout, 'Kilo plugin health').detail.replace(/\s+/gu, ' '), /predates the FirstBrain rename \(version '0\.4\.2'\); restart Kilo and rerun doctor\./u);
  assert.equal(doctorRow(result.stdout, 'Claude adapter health').status, 'WARN');
  assert.match(doctorRow(result.stdout, 'Claude adapter health').detail.replace(/\s+/gu, ' '), /predates the FirstBrain rename/u);

  writePluginHealth(root);
  writeText(root, '.kilo/plugin/kilo-brain.js', "export { default } from './firstbrain.mjs';\n");
  const plugin = verify(root);
  assert.equal(plugin.exitCode, 1);
  assert.equal(doctorRow(plugin.stdout, 'Production plugin').status, 'FAIL');
  assert.match(doctorRow(plugin.stdout, 'Production plugin').detail.replace(/\s+/gu, ' '), /\.kilo\/plugin\/kilo-brain\.js would load a second plugin/u);
});

test('the reply language must be a language name', () => {
  const root = vault();
  updateConfig(root, (config) => { config.language = 'Turkish'; });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'set the reply language']);
  const turkish = verify(root);
  assert.equal(turkish.exitCode, 0, turkish.output);
  assert.equal(doctorRow(turkish.stdout, 'Accepted configuration').status, 'PASS');
  for (const value of ['', ' Turkish', 'Turkish ', 'Tur  kish', 'English;rm', 'English-', 7, 'x'.repeat(65)]) {
    updateConfig(root, (config) => { config.language = value; });
    const result = verify(root);
    assert.equal(result.exitCode, 1, JSON.stringify(value));
    const row = doctorRow(result.stdout, 'Accepted configuration');
    assert.equal(row.status, 'FAIL', JSON.stringify(value));
    assert.match(row.detail.replace(/\s+/gu, ' '), /language must be absent or a language name/u, JSON.stringify(value));
  }
});
