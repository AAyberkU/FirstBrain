// Fast (DEV overlay) policy of the doctor. The Fast
// route may add, replace, or remove any package-managed install path without changing the official
// version; the doctor accepts overlaid bytes only when they match the hash-bound ledger validated here.
import path from 'node:path';
import {
  exists,
  isFile,
  isNullOrWhiteSpace,
  isPlainObject,
  NET_DIGIT,
  NET_END,
  psCne,
  psGet,
  psGetPath,
  psInt,
  psLong,
  psNe,
  psParseDateTimeOffset,
  psString,
  psTruthy,
  sha256Text,
  toLowerInvariant,
  vaultRoot,
} from './compat.mjs';
import { assertBrainNoReparseAncestors, readBrainJson, testBrainExactProperties } from './brain-common.mjs';
import { PREFIX } from '../lib/identity.mjs';

export const BRAIN_DEV_OVERLAY_RELATIVE = '.brain/runtime/state/dev-overlay.json';
export const BRAIN_DEV_OVERLAY_PENDING_RELATIVE = '.brain/runtime/state/dev-overlay-pending.json';
const SHA256 = new RegExp(`^[a-f0-9]{64}${NET_END}`, 'u');
const SEGMENT = new RegExp(`^[A-Za-z0-9._@+ -]+${NET_END}`, 'u');

// Test-BrainFastManagedPath.
export function testBrainFastManagedPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 400) return false;
  for (const segment of value.split('/')) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..' || segment.endsWith(' ') || segment.endsWith('.') || segment.startsWith(' ')) return false;
  }
  let managed = value === 'AGENTS.md' || value === 'CLAUDE.md';
  for (const prefix of ['.kilo/', '.claude/', '.brain/runtime/', '.brain/managed/']) if (value.startsWith(prefix)) managed = true;
  if (!managed) return false;
  const lower = value.toLowerCase();
  if (lower === '.claude/settings.local.json' || lower === '.brain/managed/installed-manifest.json' || lower === '.brain/runtime/version') return false;
  if (lower.startsWith('.brain/runtime/state/') && value !== '.brain/runtime/state/.gitkeep') return false;
  return true;
}

// Get-BrainDevOverlayActivation: the doctor modules under .brain/runtime/doctor/ count as doctor
// code, not as a runtime module.
export function getBrainDevOverlayActivation(paths = [], configChanged = false) {
  const runtimeModule = (item) => /^\.brain\/runtime\//u.test(item)
    && !/^\.brain\/runtime\/(claude|doctor)\//u.test(item)
    && !/^\.brain\/runtime\/(README\.md|VERSION|state\/)/u.test(item);
  const kilo = paths.filter((item) => /^\.kilo\//u.test(item) || item === 'AGENTS.md' || runtimeModule(item));
  const claudeSession = paths.filter((item) => item === 'AGENTS.md' || item === 'CLAUDE.md' || /^\.claude\//u.test(item));
  const claudeHook = paths.filter((item) => /^\.brain\/runtime\/claude\//u.test(item) || runtimeModule(item));
  const lines = [];
  if (kilo.length > 0 || configChanged) lines.push('Kilo: restart Kilo without --pure to load the changed files (a plugin change also needs a fresh healthy plugin record).');
  if (claudeSession.length > 0) lines.push('Claude Code: start a new session to load changed instruction files, skills, and settings.');
  if (paths.includes('.claude/settings.json')) lines.push('Claude Code: .claude/settings.json (hooks and permissions) is read only at session start; a new Claude Code session is required before the change applies.');
  if (claudeHook.length > 0 || configChanged) lines.push('Claude Code: changed adapter and runtime code and configuration take effect on the next hook invocation.');
  if (paths.some((item) => /^\.brain\/runtime\/doctor\//u.test(item) || item === '.brain/managed/scripts/brain-doctor.mjs')) {
    lines.push('Doctor: changed doctor code runs on the next doctor invocation.');
  }
  if (paths.some((item) => item === '.brain/managed/scripts/brain-checkpoint.mjs')) {
    lines.push('Checkpoint script: takes effect on its next invocation.');
  }
  return lines;
}

function nullish(value) {
  return value === null || value === undefined;
}

// Get-BrainDevOverlayDigest.
export function getBrainDevOverlayDigest(files = [], dataSteps = []) {
  const lines = files.map((entry) => {
    const base = nullish(psGet(entry, 'baseSha256')) ? '-' : psString(psGet(entry, 'baseSha256'));
    const target = nullish(psGet(entry, 'targetSha256')) ? '-' : psString(psGet(entry, 'targetSha256'));
    const size = nullish(psGet(entry, 'targetSize')) ? '-' : psString(psLong(psGet(entry, 'targetSize')));
    return `file\t${psString(psGet(entry, 'path'))}\t${base}\t${target}\t${size}`;
  });
  for (const step of dataSteps) lines.push(`step\t${psString(psGet(step, 'id'))}\t${psString(psGet(step, 'specSha256'))}`);
  return sha256Text(`${lines.join('\n')}\n`);
}

// Test-BrainJsonInteger ([int] or [long] after ConvertFrom-Json).
export function testBrainJsonInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function asArray(value) {
  if (nullish(value)) return [];
  return Array.isArray(value) ? value : [value];
}

const APPLIED_UTC = new RegExp(`^${NET_DIGIT}{4}-${NET_DIGIT}${NET_DIGIT}-${NET_DIGIT}${NET_DIGIT}T${NET_DIGIT}${NET_DIGIT}:${NET_DIGIT}${NET_DIGIT}:${NET_DIGIT}${NET_DIGIT}(\\.${NET_DIGIT}+)?Z${NET_END}`, 'u');
const SOURCE_COMMIT = new RegExp(`^[a-f0-9]{40,64}${NET_END}`, 'u');
const STEP_ID = new RegExp(`^[a-z0-9][a-z0-9.-]{0,63}${NET_END}`, 'u');

// Assert-BrainDevOverlay: validates the schema 2 ledger against the exact installed manifest bytes.
// Returns null when no overlay is active; a pending transaction or any invalid ledger throws.
export function assertBrainDevOverlay(targetRoot, manifest, manifestSha256, { requireOverlay = false, allowVerifyPending = false } = {}) {
  targetRoot = vaultRoot(targetRoot);
  const pending = path.join(targetRoot, ...BRAIN_DEV_OVERLAY_PENDING_RELATIVE.split('/'));
  const ledgerPath = path.join(targetRoot, ...BRAIN_DEV_OVERLAY_RELATIVE.split('/'));
  for (const item of [pending, ledgerPath]) assertBrainNoReparseAncestors(item);
  let verifyPendingRevision = null;
  if (exists(pending)) {
    let pendingValue = null;
    if (allowVerifyPending) { try { pendingValue = readBrainJson(pending); } catch { pendingValue = null; } }
    if (nullish(pendingValue) || psCne(psGet(pendingValue, 'operation'), 'verify')
      || (psString(psGet(pendingValue, 'revisionSha256')) !== '' && !SHA256.test(psString(psGet(pendingValue, 'revisionSha256'))))) {
      throw new Error('DEV overlay pending transaction requires explicit recovery (local-update.mjs --mode rollback).');
    }
    verifyPendingRevision = psString(psGet(pendingValue, 'revisionSha256'));
  }
  if (!isFile(ledgerPath)) {
    if (exists(ledgerPath)) throw new Error('DEV overlay ledger is not a regular file.');
    if (verifyPendingRevision !== null && verifyPendingRevision !== '') throw new Error('DEV overlay pending verification expects a ledger that is missing.');
    if (requireOverlay) throw new Error('DEV overlay ledger is missing.');
    return null;
  }
  const ledger = readBrainJson(ledgerPath);
  if (!testBrainExactProperties(ledger, ['schemaVersion', 'package', 'officialVersion', 'baseManifestSha256', 'revisionSha256', 'previousRevisionSha256', 'layer', 'appliedUtc', 'status', 'source', 'testGate', 'files', 'dataSteps'])
    || !testBrainJsonInteger(ledger.schemaVersion) || psNe(ledger.schemaVersion, 2) || psCne(ledger.package, PREFIX)
    || psCne(ledger.officialVersion, psString(psGet(manifest, 'version'))) || psCne(ledger.status, 'active') || psCne(ledger.baseManifestSha256, manifestSha256)) {
    throw new Error('DEV overlay ledger identity or official base manifest is invalid.');
  }
  if (!testBrainJsonInteger(ledger.layer) || psInt(ledger.layer) < 1
    || (psString(ledger.previousRevisionSha256) !== '' && !SHA256.test(psString(ledger.previousRevisionSha256)))
    || !testBrainExactProperties(ledger.source, ['commit', 'dirty', 'treeSha256']) || typeof ledger.source.commit !== 'string'
    || (psString(ledger.source.commit) !== '' && !SOURCE_COMMIT.test(psString(ledger.source.commit))) || typeof ledger.source.dirty !== 'boolean'
    || !SHA256.test(psString(ledger.source.treeSha256))) {
    throw new Error('DEV overlay layer or source identity is invalid.');
  }
  if (!testBrainExactProperties(ledger.testGate, ['gate', 'override']) || !['full', 'quick', 'minimal', 'skipped'].includes(psString(ledger.testGate.gate))
    || !['none', 'skip-tests', 'skip-slow-tests'].includes(psString(ledger.testGate.override))) {
    throw new Error('DEV overlay test-gate record is invalid.');
  }
  if (typeof ledger.appliedUtc !== 'string' || !APPLIED_UTC.test(ledger.appliedUtc)) throw new Error('DEV overlay application time is invalid.');
  let applied;
  try { applied = psParseDateTimeOffset(ledger.appliedUtc); }
  catch { throw new Error('DEV overlay application time cannot be parsed.'); }
  if (applied > Date.now() + 5 * 60_000) throw new Error('DEV overlay application time is in the future.');
  for (const name of ['files', 'dataSteps']) {
    const value = ledger[name];
    if (nullish(value) || (!Array.isArray(value) && !isPlainObject(value))) throw new Error(`DEV overlay ${name} must be an array.`);
  }
  const records = new Map();
  for (const record of asArray(psGet(manifest, 'files'))) records.set(toLowerInvariant(psString(psGet(record, 'path'))), record);
  let previous = '';
  const seen = new Set();
  for (const entry of asArray(ledger.files)) {
    if (!testBrainExactProperties(entry, ['path', 'baseSha256', 'targetSha256', 'targetSize'])) throw new Error('DEV overlay file record shape is invalid.');
    const relative = psString(entry.path);
    if (typeof entry.path !== 'string' || !testBrainFastManagedPath(relative)) throw new Error(`DEV overlay path is not an overlayable managed path: ${relative}`);
    if (previous >= relative || seen.has(toLowerInvariant(relative))) throw new Error(`DEV overlay path is not strictly ordered and unique: ${relative}`);
    previous = relative;
    seen.add(toLowerInvariant(relative));
    const base = entry.baseSha256;
    const target = entry.targetSha256;
    const record = records.get(toLowerInvariant(relative));
    if (record !== undefined) {
      if (psString(psGet(record, 'path')) !== relative || typeof base !== 'string' || base !== toLowerInvariant(psString(psGet(record, 'sha256')))) {
        throw new Error(`DEV overlay record does not match the official managed baseline: ${relative}`);
      }
    } else if (!nullish(base)) {
      throw new Error(`DEV overlay base is recorded for a path outside the official manifest: ${relative}`);
    }
    if (nullish(target)) {
      if (nullish(base) || !nullish(entry.targetSize)) throw new Error(`DEV overlay removal record is invalid: ${relative}`);
    } else if (typeof target !== 'string' || !SHA256.test(target) || target === base || !testBrainJsonInteger(entry.targetSize) || psLong(entry.targetSize) < 0) {
      throw new Error(`DEV overlay target record is invalid: ${relative}`);
    }
  }
  const stepSeen = new Set();
  for (const step of asArray(ledger.dataSteps)) {
    if (!testBrainExactProperties(step, ['id', 'specSha256']) || typeof step.id !== 'string' || !STEP_ID.test(psString(step.id))
      || !SHA256.test(psString(step.specSha256)) || stepSeen.has(toLowerInvariant(psString(step.id)))) {
      throw new Error('DEV overlay data-step record is invalid.');
    }
    stepSeen.add(toLowerInvariant(psString(step.id)));
  }
  if (asArray(ledger.files).length + asArray(ledger.dataSteps).length < 1) throw new Error('DEV overlay ledger records no change.');
  if (psCne(ledger.revisionSha256, getBrainDevOverlayDigest(asArray(ledger.files), asArray(ledger.dataSteps)))) throw new Error('DEV overlay revision digest is invalid.');
  if (verifyPendingRevision !== null && verifyPendingRevision !== psString(ledger.revisionSha256)) throw new Error('DEV overlay pending verification does not belong to the active ledger.');
  return ledger;
}

export function overlayFiles(overlay) {
  return asArray(overlay?.files);
}

export function overlayDataSteps(overlay) {
  return asArray(overlay?.dataSteps);
}

// Get-BrainExpectedManagedState: official records with overlay replacements, additions, and removals
// applied (null means the path must be absent). Keys compare case-insensitively; the first spelling
// is kept.
export function getBrainExpectedManagedState(manifest, overlay = null) {
  const state = new Map();
  const set = (key, value) => {
    const folded = toLowerInvariant(key);
    const existing = state.get(folded);
    state.set(folded, { path: existing ? existing.path : key, value });
  };
  for (const record of asArray(psGet(manifest, 'files'))) {
    set(psString(psGet(record, 'path')), { sha256: toLowerInvariant(psString(psGet(record, 'sha256'))), size: psLong(psGet(record, 'size')) });
  }
  if (overlay) {
    for (const entry of overlayFiles(overlay)) {
      if (nullish(entry.targetSha256)) set(psString(entry.path), null);
      else set(psString(entry.path), { sha256: psString(entry.targetSha256), size: psLong(entry.targetSize) });
    }
  }
  return [...state.values()];
}

// Get-BrainInstalledVersionText.
export function getBrainInstalledVersionText(officialVersion, overlay = null) {
  if (isNullOrWhiteSpace(officialVersion)) return 'unknown (installed manifest invalid)';
  if (!overlay) return `${officialVersion} (official release bytes)`;
  const commit = psString(psGetPath(overlay, 'source', 'commit'));
  const commitText = isNullOrWhiteSpace(commit) ? 'unavailable' : `${commit.slice(0, 7)}${psTruthy(psGetPath(overlay, 'source', 'dirty')) ? ' with uncommitted changes' : ''}`;
  return `${officialVersion} + DEV overlay ${psString(psGet(overlay, 'revisionSha256')).slice(0, 8)} (layer ${psString(psGet(overlay, 'layer'))}, source commit ${commitText})`;
}

