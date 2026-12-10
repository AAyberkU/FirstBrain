// The Fast route (DEV overlay) helpers shared by scripts/local-update.mjs, the Full updater (overlay
// absorption and migration data steps), the package doctor, and the test runner (the test gate).
//
// Function names, the order of checks, and messages follow the 0.4.x Fast route, whose journals,
// ledgers, and test-pass records stay readable. Nothing here depends on installed vault code, so a broken overlaid doctor or runtime can
// never block a Fast rollback: this module imports only ./compat.mjs, ./canonical-json.mjs, and
// ./package-common.mjs.
//
// Notes:
// - enterPackageTargetLock / exitPackageTargetLock guard a target with an exclusive lock directory
//   `<transactions>/<pathKey>/update.lock`; the runtime write locks, taken for every mutation phase,
//   also exclude concurrent mutation by the runtime. The lock directory survives a crash and a reboot;
//   a recorded owner whose start time predates this boot is therefore stale even when its pid was
//   reused, and the contention message names the lock directory.
// - Owner beacons (Windows only): the target lock and the Full updater's journal owner record a named
//   pipe that exists exactly as long as the owning process (getOwnerBeacon). Windows reuses pids within
//   seconds and Node cannot read a process start time there, so a SIGKILLed Apply or Finalize could
//   otherwise leave a lock or journal owner that looks alive. Records without a beacon (older Node, or
//   journals of the 0.4.x tools) keep the pid rules plus an image-name check (testOwnerPidReused).
// - The test gate accepts only a pass recorded by tests/run-all.mjs; the latest Full pass keeps the
//   per-file baseline the Quick gate diffs against in <key>.full.json, and a baseline of another suite
//   (for example one written by the retired 0.4.x runner) is not usable.
// - The directory walkers follow directory junctions and symbolic links, except the source payload walk
//   (local-update.mjs), which refuses every link because a build would ship its target.
// - JSON integers are checked with Number.isSafeInteger.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  JsonNumber,
  createDirectoryExclusive,
  decodeUtf8Strict,
  dotnetUtcNow,
  exists,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isPsObject,
  isReparsePoint,
  joinRelative,
  netTrim,
  netTrimEnd,
  newGuidN,
  ordinalIgnoreCaseEquals,
  ordinalIgnoreCaseKey,
  psArray,
  psCContains,
  psCeq,
  psCne,
  psContains,
  psEq,
  psGet,
  psHas,
  psInt,
  psKeys,
  psLong,
  psNe,
  psParseJson,
  psProperty,
  psString,
  psTruthy,
  readTextLenient,
  resolveExecutable,
  runGit,
  runProcess,
  sha256Bytes,
  sha256Text,
  splitOutputLines,
  startsWithOrdinalIgnoreCase,
  toLowerInvariant,
  writeFileAtomic,
} from './compat.mjs';
import { convertToPackageCanonicalJson, convertToPackageJsonString, parseOrderedJson } from './canonical-json.mjs';
import {
  EXTERNAL_STATE_FOLDER,
  LEGACY_PACKAGE_NAMES,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  VERSION_MARKER_NAMES,
  assertPackageNoLegacyRootOverrides,
  getLocalApplicationData,
  getPackageCanonicalPath,
  getPackagePathKey,
  getPackageSha256,
  readPackageJson,
  resolvePackageRelativePath,
  testPackageManagedInstallPath,
} from './package-common.mjs';

export { convertToPackageCanonicalJson, convertToPackageJsonString };

export const FAST_LEDGER_RELATIVE = '.brain/runtime/state/dev-overlay.json';
export const FAST_PENDING_RELATIVE = '.brain/runtime/state/dev-overlay-pending.json';
export const FAST_LEDGER_SCHEMA_VERSION = 2;
export const FAST_PLUGIN_INSTALL_PATH = '.kilo/plugin/firstbrain.mjs';
export const FAST_RECENT_SESSIONS_PATH = 'memory/recent-sessions.md';
export const FAST_RETIRED_CONTINUITY_PATH = 'memory/last-session.md';
export const FAST_CONTINUITY_START = '<!-- firstbrain:generated-continuity:start -->';
export const FAST_CONTINUITY_END = '<!-- firstbrain:generated-continuity:end -->';
export const FAST_LEGACY_CONTINUITY_START = '<!-- kilo-brain:generated-continuity:start -->';
export const FAST_LEGACY_CONTINUITY_END = '<!-- kilo-brain:generated-continuity:end -->';
export const FAST_KNOWLEDGE_CONCEPTS_GLOB = 'knowledge/concepts/*.md';
export const FAST_KNOWLEDGE_RENDERER_HEADER = 'firstbrain knowledge-duplicate-sections v1';
// A renderer of a pre-rename source tree announces the same protocol under the old name.
const FAST_KNOWLEDGE_RENDERER_HEADERS = Object.freeze([FAST_KNOWLEDGE_RENDERER_HEADER, 'kilo-brain knowledge-duplicate-sections v1']);
// The two data steps released before the rename keep their recorded spec bytes (`package:
// kilo-brain`): overlay ledgers and the Full updater compare their SHA-256, so they are never edited.
export const LEGACY_PACKAGE_DATA_STEP_IDS = Object.freeze(['2026-10-25-recent-sessions', '2026-10-25-knowledge-duplicate-sections']);
// The identity data step: its identity-markers operation renames the generated kilo-brain markers
// (plus the seeded .gitignore comment and the processed-daily ledger identity) to firstbrain.
export const IDENTITY_STEP_ID = '2026-12-10-firstbrain-identity';
export const IDENTITY_OPERATION = 'identity-markers';
export const IDENTITY_RENDERER_HEADER = 'firstbrain identity-markers v1';
export const IDENTITY_WRITES = Object.freeze(['memory/daily/*.md', 'memory/threads.md', 'memory/recent-sessions.md', 'memory/processed-daily.json', 'people/*.md', '.gitignore']);
export const IDENTITY_PREFIX = 'firstbrain';
export const LEGACY_IDENTITY_PREFIX = 'kilo-brain';
export const PROCESSED_DAILY_SCHEMA = 'firstbrain://processed-daily/v1';
export const LEGACY_PROCESSED_DAILY_SCHEMA = 'kilo-brain://processed-daily/v1';
/** The suites whose pass records satisfy the Fast test gate. */
export const TEST_GATE_SUITES = Object.freeze(['tests/run-all.mjs']);

// A final `$` also matches before a final newline (`(?=\n?$)`, the 0.4.x contract); `\d` is \p{Nd}.
const SHA256_PATTERN = /^[a-f0-9]{64}(?=\n?$)/u;
const DATA_STEP_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}(?=\n?$)/u;
const KNOWLEDGE_CONCEPT_PATTERN = /^knowledge\/concepts\/[a-z0-9]+(?:-[a-z0-9]+)*\.md(?=\n?$)/u;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}(?=\n?$)/u;
const SEGMENT_PATTERN = /^[A-Za-z0-9._@+ -]+(?=\n?$)/u;
const WILDCARD_SEGMENT_PATTERN = /^[A-Za-z0-9._@+ *?-]+(?=\n?$)/u;
const APPLIED_UTC_PATTERN = /^\p{Nd}{4}-\p{Nd}\p{Nd}-\p{Nd}\p{Nd}T\p{Nd}\p{Nd}:\p{Nd}\p{Nd}:\p{Nd}\p{Nd}(\.\p{Nd}+)?Z(?=\n?$)/u;
const SOURCE_COMMIT_PATTERN = /^[a-f0-9]{40,64}(?=\n?$)/u;
const SOURCE_COMMIT_PATTERN_INSENSITIVE = /^[a-f0-9]{40,64}(?=\n?$)/iu;
const NONCE_PATTERN = /^[a-f0-9]{32}(?=\n?$)/u;
const CRLF_SPLIT = /\r?\n/u;

function fail(message) {
  return new Error(message);
}

/** JSON numbers read with parseOrderedJson compare like the numbers ConvertFrom-Json produces. */
function plain(value) {
  return value instanceof JsonNumber ? Number(value.raw) : value;
}

/**
 * `[ordered]@{}` / `@{}` keyed by strings: insertion-ordered, keys compared OrdinalIgnoreCase, and the
 * first spelling of a key is kept (assigning to an existing key keeps its position and spelling).
 */
export class PsOrderedDictionary {
  #entries = new Map();

  get size() { return this.#entries.size; }

  has(key) { return this.#entries.has(ordinalIgnoreCaseKey(key)); }

  get(key) { return this.#entries.get(ordinalIgnoreCaseKey(key))?.value; }

  /** The stored spelling of a key, or undefined. */
  keyOf(key) { return this.#entries.get(ordinalIgnoreCaseKey(key))?.key; }

  set(key, value) {
    const folded = ordinalIgnoreCaseKey(key);
    const existing = this.#entries.get(folded);
    if (existing) existing.value = value; else this.#entries.set(folded, { key: String(key), value });
    return this;
  }

  keys() { return [...this.#entries.values()].map((entry) => entry.key); }

  values() { return [...this.#entries.values()].map((entry) => entry.value); }

  entries() { return [...this.#entries.values()].map((entry) => [entry.key, entry.value]); }
}

/** Synchronous sleep (Start-Sleep -Milliseconds). */
function sleepMilliseconds(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/** Get-Process -Id: true while the process exists (EPERM means it exists but belongs to someone else). */
export function testProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * Whether the process named by a lock owner record is gone. A record naming this process's own pid
 * was left by an earlier process whose pid the operating system reused (Windows reuses pids quickly,
 * for example after a terminated Apply): Fast takes each lock once per process and releases it before
 * exiting, so such a record is never live.
 */
function ownerProcessGone(pid) {
  if (pid === process.pid) return true;
  return !testProcessAlive(pid);
}

/**
 * The image name of a live process on Windows (`tasklist`), for example `node.exe`; null elsewhere or
 * when it cannot be determined. Node cannot read another process's start time on Windows, so the
 * image name is the available evidence that a live pid was reused by an unrelated program.
 */
export function getProcessImageName(pid, runner = runProcess, platform = process.platform) {
  if (platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = runner('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  if (result.exitCode !== 0) return null;
  for (const line of splitOutputLines(result.stdout ?? '')) {
    const match = /^"([^"]*)","(\d+)"/u.exec(line);
    if (match && Number(match[2]) === pid) return match[1];
  }
  return null;
}

/**
 * True when a live pid recorded by a lock or journal owner now belongs to a program that cannot be
 * that owner (Windows reuses pids quickly; a SIGKILLed Apply leaves its record behind). `images` are
 * the acceptable image names; an unknown image name is never treated as reused (fail closed).
 */
export function testOwnerPidReused(pid, images, runner = runProcess, platform = process.platform) {
  const image = getProcessImageName(pid, runner, platform);
  if (image === null) return false;
  return !images.some((name) => ordinalIgnoreCaseEquals(name, image));
}

// ---------------------------------------------------------------------------------------------
// Owner beacons (Windows): liveness that dies with the process
// ---------------------------------------------------------------------------------------------

// New beacons use the firstbrain prefix; a record written by a pre-rename Node tool is still recognized.
const OWNER_BEACON_PATTERN = /^(?:firstbrain|kilo-brain)-owner-[a-f0-9]{32}$/u;
let ownerBeacon = null;

/**
 * Windows only (null elsewhere): the name of a named pipe this process listens on until it exits.
 * Node cannot read another process's start time on Windows, so a pid in an owner record cannot be
 * told apart from a reused pid; a recorded beacon can (the system removes the pipe when the process
 * dies, however it dies). The pipe is created synchronously, never accepts work, and is unreferenced,
 * so it neither keeps the process alive nor changes its exit. Added with the Node Full updater.
 */
export function getOwnerBeacon() {
  if (process.platform !== 'win32') return null;
  if (ownerBeacon === null) {
    const name = `${PACKAGE_NAME}-owner-${newGuidN()}`;
    const server = net.createServer((socket) => socket.destroy());
    server.on('error', () => { /* the probe below decides */ });
    server.listen(`\\\\.\\pipe\\${name}`);
    server.unref();
    if (testOwnerBeaconAlive(name) !== true) return null;
    ownerBeacon = name;
  }
  return ownerBeacon;
}

/**
 * Whether the process that recorded `beacon` still runs: true or false on Windows for a well-formed
 * beacon, null when the record has none or on another system (callers then use the pid rules). Only a
 * missing pipe means gone; a busy pipe (its owner's event loop is blocked) is alive.
 */
export function testOwnerBeaconAlive(beacon) {
  if (process.platform !== 'win32' || typeof beacon !== 'string' || !OWNER_BEACON_PATTERN.test(beacon)) return null;
  try {
    fs.statSync(`\\\\.\\pipe\\${beacon}`);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

/** The image names of the Node runtime running this module (the only writer of the target lock). */
export function nodeImageNames() {
  return [...new Set([path.basename(process.execPath), 'node.exe'])];
}

/** This process's start time in the 'o' format (Process.StartTime.ToUniversalTime().ToString('o')). */
export function processStartedUtc() {
  return dotnetUtcNow(new Date(Date.now() - Math.floor(process.uptime() * 1000)));
}

// ---------------------------------------------------------------------------------------------
// Path predicates
// ---------------------------------------------------------------------------------------------

export function testPackageSafeRelativePath(value, { allowWildcards = false } = {}) {
  const text = psString(value);
  if (text.length === 0 || text.length > 400) return false;
  const pattern = allowWildcards ? WILDCARD_SEGMENT_PATTERN : SEGMENT_PATTERN;
  for (const segment of text.split('/')) {
    if (!pattern.test(segment) || psEq(segment, '.') || psEq(segment, '..') || segment.endsWith(' ') || segment.endsWith('.') || segment.startsWith(' ')) return false;
  }
  return true;
}

/** Every package-managed install path except user-owned and reserved runtime files. */
export function testPackageFastManagedPath(value) {
  const text = psString(value);
  if (!testPackageSafeRelativePath(text)) return false;
  if (!testPackageManagedInstallPath(text)) return false;
  if (ordinalIgnoreCaseEquals(text, '.claude/settings.local.json') || ordinalIgnoreCaseEquals(text, '.brain/managed/installed-manifest.json')) return false;
  if (startsWithOrdinalIgnoreCase(text, '.brain/runtime/state/') && text !== '.brain/runtime/state/.gitkeep') return false;
  return true;
}

/**
 * Files that must never be shipped from release/payload: environment files, keys and certificates,
 * logs, temporary or backup copies, and operating-system metadata.
 */
export function testPackageStrayPayloadName(relative) {
  const name = String(relative).split('/').at(-1);
  return /^\.env(?:(?=\n?$)|\.)/iu.test(name)
    || /\.(?:key|pem|pfx|p12|log|tmp|bak|orig|swp)(?=\n?$)/iu.test(name)
    || psContains(['Thumbs.db', 'Desktop.ini', '.DS_Store'], name);
}

/**
 * Data steps may write user-owned vault data only: never a package-managed path, Git metadata,
 * workspace repositories, Obsidian state, runtime state, or a version marker. `continuity` also
 * admits the two fixed paths of the memory-recent-sessions operation, `knowledge` the compiled
 * concept glob and notes of the knowledge-duplicate-sections operation, and `identity` exactly the
 * six writes of the identity-markers operation and their concrete matches (and their journal entries).
 */
export function testPackageDataWritablePath(value, { pattern = false, continuity = false, knowledge = false, identity = false } = {}) {
  const text = psString(value);
  if (continuity && psCContains([FAST_RECENT_SESSIONS_PATH, FAST_RETIRED_CONTINUITY_PATH], text)) return true;
  if (knowledge && (text === FAST_KNOWLEDGE_CONCEPTS_GLOB || KNOWLEDGE_CONCEPT_PATTERN.test(text))) return true;
  if (identity && (psCContains(IDENTITY_WRITES, text) || getPackageIdentityFileKind(text) !== null)) return true;
  if (!testPackageSafeRelativePath(text, { allowWildcards: pattern })) return false;
  const first = text.split('/')[0];
  if (psContains(['.git', 'workspace', '.obsidian', '.trash', '.kilo', '.brain'], first)) {
    if (text !== '.brain/config.json') return false;
  }
  if (ordinalIgnoreCaseEquals(first, '.claude') && text !== '.claude/settings.local.json') return false;
  if (psContains(['AGENTS.md', 'CLAUDE.md', ...VERSION_MARKER_NAMES], text)) return false;
  // Automation-owned data: the processed-daily ledger, generated continuity (including the retired
  // last-session file) and daily summaries, and compiled knowledge (including its index) are written
  // only by the runtime.
  if (psContains(['memory/processed-daily.json', 'memory/recent-sessions.md', 'memory/last-session.md', 'memory/threads.md'], text)) return false;
  if (ordinalIgnoreCaseEquals(first, 'knowledge') || startsWithOrdinalIgnoreCase(text, 'memory/daily/')) return false;
  // A wildcard pattern may still match such a file; every concrete match is checked again at run time.
  return true;
}

// ---------------------------------------------------------------------------------------------
// Hashes, text, and atomic writes
// ---------------------------------------------------------------------------------------------

export function getPackageSha256Bytes(bytes) {
  return sha256Bytes(bytes);
}

export function getPackageSha256Text(text) {
  return sha256Text(text);
}

/** Strict UTF-8 with an optional UTF-8 BOM removed: `{ text, bom }`; throws `<name> is not strict UTF-8.` */
export function convertFromPackageStrictUtf8(bytes, name = 'file') {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  let text;
  try { text = decodeUtf8Strict(bom ? buffer.subarray(3) : buffer); } catch { throw fail(`${name} is not strict UTF-8.`); }
  return { text, bom };
}

/** UTF-8 bytes of a string (a lone surrogate becomes EF BF BD, like UTF8Encoding($false)). */
export function utf8Bytes(text) {
  return Buffer.from(String(text), 'utf8');
}

/** ConvertTo-PackageCanonicalJson plus the trailing newline, as UTF-8 bytes. */
export function canonicalJsonBytes(value) {
  return utf8Bytes(`${convertToPackageCanonicalJson(value)}\n`);
}

/**
 * Write-PackageFileAtomic: write-through atomic replacement or creation inside the target. The
 * deterministic temporary name lets recovery remove a half-written temporary file.
 */
export function writePackageFileAtomic(filePath, bytes, { createOnly = false } = {}) {
  writeFileAtomic(filePath, bytes, { createOnly });
}

// ---------------------------------------------------------------------------------------------
// Runtime write exclusion
// ---------------------------------------------------------------------------------------------

// The runtime's own write locks (.brain/runtime/lib/file-lock.mjs), outermost first, in the order the
// runtime nests them. Holding them excludes Brain automation writers (summaries, compiles, knowledge,
// checkpoints, and every runtime transaction) while Fast writes managed files and vault data.
export const FAST_RUNTIME_LOCK_KEYS = Object.freeze(['plugin-compile', 'validated-memory', 'compiled-knowledge', 'git-checkpoint', 'runtime-transaction-coordinator']);

/** Atomic create-only directory creation (the runtime lock primitive); false when it already exists. */
export function newPackageDirectoryExclusive(directory) {
  return createDirectoryExclusive(directory);
}

function readOwnerRecord(lockPath) {
  const ownerPath = path.join(lockPath, 'owner.json');
  if (!isFile(ownerPath)) return null;
  return psParseJson(readTextLenient(fs.readFileSync(ownerPath)));
}

/**
 * Mirrors the runtime: a lock is reclaimable only when its owner process is gone, or when its owner
 * record is missing or invalid and the lock is older than 30 seconds.
 */
export function testPackageLockOwnerReclaimable(lockPath) {
  let owner = null;
  try { owner = readOwnerRecord(lockPath); } catch { owner = null; }
  // Strict property access: a parsed owner without these properties throws.
  if (owner !== null && psEq(psGet(owner, 'schemaVersion'), 1) && Number.isSafeInteger(psGet(owner, 'pid'))
    && NONCE_PATTERN.test(psString(psGet(owner, 'nonce')))) {
    return ownerProcessGone(psGet(owner, 'pid'));
  }
  let modified;
  try { modified = fs.statSync(lockPath).mtimeMs; } catch { return false; }
  return (Date.now() - modified) / 1000 > 30;
}

function writeLockOwner(lockPath, owner) {
  const pendingOwner = path.join(lockPath, `owner-${owner.nonce}.tmp`);
  fs.writeFileSync(pendingOwner, `${convertToPackageCanonicalJson(owner)}\n`, 'utf8');
  fs.renameSync(pendingOwner, path.join(lockPath, 'owner.json'));
}

function reclaimLock(lockPath) {
  const quarantine = `${lockPath}.reclaim-${process.pid}-${newGuidN().slice(0, 16)}`;
  try {
    fs.renameSync(lockPath, quarantine);
    fs.rmSync(quarantine, { recursive: true, force: true });
  } catch { /* another process won the race */ }
}

/** Seconds to wait for the runtime locks: 60, or FIRSTBRAIN_TEST_RUNTIME_LOCK_TIMEOUT (digits) in tests. */
export function getPackageRuntimeLockTimeout() {
  const value = process.env.FIRSTBRAIN_TEST_RUNTIME_LOCK_TIMEOUT;
  return typeof value === 'string' && /^[0-9]+(?=\n?$)/u.test(value) ? psInt(value) : 60;
}

/** Acquires every runtime write lock or none: on timeout the locks already taken are released. */
export function enterPackageRuntimeLocks(targetRoot, timeoutSeconds = 60) {
  const lockRoot = resolvePackageRelativePath(targetRoot, '.brain/runtime/state/locks');
  if (!isDirectory(lockRoot)) fs.mkdirSync(lockRoot, { recursive: true });
  const held = [];
  const started = Date.now();
  try {
    for (const key of FAST_RUNTIME_LOCK_KEYS) {
      const lockPath = path.join(lockRoot, `${getPackageSha256Text(key)}.lock`);
      while (true) {
        if (newPackageDirectoryExclusive(lockPath)) {
          const nonce = newGuidN();
          writeLockOwner(lockPath, { schemaVersion: 1, key, pid: process.pid, nonce, processStartedAt: processStartedUtc(), acquiredAt: dotnetUtcNow(), leaseMs: 30000 });
          held.push({ key, path: lockPath, nonce });
          break;
        }
        if (testPackageLockOwnerReclaimable(lockPath)) {
          reclaimLock(lockPath);
          continue;
        }
        if ((Date.now() - started) / 1000 >= timeoutSeconds) {
          throw fail(`Brain automation holds the runtime lock '${key}'; wait for the running summary, compile, or checkpoint to finish (or stop the harness), then retry.`);
        }
        sleepMilliseconds(200);
      }
    }
  } catch (error) {
    exitPackageRuntimeLocks(held);
    throw error;
  }
  return held;
}

export function exitPackageRuntimeLocks(held = []) {
  const items = (held ?? []).filter((item) => item !== null && item !== undefined).reverse();
  for (const item of items) {
    try {
      const owner = readOwnerRecord(item.path);
      if (psString(psGet(owner, 'nonce')) === psString(item.nonce)) fs.rmSync(item.path, { recursive: true, force: true });
    } catch { /* never block release of the remaining locks */ }
  }
}

// ---------------------------------------------------------------------------------------------
// Target lock (the Node replacement for the named DEV overlay mutex of the 0.4.x PowerShell tools)
// ---------------------------------------------------------------------------------------------

/** `<transactions>/<pathKey>/update.lock`: the one lock that every Fast or Full mutation of a target takes. */
export function getPackageTargetLockPath(transactionParent, targetRoot) {
  return path.join(transactionParent, getPackagePathKey(targetRoot), 'update.lock');
}

// A recorded start time must predate the boot by more than this margin before it counts as stale, so
// that a wall-clock correction shortly after boot can never reclaim a live owner's lock.
const BOOT_TIME_TOLERANCE_MS = 120000;

/**
 * True when a lock owner's recorded start time (an ISO 8601 string) is earlier than this boot: no
 * process from before the boot can still run, so a live pid with that record is a reused pid. Uptime
 * includes sleep and hibernation on every supported platform, so the computed boot time is never
 * later than the real one. Unparseable or missing times are never stale by this rule.
 */
export function testOwnerStartedBeforeBoot(startedAt, { now = Date.now(), uptimeSeconds = os.uptime() } = {}) {
  if (typeof startedAt !== 'string') return false;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started) || !Number.isFinite(uptimeSeconds) || uptimeSeconds <= 0) return false;
  return started < now - uptimeSeconds * 1000 - BOOT_TIME_TOLERANCE_MS;
}

function targetLockReclaimable(lockPath) {
  let owner = null;
  try { owner = readOwnerRecord(lockPath); } catch { owner = null; }
  if (isPsObject(owner) && psHas(owner, 'pid') && psHas(owner, 'nonce') && psEq(psProperty(owner, 'schemaVersion')?.value ?? null, 1)
    && Number.isSafeInteger(psGet(owner, 'pid')) && NONCE_PATTERN.test(psString(psGet(owner, 'nonce')))) {
    // Only Node writes the target lock, so a live owner pid held by another program is a reused pid
    // (seen after a terminated Apply or Finalize; added with the Node Full updater in wave 3a).
    const beacon = testOwnerBeaconAlive(psProperty(owner, 'beacon')?.value ?? null);
    if (beacon !== null) return !beacon;
    return ownerProcessGone(psGet(owner, 'pid')) || testOwnerStartedBeforeBoot(psGet(owner, 'processStartedAt'))
      || testOwnerPidReused(psGet(owner, 'pid'), nodeImageNames());
  }
  let modified;
  try { modified = fs.statSync(lockPath).mtimeMs; } catch { return false; }
  return (Date.now() - modified) / 1000 > 30;
}

/**
 * Takes the exclusive target lock without waiting (Mutex.WaitOne(0)); a lock whose owner process is
 * gone (or started before this boot), or whose owner record is missing or invalid for more than 30
 * seconds, is reclaimed. Throws `message`, followed by a line naming the lock directory, while another
 * live owner holds it. Returns the handle for exitPackageTargetLock.
 */
export function enterPackageTargetLock(transactionParent, targetRoot, message) {
  const lockPath = getPackageTargetLockPath(transactionParent, targetRoot);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (createDirectoryExclusive(lockPath)) {
      const nonce = newGuidN();
      try {
        const owner = { schemaVersion: 1, pid: process.pid, nonce, processStartedAt: processStartedUtc(), acquiredAt: dotnetUtcNow() };
        // Windows: a beacon that disappears with this process (see getOwnerBeacon).
        const beacon = getOwnerBeacon();
        if (beacon !== null) owner.beacon = beacon;
        writeLockOwner(lockPath, owner);
      } catch (error) {
        fs.rmSync(lockPath, { recursive: true, force: true });
        throw error;
      }
      return { path: lockPath, nonce };
    }
    if (attempt === 0 && targetLockReclaimable(lockPath)) { reclaimLock(lockPath); continue; }
    break;
  }
  throw fail(`${message}\nTarget lock: ${lockPath} (remove it by hand only when no Apply, Rollback, or update is running).`);
}

/** Releases the target lock when this process still owns it (matching nonce). */
export function exitPackageTargetLock(handle) {
  if (!handle) return;
  try {
    const owner = readOwnerRecord(handle.path);
    if (psString(psGet(owner, 'nonce')) === handle.nonce) fs.rmSync(handle.path, { recursive: true, force: true });
  } catch { /* nothing to release */ }
}

// ---------------------------------------------------------------------------------------------
// Source tree identity and the test gate
// ---------------------------------------------------------------------------------------------

export function getPackageGitWorkTreeRoot(root) {
  if (!exists(path.join(root, '.git'))) return '';
  if (resolveExecutable(process.platform === 'win32' ? 'git.exe' : 'git') === null) return '';
  const probe = runGit(root, ['rev-parse', '--show-toplevel'], [0, 128]);
  if (probe.exitCode !== 0) return '';
  const reported = netTrim(probe.output);
  const top = getPackageCanonicalPath(process.platform === 'win32' ? reported.replaceAll('/', '\\') : reported);
  if (!ordinalIgnoreCaseEquals(top, getPackageCanonicalPath(root))) return '';
  return top;
}

function listGitFiles(root) {
  const result = runProcess('git', ['-C', root, '-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (result.error?.code === 'ENOENT') throw fail('Git is required but git.exe is not available on PATH.');
  if (result.error) throw result.error;
  if (result.exitCode !== 0) {
    const output = [...splitOutputLines(result.stdout), ...splitOutputLines(result.stderr)].join('\n');
    throw fail(`git -c core.quotepath=off ls-files --cached --others --exclude-standard failed with exit code ${result.exitCode}: ${output}`);
  }
  return result.stdout.split('\0').filter((item) => item.length > 0);
}

function walkFiles(directory, prefix = '') {
  const files = [];
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    let kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null;
    if (entry.isSymbolicLink()) {
      try { kind = fs.statSync(full).isDirectory() ? 'directory' : 'file'; } catch { kind = null; }
    }
    if (kind === 'file') files.push(relative);
    else if (kind === 'directory') files.push(...walkFiles(full, relative));
  }
  return files;
}

/**
 * Every source file that tests or Fast read, excluding Git metadata, immutable release archives, and
 * dependency/build output. Uses Git's tracked plus non-ignored untracked set in a checkout.
 */
export function getPackageSourceTreeFiles(sourceRoot) {
  const root = getPackageCanonicalPath(sourceRoot);
  const relatives = [];
  const excluded = ['.git', 'releases', 'node_modules', 'coverage', 'dist'];
  if (!isNullOrWhiteSpace(getPackageGitWorkTreeRoot(root))) {
    for (const line of listGitFiles(root)) {
      const relative = netTrim(line);
      if (relative.length === 0) continue;
      if (psContains(excluded, relative.split('/')[0])) continue;
      if (isFile(joinRelative(root, relative))) relatives.push(relative);
    }
  } else {
    relatives.push(...walkFiles(root));
  }
  const filtered = [...new Set(relatives.filter((relative) => !psContains(excluded, relative.split('/')[0])))];
  filtered.sort();
  return filtered;
}

export function getPackageSourceTreeDigest(sourceRoot) {
  const root = getPackageCanonicalPath(sourceRoot);
  const lines = getPackageSourceTreeFiles(root).map((relative) => `${relative}\t${getPackageSha256(joinRelative(root, relative))}`);
  return getPackageSha256Text(`${lines.join('\n')}\n`);
}

export function getPackageSourceIdentity(sourceRoot) {
  const root = getPackageCanonicalPath(sourceRoot);
  let commit = '';
  let dirty = false;
  if (!isNullOrWhiteSpace(getPackageGitWorkTreeRoot(root))) {
    const head = runGit(root, ['rev-parse', '--verify', 'HEAD'], [0, 128]);
    if (head.exitCode === 0 && SOURCE_COMMIT_PATTERN_INSENSITIVE.test(netTrim(head.output))) commit = netTrim(head.output);
    const status = runGit(root, ['-c', 'core.safecrlf=false', 'status', '--porcelain']).output;
    dirty = status.split(CRLF_SPLIT).filter((line) => !isNullOrWhiteSpace(line) && !/^warning: /iu.test(line)).length > 0;
  }
  return { root, commit, dirty, treeSha256: getPackageSourceTreeDigest(root) };
}

export function formatPackageSourceCommit(commit, dirty) {
  if (isNullOrWhiteSpace(commit)) return 'unavailable';
  const short = commit.slice(0, Math.min(7, commit.length));
  if (dirty) return `${short} with uncommitted changes`;
  return short;
}

/**
 * The latest pass (read by the Fast gate) lives in <key>.json; the latest Full pass, which keeps the
 * per-file baseline that the Quick gate diffs against, lives in <key>.full.json.
 */
export function getPackageTestPassPath(sourceRoot, { fullBaseline = false } = {}) {
  assertPackageNoLegacyRootOverrides(['FIRSTBRAIN_TEST_PASS_ROOT']);
  let root = process.env.FIRSTBRAIN_TEST_PASS_ROOT;
  if (isNullOrWhiteSpace(root)) {
    const local = getLocalApplicationData();
    if (isNullOrWhiteSpace(local)) throw fail('LOCALAPPDATA is required for the test-pass record.');
    root = path.join(local, EXTERNAL_STATE_FOLDER, 'test-passes');
  }
  return path.join(getPackageCanonicalPath(root), `${getPackagePathKey(sourceRoot)}${fullBaseline ? '.full.json' : '.json'}`);
}

// Test groups of the test runner and the source paths that make the Quick gate include each optional
// group. Parse, Node, checkpoint, and Fast route (LocalUpdate) tests always run. A path matching no
// 'quick-safe' rule also selects every optional group, so an unknown kind of change is never
// under-tested. tests/node is quick-safe except the installer and updater test files (they select the
// installer group) and the shared helpers (they feed the installer and lifecycle tests too).
// scripts/lib, the other entry points, and the vault doctor stay outside the quick-safe set, so they
// select every optional group (scripts/update.mjs and scripts/lib/package-update.mjs import
// package-fast.mjs, so a change here must run the installer/updater group too).
export const PACKAGE_QUICK_SAFE_PATTERNS = Object.freeze([
  '^(README|SETUP|brain|LICENSE|AGENTS|CONTRIBUTING|SECURITY)\\.md$', '^docs/', '^\\.git(ignore|attributes)$', '^\\.github/', '^package\\.json$', '^tools/',
  '^src/', '^tests/node/(?!helpers/)(?!(?:installer|build-release|updater(?:-[^/]*)?)\\.test\\.mjs$)', '^tests/run-all\\.mjs$',
  '^scripts/local-update\\.mjs$', '^data-steps/',
  '^release/payload/(AGENTS|CLAUDE)\\.md$', '^release/payload/\\.claude/', '^release/payload/\\.kilo/',
  '^release/payload/\\.brain/runtime/[^/]+\\.mjs$', '^release/payload/\\.brain/runtime/(claude|lib|schemas)/', '^release/payload/\\.brain/runtime/README\\.md$',
  '^release/payload/\\.brain/managed/README\\.md$', '^release/payload/\\.brain/managed/scripts/brain-checkpoint\\.mjs$', '^release/payload/\\.brain/runtime/git-checkpoint\\.mjs$',
]);
export const PACKAGE_LIFECYCLE_PATTERNS = Object.freeze([
  '^scripts/(update|build-release|install)\\.mjs$', '^scripts/lib/', '^migrations/', '^data-steps/', '^release/finalize/',
  '^release/manifest\\.template\\.json$', '^release/payload/\\.brain/runtime/doctor/', '^release/payload/\\.brain/managed/scripts/brain-doctor\\.mjs$',
  '^tests/node/lifecycle(?:-[^/]*)?\\.test\\.mjs$', '^tests/node/upgrade-[^/]+\\.test\\.mjs$',
]);

/** A case-sensitive match of one of the pattern texts above (a final `$` also matches before a final newline). */
function netPatternTest(pattern, value) {
  return new RegExp(pattern.replace(/\$$/u, '(?=\\n?$)'), 'u').test(value);
}

/** Ordered relative path -> SHA-256 for every file of getPackageSourceTreeFiles (a Map). */
export function getPackageSourceTreeHashes(sourceRoot) {
  const root = getPackageCanonicalPath(sourceRoot);
  const hashes = new Map();
  for (const relative of getPackageSourceTreeFiles(root)) hashes.set(relative, getPackageSha256(joinRelative(root, relative)));
  return hashes;
}

export function getPackageTreeDigestFromHashes(hashes) {
  const lines = [...hashes.entries()].map(([relative, sha]) => `${relative}\t${sha}`);
  return getPackageSha256Text(`${lines.join('\n')}\n`);
}

/**
 * Which optional groups the Quick gate must run for this tree: files changed since the last Full pass
 * select them by path. Without a usable Full baseline every group runs. `suite` names the runner whose
 * Full baseline is read (default 'tests/run-all.mjs'); a baseline recorded by another suite is not
 * usable (fail closed).
 */
export function getPackageQuickGateSelection(sourceRoot, hashes, { quickSafePatterns = PACKAGE_QUICK_SAFE_PATTERNS, lifecyclePatterns = PACKAGE_LIFECYCLE_PATTERNS, suite = 'tests/run-all.mjs' } = {}) {
  const baselinePath = getPackageTestPassPath(sourceRoot, { fullBaseline: true });
  let baseline = null;
  if (isFile(baselinePath)) {
    try { baseline = readPackageJson(baselinePath); } catch { baseline = null; }
  }
  if (baseline === null || psNe(psGet(baseline, 'schemaVersion'), 1) || psCne(psGet(baseline, 'gate'), 'full')
    || !psHas(baseline, 'suite') || psCne(psGet(baseline, 'suite'), suite)
    || !ordinalIgnoreCaseEquals(psString(psGet(baseline, 'sourceRoot')), getPackageCanonicalPath(sourceRoot)) || !psHas(baseline, 'files')) {
    return { baseline: null, changed: [], installer: true, lifecycle: true, reason: 'no Full-gate baseline is recorded for this checkout, so every group runs' };
  }
  // Both maps compare keys case-insensitively.
  const previous = new PsOrderedDictionary();
  const files = psGet(baseline, 'files');
  for (const name of psKeys(files)) previous.set(String(name), psString(files[name]));
  const current = new PsOrderedDictionary();
  for (const [relative, sha] of hashes.entries()) current.set(relative, sha);
  const changed = [];
  for (const [relative, sha] of hashes.entries()) if (!previous.has(relative) || previous.get(relative) !== String(sha)) changed.push(String(relative));
  for (const relative of previous.keys()) if (!current.has(relative)) changed.push(String(relative));
  const unknown = changed.filter((item) => !quickSafePatterns.some((pattern) => netPatternTest(pattern, item)));
  const lifecycle = changed.filter((item) => lifecyclePatterns.some((pattern) => netPatternTest(pattern, item)));
  const installer = unknown.length > 0;
  let reason;
  if (changed.length === 0) reason = 'no file changed since the last Full pass';
  else if (installer) reason = `${unknown.length} changed path(s) outside the quick-safe set (for example ${unknown[0]})`;
  else reason = `${changed.length} changed path(s), all quick-safe`;
  return { baseline, changed, installer, lifecycle: installer || lifecycle.length > 0, reason };
}

/** [Math]::Round(value, 1) for a double (midpoints round to even). */
function roundOneDecimal(value) {
  const scaled = Number(value) * 10;
  const floor = Math.floor(scaled);
  const difference = scaled - floor;
  let rounded;
  if (difference > 0.5) rounded = floor + 1;
  else if (difference < 0.5) rounded = floor;
  else rounded = floor % 2 === 0 ? floor : floor + 1;
  return rounded / 10;
}

/**
 * Written only by the test runner after every selected group passed and the tree was unchanged.
 * `suite` names the runner (only 'tests/run-all.mjs' is accepted).
 */
export function writePackageTestPassRecord(sourceRoot, treeSha256, { durationSeconds = 0, warnings = [], gate = 'full', groups = [], hashes = null, suite = 'tests/run-all.mjs' } = {}) {
  if (!['full', 'quick', 'minimal'].includes(gate)) throw fail(`Invalid test gate '${gate}'; expected full, quick, or minimal.`);
  if (!TEST_GATE_SUITES.includes(suite)) throw fail(`Unsupported test suite: ${suite}`);
  const treeHashes = hashes ?? getPackageSourceTreeHashes(sourceRoot);
  const identity = getPackageSourceIdentity(sourceRoot);
  if (identity.treeSha256 !== treeSha256 || getPackageTreeDigestFromHashes(treeHashes) !== treeSha256) throw fail('The source tree changed while the tests ran; no pass record was written.');
  const record = {
    schemaVersion: 1,
    package: PACKAGE_NAME,
    packageVersion: PACKAGE_VERSION,
    sourceRoot: identity.root,
    sourceTreeSha256: treeSha256,
    sourceCommit: identity.commit,
    sourceDirty: Boolean(identity.dirty),
    suite,
    gate,
    groups: [...groups],
    passedUtc: dotnetUtcNow(),
    durationSeconds: roundOneDecimal(durationSeconds),
    warnings: [...warnings],
  };
  const paths = [getPackageTestPassPath(sourceRoot)];
  if (gate === 'full') {
    record.files = treeHashes;
    paths.push(getPackageTestPassPath(sourceRoot, { fullBaseline: true }));
  }
  for (const target of paths) {
    const directory = path.dirname(target);
    if (!isDirectory(directory)) fs.mkdirSync(directory, { recursive: true });
    writePackageFileAtomic(target, canonicalJsonBytes(record));
  }
  return paths[0];
}

/** The Fast test gate: a pass recorded by tests/run-all.mjs for this exact tree. */
export function getPackageTestGate(sourceRoot, treeSha256) {
  const recordPath = getPackageTestPassPath(sourceRoot);
  if (!isFile(recordPath)) {
    return { passed: false, gate: '', detail: `no tests/run-all.mjs pass is recorded for this source checkout (${recordPath}).`, record: null };
  }
  let record;
  try { record = readPackageJson(recordPath); } catch (error) {
    return { passed: false, gate: '', detail: `the test-pass record is unreadable: ${error?.message ?? String(error)}`, record: null };
  }
  if (psNe(psGet(record, 'schemaVersion'), 1) || psCne(psGet(record, 'package'), PACKAGE_NAME)
    || !TEST_GATE_SUITES.some((suite) => psCeq(psGet(record, 'suite'), suite))
    || !ordinalIgnoreCaseEquals(psString(psGet(record, 'sourceRoot')), getPackageCanonicalPath(sourceRoot))) {
    return { passed: false, gate: '', detail: 'the test-pass record belongs to another source checkout or suite.', record };
  }
  if (psString(psGet(record, 'sourceTreeSha256')) !== treeSha256) {
    return { passed: false, gate: '', detail: `the last pass (${psString(psGet(record, 'passedUtc'))}) was for a different source tree; rerun tests/run-all.mjs.`, record };
  }
  const gateName = psHas(record, 'gate') ? psString(psGet(record, 'gate')) : 'full';
  return { passed: true, gate: gateName, detail: `tests/run-all.mjs (${gateName} gate) passed for this exact source tree at ${psString(psGet(record, 'passedUtc'))}.`, record };
}

// ---------------------------------------------------------------------------------------------
// Overlay ledger
// ---------------------------------------------------------------------------------------------

function nullish(value) {
  return value === null || value === undefined;
}

export function getPackageFastDigest(files = [], dataSteps = [], schemaVersion = 2) {
  let lines;
  if (schemaVersion === 1) {
    lines = files.map((entry) => `${psString(psGet(entry, 'path'))}\t${psString(psGet(entry, 'baseSha256'))}\t${psString(psGet(entry, 'targetSha256'))}\t${psString(psGet(entry, 'targetSize'))}`);
  } else {
    lines = files.map((entry) => {
      const base = nullish(psGet(entry, 'baseSha256')) ? '-' : psString(psGet(entry, 'baseSha256'));
      const target = nullish(psGet(entry, 'targetSha256')) ? '-' : psString(psGet(entry, 'targetSha256'));
      const size = nullish(psGet(entry, 'targetSize')) ? '-' : psString(psLong(psGet(entry, 'targetSize')));
      return `file\t${psString(psGet(entry, 'path'))}\t${base}\t${target}\t${size}`;
    });
    for (const step of dataSteps) lines.push(`step\t${psString(psGet(step, 'id'))}\t${psString(psGet(step, 'specSha256'))}`);
  }
  return getPackageSha256Text(`${lines.join('\n')}\n`);
}

/** Exactly these property names (case-sensitive) on a JSON object. */
export function testPackageExactNames(value, names) {
  if (!isPsObject(value)) return false;
  const actual = psKeys(value).map(String);
  if (actual.length !== names.length) return false;
  return names.every((name) => actual.includes(name));
}

/** `-is [int] -or -is [long]` for a ConvertFrom-Json value (booleans and null excluded). */
export function testPackageJsonInteger(value) {
  const number = plain(value);
  if (nullish(number) || typeof number === 'boolean') return false;
  if (value instanceof JsonNumber) return /^-?(0|[1-9][0-9]*)$/u.test(value.raw) && Number.isSafeInteger(number);
  return typeof number === 'number' && Number.isSafeInteger(number);
}

/**
 * The raw number tokens of the ledger fields that must be JSON integers, read from the order-preserving
 * parse (JsonNumber keeps the source text): 2.0 and 1e0 are not integer tokens and are refused, while
 * the plain parse would turn both into the integer 2 or 1. Member names match case-insensitively
 * (the ledger contract of the 0.4.x Fast route).
 */
function ledgerIntegerTokens(text) {
  const member = (value, name) => {
    if (!(value instanceof Map)) return undefined;
    for (const [key, item] of value) if (ordinalIgnoreCaseEquals(key, name)) return item;
    return undefined;
  };
  let ordered;
  try { ordered = parseOrderedJson(text); } catch { ordered = null; }
  const files = member(ordered, 'files');
  const fileList = Array.isArray(files) ? files : (files === undefined || files === null ? [] : [files]);
  return {
    schemaVersion: member(ordered, 'schemaVersion'),
    layer: member(ordered, 'layer'),
    targetSizes: fileList.map((entry) => member(entry, 'targetSize')),
  };
}

/** `testPackageJsonInteger` on the plain value, also requiring an integer token in the source text. */
function ledgerInteger(value, token) {
  return testPackageJsonInteger(value) && (!(token instanceof JsonNumber) || testPackageJsonInteger(token));
}

/** Manifest records keyed case-insensitively by path (the last record wins). */
function manifestRecords(manifest) {
  const records = new PsOrderedDictionary();
  for (const record of psArray(psGet(manifest, 'files'))) records.set(psString(psGet(record, 'path')), record);
  return records;
}

/**
 * Returns null when no overlay is active. Throws on a pending or interrupted transaction and on any
 * ledger that is not hash-bound to the exact installed manifest. `allowLegacy` also accepts the
 * schema 1 ledger written by the 0.4.1 Fast route (used only by the Full updater to absorb it).
 * `packageName` is the package identity the ledger must carry: this package by default; the Full
 * updater passes the predecessor identity of its reviewed edge (kilo-brain for a 0.4.2 ledger).
 */
export function readPackageFastLedger(targetRoot, manifest, manifestSha256, { allowLegacy = false, packageName = PACKAGE_NAME } = {}) {
  if (packageName !== PACKAGE_NAME && !LEGACY_PACKAGE_NAMES.includes(packageName)) throw fail(`Unsupported DEV overlay ledger package identity: ${packageName}`);
  const pending = resolvePackageRelativePath(targetRoot, FAST_PENDING_RELATIVE);
  if (exists(pending)) throw fail('A DEV overlay transaction is pending or was interrupted; recover it with local-update.mjs --mode rollback first.');
  const ledgerPath = resolvePackageRelativePath(targetRoot, FAST_LEDGER_RELATIVE);
  if (!exists(ledgerPath)) return null;
  if (!isFile(ledgerPath)) throw fail('DEV overlay ledger is not a regular file.');
  const bytes = fs.readFileSync(ledgerPath);
  let ledger;
  let text;
  try {
    text = convertFromPackageStrictUtf8(bytes, 'DEV overlay ledger').text;
    ledger = psParseJson(text);
  } catch (error) {
    throw fail(`DEV overlay ledger is not valid JSON: ${error?.message ?? String(error)}`);
  }
  if (!isPsObject(ledger)) throw fail('DEV overlay ledger root must be an object.');
  const tokens = ledgerIntegerTokens(text);
  const records = manifestRecords(manifest);
  const schema = psProperty(ledger, 'schemaVersion');
  if (schema === null || !ledgerInteger(schema.value, tokens.schemaVersion)) throw fail('DEV overlay ledger schema version is invalid.');
  const files = [];
  const steps = [];
  let layer;
  let previousRevision;
  let source;
  let testGate;
  const schemaVersion = psInt(schema.value);
  if (schemaVersion === 1) {
    if (!allowLegacy) throw fail('A schema 1 (0.4.1) DEV overlay ledger cannot be validated by this version.');
    if (!testPackageExactNames(ledger, ['schemaVersion', 'package', 'officialVersion', 'baseManifestSha256', 'revisionSha256', 'appliedUtc', 'status', 'files'])) throw fail('Legacy DEV overlay ledger shape is invalid.');
    if (!Array.isArray(ledger.files) || ledger.files.length < 1) throw fail('Legacy DEV overlay ledger has no files.');
    let previous = '';
    for (const [fileIndex, entry] of ledger.files.entries()) {
      if (!testPackageExactNames(entry, ['path', 'baseSha256', 'targetSha256', 'targetSize'])) throw fail('Legacy DEV overlay file record shape is invalid.');
      const relative = psString(entry.path);
      if (previous >= relative) throw fail(`Legacy DEV overlay paths are not ordered: ${relative}`);
      previous = relative;
      if (!records.has(relative) || psString(psGet(records.get(relative), 'path')) !== relative
        || psString(entry.baseSha256) !== toLowerInvariant(psString(psGet(records.get(relative), 'sha256')))
        || !SHA256_PATTERN.test(psString(entry.targetSha256)) || psCeq(entry.baseSha256, entry.targetSha256)
        || !ledgerInteger(entry.targetSize, tokens.targetSizes[fileIndex]) || psLong(entry.targetSize) < 1 || !testPackageFastManagedPath(relative)) {
        throw fail(`Legacy DEV overlay record does not match the installed manifest: ${relative}`);
      }
      files.push({ path: relative, baseSha256: psString(entry.baseSha256), targetSha256: psString(entry.targetSha256), targetSize: psLong(entry.targetSize) });
    }
    if (psString(ledger.revisionSha256) !== getPackageFastDigest(ledger.files, [], 1)) throw fail('Legacy DEV overlay revision digest is invalid.');
    layer = 1;
    previousRevision = '';
    source = { commit: '', dirty: false, treeSha256: '' };
    testGate = { gate: 'unrecorded', override: 'none' };
  } else if (schemaVersion === 2) {
    if (!testPackageExactNames(ledger, ['schemaVersion', 'package', 'officialVersion', 'baseManifestSha256', 'revisionSha256', 'previousRevisionSha256', 'layer', 'appliedUtc', 'status', 'source', 'testGate', 'files', 'dataSteps'])) throw fail('DEV overlay ledger shape is invalid.');
    if (!testPackageExactNames(ledger.testGate, ['gate', 'override']) || !['full', 'quick', 'minimal', 'skipped'].includes(psString(ledger.testGate.gate))
      || !['none', 'skip-tests', 'skip-slow-tests'].includes(psString(ledger.testGate.override))) throw fail('DEV overlay test-gate record is invalid.');
    if (!ledgerInteger(ledger.layer, tokens.layer) || psInt(ledger.layer) < 1
      || (psString(ledger.previousRevisionSha256) !== '' && !SHA256_PATTERN.test(psString(ledger.previousRevisionSha256)))
      || !testPackageExactNames(ledger.source, ['commit', 'dirty', 'treeSha256']) || typeof ledger.source.commit !== 'string'
      || (psString(ledger.source.commit) !== '' && !SOURCE_COMMIT_PATTERN.test(psString(ledger.source.commit))) || typeof ledger.source.dirty !== 'boolean'
      || !SHA256_PATTERN.test(psString(ledger.source.treeSha256))) throw fail('DEV overlay ledger layer or source identity is invalid.');
    for (const name of ['files', 'dataSteps']) {
      const value = ledger[name];
      if (nullish(value) || (!Array.isArray(value) && !isPsObject(value))) throw fail(`DEV overlay ledger ${name} must be an array.`);
    }
    let previous = '';
    const seen = new Set();
    for (const [fileIndex, entry] of psArray(ledger.files).entries()) {
      if (!testPackageExactNames(entry, ['path', 'baseSha256', 'targetSha256', 'targetSize'])) throw fail('DEV overlay file record shape is invalid.');
      const relative = psString(entry.path);
      if (typeof entry.path !== 'string' || !testPackageFastManagedPath(relative) || ordinalIgnoreCaseEquals(relative, '.brain/runtime/VERSION')) throw fail(`DEV overlay path is not an overlayable managed path: ${relative}`);
      if (previous >= relative || seen.has(toLowerInvariant(relative))) throw fail(`DEV overlay paths are not strictly ordered and unique: ${relative}`);
      previous = relative;
      seen.add(toLowerInvariant(relative));
      const base = entry.baseSha256;
      const target = entry.targetSha256;
      if (records.has(relative)) {
        if (psString(psGet(records.get(relative), 'path')) !== relative || typeof base !== 'string' || base !== toLowerInvariant(psString(psGet(records.get(relative), 'sha256')))) throw fail(`DEV overlay base does not match the installed manifest: ${relative}`);
      } else if (!nullish(base)) throw fail(`DEV overlay base is recorded for a path outside the installed manifest: ${relative}`);
      if (nullish(target)) {
        if (nullish(base) || !nullish(entry.targetSize)) throw fail(`DEV overlay removal record is invalid: ${relative}`);
      } else if (typeof target !== 'string' || !SHA256_PATTERN.test(target) || psCeq(target, base) || !ledgerInteger(entry.targetSize, tokens.targetSizes[fileIndex]) || psLong(entry.targetSize) < 0) {
        throw fail(`DEV overlay target record is invalid: ${relative}`);
      }
      const size = nullish(target) ? null : psLong(entry.targetSize);
      files.push({ path: relative, baseSha256: base ?? null, targetSha256: target ?? null, targetSize: size });
    }
    const stepSeen = new Set();
    for (const step of psArray(ledger.dataSteps)) {
      if (!testPackageExactNames(step, ['id', 'specSha256']) || typeof step.id !== 'string' || !DATA_STEP_ID_PATTERN.test(step.id)
        || !SHA256_PATTERN.test(psString(step.specSha256)) || stepSeen.has(ordinalIgnoreCaseKey(step.id))) throw fail('DEV overlay data-step record is invalid.');
      stepSeen.add(ordinalIgnoreCaseKey(step.id));
      steps.push({ id: step.id, specSha256: psString(step.specSha256) });
    }
    if (files.length + steps.length < 1) throw fail('DEV overlay ledger records no change.');
    if (psString(ledger.revisionSha256) !== getPackageFastDigest(files, steps)) throw fail('DEV overlay revision digest is invalid.');
    layer = psInt(ledger.layer);
    previousRevision = psString(ledger.previousRevisionSha256);
    source = ledger.source;
    testGate = ledger.testGate;
  } else {
    throw fail(`Unsupported DEV overlay ledger schema version: ${psString(schema.value)}`);
  }
  if (psCne(psGet(ledger, 'package'), packageName) || psCne(psGet(ledger, 'officialVersion'), psString(psGet(manifest, 'version'))) || psCne(psGet(ledger, 'status'), 'active')
    || psString(psGet(ledger, 'baseManifestSha256')) !== manifestSha256) throw fail('DEV overlay ledger identity or official base manifest is invalid.');
  const appliedUtc = psGet(ledger, 'appliedUtc');
  if (typeof appliedUtc !== 'string' || !APPLIED_UTC_PATTERN.test(appliedUtc)) throw fail('DEV overlay application time is invalid.');
  return {
    schemaVersion,
    revisionSha256: psString(psGet(ledger, 'revisionSha256')),
    previousRevisionSha256: previousRevision,
    layer,
    appliedUtc,
    source,
    testGate,
    files,
    dataSteps: steps,
    sha256: getPackageSha256Bytes(bytes),
    path: ledgerPath,
  };
}

/**
 * The managed state an installation must have: the installed manifest, with overlay replacements,
 * additions, and removals applied. A null value means the path must be absent. `state` is a
 * case-insensitive ordered dictionary.
 */
export function getPackageFastExpectedState(manifest, overlay = null) {
  const state = new PsOrderedDictionary();
  for (const record of psArray(psGet(manifest, 'files'))) {
    const relative = psString(psGet(record, 'path'));
    state.set(relative, { path: relative, sha256: toLowerInvariant(psString(psGet(record, 'sha256'))), size: psLong(psGet(record, 'size')) });
  }
  const added = [];
  const removed = [];
  const replaced = [];
  if (overlay !== null && overlay !== undefined) {
    for (const entry of psArray(overlay.files)) {
      const relative = psString(psGet(entry, 'path'));
      if (nullish(psGet(entry, 'targetSha256'))) { state.set(relative, null); removed.push(relative); }
      else {
        if (nullish(psGet(entry, 'baseSha256'))) added.push(relative); else replaced.push(relative);
        state.set(relative, { path: relative, sha256: psString(psGet(entry, 'targetSha256')), size: psLong(psGet(entry, 'targetSize')) });
      }
    }
  }
  return { state, added, removed, replaced };
}

/** Every expected managed file exists with its recorded bytes and every removed path is absent. */
export function assertPackageFastExpectedFiles(targetRoot, expected) {
  for (const [key, value] of expected.state.entries()) {
    const file = resolvePackageRelativePath(targetRoot, key);
    if (value === null) {
      if (exists(file)) throw fail(`DEV overlay removed path is present: ${key}`);
      continue;
    }
    if (!isFile(file)) throw fail(`Managed file is missing: ${key}`);
    if (isReparsePoint(file)) throw fail(`Managed file is a reparse point: ${key}`);
    if (fs.statSync(file).size !== value.size || getPackageSha256(file) !== value.sha256) throw fail(`Managed file does not match the official or overlay record: ${key}`);
  }
}

export function formatPackageInstalledVersion(officialVersion, overlay = null) {
  if (overlay === null || overlay === undefined) return `${officialVersion} (official release bytes)`;
  const commit = !nullish(overlay.source) && psHas(overlay.source, 'commit')
    ? formatPackageSourceCommit(psString(psGet(overlay.source, 'commit')), psTruthy(psProperty(overlay.source, 'dirty')?.value ?? null))
    : 'unavailable';
  return `${officialVersion} + DEV overlay ${overlay.revisionSha256.slice(0, 8)} (layer ${overlay.layer}, source commit ${commit})`;
}

// ---------------------------------------------------------------------------------------------
// Data steps
// ---------------------------------------------------------------------------------------------

/** [Regex]::Escape for one character, in a form JavaScript accepts with the `u` flag. */
function escapeRegexCharacter(character) {
  if ('\\^$.|?*+()[]{}/'.includes(character)) return `\\${character}`;
  if (character === '\t') return '\\t';
  if (character === '\n') return '\\n';
  if (character === '\r') return '\\r';
  if (character === '\f') return '\\f';
  return character;
}

/** ConvertTo-PackageGlobRegex: `*` and `?` never cross '/'. Returns the pattern text. */
export function convertToPackageGlobRegex(pattern) {
  const segments = String(pattern).split('/').map((segment) => {
    let builder = '';
    for (const character of segment) {
      if (character === '*') builder += '[^/]*';
      else if (character === '?') builder += '[^/]';
      else builder += escapeRegexCharacter(character);
    }
    return builder;
  });
  return `^${segments.join('/')}$`;
}

export function testPackageGlobMatch(pattern, value) {
  return new RegExp(convertToPackageGlobRegex(pattern), 'iu').test(String(value));
}

/** Expands a segment-wildcard pattern (* and ? never cross '/') to existing regular files. */
export function getPackageVaultGlobMatches(root, pattern) {
  let current = [''];
  const segments = String(pattern).split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const last = index === segments.length - 1;
    const next = [];
    for (const prefix of current) {
      const directory = prefix === '' ? root : joinRelative(root, prefix);
      if (!isDirectory(directory)) continue;
      if (!segment.includes('*') && !segment.includes('?')) {
        const candidate = path.join(directory, segment);
        const found = last ? isFile(candidate) : isDirectory(candidate);
        if (found) next.push(prefix === '' ? segment : `${prefix}/${segment}`);
        continue;
      }
      const regex = new RegExp(convertToPackageGlobRegex(segment), 'iu');
      let children;
      try { children = fs.readdirSync(directory, { withFileTypes: true }); } catch { children = []; }
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        if (last ? !child.isFile() : !child.isDirectory()) continue;
        if (regex.test(child.name)) next.push(prefix === '' ? child.name : `${prefix}/${child.name}`);
      }
    }
    current = next;
  }
  const matched = current.filter((item) => item !== '');
  matched.sort();
  return matched;
}

function operationNames(operation) {
  return psKeys(operation).map(String);
}

export function assertPackageDataStepOperation(operation, stepId) {
  if (operation === null || operation === undefined) throw fail("Cannot bind argument to parameter 'Operation' because it is null.");
  if (!isPsObject(operation) || !psHas(operation, 'op')) throw fail(`Data step ${stepId} has an invalid operation.`);
  const get = (name) => plain(psGet(operation, name));
  switch (psString(get('op'))) {
    case 'markdown-ensure-block': {
      if (!testPackageExactNames(operation, ['op', 'glob', 'begin', 'end', 'content', 'placement'])) throw fail(`Data step ${stepId} markdown-ensure-block has missing or unsupported properties.`);
      const glob = get('glob');
      if (typeof glob !== 'string' || !testPackageDataWritablePath(glob, { pattern: true }) || !glob.toLowerCase().endsWith('.md')) throw fail(`Data step ${stepId} has an unsafe Markdown glob.`);
      for (const name of ['begin', 'end']) {
        const value = get(name);
        if (typeof value !== 'string' || isNullOrWhiteSpace(value) || value.length > 200 || /[\r\n]/u.test(value) || value !== netTrim(value)) throw fail(`Data step ${stepId} has an invalid ${name} marker.`);
      }
      if (psCeq(get('begin'), get('end'))) throw fail(`Data step ${stepId} begin and end markers must differ.`);
      const content = get('content');
      if (typeof content !== 'string' || content.length > 20000 || content.includes('\r')) throw fail(`Data step ${stepId} content must be LF-separated text of at most 20000 characters.`);
      if (psCne(get('placement'), 'end')) throw fail(`Data step ${stepId} placement must be 'end'.`);
      break;
    }
    case 'json-add-property': {
      const names = operationNames(operation);
      if (!testPackageExactNames(operation, ['op', 'path', 'pointer', 'value']) && !testPackageExactNames(operation, ['op', 'path', 'pointer', 'value', 'after'])) throw fail(`Data step ${stepId} json-add-property has missing or unsupported properties.`);
      const target = get('path');
      if (typeof target !== 'string' || !testPackageDataWritablePath(target) || !target.toLowerCase().endsWith('.json')) throw fail(`Data step ${stepId} has an unsafe JSON path.`);
      const pointer = get('pointer');
      if (!Array.isArray(pointer) || pointer.length < 1 || pointer.length > 8) throw fail(`Data step ${stepId} pointer must be an array of 1 to 8 property names.`);
      for (const segment of pointer) {
        if (typeof segment !== 'string' || isNullOrWhiteSpace(segment) || segment.length > 128) throw fail(`Data step ${stepId} pointer contains an invalid property name.`);
      }
      if (names.includes('after') && (typeof get('after') !== 'string' || isNullOrWhiteSpace(get('after')))) throw fail(`Data step ${stepId} after must name an existing sibling property.`);
      break;
    }
    case 'memory-recent-sessions':
      if (!testPackageExactNames(operation, ['op'])) throw fail(`Data step ${stepId} memory-recent-sessions takes no properties.`);
      break;
    case 'knowledge-duplicate-sections':
      if (!testPackageExactNames(operation, ['op'])) throw fail(`Data step ${stepId} knowledge-duplicate-sections takes no properties.`);
      break;
    case IDENTITY_OPERATION:
      if (!testPackageExactNames(operation, ['op'])) throw fail(`Data step ${stepId} ${IDENTITY_OPERATION} takes no properties.`);
      break;
    default:
      throw fail(`Data step ${stepId} uses an unsupported operation: ${psString(get('op'))}`);
  }
}

/** The write targets an operation must declare in its step's writes. */
export function getPackageDataStepTargets(operation) {
  switch (psString(plain(psGet(operation, 'op')))) {
    case 'markdown-ensure-block': return [psString(psGet(operation, 'glob'))];
    case 'memory-recent-sessions': return [FAST_RECENT_SESSIONS_PATH, FAST_RETIRED_CONTINUITY_PATH];
    case 'knowledge-duplicate-sections': return [FAST_KNOWLEDGE_CONCEPTS_GLOB];
    case IDENTITY_OPERATION: return [...IDENTITY_WRITES];
    default: return [psString(plain(psGet(operation, 'path')))];
  }
}

/**
 * The retired memory/last-session.md is deleted only while it still carries the package's complete
 * generated-continuity block; any other copy is left in place and reported.
 */
export function testPackageRetirableContinuity(bytes) {
  let text;
  try { text = convertFromPackageStrictUtf8(bytes, FAST_RETIRED_CONTINUITY_PATH).text; } catch { return false; }
  const lines = text.split(CRLF_SPLIT).map((line) => netTrimEnd(line));
  // Either marker family: the retired file was generated before the rename (kilo-brain) or after it.
  for (const [startMarker, endMarker] of [[FAST_CONTINUITY_START, FAST_CONTINUITY_END], [FAST_LEGACY_CONTINUITY_START, FAST_LEGACY_CONTINUITY_END]]) {
    const start = lines.indexOf(startMarker);
    const end = lines.indexOf(endMarker);
    if (start >= 0 && end > start) return true;
  }
  return false;
}

function runRenderer(renderer, targetRoot) {
  const result = spawnSync(process.execPath, [renderer, targetRoot], { windowsHide: true, maxBuffer: 1024 * 1024 * 1024 });
  if (result.error && result.error.code !== 'ENOBUFS') throw result.error;
  const stdout = result.stdout ? result.stdout.toString('utf8') : '';
  const stderr = result.stderr ? result.stderr.toString('utf8') : '';
  return { code: result.status ?? 1, stdoutLines: splitOutputLines(stdout), detail: netTrim(splitOutputLines(stderr).join(' ')) };
}

function fromBase64(text) {
  if (text.length % 4 === 1) throw fail('Invalid length for a Base-64 char array or string.');
  return Buffer.from(text, 'base64');
}

/**
 * Bytes of memory/recent-sessions.md rendered by this package's runtime
 * (scripts/lib/recent-sessions-step.mjs) from the target's current daily files. The renderer only
 * reads the target.
 */
export function invokePackageRecentSessionsRenderer(targetRoot, sourceRoot, stepId) {
  const renderer = path.join(sourceRoot, 'scripts', 'lib', 'recent-sessions-step.mjs');
  if (!isFile(renderer)) throw fail(`Data step ${stepId} renderer is missing: scripts/lib/recent-sessions-step.mjs`);
  const { code, stdoutLines, detail } = runRenderer(renderer, targetRoot);
  const text = netTrim(stdoutLines.join(''));
  if (code !== 0 || !BASE64_PATTERN.test(text)) throw fail(`Data step ${stepId} could not render memory/recent-sessions.md (exit ${code}): ${detail}`);
  return fromBase64(text);
}

/**
 * Compiled notes of knowledge/concepts/ whose duplicated runtime title heading or source-digest
 * section this package's runtime removes (scripts/lib/knowledge-duplicates-step.mjs), as path,
 * current SHA-256, and target bytes. The renderer only reads the target and lists only notes that
 * pass inspectCompiledKnowledge.
 */
export function invokePackageKnowledgeDuplicatesRenderer(targetRoot, sourceRoot, stepId) {
  const renderer = path.join(sourceRoot, 'scripts', 'lib', 'knowledge-duplicates-step.mjs');
  if (!isFile(renderer)) throw fail(`Data step ${stepId} renderer is missing: scripts/lib/knowledge-duplicates-step.mjs`);
  const { code, stdoutLines: lines, detail } = runRenderer(renderer, targetRoot);
  if (code !== 0 || lines.length < 1 || !FAST_KNOWLEDGE_RENDERER_HEADERS.includes(lines[0])) throw fail(`Data step ${stepId} could not inspect compiled knowledge (exit ${code}): ${detail}`);
  const entries = [];
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '') continue;
    const parts = lines[index].split('\t');
    if (parts.length !== 3 || !KNOWLEDGE_CONCEPT_PATTERN.test(parts[0]) || !SHA256_PATTERN.test(parts[1]) || !BASE64_PATTERN.test(parts[2])) {
      throw fail(`Data step ${stepId} renderer output is malformed.`);
    }
    entries.push({ path: parts[0], sha256: parts[1], bytes: fromBase64(parts[2]) });
  }
  return entries;
}

/**
 * Reads data-steps/index.json and each data-steps/<id>/step.json in declared order. Step specifications
 * are parsed order-preserving (objects are Maps, numbers keep their token text), so json-add-property
 * values are written byte-identically to the 0.4.x Fast route (their SHA-256 values are recorded).
 */
export function getPackageDataStepCatalog(sourceRoot) {
  const directory = path.join(sourceRoot, 'data-steps');
  const indexPath = path.join(directory, 'index.json');
  if (!isFile(indexPath)) return [];
  const index = readPackageJson(indexPath);
  if (!testPackageExactNames(index, ['$schema', 'schemaVersion', 'package', 'steps']) && !testPackageExactNames(index, ['schemaVersion', 'package', 'steps'])) throw fail('data-steps/index.json shape is invalid.');
  const stepsValue = psGet(index, 'steps');
  if (psNe(psGet(index, 'schemaVersion'), 1) || psCne(psGet(index, 'package'), PACKAGE_NAME) || (stepsValue !== null && !Array.isArray(stepsValue) && typeof stepsValue !== 'string')) throw fail('data-steps/index.json identity is invalid.');
  const catalog = [];
  const seen = new Set();
  for (const id of psArray(stepsValue)) {
    if (typeof id !== 'string' || !DATA_STEP_ID_PATTERN.test(id) || seen.has(ordinalIgnoreCaseKey(id)) || id === 'template') throw fail(`data-steps/index.json lists an invalid or duplicate step id: ${psString(id)}`);
    seen.add(ordinalIgnoreCaseKey(id));
    const specPath = path.join(directory, id, 'step.json');
    if (!isFile(specPath)) throw fail(`Data step specification is missing: data-steps/${id}/step.json`);
    const bytes = fs.readFileSync(specPath);
    let spec;
    try { spec = parseOrderedJson(convertFromPackageStrictUtf8(bytes, `data-steps/${id}/step.json`).text); } catch (error) {
      throw fail(`Data step ${id} is not valid JSON: ${error?.message ?? String(error)}`);
    }
    if (spec === null) throw fail("The property 'Properties' cannot be found on this object. Verify that the property exists.");
    const names = isPsObject(spec) ? psKeys(spec).map(String).filter((name) => name !== '$schema') : ['Length'];
    const required = ['schemaVersion', 'package', 'id', 'description', 'writes', 'operations'];
    if (names.length !== required.length || required.some((name) => !names.includes(name))) throw fail(`Data step ${id} has missing or unsupported properties.`);
    const field = (name) => plain(spec.get(name));
    // Only the frozen pre-rename steps keep their recorded kilo-brain identity (their spec bytes never change).
    const stepPackage = LEGACY_PACKAGE_DATA_STEP_IDS.includes(id) ? LEGACY_PACKAGE_NAMES[0] : PACKAGE_NAME;
    if (psNe(field('schemaVersion'), 1) || psCne(field('package'), stepPackage) || psCne(field('id'), id) || typeof field('description') !== 'string' || isNullOrWhiteSpace(field('description'))) throw fail(`Data step ${id} identity is invalid.`);
    const writesValue = field('writes');
    if (!Array.isArray(writesValue) && typeof writesValue !== 'string') throw fail(`Data step ${id} writes must be an array.`);
    const writes = psArray(writesValue).map((item) => psString(plain(item)));
    if (writes.length < 1) throw fail(`Data step ${id} must declare at least one write path or glob.`);
    const operations = psArray(field('operations'));
    const runs = (op) => operations.some((operation) => isPsObject(operation) && psHas(operation, 'op') && psString(plain(psGet(operation, 'op'))) === op);
    // The fixed continuity paths are writable only by a step that runs memory-recent-sessions;
    // compiled knowledge notes only by a step that runs knowledge-duplicate-sections; the generated
    // marker files only by a step that runs identity-markers.
    const continuity = runs('memory-recent-sessions');
    const knowledge = runs('knowledge-duplicate-sections');
    const identity = runs(IDENTITY_OPERATION);
    for (const write of writes) {
      if (!testPackageDataWritablePath(write, { pattern: true, continuity, knowledge, identity })) throw fail(`Data step ${id} declares a forbidden or unsafe write path: ${write}`);
    }
    if (operations.length < 1) throw fail(`Data step ${id} declares no operations.`);
    for (const operation of operations) {
      assertPackageDataStepOperation(operation, id);
      for (const target of getPackageDataStepTargets(operation)) {
        if (!writes.includes(target)) throw fail(`Data step ${id} operation target is not declared in writes: ${target}`);
      }
    }
    catalog.push({ id, specSha256: getPackageSha256Bytes(bytes), spec, writes, operations, sourceRoot });
  }
  return catalog;
}

function withBom(body, bom) {
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

export function invokePackageMarkdownEnsureBlock(bytes, operation, name) {
  const decoded = convertFromPackageStrictUtf8(bytes, name);
  const { text } = decoded;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(CRLF_SPLIT).map((line) => netTrimEnd(line));
  const begin = psString(psGet(operation, 'begin'));
  const end = psString(psGet(operation, 'end'));
  const hasBegin = lines.includes(begin);
  const hasEnd = lines.includes(end);
  if (hasBegin && hasEnd) return bytes;
  if (hasBegin || hasEnd) throw fail(`Data step markers are unbalanced in ${name}; resolve the file manually.`);
  const content = psString(psGet(operation, 'content'));
  const contentLines = content === '' ? [] : content.replace(/\n+$/u, '').split('\n');
  const block = [begin, ...contentLines, end].join(newline);
  let output = text;
  if (output.length > 0 && !output.endsWith('\n')) output += newline;
  if (output.length > 0) output += newline;
  output += block + newline;
  return withBom(utf8Bytes(output), decoded.bom);
}

function exactProperty(map, name) {
  for (const key of map.keys()) if (ordinalIgnoreCaseEquals(key, name)) return { name: key, value: map.get(key) };
  return null;
}

export function invokePackageJsonAddProperty(bytes, operation, name) {
  const decoded = convertFromPackageStrictUtf8(bytes, name);
  const newline = decoded.text.includes('\r\n') ? '\r\n' : '\n';
  let root;
  try { root = parseOrderedJson(decoded.text); } catch (error) { throw fail(`${name} is not valid JSON: ${error?.message ?? String(error)}`); }
  if (!(root instanceof Map)) throw fail(`${name} root must be a JSON object.`);
  const pointer = psArray(psGet(operation, 'pointer')).map((segment) => psString(plain(segment)));
  let parent = null;
  let node = root;
  for (let index = 0; index < pointer.length - 1; index += 1) {
    const property = exactProperty(node, pointer[index]);
    if (property === null || property.name !== pointer[index] || !(property.value instanceof Map)) throw fail(`${name} lacks the object ${pointer.slice(0, index + 1).join('.')} required by the data step.`);
    parent = node;
    node = property.value;
  }
  const leaf = pointer[pointer.length - 1];
  if (exactProperty(node, leaf) !== null) return bytes;
  const after = psHas(operation, 'after') ? psString(psGet(operation, 'after')) : '';
  const value = psGet(operation, 'value');
  const rebuilt = new Map();
  let inserted = false;
  for (const [key, item] of node.entries()) {
    rebuilt.set(key, item);
    if (after !== '' && key === after) { rebuilt.set(leaf, value); inserted = true; }
  }
  if (after !== '' && !inserted) throw fail(`${name} lacks the sibling property '${after}' named by the data step.`);
  if (!inserted) rebuilt.set(leaf, value);
  if (pointer.length === 1) root = rebuilt;
  else parent.set(pointer[pointer.length - 2], rebuilt);
  const text = `${convertToPackageCanonicalJson(root)}\n`.replaceAll('\n', newline);
  return withBom(utf8Bytes(text), decoded.bom);
}

function newDataFile(relative, original) {
  return { path: relative, original, current: original, steps: [] };
}

/**
 * memory-recent-sessions: creates memory/recent-sessions.md from the daily files when it is absent and
 * deletes the retired memory/last-session.md while it carries the generated-continuity block. Both
 * are no-ops once done, so the operation is idempotent. File entries use null bytes for an absent
 * file. Creating or deleting files needs `allowCreateDelete` (the Fast route); elsewhere a pending
 * change fails closed.
 */
export function invokePackageContinuityStep(targetRoot, step, files, changed, notes, { excludePaths = [], allowCreateDelete = false } = {}) {
  for (const relative of [FAST_RECENT_SESSIONS_PATH, FAST_RETIRED_CONTINUITY_PATH]) {
    if (psContains(excludePaths, relative) || files.has(relative)) continue;
    const absolute = resolvePackageRelativePath(targetRoot, relative);
    let original = null;
    if (isFile(absolute)) original = fs.readFileSync(absolute);
    else if (exists(absolute)) throw fail(`Data step ${step.id} target is not a regular file: ${relative}`);
    files.set(relative, newDataFile(relative, original));
  }
  const pending = [];
  if (files.has(FAST_RECENT_SESSIONS_PATH) && files.get(FAST_RECENT_SESSIONS_PATH).current === null) {
    files.get(FAST_RECENT_SESSIONS_PATH).current = invokePackageRecentSessionsRenderer(targetRoot, psString(step.sourceRoot), psString(step.id));
    pending.push(FAST_RECENT_SESSIONS_PATH);
  }
  if (files.has(FAST_RETIRED_CONTINUITY_PATH) && files.get(FAST_RETIRED_CONTINUITY_PATH).current !== null) {
    if (testPackageRetirableContinuity(files.get(FAST_RETIRED_CONTINUITY_PATH).current)) {
      files.get(FAST_RETIRED_CONTINUITY_PATH).current = null;
      pending.push(FAST_RETIRED_CONTINUITY_PATH);
    } else {
      notes.push(`${FAST_RETIRED_CONTINUITY_PATH} has no generated-continuity block, so it is kept; move any notes of your own and delete it by hand.`);
    }
  }
  if (pending.length > 0 && !allowCreateDelete) {
    throw fail(`Data step ${step.id} would create or delete ${pending.join(', ')}, which only the Fast route (local-update.mjs) supports.`);
  }
  for (const relative of pending) {
    if (!files.get(relative).steps.includes(step.id)) files.get(relative).steps.push(step.id);
    if (!changed.includes(relative)) changed.push(relative);
  }
}

/**
 * knowledge-duplicate-sections: removes the title heading that compiled knowledge notes repeat right
 * after the runtime heading and a model-written source-digest section directly before the runtime
 * provenance footer, with the bytes this package's runtime renders. It only changes existing notes,
 * never touches a note the runtime cannot parse, and is a no-op once no note carries a duplicate.
 */
export function invokePackageKnowledgeDuplicatesStep(targetRoot, step, files, changed, { excludePaths = [] } = {}) {
  const matched = getPackageVaultGlobMatches(targetRoot, FAST_KNOWLEDGE_CONCEPTS_GLOB).filter((item) => KNOWLEDGE_CONCEPT_PATTERN.test(item));
  if (matched.length === 0) return;
  for (const entry of invokePackageKnowledgeDuplicatesRenderer(targetRoot, psString(step.sourceRoot), psString(step.id))) {
    const relative = entry.path;
    if (!matched.includes(relative)) throw fail(`Data step ${step.id} renderer named an unexpected path: ${relative}`);
    if (!step.writes.some((write) => testPackageGlobMatch(write, relative))) throw fail(`Data step ${step.id} matched a path outside its declared writes: ${relative}`);
    if (psContains(excludePaths, relative)) continue;
    if (!files.has(relative)) {
      const original = fs.readFileSync(resolvePackageRelativePath(targetRoot, relative));
      files.set(relative, newDataFile(relative, original));
    }
    const file = files.get(relative);
    if (file.current === null || getPackageSha256Bytes(file.current) !== entry.sha256) throw fail(`Data step ${step.id}: ${relative} changed while it was evaluated; run it again.`);
    file.current = entry.bytes;
    if (!file.steps.includes(step.id)) file.steps.push(step.id);
    if (!changed.includes(relative)) changed.push(relative);
  }
}

// ---------------------------------------------------------------------------------------------
// Identity markers (the identity-markers operation of the 1.0.0 rename)
// ---------------------------------------------------------------------------------------------

const IDENTITY_DAILY_PATH = /^memory\/daily\/[^/]+\.md$/iu;
const IDENTITY_PEOPLE_PATH = /^people\/[^/]+\.md$/iu;
// One rule per file kind: a whole line (terminator and one trailing CR excluded) of either family.
// `offset` is the byte offset of the 10-byte family token in the line; group 1 is the family and
// group 2 the edge.
const IDENTITY_LINE_RULES = Object.freeze({
  daily: Object.freeze({ block: 'summary-entry', offset: 5, pattern: /^<!-- (kilo-brain|firstbrain):summary-entry:(begin|end) eventId=[a-z0-9:._-]{1,256} sourceDigest=[a-f0-9]{64} -->$/u }),
  continuity: Object.freeze({ block: 'generated-continuity', offset: 5, pattern: /^<!-- (kilo-brain|firstbrain):generated-continuity:(start|end) -->$/u }),
  person: Object.freeze({ block: 'generated-person', offset: 5, pattern: /^<!-- (kilo-brain|firstbrain):generated-person:(start|end) -->$/u }),
  'people-index': Object.freeze({ block: 'generated-people-index', offset: 5, pattern: /^<!-- (kilo-brain|firstbrain):generated-people-index:(start|end) -->$/u }),
  gitignore: Object.freeze({ block: 'workspace-independent', offset: 2, pattern: /^# (kilo-brain|firstbrain):workspace-independent:(start|end)$/u }),
});
// The seeded .gitignore comment (rule G2, the only non-marker text the step rewrites): exact line,
// rewritten only when it occurs exactly once.
const IDENTITY_SEEDED_COMMENT = Object.freeze({ [LEGACY_IDENTITY_PREFIX]: '# Kilo Brain local runtime state', [IDENTITY_PREFIX]: '# FirstBrain local runtime state' });
const IDENTITY_SEEDED_TOKEN = Object.freeze({ [LEGACY_IDENTITY_PREFIX]: 'Kilo Brain', [IDENTITY_PREFIX]: 'FirstBrain' });
// The UTF-8 bytes of both legacy tokens: a target holding neither can match no rule.
const IDENTITY_LEGACY_TOKENS = Object.freeze([LEGACY_IDENTITY_PREFIX, IDENTITY_SEEDED_TOKEN[LEGACY_IDENTITY_PREFIX]]);

/**
 * True for a line (terminator, one trailing CR, and a leading BOM excluded) that the runtime would read
 * as a legacy (kilo-brain) marker of the file kind, or that starts like one, without being an exact
 * marker line: such a line refuses the step. Prose and headings that only mention the family token do
 * not. This is the same rule as isLegacyMarkerShaped in the runtime module
 * release/payload/.brain/runtime/lib/identity.mjs, which the renderer applies; a shared vector test
 * (tests/node/identity-markers-step.test.mjs) keeps the two byte-identical.
 */
function testIdentityLegacyMarkerShaped(kind, line) {
  const trimmed = line.trim();
  const legacy = LEGACY_IDENTITY_PREFIX;
  if (kind === 'gitignore') {
    return trimmed.startsWith(`# ${legacy}:`) || trimmed.startsWith(`#${legacy}:`) || line.includes(`${legacy}:workspace-independent:`);
  }
  if (trimmed.startsWith(`<!-- ${legacy}:`) || trimmed.startsWith(`<!--${legacy}:`)) return true;
  if (kind === 'daily') return line.includes(`<!-- ${legacy}:summary-entry:`);
  if (kind === 'continuity') return line.includes(`<!-- ${legacy}:generated-continuity:`);
  // The runtime recognizes person and people-index markers by their bare family token.
  return line.includes(`${legacy}:generated-person:`) || line.includes(`${legacy}:generated-people-index:`);
}

/**
 * The block structure of a person note or of people/_index.md after the rename: no marker of the
 * other block kind, every line that carries the kind's family token is an exact marker line, and the
 * block is absent (0+0) or one start before one end of the same family (1+1). Returns problems.
 */
function getIdentityPeopleStructureProblems(kind, buffer) {
  const own = kind === 'people-index' ? 'generated-people-index' : 'generated-person';
  const foreign = kind === 'people-index' ? 'generated-person' : 'generated-people-index';
  const problems = [];
  const lines = identityLines(buffer).map((line) => convertFromLatin1Line(line.text));
  if (lines.some((line) => line.includes(`${IDENTITY_PREFIX}:${foreign}:`) || line.includes(`${LEGACY_IDENTITY_PREFIX}:${foreign}:`))) {
    problems.push('the file contains a marker of another generated block');
  }
  const starts = [];
  const ends = [];
  let tokens = 0;
  lines.forEach((line, index) => {
    if (line.includes(`${IDENTITY_PREFIX}:${own}:`) || line.includes(`${LEGACY_IDENTITY_PREFIX}:${own}:`)) tokens += 1;
    for (const family of [IDENTITY_PREFIX, LEGACY_IDENTITY_PREFIX]) {
      if (line === `<!-- ${family}:${own}:start -->`) starts.push({ index, family });
      if (line === `<!-- ${family}:${own}:end -->`) ends.push({ index, family });
    }
  });
  if (tokens !== starts.length + ends.length) problems.push('a generated-block marker is not an exact whole line');
  const counts = `${starts.length}+${ends.length}`;
  if (counts !== '0+0' && counts !== '1+1') problems.push(`the generated block has ${starts.length} start and ${ends.length} end markers`);
  else if (counts === '1+1' && (starts[0].index > ends[0].index || starts[0].family !== ends[0].family)) problems.push('the generated block markers are reordered or mix families');
  return problems;
}

/**
 * The identity-markers kind of a vault path (daily, continuity, person, people-index, gitignore,
 * ledger), or null. Fixed names compare case-insensitively, like the data-step globs and the runtime
 * module's identityRuleOf.
 */
export function getPackageIdentityFileKind(relative) {
  const text = psString(relative);
  const lower = text.toLowerCase();
  if (lower === '.gitignore') return 'gitignore';
  if (lower === 'memory/processed-daily.json') return 'ledger';
  if (lower === FAST_RECENT_SESSIONS_PATH || lower === 'memory/threads.md') return 'continuity';
  if (lower === 'people/_index.md') return 'people-index';
  if (IDENTITY_PEOPLE_PATH.test(text) && identityNameSafe(text)) return 'person';
  if (IDENTITY_DAILY_PATH.test(text) && identityNameSafe(text)) return 'daily';
  return null;
}

/**
 * Vault note names may hold any character the file system allows (people notes often carry
 * non-ASCII names); control characters, reserved Windows characters, a glob wildcard, and leading or
 * trailing spaces or dots are refused.
 */
function identityNameSafe(relative) {
  const name = relative.split('/').at(-1);
  return name.length <= 255 && !/[\u0000-\u001f\\:*?"<>|]/u.test(name) && name === name.trim() && !name.startsWith('.');
}

/** The existing regular files the identity-markers operation reads, in glob order (links are skipped). */
export function getPackageIdentityTargets(targetRoot) {
  const targets = [];
  for (const write of IDENTITY_WRITES) {
    for (const relative of getPackageVaultGlobMatches(targetRoot, write)) {
      if (getPackageIdentityFileKind(relative) !== null && !targets.includes(relative)) targets.push(relative);
    }
  }
  return targets;
}

/** Lines of a buffer: `{ start, end, text }` per line, `text` without the terminator, one trailing CR, or a leading BOM. */
function identityLines(buffer) {
  const lines = [];
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  let start = bom;
  while (start <= buffer.length) {
    let newline = buffer.indexOf(0x0a, start);
    if (newline < 0) newline = buffer.length;
    let end = newline;
    if (end > start && buffer[end - 1] === 0x0d) end -= 1;
    // latin1 keeps one character per byte; every rule is ASCII, so a UTF-8 sequence never matches one.
    lines.push({ start, end, text: buffer.toString('latin1', start, end) });
    if (newline >= buffer.length) break;
    start = newline + 1;
  }
  return lines;
}

/**
 * Renames the generated identity markers of one identity-markers target between the two families,
 * changing only the 10-byte family tokens (`kilo-brain` <-> `firstbrain`, and for the seeded
 * .gitignore comment legacy display name <-> `FirstBrain`), so the size and every other byte stay unchanged.
 * Forward (default) renames kilo-brain to firstbrain; `inverse` renames back (the Full rollback of a
 * file edited after Apply). `seededComment: false` leaves the .gitignore comment (rule G2) alone.
 * `refusals` lists, for a forward run, the reasons the step must not run on this file: a line that
 * carries a legacy marker prefix but is not an exact marker of this file kind, a marker pair that mixes
 * the families, non-UTF-8 bytes in a file that mentions kilo-brain, or a ledger whose legacy identity
 * is not exactly its top-level $schema. Returns `{ bytes, changed, refusals }`.
 */
export function convertPackageIdentityMarkers(relative, bytes, { inverse = false, seededComment = true } = {}) {
  const kind = getPackageIdentityFileKind(relative);
  if (kind === null) throw fail(`Not an identity-markers target: ${psString(relative)}`);
  const source = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const from = inverse ? IDENTITY_PREFIX : LEGACY_IDENTITY_PREFIX;
  const to = inverse ? LEGACY_IDENTITY_PREFIX : IDENTITY_PREFIX;
  const refusals = [];
  const output = Buffer.from(source);
  const mentionsLegacy = IDENTITY_LEGACY_TOKENS.some((token) => source.includes(token, 0, 'latin1'));
  if (!inverse && mentionsLegacy) {
    try { convertFromPackageStrictUtf8(source, relative); } catch { refusals.push('the file is not strict UTF-8'); }
  }
  if (kind === 'ledger') {
    const fromToken = `"${from}://processed-daily/v1"`;
    const first = source.indexOf(fromToken, 0, 'latin1');
    if (first >= 0) {
      const second = source.indexOf(fromToken, first + 1, 'latin1');
      let schema = null;
      try {
        const parsed = psParseJson(convertFromPackageStrictUtf8(source, relative).text);
        const property = isPsObject(parsed) ? Object.keys(parsed).find((key) => key === '$schema') : undefined;
        schema = property === undefined ? null : parsed[property];
      } catch { schema = null; }
      if (second >= 0 || schema !== `${from}://processed-daily/v1`) {
        if (!inverse) refusals.push(`the ${from} ledger identity must occur exactly once, as the top-level $schema`);
      } else {
        output.write(to, first + 1, 'latin1');
      }
    }
    return { bytes: output, changed: !output.equals(source), refusals };
  }
  const rule = IDENTITY_LINE_RULES[kind];
  const lines = identityLines(source);
  const open = new Map();
  const seeded = [];
  for (const line of lines) {
    const match = rule.pattern.exec(line.text);
    if (match !== null) {
      const [, family, edge] = match;
      if (edge === 'begin' || edge === 'start') open.set(rule.block, family);
      else {
        const opened = open.get(rule.block);
        if (opened !== undefined && opened !== family && !inverse) refusals.push(`a ${rule.block} marker pair mixes the ${opened} and ${family} families`);
        open.delete(rule.block);
      }
      if (family === from) output.write(to, line.start + rule.offset, 'latin1');
      continue;
    }
    if (!inverse && testIdentityLegacyMarkerShaped(kind, convertFromLatin1Line(line.text))) {
      refusals.push(`a line carries a ${LEGACY_IDENTITY_PREFIX} marker prefix but is not an exact ${rule.block} marker: ${JSON.stringify(convertFromLatin1Line(line.text).slice(0, 120))}`);
    }
    if (kind === 'gitignore' && line.text === IDENTITY_SEEDED_COMMENT[from]) seeded.push(line);
  }
  if (seededComment && seeded.length === 1) output.write(IDENTITY_SEEDED_TOKEN[to], seeded[0].start + 2, 'latin1');
  const changed = !output.equals(source);
  // A renamed person note or people index must keep one well-formed block (or none).
  if (!inverse && changed && refusals.length === 0 && (kind === 'person' || kind === 'people-index')) {
    for (const problem of getIdentityPeopleStructureProblems(kind, output)) refusals.push(problem);
  }
  return { bytes: output, changed, refusals };
}

function convertFromLatin1Line(text) {
  return Buffer.from(text, 'latin1').toString('utf8');
}

/**
 * The identity-markers targets that still hold a legacy (kilo-brain) marker line or ledger identity;
 * the seeded .gitignore comment does not count. The Full updater's Verify requires none.
 */
export function getPackageIdentityLegacyMarkerFiles(targetRoot) {
  const found = [];
  for (const relative of getPackageIdentityTargets(targetRoot)) {
    const bytes = fs.readFileSync(resolvePackageRelativePath(targetRoot, relative));
    if (convertPackageIdentityMarkers(relative, bytes, { seededComment: false }).changed) found.push(relative);
  }
  return found;
}

/**
 * The renamed bytes this package's runtime renders (scripts/lib/identity-markers-step.mjs, protocol
 * `firstbrain identity-markers v1`: one `path<TAB>priorSha256<TAB>base64` line per changed file). The
 * renderer only reads the target.
 */
export function invokePackageIdentityMarkersRenderer(targetRoot, sourceRoot, stepId) {
  const renderer = path.join(sourceRoot, 'scripts', 'lib', 'identity-markers-step.mjs');
  if (!isFile(renderer)) throw fail(`Data step ${stepId} renderer is missing: scripts/lib/identity-markers-step.mjs`);
  const { code, stdoutLines: lines, detail } = runRenderer(renderer, targetRoot);
  if (code !== 0 || lines.length < 1 || lines[0] !== IDENTITY_RENDERER_HEADER) throw fail(`Data step ${stepId} could not rename the identity markers (exit ${code}): ${detail}`);
  const entries = [];
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '') continue;
    const parts = lines[index].split('\t');
    if (parts.length !== 3 || getPackageIdentityFileKind(parts[0]) === null || !SHA256_PATTERN.test(parts[1]) || !BASE64_PATTERN.test(parts[2])) {
      throw fail(`Data step ${stepId} renderer output is malformed.`);
    }
    entries.push({ path: parts[0], sha256: parts[1], bytes: fromBase64(parts[2]) });
  }
  return entries;
}

/**
 * identity-markers: renames every generated kilo-brain marker line of the six declared targets (daily
 * summary entries, continuity, person and people-index blocks, the .gitignore workspace block), the
 * seeded .gitignore comment, and the processed-daily ledger identity to firstbrain, with the bytes this
 * package's runtime renders. The engine checks every candidate independently: it must be exactly the
 * token rename of convertPackageIdentityMarkers (the seeded comment may stay), and every target with a
 * legacy marker must be listed. Any refusal fails the whole step and names every offending file. A
 * file an earlier step of the same evaluation produced is renamed by the engine alone. Idempotent:
 * once no legacy marker is left the operation is a no-op and runs no renderer.
 */
export function invokePackageIdentityMarkersStep(targetRoot, step, files, changed, { excludePaths = [] } = {}) {
  const refusals = [];
  const expected = new PsOrderedDictionary();
  for (const relative of getPackageIdentityTargets(targetRoot)) {
    if (!testPackageDataWritablePath(relative, { identity: true })) throw fail(`Data step ${step.id} matched a forbidden path: ${relative}`);
    if (!step.writes.some((write) => testPackageGlobMatch(write, relative))) throw fail(`Data step ${step.id} matched a path outside its declared writes: ${relative}`);
    const disk = fs.readFileSync(resolvePackageRelativePath(targetRoot, relative));
    const entry = files.has(relative) ? files.get(relative) : null;
    const current = entry === null ? disk : entry.current;
    if (current === null) continue;
    const full = convertPackageIdentityMarkers(relative, current);
    for (const refusal of full.refusals) refusals.push(`${relative}: ${refusal}`);
    const markersOnly = convertPackageIdentityMarkers(relative, current, { seededComment: false });
    expected.set(relative, { current, full: full.bytes, markersOnly: markersOnly.bytes, fromDisk: current.equals(disk) });
  }
  // Files an earlier step creates in this evaluation exist only in memory.
  for (const entry of files.values()) {
    if (entry.original !== null || entry.current === null || expected.has(entry.path) || getPackageIdentityFileKind(entry.path) === null) continue;
    if (!step.writes.some((write) => testPackageGlobMatch(write, entry.path))) continue;
    const full = convertPackageIdentityMarkers(entry.path, entry.current);
    for (const refusal of full.refusals) refusals.push(`${entry.path}: ${refusal}`);
    const markersOnly = convertPackageIdentityMarkers(entry.path, entry.current, { seededComment: false });
    expected.set(entry.path, { current: entry.current, full: full.bytes, markersOnly: markersOnly.bytes, fromDisk: false });
  }
  if (refusals.length > 0) {
    throw fail(`Data step ${step.id} refuses to rename the identity markers; nothing was changed. The runtime already treats these lines as malformed; repair them (doctor must be healthy), then run it again:\n  ${refusals.join('\n  ')}`);
  }
  const pending = expected.entries().filter(([, item]) => !item.full.equals(item.current));
  if (pending.length === 0) return;
  const results = new PsOrderedDictionary();
  for (const [relative, item] of pending) {
    if (!item.fromDisk) results.set(relative, item.full);
  }
  if (pending.some(([, item]) => item.fromDisk)) {
    const seen = new Set();
    for (const rendered of invokePackageIdentityMarkersRenderer(targetRoot, psString(step.sourceRoot), psString(step.id))) {
      const item = expected.get(rendered.path);
      if (item === undefined || expected.keyOf(rendered.path) !== rendered.path || seen.has(rendered.path)) throw fail(`Data step ${step.id} renderer named an unexpected path: ${rendered.path}`);
      seen.add(rendered.path);
      if (!item.fromDisk) continue; // rendered from stale disk bytes; the engine renames this file
      if (getPackageSha256Bytes(item.current) !== rendered.sha256) throw fail(`Data step ${step.id}: ${rendered.path} changed while it was evaluated; run it again.`);
      if (rendered.bytes.equals(item.current) || (!rendered.bytes.equals(item.full) && !rendered.bytes.equals(item.markersOnly))) {
        throw fail(`Data step ${step.id} renderer output for ${rendered.path} is not exactly the identity marker rename; nothing was changed.`);
      }
      results.set(rendered.path, rendered.bytes);
    }
    for (const [relative, item] of pending) {
      if (item.fromDisk && !seen.has(relative) && !item.markersOnly.equals(item.current)) throw fail(`Data step ${step.id} renderer omitted a file with legacy identity markers: ${relative}`);
    }
  }
  for (const [relative, bytes] of results.entries()) {
    if (psContains(excludePaths, relative)) continue;
    if (!files.has(relative)) files.set(relative, newDataFile(relative, expected.get(relative).current));
    const file = files.get(relative);
    file.current = bytes;
    if (!file.steps.includes(step.id)) file.steps.push(step.id);
    if (!changed.includes(relative)) changed.push(relative);
  }
}

/**
 * Pure evaluation: computes each step's effect on the current vault bytes without writing. Steps are
 * idempotent, so an already-applied step yields no change. A change may create (priorSha256 null) or
 * delete (targetSha256 and targetBytes null) a file only with `allowCreateDelete`.
 * Returns `{ steps: [{ id, specSha256, changed, notes }], changes: [{ path, priorSha256, targetSha256, targetBytes, steps }] }`.
 */
export function invokePackageDataSteps(targetRoot, steps = [], { skipIds = [], excludePaths = [], allowCreateDelete = false } = {}) {
  const files = new PsOrderedDictionary();
  const results = [];
  for (const step of steps) {
    if (skipIds.includes(psString(step.id))) continue;
    const changed = [];
    const notes = [];
    for (const operation of step.operations) {
      const op = psString(plain(psGet(operation, 'op')));
      if (op === 'memory-recent-sessions') {
        invokePackageContinuityStep(targetRoot, step, files, changed, notes, { excludePaths, allowCreateDelete });
        continue;
      }
      if (op === 'knowledge-duplicate-sections') {
        invokePackageKnowledgeDuplicatesStep(targetRoot, step, files, changed, { excludePaths });
        continue;
      }
      if (op === IDENTITY_OPERATION) {
        invokePackageIdentityMarkersStep(targetRoot, step, files, changed, { excludePaths });
        continue;
      }
      const targets = op === 'markdown-ensure-block' ? getPackageVaultGlobMatches(targetRoot, psString(psGet(operation, 'glob'))) : [psString(plain(psGet(operation, 'path')))];
      for (const relative of targets) {
        if (!testPackageDataWritablePath(relative)) throw fail(`Data step ${step.id} matched a forbidden path: ${relative}`);
        if (!step.writes.some((write) => testPackageGlobMatch(write, relative))) throw fail(`Data step ${step.id} matched a path outside its declared writes: ${relative}`);
        if (psContains(excludePaths, relative)) continue;
        const absolute = resolvePackageRelativePath(targetRoot, relative);
        if (!files.has(relative)) {
          if (!isFile(absolute)) throw fail(`Data step ${step.id} target file is missing: ${relative}`);
          files.set(relative, newDataFile(relative, fs.readFileSync(absolute)));
        }
        const entry = files.get(relative);
        if (entry.current === null) throw fail(`Data step ${step.id} target file is missing: ${relative}`);
        const before = getPackageSha256Bytes(entry.current);
        const next = op === 'markdown-ensure-block' ? invokePackageMarkdownEnsureBlock(entry.current, operation, relative) : invokePackageJsonAddProperty(entry.current, operation, relative);
        if (getPackageSha256Bytes(next) !== before) {
          entry.current = next;
          if (!entry.steps.includes(step.id)) entry.steps.push(step.id);
          if (!changed.includes(relative)) changed.push(relative);
        }
      }
    }
    results.push({ id: psString(step.id), specSha256: psString(step.specSha256), changed, notes });
  }
  const changes = [];
  for (const entry of files.values()) {
    const priorSha = entry.original !== null ? getPackageSha256Bytes(entry.original) : null;
    const targetSha = entry.current !== null ? getPackageSha256Bytes(entry.current) : null;
    if (priorSha !== targetSha) {
      if ((priorSha === null || targetSha === null) && !allowCreateDelete) throw fail(`Data step change for ${entry.path} creates or deletes a file, which only the Fast route supports.`);
      changes.push({ path: entry.path, priorSha256: priorSha, targetSha256: targetSha, targetBytes: entry.current, steps: [...entry.steps] });
    }
  }
  return { steps: results, changes };
}
