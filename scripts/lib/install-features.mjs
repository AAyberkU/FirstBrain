// The five features a fresh installation turns on by default and asks about (brain.md): the private
// backup remote, the secrets vault, the scheduled daily doctor, the per-prompt auto-hint, and the
// monthly brain-review. install.mjs parses the choices; this module checks and creates the GitHub
// backup repository through the GitHub CLI (`gh`), and registers the OS schedules at Finalize through
// the vault's own installed scripts. Existing vaults are never changed by an upgrade; they get a
// one-time session-start offer instead (sessionStartNotices in the payload automation.mjs).
//
// Every external command runs through an injectable synchronous runner `(file, args, options) =>
// { code, stdout, stderr, error }`. FIRSTBRAIN_TEST_GH_EXE names a Node script that stands in for
// `gh` (a path that does not exist means gh is not installed); the test suites always set it, so no
// test reaches the real GitHub CLI.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { testPackageBackupConfiguration } from './package-common.mjs';

export const GH_OVERRIDE_ENV = 'FIRSTBRAIN_TEST_GH_EXE';
const GH_TIMEOUT_MS = 60_000;
const SCHEDULE_TIMEOUT_MS = 180_000;
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/u;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;

/** The default choices of a fresh installation: every feature on, the backup created with gh. */
export const DEFAULT_INSTALL_CHOICES = Object.freeze({
  backup: Object.freeze({ mode: 'create', name: null, url: null }),
  secrets: 'vault',
  scheduledDoctor: true,
  autoHint: true,
  review: true,
});

/** `on`/`off` (also true/false, yes/no) as a boolean; throws on anything else. */
export function parseOnOff(name, value) {
  const text = String(value).toLowerCase();
  if (['on', 'true', 'yes'].includes(text)) return true;
  if (['off', 'false', 'no'].includes(text)) return false;
  throw new Error(`Invalid --${name} value '${value}'; expected on or off.`);
}

/** `--backup create|create:<name>|url:<url>|off` as `{ mode, name, url }`; throws on anything else. */
export function parseBackupChoice(value) {
  const text = String(value);
  const lower = text.toLowerCase();
  if (lower === 'off' || lower === 'no' || lower === 'false') return { mode: 'off', name: null, url: null };
  if (lower === 'create') return { mode: 'create', name: null, url: null };
  if (lower.startsWith('create:')) {
    const name = text.slice('create:'.length);
    if (!REPOSITORY_NAME.test(name) || name === '.' || name === '..' || name.toLowerCase().endsWith('.git')) {
      throw new Error(`Invalid --backup repository name '${name}'; use letters, digits, '.', '-', and '_' (at most 100 characters).`);
    }
    return { mode: 'create', name, url: null };
  }
  if (lower.startsWith('url:')) {
    const url = text.slice('url:'.length);
    if (!testPackageBackupConfiguration({ enabled: true, remote: 'backup', url, pushAfterCheckpoint: true })) {
      throw new Error('Invalid --backup URL: use an https:// or ssh:// URL, user@host:path, a file:/// URL, or an absolute path, without embedded credentials.');
    }
    return { mode: 'url', name: null, url };
  }
  throw new Error(`Invalid --backup value '${value}'; expected create, create:<name>, url:<url>, or off.`);
}

/** The default backup repository name: the target folder name (sanitized) plus `-backup`. */
export function defaultBackupRepositoryName(targetRoot) {
  const base = path.basename(path.resolve(targetRoot)).replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[.-]+|[.-]+$/gu, '').slice(0, 90);
  return `${base || 'brain'}-backup`;
}

/** The default synchronous runner: `gh` (or the FIRSTBRAIN_TEST_GH_EXE double) without a shell. */
export function defaultGhRunner(env = process.env) {
  return (args) => {
    const override = env[GH_OVERRIDE_ENV];
    let result;
    if (typeof override === 'string' && override !== '') {
      if (!fs.existsSync(override)) return { code: null, stdout: '', stderr: '', error: Object.assign(new Error('gh not found'), { code: 'ENOENT' }) };
      result = spawnSync(process.execPath, [override, ...args], { encoding: 'utf8', windowsHide: true, timeout: GH_TIMEOUT_MS, env });
    } else {
      result = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, timeout: GH_TIMEOUT_MS, env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
    }
    return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error ?? null };
  };
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? '';
}

/**
 * Parses a GitHub repository URL (https://github.com/<owner>/<name>[.git], git@github.com:<owner>/
 * <name>[.git], or ssh://git@github.com/<owner>/<name>[.git]) into `<owner>/<name>`, or null.
 */
export function githubRepositoryOf(url) {
  const match = /^(?:https:\/\/(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/iu.exec(String(url));
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * The GitHub CLI state: `{ available, authenticated, login, detail }`. Read-only: `gh --version`,
 * `gh auth status`, and `gh api user`.
 */
export function getGhStatus(runGh) {
  const version = runGh(['--version']);
  if (version.error?.code === 'ENOENT' || (version.code !== 0 && version.error)) return { available: false, authenticated: false, login: null, detail: 'the GitHub CLI (gh) is not installed' };
  if (version.code !== 0) return { available: false, authenticated: false, login: null, detail: `gh --version failed: ${firstLine(version.stderr) || `exit ${version.code}`}` };
  const auth = runGh(['auth', 'status', '--hostname', 'github.com']);
  if (auth.code !== 0) return { available: true, authenticated: false, login: null, detail: 'gh is not logged in to github.com (run gh auth login)' };
  const user = runGh(['api', 'user', '--jq', '.login']);
  const login = firstLine(user.stdout);
  if (user.code !== 0 || !GITHUB_LOGIN.test(login)) return { available: true, authenticated: false, login: null, detail: `gh could not read the GitHub user: ${firstLine(user.stderr) || `exit ${user.code}`}` };
  return { available: true, authenticated: true, login, detail: `gh is logged in as ${login}` };
}

/**
 * `gh repo view <owner/name> --json visibility,url,sshUrl`: `{ state: 'found', visibility, url,
 * sshUrl }`, `{ state: 'missing' }` when GitHub reports no such repository, or `{ state: 'unknown',
 * detail }` (gh missing, not logged in, offline, or no access).
 */
export function viewGithubRepository(runGh, repository) {
  const result = runGh(['repo', 'view', repository, '--json', 'visibility,url,sshUrl']);
  if (result.error?.code === 'ENOENT') return { state: 'unknown', detail: 'the GitHub CLI (gh) is not installed' };
  if (result.code !== 0) {
    if (/could not resolve to a repository|not found/iu.test(`${result.stderr}${result.stdout}`)) return { state: 'missing' };
    return { state: 'unknown', detail: firstLine(result.stderr) || firstLine(result.error?.message) || `exit ${result.code}` };
  }
  try {
    const value = JSON.parse(result.stdout);
    const visibility = typeof value?.visibility === 'string' ? value.visibility.toUpperCase() : '';
    if (!visibility) return { state: 'unknown', detail: 'gh returned no visibility' };
    return { state: 'found', visibility, url: typeof value.url === 'string' ? value.url : '', sshUrl: typeof value.sshUrl === 'string' ? value.sshUrl : '' };
  } catch {
    return { state: 'unknown', detail: 'gh returned unreadable JSON' };
  }
}

// The Git URL of a GitHub repository: the SSH URL when gh is configured for SSH, else HTTPS.
function repositoryGitUrl(runGh, repository, view) {
  const protocol = runGh(['config', 'get', 'git_protocol', '--host', 'github.com']);
  if (protocol.code === 0 && firstLine(protocol.stdout).toLowerCase() === 'ssh' && view.sshUrl) return view.sshUrl;
  const https = view.url || `https://github.com/${repository}`;
  return https.endsWith('.git') ? https : `${https}.git`;
}

/**
 * What the backup choice will do, without changing anything (Plan): `{ action, repository, lines }`
 * where action is `off`, `url`, `create`, `reuse`, or `skip`, and `lines` are the Plan output lines.
 */
export function planBackup(choice, targetRoot, runGh) {
  if (choice.mode === 'off') return { action: 'off', repository: null, lines: ['Backup: off (--backup off; set git.backup in .brain/config.json later to enable it)'] };
  if (choice.mode === 'url') {
    const repository = githubRepositoryOf(choice.url);
    if (repository !== null) {
      const view = viewGithubRepository(runGh, repository);
      if (view.state === 'found' && view.visibility === 'PUBLIC') {
        return { action: 'skip', repository, lines: [`WARNING: Backup skipped: the supplied GitHub repository ${repository} is public, and the backup holds the whole brain. Make it private, or pass another --backup value; the installation continues without a backup.`] };
      }
    }
    return { action: 'url', repository, lines: ['Backup: on; the supplied repository URL becomes git.backup (remote "backup"); the daily checkpoint adds the remote and pushes to it'] };
  }
  const status = getGhStatus(runGh);
  if (!status.authenticated) {
    return { action: 'skip', repository: null, lines: [`WARNING: Backup skipped: ${status.detail}. Install gh and run gh auth login, or pass --backup url:<url>; the installation continues without a backup.`] };
  }
  const repository = `${status.login}/${choice.name ?? defaultBackupRepositoryName(targetRoot)}`;
  const view = viewGithubRepository(runGh, repository);
  if (view.state === 'found' && view.visibility === 'PUBLIC') {
    return { action: 'skip', repository, lines: [`WARNING: Backup skipped: the GitHub repository ${repository} already exists and is public. Pass --backup create:<another name> or a private --backup url:<url>; the installation continues without a backup.`] };
  }
  if (view.state === 'found') return { action: 'reuse', repository, lines: [`Backup: on; reuse the existing private GitHub repository ${repository} as git.backup (remote "backup"); the daily checkpoint pushes to it`] };
  return { action: 'create', repository, lines: [`Backup: on; Apply creates the private GitHub repository ${repository} with gh as git.backup (remote "backup"); the daily checkpoint pushes to it`] };
}

/**
 * Resolves the backup choice for Apply: creates the private repository when needed. Resolves to
 * `{ url, outcome, repository, lines }`; `url` is null when the backup is off or skipped (a skip is a
 * warning, never a failure). Never makes a repository public and never pushes.
 */
export function resolveBackup(choice, targetRoot, runGh) {
  const planned = planBackup(choice, targetRoot, runGh);
  if (planned.action === 'off') return { url: null, outcome: 'off', repository: null, lines: ['Backup: off'] };
  if (planned.action === 'skip') return { url: null, outcome: 'skipped', repository: planned.repository, lines: planned.lines };
  if (planned.action === 'url') return { url: choice.url, outcome: 'url', repository: planned.repository, lines: ['Backup: on (the supplied repository URL, remote "backup"); the first daily checkpoint adds the remote and pushes'] };
  const repository = planned.repository;
  if (planned.action === 'create') {
    const created = runGh(['repo', 'create', repository, '--private', '--description', 'FirstBrain backup (private; pushed by the daily checkpoint)']);
    if (created.code !== 0) {
      return { url: null, outcome: 'skipped', repository, lines: [`WARNING: Backup skipped: gh repo create failed: ${firstLine(created.stderr) || firstLine(created.error?.message) || `exit ${created.code}`}. Pass --backup url:<url> or set git.backup later; the installation continues without a backup.`] };
    }
  }
  let view = viewGithubRepository(runGh, repository);
  // A repository created a moment ago with --private may not be visible to the API yet.
  if (planned.action === 'create' && view.state !== 'found') view = { state: 'found', visibility: 'PRIVATE', url: `https://github.com/${repository}`, sshUrl: `git@github.com:${repository}.git` };
  if (view.state !== 'found' || view.visibility === 'PUBLIC') {
    const reason = view.state === 'found' ? 'it is public' : `its visibility could not be confirmed (${view.detail ?? 'not found'})`;
    return { url: null, outcome: 'skipped', repository, lines: [`WARNING: Backup skipped: the GitHub repository ${repository} was not used because ${reason}. Set git.backup later; the installation continues without a backup.`] };
  }
  const url = repositoryGitUrl(runGh, repository, view);
  if (!testPackageBackupConfiguration({ enabled: true, remote: 'backup', url, pushAfterCheckpoint: true })) {
    return { url: null, outcome: 'skipped', repository, lines: [`WARNING: Backup skipped: gh returned an unusable URL for ${repository}. Set git.backup later; the installation continues without a backup.`] };
  }
  const verb = planned.action === 'create' ? 'created' : 'reused';
  return { url, outcome: verb, repository, lines: [`Backup: on (${verb} the private GitHub repository ${repository}, remote "backup"); the first daily checkpoint adds the remote and pushes. If a push fails with an authentication error, run gh auth setup-git once.`] };
}

/** The vault scripts that register each schedule, run from the vault root. */
export const SCHEDULE_COMMANDS = Object.freeze({
  scheduledDoctor: Object.freeze({ label: 'Scheduled doctor', script: ['.brain', 'managed', 'scripts', 'brain-doctor.mjs'], args: ['--mode', 'register-schedule'], manual: 'node .brain/managed/scripts/brain-doctor.mjs --mode register-schedule' }),
  review: Object.freeze({ label: 'Brain-review schedule', script: ['.brain', 'runtime', 'claude', 'brain-claude.mjs'], args: ['review', 'register-schedule'], manual: 'node .brain/runtime/claude/brain-claude.mjs review register-schedule' }),
});

/**
 * Registers one schedule by running the vault's installed script (Finalize). Returns the output line;
 * a failure is a WARNING line with the manual command, never an exception.
 */
export function registerVaultSchedule(targetRoot, name, { env = process.env, runNode } = {}) {
  const command = SCHEDULE_COMMANDS[name];
  const run = runNode ?? ((script, args) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: targetRoot, env, encoding: 'utf8', windowsHide: true, timeout: SCHEDULE_TIMEOUT_MS });
    return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error ?? null };
  });
  const result = run(path.join(targetRoot, ...command.script), command.args);
  const lines = String(result.stdout ?? '').split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const last = lines.filter((line) => line.startsWith('SCHEDULE: ')).at(-1) ?? '';
  if (result.code === 0 && last.startsWith('SCHEDULE: REGISTERED')) return `${command.label}: registered (${last.slice('SCHEDULE: REGISTERED '.length)})`;
  const reason = last || firstLine(result.stderr) || firstLine(result.error?.message) || `exit ${result.code}`;
  return `WARNING: ${command.label} not registered: ${reason}. Register it later from the vault root: ${command.manual}`;
}
