import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJson } from './lib/atomic-write.mjs';
import { acquireFileLock, withFileLock } from './lib/file-lock.mjs';
import { assertRelativePath } from './lib/path-policy.mjs';
import { assertSafePersistentText, isValidBackupConfig } from './lib/validate.mjs';
import { validateProcessedDailyLedger } from './knowledge-store.mjs';
import { parseValidatedSummaryDocument } from './memory-store.mjs';
import { PREFIX, WORKSPACE_IGNORE_MARKERS } from './lib/identity.mjs';

const COMMIT_IDENTITY = ['-c', 'user.name=FirstBrain', '-c', `user.email=${PREFIX}@localhost`];

// The workspace ownership block of either marker family (lib/identity.mjs): { begin, end, pair } for
// exactly one start and one end marker line of one family with start before end, else null. A start
// or end of the other family, or a second marker, makes the block malformed.
function findWorkspaceIgnoreBlock(lines) {
  const begins = [];
  const ends = [];
  lines.forEach((line, index) => {
    for (const pair of WORKSPACE_IGNORE_MARKERS) {
      if (line === pair.start) begins.push({ index, pair });
      if (line === pair.end) ends.push({ index, pair });
    }
  });
  if (begins.length !== 1 || ends.length !== 1 || begins[0].pair !== ends[0].pair || begins[0].index >= ends[0].index) return null;
  return { begin: begins[0].index, end: ends[0].index, pair: begins[0].pair };
}
const BINARY_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp']);

function git(root, args, options = {}) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  if (options.allowExit?.includes(result.status)) return result;
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `git exited ${result.status}`).trim());
  return result;
}

function localDate(now) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export const BACKUP_STATE_FILE = '.brain/runtime/state/backup-state.json';
const BACKUP_PUSH_TIMEOUT_MS = 15 * 60_000;
const BACKUP_OUTPUT_LIMIT = 64 * 1024;

// The enabled backup policy from the vault's git.backup, or undefined when it is absent or disabled.
function backupPolicy(backup) {
  if (backup === undefined || backup === null) return undefined;
  if (!isValidBackupConfig(backup)) throw new Error('The git.backup configuration is invalid.');
  if (backup.enabled !== true) return undefined;
  return { remote: backup.remote, url: backup.url, pushAfterCheckpoint: backup.pushAfterCheckpoint };
}

function configValues(root, key) {
  return git(root, ['config', '--get-all', key], { allowExit: [0, 1] }).stdout.split(/\r?\n/u).filter(Boolean);
}

// Read-only remote policy check, shared by the checkpoint and tests (the doctor mirrors it in
// .brain/runtime/doctor/brain-common.mjs).
// Without an enabled backup the Brain root has no remote. With one, the only allowed remote is the
// configured backup with exactly the configured URL and no separate push URL. Messages never contain
// a URL, because a URL can carry a credential.
export function checkRemotePolicy(vaultRoot, backup) {
  const root = path.resolve(vaultRoot);
  const policy = backupPolicy(backup);
  const remotes = git(root, ['remote']).stdout.split(/\r?\n/u).map((name) => name.trim()).filter(Boolean);
  if (!policy) {
    return remotes.length
      ? { ok: false, missing: false, message: `Git remotes are forbidden: ${remotes.join(', ')}` }
      : { ok: true, missing: false, message: 'No remote is configured.' };
  }
  const others = remotes.filter((name) => name !== policy.remote);
  if (others.length) {
    return { ok: false, missing: false, message: `Git remotes other than the configured backup remote "${policy.remote}" are forbidden: ${others.join(', ')}` };
  }
  if (!remotes.includes(policy.remote)) {
    return { ok: false, missing: true, message: `The configured backup remote "${policy.remote}" does not exist yet; the next checkpoint adds it.` };
  }
  const urls = configValues(root, `remote.${policy.remote}.url`);
  if (urls.length !== 1 || urls[0] !== policy.url) {
    return { ok: false, missing: false, message: `The URL of the backup remote "${policy.remote}" differs from git.backup.url; fix the remote or the configuration by hand.` };
  }
  if (configValues(root, `remote.${policy.remote}.pushurl`).length) {
    return { ok: false, missing: false, message: `The backup remote "${policy.remote}" must not set a separate push URL.` };
  }
  return { ok: true, missing: false, message: `Only the configured backup remote "${policy.remote}" exists.` };
}

// Enforces the policy before a checkpoint: a missing backup remote is added with the configured URL;
// any other mismatch fails. A remote is never rewritten or removed.
function enforceRemotePolicy(root, policy, backup) {
  const state = checkRemotePolicy(root, backup);
  if (state.ok) return;
  if (!state.missing) throw new Error(state.message);
  try { git(root, ['remote', 'add', policy.remote, policy.url]); }
  catch { throw new Error(`Could not add the configured backup remote "${policy.remote}".`); }
  const added = checkRemotePolicy(root, backup);
  if (!added.ok) throw new Error(added.message);
}

// The exact push command: one commit to one branch, never forced, no tags.
export function backupPushArguments(remote, commit, branch) {
  return ['push', '--no-follow-tags', remote, `${commit}:refs/heads/${branch}`];
}

// A one-line, content-free reason for a failed push (never Git's own output, which may name a URL).
// Mirrored by getBrainBackupPushFailureReasonSync in .brain/runtime/doctor/brain-common.mjs.
export function backupPushFailureReason({ status, stderr = '', timedOut = false, error } = {}, timeoutMs = BACKUP_PUSH_TIMEOUT_MS) {
  if (timedOut) return `push timed out after ${Math.round(timeoutMs / 60_000)} minute(s)`;
  if (error) return 'git could not be started';
  const text = String(stderr);
  if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied|returned error: 40[13]|HTTP 40[13]/iu.test(text)) return 'authentication failed';
  if (/Repository not found|does not appear to be a git repository|returned error: 404|not found/iu.test(text)) return 'remote repository not found';
  if (/\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|failed to push some refs/iu.test(text)) return 'push rejected by the remote (not a fast-forward, or refused)';
  if (/Could not resolve host|Failed to connect|Connection (?:refused|reset|timed out)|unable to access|Network is unreachable|timed out/iu.test(text)) return 'network error';
  if (/RPC failed|HTTP 413|too large|exceeds/iu.test(text)) return 'transfer failed (size limit or RPC error)';
  return `git push exited with code ${status ?? 'unknown'}`;
}

function runGitAsync(root, args, timeoutMs) {
  return new Promise((resolve) => {
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    let child;
    try {
      child = spawn('git', ['-C', root, ...args], { windowsHide: true, env, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ status: null, stderr, timedOut, error });
      return;
    }
    const finish = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { if (stderr.length < BACKUP_OUTPUT_LIMIT) stderr += chunk; });
    child.on('error', (error) => finish({ status: null, stderr, timedOut, error }));
    child.on('close', (status) => finish({ status, stderr, timedOut }));
  });
}

async function recordBackupPush(root, record) {
  await atomicWriteJson(path.join(root, ...BACKUP_STATE_FILE.split('/')), { schemaVersion: 1, lastBackupPush: record });
}

// Pushes the current branch to the backup remote when the remote-tracking ref is not already at HEAD,
// and records the outcome in BACKUP_STATE_FILE. It never throws: a failed push leaves every commit in
// place and is retried by the next checkpoint. Concurrent pushes are skipped, never queued.
export async function pushBackup(vaultRoot, backup, options = {}) {
  const root = path.resolve(vaultRoot);
  const timeoutMs = options.timeoutMs ?? BACKUP_PUSH_TIMEOUT_MS;
  const now = options.now ?? new Date();
  let policy;
  try { policy = backupPolicy(backup); }
  catch { return { pushed: false, ok: false, reason: 'invalid git.backup configuration' }; }
  if (!policy) return { pushed: false, ok: true, reason: 'disabled' };
  let lock;
  try { lock = await acquireFileLock(root, 'git-backup-push', { timeoutMs: 0 }); }
  catch { return { pushed: false, ok: true, reason: 'busy' }; }
  try {
    let branch;
    let commit;
    try {
      const reference = git(root, ['symbolic-ref', '-q', 'HEAD'], { allowExit: [0, 1] });
      const head = git(root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { allowExit: [0, 1] });
      if (reference.status !== 0 || head.status !== 0) return { pushed: false, ok: true, reason: 'no-branch' };
      branch = reference.stdout.trim().replace(/^refs\/heads\//u, '');
      commit = head.stdout.trim();
      const tracking = git(root, ['rev-parse', '-q', '--verify', `refs/remotes/${policy.remote}/${branch}`], { allowExit: [0, 1] });
      if (tracking.status === 0 && tracking.stdout.trim() === commit) return { pushed: false, ok: true, reason: 'up-to-date', commit };
    } catch {
      const reason = 'repository state could not be read';
      await recordBackupPush(root, { at: now.toISOString(), date: localDate(now), ok: false, remote: policy.remote, reason }).catch(() => {});
      return { pushed: false, ok: false, reason };
    }
    const outcome = await runGitAsync(root, backupPushArguments(policy.remote, commit, branch), timeoutMs);
    const ok = outcome.status === 0 && !outcome.timedOut && !outcome.error;
    const record = ok
      ? { at: now.toISOString(), date: localDate(now), ok: true, remote: policy.remote, branch, commit }
      : { at: now.toISOString(), date: localDate(now), ok: false, remote: policy.remote, branch, reason: backupPushFailureReason(outcome, timeoutMs) };
    try { await recordBackupPush(root, record); }
    catch { /* The push outcome is still returned; the state file is best effort. */ }
    return ok ? { pushed: true, ok: true, commit, branch } : { pushed: false, ok: false, reason: record.reason, branch };
  } finally {
    await lock.release().catch(() => {});
  }
}

function stagedPaths(root) {
  return gitPaths(root, ['diff', '--cached', '--name-only']);
}

function gitPaths(root, args) {
  return git(root, [...args, '-z']).stdout.split('\0').filter(Boolean);
}

function normalizeGitPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new Error('Checkpoint received an invalid Git path.');
  }
  const normalized = value.replaceAll('\\', '/');
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(value)) {
    throw new Error(`Unsafe checkpoint path: ${value}`);
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe checkpoint path: ${value}`);
  }
  return normalized;
}

function snapshotIndex(root) {
  const reported = git(root, ['rev-parse', '--git-path', 'index']).stdout.trim();
  const indexPath = path.isAbsolute(reported) ? reported : path.resolve(root, reported);
  return { indexPath, existed: existsSync(indexPath), bytes: existsSync(indexPath) ? readFileSync(indexPath) : undefined };
}

function restoreIndex(snapshot) {
  if (!snapshot.existed) {
    rmSync(snapshot.indexPath, { force: true });
    return;
  }
  const temporary = `${snapshot.indexPath}.${PREFIX}-${process.pid}.restore`;
  writeFileSync(temporary, snapshot.bytes, { flag: 'wx' });
  try { renameSync(temporary, snapshot.indexPath); }
  finally { rmSync(temporary, { force: true }); }
}

function assertNoSensitivePaths(paths) {
  const unsafe = paths.filter((name) => (
    /(^|\/)\.env(?:\.|$)/iu.test(name)
    || /\.(?:key|pem|pfx|p12)$/iu.test(name)
    || /settings\.local\.json$/iu.test(name)
  ));
  if (unsafe.length) throw new Error(`Sensitive paths would be committed: ${unsafe.join(', ')}`);
}

function escapeGitignoreSegment(value) {
  return value.replace(/[\\[\]?!*# ]/gu, '\\$&');
}

function workspaceIgnoreEntry(name) {
  return `/workspace/${escapeGitignoreSegment(name)}/`;
}

function workspaceChildren(root) {
  const workspace = path.join(root, 'workspace');
  if (!existsSync(workspace) || !lstatSync(workspace).isDirectory()) {
    throw new Error('Workspace ownership boundary requires workspace/README.md.');
  }
  assertNoReparseAncestors(root, workspace);
  const readme = path.join(workspace, 'README.md');
  if (!existsSync(readme) || !lstatSync(readme).isFile()) {
    throw new Error('Workspace ownership boundary requires workspace/README.md.');
  }

  return readdirSync(workspace, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => {
      const child = path.join(workspace, entry.name);
      assertNoReparseAncestors(root, child);
      const marker = path.join(child, '.git');
      let independent = false;
      if (existsSync(marker)) {
        assertNoReparseAncestors(root, marker);
        const details = lstatSync(marker);
        if (!details.isFile() && !details.isDirectory()) {
          throw new Error(`Workspace .git marker must be a file or directory: workspace/${entry.name}/.git`);
        }
        independent = true;
      }
      return { name: entry.name, relative: `workspace/${entry.name}`, independent };
    })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

function assertNoReparseAncestors(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Checkpoint path escapes the Brain root: ${candidate}`);
  }
  let current = resolvedRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (!existsSync(current)) break;
    if (lstatSync(current).isSymbolicLink()) {
      throw new Error(`Checkpoint path must not contain a reparse point or symbolic link: ${current}`);
    }
  }
}

function assertNoGitlinks(root) {
  const records = git(root, ['ls-files', '--stage', '-z']).stdout.split('\0').filter(Boolean);
  const gitlinks = records
    .filter((record) => record.startsWith('160000 '))
    .map((record) => record.slice(record.indexOf('\t') + 1));
  if (gitlinks.length) throw new Error(`Brain root index contains forbidden mode-160000 gitlinks: ${gitlinks.join(', ')}`);
}

function unescapeGitignoreSegment(value) {
  return value.replace(/\\(.)/gu, '$1');
}

// Plans the explicit workspace ownership block from the current direct children of workspace/:
// every independent child (one with its own .git) gets an entry, and an entry is dropped only when its
// directory no longer exists. An entry whose directory still exists without .git, or any line that is
// not a plain entry, is kept as is, so the boundary assertion still fails and a human decides. A
// missing or duplicated block, or legacy blanket rules, are left alone for the same reason. A block with
// pre-1.0 `kilo-brain` markers is rewritten with `firstbrain` markers (self-heal).
export function planWorkspaceIgnoreBlock(vaultRoot) {
  const root = path.resolve(vaultRoot);
  const gitignorePath = path.join(root, '.gitignore');
  const none = { changed: false, added: [], removed: [], blocked: [] };
  if (!existsSync(gitignorePath) || !lstatSync(gitignorePath).isFile()) return none;
  assertNoReparseAncestors(root, gitignorePath);
  const bytes = readFileSync(gitignorePath);
  const bom = startsWithBytes(bytes, [0xef, 0xbb, 0xbf]);
  if (!bom && (startsWithBytes(bytes, [0xff, 0xfe]) || startsWithBytes(bytes, [0xfe, 0xff]))) return none;
  const content = decodePersistentText(bytes, '.gitignore');
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/u);
  if (lines.includes('/workspace/*') || lines.includes('!/workspace/README.md')) return none;
  const block = findWorkspaceIgnoreBlock(lines);
  if (!block) return none;
  const legacyMarkers = block.pair !== WORKSPACE_IGNORE_MARKERS[0];
  const children = workspaceChildren(root);
  const actual = lines.slice(block.begin + 1, block.end);
  const independent = children.filter((child) => child.independent).map((child) => workspaceIgnoreEntry(child.name));
  const independentSet = new Set(independent);
  const blocked = [];
  const removed = [];
  for (const line of actual) {
    if (independentSet.has(line)) continue;
    const match = /^\/workspace\/(.+)\/$/u.exec(line);
    const name = match ? unescapeGitignoreSegment(match[1]) : '';
    if (match && !/[/\\]/u.test(name) && workspaceIgnoreEntry(name) === line
        && !existsSync(path.join(root, 'workspace', name))) {
      removed.push(line);
    } else {
      blocked.push(line);
    }
  }
  const added = independent.filter((entry) => !actual.includes(entry));
  const next = [...independent, ...blocked.filter((line, index) => blocked.indexOf(line) === index)];
  const changed = legacyMarkers || next.length !== actual.length || next.some((entry, index) => entry !== actual[index]);
  if (!changed) return { ...none, blocked };
  const updated = [
    ...lines.slice(0, block.begin), WORKSPACE_IGNORE_MARKERS[0].start, ...next,
    WORKSPACE_IGNORE_MARKERS[0].end, ...lines.slice(block.end + 1),
  ].join(newline);
  return { changed, added, removed, blocked, content: updated, bom, gitignorePath };
}

// Rewrites only the lines inside the ownership block (same line endings and BOM), atomically.
export function syncWorkspaceIgnoreBlock(vaultRoot) {
  const plan = planWorkspaceIgnoreBlock(vaultRoot);
  if (!plan.changed) return { changed: false, added: [], removed: [], blocked: plan.blocked };
  const body = Buffer.from(plan.content, 'utf8');
  const bytes = plan.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
  const temporary = `${plan.gitignorePath}.${PREFIX}-${process.pid}.tmp`;
  writeFileSync(temporary, bytes, { flag: 'wx' });
  try { renameSync(temporary, plan.gitignorePath); }
  finally { rmSync(temporary, { force: true }); }
  return { changed: true, added: plan.added, removed: plan.removed, blocked: plan.blocked };
}

function assertHybridWorkspaceBoundary(root) {
  const children = workspaceChildren(root);
  const gitignorePath = path.join(root, '.gitignore');
  if (!existsSync(gitignorePath) || !lstatSync(gitignorePath).isFile()) {
    throw new Error('Workspace ownership boundary requires a root .gitignore.');
  }
  assertNoReparseAncestors(root, gitignorePath);
  const content = decodePersistentText(readFileSync(gitignorePath), '.gitignore');
  const lines = content.split(/\r?\n/u);
  if (lines.includes('/workspace/*') || lines.includes('!/workspace/README.md')) {
    throw new Error('Legacy blanket workspace ignore rules are forbidden.');
  }
  const block = findWorkspaceIgnoreBlock(lines);
  if (!block) {
    throw new Error('The explicit workspace ownership block in .gitignore is missing or malformed.');
  }
  const actualEntries = lines.slice(block.begin + 1, block.end);
  const expectedEntries = children.filter((child) => child.independent).map((child) => workspaceIgnoreEntry(child.name));
  if (actualEntries.length !== expectedEntries.length
      || actualEntries.some((entry, index) => entry !== expectedEntries[index])) {
    const missing = expectedEntries.filter((entry) => !actualEntries.includes(entry));
    const unexpected = actualEntries.filter((entry) => !expectedEntries.includes(entry));
    const parts = [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      unexpected.length ? `not an independent repository (a workspace directory without .git, or not a plain entry): ${unexpected.join(', ')}` : '',
    ].filter(Boolean);
    throw new Error(`Workspace independent-child ignore entries are stale; ${parts.join('; ') || 'order differs'}; expected: ${expectedEntries.join(', ') || '(none)'}`);
  }

  for (const child of children) {
    const ignored = git(root, ['check-ignore', '-q', '--no-index', '--', `${child.relative}/`], { allowExit: [0, 1] }).status === 0;
    if (child.independent) {
      if (!ignored) throw new Error(`Independent workspace child is not ignored by Brain root: ${child.relative}`);
      const indexed = git(root, ['ls-files', '-z', '--', `${child.relative}/`]).stdout.split('\0').filter(Boolean);
      if (indexed.length) throw new Error(`Independent workspace child is present in the Brain root index: ${child.relative}`);
    } else if (ignored) {
      throw new Error(`Brain-root-owned workspace child is blanket ignored: ${child.relative}`);
    }
  }
  assertNoGitlinks(root);
}

function automaticPaths(root, values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('Automatic checkpoint requires explicit generated paths.');
  }
  const seen = new Set();
  return values.map((value) => {
    const relative = assertRelativePath(value).split(path.sep).join('/');
    if (!/^(?:(?:memory|knowledge)\/.+|people\/[^/]+)\.md$/u.test(relative) && relative !== 'memory/processed-daily.json') {
      throw new Error(`Automatic checkpoint path must be generated Markdown under memory/, knowledge/, or top-level people/, or the processed-daily ledger: ${relative}`);
    }
    const absolute = path.resolve(root, relative);
    const normalized = path.relative(root, absolute).split(path.sep).join('/');
    if (seen.has(normalized)) throw new Error(`Duplicate automatic checkpoint path: ${normalized}`);
    seen.add(normalized);
    return normalized;
  });
}

// Generated paths that can be staged: present files, plus tracked paths whose deletion must be
// committed. An absent untracked path (for example a retired continuity file that never existed in
// this vault) has nothing to commit and is skipped.
function stageablePaths(root, paths) {
  return paths.filter((relative) => existsSync(path.resolve(root, relative))
    || git(root, ['ls-files', '-z', '--', relative]).stdout.split('\0').some(Boolean));
}

function automaticCommitExists(root, date) {
  const subject = `brain: automatic checkpoint ${date}`;
  const result = git(root, ['log', 'HEAD', '--fixed-strings', '--grep', subject, '--format=%H%x09%s'], { allowExit: [0, 128] });
  return result.stdout.split(/\r?\n/u).filter(Boolean).flatMap((line) => {
    const separator = line.indexOf('\t');
    return separator > 0 && line.slice(separator + 1) === subject ? [line.slice(0, separator)] : [];
  });
}

function automaticPathsAreClean(root, paths) {
  return git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--', ...paths]).stdout.trim() === '';
}

function automaticCommitMatchesPaths(root, commit, paths) {
  const allowed = new Set(paths);
  const changed = git(root, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit]).stdout
    .split(/\r?\n/u).filter(Boolean).map((value) => value.replace(/\\/gu, '/'));
  if (changed.length === 0 || !changed.every((value) => allowed.has(value))) return false;
  const ancestor = git(root, ['merge-base', '--is-ancestor', commit, 'HEAD'], { allowExit: [0, 1] });
  if (ancestor.status !== 0) return false;
  const currentPaths = git(root, ['diff', '--quiet', commit, 'HEAD', '--', ...paths], { allowExit: [0, 1] });
  return currentPaths.status === 0;
}

function assertProcessedDailyLedger(root, checkpointPaths = [], safety = {}) {
  const relative = 'memory/processed-daily.json';
  const target = path.join(root, ...relative.split('/'));
  if (!existsSync(target) || !lstatSync(target).isFile()) throw new Error('Automatic checkpoint requires memory/processed-daily.json.');
  assertNoReparseAncestors(root, target);
  let value;
  try { value = JSON.parse(decodePersistentText(readFileSync(target), relative)); }
  catch (error) { throw new Error('Processed-daily ledger JSON is malformed.', { cause: error }); }
  try { validateProcessedDailyLedger(value); }
  catch (error) { throw new Error('Processed-daily ledger schema is invalid.', { cause: error }); }
  const dailyRoot = path.join(root, 'memory', 'daily');
  if (!existsSync(dailyRoot) || !lstatSync(dailyRoot).isDirectory()) throw new Error('Daily memory directory is missing.');
  const dailyPairs = new Map();
  for (const name of readdirSync(dailyRoot).filter((item) => item.endsWith('.md')).sort()) {
    const dailyPath = path.join(dailyRoot, name);
    if (!lstatSync(dailyPath).isFile()) continue;
    assertNoReparseAncestors(root, dailyPath);
    const content = decodePersistentText(readFileSync(dailyPath), `memory/daily/${name}`);
    for (const entry of parseValidatedSummaryDocument(content, safety)) {
      const key = `${entry.eventId}\0${entry.sourceDigest}`;
      if (dailyPairs.has(key)) throw new Error('Daily memory contains a duplicate validated summary identity.');
      dailyPairs.set(key, `memory/daily/${name}`);
    }
  }
  const allowed = new Set(checkpointPaths);
  for (const entry of value.processed) {
    const dailyPath = dailyPairs.get(`${entry.eventId}\0${entry.sourceDigest}`);
    if (!dailyPath) {
      throw new Error('Processed-daily ledger references a missing validated daily identity.');
    }
    const status = git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--', dailyPath]).stdout.trim();
    if (status && !allowed.has(dailyPath)) {
      throw new Error('Automatic checkpoint must include every dirty daily file referenced by the processed ledger.');
    }
  }
}

function assertRepositoryOperationSafe(root) {
  const branch = git(root, ['symbolic-ref', '-q', 'HEAD'], { allowExit: [0, 1] });
  if (branch.status !== 0) throw new Error('Checkpoint refuses a detached HEAD.');
  const merge = git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowExit: [0, 1] });
  if (merge.status === 0) throw new Error('Checkpoint refuses an in-progress merge.');
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const location = git(root, ['rev-parse', '--git-path', name]).stdout.trim();
    if (location && existsSync(path.resolve(root, location))) throw new Error('Checkpoint refuses an in-progress rebase.');
  }
}

function startsWithBytes(bytes, expected, offset = 0) {
  return bytes.length >= offset + expected.length
    && expected.every((value, index) => bytes[offset + index] === value);
}

function decodePersistentText(bytes, relative) {
  let encoding = 'utf-8';
  let offset = 0;
  if (startsWithBytes(bytes, [0xef, 0xbb, 0xbf])) offset = 3;
  else if (startsWithBytes(bytes, [0xff, 0xfe])) { encoding = 'utf-16le'; offset = 2; }
  else if (startsWithBytes(bytes, [0xfe, 0xff])) { encoding = 'utf-16be'; offset = 2; }
  try {
    const content = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset));
    if ([...content].some((character) => {
      const code = character.codePointAt(0);
      return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
    })) {
      throw new Error('control character');
    }
    return content;
  } catch {
    throw new Error(`Binary or non-text checkpoint path is forbidden unless it is an approved document format: ${relative}`);
  }
}

function assertSafeFileContents(root, paths, safety = {}) {
  for (const relative of paths) {
    const normalized = normalizeGitPath(relative);
    const target = path.resolve(root, normalized);
    const fromRoot = path.relative(root, target);
    if (fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) throw new Error(`Checkpoint path escapes the Brain root: ${relative}`);
    if (!existsSync(target)) continue;
    assertNoReparseAncestors(root, target);
    const details = lstatSync(target);
    if (!details.isFile()) continue;
    const extension = path.extname(normalized).toLowerCase();
    if (BINARY_EXTENSIONS.has(extension)) {
      throw new Error(`Automatic checkpoint rejects binary paths: ${normalized}`);
    }
    const bytes = readFileSync(target);
    const content = decodePersistentText(bytes, normalized);
    assertSafePersistentText(content, `checkpoint path ${relative}`, safety);
  }
}

export async function createCheckpoint(vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  const mode = options.mode ?? 'automatic';
  if (!['automatic', 'manual'].includes(mode)) throw new Error('Checkpoint mode must be automatic or manual.');
  if (mode === 'manual' && options.explicitlyRequested !== true) {
    throw new Error('Manual checkpoint requires explicit user request.');
  }

  // `options.secretsMode` is the vault's `secrets.mode` ('block' by default). Vault mode skips the
  // sensitive-path check and the credential part of the content check (every other content check
  // stays), so credential material the user keeps in user-owned text never blocks a checkpoint.
  const safety = { secretsMode: options.secretsMode ?? 'block' };
  if (!['block', 'vault'].includes(safety.secretsMode)) throw new Error('Checkpoint secretsMode must be block or vault.');

  // `options.backup` is the vault's optional git.backup. Absent or disabled, the Brain root must have no
  // remote; enabled, only that remote may exist (added here when missing), and after the checkpoint
  // the branch is pushed to it. A push failure never fails or undoes the checkpoint.
  const policy = backupPolicy(options.backup);

  const result = await withFileLock(root, 'git-checkpoint', async () => {
    git(root, ['rev-parse', '--is-inside-work-tree']);
    if (policy) enforceRemotePolicy(root, policy, options.backup);
    else {
      const remotes = checkRemotePolicy(root, undefined);
      if (!remotes.ok) throw new Error(remotes.message);
    }
    assertRepositoryOperationSafe(root);
    // A workspace repository added or removed since the last checkpoint updates the ownership block
    // here, instead of failing the checkpoint until someone edits .gitignore by hand. The .gitignore
    // change itself is never committed by an automatic checkpoint; the boundary check below still runs.
    syncWorkspaceIgnoreBlock(root);
    assertHybridWorkspaceBoundary(root);
    const date = localDate(options.now ?? new Date());
    const statePath = path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json');
    const paths = mode === 'automatic' ? automaticPaths(root, options.paths) : undefined;
    if (mode === 'automatic') {
      const stagedBefore = stagedPaths(root);
      if (stagedBefore.length) {
        throw new Error('Automatic checkpoint refuses an index containing pre-existing staged paths.');
      }
      const state = await readJson(statePath, { schemaVersion: 1 });
      assertProcessedDailyLedger(root, paths, safety);
      const evidence = automaticCommitExists(root, date);
      if (evidence.length > 1) throw new Error('Automatic checkpoint commit evidence is ambiguous.');
      if (state.lastAutomaticCommitLocalDate === date) {
        if (evidence.length !== 1 || state.lastAutomaticCommit !== evidence[0]) {
          throw new Error('Automatic checkpoint state and commit evidence mismatch.');
        }
      }
      if (evidence.length === 1) {
        if (!automaticCommitMatchesPaths(root, evidence[0], paths)) {
          throw new Error('Automatic checkpoint commit evidence does not match pending paths.');
        }
        if (!automaticPathsAreClean(root, paths)) return { committed: false, reason: 'daily-limit-dirty', date, commit: evidence[0] };
        if (state.lastAutomaticCommitLocalDate !== date) {
          await atomicWriteJson(statePath, {
            schemaVersion: 1,
            lastAutomaticCommitLocalDate: date,
            lastAutomaticCommit: evidence[0],
            recordedAt: new Date().toISOString(),
          });
        }
        return { committed: false, reason: 'already-finalized', reconciled: true, date, commit: evidence[0] };
      }
    }
    if (mode === 'automatic') {
      if (safety.secretsMode === 'block') assertNoSensitivePaths(paths);
      assertSafeFileContents(root, paths, safety);
      const stageable = stageablePaths(root, paths);
      if (stageable.length) git(root, ['add', '--', ...stageable]);
      assertNoGitlinks(root);
    } else {
      const indexSnapshot = snapshotIndex(root);
      try {
        git(root, ['add', '-A']);
        assertHybridWorkspaceBoundary(root);
        const diff = git(root, ['diff', '--cached', '--quiet'], { allowExit: [0, 1] });
        if (diff.status === 0) return { committed: false, reason: 'clean', date };
        const message = options.message ?? `brain: requested checkpoint ${date}`;
        git(root, [
          ...COMMIT_IDENTITY,
          'commit', '-m', message,
        ]);
      } catch (error) {
        restoreIndex(indexSnapshot);
        throw error;
      }
      return { committed: true, commit: git(root, ['rev-parse', 'HEAD']).stdout.trim(), date, mode };
    }

    const staged = stagedPaths(root);
    if (staged.some((item) => !paths.includes(item))) {
      git(root, ['reset', '--', ...paths], { allowExit: [0] });
      throw new Error('Automatic checkpoint detected an unrelated staged path.');
    }
    const diff = git(root, ['diff', '--cached', '--quiet'], { allowExit: [0, 1] });
    if (diff.status === 0) return { committed: false, reason: 'clean', date };

    const message = options.message ?? `brain: automatic checkpoint ${date}`;
    try {
      git(root, [
        ...COMMIT_IDENTITY,
        'commit', '-m', message,
      ]);
    } catch (error) {
      git(root, ['reset', '--', ...paths], { allowExit: [0] });
      throw error;
    }
    const commit = git(root, ['rev-parse', 'HEAD']).stdout.trim();

    if (options.faultAfterCommit === true) throw new Error('SIMULATED_FAILURE_AFTER_AUTOMATIC_COMMIT');
    await atomicWriteJson(statePath, {
      schemaVersion: 1,
      lastAutomaticCommitLocalDate: date,
      lastAutomaticCommit: commit,
      recordedAt: new Date().toISOString(),
    });
    if (options.faultAfterStatePersistence === true) throw new Error('SIMULATED_FAILURE_AFTER_CHECKPOINT_STATE');
    return { committed: true, commit, date, mode };
  }, options.lock);
  if (policy?.pushAfterCheckpoint) {
    result.backupPush = await pushBackup(root, options.backup, { now: options.now, timeoutMs: options.backupPushTimeoutMs });
  }
  return result;
}
