// The shared helpers of the doctor and the checkpoint. Function names and messages are kept from the
// 0.4.x doctor because they are doctor detail text, checkpoint errors, and test contracts.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  assertLegalPathCharacters,
  assertMandatory,
  assertNoReparseAncestors,
  dotnetUtcNow,
  exists,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isPathInside,
  isPlainObject,
  localDateText,
  NET_DIGIT,
  NET_END,
  NET_SPACE,
  netExtension,
  netTrim,
  netTrimEnd,
  outputLines,
  psContains,
  psEq,
  psGet,
  psGetPath,
  psInt,
  psIsWrappedRoot,
  psNe,
  psParseJsonText,
  psProperty,
  psPropertyNames,
  psString,
  psUnroll,
  readAllTextLenient,
  readAllTextStrict,
  readTextLenient,
  resolveExecutable,
  runGit,
  runProcess,
  sha256File,
  startsWithBytes,
  toLowerInvariant,
  utf8DecodeError,
  cultureCompare,
  entryExists,
  readDirectorySorted,
  vaultRoot,
  roundHalfEven,
} from './compat.mjs';
import {
  assertBrainSafePersistentText,
  assertBrainValidatedSummaryDocument,
  getBrainSpeakerTurnCount,
  SUMMARY_BEGIN_MARKER,
} from './safety.mjs';
import {
  countLegacyIdentityLines,
  LEGACY_PROCESSED_DAILY_SCHEMA,
  MARKER_KINDS,
  markerFamilies,
  PEOPLE_INDEX_MARKERS,
  PERSON_MARKERS,
  PREFIX,
  PROCESSED_DAILY_SCHEMA,
  WORKSPACE_IGNORE_MARKERS,
} from '../lib/identity.mjs';

export { assertBrainSafePersistentText, assertBrainValidatedSummaryDocument, getBrainSpeakerTurnCount };

// The current workspace ownership markers; a block with pre-1.0 `kilo-brain` markers is also read
// and rewritten by the sync (lib/identity.mjs owns both families).
export const BRAIN_WORKSPACE_IGNORE_BEGIN = WORKSPACE_IGNORE_MARKERS[0].start;
export const BRAIN_WORKSPACE_IGNORE_END = WORKSPACE_IGNORE_MARKERS[0].end;
export const BRAIN_MAXIMUM_CHECKPOINT_DOCUMENT_BYTES = 25 * 1024 * 1024;
export const BRAIN_PDF_TAIL_BYTES = 64 * 1024;
export const BRAIN_TESTED_KILO_VERSION = '7.8.1';
// $script:BrainBackupRequirement (the same text as BACKUP_CONFIG_REQUIREMENT in lib/validate.mjs, kept
// here so the doctor and checkpoint never load runtime modules).
export const BRAIN_BACKUP_REQUIREMENT = 'git.backup must be absent or contain exactly enabled, remote, url, and pushAfterCheckpoint, with a safe remote name and an https, ssh, or local Git URL without embedded credentials (required when enabled)';
export const BRAIN_BACKUP_STATE_RELATIVE = '.brain/runtime/state/backup-state.json';

const PERSON_FAMILIES = markerFamilies(MARKER_KINDS.person);
const PEOPLE_INDEX_FAMILIES = markerFamilies(MARKER_KINDS.peopleIndex);

function vaultPath(root, relative) {
  return path.join(root, ...relative.split('/'));
}

export function getBrainCanonicalPath(value) {
  const resolved = path.resolve(String(value));
  return resolved === path.parse(resolved).root ? resolved : resolved.replace(/[\\/]+$/u, '');
}

export function testBrainPathInside(parent, candidate) {
  return isPathInside(parent, candidate);
}

export function assertBrainNoReparseAncestors(value) {
  assertNoReparseAncestors(value, 'Reparse point in managed path: ');
}

// Read-BrainJson without the pipeline unrolling of `return`: the parsed root as ConvertFrom-Json
// produced it.
export function readBrainJsonRaw(filePath) {
  if (!isFile(filePath)) throw new Error(`Required JSON file is missing: ${filePath}`);
  try {
    return psParseJsonText(readTextLenient(readFileSync(filePath)));
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error.message}`);
  }
}

// Read-BrainJson as its callers see it (a parsed root array is unrolled by `return`).
export function readBrainJson(filePath) {
  return psUnroll(readBrainJsonRaw(filePath));
}

// Write-BrainJsonAtomic: temporary sibling, then replace.
export function writeBrainJsonAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  if (!isDirectory(directory)) mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(filePath)}.${randomUUID().replaceAll('-', '')}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const EVENT_ID = new RegExp(`^[a-z0-9:._-]{1,256}${NET_END}`, 'u');
const DIGEST = new RegExp(`^[a-f0-9]{64}${NET_END}`, 'u');

function sortedKeys(object) {
  return [...psPropertyNames(object)].sort(cultureCompare);
}

// Assert-BrainProcessedDailyLedger.
export function assertBrainProcessedDailyLedger(root) {
  root = vaultRoot(root);
  const ledgerPath = vaultPath(root, 'memory/processed-daily.json');
  assertBrainNoReparseAncestors(ledgerPath);
  const raw = readBrainJsonRaw(ledgerPath);
  const ledger = psUnroll(raw);
  if (!psIsWrappedRoot(raw)) throw new Error('Processed-daily ledger root must be an object.');
  const keys = sortedKeys(ledger);
  const schemaVersion = psGet(ledger, 'schemaVersion');
  const numeric = schemaVersion !== null && typeof schemaVersion === 'number';
  if (keys.join(',') !== '$schema,processed,schemaVersion'
    || typeof psGet(ledger, '$schema') !== 'string'
    || (psGet(ledger, '$schema') !== PROCESSED_DAILY_SCHEMA && psGet(ledger, '$schema') !== LEGACY_PROCESSED_DAILY_SCHEMA)
    || !numeric
    || schemaVersion !== 1) {
    throw new Error('Processed-daily ledger identity or fields are invalid.');
  }
  const processed = psGet(ledger, 'processed');
  if (!Array.isArray(processed)) throw new Error('Processed-daily ledger processed field must be an array.');
  const seen = new Set();
  for (const entry of processed) {
    if (!isPlainObject(entry)) throw new Error('Processed-daily ledger entry is invalid.');
    const entryKeys = sortedKeys(entry);
    if (typeof psGet(entry, 'eventId') !== 'string' || typeof psGet(entry, 'sourceDigest') !== 'string') {
      throw new Error('Processed-daily ledger entry is invalid.');
    }
    const eventId = psGet(entry, 'eventId');
    const sourceDigest = psGet(entry, 'sourceDigest');
    if (entryKeys.join(',') !== 'eventId,sourceDigest' || !EVENT_ID.test(eventId) || !DIGEST.test(sourceDigest)) {
      throw new Error('Processed-daily ledger entry is invalid.');
    }
    const identity = `${eventId}\0${sourceDigest}`;
    if (seen.has(identity)) throw new Error('Processed-daily ledger contains a duplicate exact pair.');
    seen.add(identity);
  }
  return { path: ledgerPath, count: seen.size, entries: [...processed], legacySchema: psGet(ledger, '$schema') === LEGACY_PROCESSED_DAILY_SCHEMA };
}

function listFiles(directory, filter) {
  return readDirectorySorted(directory)
    .filter((entry) => filter(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .filter((full) => isFile(full));
}

export function listMarkdownFiles(directory) {
  return listFiles(directory, (name) => name.toLowerCase().endsWith('.md'));
}

// Get-BrainValidatedDailyIdentitySet.
export function getBrainValidatedDailyIdentitySet(root, secretsMode = 'block') {
  root = vaultRoot(root);
  const dailyRoot = vaultPath(root, 'memory/daily');
  if (!isDirectory(dailyRoot)) throw new Error('Daily memory directory is missing.');
  const files = listMarkdownFiles(dailyRoot).sort();
  const identities = new Map();
  for (const file of files) {
    assertBrainNoReparseAncestors(file);
    const content = readAllTextStrict(file);
    assertBrainValidatedSummaryDocument(content, secretsMode);
    for (const match of content.matchAll(SUMMARY_BEGIN_MARKER)) {
      const key = `${match[1]}\n${match[2]}`;
      if (identities.has(key)) throw new Error('Daily memory contains a duplicate validated summary identity.');
      identities.set(key, file.slice(String(root).length + 1).replaceAll('\\', '/'));
    }
  }
  return identities;
}

// Assert-BrainProcessedDailyLedgerMatchesDaily.
export function assertBrainProcessedDailyLedgerMatchesDaily(root, checkpointPaths = null, secretsMode = 'block') {
  root = vaultRoot(root);
  const ledger = assertBrainProcessedDailyLedger(root);
  const daily = getBrainValidatedDailyIdentitySet(root, secretsMode);
  for (const entry of ledger.entries) {
    const key = `${psString(psGet(entry, 'eventId'))}\n${psString(psGet(entry, 'sourceDigest'))}`;
    if (!daily.has(key)) throw new Error('Processed-daily ledger references a missing validated daily identity.');
    if (checkpointPaths !== null && checkpointPaths !== undefined) {
      const dailyPath = daily.get(key);
      const status = runGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--', dailyPath]).output;
      if (!isNullOrWhiteSpace(status) && !checkpointPaths.includes(dailyPath)) {
        throw new Error('Automatic checkpoint must include every dirty daily file referenced by the processed ledger.');
      }
    }
  }
  return { path: ledger.path, count: ledger.count, legacySchema: ledger.legacySchema };
}

export function invokeBrainGit(root, args, allowedExitCodes = [0]) {
  return runGit(root, args, allowedExitCodes);
}

// ConvertTo-BrainWorkspaceIgnoreEntry.
export function convertToBrainWorkspaceIgnoreEntry(name) {
  if (isNullOrWhiteSpace(name) || /[/\\\x00-\x1f]/u.test(name)) throw new Error(`Unsafe workspace child name: ${name}`);
  return `/workspace/${name.replace(/([\\[\]?!*# ])/gu, '\\$1')}/`;
}

// Get-BrainWorkspaceChildren: direct child directories of workspace/ (directory links included, as
// Get-ChildItem -Directory follows them), ordinal order.
export function getBrainWorkspaceChildren(root) {
  root = vaultRoot(root);
  const workspace = vaultPath(root, 'workspace');
  const readme = path.join(workspace, 'README.md');
  if (!isDirectory(workspace) || !isFile(readme)) throw new Error('Workspace ownership boundary requires workspace/README.md.');
  assertBrainNoReparseAncestors(workspace);
  assertBrainNoReparseAncestors(readme);
  // Get-ChildItem -Directory lists every entry with the Directory attribute, which a junction or a
  // directory link keeps even when its target is gone. Node cannot read that attribute for a link, so
  // every link that does not resolve to a file is listed; the reparse check below then refuses it.
  const names = readDirectorySorted(workspace)
    .filter((entry) => {
      const full = path.join(workspace, entry.name);
      if (entry.isDirectory()) return true;
      if (!entry.isSymbolicLink()) return false;
      return isDirectory(full) || !exists(full);
    })
    .map((entry) => entry.name);
  return names.map((name) => {
    const full = path.join(workspace, name);
    assertBrainNoReparseAncestors(full);
    const marker = path.join(full, '.git');
    let independent = false;
    if (entryExists(marker)) {
      assertBrainNoReparseAncestors(marker);
      if (!(isFile(marker) || isDirectory(marker))) throw new Error(`Workspace .git marker must be a file or directory: workspace/${name}/.git`);
      independent = true;
    }
    return { name, relative: `workspace/${name}`, independent, ignoreEntry: independent ? convertToBrainWorkspaceIgnoreEntry(name) : '' };
  });
}

// Assert-BrainNoGitlinks.
export function assertBrainNoGitlinks(root) {
  const records = runGit(root, ['ls-files', '--stage']).output.split(/\r?\n/u).filter(Boolean);
  const gitlinks = records.filter((record) => new RegExp(`^160000${NET_SPACE}`, 'iu').test(record)).map((record) => {
    const tab = record.indexOf('\t');
    return tab < 0 ? record : record.slice(tab + 1);
  });
  if (gitlinks.length > 0) throw new Error(`Brain root index contains forbidden mode-160000 gitlinks: ${gitlinks.join(', ')}`);
}

// The workspace ownership block of either marker family: { begin, end, legacy } for exactly one start
// and one end marker line of the same family with start before end, else null.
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
  return { begin: begins[0].index, end: ends[0].index, legacy: begins[0].pair !== WORKSPACE_IGNORE_MARKERS[0] };
}

function containsIgnoreCase(lines, value) {
  return psContains(lines, value);
}

function strictUtf8(bytes, offset) {
  const error = utf8DecodeError(bytes, offset);
  if (error) throw new Error(`Exception calling "GetString" with "3" argument(s): "${error}"`);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(offset));
}

// Get-BrainWorkspaceIgnorePlan (mirrors planWorkspaceIgnoreBlock in git-checkpoint.mjs).
export function getBrainWorkspaceIgnorePlan(root) {
  root = vaultRoot(root);
  const none = { changed: false, added: [], removed: [], blocked: [], content: '', bom: false, path: '' };
  const gitignorePath = path.join(root, '.gitignore');
  if (!isFile(gitignorePath)) return none;
  assertBrainNoReparseAncestors(gitignorePath);
  const bytes = readFileSync(gitignorePath);
  const bom = startsWithBytes(bytes, [0xef, 0xbb, 0xbf]);
  if (!bom && (startsWithBytes(bytes, [0xff, 0xfe]) || startsWithBytes(bytes, [0xfe, 0xff]))) return none;
  const content = strictUtf8(bytes, bom ? 3 : 0);
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/u);
  if (containsIgnoreCase(lines, '/workspace/*') || containsIgnoreCase(lines, '!/workspace/README.md')) return none;
  const block = findWorkspaceIgnoreBlock(lines);
  if (!block) return none;
  const children = getBrainWorkspaceChildren(root);
  const actual = block.end > block.begin + 1 ? lines.slice(block.begin + 1, block.end) : [];
  const independent = children.filter((child) => child.independent).map((child) => child.ignoreEntry);
  const blocked = [];
  const removed = [];
  for (const line of actual) {
    if (independent.includes(line)) continue;
    let droppable = false;
    // [^\n] is the .NET '.' (a JavaScript '.' also excludes \r, U+2028, and U+2029).
    const match = new RegExp(`^/workspace/([^\\n]+)/${NET_END}`, 'u').exec(line);
    if (match) {
      const name = match[1].replace(/\\([^\n])/gu, '$1');
      if (!/[/\\\x00-\x1f]/iu.test(name) && convertToBrainWorkspaceIgnoreEntry(name) === line
        && !exists(path.join(path.join(root, 'workspace'), name))) droppable = true;
    }
    if (droppable) removed.push(line);
    else if (!blocked.includes(line)) blocked.push(line);
  }
  const added = independent.filter((entry) => !actual.includes(entry));
  const next = [...independent, ...blocked];
  if (!block.legacy && next.join('\n') === actual.join('\n')) {
    return { changed: false, added: [], removed: [], blocked, content: '', bom, path: gitignorePath, legacyMarkers: false };
  }
  // Legacy `kilo-brain` markers are replaced by the current ones (self-heal).
  const updated = [
    ...lines.slice(0, block.begin), BRAIN_WORKSPACE_IGNORE_BEGIN, ...next,
    BRAIN_WORKSPACE_IGNORE_END, ...lines.slice(block.end + 1),
  ].join(newline);
  return { changed: true, added, removed, blocked, content: updated, bom, path: gitignorePath, legacyMarkers: block.legacy };
}

// Sync-BrainWorkspaceIgnoreBlock: rewrites only the block lines (same newline style and BOM).
export function syncBrainWorkspaceIgnoreBlock(root) {
  const plan = getBrainWorkspaceIgnorePlan(root);
  if (!plan.changed) return plan;
  const body = Buffer.from(plan.content, 'utf8');
  const bytes = plan.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
  const temporary = `${plan.path}.${PREFIX}-${randomUUID().replaceAll('-', '')}.tmp`;
  try {
    writeFileSync(temporary, bytes);
    renameSync(temporary, plan.path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return plan;
}

// Assert-BrainHybridWorkspaceBoundary. Also the cross-unit contract that the package installer and
// updater call from an installed vault.
export function assertBrainHybridWorkspaceBoundary(root) {
  root = vaultRoot(root);
  const children = getBrainWorkspaceChildren(root);
  const gitignorePath = path.join(root, '.gitignore');
  if (!isFile(gitignorePath)) throw new Error('Workspace ownership boundary requires a root .gitignore.');
  assertBrainNoReparseAncestors(gitignorePath);
  const lines = readAllTextStrict(gitignorePath).split(/\r?\n/u);
  if (containsIgnoreCase(lines, '/workspace/*') || containsIgnoreCase(lines, '!/workspace/README.md')) {
    throw new Error('Legacy blanket workspace ignore rules are forbidden.');
  }
  const block = findWorkspaceIgnoreBlock(lines);
  if (!block) {
    throw new Error('The explicit workspace ownership block in .gitignore is missing or malformed.');
  }
  const actual = block.end > block.begin + 1 ? lines.slice(block.begin + 1, block.end) : [];
  const expected = children.filter((child) => child.independent).map((child) => child.ignoreEntry);
  if (actual.join('\n') !== expected.join('\n')) {
    const detail = expected.length === 0 ? '(none)' : expected.join(', ');
    throw new Error(`Workspace independent-child ignore entries are stale; expected: ${detail}`);
  }
  for (const child of children) {
    const ignored = runGit(root, ['check-ignore', '-q', '--no-index', '--', `${child.relative}/`], [0, 1]);
    if (child.independent) {
      if (ignored.exitCode !== 0) throw new Error(`Independent workspace child is not ignored by Brain root: ${child.relative}`);
      const indexed = runGit(root, ['ls-files', '--', `${child.relative}/`]).output;
      if (!isNullOrWhiteSpace(indexed)) throw new Error(`Independent workspace child is present in the Brain root index: ${child.relative}`);
    } else if (ignored.exitCode === 0) {
      throw new Error(`Brain-root-owned workspace child is blanket ignored: ${child.relative}`);
    }
  }
  assertBrainNoGitlinks(root);
}

function hasBytes(bytes, offset, expected) {
  if (bytes.length < offset + expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) if (bytes[offset + index] !== expected[index]) return false;
  return true;
}

const ascii = (text) => Array.from(Buffer.from(text, 'ascii'));

// Get-BrainCheckpointFileProbe: the first 12 bytes and the last 64 KiB.
export function getBrainCheckpointFileProbe(filePath) {
  const bytes = readFileSync(filePath);
  const header = bytes.subarray(0, Math.min(12, bytes.length));
  const tailLength = Math.min(BRAIN_PDF_TAIL_BYTES, bytes.length);
  return { length: bytes.length, header, tail: bytes.subarray(bytes.length - tailLength) };
}

// Test-BrainCheckpointDocumentMagic.
export function testBrainCheckpointDocumentMagic(header, tail, extension) {
  switch (toLowerInvariant(extension)) {
    case '.png': return hasBytes(header, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case '.jpg':
    case '.jpeg': return hasBytes(header, 0, [0xff, 0xd8, 0xff]);
    case '.gif': return hasBytes(header, 0, ascii('GIF87a')) || hasBytes(header, 0, ascii('GIF89a'));
    case '.webp': return hasBytes(header, 0, ascii('RIFF')) && hasBytes(header, 8, ascii('WEBP'));
    case '.pdf': {
      if (!hasBytes(header, 0, ascii('%PDF-'))) return false;
      const marker = ascii('%%EOF');
      for (let offset = 0; offset <= tail.length - marker.length; offset += 1) if (hasBytes(tail, offset, marker)) return true;
      return false;
    }
    default: return false;
  }
}

// Assert-BrainCheckpointDocument.
export function assertBrainCheckpointDocument(filePath, relativePath) {
  const length = statSync(filePath).size;
  if (length === 0) throw new Error(`Checkpoint document is empty: ${relativePath}`);
  if (length > BRAIN_MAXIMUM_CHECKPOINT_DOCUMENT_BYTES) throw new Error(`Checkpoint document exceeds the 25 MiB limit: ${relativePath}`);
  const probe = getBrainCheckpointFileProbe(filePath);
  const extension = toLowerInvariant(netExtension(relativePath));
  if (!testBrainCheckpointDocumentMagic(probe.header, probe.tail, extension)) {
    throw new Error(`Checkpoint document has invalid magic bytes or bounded PDF terminator for ${extension}: ${relativePath}`);
  }
}

// Read-BrainCheckpointPersistentText: BOM-aware strict decoding (UTF-8, UTF-16LE/BE); C0 and C1
// control characters other than TAB, CR, and LF are rejected.
export function readBrainCheckpointPersistentText(filePath, relativePath) {
  const bytes = readFileSync(filePath);
  const forbidden = () => new Error(`Binary or non-text checkpoint path is forbidden unless it is an approved document format: ${relativePath}`);
  let content;
  try {
    if (hasBytes(bytes, 0, [0xef, 0xbb, 0xbf])) content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(3));
    else if (hasBytes(bytes, 0, [0xff, 0xfe])) content = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(2));
    else if (hasBytes(bytes, 0, [0xfe, 0xff])) content = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(2));
    else content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw forbidden();
  }
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (control && code !== 0x09 && code !== 0x0d && code !== 0x0a) throw forbidden();
  }
  return content;
}

const BINARY_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp'];
const UNSAFE_CHECKPOINT_PATH = new RegExp(`(^|/)\\.\\.(/|${NET_END})|:|\\x00`, 'iu');

// Assert-BrainCheckpointPaths.
export function assertBrainCheckpointPaths(root, paths, mode, secretsMode = 'block') {
  root = vaultRoot(root);
  for (const value of paths ?? []) {
    const relative = psString(value).replaceAll('\\', '/');
    if (!isNullOrWhiteSpace(relative)) assertLegalPathCharacters(relative);
    if (isNullOrWhiteSpace(relative) || relative.startsWith('/') || UNSAFE_CHECKPOINT_PATH.test(relative)) {
      throw new Error(`Unsafe checkpoint path: ${value}`);
    }
    const target = path.resolve(root, ...relative.split('/'));
    if (!isPathInside(root, target)) throw new Error(`Checkpoint path escapes the Brain root: ${value}`);
    if (!isFile(target)) continue;
    assertBrainNoReparseAncestors(target);
    const extension = toLowerInvariant(netExtension(relative));
    if (BINARY_EXTENSIONS.includes(extension)) {
      if (String(mode).toLowerCase() !== 'manual') throw new Error(`Automatic checkpoint rejects binary paths: ${relative}`);
      assertBrainCheckpointDocument(target, relative);
      continue;
    }
    const content = readBrainCheckpointPersistentText(target, relative);
    assertBrainSafePersistentText(content, `checkpoint path ${relative}`, secretsMode);
  }
}

const CLAUDE_MODEL = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9-]+)(?:\[1m\])?$/u;

// Test-BrainExactProperties (case-sensitive names, JSON objects only).
export function testBrainExactProperties(value, names) {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value);
  if (actual.length !== names.length) return false;
  return names.every((name) => actual.includes(name));
}

// Test-BrainIntegralNumber.
export function testBrainIntegralNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && Math.floor(value) === value;
}

// Test-BrainHarnessConfiguration.
export function testBrainHarnessConfiguration(config) {
  const failures = [];
  const property = psProperty(config, 'harnesses');
  if (!property || !testBrainExactProperties(property.value, ['kilo', 'claudeCode'])) return ['harnesses must contain exactly kilo and claudeCode'];
  const kilo = property.value.kilo;
  const claude = property.value.claudeCode;
  const kiloValid = testBrainExactProperties(kilo, ['enabled']) && typeof kilo.enabled === 'boolean';
  if (!kiloValid) failures.push('harnesses.kilo must contain only a boolean enabled flag');
  if (!testBrainExactProperties(claude, ['enabled', 'summaryModel', 'compileModel', 'useExistingClaudeAuthentication', 'summaryMinCharacters']) || typeof claude.enabled !== 'boolean') {
    return [...failures, 'harnesses.claudeCode must contain exactly the accepted properties'];
  }
  if (typeof claude.summaryModel !== 'string' || !CLAUDE_MODEL.test(claude.summaryModel)
    || typeof claude.compileModel !== 'string' || !CLAUDE_MODEL.test(claude.compileModel)) {
    failures.push('Claude Code models must be Claude aliases or claude- model IDs');
  }
  if (typeof claude.useExistingClaudeAuthentication !== 'boolean' || claude.useExistingClaudeAuthentication !== true) failures.push('Claude Code must use the existing Claude login');
  if (!testBrainIntegralNumber(claude.summaryMinCharacters) || claude.summaryMinCharacters < 0 || claude.summaryMinCharacters > 24000) {
    failures.push('summaryMinCharacters must be an integer from 0 through 24000');
  }
  if (kiloValid && kilo.enabled !== true && claude.enabled !== true) failures.push('at least one harness must be enabled');
  return failures;
}

// Get-BrainHarnessState.
export function getBrainHarnessState(config = null, requested = 'Auto') {
  let known = false;
  let kiloEnabled = true;
  let claudeEnabled = true;
  if (config !== null && config !== undefined && testBrainHarnessConfiguration(config).length === 0) {
    known = true;
    kiloEnabled = psEq(psGetPath(config, 'harnesses', 'kilo', 'enabled'), true);
    claudeEnabled = psEq(psGetPath(config, 'harnesses', 'claudeCode', 'enabled'), true);
  }
  let active;
  let source;
  if (requested === 'Auto') {
    if (process.env.CLAUDECODE === '1') { active = 'ClaudeCode'; source = 'auto-detected from CLAUDECODE=1'; }
    else { active = 'Kilo'; source = 'auto-detected; CLAUDECODE is not 1'; }
  } else {
    active = requested;
    source = 'selected with --harness';
  }
  const enabledNames = [];
  if (kiloEnabled) enabledNames.push('kilo');
  if (claudeEnabled) enabledNames.push('claudeCode');
  const enabledText = !known ? 'unknown (configuration is invalid; checking both)' : enabledNames.length === 0 ? 'none' : enabledNames.join(', ');
  return {
    active,
    source,
    known,
    kiloEnabled,
    claudeCodeEnabled: claudeEnabled,
    kiloActive: active === 'Kilo' && kiloEnabled,
    claudeCodeActive: active === 'ClaudeCode' && claudeEnabled,
    enabledText,
  };
}

// Invoke-BrainClaudeAdapterVerify: runs the managed adapter self-check from the vault root.
export async function invokeBrainClaudeAdapterVerify(root, timeoutSeconds = 60) {
  root = vaultRoot(root);
  const entry = vaultPath(root, '.brain/runtime/claude/brain-claude.mjs');
  assertBrainNoReparseAncestors(entry);
  if (!isFile(entry)) throw new Error('Claude adapter entry .brain/runtime/claude/brain-claude.mjs is missing.');
  const result = await runProcess(process.execPath, [entry, 'verify'], { cwd: root, timeoutMs: timeoutSeconds * 1000 });
  if (result.error) throw new Error('Node.js (node.exe) is required on PATH for the Claude Code adapter.');
  if (result.timedOut) throw new Error(`Claude adapter self-check timed out after ${timeoutSeconds} seconds.`);
  const lines = String(result.stdout).split(/\r?\n/u).filter((line) => !isNullOrWhiteSpace(line));
  const status = lines.filter((line) => line.startsWith('CLAUDE ADAPTER: ')).at(-1);
  return { exitCode: result.exitCode ?? -1, statusLine: status === undefined ? '' : netTrim(status), errorText: netTrim(result.stderr) };
}

// Get-BrainWorkspaceSearchCoverage.
export function getBrainWorkspaceSearchCoverage(root) {
  root = vaultRoot(root);
  const independent = getBrainWorkspaceChildren(root).filter((child) => child.independent);
  const ignorePath = path.join(root, '.ignore');
  let lines = [];
  let present = false;
  if (isFile(ignorePath)) {
    assertBrainNoReparseAncestors(ignorePath);
    present = true;
    lines = readAllTextStrict(ignorePath).split(/\r?\n/u).map((line) => netTrimEnd(line));
  }
  const uncovered = independent
    .filter((child) => !lines.includes(`!${child.ignoreEntry}`) && !lines.includes(`!/workspace/${child.name}/`))
    .map((child) => child.name);
  return { ignorePresent: present, independent: independent.map((child) => child.name), uncovered };
}

const MODEL_REFERENCE = new RegExp(`^[A-Za-z0-9._~-]+/${'[^\\f\\n\\r\\t\\v\\x85\\p{Z}]'}+${NET_END}`, 'iu');
const BRAIN_PATHS = ['inbox', 'projects', 'areas', 'resources', 'people', 'goals', 'decisions', 'journal', 'knowledge', 'archive', 'memory', 'templates'];

// Optional reply language (the same rule and text as isValidLanguage and LANGUAGE_REQUIREMENT in
// lib/validate.mjs, kept here so the doctor and checkpoint never load that module).
export const BRAIN_LANGUAGE_REQUIREMENT = 'language must be absent or a language name such as "English" or "Turkish" (letters, spaces, apostrophes, hyphens, and parentheses; at most 64 characters)';
const BRAIN_LANGUAGE_PATTERN = /^\p{L}(?:[\p{L}\p{M} '()-]{0,62}[\p{L}\p{M})])?$/u;

export function testBrainLanguage(value) {
  return typeof value === 'string' && value.length <= 64 && BRAIN_LANGUAGE_PATTERN.test(value) && !/ {2}/u.test(value);
}

// Test-BrainAcceptedConfiguration. StrictMode property access is part of the contract: a missing
// section throws its strict-property message instead of returning a failure list.
export function testBrainAcceptedConfiguration(config, expectedVersion = '1.0.0') {
  assertMandatory(config, 'Config');
  const g = (...names) => psGetPath(config, ...names);
  const failures = [];
  if (psNe(g('schemaVersion'), 1)) failures.push('schemaVersion must be 1');
  if (psNe(g('brainVersion'), expectedVersion, { caseSensitive: true })) failures.push(`brainVersion must be ${expectedVersion}`);
  if (psNe(g('scope', 'work'), true) || psNe(g('scope', 'personal'), true)) failures.push('work and personal scope must both be enabled');
  if (psNe(g('models', 'useExistingKiloAuthentication'), true)) failures.push('existing Kilo authentication must be used');
  if (psNe(g('models', 'separateApiKeyAllowed'), false)) failures.push('separate API keys must be disabled');
  if (!MODEL_REFERENCE.test(psString(g('models', 'summary'))) || !MODEL_REFERENCE.test(psString(g('models', 'compile')))) failures.push('configured models must use provider/model references');
  failures.push(...testBrainHarnessConfiguration(config));
  if (psNe(g('automation', 'enabled'), true)) failures.push('automation must be enabled');
  if (psNe(g('automation', 'persistOnSessionBoundary'), true)) failures.push('session-boundary persistence must be enabled');
  if (psNe(g('automation', 'compileValidatedMemory'), true)) failures.push('validated-memory compilation must be enabled');
  if (psInt(g('automation', 'compileLocalHour')) < 0 || psInt(g('automation', 'compileLocalHour')) > 23) failures.push('compileLocalHour must be from 0 through 23');
  if (psInt(g('automation', 'maxChunksPerIdle')) < 1 || psInt(g('automation', 'maxChunksPerIdle')) > 32) failures.push('maxChunksPerIdle must be from 1 through 32');
  if (psInt(g('automation', 'compileRetryMaxAttempts')) < 1 || psInt(g('automation', 'compileRetryMaxAttempts')) > 10) failures.push('compileRetryMaxAttempts must be from 1 through 10');
  if (psInt(g('automation', 'compileRetryBackoffMinutes')) < 1 || psInt(g('automation', 'compileRetryBackoffMinutes')) > 1440) failures.push('compileRetryBackoffMinutes must be from 1 through 1440');
  if (psNe(g('memory', 'candidateQueue'), false)) failures.push('candidate queue must be disabled');
  if (psNe(g('memory', 'rawTranscripts'), false)) failures.push('raw transcript storage must be disabled');
  if (psNe(g('memory', 'persistValidatedSummaries'), true)) failures.push('validated summaries must persist directly');
  if (psNe(g('memory', 'persistCompiledKnowledge'), true)) failures.push('compiled knowledge must persist directly');
  if (psNe(g('git', 'localOnly'), true) || psNe(g('git', 'allowRemote'), false)) failures.push('Git must be local-only with no remote');
  const gitConfig = psProperty(config, 'git');
  if (gitConfig && isPlainObject(gitConfig.value)) {
    const backup = psProperty(gitConfig.value, 'backup');
    if (backup && !testBrainBackupConfiguration(backup.value)) failures.push(BRAIN_BACKUP_REQUIREMENT);
  }
  if (psNe(g('git', 'baselineCommitOnInstall'), true)) failures.push('the installation baseline commit must be enabled');
  if (psNe(g('git', 'manualCommitsRequireExplicitRequest'), true)) failures.push('manual commits must require an explicit request');
  if (psNe(g('git', 'automaticCheckpoint'), true)) failures.push('automatic checkpoints must be enabled');
  if (psInt(g('git', 'maxAutomaticCheckpointsPerLocalDay')) !== 1) failures.push('automatic checkpoints must be limited to one per local day');
  if (psNe(g('cloudSync', 'enabled'), false)) failures.push('cloud sync must be disabled');
  if (psNe(g('mem0', 'enabled'), false)) failures.push('Mem0 must be disabled');
  if (psNe(g('persona', 'enabled'), false)) failures.push('persona must be disabled');
  const secrets = psProperty(config, 'secrets');
  if (secrets && (!testBrainExactProperties(secrets.value, ['mode']) || typeof secrets.value.mode !== 'string' || !['block', 'vault'].includes(secrets.value.mode))) {
    failures.push('secrets must be absent or contain only mode "block" or "vault"');
  }
  const language = psProperty(config, 'language');
  if (language && !testBrainLanguage(language.value)) failures.push(BRAIN_LANGUAGE_REQUIREMENT);
  for (const name of BRAIN_PATHS) {
    if (psNe(psString(g('paths', name)), name)) { failures.push('v1 path mappings must be fixed'); break; }
  }
  return failures;
}

// Test-BrainKiloProjectConfiguration.
export function testBrainKiloProjectConfiguration(config) {
  assertMandatory(config, 'Config');
  const failures = [];
  if (psNe(psGet(config, 'share'), 'disabled')) failures.push('share must be disabled');
  if (psNe(psGet(config, 'snapshot'), false)) failures.push('snapshot must be false');
  if (psNe(psGet(config, 'lsp'), true)) failures.push('lsp must be true');
  if (psNe(psGetPath(config, 'permission', 'lsp'), 'allow')) failures.push('permission.lsp must be allow');
  const allowed = ['$schema', 'share', 'snapshot', 'lsp', 'permission'];
  if (Object.keys(config).filter((name) => !psContains(allowed, name)).length > 0) failures.push('unsupported Kilo project config fields');
  const permissionNames = Object.keys(psGet(config, 'permission'));
  if (permissionNames.length !== 1 || psNe(permissionNames[0], 'lsp')) failures.push('unsupported Kilo permission fields');
  return failures;
}

// Get-BrainKiloExecutable. A .mjs or .js override runs with the current Node (cross-platform mocks).
export function getBrainKiloExecutable() {
  const override = process.env.FIRSTBRAIN_TEST_KILO_EXE;
  if (!isNullOrWhiteSpace(override)) {
    if (!isFile(override)) throw new Error('Test Kilo executable override is missing.');
    return path.resolve(override);
  }
  const found = resolveExecutable(process.platform === 'win32' ? ['kilo.cmd', 'kilo.exe'] : ['kilo']);
  if (!found) throw new Error('The Kilo CLI is required on PATH while harnesses.kilo.enabled is true.');
  return found;
}

const SAFE_CMD_ARGUMENT = /^[A-Za-z0-9._~-]+$/u;

// Invoke-BrainKilo: runs the Kilo CLI in the vault root and returns its exit code and output lines
// (stdout and stderr, as `2>&1`).
export function invokeBrainKilo(root, args) {
  const executable = getBrainKiloExecutable();
  const extension = path.extname(executable).toLowerCase();
  let command = executable;
  let commandArgs = args;
  const options = { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 };
  if (extension === '.mjs' || extension === '.js') {
    command = process.execPath;
    commandArgs = [executable, ...args];
  } else if (process.platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
    // Batch files need cmd.exe since Node 20.12; every argument is a fixed token or a provider name.
    if (!args.every((argument) => SAFE_CMD_ARGUMENT.test(argument))) return { exitCode: 1, lines: [] };
    command = process.env.ComSpec || 'cmd.exe';
    commandArgs = ['/d', '/s', '/c', `""${executable}" ${args.join(' ')}"`];
    options.windowsVerbatimArguments = true;
  }
  const result = spawnSync(command, commandArgs, options);
  return { exitCode: result.status ?? -1, lines: [...outputLines(result.stdout), ...outputLines(result.stderr)] };
}

// Get-BrainModelReference.
export function getBrainModelReference(value) {
  if (value === '') throw new Error("Cannot bind argument to parameter 'Value' because it is an empty string.");
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1 || new RegExp(NET_SPACE, 'u').test(value)) throw new Error(`Invalid configured model reference: ${value}`);
  return { full: value, provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/**
 * The directory Kilo loads managed (enterprise) configuration from, as the Kilo CLI resolves it.
 * Windows: `%ProgramData%\kilo`, and no check (null) when ProgramData
 * is unset. macOS uses `/Library/Application Support/kilo` and other systems `/etc/kilo`, each replaced
 * by KILO_TEST_MANAGED_CONFIG_DIR when set, because Kilo itself reads that override (checked in the
 * Kilo 7.8.8 CLI bundle). Same rule as getPackageKiloManagedConfigDirectory in the package.
 */
// Known gap (Kilo support is experimental): Kilo on macOS also reads a separate managed-preferences
// source (configuration profiles); only the managed config directory is checked here.
export function getBrainKiloManagedConfigDirectory(platform = process.platform, env = process.env) {
  if (platform === 'win32') return isNullOrWhiteSpace(env.ProgramData) ? null : path.win32.join(env.ProgramData, 'kilo');
  if (!isNullOrWhiteSpace(env.KILO_TEST_MANAGED_CONFIG_DIR)) return env.KILO_TEST_MANAGED_CONFIG_DIR;
  return platform === 'darwin' ? '/Library/Application Support/kilo' : '/etc/kilo';
}

// Assert-BrainKiloRuntime.
export function assertBrainKiloRuntime(root, config = null, ignorePureMode = false) {
  const env = process.env;
  if ((env.KILO_PURE === '1' && !ignorePureMode) || !isNullOrWhiteSpace(env.KILO_DISABLE_PROJECT_CONFIG)
    || !isNullOrWhiteSpace(env.KILO_CONFIG_CONTENT) || !isNullOrWhiteSpace(env.KILO_CONFIG_DIR)) {
    throw new Error('Kilo environment disables or can override required project policy.');
  }
  const managedRoot = getBrainKiloManagedConfigDirectory();
  if (managedRoot !== null) {
    for (const name of ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc']) {
      if (isFile(path.join(managedRoot, name))) throw new Error('Managed enterprise Kilo configuration is unsupported by FirstBrain.');
    }
  }
  const version = invokeBrainKilo(root, ['--version']);
  const versionPattern = new RegExp(`^${NET_DIGIT}+\\.${NET_DIGIT}+\\.${NET_DIGIT}+${NET_END}`, 'u');
  const reported = version.lines.map((line) => netTrim(line)).filter((line) => versionPattern.test(line)).at(-1);
  if (version.exitCode !== 0 || reported === undefined) throw new Error('The Kilo CLI did not report a version.');
  const status = { version: reported, tested: BRAIN_TESTED_KILO_VERSION, matches: reported === BRAIN_TESTED_KILO_VERSION };
  const effective = config ?? readBrainJson(vaultPath(root, '.brain/config.json'));
  const references = [
    getBrainModelReference(psString(psGetPath(effective, 'models', 'summary'))),
    getBrainModelReference(psString(psGetPath(effective, 'models', 'compile'))),
  ];
  const providers = [...new Set(references.map((reference) => reference.provider))];
  for (const provider of providers) {
    const models = invokeBrainKilo(root, ['models', provider]);
    if (models.exitCode !== 0) throw new Error(`Kilo model catalog validation failed for provider: ${provider}`);
    for (const required of references.filter((reference) => psEq(reference.provider, provider))) {
      if (models.lines.filter((line) => psEq(netTrim(line), required.full)).length !== 1) throw new Error(`Configured model is unavailable: ${required.full}`);
    }
  }
  const check = invokeBrainKilo(root, ['config', 'check']);
  if (check.exitCode !== 0) throw new Error('Kilo project configuration check failed.');
  return status;
}

// Get-BrainSecretsMode: 'vault' only when explicitly configured.
export function getBrainSecretsMode(config) {
  const secrets = psProperty(config, 'secrets');
  if (!secrets || !isPlainObject(secrets.value)) return 'block';
  const mode = psProperty(secrets.value, 'mode');
  return mode && typeof mode.value === 'string' && mode.value === 'vault' ? 'vault' : 'block';
}

const BACKUP_URL_PATTERNS = [
  new RegExp(`^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[^\\f\\n\\r\\t\\v\\x85\\p{Z}@?#]+${NET_END}`, 'u'),
  new RegExp(`^ssh://([A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(:[0-9]{1,5})?/[^\\f\\n\\r\\t\\v\\x85\\p{Z}?#]+${NET_END}`, 'u'),
  new RegExp(`^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\\f\\n\\r\\t\\v\\x85\\p{Z}\\\\]+${NET_END}`, 'u'),
  new RegExp(`^file:///[^\\f\\n\\r\\t\\v\\x85\\p{Z}?#]+${NET_END}`, 'u'),
  new RegExp(`^[A-Za-z]:[\\\\/][^\\x00-\\x1f\\x7f]*${NET_END}`, 'u'),
  new RegExp(`^/[^\\x00-\\x1f\\x7f]+${NET_END}`, 'u'),
];
const BACKUP_REMOTE_NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}${NET_END}`, 'u');

// Test-BrainBackupRemoteName (.NET "$" also accepts a final newline, kept for parity).
export function testBrainBackupRemoteName(value) {
  if (typeof value !== 'string') return false;
  return BACKUP_REMOTE_NAME.test(value) && !value.includes('..') && !value.endsWith('.') && !value.endsWith('.lock');
}

// Test-BrainBackupUrl.
export function testBrainBackupUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\x00-\x1f\x7f]/u.test(value)) return false;
  return BACKUP_URL_PATTERNS.some((pattern) => pattern.test(value));
}

// Test-BrainBackupConfiguration (same decisions as isValidBackupConfig in lib/validate.mjs).
export function testBrainBackupConfiguration(backup) {
  if (!testBrainExactProperties(backup, ['enabled', 'remote', 'url', 'pushAfterCheckpoint'])) return false;
  if (typeof backup.enabled !== 'boolean' || typeof backup.pushAfterCheckpoint !== 'boolean') return false;
  if (!testBrainBackupRemoteName(backup.remote) || typeof backup.url !== 'string') return false;
  if (backup.url.length === 0) return backup.enabled === false;
  return testBrainBackupUrl(backup.url);
}

// Get-BrainBackupPolicy: the enabled policy, null when absent or disabled; invalid throws.
export function getBrainBackupPolicy(config) {
  if (!isPlainObject(config)) return null;
  const git = psProperty(config, 'git');
  if (!git || !isPlainObject(git.value)) return null;
  const backup = psProperty(git.value, 'backup');
  if (!backup) return null;
  if (!testBrainBackupConfiguration(backup.value)) throw new Error('The git.backup configuration is invalid.');
  if (backup.value.enabled !== true) return null;
  return { remote: psString(backup.value.remote), url: psString(backup.value.url), pushAfterCheckpoint: backup.value.pushAfterCheckpoint === true };
}

export function getBrainGitConfigValues(root, key) {
  return runGit(root, ['config', '--get-all', key], [0, 1]).output.split(/\r?\n/u).filter((line) => !isNullOrWhiteSpace(line));
}

// Get-BrainRemotePolicyState (messages identical to checkRemotePolicy in git-checkpoint.mjs; never a URL).
export function getBrainRemotePolicyState(root, policy) {
  const remotes = runGit(root, ['remote']).output.split(/\r?\n/u).map((name) => netTrim(name)).filter(Boolean);
  if (!policy) {
    if (remotes.length > 0) return { ok: false, missing: false, message: `Git remotes are forbidden: ${remotes.join(', ')}` };
    return { ok: true, missing: false, message: 'No remote is configured.' };
  }
  const others = remotes.filter((name) => name !== policy.remote);
  if (others.length > 0) return { ok: false, missing: false, message: `Git remotes other than the configured backup remote "${policy.remote}" are forbidden: ${others.join(', ')}` };
  if (!remotes.includes(policy.remote)) return { ok: false, missing: true, message: `The configured backup remote "${policy.remote}" does not exist yet; the next checkpoint adds it.` };
  const urls = getBrainGitConfigValues(root, `remote.${policy.remote}.url`);
  if (urls.length !== 1 || urls[0] !== policy.url) return { ok: false, missing: false, message: `The URL of the backup remote "${policy.remote}" differs from git.backup.url; fix the remote or the configuration by hand.` };
  if (getBrainGitConfigValues(root, `remote.${policy.remote}.pushurl`).length > 0) return { ok: false, missing: false, message: `The backup remote "${policy.remote}" must not set a separate push URL.` };
  return { ok: true, missing: false, message: `Only the configured backup remote "${policy.remote}" exists.` };
}

// Assert-BrainRemotePolicy: adds a missing backup remote; any other mismatch throws.
export function assertBrainRemotePolicy(root, policy) {
  let state = getBrainRemotePolicyState(root, policy);
  if (state.ok) return;
  if (!state.missing) throw new Error(state.message);
  const added = runGit(root, ['remote', 'add', policy.remote, policy.url], [0, 1, 2, 3, 128, 129]);
  if (added.exitCode !== 0) throw new Error(`Could not add the configured backup remote "${policy.remote}".`);
  state = getBrainRemotePolicyState(root, policy);
  if (!state.ok) throw new Error(state.message);
}

const PUSH_REASONS = [
  [/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied|returned error: 40[13]|HTTP 40[13]/iu, 'authentication failed'],
  [/Repository not found|does not appear to be a git repository|returned error: 404|not found/iu, 'remote repository not found'],
  [/\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|failed to push some refs/iu, 'push rejected by the remote (not a fast-forward, or refused)'],
  [/Could not resolve host|Failed to connect|Connection (refused|reset|timed out)|unable to access|Network is unreachable|timed out/iu, 'network error'],
  [/RPC failed|HTTP 413|too large|exceeds/iu, 'transfer failed (size limit or RPC error)'],
];

// Get-BrainBackupPushFailureReason: a one-line, content-free reason (the same decisions as
// backupPushFailureReason in git-checkpoint.mjs, ported here so a push never depends on runtime code).
export function getBrainBackupPushFailureReasonSync(text, timedOut, exitCode, timeoutMinutes = 15) {
  if (timedOut) return `push timed out after ${psInt(timeoutMinutes)} minute(s)`;
  const value = psString(text);
  for (const [pattern, reason] of PUSH_REASONS) if (pattern.test(value)) return reason;
  return `git push exited with code ${exitCode === null || exitCode === undefined ? 'unknown' : psString(exitCode)}`;
}

// Kept async for callers written against the earlier runtime-backed version.
export async function getBrainBackupPushFailureReason(text, timedOut, exitCode, timeoutMinutes = 15) {
  return getBrainBackupPushFailureReasonSync(text, timedOut, exitCode, timeoutMinutes);
}

function writeBrainBackupPushState(root, record) {
  try { writeBrainJsonAtomic(vaultPath(root, BRAIN_BACKUP_STATE_RELATIVE), { schemaVersion: 1, lastBackupPush: record }); }
  catch { /* best effort */ }
}

// Invoke-BrainBackupPush: pushes HEAD's branch to the backup remote unless the remote-tracking ref is
// already there, without locking, forcing, or tags; records the outcome; never throws, so a push
// problem never fails the checkpoint.
export async function invokeBrainBackupPush(root, policy, timeoutSeconds = 900) {
  const now = new Date();
  const at = dotnetUtcNow(now);
  const date = localDateText(now);
  let branch;
  let commit;
  try {
    const reference = runGit(root, ['symbolic-ref', '-q', 'HEAD'], [0, 1]);
    const head = runGit(root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'], [0, 1]);
    if (reference.exitCode !== 0 || head.exitCode !== 0) return { pushed: false, ok: true, reason: 'no-branch', commit: '' };
    branch = netTrim(reference.output).replace(/^refs\/heads\//iu, '');
    commit = netTrim(head.output);
    const tracking = runGit(root, ['rev-parse', '-q', '--verify', `refs/remotes/${policy.remote}/${branch}`], [0, 1]);
    if (tracking.exitCode === 0 && netTrim(tracking.output) === commit) return { pushed: false, ok: true, reason: 'up-to-date', commit };
  } catch {
    const reason = 'repository state could not be read';
    writeBrainBackupPushState(root, { at, date, ok: false, remote: policy.remote, reason });
    return { pushed: false, ok: false, reason, commit: '' };
  }
  let outcome;
  try {
    // Exactly one commit to one branch: never --force, never tags or other refs.
    outcome = await runProcess('git', ['-C', root, 'push', '--no-follow-tags', policy.remote, `${commit}:refs/heads/${branch}`], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      timeoutMs: timeoutSeconds * 1000,
      killWholeTree: false,
      outputLimit: 64 * 1024,
    });
  } catch (error) {
    outcome = { exitCode: null, stdout: '', stderr: '', timedOut: false, error };
  }
  const exitCode = outcome.timedOut || outcome.error ? null : outcome.exitCode;
  const stderr = outcome.error ? '' : outcome.stderr;
  if (!outcome.timedOut && exitCode === 0) {
    writeBrainBackupPushState(root, { at, date, ok: true, remote: policy.remote, branch, commit });
    return { pushed: true, ok: true, reason: '', commit };
  }
  let reason = getBrainBackupPushFailureReasonSync(stderr, outcome.timedOut, exitCode, roundHalfEven(timeoutSeconds / 60));
  if (exitCode === null && !outcome.timedOut && stderr === '') reason = 'git could not be started';
  writeBrainBackupPushState(root, { at, date, ok: false, remote: policy.remote, branch, reason });
  return { pushed: false, ok: false, reason, commit: '' };
}

// Get-BrainGeneratedBlock (mirrors inspectPersonNote/inspectPeopleIndex in knowledge-store.mjs).
// `family`, `start`, and `end` are a string or an array of alternatives aligned by index (one entry
// per marker family): a marker line contains any family token, and the block's start and end lines
// must be the start and end of the same alternative.
export function getBrainGeneratedBlock(content, family, start, end) {
  const families = [family].flat();
  const starts = [start].flat();
  const ends = [end].flat();
  const markers = [];
  let offset = 0;
  for (const rawLine of String(content).split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (families.some((item) => line.includes(item))) markers.push({ line, offset });
    offset += rawLine.length + 1;
  }
  if (markers.length === 0) return { state: 'none', problem: '', block: '' };
  if (markers.length === 1) return { state: 'malformed', problem: 'incomplete generated markers', block: '' };
  if (markers.length > 2) return { state: 'malformed', problem: 'duplicated generated markers', block: '' };
  const pairIndex = starts.findIndex((item, index) => markers[0].line === item && markers[1].line === ends[index]);
  if (pairIndex < 0) return { state: 'malformed', problem: 'generated markers are reordered, inline, or not exact', block: '' };
  const blockEnd = markers[1].offset + ends[pairIndex].length;
  return { state: 'block', problem: '', block: content.slice(markers[0].offset, blockEnd) };
}

// Legacy identity markers: the pre-1.0 `kilo-brain` marker lines (and ledger identity) left in the
// targets of the identity data step (restored or synced from a pre-1.0 copy). Returns { count, files }
// with files as `relative (n)` texts in path order.
export function getBrainLegacyIdentityReport(root) {
  root = vaultRoot(root);
  const relatives = [];
  for (const file of listMarkdownFiles(vaultPath(root, 'memory/daily'))) relatives.push(`memory/daily/${path.basename(file)}`);
  relatives.push('memory/threads.md', 'memory/recent-sessions.md', 'memory/processed-daily.json');
  for (const file of listMarkdownFiles(vaultPath(root, 'people'))) relatives.push(`people/${path.basename(file)}`);
  relatives.push('.gitignore');
  let count = 0;
  const files = [];
  for (const relative of relatives) {
    const filePath = vaultPath(root, relative);
    if (!isFile(filePath)) continue;
    const lines = countLegacyIdentityLines(relative, readAllTextLenient(filePath));
    if (lines > 0) {
      count += lines;
      files.push(`${relative} (${lines})`);
    }
  }
  return { count, files };
}

// Get-BrainGeneratedPeopleReport.
export function getBrainGeneratedPeopleReport(root) {
  root = vaultRoot(root);
  const problems = [];
  let blocks = 0;
  const files = listMarkdownFiles(vaultPath(root, 'people')).sort((left, right) => cultureCompare(path.basename(left), path.basename(right)));
  for (const file of files) {
    const name = path.basename(file);
    const relative = `people/${name}`;
    const content = readAllTextLenient(file);
    const isIndex = name.toLowerCase() === '_index.md';
    const own = isIndex
      ? getBrainGeneratedBlock(content, PEOPLE_INDEX_FAMILIES, PEOPLE_INDEX_MARKERS.map((pair) => pair.start), PEOPLE_INDEX_MARKERS.map((pair) => pair.end))
      : getBrainGeneratedBlock(content, PERSON_FAMILIES, PERSON_MARKERS.map((pair) => pair.start), PERSON_MARKERS.map((pair) => pair.end));
    const foreignFamilies = isIndex ? PERSON_FAMILIES : PEOPLE_INDEX_FAMILIES;
    if (foreignFamilies.some((item) => content.includes(item))) { problems.push(`${relative}: contains a marker that belongs to another generated block`); continue; }
    if (own.state === 'malformed') { problems.push(`${relative}: ${own.problem}`); continue; }
    if (own.state === 'block') {
      try { assertBrainSafePersistentText(own.block, `${relative} generated block`); }
      catch (error) { problems.push(`${relative}: ${error.message}`); continue; }
      if (!isIndex) blocks += 1;
    }
  }
  return { blocks, problems };
}

export function getBrainSha256(filePath) {
  return sha256File(filePath);
}
