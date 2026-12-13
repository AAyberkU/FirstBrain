// The install-time feature choices (scripts/lib/install-features.mjs and the configuration helpers in
// package-common.mjs), the shared OS scheduler (applySchedule in .brain/runtime/doctor/compat.mjs) with
// injected command runners, the doctor's backup visibility row, the updater's acceptance of the
// optional configuration blocks, and the one-time feature offer of upgraded vaults. No test reaches
// the real GitHub CLI or the real OS scheduler.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import { FEATURE_OFFER_VERSION, featuresOff, recordFeatureOfferEvidence, sessionStartNotices } from '../../release/payload/.brain/runtime/automation.mjs';
import { reviewScheduleCommand, reviewScheduleDefinition } from '../../release/payload/.brain/runtime/claude/adapter.mjs';
import { getBrainBackupVisibility, getBrainGithubRepository } from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import { applySchedule, cronEscape, scheduleDryRunText } from '../../release/payload/.brain/runtime/doctor/compat.mjs';
import { scheduleCommand, scheduleDefinition } from '../../release/payload/.brain/managed/scripts/brain-doctor.mjs';
import {
  defaultBackupRepositoryName,
  githubRepositoryOf,
  parseBackupChoice,
  planBackup,
  registerVaultSchedule,
  resolveBackup,
} from '../../scripts/lib/install-features.mjs';
import { getPackageConfigInstallFeatures, getPackageInstallConfigBytes, setPackageConfigInstallFeatures } from '../../scripts/lib/package-common.mjs';
import { assertUpdateConfigurationValue } from '../../scripts/lib/package-update.mjs';
import { PACKAGE_VERSION, PAYLOAD } from './helpers/vault-fixture.mjs';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'firstbrain-install-features-'));
let counter = 0;
after(() => rmSync(scratch, { recursive: true, force: true }));

function directory(name) {
  counter += 1;
  const root = path.join(scratch, `${name}-${counter}`);
  mkdirSync(root, { recursive: true });
  return root;
}

const payloadConfigBytes = () => readFileSync(path.join(PAYLOAD, '.brain', 'config.json'));

// --- Configuration written by a fresh installation ---

test('the installation choices are written as explicit blocks and read back exactly', () => {
  const url = 'https://github.com/octo-user/brain-backup.git';
  const bytes = getPackageInstallConfigBytes(payloadConfigBytes(), { language: 'English', harness: 'claude', features: { backupUrl: url, secrets: 'vault', autoHint: true, review: true } });
  const config = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(Object.keys(config).slice(-3), ['secrets', 'search', 'review']);
  assert.deepEqual(config.git.backup, { enabled: true, remote: 'backup', url, pushAfterCheckpoint: true });
  assert.deepEqual(Object.keys(config.git).at(-1), 'backup');
  assert.deepEqual([config.secrets, config.search, config.review], [{ mode: 'vault' }, { autoContext: true }, { enabled: true }]);
  assert.deepEqual(getPackageConfigInstallFeatures(config), { backupUrl: url, secrets: 'vault', autoHint: true, review: true });
  // The same choices give the same bytes (Verify recomputes them from the installed configuration).
  assert.equal(getPackageInstallConfigBytes(payloadConfigBytes(), { language: 'English', harness: 'claude', features: getPackageConfigInstallFeatures(config) }).toString('utf8'), bytes.toString('utf8'));
  // Off choices are written too; no backup writes no git.backup; no features changes nothing.
  const off = JSON.parse(setPackageConfigInstallFeatures(payloadConfigBytes(), { backupUrl: null, secrets: 'block', autoHint: false, review: false }).toString('utf8'));
  assert.equal(off.git.backup, undefined);
  assert.deepEqual([off.secrets, off.search, off.review], [{ mode: 'block' }, { autoContext: false }, { enabled: false }]);
  assert.equal(setPackageConfigInstallFeatures(payloadConfigBytes(), {}).toString('utf8'), payloadConfigBytes().toString('utf8'));
  // CRLF layouts keep their line endings.
  const crlf = Buffer.from(payloadConfigBytes().toString('utf8').replaceAll('\n', '\r\n'), 'utf8');
  const written = setPackageConfigInstallFeatures(crlf, { backupUrl: url, secrets: 'vault', autoHint: true, review: true }).toString('utf8');
  assert.doesNotMatch(written.replaceAll('\r\n', ''), /\n/u);
  // Refusals: an existing block, an invalid URL or mode.
  assert.throws(() => setPackageConfigInstallFeatures(bytes, { secrets: 'vault' }), /already contains secrets/u);
  assert.throws(() => setPackageConfigInstallFeatures(bytes, { backupUrl: url }), /must have a git block without a backup/u);
  assert.throws(() => setPackageConfigInstallFeatures(payloadConfigBytes(), { backupUrl: 'https://user:token@github.com/o/b.git' }), /not an accepted git\.backup URL/u);
  assert.throws(() => setPackageConfigInstallFeatures(payloadConfigBytes(), { secrets: 'plain' }), /Invalid secrets mode 'plain'/u);
});

test('the Full updater accepts the optional maintenance, search, and review blocks and validates them', () => {
  const config = JSON.parse(getPackageInstallConfigBytes(payloadConfigBytes(), { features: { secrets: 'vault', autoHint: true, review: true } }).toString('utf8'));
  config.maintenance = { rulesWarnBytes: 4096 };
  assert.doesNotThrow(() => assertUpdateConfigurationValue(config, PACKAGE_VERSION));
  assert.throws(() => assertUpdateConfigurationValue({ ...config, search: { autoContext: 'yes' } }, PACKAGE_VERSION), /search settings/u);
  assert.throws(() => assertUpdateConfigurationValue({ ...config, review: { enabled: true, intervalDays: 1 } }, PACKAGE_VERSION), /review settings/u);
  assert.throws(() => assertUpdateConfigurationValue({ ...config, maintenance: { other: 1 } }, PACKAGE_VERSION), /maintenance thresholds/u);
  assert.throws(() => assertUpdateConfigurationValue({ ...config, unknown: {} }, PACKAGE_VERSION), /Brain configuration/u);
});

// --- Backup choice and the GitHub CLI ---

// A synchronous gh double over an in-memory state; records every call.
function fakeGh(state = {}) {
  const value = { installed: true, authenticated: true, login: 'octo-user', protocol: 'https', repos: {}, ...state };
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const ok = (stdout) => ({ code: 0, stdout, stderr: '', error: null });
    const no = (stderr) => ({ code: 1, stdout: '', stderr, error: null });
    if (!value.installed) return { code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) };
    const [a, b] = args;
    if (a === '--version') return ok('gh version 2.99.0\n');
    if (a === 'auth') return value.authenticated ? ok('') : no('not logged in\n');
    if (a === 'api') return value.authenticated ? ok(`${value.login}\n`) : no('HTTP 401\n');
    if (a === 'config') return ok(`${value.protocol}\n`);
    if (a === 'repo' && b === 'view') {
      if (value.offline) return no('error connecting to api.github.com\n');
      const repo = value.repos[args[2]];
      if (!repo) return no(`GraphQL: Could not resolve to a Repository with the name '${args[2]}'.\n`);
      const [owner, name] = args[2].split('/');
      return ok(JSON.stringify({ visibility: repo.visibility, url: `https://github.com/${owner}/${name}`, sshUrl: `git@github.com:${owner}/${name}.git` }));
    }
    if (a === 'repo' && b === 'create') {
      if (value.failCreate) return no('HTTP 422\n');
      value.repos[args[2]] = { visibility: args.includes('--private') ? 'PRIVATE' : 'PUBLIC' };
      return ok(`https://github.com/${args[2]}\n`);
    }
    return no('unsupported\n');
  };
  return { run, calls, state: value };
}

test('backup choices parse, name the repository after the folder, and recognize GitHub URLs', () => {
  assert.deepEqual(parseBackupChoice('Create'), { mode: 'create', name: null, url: null });
  assert.deepEqual(parseBackupChoice('create:Brain.backup_1'), { mode: 'create', name: 'Brain.backup_1', url: null });
  assert.throws(() => parseBackupChoice('create:x.git'), /Invalid --backup repository name/u);
  assert.deepEqual(parseBackupChoice('url:git@github.com:me/brain.git'), { mode: 'url', name: null, url: 'git@github.com:me/brain.git' });
  assert.equal(defaultBackupRepositoryName(path.join(scratch, 'My Brain')), 'My-Brain-backup');
  assert.equal(defaultBackupRepositoryName(path.join(scratch, '...')), 'brain-backup');
  for (const [url, expected] of [
    ['https://github.com/me/brain.git', 'me/brain'], ['https://github.com/me/brain', 'me/brain'], ['git@github.com:me/brain.git', 'me/brain'],
    ['ssh://git@github.com/me/brain.git', 'me/brain'], ['https://gitlab.com/me/brain.git', null], ['/srv/backup.git', null],
  ]) {
    assert.equal(githubRepositoryOf(url), expected, url);
    assert.equal(getBrainGithubRepository(url), expected, url);
  }
});

test('the backup plan never writes; Apply creates a private repository only when needed', () => {
  const target = path.join(scratch, 'Vault');
  const gh = fakeGh();
  const plan = planBackup({ mode: 'create', name: null, url: null }, target, gh.run);
  assert.equal(plan.action, 'create');
  assert.equal(plan.repository, 'octo-user/Vault-backup');
  assert.ok(!gh.calls.some((args) => args[1] === 'create'));
  const created = resolveBackup({ mode: 'create', name: null, url: null }, target, gh.run);
  assert.deepEqual([created.outcome, created.url], ['created', 'https://github.com/octo-user/Vault-backup.git']);
  assert.deepEqual(gh.calls.find((args) => args[1] === 'create').slice(0, 4), ['repo', 'create', 'octo-user/Vault-backup', '--private']);
  // Again: the private repository is reused, never created twice; gh set up for SSH gives the SSH URL.
  gh.state.protocol = 'ssh';
  const reused = resolveBackup({ mode: 'create', name: null, url: null }, target, gh.run);
  assert.deepEqual([reused.outcome, reused.url], ['reused', 'git@github.com:octo-user/Vault-backup.git']);
  assert.equal(gh.calls.filter((args) => args[1] === 'create').length, 1);

  for (const [state, pattern] of [
    [{ installed: false }, /the GitHub CLI \(gh\) is not installed/u],
    [{ authenticated: false }, /gh is not logged in to github\.com/u],
    [{ repos: { 'octo-user/Vault-backup': { visibility: 'PUBLIC' } } }, /already exists and is public/u],
    [{ failCreate: true }, /gh repo create failed: HTTP 422/u],
  ]) {
    const result = resolveBackup({ mode: 'create', name: null, url: null }, target, fakeGh(state).run);
    assert.equal(result.url, null);
    assert.equal(result.outcome, 'skipped');
    assert.match(result.lines[0], /^WARNING: Backup skipped: /u);
    assert.match(result.lines[0], pattern);
    assert.match(result.lines[0], /the installation continues without a backup\.$/u);
  }
  // A supplied URL: no gh needed; a public GitHub repository is refused; off calls nothing.
  const noGh = fakeGh({ installed: false });
  assert.deepEqual(resolveBackup({ mode: 'url', name: null, url: '/srv/backup.git' }, target, noGh.run).url, '/srv/backup.git');
  assert.deepEqual(resolveBackup({ mode: 'url', name: null, url: 'https://github.com/me/b.git' }, target, noGh.run).url, 'https://github.com/me/b.git');
  const publicUrl = resolveBackup({ mode: 'url', name: null, url: 'https://github.com/me/b.git' }, target, fakeGh({ repos: { 'me/b': { visibility: 'PUBLIC' } } }).run);
  assert.deepEqual([publicUrl.url, publicUrl.outcome], [null, 'skipped']);
  const off = fakeGh();
  assert.deepEqual(resolveBackup({ mode: 'off', name: null, url: null }, target, off.run), { url: null, outcome: 'off', repository: null, lines: ['Backup: off'] });
  assert.deepEqual(off.calls, []);
});

test('Finalize registers a schedule through the vault script and turns a failure into a warning', () => {
  const root = path.join(scratch, 'Vault');
  const seen = [];
  const ok = registerVaultSchedule(root, 'scheduledDoctor', { runNode: (script, args) => { seen.push([script, args]); return { code: 0, stdout: 'SCHEDULE: REGISTERED task=firstbrain-doctor-12345678 daily=09:00\n', stderr: '' }; } });
  assert.equal(ok, 'Scheduled doctor: registered (task=firstbrain-doctor-12345678 daily=09:00)');
  assert.deepEqual(seen, [[path.join(root, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'register-schedule']]]);
  const failed = registerVaultSchedule(root, 'review', { runNode: () => ({ code: 1, stdout: 'SCHEDULE: FAILED crontab -l is not available on this computer\n', stderr: '' }) });
  assert.equal(failed, 'WARNING: Brain-review schedule not registered: SCHEDULE: FAILED crontab -l is not available on this computer. Register it later from the vault root: node .brain/runtime/claude/brain-claude.mjs review register-schedule');
});

// --- OS scheduler registration with injected runners ---

function fakeRunner(responses = {}) {
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input });
    const key = `${file} ${args[0]}`;
    const response = typeof responses[key] === 'function' ? responses[key]() : responses[key];
    return response ?? { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

test('Windows schedules run their PowerShell scripts; a failure is reported, not thrown', async () => {
  const definition = scheduleDefinition({ root: 'C:\\Vault', platform: 'win32', nodePath: 'C:\\node\\node.exe' });
  const runner = fakeRunner();
  assert.deepEqual(await applySchedule(definition, { runner: runner.run }), { ok: true, action: 'registered' });
  assert.equal(runner.calls[0].file, 'powershell.exe');
  assert.equal(runner.calls[0].args.at(-1), definition.register);
  assert.deepEqual(await applySchedule(definition, { unregister: true, runner: runner.run }), { ok: true, action: 'removed' });
  assert.equal(runner.calls[1].args.at(-1), definition.unregister);
  const failing = fakeRunner({ 'powershell.exe -NoProfile': { code: 1, stdout: '', stderr: 'Access is denied.\r\n' } });
  assert.deepEqual(await applySchedule(definition, { runner: failing.run }), { ok: false, detail: 'PowerShell failed: Access is denied.' });
});

test('macOS schedules write a launchd agent under the home folder and load it with launchctl', async () => {
  const home = directory('home');
  const root = '/Users/x/My & Brain';
  const definition = scheduleDefinition({ root, platform: 'darwin', nodePath: '/usr/local/bin/node', time: '07:05' });
  assert.match(definition.plist, /<string>\/Users\/x\/My &amp; Brain<\/string>/u);
  const plistPath = path.join(home, 'Library', 'LaunchAgents', `${definition.label}.plist`);
  const runner = fakeRunner();
  const result = await applySchedule(definition, { runner: runner.run, homeDir: home, uid: 501 });
  assert.deepEqual(result, { ok: true, action: 'registered', path: plistPath });
  assert.equal(readFileSync(plistPath, 'utf8'), `${definition.plist}\n`);
  assert.deepEqual(runner.calls.map((call) => [call.file, ...call.args]), [
    ['launchctl', 'bootout', 'gui/501', plistPath],
    ['launchctl', 'bootstrap', 'gui/501', plistPath],
  ]);
  const removed = await applySchedule(definition, { unregister: true, runner: runner.run, homeDir: home, uid: 501 });
  assert.equal(removed.action, 'removed');
  assert.ok(!existsSync(plistPath));
  assert.deepEqual([runner.calls[2].file, ...runner.calls[2].args], ['launchctl', 'bootout', 'gui/501', plistPath]);
  const failing = fakeRunner({ 'launchctl bootstrap': { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error\n' } });
  const failed = await applySchedule(definition, { runner: failing.run, homeDir: home, uid: 501 });
  assert.deepEqual([failed.ok, failed.detail], [false, 'launchctl bootstrap failed: Bootstrap failed: 5: Input/output error']);
  // The review check is an hourly agent of its own.
  const review = reviewScheduleDefinition({ root, platform: 'darwin', nodePath: '/usr/local/bin/node' });
  assert.notEqual(review.label, definition.label);
  assert.match(review.plist, /<key>StartInterval<\/key><integer>3600<\/integer>/u);
});

test('Linux schedules replace only their own marked crontab line', async () => {
  const definition = scheduleDefinition({ root: '/home/x/100% Brain', platform: 'linux', nodePath: '/usr/bin/node' });
  assert.match(definition.cronLine, /^0 9 \* \* \* cd '\/home\/x\/100\\% Brain' && /u);
  assert.equal(cronEscape('a%b'), 'a\\%b');
  const marker = `# ${definition.taskName}`;
  const existing = ['MAILTO=""', '30 1 * * * /usr/bin/backup', `0 8 * * * old command ${marker}`, ''].join('\n');
  const runner = fakeRunner({ 'crontab -l': { code: 0, stdout: existing, stderr: '' } });
  assert.deepEqual(await applySchedule(definition, { runner: runner.run }), { ok: true, action: 'registered' });
  assert.deepEqual(runner.calls.map((call) => [call.file, ...call.args]), [['crontab', '-l'], ['crontab', '-']]);
  assert.equal(runner.calls[1].input, `MAILTO=""\n30 1 * * * /usr/bin/backup\n${definition.cronLine} ${marker}\n`);
  // No crontab yet.
  const empty = fakeRunner({ 'crontab -l': { code: 1, stdout: '', stderr: 'no crontab for x\n' } });
  assert.equal((await applySchedule(definition, { runner: empty.run })).action, 'registered');
  assert.equal(empty.calls[1].input, `${definition.cronLine} ${marker}\n`);
  // Removal keeps every other line; nothing to remove writes nothing.
  const installed = fakeRunner({ 'crontab -l': { code: 0, stdout: `30 1 * * * /usr/bin/backup\n${definition.cronLine} ${marker}\n`, stderr: '' } });
  assert.equal((await applySchedule(definition, { unregister: true, runner: installed.run })).action, 'removed');
  assert.equal(installed.calls[1].input, '30 1 * * * /usr/bin/backup\n');
  const absent = fakeRunner({ 'crontab -l': { code: 0, stdout: '30 1 * * * /usr/bin/backup\n', stderr: '' } });
  assert.deepEqual(await applySchedule(definition, { unregister: true, runner: absent.run }), { ok: true, action: 'not-registered' });
  assert.equal(absent.calls.length, 1);
  // Failures: no crontab program, or a refused write.
  const missing = fakeRunner({ 'crontab -l': { code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn crontab ENOENT'), { code: 'ENOENT' }) } });
  assert.deepEqual(await applySchedule(definition, { runner: missing.run }), { ok: false, detail: 'crontab -l is not available on this computer' });
  const refused = fakeRunner({ 'crontab -l': { code: 0, stdout: '', stderr: '' }, 'crontab -': { code: 1, stdout: '', stderr: 'crontab: not allowed\n' } });
  assert.deepEqual(await applySchedule(definition, { runner: refused.run }), { ok: false, detail: 'crontab failed: crontab: not allowed' });
});

test('the test log replaces the scheduler, and the dry-run text names what would be registered', async () => {
  const log = path.join(directory('log'), 'scheduler.log');
  const definition = scheduleDefinition({ root: '/home/x/Brain', platform: 'linux', nodePath: '/usr/bin/node' });
  const result = await applySchedule(definition, { env: { FIRSTBRAIN_TEST_SCHEDULER_LOG: log } });
  assert.deepEqual(result, { ok: true, action: 'registered', simulated: true });
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), { action: 'register', platform: 'linux', taskName: definition.taskName });
  assert.equal(scheduleDryRunText(definition), `crontab: ${definition.cronLine} # ${definition.taskName}`);
  const failing = await applySchedule(definition, { env: { FIRSTBRAIN_TEST_SCHEDULER_LOG: path.join(scratch, 'missing', 'log') } });
  assert.equal(failing.ok, false);
});

test('the doctor and review schedule commands register through the shared module', async () => {
  const lines = [];
  const runner = fakeRunner({ 'crontab -l': { code: 1, stdout: '', stderr: 'no crontab for x\n' } });
  // The payload folder stands in for a vault root: the command loads .brain/runtime/doctor/compat.mjs from it.
  const code = await scheduleCommand(PAYLOAD, { mode: 'RegisterSchedule', time: '06:30' }, (line) => lines.push(line), { runner: runner.run, platform: 'linux', nodePath: '/usr/bin/node' });
  assert.equal(code, 0);
  assert.match(lines.at(-1), /^SCHEDULE: REGISTERED task=firstbrain-doctor-[a-f0-9]{8} daily=06:30$/u);
  assert.match(runner.calls[1].input, /^30 6 \* \* \* cd .+ --mode scheduled >\/dev\/null 2>&1 # firstbrain-doctor-[a-f0-9]{8}\n$/u);
  const failedLines = [];
  const failing = fakeRunner({ 'crontab -l': { code: null, stdout: '', stderr: '', error: Object.assign(new Error('x'), { code: 'ENOENT' }) } });
  assert.equal(await scheduleCommand(PAYLOAD, { mode: 'RegisterSchedule' }, (line) => failedLines.push(line), { runner: failing.run, platform: 'linux', nodePath: '/usr/bin/node' }), 1);
  assert.match(failedLines.join('\n'), /^Add this line with crontab -e[\s\S]+\nSCHEDULE: FAILED task=firstbrain-doctor-[a-f0-9]{8}: crontab -l is not available on this computer \(install it by hand as shown\)$/u);

  const home = directory('review-home');
  const review = fakeRunner();
  const registered = await reviewScheduleCommand('/Users/x/Brain', { runner: review.run, homeDir: home, platform: 'darwin', nodePath: '/usr/local/bin/node' });
  assert.equal(registered.exitCode, 0);
  assert.match(registered.lines[0], /^SCHEDULE: REGISTERED task=dev\.firstbrain\.review\.[a-f0-9]{8} hourly$/u);
  assert.deepEqual(review.calls.map((call) => call.args[0]), ['bootout', 'bootstrap']);
  const dry = await reviewScheduleCommand('/home/x/Brain', { dryRun: true, platform: 'linux', nodePath: '/usr/bin/node' });
  assert.match(dry.lines[0], /^crontab: 7 \* \* \* \* cd '\/home\/x\/Brain' && .+ review check >\/dev\/null 2>&1 # firstbrain-review-[a-f0-9]{8}$/u);
  assert.match(dry.lines[1], /^SCHEDULE: DRY RUN task=firstbrain-review-[a-f0-9]{8} hourly$/u);
});

// --- Doctor: backup repository visibility ---

test('the backup visibility row warns only for a public GitHub repository', () => {
  const policy = (url) => ({ remote: 'backup', url, pushAfterCheckpoint: true });
  const gh = (visibility) => fakeGh({ repos: { 'me/brain': { visibility } } }).run;
  assert.deepEqual(getBrainBackupVisibility(null), { status: 'PASS', detail: 'No backup remote is configured.' });
  assert.equal(getBrainBackupVisibility(policy('https://github.com/me/brain.git'), { runGh: gh('PRIVATE') }).status, 'PASS');
  assert.equal(getBrainBackupVisibility(policy('git@github.com:me/brain.git'), { runGh: gh('INTERNAL') }).status, 'PASS');
  const exposed = getBrainBackupVisibility(policy('https://github.com/me/brain'), { runGh: gh('PUBLIC') });
  assert.equal(exposed.status, 'WARN');
  assert.match(exposed.detail, /^The backup repository me\/brain is PUBLIC/u);
  for (const [runGh, reason] of [
    [fakeGh({ installed: false }).run, 'the GitHub CLI gh is not installed'],
    [fakeGh({ offline: true, repos: { 'me/brain': { visibility: 'PRIVATE' } } }).run, 'gh is not logged in, offline, or has no access to it'],
    [() => ({ code: 0, stdout: 'not json', stderr: '' }), 'gh returned no visibility'],
  ]) {
    assert.deepEqual(getBrainBackupVisibility(policy('https://github.com/me/brain.git'), { runGh }), { status: 'INFO', detail: `The visibility of the backup repository me/brain is unknown (${reason}); make sure it is private.` });
  }
  let called = false;
  const other = getBrainBackupVisibility(policy('/srv/backup.git'), { runGh: () => { called = true; return { code: 0, stdout: '{}' }; } });
  assert.equal(other.status, 'INFO');
  assert.equal(called, false, 'gh was asked about a repository that is not on GitHub.');
});

// --- One-time feature offer of upgraded vaults ---

function offerVault(config = {}) {
  const root = directory('offer');
  mkdirSync(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  const base = JSON.parse(payloadConfigBytes().toString('utf8'));
  return { root, ctx: () => ({ root, runtime, config: { ...base, ...config }, clock: () => new Date() }) };
}

const offerPath = (root) => path.join(root, '.brain', 'runtime', 'state', 'feature-offer.json');
const readOffer = (root) => JSON.parse(readFileSync(offerPath(root), 'utf8'));

test('an upgraded vault gets the feature offer once, listing only the features that are off', async () => {
  assert.equal(FEATURE_OFFER_VERSION, '1.1.0');
  const { root, ctx } = offerVault({ search: { autoContext: true } });
  // Not yet on the offer version, or no evidence of an earlier version: nothing is recorded.
  assert.equal(await recordFeatureOfferEvidence(ctx(), { previousVersion: '1.0.0', currentVersion: '1.0.0' }), false);
  assert.equal(await recordFeatureOfferEvidence(ctx(), { previousVersion: undefined, currentVersion: '1.1.0' }), false);
  assert.equal(await recordFeatureOfferEvidence(ctx(), { previousVersion: '1.1.0', currentVersion: '1.2.0' }), false);
  assert.ok(!existsSync(offerPath(root)));
  // The first start after the upgrade from 1.0.0.
  assert.equal(await recordFeatureOfferEvidence(ctx(), { previousVersion: '1.0.0', currentVersion: '1.1.0' }), true);
  assert.deepEqual([readOffer(root).status, readOffer(root).from], ['pending', '1.0.0']);
  assert.equal(await recordFeatureOfferEvidence(ctx(), { previousVersion: '0.4.2', currentVersion: '1.1.0' }), false, 'A recorded offer was replaced.');
  assert.deepEqual(await featuresOff(ctx()), ['backup', 'secrets', 'scheduledDoctor', 'review']);
  const peek = await sessionStartNotices(ctx(), { claim: false });
  assert.match(peek.context, /^## Brain notices\nFeature offer \(shown once\): /u);
  assert.equal(readOffer(root).status, 'pending');
  const shown = await sessionStartNotices(ctx());
  const line = shown.context.split('\n')[1];
  assert.ok(line.length <= 1_800, `${line.length} characters`);
  for (const text of ['backup: a private GitHub copy', 'secrets vault:', 'plain text on disk', 'scheduled doctor:', '--mode register-schedule', 'monthly brain-review:', '1.5M tokens', 'review register-schedule']) {
    assert.ok(line.includes(text), text);
  }
  assert.doesNotMatch(line, /auto-hint/u, 'An enabled feature was offered.');
  assert.match(line, /enable only the ones the user accepts\.$/u);
  assert.match(shown.message, /the agent will offer them once\.$/u);
  assert.deepEqual([readOffer(root).status, readOffer(root).features], ['shown', ['backup', 'secrets', 'scheduledDoctor', 'review']]);
  assert.equal((await sessionStartNotices(ctx())).context, '', 'The offer was shown twice.');
});

test('the offer never appears after a fresh installation or when all five features are on', async () => {
  const fresh = offerVault();
  writeFileSync(offerPath(fresh.root), JSON.stringify({ schemaVersion: 1, status: 'chosen-at-install', version: '1.1.0', at: new Date().toISOString() }));
  assert.equal(await recordFeatureOfferEvidence(fresh.ctx(), { previousVersion: '1.0.0', currentVersion: '1.1.0' }), false);
  assert.equal((await sessionStartNotices(fresh.ctx())).context, '');
  assert.equal(readOffer(fresh.root).status, 'chosen-at-install');

  const allOn = offerVault({
    git: { ...JSON.parse(payloadConfigBytes().toString('utf8')).git, backup: { enabled: true, remote: 'backup', url: '/srv/b.git', pushAfterCheckpoint: true } },
    secrets: { mode: 'vault' }, search: { autoContext: true }, review: { enabled: true },
  });
  writeFileSync(path.join(allOn.root, '.brain', 'runtime', 'state', 'doctor-scheduled.json'), JSON.stringify({ schemaVersion: 1, lastRun: { at: new Date().toISOString(), problems: [] } }));
  // The Kilo plugin's health record of an earlier version is evidence too.
  writeFileSync(path.join(allOn.root, '.brain', 'runtime', 'state', 'plugin-health.json'), JSON.stringify({ schemaVersion: 1, plugin: 'firstbrain', version: '1.0.0' }));
  assert.equal(await recordFeatureOfferEvidence(allOn.ctx(), { previousVersion: undefined, currentVersion: '1.1.0' }), true);
  assert.deepEqual(await featuresOff(allOn.ctx()), []);
  assert.equal((await sessionStartNotices(allOn.ctx())).context, '');
  assert.equal(readOffer(allOn.root).status, 'not-needed');
  // A stale scheduled doctor run counts as off.
  writeFileSync(path.join(allOn.root, '.brain', 'runtime', 'state', 'doctor-scheduled.json'), JSON.stringify({ schemaVersion: 1, lastRun: { at: '2020-01-01T00:00:00.000Z', problems: [] } }));
  assert.deepEqual(await featuresOff(allOn.ctx()), ['scheduledDoctor']);
});
