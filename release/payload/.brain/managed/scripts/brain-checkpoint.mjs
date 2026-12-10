#!/usr/bin/env node
// FirstBrain checkpoint. Run from the vault root:
//   node .brain/managed/scripts/brain-checkpoint.mjs --mode manual [--message <text>]
//   node .brain/managed/scripts/brain-checkpoint.mjs --mode automatic --generated-path <path> [--generated-path <path>]...
// Flag names and mode values are case-insensitive; a value is never split on commas. Prints one
// CHECKPOINT line (and a BACKUP line when a backup push is configured); exits 0 on success or NO-OP
// and 1 on refusal or error. Manual mode restores the exact prior index when the commit fails.
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = { manual: 'Manual', automatic: 'Automatic' };

export function parseCheckpointArguments(argv) {
  const options = { mode: undefined, message: '', generatedPaths: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    if (!match || !['mode', 'message', 'generated-path'].includes(name)) throw new Error(`Unknown argument: ${argument}`);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`Missing a value for --${name}.`);
      }
      value = argv[index];
    }
    if (name === 'mode') {
      const normalized = MODES[String(value).toLowerCase()];
      if (!normalized) {
        throw new Error(`Invalid --mode value '${value}'; expected manual or automatic.`);
      }
      options.mode = normalized;
    } else if (name === 'message') {
      options.message = value;
    } else {
      options.generatedPaths.push(value);
    }
  }
  if (!options.mode) throw new Error('Missing required argument --mode (manual or automatic).');
  return options;
}

function assertNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 20 || (major === 20 && minor < 11)) throw new Error('Node.js 20.11 or later is required.');
}

function isFilePath(candidate) {
  try { return statSync(candidate).isFile(); } catch { return false; }
}

// The checkpoint; returns the exit code. `write` receives each output line.
export async function runCheckpoint(root, options, write = (line) => process.stdout.write(`${line}\n`)) {
  const commonPath = path.join(root, '.brain', 'runtime', 'doctor', 'brain-common.mjs');
  if (!isFilePath(commonPath)) throw new Error(`Runtime helper is missing: ${commonPath}`);
  const common = await import(pathToFileURL(commonPath).href);
  const compat = await import(pathToFileURL(path.join(root, '.brain', 'runtime', 'doctor', 'compat.mjs')).href);
  const { psGet, psEq, isNullOrWhiteSpace, isPathInside, localDateText, dotnetUtcNow, readRawTrimmed, netTrim, exists, NET_END, assertLegalPathCharacters } = compat;
  root = compat.vaultRoot(root);
  const git = (args, allowed) => common.invokeBrainGit(root, args, allowed);
  common.assertBrainNoReparseAncestors(root);

  const versionPath = path.join(root, '.firstbrain-version');
  if (!isFilePath(versionPath) || psEq(readRawTrimmed(versionPath), '1.0.0') === false) {
    throw new Error('Checkpoint requires a finalized FirstBrain 1.0.0 vault in the current directory.');
  }
  git(['rev-parse', '--is-inside-work-tree']);
  const branch = git(['symbolic-ref', '-q', 'HEAD'], [0, 1]);
  if (branch.exitCode !== 0) throw new Error('Checkpoint refuses a detached HEAD.');
  const merge = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], [0, 1]);
  if (merge.exitCode === 0) throw new Error('Checkpoint refuses an in-progress merge.');
  let gitDirectory = git(['rev-parse', '--git-dir']).output;
  if (!path.isAbsolute(gitDirectory)) gitDirectory = path.join(root, gitDirectory);
  if (exists(path.join(gitDirectory, 'rebase-merge')) || exists(path.join(gitDirectory, 'rebase-apply'))) {
    throw new Error('Checkpoint refuses an in-progress rebase.');
  }

  // secrets.mode 'vault' skips the sensitive-path check and the credential part of the content checks;
  // a missing or unreadable configuration means 'block'.
  const configPath = path.join(root, '.brain', 'config.json');
  let secretsMode = 'block';
  try { secretsMode = common.getBrainSecretsMode(common.readBrainJson(configPath)); } catch { secretsMode = 'block'; }

  // git.backup: absent or disabled, no remote is allowed; enabled, only the configured backup remote
  // (added when missing), and every run ends by pushing to it. A push failure never fails the run.
  let backupConfig = null;
  try { backupConfig = common.readBrainJson(configPath); } catch { backupConfig = null; }
  const backupPolicy = common.getBrainBackupPolicy(backupConfig);
  common.assertBrainRemotePolicy(root, backupPolicy);

  const complete = async (line) => {
    write(line);
    if (backupPolicy && backupPolicy.pushAfterCheckpoint) {
      const push = await common.invokeBrainBackupPush(root, backupPolicy);
      if (push.pushed) write(`BACKUP PUSHED: ${push.commit} to ${backupPolicy.remote}`);
      else if (push.ok) write(`BACKUP PUSH SKIPPED: ${push.reason}`);
      else write(`BACKUP PUSH FAILED: ${push.reason}. The checkpoint commit is kept; the next checkpoint retries the push.`);
    }
    return 0;
  };

  const sensitive = new RegExp(`(^|/)\\.env(${NET_END}|\\.)|\\.(key|pem|pfx|p12)${NET_END}|settings\\.local\\.json${NET_END}`, 'iu');
  const assertSafeCheckpointPaths = (paths) => {
    if (secretsMode === 'block') {
      const unsafe = paths.filter((item) => sensitive.test(item));
      if (unsafe.length > 0) throw new Error(`Sensitive paths would be committed: ${unsafe.join(', ')}`);
    }
    common.assertBrainCheckpointPaths(root, paths, options.mode, secretsMode);
  };

  const restoreIndex = (indexPath, existed, bytes) => {
    if (!existed) {
      if (isFilePath(indexPath)) rmSync(indexPath, { force: true });
      return;
    }
    const temporary = `${indexPath}.${randomUUID().replaceAll('-', '')}.restore`;
    try {
      writeFileSync(temporary, bytes);
      renameSync(temporary, indexPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  };

  const today = localDateText();
  const statePath = path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json');
  let restoreIndexOnFailure = false;
  let indexPath = '';
  let indexExisted = false;
  let indexBytes = Buffer.alloc(0);
  let message = options.message ?? '';
  try {
    // A workspace repository added or removed since the last checkpoint updates the ownership block.
    common.syncBrainWorkspaceIgnoreBlock(root);
    common.assertBrainHybridWorkspaceBoundary(root);
    if (options.mode === 'Automatic') {
      if (!isNullOrWhiteSpace(message)) throw new Error('Automatic checkpoint message is fixed and cannot be overridden.');
      if (options.generatedPaths.length === 0) throw new Error('Automatic checkpoint requires one or more explicit --generated-path values.');
      const stagedBefore = git(['-c', 'core.safecrlf=false', 'diff', '--cached', '--name-only']).output;
      if (!isNullOrWhiteSpace(stagedBefore)) throw new Error('Automatic checkpoint refuses pre-existing staged paths.');
      const unsafePattern = new RegExp(`(^|/)\\.\\.(/|${NET_END})|:|(^|/)(\\.brain|\\.kilo|\\.git)(/|${NET_END})`, 'iu');
      // [^\n] is the .NET '.' (a JavaScript '.' also excludes \r, U+2028, and U+2029).
      const allowedPattern = new RegExp(`^((memory|knowledge)/[^\\n]+|people/[^/]+)\\.md${NET_END}`, 'u');
      const safePaths = [];
      for (const value of options.generatedPaths) {
        const relative = String(value).replaceAll('\\', '/');
        if (!isNullOrWhiteSpace(relative)) assertLegalPathCharacters(relative);
        if (isNullOrWhiteSpace(relative) || relative.startsWith('/') || unsafePattern.test(relative)
          || (!allowedPattern.test(relative) && relative !== 'memory/processed-daily.json')) {
          throw new Error(`Unsafe automatic generated path: ${value}`);
        }
        const target = path.resolve(root, ...relative.split('/'));
        if (!isPathInside(root, target)) throw new Error(`Automatic path escapes vault: ${value}`);
        common.assertBrainNoReparseAncestors(target);
        if (!isFilePath(target)) {
          const tracked = git(['ls-files', '--error-unmatch', '--', relative], [0, 1]);
          if (tracked.exitCode !== 0) throw new Error(`Automatic generated path is missing and untracked: ${value}`);
        }
        if (!safePaths.includes(relative)) safePaths.push(relative);
      }
      assertSafeCheckpointPaths(safePaths);
      common.assertBrainProcessedDailyLedgerMatchesDaily(root, safePaths, secretsMode);
      if (isFilePath(statePath)) {
        const state = common.readBrainJson(statePath);
        if (psEq(psGet(state, 'lastAutomaticCommitLocalDate'), today)) return await complete(`CHECKPOINT NO-OP: automatic daily limit already used for ${today}.`);
      }
      const subject = `brain: automatic checkpoint ${today}`;
      const history = git(['log', 'HEAD', '--fixed-strings', `--grep=${subject}`, '--format=%s'], [0, 128]).output;
      if (history.split(/\r?\n/u).some((line) => psEq(line, subject))) return await complete(`CHECKPOINT NO-OP: automatic commit already exists for ${today}.`);
      git(['-c', 'core.safecrlf=false', 'add', '--', ...safePaths]);
      common.assertBrainNoGitlinks(root);
      // Unquoted UTF-8 names, so non-ASCII person-note paths compare exactly.
      const staged = git(['-c', 'core.safecrlf=false', '-c', 'core.quotePath=false', 'diff', '--cached', '--name-only']).output.split(/\r?\n/u).filter(Boolean);
      if (staged.some((item) => !safePaths.includes(item))) throw new Error('Automatic checkpoint detected an unrelated staged path.');
      message = subject;
    } else {
      if (options.generatedPaths.length > 0) throw new Error('--generated-path is valid only for automatic mode.');
      const reportedIndex = git(['rev-parse', '--git-path', 'index']).output;
      indexPath = path.isAbsolute(reportedIndex) ? path.resolve(reportedIndex) : path.resolve(root, reportedIndex);
      indexExisted = isFilePath(indexPath);
      if (indexExisted) indexBytes = readFileSync(indexPath);
      restoreIndexOnFailure = true;
      git(['-c', 'core.safecrlf=false', 'add', '-A']);
      common.assertBrainHybridWorkspaceBoundary(root);
      if (isNullOrWhiteSpace(message)) message = `brain: requested checkpoint ${today}`;
    }

    const diff = git(['diff', '--cached', '--quiet'], [0, 1]);
    if (diff.exitCode === 0) {
      restoreIndexOnFailure = false;
      return await complete('CHECKPOINT NO-OP: selected paths are clean.');
    }
    git(['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@localhost', 'commit', '-m', message]);
    restoreIndexOnFailure = false;
    const commit = netTrim(git(['rev-parse', 'HEAD']).output);
    if (options.mode === 'Automatic') {
      common.writeBrainJsonAtomic(statePath, {
        schemaVersion: 1,
        lastAutomaticCommitLocalDate: today,
        lastAutomaticCommit: commit,
        recordedAt: dotnetUtcNow(),
      });
    }
    return await complete(`CHECKPOINT CREATED: ${commit} (${options.mode})`);
  } catch (error) {
    if (restoreIndexOnFailure) restoreIndex(indexPath, indexExisted, indexBytes);
    throw error;
  }
}

async function main() {
  assertNodeVersion();
  const options = parseCheckpointArguments(process.argv.slice(2));
  return runCheckpoint(path.resolve(process.cwd()), options);
}

// True when Node was asked to run this file. Real paths are compared because Node loads the main module
// from its real path (a junction or link on the way would otherwise skip main and exit 0), and only
// import.meta.url is used: import.meta.filename needs Node.js 20.11, and the version gate must be reachable.
function isEntryScript() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync.native(path.resolve(process.argv[1]));
    const self = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
