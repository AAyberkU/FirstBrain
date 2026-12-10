import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  BACKUP_CONFIG_REQUIREMENT,
  BACKUP_STATE_FILE,
  assertAcceptedConfig,
  backupPushArguments,
  backupPushFailureReason,
  checkRemotePolicy,
  createCheckpoint,
  isValidBackupConfig,
} from '../../release/payload/.brain/runtime/index.mjs';
import { backupOptions, compileNotice } from '../../release/payload/.brain/runtime/automation.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const temporaryRoots = [];

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitAll(cwd, message) {
  git(cwd, ['add', '--all']);
  git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '--allow-empty', '-m', message]);
}

async function temporaryVault() {
  const root = await temporaryDirectory('firstbrain-backup-');
  await mkdir(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'workspace'), { recursive: true });
  await mkdir(path.join(root, 'projects'), { recursive: true });
  await writeFile(path.join(root, 'memory', 'processed-daily.json'), `${JSON.stringify({
    $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [],
  }, null, 2)}\n`);
  await writeFile(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*',
    '# firstbrain:workspace-independent:start',
    '# firstbrain:workspace-independent:end',
    '',
  ].join('\n'));
  git(root, ['init', '-q']);
  commitAll(root, 'baseline');
  return root;
}

async function bareRepository() {
  const bare = await temporaryDirectory('firstbrain-backup-bare-');
  git(bare, ['init', '-q', '--bare']);
  return bare;
}

function backup(url, overrides = {}) {
  return { enabled: true, remote: 'backup', url, pushAfterCheckpoint: true, ...overrides };
}

function branchOf(root) {
  return git(root, ['symbolic-ref', '--short', 'HEAD']);
}

function remoteHead(bare, branch) {
  return execFileSync('git', ['rev-parse', '-q', '--verify', `refs/heads/${branch}`], { cwd: bare, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

async function backupState(root) {
  return JSON.parse(await readFile(path.join(root, ...BACKUP_STATE_FILE.split('/')), 'utf8'));
}

async function manual(root, backupConfig, extra = {}) {
  return createCheckpoint(root, { mode: 'manual', explicitlyRequested: true, backup: backupConfig, ...extra });
}

test('git.backup configuration accepts safe remotes and URLs and rejects everything else', async () => {
  const config = JSON.parse(await readFile(path.join(packageRoot, 'release', 'payload', '.brain', 'config.json'), 'utf8'));
  assert.equal(config.git.backup, undefined, 'the payload default leaves git.backup absent (disabled)');
  const withBackup = (value) => ({ ...config, git: { ...config.git, backup: value } });
  for (const value of [
    { enabled: false, remote: 'backup', url: '', pushAfterCheckpoint: true },
    backup('https://github.com/example-user/example-repo.git'),
    backup('https://git.example.com:8443/team/vault.git'),
    backup('ssh://git@github.com/example-user/example-repo.git'),
    backup('git@github.com:example-user/example-repo.git'),
    backup('file:///C:/backups/vault.git'),
    backup('C:\\backups\\vault.git'),
    backup('/srv/backups/vault.git'),
    backup('https://github.com/example-user/example-repo.git', { remote: 'my_backup-1.2', pushAfterCheckpoint: false }),
  ]) {
    assert.equal(isValidBackupConfig(value), true, JSON.stringify(value));
    assert.equal(assertAcceptedConfig(withBackup(value)).git.backup, value);
  }
  for (const value of [
    backup(''),
    backup('https://user:secret-token@github.com/example-user/example-repo.git'),
    backup('https://ghp_exampletoken@github.com/example-user/example-repo.git'),
    backup('http://github.com/example-user/example-repo.git'),
    backup('git://github.com/example-user/example-repo.git'),
    backup('https://github.com/example-user/repo.git\nother'),
    backup('-upload-pack=evil'),
    backup('relative/path.git'),
    backup('https://github.com/example-user/example-repo.git', { remote: '-backup' }),
    backup('https://github.com/example-user/example-repo.git', { remote: 'a..b' }),
    backup('https://github.com/example-user/example-repo.git', { remote: 'name.lock' }),
    backup('https://github.com/example-user/example-repo.git', { remote: 'has space' }),
    backup('https://github.com/example-user/example-repo.git', { enabled: 'true' }),
    backup('https://github.com/example-user/example-repo.git', { extra: true }),
    { enabled: true, remote: 'backup', url: 'https://github.com/example-user/example-repo.git' },
    'https://github.com/example-user/example-repo.git',
    null,
  ]) {
    assert.equal(isValidBackupConfig(value), false, JSON.stringify(value));
    assert.throws(() => assertAcceptedConfig(withBackup(value)), (error) => error.message.includes(BACKUP_CONFIG_REQUIREMENT), JSON.stringify(value));
  }
  assert.deepEqual(backupOptions(config), {});
  assert.deepEqual(backupOptions(withBackup(backup('/srv/vault.git'))), { backup: backup('/srv/vault.git') });
});

test('the push command is exactly one commit to one branch and never forced', () => {
  const args = backupPushArguments('backup', 'a'.repeat(40), 'main');
  assert.deepEqual(args, ['push', '--no-follow-tags', 'backup', `${'a'.repeat(40)}:refs/heads/main`]);
  for (const forbidden of ['--force', '-f', '--force-with-lease', '--mirror', '--tags', '--all', '--delete', '--follow-tags']) {
    assert.equal(args.includes(forbidden), false, forbidden);
  }
  assert.equal(args.some((value) => value.startsWith('+')), false, 'a + refspec forces the update');
  assert.equal(backupPushFailureReason({ timedOut: true }, 15 * 60_000), 'push timed out after 15 minute(s)');
  assert.equal(backupPushFailureReason({ status: 128, stderr: 'fatal: Authentication failed for https://x:y@host/repo' }), 'authentication failed');
  assert.equal(backupPushFailureReason({ status: 128, stderr: 'remote: Repository not found.' }), 'remote repository not found');
  assert.equal(backupPushFailureReason({ status: 1, stderr: ' ! [rejected] abc -> main (non-fast-forward)' }), 'push rejected by the remote (not a fast-forward, or refused)');
  assert.equal(backupPushFailureReason({ status: 128, stderr: 'fatal: unable to access: Could not resolve host: example' }), 'network error');
  assert.equal(backupPushFailureReason({ status: 3, stderr: 'something odd https://token@host' }), 'git push exited with code 3');
});

test('a disabled or absent backup keeps the no-remote rule', async () => {
  const root = await temporaryVault();
  assert.equal(checkRemotePolicy(root, undefined).ok, true);
  git(root, ['remote', 'add', 'origin', 'https://example.invalid/forbidden.git']);
  for (const config of [undefined, { enabled: false, remote: 'origin', url: '', pushAfterCheckpoint: true }, { ...backup('https://example.invalid/forbidden.git'), enabled: false, remote: 'origin' }]) {
    await assert.rejects(manual(root, config), /remotes are forbidden: origin/u);
    assert.equal(checkRemotePolicy(root, config).ok, false);
  }
  await assert.rejects(manual(root, backup('')), /git\.backup configuration is invalid/u);
});

test('an enabled backup adds the missing remote, commits, pushes, and then accepts the matching remote', async () => {
  const root = await temporaryVault();
  const bare = await bareRepository();
  const config = backup(bare);
  const policy = checkRemotePolicy(root, config);
  assert.deepEqual({ ok: policy.ok, missing: policy.missing }, { ok: false, missing: true });
  await writeFile(path.join(root, 'projects', 'note.md'), 'first note\n');
  const now = new Date(2026, 11, 9, 19, 0, 0);
  const first = await manual(root, config, { now });
  assert.equal(first.committed, true);
  assert.deepEqual(git(root, ['remote']).split(/\r?\n/u), ['backup']);
  assert.equal(git(root, ['config', '--get', 'remote.backup.url']), bare);
  assert.equal(checkRemotePolicy(root, config).ok, true);
  const branch = branchOf(root);
  assert.deepEqual(first.backupPush, { pushed: true, ok: true, commit: first.commit, branch });
  assert.equal(remoteHead(bare, branch), first.commit);
  assert.equal(git(bare, ['tag', '--list']), '', 'no tag is pushed');
  const state = await backupState(root);
  assert.deepEqual(state, {
    schemaVersion: 1,
    lastBackupPush: { at: now.toISOString(), date: '2026-12-09', ok: true, remote: 'backup', branch, commit: first.commit },
  });

  const clean = await manual(root, config);
  assert.equal(clean.reason, 'clean');
  assert.deepEqual(clean.backupPush, { pushed: false, ok: true, reason: 'up-to-date', commit: first.commit });

  // A commit made outside the checkpoint (or one whose push failed) is pushed by the next clean run.
  await writeFile(path.join(root, 'projects', 'outside.md'), 'committed elsewhere\n');
  commitAll(root, 'outside commit');
  const ahead = git(root, ['rev-parse', 'HEAD']);
  const retry = await manual(root, config);
  assert.equal(retry.committed, false);
  assert.equal(retry.backupPush.pushed, true);
  assert.equal(remoteHead(bare, branch), ahead);

  const noPush = await manual(root, { ...config, pushAfterCheckpoint: false });
  assert.equal(noPush.backupPush, undefined);
});

test('an enabled backup rejects a different URL, an extra remote, or a separate push URL without changing them', async () => {
  const bare = await bareRepository();
  const config = backup(bare);

  const wrongUrl = await temporaryVault();
  git(wrongUrl, ['remote', 'add', 'backup', 'https://example.invalid/other-secret-token.git']);
  await assert.rejects(manual(wrongUrl, config), (error) => /differs from git\.backup\.url/u.test(error.message) && !error.message.includes('other-secret-token'));
  assert.equal(git(wrongUrl, ['config', '--get', 'remote.backup.url']), 'https://example.invalid/other-secret-token.git');

  const extra = await temporaryVault();
  git(extra, ['remote', 'add', 'origin', 'https://example.invalid/extra.git']);
  await assert.rejects(manual(extra, config), /other than the configured backup remote "backup" are forbidden: origin/u);
  assert.deepEqual(git(extra, ['remote']).split(/\r?\n/u), ['origin'], 'the checkpoint never adds the backup next to a forbidden remote');

  const pushUrl = await temporaryVault();
  git(pushUrl, ['remote', 'add', 'backup', bare]);
  git(pushUrl, ['remote', 'set-url', '--push', 'backup', 'https://example.invalid/elsewhere.git']);
  await assert.rejects(manual(pushUrl, config), /must not set a separate push URL/u);
});

test('a failed push keeps the commit, records the reason, and never forces the remote', async () => {
  const root = await temporaryVault();
  const bare = await bareRepository();
  const config = backup(bare);
  const branch = branchOf(root);
  // Someone else's history on the remote: a forced push would overwrite it.
  const other = await temporaryDirectory('firstbrain-backup-other-');
  git(other, ['init', '-q', '-b', branch]);
  await writeFile(path.join(other, 'other.md'), 'other history\n');
  commitAll(other, 'other history');
  git(other, ['push', '-q', bare, `HEAD:refs/heads/${branch}`]);
  const foreign = remoteHead(bare, branch);

  await writeFile(path.join(root, 'projects', 'note.md'), 'local note\n');
  const result = await manual(root, config, { now: new Date(2026, 11, 9, 20, 0, 0) });
  assert.equal(result.committed, true, 'the commit stands although the push fails');
  assert.equal(git(root, ['rev-parse', 'HEAD']), result.commit);
  assert.deepEqual(result.backupPush, { pushed: false, ok: false, reason: 'push rejected by the remote (not a fast-forward, or refused)', branch });
  assert.equal(remoteHead(bare, branch), foreign, 'the remote branch was not overwritten');
  const state = await backupState(root);
  assert.equal(state.lastBackupPush.ok, false);
  assert.equal(state.lastBackupPush.date, '2026-12-09');
  assert.equal(state.lastBackupPush.reason, result.backupPush.reason);
  assert.equal(state.lastBackupPush.commit, undefined);

  // An unreachable remote is a recorded failure too, and the next run retries it.
  const missing = await temporaryVault();
  const gone = path.join(await temporaryDirectory('firstbrain-backup-gone-'), 'absent.git');
  await writeFile(path.join(missing, 'projects', 'note.md'), 'note\n');
  const failed = await manual(missing, backup(gone));
  assert.equal(failed.committed, true);
  assert.equal(failed.backupPush.ok, false);
  assert.match(failed.backupPush.reason, /not found|exited with code/u);
  git(await temporaryDirectory('firstbrain-backup-unused-'), ['init', '-q', '--bare', gone]);
  const retried = await manual(missing, backup(gone));
  assert.equal(retried.reason, 'clean');
  assert.equal(retried.backupPush.pushed, true);
  assert.equal(remoteHead(gone, branchOf(missing)), failed.commit);
  assert.equal((await backupState(missing)).lastBackupPush.ok, true);
});

test('the automatic checkpoint pushes after its commit when the backup is enabled', async () => {
  const root = await temporaryVault();
  const bare = await bareRepository();
  await writeFile(path.join(root, 'memory', 'daily', '2026-12-09.md'), 'generated summary\n');
  const result = await createCheckpoint(root, {
    mode: 'automatic', now: new Date(2026, 11, 9, 19, 0, 0), paths: ['memory/daily/2026-12-09.md'], backup: backup(bare),
  });
  assert.equal(result.committed, true);
  assert.equal(result.backupPush.pushed, true);
  assert.equal(remoteHead(bare, branchOf(root)), result.commit);
});

test('session context warns once about a failing backup push only while the backup is enabled', async () => {
  const root = await temporaryDirectory('firstbrain-backup-notice-');
  const statePath = path.join(root, ...BACKUP_STATE_FILE.split('/'));
  await mkdir(path.dirname(statePath), { recursive: true });
  const runtime = await import(pathToFileURL(path.join(packageRoot, 'release', 'payload', '.brain', 'runtime', 'index.mjs')).href);
  const config = (enabled) => ({ automation: { compileValidatedMemory: true, compileLocalHour: 18 }, git: { backup: { ...backup('/srv/vault.git'), enabled } } });
  const ctx = (enabled) => ({ root, runtime, config: config(enabled), clock: () => new Date(2026, 11, 10, 9, 0, 0) });
  await writeFile(statePath, JSON.stringify({ schemaVersion: 1, lastBackupPush: { at: new Date(2026, 11, 9, 19, 0, 0).toISOString(), date: '2026-12-09', ok: false, remote: 'backup', branch: 'main', reason: 'authentication failed' } }));
  const failing = await compileNotice(ctx(true));
  assert.match(failing.context, /The Brain backup push to the "backup" remote failed on 2026-12-09: authentication failed\. Commits stay local/u);
  assert.match(failing.message, /backup push is failing \(authentication failed\)/u);
  assert.deepEqual(await compileNotice(ctx(false)), { context: '', message: '' });
  await writeFile(statePath, JSON.stringify({ schemaVersion: 1, lastBackupPush: { at: new Date().toISOString(), date: '2026-12-10', ok: true, remote: 'backup', branch: 'main', commit: 'a'.repeat(40) } }));
  assert.deepEqual(await compileNotice(ctx(true)), { context: '', message: '' });
});
