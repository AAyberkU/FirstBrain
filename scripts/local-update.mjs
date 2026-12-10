#!/usr/bin/env node
// Fast route (DEV overlay). Run from the installed vault as the current directory:
//   node <source>/scripts/local-update.mjs --mode plan|apply|verify|rollback [--all] [--skip-tests|--skip-slow-tests]
// Flag names and mode values are case-insensitive.
//
// Plan is read-only; Apply overlays every changed package-managed path (and declared data steps) from
// this source checkout without changing the official version, installed manifest, or Git; Rollback
// restores the exact prior bytes of the most recent layer from verified external backups. Rollback
// depends only on scripts/lib/*.mjs (never on installed vault code or the source doctor), and Apply
// leaves a frozen copy of this script and the library files it imports beside its backups. Rollback
// also restores layers applied by the Fast route of 0.4.x releases: it reads only the journal and the
// backups.
//
// Options:
//   --mode <m>          plan, apply, verify, or rollback (required).
//   --all               Rollback only: keep rolling back stacked layers until the official release
//                       bytes are restored.
//   --skip-tests        Plan/Apply: apply without any test pass. Use only after the user approved
//                       skipping tests for this Apply; printed as a warning and recorded in the ledger.
//   --skip-slow-tests   Plan/Apply: accept a minimal-gate pass instead of the Quick or Full gate.
//
// Notes:
// - Plan and Apply refuse while the pre-1.0 transaction root (%LOCALAPPDATA%\KiloBrain) records
//   unfinished work for this vault (assertPackageLegacyTransactionRootIdle); that root is never written.
// - Apply and Rollback exclude each other through the exclusive lock directory
//   <transactions>/<pathKey>/update.lock (see package-fast.mjs). The transaction roots are therefore
//   resolved and checked before the lock is taken. The refusal names the lock directory, because it
//   outlives a crashed owner.
// - The post-Apply and Verify integrity check runs the installed doctor
//   (.brain/managed/scripts/brain-doctor.mjs --mode integrity).
// - Apply freezes the tools it ran with and prints the rollback command.
// - The Kilo process guard lists processes with tasklist (Windows) or ps (elsewhere) and fails closed:
//   when the list cannot be obtained, Apply and Rollback are refused.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertNodeVersion,
  canonicalPath,
  dotnetUtcNow,
  exists,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isReparsePoint,
  joinRelative,
  netTrim,
  newGuidN,
  ordinalIgnoreCaseEquals,
  ordinalIgnoreCaseKey,
  psArray,
  psCne,
  psContains,
  psGet,
  psNe,
  psParseJson,
  psString,
  readTextLenient,
  runProcess,
  splitOutputLines,
  toUpperInvariant,
} from './lib/compat.mjs';
import {
  FINALIZE_VERSION_RELATIVE_PATH,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  assertPackageBaselineVersion,
  assertPackageLegacyTransactionRootIdle,
  assertPackageNoRemote,
  assertPackageNoReparseAncestors,
  copyPackageFileCreateNew,
  getPackageCanonicalPath,
  getPackageRootFromScript,
  getPackagePathKey,
  getPackageSha256,
  getPackageTargetVersion,
  getPackageTransactionRoots,
  readPackageJson,
  resolvePackageRelativePath,
  testPackageManagedInstallPath,
  testPackagePathInside,
  writePackageJsonAtomic,
} from './lib/package-common.mjs';
import {
  FAST_LEDGER_RELATIVE,
  FAST_PENDING_RELATIVE,
  FAST_PLUGIN_INSTALL_PATH,
  PsOrderedDictionary,
  assertPackageFastExpectedFiles,
  canonicalJsonBytes,
  convertFromPackageStrictUtf8,
  enterPackageRuntimeLocks,
  enterPackageTargetLock,
  exitPackageRuntimeLocks,
  exitPackageTargetLock,
  formatPackageInstalledVersion,
  formatPackageSourceCommit,
  getPackageDataStepCatalog,
  getPackageFastDigest,
  getPackageFastExpectedState,
  getPackageRuntimeLockTimeout,
  getPackageSha256Bytes,
  getPackageSourceIdentity,
  getPackageSourceTreeFiles,
  getPackageTestGate,
  invokePackageDataSteps,
  readPackageFastLedger,
  testPackageDataWritablePath,
  testPackageFastManagedPath,
  testPackageStrayPayloadName,
  writePackageFileAtomic,
} from './lib/package-fast.mjs';

const isWindows = process.platform === 'win32';
const MODES = { plan: 'Plan', apply: 'Apply', verify: 'Verify', rollback: 'Rollback' };
// The deterministic temporary name of writeFileAtomic (scripts/lib/compat.mjs).
const ATOMIC_TEMPORARY_SUFFIX = '.firstbrain-dev-overlay.tmp';

function fail(message) {
  return new Error(message);
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

export function parseLocalUpdateArguments(argv) {
  const options = { mode: null, all: false, skipTests: false, skipSlowTests: false };
  const switches = { all: 'all', 'skip-tests': 'skipTests', 'skip-slow-tests': 'skipSlowTests' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z][A-Za-z-]*)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    // A repeated flag is refused instead of the last one winning.
    if (match && (name === 'mode' || (Object.hasOwn(switches, name) && match[2] === undefined))) {
      if (seen.has(name)) throw fail(`--${name} is specified more than once.`);
      seen.add(name);
    }
    if (match && name === 'mode') {
      let value = match[2];
      if (value === undefined) {
        index += 1;
        if (index >= argv.length) throw fail('Missing a value for --mode.');
        value = argv[index];
      }
      const normalized = MODES[String(value).toLowerCase()];
      if (!normalized) throw fail(`Invalid --mode value '${value}'; expected plan, apply, verify, or rollback.`);
      options.mode = normalized;
      continue;
    }
    if (match && Object.hasOwn(switches, name) && match[2] === undefined) {
      options[switches[name]] = true;
      continue;
    }
    throw fail(`Unknown argument: ${argument}`);
  }
  if (options.mode === null) throw fail('Missing required argument --mode (plan, apply, verify, or rollback).');
  return options;
}

// ---------------------------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------------------------

const context = {
  packageRoot: '',
  targetRoot: '',
  options: null,
  installed: null,
  installedSha: '',
  ledgerPath: '',
  pendingPath: '',
  backupParent: '',
  transactionParent: '',
  mutationCounter: 0,
  keptDataFiles: [],
  doctor: null,
  write: (line) => process.stdout.write(`${line}\n`),
};

function output(line) {
  context.write(line);
}

/** `(Get-Content -LiteralPath $path -Raw).Trim()`. */
function readMarker(filePath) {
  const bytes = fs.readFileSync(filePath);
  if (bytes.length === 0) throw fail('You cannot call a method on a null-valued expression.');
  return netTrim(readTextLenient(bytes));
}

/**
 * True when a process named kilo or kilo-desktop runs (`Get-Process` ProcessName, case-insensitive).
 * Fails closed: when the process list cannot be obtained (tasklist or ps missing or failing), it
 * throws instead of reporting that Kilo is stopped. `runner` is injectable for tests.
 */
export function testKiloRunning(runner = runProcess, platform = process.platform, procNames = readLinuxProcessNames) {
  const [file, args] = platform === 'win32' ? ['tasklist', ['/FO', 'CSV', '/NH']] : ['ps', ['-A', '-o', 'comm=']];
  const result = runner(file, args);
  if (result.exitCode !== 0 && platform === 'linux') {
    // Minimal Linux images (e.g. slim containers without procps) have no ps; /proc lists the same names.
    const names = procNames();
    if (names !== null) return names.some((name) => /^(?:kilo|kilo-desktop)$/iu.test(name));
  }
  if (result.exitCode !== 0) {
    const detail = result.error?.message ?? (netTrim(result.stderr ?? '') || `exit code ${result.exitCode}`);
    throw fail(`Cannot list running processes to verify that Kilo is stopped (${file}: ${detail}); DEV overlay mutation is refused.`);
  }
  const names = platform === 'win32'
    ? splitOutputLines(result.stdout).map((line) => (/^"([^"]*)"/u.exec(line)?.[1] ?? '').replace(/\.exe$/iu, ''))
    : splitOutputLines(result.stdout).map((line) => path.basename(line.trim()));
  return names.some((name) => /^(?:kilo|kilo-desktop)$/iu.test(name));
}

/** Process names from /proc/<pid>/comm on Linux; null when /proc cannot be read. */
export function readLinuxProcessNames(procRoot = '/proc') {
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return null; }
  const names = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    try { names.push(fs.readFileSync(path.join(procRoot, entry, 'comm'), 'utf8').trim()); } catch { /* process exited */ }
  }
  return names;
}

function assertDevStopped() {
  if (process.env.FIRSTBRAIN_TEST_KILO_EXE) return;
  if (testKiloRunning()) throw fail('Stop Kilo before DEV overlay mutation; restart it after Apply or Rollback so it loads the changed files.');
}

/** The SHA-256 of a target file, or null when it is absent. */
function getDevFileState(relative) {
  const filePath = resolvePackageRelativePath(context.targetRoot, relative);
  if (isFile(filePath)) return getPackageSha256(filePath);
  if (exists(filePath)) throw fail(`DEV overlay path is not a regular file: ${relative}`);
  return null;
}

/** `$a -cne $b` for hash values that may be null. */
function differs(left, right) {
  return psCne(left ?? null, right ?? null);
}

function saveDevJournal(journal, journalPath) {
  journal.updatedUtc = dotnetUtcNow();
  writePackageJsonAtomic(journalPath, journal);
}

function getDevStackDirectory() {
  return path.join(context.transactionParent, getPackagePathKey(context.targetRoot), 'dev-overlay');
}

function getDevJournals() {
  const directory = getDevStackDirectory();
  if (!isDirectory(directory)) return [];
  const journals = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[0-9]{6}\.json$/u.test(entry.name)) continue;
    const full = path.join(directory, entry.name);
    let data;
    try { data = readPackageJson(full); } catch { continue; }
    journals.push({ path: full, sequence: Number.parseInt(entry.name.slice(0, 6), 10), data });
  }
  journals.sort((left, right) => left.sequence - right.sequence);
  return journals;
}

/** Identity, external backup ownership, and backup integrity of one layer's journal. */
function assertDevJournal(journal) {
  const { data } = journal;
  const allowedBackupParent = path.join(context.backupParent, getPackagePathKey(context.targetRoot));
  if (psNe(psGet(data, 'schemaVersion'), 2) || psCne(psGet(data, 'package'), PACKAGE_NAME) || psCne(psGet(data, 'operation'), 'dev-overlay')
    || !ordinalIgnoreCaseEquals(psString(psGet(data, 'target')), context.targetRoot) || !testPackagePathInside(allowedBackupParent, psString(psGet(data, 'backupRoot')))) {
    throw fail(`DEV overlay journal identity or backup root is invalid: ${journal.path}`);
  }
  assertPackageNoReparseAncestors(psString(psGet(data, 'backupRoot')));
  for (const mutation of psArray(psGet(data, 'mutations'))) {
    const relative = psString(psGet(mutation, 'path'));
    const kind = psString(psGet(mutation, 'kind'));
    let allowed;
    if (kind === 'ledger') allowed = relative === FAST_LEDGER_RELATIVE;
    else if (kind === 'data') allowed = testPackageDataWritablePath(relative, { continuity: true, knowledge: true, identity: true });
    else allowed = ['add', 'replace', 'remove'].includes(kind) && testPackageFastManagedPath(relative);
    if (!allowed) throw fail(`DEV overlay journal contains an invalid mutation: ${kind} ${relative}`);
    const prior = psGet(mutation, 'priorSha256');
    if (prior !== null && prior !== undefined) {
      const backup = psString(psGet(mutation, 'backup'));
      if (!testPackagePathInside(psString(psGet(data, 'backupRoot')), backup) || !isFile(backup) || getPackageSha256(backup) !== psString(prior)) {
        throw fail(`DEV overlay rollback backup is missing or corrupt: ${relative}`);
      }
    }
  }
}

function pendingValue(operation, journal) {
  return { schemaVersion: 2, package: PACKAGE_NAME, operation, journal: journal.path, revisionSha256: psString(psGet(journal.data, 'revisionSha256')) };
}

function writeDevPending(operation, journal) {
  if (exists(context.pendingPath)) return;
  writePackageFileAtomic(context.pendingPath, canonicalJsonBytes(pendingValue(operation, journal)), { createOnly: true });
}

function setDevPendingOperation(operation, journal) {
  writePackageFileAtomic(context.pendingPath, canonicalJsonBytes(pendingValue(operation, journal)));
}

function invokeDevFault(phase) {
  context.mutationCounter += 1;
  const failVariable = phase === 'rollback' ? 'FIRSTBRAIN_TEST_FAIL_DEV_ROLLBACK_AFTER' : 'FIRSTBRAIN_TEST_FAIL_DEV_AFTER';
  const terminateVariable = phase === 'rollback' ? 'FIRSTBRAIN_TEST_TERMINATE_DEV_ROLLBACK_AFTER' : 'FIRSTBRAIN_TEST_TERMINATE_DEV_AFTER';
  if (process.env[failVariable] === String(context.mutationCounter)) throw fail(`Injected DEV overlay ${phase} failure after mutation ${context.mutationCounter}.`);
  // Like Stop-Process -Force: no cleanup runs, so recovery evidence stays exactly as it is.
  if (process.env[terminateVariable] === String(context.mutationCounter)) process.kill(process.pid, 'SIGKILL');
}

function directoryEntries(directory) {
  try { return fs.readdirSync(directory); } catch { return []; }
}

/**
 * Removes directories emptied by a removal, deepest first, up to (never including) a top-level folder.
 * Each directory is journaled before removal so rollback can recreate it.
 */
function removeDevEmptyAncestors(relative, journal, journalPath) {
  const segments = relative.split('/');
  for (let depth = segments.length - 1; depth >= 2; depth -= 1) {
    const directoryRelative = segments.slice(0, depth).join('/');
    const directory = resolvePackageRelativePath(context.targetRoot, directoryRelative);
    if (!isDirectory(directory) || directoryEntries(directory).length > 0) break;
    journal.removedDirectories.push(directoryRelative);
    saveDevJournal(journal, journalPath);
    fs.rmdirSync(directory);
  }
}

function newDevParentDirectories(relative, journal = null, journalPath = '') {
  const segments = relative.split('/');
  for (let depth = 1; depth < segments.length; depth += 1) {
    const directoryRelative = segments.slice(0, depth).join('/');
    const directory = resolvePackageRelativePath(context.targetRoot, directoryRelative);
    if (isDirectory(directory)) continue;
    if (exists(directory)) throw fail(`DEV overlay directory path is occupied by a file: ${directoryRelative}`);
    if (journal !== null) {
      journal.createdDirectories.push(directoryRelative);
      saveDevJournal(journal, journalPath);
    }
    fs.mkdirSync(directory, { recursive: true });
  }
}

const ROLLBACK_ACTIVE = ['Promoting', 'Applied', 'Restoring'];

/**
 * Restores the exact prior bytes of every journaled mutation from verified backups, newest first,
 * including the previous overlay ledger. A managed path or the ledger must hold either its prior or its
 * target bytes, otherwise the whole rollback refuses before any change. A data-step file that was
 * edited after Apply never blocks the rollback: its current bytes are saved beside the layer's backups
 * and kept in place (status KeptEdited), and the pre-step bytes stay available in the backup.
 */
function invokeDevRollbackJournal(journal) {
  if (journal === null || journal === undefined) throw fail("Cannot bind argument to parameter 'Journal' because it is null.");
  assertDevJournal(journal);
  const { data } = journal;
  const status = psString(psGet(data, 'status'));
  if (!['Applying', 'Verifying', 'Complete', 'RollingBack', 'RolledBack'].includes(status)) throw fail(`DEV overlay journal status is not recoverable: ${status}`);
  if (status === 'RolledBack') {
    if (exists(context.pendingPath)) fs.rmSync(context.pendingPath, { force: true });
    return;
  }
  const mutations = psArray(psGet(data, 'mutations'));
  for (const mutation of mutations) {
    const relative = psString(psGet(mutation, 'path'));
    const temporary = `${resolvePackageRelativePath(context.targetRoot, relative)}${ATOMIC_TEMPORARY_SUFFIX}`;
    if (isFile(temporary)) fs.rmSync(temporary, { force: true });
    else if (exists(temporary)) throw fail(`DEV overlay temporary path is not a file: ${temporary}`);
    if (!ROLLBACK_ACTIVE.includes(psString(psGet(mutation, 'status')))) continue;
    const current = getDevFileState(relative);
    if (differs(current, psGet(mutation, 'priorSha256')) && differs(current, psGet(mutation, 'targetSha256')) && psString(psGet(mutation, 'kind')) !== 'data') {
      throw fail(`DEV overlay rollback refuses unrecognized live bytes: ${relative}. Resolve the conflict manually, then rerun Rollback.`);
    }
  }
  setDevPendingOperation('rollback', journal);
  data.status = 'RollingBack';
  saveDevJournal(data, journal.path);
  for (let index = mutations.length - 1; index >= 0; index -= 1) {
    const mutation = mutations[index];
    if (!ROLLBACK_ACTIVE.includes(psString(psGet(mutation, 'status')))) continue;
    const relative = psString(psGet(mutation, 'path'));
    const prior = psGet(mutation, 'priorSha256');
    const current = getDevFileState(relative);
    if (psString(psGet(mutation, 'kind')) === 'data' && differs(current, prior) && differs(current, psGet(mutation, 'targetSha256'))) {
      // Edited after Apply: keep the user's bytes, save a copy of them, and report.
      let liveBackup = '';
      if (current !== null) {
        liveBackup = path.join(psString(psGet(data, 'backupRoot')), 'kept', `${index}.live`);
        if (!isFile(liveBackup)) {
          fs.mkdirSync(path.dirname(liveBackup), { recursive: true });
          copyPackageFileCreateNew(resolvePackageRelativePath(context.targetRoot, relative), liveBackup);
        }
      }
      mutation.liveBackup = liveBackup;
      mutation.status = 'KeptEdited';
      saveDevJournal(data, journal.path);
      context.keptDataFiles.push(`${relative} (edited after Apply, kept; pre-step bytes: ${psString(psGet(mutation, 'backup'))}${liveBackup ? `; copy of the kept bytes: ${liveBackup}` : ''})`);
      continue;
    }
    if (differs(current, prior)) {
      mutation.status = 'Restoring';
      saveDevJournal(data, journal.path);
      const destination = resolvePackageRelativePath(context.targetRoot, relative);
      if (prior === null || prior === undefined) fs.rmSync(destination, { force: true });
      else {
        const parent = path.dirname(destination);
        if (!isDirectory(parent)) fs.mkdirSync(parent, { recursive: true });
        writePackageFileAtomic(destination, fs.readFileSync(psString(psGet(mutation, 'backup'))));
      }
      if (differs(getDevFileState(relative), prior)) throw fail(`DEV overlay rollback hash mismatch: ${relative}`);
      invokeDevFault('rollback');
    }
    mutation.status = 'RolledBack';
    saveDevJournal(data, journal.path);
  }
  const created = psArray(psGet(data, 'createdDirectories')).map((item) => psString(item)).reverse();
  for (const relative of created) {
    const directory = resolvePackageRelativePath(context.targetRoot, relative);
    if (isDirectory(directory) && directoryEntries(directory).length === 0) fs.rmdirSync(directory);
  }
  const removed = psArray(psGet(data, 'removedDirectories')).map((item) => psString(item)).reverse();
  for (const relative of removed) {
    const directory = resolvePackageRelativePath(context.targetRoot, relative);
    if (!exists(directory)) fs.mkdirSync(directory, { recursive: true });
  }
  data.status = 'RolledBack';
  saveDevJournal(data, journal.path);
  if (exists(context.pendingPath)) fs.rmSync(context.pendingPath, { force: true });
}

/**
 * Rolls back exactly one layer: the interrupted transaction when one is pending, otherwise the
 * completed layer that wrote the current ledger bytes. Returns the journal, or null for a no-op.
 */
function invokeDevRollbackLayer() {
  if (exists(context.pendingPath)) {
    // The pending marker names its journal; an unreadable marker or a missing journal fails closed
    // instead of guessing which transaction to undo.
    let journalPath;
    try { journalPath = psString(psGet(readPackageJson(context.pendingPath), 'journal')); } catch {
      throw fail(`The DEV overlay pending marker is unreadable (${context.pendingPath}); inspect it and the external journals in ${getDevStackDirectory()} before recovering manually.`);
    }
    if (isNullOrWhiteSpace(journalPath) || !testPackagePathInside(getDevStackDirectory(), journalPath) || !isFile(journalPath)) {
      throw fail(`The DEV overlay pending marker names no valid external journal ('${journalPath}'); inspect ${getDevStackDirectory()} before recovering manually.`);
    }
    const journal = getDevJournals().find((item) => ordinalIgnoreCaseEquals(item.path, journalPath)) ?? null;
    if (journal === null) throw fail(`The external journal named by the DEV overlay pending marker is unreadable: ${journalPath}`);
    invokeDevRollbackJournal(journal);
    return journal;
  }
  if (!exists(context.ledgerPath)) return null;
  const ledgerSha = getPackageSha256(context.ledgerPath);
  const candidates = getDevJournals().filter((item) => psString(psGet(item.data, 'status')) === 'Complete'
    && psString(psGet(item.data, 'baseManifestSha256')) === context.installedSha
    && psArray(psGet(item.data, 'mutations')).filter((mutation) => psString(psGet(mutation, 'kind')) === 'ledger' && psString(psGet(mutation, 'targetSha256')) === ledgerSha).length === 1);
  if (candidates.length === 0) {
    throw fail("No Fast transaction journal matches the active DEV overlay ledger, so it cannot be rolled back automatically. A ledger written by an older Fast version must be rolled back with that version's Fast route tools.");
  }
  const journal = candidates[candidates.length - 1];
  invokeDevRollbackJournal(journal);
  return journal;
}

// ---------------------------------------------------------------------------------------------
// Plan and Apply (source-dependent)
// ---------------------------------------------------------------------------------------------

/** The source doctor helpers Plan, Apply, and Verify use (never loaded by Rollback). */
async function loadSourceDoctor() {
  if (context.doctor !== null) return context.doctor;
  const doctorRoot = path.join(context.packageRoot, 'release', 'payload', '.brain', 'runtime', 'doctor');
  const common = await import(pathToFileURL(path.join(doctorRoot, 'brain-common.mjs')).href);
  const overlay = await import(pathToFileURL(path.join(doctorRoot, 'dev-overlay.mjs')).href);
  context.doctor = { testBrainAcceptedConfiguration: common.testBrainAcceptedConfiguration, getBrainDevOverlayActivation: overlay.getBrainDevOverlayActivation };
  return context.doctor;
}

function assertDevBaseline() {
  const { installed, packageRoot, targetRoot } = context;
  if (psCne(psGet(installed, 'package'), PACKAGE_NAME) || psNe(psGet(installed, 'schemaVersion'), 1)
    || psCne(psGet(installed, 'version'), PACKAGE_VERSION) || psCne(getPackageTargetVersion(targetRoot), psString(psGet(installed, 'version')))) {
    throw fail(`Fast path requires a finalized official ${PACKAGE_VERSION} installation matching this source package. Fast never changes the official version; cut a Full release to move between versions.`);
  }
  const declared = [
    [FINALIZE_VERSION_RELATIVE_PATH, () => readMarker(resolvePackageRelativePath(packageRoot, FINALIZE_VERSION_RELATIVE_PATH))],
    ['release/payload/.brain/runtime/VERSION', () => readMarker(resolvePackageRelativePath(packageRoot, 'release/payload/.brain/runtime/VERSION'))],
    ['release/payload/.brain/config.json brainVersion', () => psString(psGet(readPackageJson(resolvePackageRelativePath(packageRoot, 'release/payload/.brain/config.json')), 'brainVersion'))],
    ['release/manifest.template.json version', () => psString(psGet(readPackageJson(resolvePackageRelativePath(packageRoot, 'release/manifest.template.json')), 'version'))],
  ].map(([name, read]) => [name, read()]);
  for (const [name, value] of declared) {
    if (value !== PACKAGE_VERSION) throw fail(`Source declares a different version in ${name}; Fast never changes the official version. Cut a Full release instead.`);
  }
  const runtimeVersion = resolvePackageRelativePath(targetRoot, '.brain/runtime/VERSION');
  if (!isFile(runtimeVersion) || readMarker(runtimeVersion) !== psString(psGet(installed, 'version'))) throw fail('Official runtime version does not match the installed manifest.');
  assertPackageNoRemote(targetRoot);
  assertPackageBaselineVersion(targetRoot);
}

/** Every file under `root` (files of a directory before its subdirectories), refusing links. */
function listPayloadFiles(root) {
  const files = [];
  const visit = (directory) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => (ordinalIgnoreCaseKey(left.name) < ordinalIgnoreCaseKey(right.name) ? -1 : ordinalIgnoreCaseKey(left.name) > ordinalIgnoreCaseKey(right.name) ? 1 : 0));
    const subdirectories = [];
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink() || isReparsePoint(full)) throw fail(`Source payload contains a reparse point: ${full}`);
      if (entry.isDirectory()) subdirectories.push(full);
      else if (entry.isFile()) files.push(full);
    }
    for (const subdirectory of subdirectories) visit(subdirectory);
  };
  visit(root);
  return files;
}

/** The managed set an official build of this source would install (payload plus the Kilo plugin). */
function getDevDesiredManagedSet() {
  const { packageRoot } = context;
  const payloadRoot = resolvePackageRelativePath(packageRoot, 'release/payload');
  const desired = new PsOrderedDictionary();
  // A build copies every file under release/payload; the test-gate digest covers Git's tracked and
  // non-ignored files. Both sets must be identical, and credential-like or temporary files never ship.
  const covered = new Set();
  for (const relative of getPackageSourceTreeFiles(packageRoot)) {
    if (relative.startsWith('release/payload/')) covered.add(ordinalIgnoreCaseKey(relative.slice('release/payload/'.length)));
  }
  for (const full of listPayloadFiles(payloadRoot)) {
    const relative = path.relative(payloadRoot, full).split(path.sep).join('/');
    if (testPackageStrayPayloadName(relative)) throw fail(`Source payload contains a credential-like, log, or temporary file that a build would ship: release/payload/${relative}`);
    if (!covered.has(ordinalIgnoreCaseKey(relative))) throw fail(`Source payload file is ignored by Git, so the test gate does not cover it, but a build would ship it: release/payload/${relative}`);
    if (!testPackageManagedInstallPath(relative)) continue;
    if (relative === FAST_PLUGIN_INSTALL_PATH) continue;
    if (!testPackageFastManagedPath(relative)) throw fail(`Source payload contains a reserved or user-owned path: ${relative}`);
    desired.set(relative, { path: relative, source: full, sha256: getPackageSha256(full), size: fs.statSync(full).size });
  }
  const sourcePlugin = path.join(packageRoot, 'src', 'firstbrain.mjs');
  const slotPlugin = path.join(payloadRoot, '.kilo', 'plugin', 'firstbrain.mjs');
  // src/firstbrain.mjs is authoritative (a build copies it into the reserved slot); a built release
  // without src/ supplies the slot copy instead.
  let plugin;
  if (isFile(sourcePlugin)) plugin = sourcePlugin;
  else if (isFile(slotPlugin)) plugin = slotPlugin;
  else throw fail('The Kilo plugin source src/firstbrain.mjs is missing.');
  desired.set(FAST_PLUGIN_INSTALL_PATH, { path: FAST_PLUGIN_INSTALL_PATH, source: plugin, sha256: getPackageSha256(plugin), size: fs.statSync(plugin).size });
  return desired;
}

function mutation(kind, relative, priorSha256, targetSha256, { source = '', bytes = null, steps = [] } = {}) {
  return { kind, path: relative, priorSha256, targetSha256, source, bytes, steps };
}

async function getDevCandidate() {
  const { installed, installedSha, targetRoot, packageRoot } = context;
  const doctor = await loadSourceDoctor();
  assertDevBaseline();
  const overlay = readPackageFastLedger(targetRoot, installed, installedSha);
  const expected = getPackageFastExpectedState(installed, overlay);
  try { assertPackageFastExpectedFiles(targetRoot, expected); } catch (error) { throw fail(`Managed baseline conflict: ${error?.message ?? String(error)}`); }
  const desired = getDevDesiredManagedSet();
  const officialRecords = new PsOrderedDictionary();
  for (const record of psArray(psGet(installed, 'files'))) officialRecords.set(psString(psGet(record, 'path')), record);

  const mutations = [];
  for (const [relative, want] of desired.entries()) {
    const have = expected.state.has(relative) ? expected.state.get(relative) : null;
    const knownKey = expected.state.keyOf(relative);
    if (knownKey !== undefined && knownKey !== relative) throw fail(`Case-only renames are not supported by Fast: ${knownKey} -> ${relative}`);
    if (have !== null && have !== undefined) {
      if (have.sha256 !== want.sha256) {
        if (relative === '.brain/runtime/VERSION') throw fail('Fast never changes .brain/runtime/VERSION.');
        mutations.push(mutation('replace', relative, have.sha256, want.sha256, { source: want.source }));
      }
    } else {
      if (exists(resolvePackageRelativePath(targetRoot, relative))) throw fail(`Fast refuses to overwrite an unmanaged file at a new managed path: ${relative}`);
      mutations.push(mutation('add', relative, null, want.sha256, { source: want.source }));
    }
  }
  for (const [relative, value] of expected.state.entries()) {
    if (value === null || desired.has(relative)) continue;
    if (!testPackageFastManagedPath(relative) || relative === '.brain/runtime/VERSION') throw fail(`Fast cannot remove a reserved managed path: ${relative}`);
    mutations.push(mutation('remove', relative, value.sha256, null));
  }

  // Data steps declared by the source; already-recorded steps are skipped and must be unchanged.
  const catalog = getPackageDataStepCatalog(packageRoot);
  const priorSteps = overlay !== null ? overlay.dataSteps : [];
  for (const prior of priorSteps) {
    const declared = catalog.filter((step) => step.id === prior.id);
    if (declared.length === 1 && declared[0].specSha256 !== prior.specSha256) throw fail(`Data step ${prior.id} changed after it was applied; declare a new step id instead of editing it.`);
  }
  const dataResult = invokePackageDataSteps(targetRoot, catalog, { skipIds: priorSteps.map((step) => step.id), allowCreateDelete: true });
  for (const change of dataResult.changes) {
    if (testPackageManagedInstallPath(change.path)) throw fail(`Data step targets a package-managed path: ${change.path}`);
    mutations.push(mutation('data', change.path, change.priorSha256, change.targetSha256, { bytes: change.targetBytes, steps: [...change.steps] }));
  }
  const newSteps = dataResult.steps.filter((step) => step.changed.length > 0).map((step) => ({ id: step.id, specSha256: step.specSha256 }));
  const noOpSteps = dataResult.steps.filter((step) => step.changed.length === 0).map((step) => step.id);
  const dataNotes = dataResult.steps.flatMap((step) => step.notes.map((note) => `${step.id}: ${note}`));

  // The configuration the new runtime will read must satisfy the source contract.
  const configMutation = mutations.filter((item) => item.kind === 'data' && ordinalIgnoreCaseEquals(item.path, '.brain/config.json'));
  const configBytes = configMutation.length === 1 ? configMutation[0].bytes : fs.readFileSync(resolvePackageRelativePath(targetRoot, '.brain/config.json'));
  const configText = convertFromPackageStrictUtf8(configBytes, '.brain/config.json').text;
  const configFailures = psArray(doctor.testBrainAcceptedConfiguration(psParseJson(configText), PACKAGE_VERSION));
  if (configFailures.length > 0) throw fail(`The source configuration contract rejects the vault configuration${configMutation.length === 1 ? ' after data steps' : ''}: ${configFailures.join('; ')}. Declare a data step that migrates it.`);

  // Cumulative ledger relative to the official manifest.
  const files = [];
  const allPaths = [...new Set([...officialRecords.keys(), ...desired.keys()].map(String))];
  allPaths.sort();
  for (const relative of allPaths) {
    const official = officialRecords.has(relative) ? officialRecords.get(relative) : null;
    const want = desired.has(relative) ? desired.get(relative) : null;
    const base = official !== null ? psString(psGet(official, 'sha256')).toLowerCase() : null;
    const target = want !== null ? want.sha256 : null;
    if (base === target) continue;
    files.push({ path: relative, baseSha256: base, targetSha256: target, targetSize: want !== null ? want.size : null });
  }
  const cumulativeSteps = [...priorSteps.map((step) => ({ id: step.id, specSha256: step.specSha256 })), ...newSteps];

  const identity = getPackageSourceIdentity(packageRoot);
  let ledger = null;
  if (files.length + cumulativeSteps.length > 0) {
    ledger = {
      schemaVersion: 2,
      package: PACKAGE_NAME,
      officialVersion: psString(psGet(installed, 'version')),
      baseManifestSha256: installedSha,
      revisionSha256: getPackageFastDigest(files, cumulativeSteps),
      previousRevisionSha256: overlay !== null ? overlay.revisionSha256 : '',
      layer: overlay !== null ? overlay.layer + 1 : 1,
      appliedUtc: '',
      status: 'active',
      source: { commit: identity.commit, dirty: Boolean(identity.dirty), treeSha256: identity.treeSha256 },
      testGate: { gate: 'skipped', override: 'none' },
      files,
      dataSteps: cumulativeSteps,
    };
  }
  // Managed mutations first, then data files; each group keeps its insertion order (payload walk
  // order, the plugin, removals in manifest order; data files in evaluation order). That order decides
  // the journal indexes, the promotion order, and the fault-injection counters, and it is the order
  // the 0.4.x Fast route produced, so journals of both stay comparable.
  const ordered = [
    ...mutations.filter((item) => item.kind !== 'data'),
    ...mutations.filter((item) => item.kind === 'data'),
  ];
  const configChanged = configMutation.length === 1;
  const activation = psArray(doctor.getBrainDevOverlayActivation(ordered.filter((item) => item.kind !== 'data').map((item) => item.path), configChanged));
  return { overlay, mutations: ordered, ledger, newSteps, noOpSteps, dataNotes, identity, activation };
}

/** Decides whether Apply may proceed and what the ledger records about the source test gate. */
function resolveDevTestGate(gate) {
  const { skipTests, skipSlowTests } = context.options;
  const warnings = [];
  if (skipTests) {
    if (gate.passed && gate.gate === 'minimal') {
      warnings.push('WARNING: --skip-tests: only the minimal test gate passed for this source tree; the slow groups were skipped (explicit user-approved override). It is recorded in the overlay ledger and shown by doctor.');
      return { allowed: true, gateName: 'minimal', override: 'skip-tests', warnings, refusal: '' };
    }
    if (gate.passed) {
      warnings.push(`NOTE: --skip-tests was not needed: the ${gate.gate} test gate already passed for this exact source tree.`);
      return { allowed: true, gateName: gate.gate, override: 'none', warnings, refusal: '' };
    }
    warnings.push('WARNING: --skip-tests: this Apply proceeds WITHOUT a passing source test run (explicit user-approved override). It is recorded in the overlay ledger and shown by doctor. Backups, the journal, atomic promotion, the hash-bound ledger, the newly applied Doctor check, and Rollback still apply.');
    return { allowed: true, gateName: 'skipped', override: 'skip-tests', warnings, refusal: '' };
  }
  if (!gate.passed) {
    return { allowed: false, gateName: '', override: 'none', warnings, refusal: `Test gate: ${gate.detail} Run tests/run-all.mjs --gate quick (or full) for this exact source tree before Apply.` };
  }
  if (gate.gate === 'minimal') {
    if (skipSlowTests) {
      warnings.push('WARNING: --skip-slow-tests: only the minimal test gate (parse, Node, checkpoint, and Fast route tests) passed; the installer, updater, and lifecycle groups were skipped (explicit user-approved override). It is recorded in the overlay ledger and shown by doctor.');
      return { allowed: true, gateName: 'minimal', override: 'skip-slow-tests', warnings, refusal: '' };
    }
    return { allowed: false, gateName: 'minimal', override: 'none', warnings, refusal: 'Test gate: only the minimal gate passed for this source tree. Run tests/run-all.mjs --gate quick (or full), or pass --skip-slow-tests after the user approves skipping the slow groups.' };
  }
  if (skipSlowTests) warnings.push(`NOTE: --skip-slow-tests was not needed: the ${gate.gate} test gate already passed for this exact source tree.`);
  return { allowed: true, gateName: gate.gate, override: 'none', warnings, refusal: '' };
}

function formatDevShort(sha) {
  return sha === null || sha === undefined || sha === '' ? '(absent)' : sha;
}

function writeDevPlan(candidate, gate, decision) {
  const { installed } = context;
  const version = psString(psGet(installed, 'version'));
  const added = candidate.mutations.filter((item) => item.kind === 'add');
  const changed = candidate.mutations.filter((item) => item.kind === 'replace');
  const removed = candidate.mutations.filter((item) => item.kind === 'remove');
  const data = candidate.mutations.filter((item) => item.kind === 'data');
  output(`DEV OVERLAY PLAN: PASS (read-only; ${added.length} added, ${changed.length} changed, ${removed.length} removed managed path(s); ${data.length} data file(s))`);
  output(`Target: ${context.targetRoot}`);
  output(`Installed: ${formatPackageInstalledVersion(version, candidate.overlay)}`);
  output(`Source: ${context.packageRoot} (commit ${formatPackageSourceCommit(candidate.identity.commit, candidate.identity.dirty)}; tree ${candidate.identity.treeSha256.slice(0, 12)})`);
  if (candidate.ledger !== null) output(`Result: ${version} + DEV overlay ${candidate.ledger.revisionSha256.slice(0, 8)} (layer ${candidate.ledger.layer}; revision ${candidate.ledger.revisionSha256})`);
  else output(`Result: ${version} official release bytes (the overlay ledger is removed)`);
  output(`Added (${added.length}):`);
  for (const item of added) output(`  + ${item.path}: (absent) -> ${item.targetSha256}`);
  output(`Changed (${changed.length}):`);
  for (const item of changed) output(`  ~ ${item.path}: ${item.priorSha256} -> ${item.targetSha256}`);
  output(`Removed (${removed.length}):`);
  for (const item of removed) output(`  - ${item.path}: ${item.priorSha256} -> (absent)`);
  output(`Data steps (${candidate.newSteps.length} new):`);
  for (const step of candidate.newSteps) {
    output(`  * ${step.id}`);
    for (const item of data.filter((entry) => entry.steps.includes(step.id))) output(`      ~ ${item.path}: ${formatDevShort(item.priorSha256)} -> ${formatDevShort(item.targetSha256)}`);
  }
  if (candidate.noOpSteps.length > 0) output(`  (already satisfied, no change: ${candidate.noOpSteps.join(', ')})`);
  for (const note of candidate.dataNotes) output(`  NOTE: ${note}`);
  if (candidate.overlay !== null && candidate.overlay.dataSteps.length > 0) output(`  (recorded by earlier layers: ${candidate.overlay.dataSteps.map((step) => step.id).join(', ')})`);
  if (gate.passed) output(`Test gate: PASS (${gate.detail})`);
  else output(`Test gate: NOT SATISFIED - ${gate.detail}`);
  for (const line of decision.warnings) output(line);
  if (decision.allowed) output(`Apply would record test gate '${decision.gateName}' (override: ${decision.override}).`);
  else output(`Apply will refuse: ${decision.refusal}`);
  output('Activation after Apply (and after Rollback):');
  if (candidate.activation.length === 0) output('  No harness reload is needed.');
  for (const line of candidate.activation) output(`  ${line}`);
  output('Apply and Rollback require Kilo to be stopped. The official version, installed manifest, and Git history are never changed.');
}

/** Verification authority: the installed (newly applied) doctor validates the ledger and every hash. */
function invokeDevInstalledIntegrity() {
  const { targetRoot } = context;
  const doctor = path.join(targetRoot, '.brain', 'managed', 'scripts', 'brain-doctor.mjs');
  if (!isFile(doctor)) return { passed: false, output: 'The installed doctor wrapper .brain/managed/scripts/brain-doctor.mjs is missing.' };
  const result = runProcess(process.execPath, [doctor, '--mode', 'integrity'], { cwd: targetRoot });
  if (result.error) return { passed: false, output: result.error.message };
  const text = netTrim([...splitOutputLines(result.stdout), ...splitOutputLines(result.stderr)].join('\n'));
  return { passed: result.exitCode === 0 && /VERDICT: INTEGRITY PASS/iu.test(text), output: text };
}

/**
 * The files a frozen rollback needs: scripts/local-update.mjs and every scripts/ module it imports
 * statically, transitively (dynamic imports serve only Plan, Apply, and Verify).
 */
export function getFrozenToolFiles(packageRoot) {
  const scriptsRoot = path.join(packageRoot, 'scripts');
  const pending = [path.join(scriptsRoot, 'local-update.mjs')];
  const found = new Set();
  const pattern = /(?:^|[\n;])\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"](\.{1,2}\/[^'"]+)['"]/gu;
  while (pending.length > 0) {
    const file = pending.pop();
    const relative = path.relative(packageRoot, file).split(path.sep).join('/');
    if (found.has(relative)) continue;
    if (!relative.startsWith('scripts/') || !isFile(file)) throw fail(`Frozen rollback tool is missing: ${relative}`);
    found.add(relative);
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) pending.push(path.resolve(path.dirname(file), match[1]));
  }
  return [...found].sort();
}

function invokeDevApply(candidate) {
  const { targetRoot, packageRoot, installed, installedSha } = context;
  const stackDirectory = getDevStackDirectory();
  if (!isDirectory(stackDirectory)) fs.mkdirSync(stackDirectory, { recursive: true });
  const sequence = 1 + Math.max(0, ...getDevJournals().map((item) => item.sequence));
  const sequenceText = String(sequence).padStart(6, '0');
  const journalPath = path.join(stackDirectory, `${sequenceText}.json`);
  if (exists(journalPath)) throw fail(`DEV overlay journal collision: ${journalPath}`);
  const backupRoot = path.join(context.backupParent, getPackagePathKey(targetRoot), `dev-overlay-${sequenceText}-${newGuidN()}`);
  fs.mkdirSync(path.join(backupRoot, 'backup'), { recursive: true });
  fs.mkdirSync(path.join(backupRoot, 'staged'), { recursive: true });

  // Self-contained rollback tools: a frozen copy of the scripts this layer was applied with.
  const toolsRoot = path.join(backupRoot, 'tools');
  fs.mkdirSync(path.join(toolsRoot, 'scripts', 'lib'), { recursive: true });
  for (const relative of getFrozenToolFiles(packageRoot)) {
    const destination = joinRelative(toolsRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    copyPackageFileCreateNew(joinRelative(packageRoot, relative), destination);
  }

  if (candidate.ledger !== null) candidate.ledger.appliedUtc = dotnetUtcNow();
  const records = [];
  const all = [...candidate.mutations];
  const ledgerBytes = candidate.ledger !== null ? canonicalJsonBytes(candidate.ledger) : null;
  const priorLedger = getDevFileState(FAST_LEDGER_RELATIVE);
  const ledgerTarget = ledgerBytes !== null ? getPackageSha256Bytes(ledgerBytes) : null;
  all.push(mutation('ledger', FAST_LEDGER_RELATIVE, priorLedger, ledgerTarget, { bytes: ledgerBytes }));
  let index = 0;
  for (const item of all) {
    const destination = resolvePackageRelativePath(targetRoot, item.path);
    if (exists(`${destination}${ATOMIC_TEMPORARY_SUFFIX}`)) throw fail(`DEV overlay temporary path collision: ${item.path}`);
    let staged = '';
    if (item.targetSha256 !== null) {
      staged = path.join(backupRoot, 'staged', `${index}.new`);
      if (item.bytes !== null) fs.writeFileSync(staged, item.bytes);
      else copyPackageFileCreateNew(item.source, staged);
      if (getPackageSha256(staged) !== item.targetSha256) throw fail(`DEV overlay staged source changed after planning: ${item.path}`);
    }
    let backup = '';
    if (item.priorSha256 !== null) {
      backup = path.join(backupRoot, 'backup', `${index}.bak`);
      copyPackageFileCreateNew(destination, backup);
      if (getPackageSha256(backup) !== item.priorSha256) throw fail(`DEV overlay backup verification failed: ${item.path}`);
    }
    records.push({ kind: item.kind, path: item.path, priorSha256: item.priorSha256, targetSha256: item.targetSha256, staged, backup, steps: [...item.steps], status: 'Planned' });
    index += 1;
  }
  const journal = {
    schemaVersion: 2,
    package: PACKAGE_NAME,
    operation: 'dev-overlay',
    target: targetRoot,
    sequence,
    officialVersion: psString(psGet(installed, 'version')),
    baseManifestSha256: installedSha,
    revisionSha256: candidate.ledger !== null ? candidate.ledger.revisionSha256 : '',
    previousRevisionSha256: candidate.overlay !== null ? candidate.overlay.revisionSha256 : '',
    source: { root: packageRoot, commit: candidate.identity.commit, dirty: Boolean(candidate.identity.dirty), treeSha256: candidate.identity.treeSha256 },
    backupRoot,
    toolsRoot,
    activation: [...candidate.activation],
    status: 'Applying',
    startedUtc: dotnetUtcNow(),
    updatedUtc: '',
    mutations: records,
    createdDirectories: [],
    removedDirectories: [],
  };
  saveDevJournal(journal, journalPath);
  const journalObject = { path: journalPath, sequence, data: journal };
  const rollbackFromDisk = () => invokeDevRollbackJournal(getDevJournals().find((item) => ordinalIgnoreCaseEquals(item.path, journalPath)) ?? null);
  try {
    writeDevPending('apply', journalObject);
    for (const record of records) {
      const relative = record.path;
      if (differs(getDevFileState(relative), record.priorSha256)) throw fail(`DEV overlay conflict before promotion: ${relative}`);
      if (record.targetSha256 !== null) newDevParentDirectories(relative, journal, journalPath);
      record.status = 'Promoting';
      saveDevJournal(journal, journalPath);
      const destination = resolvePackageRelativePath(targetRoot, relative);
      if (record.targetSha256 === null) {
        fs.rmSync(destination, { force: true });
        if (record.kind === 'remove') removeDevEmptyAncestors(relative, journal, journalPath);
      } else {
        writePackageFileAtomic(destination, fs.readFileSync(record.staged));
      }
      if (differs(getDevFileState(relative), record.targetSha256)) throw fail(`DEV overlay promoted hash mismatch: ${relative}`);
      record.status = 'Applied';
      saveDevJournal(journal, journalPath);
      invokeDevFault('apply');
    }
    // The pending marker stays until the newly applied doctor accepts the layer, so a crash during
    // verification leaves a state that Rollback recovers.
    journal.status = 'Verifying';
    saveDevJournal(journal, journalPath);
    setDevPendingOperation('verify', journalObject);
    invokeDevFault('apply');
  } catch (error) {
    const failure = error?.message ?? String(error);
    try { rollbackFromDisk(); } catch (rollbackError) {
      throw fail(`${failure}; rollback incomplete: ${rollbackError?.message ?? String(rollbackError)}. Run local-update.mjs --mode rollback after resolving the conflict.`);
    }
    throw fail(failure);
  }
  const integrity = invokeDevInstalledIntegrity();
  if (!integrity.passed) {
    try { rollbackFromDisk(); } catch (rollbackError) {
      throw fail(`The newly applied Doctor rejected the overlay and automatic rollback failed: ${rollbackError?.message ?? String(rollbackError)}. Run local-update.mjs --mode rollback.\n${integrity.output}`);
    }
    throw fail(`The newly applied Doctor rejected the overlay; the layer was rolled back to the exact prior bytes.\n${integrity.output}`);
  }
  journal.status = 'Complete';
  saveDevJournal(journal, journalPath);
  fs.rmSync(context.pendingPath, { force: true });
  return { journal: journalObject, integrity };
}

function runtimeLockTimeout() {
  return getPackageRuntimeLockTimeout();
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

export async function runLocalUpdate(argv, { cwd = process.cwd(), write, scriptPath = fileURLToPath(import.meta.url) } = {}) {
  if (write) context.write = write;
  let runtimeLocks = [];
  let targetLock = null;
  try {
    assertNodeVersion();
    const options = parseLocalUpdateArguments(argv);
    context.options = options;
    const { mode } = options;
    // The invoked path, not the resolved module path: like $PSScriptRoot, a source (or frozen tools
    // copy) reached through a junction or symbolic link is refused by the reparse-point guard below.
    const packageRoot = getPackageRootFromScript(scriptPath);
    context.packageRoot = packageRoot;
    context.targetRoot = getPackageCanonicalPath(cwd);
    const { targetRoot } = context;
    assertPackageNoReparseAncestors(packageRoot);
    assertPackageNoReparseAncestors(targetRoot);
    if (ordinalIgnoreCaseEquals(targetRoot, packageRoot) || testPackagePathInside(packageRoot, targetRoot)) throw fail('Fast update target cannot be inside its source package.');
    if (options.all && mode !== 'Rollback') throw fail('--all is valid only with --mode rollback.');
    if (options.skipTests && options.skipSlowTests) throw fail('Use either --skip-tests or --skip-slow-tests, not both.');
    if ((options.skipTests || options.skipSlowTests) && !psContains(['Plan', 'Apply'], mode)) throw fail('--skip-tests and --skip-slow-tests are valid only with --mode plan or apply.');
    const roots = getPackageTransactionRoots();
    context.backupParent = getPackageCanonicalPath(roots.backups);
    context.transactionParent = getPackageCanonicalPath(roots.transactions);
    for (const external of [context.backupParent, context.transactionParent]) {
      assertPackageNoReparseAncestors(external);
      if (testPackagePathInside(targetRoot, external) || testPackagePathInside(external, targetRoot)) throw fail('DEV transaction roots must remain outside the target.');
    }
    if (mode === 'Plan' || mode === 'Apply') assertPackageLegacyTransactionRootIdle(targetRoot);
    if (mode === 'Apply' || mode === 'Rollback') {
      targetLock = enterPackageTargetLock(context.transactionParent, targetRoot, 'Another DEV overlay Apply or Rollback owns the target; concurrent mutation is forbidden.');
    }
    const installedPath = resolvePackageRelativePath(targetRoot, '.brain/managed/installed-manifest.json');
    context.installed = readPackageJson(installedPath);
    context.installedSha = getPackageSha256(installedPath);
    context.ledgerPath = resolvePackageRelativePath(targetRoot, FAST_LEDGER_RELATIVE);
    context.pendingPath = resolvePackageRelativePath(targetRoot, FAST_PENDING_RELATIVE);
    const fullPending = resolvePackageRelativePath(targetRoot, '.brain/runtime/state/package-update-pending.json');
    if (exists(fullPending)) throw fail('Full update is pending; recover it before a Fast update.');
    // Read lazily: only the modes that need the installed version read it.
    const installedVersion = () => psString(psGet(context.installed, 'version'));

    if (mode === 'Rollback') {
      assertDevStopped();
      runtimeLocks = enterPackageRuntimeLocks(targetRoot, runtimeLockTimeout());
      let layers = 0;
      const activation = [];
      do {
        const journal = invokeDevRollbackLayer();
        if (journal === null) break;
        layers += 1;
        for (const line of psArray(psGet(journal.data, 'activation'))) if (!activation.includes(psString(line))) activation.push(psString(line));
      } while (options.all);
      if (layers === 0) output('DEV OVERLAY ROLLBACK: NO-OP (no DEV overlay is active or pending; official release bytes are installed)');
      else {
        const remaining = readPackageFastLedger(targetRoot, context.installed, context.installedSha);
        output(`DEV OVERLAY ROLLBACK: PASS (${layers} layer(s) restored to their exact prior bytes)`);
        output(`Installed: ${formatPackageInstalledVersion(installedVersion(), remaining)}`);
        if (remaining !== null) output('Run Rollback again (or Rollback --all) to return further, down to the official release bytes.');
        output('Activation after Rollback:');
        for (const line of activation) output(`  ${line}`);
      }
      for (const line of context.keptDataFiles) output(`WARNING: data-step file ${line}`);
    } else {
      const doctor = await loadSourceDoctor();
      if (mode === 'Verify') {
        if (exists(context.pendingPath)) throw fail('A DEV overlay transaction is pending or was interrupted; run local-update.mjs --mode rollback to recover it.');
        const integrity = invokeDevInstalledIntegrity();
        if (!integrity.passed) throw fail(`The installed Doctor rejected the installation:\n${integrity.output}`);
        const overlay = readPackageFastLedger(targetRoot, context.installed, context.installedSha);
        output(`DEV OVERLAY VERIFY: PASS (installed Doctor integrity check passed; official version ${installedVersion()})`);
        output(`Installed: ${formatPackageInstalledVersion(installedVersion(), overlay)}`);
        if (overlay !== null) output(`Revision: ${overlay.revisionSha256}`);
        try {
          const candidate = await getDevCandidate();
          if (candidate.mutations.length === 0) output('Source: this checkout matches the installed state.');
          else output(`Source: this checkout has ${candidate.mutations.length} change(s) that are not applied; run Plan.`);
        } catch (error) {
          output(`Source comparison unavailable: ${error?.message ?? String(error)}`);
        }
        if (overlay !== null) {
          output('Activation:');
          for (const line of psArray(doctor.getBrainDevOverlayActivation(overlay.files.map((entry) => entry.path), overlay.dataSteps.length > 0))) output(`  ${line}`);
        }
      } else {
        if (exists(context.pendingPath)) throw fail('A DEV overlay transaction is pending or was interrupted; run local-update.mjs --mode rollback to recover it before planning another Fast update.');
        let candidate = await getDevCandidate();
        const gate = getPackageTestGate(packageRoot, candidate.identity.treeSha256);
        if (candidate.mutations.length === 0) {
          output(`DEV OVERLAY ${toUpperInvariant(mode)}: NO-OP (the installed state already matches this source checkout)`);
          output(`Installed: ${formatPackageInstalledVersion(installedVersion(), candidate.overlay)}`);
          for (const note of candidate.dataNotes) output(`NOTE: ${note}`);
        } else if (mode === 'Plan') {
          writeDevPlan(candidate, gate, resolveDevTestGate(gate));
        } else {
          const decision = resolveDevTestGate(gate);
          if (!decision.allowed) throw fail(decision.refusal);
          for (const line of decision.warnings) output(line);
          assertDevStopped();
          runtimeLocks = enterPackageRuntimeLocks(targetRoot, runtimeLockTimeout());
          // Data steps may read runtime-written files (daily summaries, continuity); recompute the
          // candidate under the runtime locks so a summary persisted since planning is included.
          const locked = await getDevCandidate();
          if (locked.identity.treeSha256 !== candidate.identity.treeSha256) throw fail('The source tree changed while Apply was waiting for the runtime locks; rerun tests/run-all.mjs and Apply.');
          candidate = locked;
          if (candidate.mutations.length === 0) throw fail('The installed state matched this source checkout once the runtime locks were held; nothing was applied.');
          if (candidate.ledger !== null) candidate.ledger.testGate = { gate: decision.gateName, override: decision.override };
          const result = invokeDevApply(candidate);
          const ledger = readPackageFastLedger(targetRoot, context.installed, context.installedSha);
          output(`DEV OVERLAY APPLY: PASS revision ${ledger !== null ? ledger.revisionSha256 : '(none)'}; official version unchanged.`);
          output(`Installed: ${formatPackageInstalledVersion(installedVersion(), ledger)}`);
          output(`Test gate recorded in the ledger: ${decision.gateName} (override: ${decision.override}).`);
          output('The newly applied Doctor verified the ledger, every managed hash, and the configuration.');
          output(`External journal: ${result.journal.path}`);
          output(`Self-contained rollback: run 'node "${path.join(result.journal.data.toolsRoot, 'scripts', 'local-update.mjs')}" --mode rollback' from the vault, or this checkout's local-update.mjs.`);
          output('Activation:');
          if (candidate.activation.length === 0) output('  No harness reload is needed.');
          for (const line of candidate.activation) output(`  ${line}`);
        }
      }
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    return 1;
  } finally {
    exitPackageRuntimeLocks(runtimeLocks);
    exitPackageTargetLock(targetLock);
  }
}

/**
 * True when `entry` (process.argv[1]) names this module. Node loads the main module from its real
 * path, so both sides are compared after resolving links; comparing the unresolved argv path would
 * silently skip the run (exit 0) when the script is started through a junction or symbolic link.
 */
export function isLocalUpdateEntryPoint(entry, moduleFile = fileURLToPath(import.meta.url)) {
  if (!entry) return false;
  let invoked;
  let self;
  try {
    invoked = fs.realpathSync(path.resolve(entry));
    self = fs.realpathSync(moduleFile);
  } catch {
    return false;
  }
  return isWindows ? ordinalIgnoreCaseEquals(invoked, self) : invoked === self;
}

if (isLocalUpdateEntryPoint(process.argv[1])) {
  runLocalUpdate(process.argv.slice(2), { scriptPath: path.resolve(process.argv[1]) }).then((code) => { process.exitCode = code; });
}
