// The doctor (Invoke-BrainDoctor and the managed integrity core). Row names, statuses, details, header
// lines, the table layout, and the VERDICT lines are a contract kept from the 0.4.x doctor; tests, the
// Kilo plugin, and the skills read them.
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  canonicalPath,
  readDirectorySorted,
  vaultRoot,
  dotnetUtcNow,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isPathInside,
  isPlainObject,
  localDateText,
  localDateTimeText,
  netTrim,
  MIN_DATE_TIME,
  NET_DIGIT,
  NET_END,
  NET_LINE_END,
  NET_LINE_START,
  NET_SPACE,
  psContains,
  psEq,
  psGet,
  psGetPath,
  psInt,
  psJoinPath,
  psLong,
  psNe,
  psParseDateTimeOffset,
  psParseExactLocalDate,
  psProperty,
  psString,
  readAllTextLenient,
  readRawTrimmed,
  roundHalfEven,
  sha256File,
} from './compat.mjs';
import {
  assertBrainCheckpointPaths,
  assertBrainHybridWorkspaceBoundary,
  assertBrainKiloRuntime,
  assertBrainNoReparseAncestors,
  assertBrainProcessedDailyLedger,
  assertBrainProcessedDailyLedgerMatchesDaily,
  assertBrainSafePersistentText,
  assertBrainValidatedSummaryDocument,
  BRAIN_WORKSPACE_IGNORE_BEGIN,
  BRAIN_WORKSPACE_IGNORE_END,
  getBrainBackupPolicy,
  getBrainBackupVisibility,
  getBrainGeneratedPeopleReport,
  formatBrainBytes,
  getBrainHarnessState,
  getBrainInboxAgeReport,
  getBrainInstructionLinkReport,
  getBrainLegacyIdentityReport,
  getBrainMaintenanceSettings,
  getBrainRulesSizeReport,
  getBrainUnreadableNotesReport,
  getBrainUnsummarizedSessionsReport,
  getBrainRemotePolicyState,
  getBrainSecretsMode,
  getBrainWorkspaceIgnorePlan,
  getBrainWorkspaceSearchCoverage,
  invokeBrainClaudeAdapterVerify,
  listMarkdownFiles,
  readBrainJson,
  invokeBrainGit,
  writeBrainJsonAtomic,
  testBrainAcceptedConfiguration,
  testBrainKiloProjectConfiguration,
} from './brain-common.mjs';
import {
  assertBrainDevOverlay,
  getBrainDevOverlayActivation,
  getBrainExpectedManagedState,
  getBrainInstalledVersionText,
  overlayDataSteps,
  overlayFiles,
} from './dev-overlay.mjs';
import { formatTable } from './table.mjs';
import { LEGACY_PREFIX, PREFIX, WORKSPACE_IGNORE_MARKERS } from '../lib/identity.mjs';

// The official version marker; `.beyin-version` was its name before 1.0.0 (FirstBrain was called
// pre-1.0 identity). The runtime never reads the legacy name; the doctor only reports it.
export const VERSION_MARKER = '.firstbrain-version';
export const LEGACY_VERSION_MARKER = '.beyin-version';
// Health-record identities written before the 1.0.0 rename (until the next Kilo start or Claude
// Code hook refreshes them) are reported as a stale record (WARN), never as malformed. Drop in 1.1.
const PLUGIN_ID = PREFIX;
const LEGACY_PLUGIN_ID = LEGACY_PREFIX;
const CLAUDE_ADAPTER_ID = `${PREFIX}-claude`;
const LEGACY_CLAUDE_ADAPTER_ID = `${LEGACY_PREFIX}-claude`;
const PLUGIN_FILE = `${PREFIX}.mjs`;
const PLUGIN_ENTRY_FILE = `${PREFIX}.js`;
const LEGACY_PLUGIN_FILES = Object.freeze([`${LEGACY_PREFIX}.mjs`, `${LEGACY_PREFIX}.js`]);
import { SUMMARY_BEGIN_MARKER } from './safety.mjs';

export const DOCTOR_CHECK_NAMES = Object.freeze([
  'Current-directory markers',
  'Installed managed manifest',
  'Official version marker',
  'Accepted configuration',
  'Kilo project configuration',
  'Kilo CLI and model catalog',
  'Production plugin',
  'Kilo plugin health',
  'KILO_PURE mode',
  'Claude Code adapter',
  'Claude adapter health',
  'Workspace search coverage',
  'Managed path reparse safety',
  'Git ignore safety rules',
  'Portable Markdown folders',
  'DEV overlay ledger',
  'DEV overlay test gate (informational)',
  'DEV overlay plugin restart',
  'Managed file SHA-256',
  'Local Git repository',
  'Workspace repository boundary',
  'Git remote policy',
  'Backup push status',
  'Backup repository visibility',
  'Baseline contains version marker',
  'Working tree status',
  'Runtime-state transcript hygiene',
  'Processed-daily ledger',
  'Legacy identity markers',
  'Compile freshness',
  'Compile catalog size',
  'Generated content and staged-checkpoint privacy',
  'Generated person blocks',
  'Automatic checkpoint limit',
  'Automatic checkpoint status',
  'Rules file size',
  'Instruction links',
  'Inbox note age',
  'Unreadable notes',
  'Unsummarized sessions',
  'Scheduled doctor',
]);

const MANIFEST_VERSION = new RegExp(`^${NET_DIGIT}+\\.${NET_DIGIT}+\\.${NET_DIGIT}+${NET_END}`, 'u');

function row(check, status, detail) {
  return { Check: check, Status: status, Detail: psString(detail) };
}

function filesCount(value) {
  if (value === null || value === undefined) return 0;
  return Array.isArray(value) ? value.length : 1;
}

// Test-BrainManagedIntegrity: manifest identity and runtime VERSION, the overlay ledger, every managed
// hash (overlay additions and removals included), and the accepted configuration.
export function testBrainManagedIntegrity(root, { allowVerifyPending = false } = {}) {
  const results = [];
  const manifestPath = path.join(root, '.brain', 'managed', 'installed-manifest.json');
  let manifest = null;
  let overlay = null;
  let officialVersion = '';
  try {
    manifest = readBrainJson(manifestPath);
    if (psNe(psGet(manifest, 'package'), PREFIX, { caseSensitive: true }) || psNe(psGet(manifest, 'schemaVersion'), 1)
      || typeof psGet(manifest, 'version') !== 'string' || !MANIFEST_VERSION.test(psGet(manifest, 'version')) || filesCount(psGet(manifest, 'files')) === 0) {
      throw new Error('Installed manifest identity, version, or file list is invalid.');
    }
    officialVersion = psString(psGet(manifest, 'version'));
    const runtimeVersion = path.join(root, '.brain', 'runtime', 'VERSION');
    if (!isFile(runtimeVersion) || readRawTrimmed(runtimeVersion) !== officialVersion) {
      throw new Error('Installed runtime version does not match the official managed manifest.');
    }
    results.push(row('Installed managed manifest', 'PASS', `${filesCount(psGet(manifest, 'files'))} managed payload hashes and runtime version are recorded.`));
  } catch (error) {
    manifest = null;
    results.push(row('Installed managed manifest', 'FAIL', error.message));
  }

  let overlayValid = false;
  try {
    if (manifest === null) throw new Error('Cannot validate DEV overlay without the official installed manifest.');
    overlay = assertBrainDevOverlay(root, manifest, sha256File(manifestPath), { allowVerifyPending });
    overlayValid = true;
    if (overlay !== null) {
      const files = overlayFiles(overlay);
      const overlayPaths = files.map((entry) => psString(entry.path));
      const added = files.filter((entry) => entry.baseSha256 === null || entry.baseSha256 === undefined).length;
      const removed = files.filter((entry) => entry.targetSha256 === null || entry.targetSha256 === undefined).length;
      const changed = overlayPaths.length - added - removed;
      const steps = overlayDataSteps(overlay).length;
      const activation = getBrainDevOverlayActivation(overlayPaths, steps > 0).join(' ');
      results.push(row('DEV overlay ledger', 'PASS', `Installed ${getBrainInstalledVersionText(officialVersion, overlay)}: ${changed} changed, ${added} added, ${removed} removed path(s), ${steps} data step(s); official version remains ${officialVersion}. ${activation}`));
    } else {
      results.push(row('DEV overlay ledger', 'PASS', 'No DEV overlay is active.'));
    }
    if (overlay !== null) {
      const override = psString(psGetPath(overlay, 'testGate', 'override'));
      const gate = psString(psGetPath(overlay, 'testGate', 'gate'));
      let gateText;
      if (override === 'skip-tests') {
        gateText = gate === 'skipped'
          ? 'The latest Fast layer was applied with --skip-tests: no source test gate ran (explicit user-approved override).'
          : `The latest Fast layer was applied with --skip-tests: only the ${gate} test gate ran (explicit user-approved override).`;
      } else if (override === 'skip-slow-tests') {
        gateText = `The latest Fast layer was applied with --skip-slow-tests: only the ${gate} test gate ran (explicit user-approved override).`;
      } else {
        gateText = `The latest Fast layer passed the ${gate} source test gate.`;
      }
      results.push(row('DEV overlay test gate', 'INFO', gateText));
    }
  } catch (error) {
    overlay = null;
    results.push(row('DEV overlay ledger', 'FAIL', error.message));
  }

  if (manifest !== null) {
    const failures = [];
    for (const { path: relative, value: expected } of getBrainExpectedManagedState(manifest, overlayValid ? overlay : null)) {
      const candidate = psJoinPath(root, relative.replaceAll('/', path.sep));
      if (!isPathInside(root, candidate)) { failures.push(`unsafe path: ${relative}`); continue; }
      try { assertBrainNoReparseAncestors(candidate); }
      catch { failures.push(`reparse: ${relative}`); continue; }
      if (expected === null) {
        if (existsAny(candidate)) failures.push(`removed path present: ${relative}`);
        continue;
      }
      if (!isFile(candidate)) { failures.push(`missing: ${relative}`); continue; }
      if (sha256File(candidate) !== expected.sha256 || statSync(candidate).size !== expected.size) failures.push(`modified: ${relative}`);
    }
    if (failures.length === 0) results.push(row('Managed file SHA-256', 'PASS', 'Every managed payload hash matches its official or validated DEV overlay record.'));
    else results.push(row('Managed file SHA-256', 'FAIL', failures.join('; ')));
  } else {
    results.push(row('Managed file SHA-256', 'FAIL', 'Cannot verify without a valid installed manifest.'));
  }

  try {
    const config = readBrainJson(path.join(root, '.brain', 'config.json'));
    const configFailures = testBrainAcceptedConfiguration(config, officialVersion);
    if (configFailures.length === 0) results.push(row('Accepted configuration', 'PASS', 'All fixed v1 policy invariants and the harness contract are satisfied.'));
    else results.push(row('Accepted configuration', 'FAIL', configFailures.join('; ')));
  } catch (error) {
    results.push(row('Accepted configuration', 'FAIL', error.message));
  }
  return { manifest, overlay, officialVersion, results };
}

function existsAny(candidate) {
  try { statSync(candidate); return true; } catch { return false; }
}

// Get-DoctorUtc: [DateTimeOffset]::Parse(value, InvariantCulture) as epoch milliseconds.
function doctorUtc(value) {
  return psParseDateTimeOffset(value, 2);
}

function minutesSince(epochMs) {
  return (Date.now() - epochMs) / 60000;
}

function wholeMinutes(epochMs) {
  return Math.max(0, psInt(Math.floor(minutesSince(epochMs))));
}

// Get-ChildItem -File -Recurse: files of a directory, then its subdirectories, each level in ordinal
// name order.
function listFilesRecursive(directory) {
  const files = [];
  const directories = [];
  for (const entry of readDirectorySorted(directory)) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) directories.push(full);
    else if (isFile(full)) files.push(full);
  }
  return [...files, ...directories.flatMap((child) => listFilesRecursive(child))];
}

const SENSITIVE_STAGED = new RegExp(`(^|/)\\.env(${NET_END}|\\.)|\\.(key|pem|pfx|p12)${NET_END}|settings\\.local\\.json${NET_END}`, 'iu');
const COMPILED_KNOWLEDGE = new RegExp(`${NET_LINE_START}type: compiled-knowledge${NET_SPACE}*${NET_LINE_END}`, 'iu');
const TRANSCRIPT_NAME = /(transcript|messages|chat[-_]?log|conversation)/iu;
const DAILY_NAME = new RegExp(`^${NET_DIGIT}{4}-${NET_DIGIT}{2}-${NET_DIGIT}{2}\\.md${NET_END}`, 'iu');
const LOCAL_DATE = new RegExp(`^${NET_DIGIT}{4}-${NET_DIGIT}{2}-${NET_DIGIT}{2}${NET_END}`, 'iu');
const DETAIL_PART = new RegExp(`^[A-Za-z0-9._-]{1,128}${NET_END}`, 'iu');

function listText(items, limit, format) {
  const shown = items.slice(0, limit).map(format).join('; ');
  return items.length > limit ? `${shown}; and ${items.length - limit} more` : shown;
}

export const SCHEDULED_DOCTOR_STATE_RELATIVE = '.brain/runtime/state/doctor-scheduled.json';
const SCHEDULED_STALE_DAYS = 3;

// The warning-only maintenance rows (decisions: rules diet, doctor additions, scheduled doctor, and
// unsummarized sessions). `options.env`, `options.home`, and `options.now` exist for tests.
export function maintenanceRows(root, config, harnessState, options = {}) {
  const rows = [];
  const push = (check, status, detail) => rows.push({ check, status, detail });
  const settings = getBrainMaintenanceSettings(config);
  const now = options.now ?? Date.now();

  try {
    const rules = getBrainRulesSizeReport(root, settings.rulesWarnBytes);
    const limit = `${Math.round(settings.rulesWarnBytes / 1024)} KB limit (maintenance.rulesWarnBytes ${settings.rulesWarnBytes})`;
    if (!rules.exists) push('Rules file size', 'PASS', 'memory/rules.md does not exist.');
    else if (rules.over) push('Rules file size', 'WARN', `memory/rules.md is ${formatBrainBytes(rules.bytes)}, above the ${limit}. It is loaded into every session: move topic- or project-specific rules to their topic or project note and leave a one-line pointer in memory/rules.md.`);
    else push('Rules file size', 'PASS', `memory/rules.md is ${formatBrainBytes(rules.bytes)}, within the ${limit}.`);
  } catch (error) { push('Rules file size', 'WARN', `memory/rules.md could not be measured: ${error.message}`); }

  try {
    const links = getBrainInstructionLinkReport(root);
    if (links.broken.length === 0) push('Instruction links', 'PASS', `${links.checked} in-vault link(s) and path(s) in ${links.files} instruction file(s) resolve.`);
    else push('Instruction links', 'WARN', `${links.broken.length} of ${links.checked} in-vault link(s) or path(s) in ${links.files} instruction file(s) do not resolve: ${listText(links.broken, 10, (item) => `${item.file} -> ${item.target}`)}.`);
  } catch (error) { push('Instruction links', 'WARN', `Instruction links could not be evaluated: ${error.message}`); }

  try {
    const inbox = getBrainInboxAgeReport(root, settings.inboxMaxAgeDays, now);
    const undated = inbox.undated > 0 ? ` ${inbox.undated} note(s) have no created/date frontmatter or dated file name.` : '';
    if (inbox.old.length === 0) push('Inbox note age', 'PASS', `${inbox.notes} inbox note(s); none is older than ${inbox.maxAgeDays} days.${undated}`);
    else push('Inbox note age', 'WARN', `${inbox.old.length} of ${inbox.notes} inbox note(s) are older than ${inbox.maxAgeDays} days (sort them into a folder or archive them): ${listText(inbox.old, 8, (item) => `${item.path} (${item.ageDays} days)`)}.${undated}`);
  } catch (error) { push('Inbox note age', 'WARN', `Inbox note age could not be evaluated: ${error.message}`); }

  try {
    const notes = getBrainUnreadableNotesReport(root);
    if (notes.problems.length === 0) push('Unreadable notes', 'PASS', `${notes.notes} Markdown note(s) in the portable folders are valid UTF-8 without conflict markers, broken frontmatter, or sync-conflict copies.`);
    else push('Unreadable notes', 'WARN', `${notes.problems.length} file(s) need repair: ${listText(notes.problems, 10, (item) => `${item.path} (${item.reason})`)}.`);
  } catch (error) { push('Unreadable notes', 'WARN', `Notes could not be inspected: ${error.message}`); }

  if (!harnessState.claudeCodeEnabled) {
    push('Unsummarized sessions', 'PASS', 'Not applicable: Claude Code harness disabled.');
  } else {
    try {
      const sessions = getBrainUnsummarizedSessionsReport(root, { env: options.env ?? process.env, home: options.home, now });
      if (!sessions.exists) {
        push('Unsummarized sessions', 'PASS', `No Claude Code project folder exists for this vault yet (${sessions.folder}).`);
      } else if (sessions.uncovered.length === 0) {
        const partial = sessions.partial > 0 ? `; ${sessions.partial} more have a summary cursor and wait for catch-up to confirm them` : '';
        push('Unsummarized sessions', 'PASS', `All ${sessions.total - sessions.active} finished session log(s) from the last ${sessions.cleanupDays} days have a summary cursor or a catch-up record${partial}.`);
      } else {
        push('Unsummarized sessions', 'WARN', `${sessions.uncovered.length} session log(s) from the last ${sessions.cleanupDays} days have no summary cursor and no catch-up record; Claude Code deletes logs after ${sessions.cleanupDays} days: ${listText(sessions.uncovered, 8, (item) => `${item.sessionId.slice(0, 8)} (${item.modified}, ${item.daysLeft} day(s) left)`)}. Session starts summarize ${settings.catchUpSessionsPerRun} per run; to catch up now run node .brain/runtime/claude/brain-claude.mjs backfill --list, then backfill.`);
      }
    } catch (error) { push('Unsummarized sessions', 'WARN', `Session logs could not be inspected: ${error.message}`); }
  }

  try {
    const statePath = path.join(root, ...SCHEDULED_DOCTOR_STATE_RELATIVE.split('/'));
    if (!isFile(statePath)) {
      push('Scheduled doctor', 'PASS', 'No scheduled doctor run is recorded (optional; brain-doctor.mjs --mode register-schedule sets one up).');
    } else {
      const state = readBrainJson(statePath);
      const at = doctorUtc(psGet(psGet(state, 'lastRun'), 'at'));
      const problems = psGet(psGet(state, 'lastRun'), 'problems');
      const count = Array.isArray(problems) ? problems.length : 0;
      const when = localDateTimeText(new Date(at));
      if (now - at > SCHEDULED_STALE_DAYS * 86_400_000) push('Scheduled doctor', 'WARN', `The last scheduled doctor run was at ${when}, more than ${SCHEDULED_STALE_DAYS} days ago; check the scheduled task.`);
      else push('Scheduled doctor', 'PASS', `The last scheduled doctor run was at ${when} with ${count} problem row(s).`);
    }
  } catch (error) { push('Scheduled doctor', 'WARN', `Scheduled doctor state could not be read: ${error.message}`); }
  return rows;
}

// Invoke-BrainDoctor. `write` receives each printed line (default: stdout).
export async function invokeBrainDoctor({ targetRoot, mode = 'Verify', harness = 'Auto', write = (line) => process.stdout.write(`${line}\n`), ...options } = {}) {
  const root = vaultRoot(canonicalPath(targetRoot));
  const agents = path.join(root, 'AGENTS.md');
  const configPath = path.join(root, '.brain', 'config.json');
  const versionPath = path.join(root, VERSION_MARKER);
  const legacyVersionPath = path.join(root, LEGACY_VERSION_MARKER);
  let config = null;
  try { config = readBrainJson(configPath); } catch { config = null; }
  const harnessState = getBrainHarnessState(config, harness);
  const secretsMode = getBrainSecretsMode(config);

  if (mode === 'Plan') {
    write('FirstBrain doctor plan (read-only)');
    write(`Target: ${root}`);
    write('Modes: Verify (all checks), Integrity (manifest, DEV overlay ledger, managed hashes, configuration only).');
    write(`Active harness: ${harnessState.active} (${harnessState.source})`);
    write(`Enabled harnesses: ${harnessState.enabledText}`);
    write(`Secrets mode: ${secretsMode}`);
    for (const name of DOCTOR_CHECK_NAMES) write(`- ${name}`);
    return { healthy: true, mode: 'Plan', harness: harnessState, results: [] };
  }

  const results = [];
  const add = (check, status, detail) => results.push(row(check, status, detail));

  if (isFile(agents) && isFile(configPath)) add('Current-directory markers', 'PASS', 'AGENTS.md and .brain/config.json are present.');
  else add('Current-directory markers', 'FAIL', 'Required root markers are missing.');

  const integrity = testBrainManagedIntegrity(root, { allowVerifyPending: mode === 'Integrity' });
  const integrityResult = new Map(integrity.results.map((item) => [item.Check, item]));
  const { manifest, overlay } = integrity;
  const officialVersion = psString(integrity.officialVersion);
  const installedText = getBrainInstalledVersionText(officialVersion, overlay);
  results.push(integrityResult.get('Installed managed manifest'));

  if (mode === 'Integrity') {
    for (const name of ['DEV overlay ledger', 'DEV overlay test gate', 'Managed file SHA-256', 'Accepted configuration']) {
      if (integrityResult.has(name)) results.push(integrityResult.get(name));
    }
    write('FirstBrain doctor integrity check');
    write(`Target: ${root}`);
    write(`Installed version: ${installedText}`);
    write(formatTable(results));
    const integrityHealthy = results.every((item) => item.Status !== 'FAIL');
    write(integrityHealthy ? 'VERDICT: INTEGRITY PASS' : 'VERDICT: INTEGRITY FAILED');
    return { healthy: integrityHealthy, mode: 'Integrity', harness: harnessState, results, installedVersion: installedText };
  }

  // Deliberately outside a try: an unreadable marker ends the doctor with an error.
  const version = isFile(versionPath) ? readRawTrimmed(versionPath) : '';
  const legacyMarker = isFile(legacyVersionPath);
  if (!isFile(versionPath) && legacyMarker) {
    add('Official version marker', 'FAIL', `Only the pre-1.0 ${LEGACY_VERSION_MARKER} exists (pre-1.0 vault or interrupted upgrade): run update.mjs.`);
  } else if (!isNullOrWhiteSpace(officialVersion) && version === officialVersion) {
    if (legacyMarker) add('Official version marker', 'WARN', `Version marker is exactly ${officialVersion}, but the pre-1.0 ${LEGACY_VERSION_MARKER} still exists; any update.mjs mode completes the upgrade cleanup.`);
    else add('Official version marker', 'PASS', `Version marker is exactly ${officialVersion}.`);
  } else {
    add('Official version marker', 'FAIL', `Expected official '${officialVersion}'; found '${version}'.`);
  }

  results.push(integrityResult.get('Accepted configuration'));

  const kiloDisabled = 'Kilo harness disabled.';
  if (harnessState.kiloEnabled) {
    try {
      const kiloProjectConfig = readBrainJson(path.join(root, '.kilo', 'kilo.json'));
      const kiloFailures = testBrainKiloProjectConfiguration(kiloProjectConfig);
      if (kiloFailures.length === 0) add('Kilo project configuration', 'PASS', 'Sharing and snapshots are off; LSP is enabled and allowed.');
      else add('Kilo project configuration', 'FAIL', kiloFailures.join('; '));
    } catch (error) { add('Kilo project configuration', 'FAIL', error.message); }

    try {
      const kiloStatus = assertBrainKiloRuntime(root, config, !harnessState.kiloActive);
      if (kiloStatus.matches) add('Kilo CLI and model catalog', 'PASS', `Kilo ${kiloStatus.version} (the tested version) and configured model references are available without a model call.`);
      else add('Kilo CLI and model catalog', 'WARN', `Installed Kilo ${kiloStatus.version} differs from the tested ${kiloStatus.tested}; configured model references and project configuration are valid. This is not a failure.`);
    } catch (error) { add('Kilo CLI and model catalog', 'FAIL', error.message); }

    const pluginPath = path.join(root, '.kilo', 'plugin', PLUGIN_FILE);
    const pluginEntryPath = path.join(root, '.kilo', 'plugin', PLUGIN_ENTRY_FILE);
    const legacyPlugins = LEGACY_PLUGIN_FILES.filter((name) => isFile(path.join(root, '.kilo', 'plugin', name)));
    if (legacyPlugins.length > 0) {
      add('Production plugin', 'FAIL', `The pre-1.0 plugin file(s) ${legacyPlugins.map((name) => `.kilo/plugin/${name}`).join(', ')} would load a second plugin; remove them (the 1.0.0 update does).`);
    } else if (isFile(pluginPath) && isFile(pluginEntryPath)) {
      if (statSync(pluginPath).size > 0 && statSync(pluginEntryPath).size > 0) add('Production plugin', 'PASS', 'Required implementation and Kilo 7.8.1 entry are present and non-empty.');
      else add('Production plugin', 'FAIL', 'Required implementation or entry is empty.');
    } else {
      add('Production plugin', 'FAIL', 'Required .mjs implementation or .js Kilo entry is missing.');
    }
  } else {
    for (const name of ['Kilo project configuration', 'Kilo CLI and model catalog', 'Production plugin']) add(name, 'PASS', kiloDisabled);
  }

  const healthPath = path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json');
  if (!harnessState.kiloEnabled) {
    let detail = kiloDisabled;
    try {
      if (isFile(healthPath)) {
        const disabledHealth = readBrainJson(healthPath);
        if (psEq(psGet(disabledHealth, 'status'), 'disabled', { caseSensitive: true }) && psEq(psGet(disabledHealth, 'code'), 'HARNESS_DISABLED', { caseSensitive: true })) {
          detail = 'Kilo harness disabled; the plugin recorded HARNESS_DISABLED.';
        }
      }
    } catch { /* the default detail stays */ }
    add('Kilo plugin health', 'PASS', detail);
  } else if (harnessState.kiloActive) {
    try {
      const health = readBrainJson(healthPath);
      const updated = psParseDateTimeOffset(psString(psGet(health, 'updatedAt')));
      const ageMinutes = minutesSince(updated);
      if (psEq(psGet(health, 'plugin'), LEGACY_PLUGIN_ID, { caseSensitive: true })) {
        add('Kilo plugin health', 'WARN', `The plugin health record predates the FirstBrain rename (version '${psString(psGet(health, 'version'))}'); restart Kilo and rerun doctor.`);
      } else {
        if (isNullOrWhiteSpace(officialVersion) || psNe(psGet(health, 'schemaVersion'), 1) || psNe(psGet(health, 'plugin'), PLUGIN_ID)
          || psNe(psGet(health, 'version'), officialVersion, { caseSensitive: true }) || psNe(psGet(health, 'status'), 'healthy') || psNe(psGet(health, 'code'), 'READY')) {
          throw new Error('Plugin health is absent from the healthy READY state.');
        }
        if (ageMinutes < -5 || ageMinutes > 30) throw new Error('Plugin health is stale; restart Kilo and rerun doctor within 30 minutes.');
        add('Kilo plugin health', 'PASS', 'A current healthy plugin startup/operation record is present.');
      }
    } catch (error) { add('Kilo plugin health', 'FAIL', error.message); }
  } else {
    try {
      if (!isFile(healthPath)) throw new Error('no plugin health record exists yet.');
      const health = readBrainJson(healthPath);
      const updated = psParseDateTimeOffset(psString(psGet(health, 'updatedAt')));
      const ageMinutes = wholeMinutes(updated);
      if (psEq(psGet(health, 'schemaVersion'), 1) && psEq(psGet(health, 'plugin'), PLUGIN_ID, { caseSensitive: true })
        && psEq(psGet(health, 'status'), 'healthy', { caseSensitive: true }) && psEq(psGet(health, 'version'), officialVersion, { caseSensitive: true })) {
        add('Kilo plugin health', 'PASS', `Kilo is not the active harness; the last healthy plugin record is ${ageMinutes} minute(s) old.`);
      } else {
        add('Kilo plugin health', 'WARN', `Kilo is not the active harness; the last plugin record is ${psString(psGet(health, 'status'))}/${psString(psGet(health, 'code'))} for version '${psString(psGet(health, 'version'))}', ${ageMinutes} minute(s) old. Restart Kilo before relying on it.`);
      }
    } catch (error) {
      add('Kilo plugin health', 'WARN', `Kilo is not the active harness; ${error.message} Restart Kilo before relying on it.`);
    }
  }

  if (!harnessState.kiloEnabled) add('KILO_PURE mode', 'PASS', `Not applicable: ${kiloDisabled}`);
  else if (!harnessState.kiloActive) add('KILO_PURE mode', 'PASS', 'Not applicable: Kilo is not the active harness.');
  else if (process.env.KILO_PURE === '1') add('KILO_PURE mode', 'FAIL', 'KILO_PURE=1 disables the FirstBrain plugin.');
  else add('KILO_PURE mode', 'PASS', 'KILO_PURE is not disabling external plugins.');

  const claudeDisabled = 'Claude Code harness disabled.';
  if (harnessState.claudeCodeEnabled) {
    try {
      const adapter = await invokeBrainClaudeAdapterVerify(root);
      if (adapter.exitCode === 0 && adapter.statusLine.startsWith('CLAUDE ADAPTER: READY')) {
        add('Claude Code adapter', 'PASS', adapter.statusLine);
      } else {
        const statusDetail = isNullOrWhiteSpace(adapter.statusLine) ? 'no CLAUDE ADAPTER status line was reported' : adapter.statusLine;
        add('Claude Code adapter', 'FAIL', `Adapter self-check exited ${adapter.exitCode}: ${statusDetail}`);
      }
    } catch (error) { add('Claude Code adapter', 'FAIL', error.message); }

    const claudeHealthPath = path.join(root, '.brain', 'runtime', 'state', 'claude-health.json');
    const claudeRole = harnessState.claudeCodeActive ? 'active' : 'not the active harness';
    if (!isFile(claudeHealthPath)) {
      add('Claude adapter health', 'WARN', `Claude Code is ${claudeRole} and no adapter health record exists yet; start a Claude Code session in this vault to create it.`);
    } else {
      try {
        const claudeHealth = readBrainJson(claudeHealthPath);
        if (!isPlainObject(claudeHealth) || !psProperty(claudeHealth, 'status') || !psProperty(claudeHealth, 'code') || !psProperty(claudeHealth, 'stage')
          || !psProperty(claudeHealth, 'updatedAt') || !psProperty(claudeHealth, 'version')
          || psNe(psGet(claudeHealth, 'schemaVersion'), 1)
          || (psNe(psGet(claudeHealth, 'adapter'), CLAUDE_ADAPTER_ID, { caseSensitive: true }) && psNe(psGet(claudeHealth, 'adapter'), LEGACY_CLAUDE_ADAPTER_ID, { caseSensitive: true }))
          || !['healthy', 'pending', 'degraded', 'failed', 'disabled'].includes(psString(psGet(claudeHealth, 'status')))) {
          throw new Error('Claude adapter health record is malformed.');
        }
        const claudeUpdated = psParseDateTimeOffset(psString(psGet(claudeHealth, 'updatedAt')));
        const claudeAge = wholeMinutes(claudeUpdated);
        let claudeSummary = `${psString(psGet(claudeHealth, 'status'))} code=${psString(psGet(claudeHealth, 'code'))} stage=${psString(psGet(claudeHealth, 'stage'))}, ${claudeAge} minute(s) old`;
        const failureProperty = psProperty(claudeHealth, 'lastFailure');
        if (failureProperty && isPlainObject(failureProperty.value)) {
          const claudeFailure = failureProperty.value;
          let failureText = `last failure ${psString(psGet(claudeFailure, 'code'))} at ${psString(psGet(claudeFailure, 'stage'))}`;
          try { failureText += ` (${localDateTimeText(new Date(psParseDateTimeOffset(psString(psGet(claudeFailure, 'at')))))})`; }
          catch { /* the time is optional */ }
          const detailProperty = psProperty(claudeFailure, 'detail');
          if (detailProperty && isPlainObject(detailProperty.value)) {
            const parts = [];
            for (const name of ['reason', 'osCode', 'sessionId']) {
              const part = psProperty(detailProperty.value, name);
              if (part && DETAIL_PART.test(psString(part.value))) parts.push(`${name}=${psString(part.value)}`);
            }
            if (parts.length > 0) failureText += ` [${parts.join(' ')}]`;
          }
          claudeSummary += `; ${failureText}`;
        }
        if (psEq(psGet(claudeHealth, 'adapter'), LEGACY_CLAUDE_ADAPTER_ID, { caseSensitive: true })) {
          add('Claude adapter health', 'WARN', `Claude Code is ${claudeRole}; the adapter health record predates the FirstBrain rename (version '${psString(psGet(claudeHealth, 'version'))}', ${claudeSummary}); start a Claude Code session in this vault to refresh it.`);
        } else if (['degraded', 'failed'].includes(psString(psGet(claudeHealth, 'status')))) {
          add('Claude adapter health', harnessState.claudeCodeActive ? 'FAIL' : 'WARN', `Claude Code is ${claudeRole}; adapter health is ${claudeSummary}.`);
        } else if (psString(psGet(claudeHealth, 'version')) !== officialVersion) {
          add('Claude adapter health', 'WARN', `Claude Code is ${claudeRole}; the adapter health record was written by version '${psString(psGet(claudeHealth, 'version'))}' (${claudeSummary}).`);
        } else {
          add('Claude adapter health', 'PASS', `Claude Code is ${claudeRole}; adapter health is ${claudeSummary}.`);
        }
      } catch (error) {
        add('Claude adapter health', harnessState.claudeCodeActive ? 'FAIL' : 'WARN', `Claude Code is ${claudeRole}; ${error.message}`);
      }
    }

    try {
      const coverage = getBrainWorkspaceSearchCoverage(root);
      if (coverage.uncovered.length > 0) {
        const names = coverage.uncovered.map((name) => `workspace/${name}`).join(', ');
        add('Workspace search coverage', 'WARN', `Root-wide Grep skips these; search them by explicit path: ${names}. Add !/workspace/<name>/ lines to the vault-root .ignore to include them.`);
      } else if (coverage.independent.length === 0) {
        add('Workspace search coverage', 'PASS', 'No independent workspace repository is excluded from root-wide search.');
      } else {
        add('Workspace search coverage', 'PASS', `The vault-root .ignore re-includes all ${coverage.independent.length} independent workspace repositories for root-wide search.`);
      }
    } catch (error) { add('Workspace search coverage', 'WARN', `Workspace search coverage could not be evaluated: ${error.message}`); }
  } else {
    for (const name of ['Claude Code adapter', 'Claude adapter health', 'Workspace search coverage']) add(name, 'PASS', claudeDisabled);
  }

  try {
    for (const managedPath of [root, path.join(root, '.brain'), path.join(root, '.brain', 'runtime'), path.join(root, '.kilo'), path.join(root, '.claude')]) {
      assertBrainNoReparseAncestors(managedPath);
    }
    add('Managed path reparse safety', 'PASS', 'No managed ancestor is a reparse point, junction, or symbolic link.');
  } catch (error) { add('Managed path reparse safety', 'FAIL', error.message); }

  const gitignorePath = path.join(root, '.gitignore');
  const requiredIgnore = ['.env', '.env.*', '*.key', '*.pem', '.brain/runtime/state/*', '!.brain/runtime/state/.gitkeep', BRAIN_WORKSPACE_IGNORE_BEGIN, BRAIN_WORKSPACE_IGNORE_END];
  if (isFile(gitignorePath)) {
    const ignoreLines = readAllTextLenient(gitignorePath).split(/\r\n|\r|\n/u).map((line) => netTrim(line));
    // A complete ownership block of the pre-1.0 marker family also satisfies the marker rules (the
    // `Legacy identity markers` row reports it).
    const legacyBlock = WORKSPACE_IGNORE_MARKERS.slice(1).some((pair) => psContains(ignoreLines, pair.start) && psContains(ignoreLines, pair.end));
    const missingIgnore = requiredIgnore.filter((rule) => !psContains(ignoreLines, rule)
      && !(legacyBlock && (rule === BRAIN_WORKSPACE_IGNORE_BEGIN || rule === BRAIN_WORKSPACE_IGNORE_END)));
    if (missingIgnore.length === 0) add('Git ignore safety rules', 'PASS', 'Credential and runtime-state ignore rules are present.');
    else add('Git ignore safety rules', 'FAIL', `Missing required rules: ${missingIgnore.join(', ')}`);
  } else {
    add('Git ignore safety rules', 'FAIL', '.gitignore is missing.');
  }

  const folders = ['inbox', 'projects', 'areas', 'resources', 'people', 'goals', 'decisions', 'journal', 'knowledge', 'archive', 'memory', 'templates'];
  const missingFolders = folders.filter((folder) => !isDirectory(path.join(root, folder)));
  if (missingFolders.length === 0) add('Portable Markdown folders', 'PASS', 'All twelve portable data folders are present.');
  else add('Portable Markdown folders', 'FAIL', `Missing: ${missingFolders.join(', ')}`);

  results.push(integrityResult.get('DEV overlay ledger'));
  if (integrityResult.has('DEV overlay test gate')) results.push(integrityResult.get('DEV overlay test gate'));

  const pluginOverlay = overlay !== null
    && overlayFiles(overlay).filter((entry) => entry.path === `.kilo/plugin/${PLUGIN_FILE}` && entry.targetSha256 !== null && entry.targetSha256 !== undefined).length === 1;
  if (pluginOverlay && !harnessState.kiloEnabled) {
    add('DEV overlay plugin restart', 'PASS', `The overlay changed the Kilo plugin, but ${kiloDisabled}`);
  } else if (pluginOverlay) {
    try {
      const restarted = readBrainJson(healthPath);
      const startup = psParseDateTimeOffset(psString(psGet(restarted, 'updatedAt')));
      if (psNe(psGet(restarted, 'status'), 'healthy') || psNe(psGet(restarted, 'code'), 'READY')
        || !psContains(['startup', 'idle'], psGet(restarted, 'stage'), { caseSensitive: true })
        || startup < psParseDateTimeOffset(psString(psGet(overlay, 'appliedUtc')))) {
        throw new Error('DEV plugin overlay requires a fresh healthy Kilo restart after Apply.');
      }
      add('DEV overlay plugin restart', 'PASS', 'Plugin health was updated after the DEV overlay was applied.');
    } catch (error) { add('DEV overlay plugin restart', 'FAIL', error.message); }
  } else if (overlay !== null) {
    add('DEV overlay plugin restart', 'PASS', 'No plugin file was changed by this overlay.');
  } else {
    add('DEV overlay plugin restart', 'PASS', 'No plugin overlay is active.');
  }

  results.push(integrityResult.get('Managed file SHA-256'));

  let gitReady = false;
  try {
    const inside = invokeBrainGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (psEq(inside.output, 'true')) { gitReady = true; add('Local Git repository', 'PASS', 'Target is a Git work tree.'); }
    else add('Local Git repository', 'FAIL', 'Git did not identify a work tree.');
  } catch (error) { add('Local Git repository', 'FAIL', error.message); }

  if (gitReady) {
    try {
      const ignorePlan = getBrainWorkspaceIgnorePlan(root);
      if (ignorePlan.changed && ignorePlan.blocked.length === 0) {
        const parts = [];
        if (ignorePlan.added.length > 0) parts.push(`new repositories: ${ignorePlan.added.join(', ')}`);
        if (ignorePlan.removed.length > 0) parts.push(`removed repositories: ${ignorePlan.removed.join(', ')}`);
        if (ignorePlan.legacyMarkers) parts.push('pre-1.0 kilo-brain markers');
        if (parts.length === 0) parts.push('entry order');
        add('Workspace repository boundary', 'WARN', `The .gitignore ownership block is out of date (${parts.join('; ')}); the next checkpoint updates it automatically.`);
      } else {
        assertBrainHybridWorkspaceBoundary(root);
        add('Workspace repository boundary', 'PASS', 'Independent direct children are explicitly ignored and unindexed; root-owned children remain trackable; no gitlinks exist.');
      }
    } catch (error) { add('Workspace repository boundary', 'FAIL', error.message); }

    try {
      const remoteState = getBrainRemotePolicyState(root, getBrainBackupPolicy(config));
      if (remoteState.ok) add('Git remote policy', 'PASS', remoteState.message);
      else if (remoteState.missing) add('Git remote policy', 'WARN', remoteState.message);
      else add('Git remote policy', 'FAIL', remoteState.message);
    } catch (error) { add('Git remote policy', 'FAIL', error.message); }

    try {
      const committedVersion = netTrim(invokeBrainGit(root, ['show', `HEAD:${VERSION_MARKER}`]).output);
      if (!isNullOrWhiteSpace(officialVersion) && committedVersion === officialVersion) add('Baseline contains version marker', 'PASS', `HEAD contains ${VERSION_MARKER} ${officialVersion}.`);
      else add('Baseline contains version marker', 'FAIL', `HEAD version is '${committedVersion}'.`);
    } catch (error) { add('Baseline contains version marker', 'FAIL', error.message); }

    try {
      const status = invokeBrainGit(root, ['status', '--porcelain']).output;
      if (isNullOrWhiteSpace(status)) add('Working tree status', 'PASS', 'Working tree is clean.');
      else add('Working tree status', 'WARN', 'There are uncommitted local changes; this is allowed between checkpoints.');
    } catch (error) { add('Working tree status', 'FAIL', error.message); }
  } else {
    add('Workspace repository boundary', 'FAIL', 'Cannot inspect workspace ownership without Git.');
    add('Git remote policy', 'FAIL', 'Cannot inspect remotes without Git.');
    add('Baseline contains version marker', 'FAIL', 'Cannot inspect baseline without Git.');
    add('Working tree status', 'FAIL', 'Cannot inspect status without Git.');
  }

  const stateRoot = path.join(root, '.brain', 'runtime', 'state');
  const rawState = isDirectory(stateRoot) ? listFilesRecursive(stateRoot).filter((file) => TRANSCRIPT_NAME.test(path.basename(file))) : [];
  if (rawState.length === 0) add('Runtime-state transcript hygiene', 'PASS', 'No raw-transcript-shaped state filename was found.');
  else add('Runtime-state transcript hygiene', 'FAIL', rawState.map((file) => file.slice(root.length + 1)).join(', '));

  try {
    const ledger = assertBrainProcessedDailyLedgerMatchesDaily(root);
    if (ledger.legacySchema) add('Processed-daily ledger', 'WARN', `${ledger.count} exact processed pairs passed strict schema and daily-provenance validation, but the ledger still carries the pre-1.0 kilo-brain identity; the next compile that records pairs rewrites it.`);
    else add('Processed-daily ledger', 'PASS', `${ledger.count} exact processed pairs passed strict schema and daily-provenance validation.`);
  } catch (error) { add('Processed-daily ledger', 'FAIL', error.message); }

  try {
    const legacy = getBrainLegacyIdentityReport(root);
    if (legacy.count === 0) add('Legacy identity markers', 'PASS', 'No pre-1.0 kilo-brain marker line remains in generated memory, people, the ledger, or .gitignore.');
    else add('Legacy identity markers', 'WARN', `${legacy.count} pre-1.0 kilo-brain marker line(s) in ${legacy.files.join(', ')}: restored or synced from a pre-1.0 copy; the runtime reads them, rewrites regenerated blocks (continuity, person and people-index blocks, the .gitignore block at the next checkpoint, the ledger at the next compile), and keeps legacy summary entries readable; a Fast Plan/Apply from a source checkout renames the rest.`);
  } catch (error) { add('Legacy identity markers', 'WARN', `Legacy identity markers could not be evaluated: ${error.message}`); }

  const compileStatePath = path.join(stateRoot, 'plugin-compile.json');
  let compileState = null;
  try {
    if (isFile(compileStatePath)) compileState = readBrainJson(compileStatePath);
    if (config === null || psNe(psGetPath(config, 'automation', 'compileValidatedMemory'), true)) {
      add('Compile freshness', 'PASS', 'Not applicable: validated-memory compilation is disabled.');
    } else {
      let successDate = '';
      let successAt = MIN_DATE_TIME;
      let lastFailure = null;
      if (compileState !== null) {
        const dateValue = psProperty(compileState, 'lastSuccessfulLocalDate');
        if (dateValue && LOCAL_DATE.test(psString(dateValue.value))) successDate = psString(dateValue.value);
        const atValue = psProperty(compileState, 'lastSuccessfulAt');
        if (atValue && atValue.value !== null && atValue.value !== undefined) successAt = doctorUtc(atValue.value);
        const failureValue = psProperty(compileState, 'lastFailure');
        if (failureValue && failureValue.value !== null && failureValue.value !== undefined) lastFailure = failureValue.value;
      }
      let processed = new Set();
      try {
        for (const item of assertBrainProcessedDailyLedger(root).entries) processed.add(`${psString(psGet(item, 'eventId'))}\0${psString(psGet(item, 'sourceDigest'))}`);
      } catch { processed = new Set(); }
      let oldest = '';
      let waitingFiles = 0;
      let waitingEntries = 0;
      const dailyFiles = listMarkdownFiles(path.join(root, 'memory', 'daily'))
        .filter((file) => DAILY_NAME.test(path.basename(file)) && path.basename(file).slice(0, 10) >= successDate)
        .sort((left, right) => (path.basename(left) < path.basename(right) ? -1 : path.basename(left) > path.basename(right) ? 1 : 0));
      for (const file of dailyFiles) {
        const content = readAllTextLenient(file);
        const count = [...content.matchAll(SUMMARY_BEGIN_MARKER)]
          .filter((match) => !match[1].startsWith('review:') && !processed.has(`${match[1]}\0${match[2]}`)).length;
        if (count === 0) continue;
        if (!oldest) oldest = path.basename(file).slice(0, 10);
        waitingFiles += 1;
        waitingEntries += count;
      }
      const lastText = successDate ? `Last successful compile on ${successDate}` : 'No compile has succeeded yet';
      if (waitingEntries === 0) {
        add('Compile freshness', 'PASS', `${lastText}; no session summary is waiting for compilation.`);
      } else {
        const dayStart = psParseExactLocalDate(oldest);
        const reference = successAt > dayStart ? successAt : dayStart;
        if ((Date.now() - reference) / 3_600_000 <= 48) {
          add('Compile freshness', 'PASS', `${lastText}; ${waitingEntries} session summaries wait for the next run, within 48 hours.`);
        } else {
          const since = successDate ? `since ${successDate}` : 'yet';
          let failureText = 'No compile failure is recorded since then; compilation runs at the first session event after the configured local hour.';
          if (lastFailure !== null && psProperty(lastFailure, 'at')) {
            const failureAt = doctorUtc(psGet(lastFailure, 'at'));
            if (failureAt > successAt) failureText = `Last failure: ${psString(psGet(lastFailure, 'code'))} at ${psString(psGet(lastFailure, 'stage'))} (${localDateText(new Date(failureAt))}).`;
          }
          add('Compile freshness', 'FAIL', `Compilation has not succeeded ${since}; ${waitingEntries} session summaries in ${waitingFiles} daily file(s) are not compiled into knowledge/. ${failureText}`);
        }
      }
    }
  } catch (error) { add('Compile freshness', 'WARN', `Compile state could not be evaluated: ${error.message}`); }

  try {
    const catalogValue = compileState !== null ? psProperty(compileState, 'lastCatalog') : undefined;
    if (!catalogValue || catalogValue.value === null || catalogValue.value === undefined) {
      add('Compile catalog size', 'PASS', 'No compile attempt has measured the concept catalog yet.');
    } else {
      const catalog = catalogValue.value;
      const characters = psLong(psGet(catalog, 'characters'));
      const concepts = psInt(psGet(catalog, 'concepts'));
      const hidden = concepts - psInt(psGet(catalog, 'shownConcepts'));
      const skippedValue = psProperty(compileState, 'lastSkippedKnowledge');
      const skipped = skippedValue && skippedValue.value !== null && skippedValue.value !== undefined ? (Array.isArray(skippedValue.value) ? skippedValue.value.length : 1) : 0;
      const share = psInt(roundHalfEven((characters * 100.0) / 1800000));
      const detail = `The concept catalog is about ${share}% of the compile model window (${concepts} concepts, ${characters} characters)`;
      if (hidden > 0 || skipped > 0) add('Compile catalog size', 'WARN', `${detail}; the last compile left out the ${hidden} least relevant concepts and skipped ${skipped} colliding update(s). Retire or merge stale concepts.`);
      else if (characters > 900000) add('Compile catalog size', 'WARN', `${detail}; above 75% the least relevant concepts are left out.`);
      else add('Compile catalog size', 'PASS', `${detail}.`);
    }
  } catch (error) { add('Compile catalog size', 'WARN', `Compile catalog size could not be evaluated: ${error.message}`); }

  try {
    let privacyCount = 0;
    for (const file of listMarkdownFiles(path.join(root, 'memory', 'daily'))) {
      assertBrainValidatedSummaryDocument(readAllTextLenient(file));
      privacyCount += 1;
    }
    for (const [relative, parts] of [['memory\\recent-sessions.md', ['memory', 'recent-sessions.md']], ['memory\\threads.md', ['memory', 'threads.md']], ['memory\\last-session.md', ['memory', 'last-session.md']]]) {
      const candidate = path.join(root, ...parts);
      if (isFile(candidate)) {
        assertBrainSafePersistentText(readAllTextLenient(candidate), relative);
        privacyCount += 1;
      }
    }
    for (const file of listMarkdownFiles(path.join(root, 'knowledge', 'concepts'))) {
      const content = readAllTextLenient(file);
      if (COMPILED_KNOWLEDGE.test(content)) {
        assertBrainSafePersistentText(content, 'compiled knowledge');
        privacyCount += 1;
      }
    }
    if (gitReady) {
      const stagedNames = invokeBrainGit(root, ['diff', '--cached', '--name-only']).output.split(/\r?\n/u).filter(Boolean);
      if (secretsMode === 'block') {
        const unsafeStaged = stagedNames.filter((name) => SENSITIVE_STAGED.test(name));
        if (unsafeStaged.length > 0) throw new Error(`Sensitive staged paths are forbidden: ${unsafeStaged.join(', ')}`);
      }
      assertBrainCheckpointPaths(root, stagedNames, 'Manual', secretsMode);
    }
    add('Generated content and staged-checkpoint privacy', 'PASS', `${privacyCount} generated files and all staged checkpoint candidates passed content inspection.`);
  } catch (error) { add('Generated content and staged-checkpoint privacy', 'FAIL', error.message); }

  if (isFile(path.join(root, 'memory', 'last-session.md'))) {
    add('Retired continuity file', 'WARN', 'memory/last-session.md is retired: it is no longer written or injected (memory/recent-sessions.md replaced it). Move any notes of your own elsewhere, then delete it.');
  }

  try {
    const peopleReport = getBrainGeneratedPeopleReport(root);
    if (peopleReport.problems.length === 0) add('Generated person blocks', 'PASS', `${peopleReport.blocks} generated person block(s); people/ markers are well-formed with at most one block per file.`);
    else add('Generated person blocks', 'FAIL', `Brain automation skips these files until their markers are repaired: ${peopleReport.problems.join('; ')}`);
  } catch (error) { add('Generated person blocks', 'FAIL', error.message); }

  // Deliberately outside a try: a configuration without the git section ends the doctor.
  if (config !== null && psEq(psGetPath(config, 'git', 'automaticCheckpoint'), true) && psInt(psGetPath(config, 'git', 'maxAutomaticCheckpointsPerLocalDay')) === 1) {
    add('Automatic checkpoint limit', 'PASS', 'Maximum is one successful automatic commit per local day.');
  } else {
    add('Automatic checkpoint limit', 'FAIL', 'The fixed daily maximum is not one.');
  }

  try {
    let pendingCount = 0;
    let checkpointFailure = null;
    if (compileState !== null) {
      const pendingValue = psProperty(compileState, 'pendingCheckpointPaths');
      if (pendingValue && pendingValue.value !== null && pendingValue.value !== undefined) pendingCount = Array.isArray(pendingValue.value) ? pendingValue.value.length : 1;
      const failureValue = psProperty(compileState, 'lastCheckpointFailure');
      if (failureValue && failureValue.value !== null && failureValue.value !== undefined) checkpointFailure = failureValue.value;
    }
    if (pendingCount === 0) {
      add('Automatic checkpoint status', 'PASS', 'No compiled file is waiting for the automatic checkpoint.');
    } else if (checkpointFailure !== null && psProperty(checkpointFailure, 'at')) {
      const failedAt = localDateTimeText(new Date(doctorUtc(psGet(checkpointFailure, 'at'))));
      const messageProperty = psProperty(checkpointFailure, 'message');
      const reason = messageProperty && !isNullOrWhiteSpace(psString(messageProperty.value)) ? `: ${psString(messageProperty.value)}` : '.';
      add('Automatic checkpoint status', 'FAIL', `The automatic checkpoint failed at ${failedAt} (${psString(psGet(checkpointFailure, 'code'))} at ${psString(psGet(checkpointFailure, 'stage'))})${reason} ${pendingCount} compiled file(s) are not committed; it retries at the next session event after the configured local hour.`);
    } else {
      add('Automatic checkpoint status', 'PASS', `${pendingCount} compiled file(s) wait for the next automatic checkpoint; no checkpoint failure is recorded.`);
    }
  } catch (error) { add('Automatic checkpoint status', 'WARN', `Automatic checkpoint status could not be evaluated: ${error.message}`); }

  try {
    let backupStatusPolicy = null;
    try { backupStatusPolicy = getBrainBackupPolicy(config); }
    catch { throw new Error('git.backup is invalid (see Accepted configuration).'); }
    if (backupStatusPolicy === null) {
      add('Backup push status', 'PASS', 'The backup remote is disabled (git.backup absent or not enabled).');
    } else if (!backupStatusPolicy.pushAfterCheckpoint) {
      add('Backup push status', 'WARN', `The backup remote "${backupStatusPolicy.remote}" is enabled but pushAfterCheckpoint is false, so nothing is pushed.`);
    } else {
      const backupStatePath = path.join(stateRoot, 'backup-state.json');
      let lastPush = null;
      if (isFile(backupStatePath)) {
        const lastProperty = psProperty(readBrainJson(backupStatePath), 'lastBackupPush');
        if (lastProperty) lastPush = lastProperty.value;
      }
      if (lastPush === null || lastPush === undefined || !psProperty(lastPush, 'ok') || !psProperty(lastPush, 'at')) {
        add('Backup push status', 'WARN', `No push to the backup remote "${backupStatusPolicy.remote}" is recorded yet; the next checkpoint pushes.`);
      } else {
        const pushedAt = localDateTimeText(new Date(doctorUtc(psGet(lastPush, 'at'))));
        if (psEq(psGet(lastPush, 'ok'), true)) {
          const commitText = psProperty(lastPush, 'commit') ? psString(psGet(lastPush, 'commit')) : null;
          const pushedCommit = commitText === null ? 'unknown' : commitText.slice(0, Math.min(12, commitText.length));
          add('Backup push status', 'PASS', `The last push to "${backupStatusPolicy.remote}" succeeded at ${pushedAt} (commit ${pushedCommit}).`);
        } else {
          const reasonProperty = psProperty(lastPush, 'reason');
          const pushReason = reasonProperty && !isNullOrWhiteSpace(psString(reasonProperty.value)) ? psString(reasonProperty.value) : 'unknown reason';
          add('Backup push status', 'WARN', `The last push to "${backupStatusPolicy.remote}" failed at ${pushedAt}: ${pushReason}. Commits stay local; the next checkpoint retries.`);
        }
      }
    }
  } catch (error) { add('Backup push status', 'WARN', `Backup push status could not be evaluated: ${error.message}`); }

  // Warning only: a public GitHub backup repository exposes the whole brain. `options.runGh(args)`
  // replaces the GitHub CLI in tests.
  try {
    let visibilityPolicy = null;
    try { visibilityPolicy = getBrainBackupPolicy(config); }
    catch { throw new Error('git.backup is invalid (see Accepted configuration).'); }
    const visibility = getBrainBackupVisibility(visibilityPolicy, options.runGh ? { runGh: options.runGh } : {});
    add('Backup repository visibility', visibility.status, visibility.detail);
  } catch (error) { add('Backup repository visibility', 'INFO', `Backup repository visibility could not be evaluated: ${error.message}`); }

  // Maintenance rows: read-only and warning-only, so they never change the verdict.
  for (const item of maintenanceRows(root, config, harnessState, options)) add(item.check, item.status, item.detail);

  write('FirstBrain doctor verification');
  write(`Target: ${root}`);
  write(`Installed version: ${installedText}`);
  write(`Active harness: ${harnessState.active} (${harnessState.source})`);
  write(`Enabled harnesses: ${harnessState.enabledText}`);
  write(`Secrets mode: ${secretsMode}`);
  write(formatTable(results));
  const healthy = results.every((item) => item.Status !== 'FAIL');
  write(healthy ? 'VERDICT: HEALTHY' : 'VERDICT: FAILED');
  return { healthy, mode: 'Verify', harness: harnessState, results, manifest, installedVersion: installedText, generatedAt: dotnetUtcNow() };
}

// --- Scheduled doctor ---------------------------------------------------------------------------------
// `brain-doctor.mjs --mode scheduled` (run daily by the OS scheduler) runs Verify without a terminal,
// records the result in doctor-scheduled.json (check names and statuses only, never detail text), and
// writes a one-shot notice for the next Claude Code session start:
// - a problem notice when FAIL or WARN rows (other than the routine `Working tree status`) exist and the
//   same set was not shown within the last NOTICE_REPEAT_DAYS days (so a lasting problem is repeated
//   weekly, and a new problem is reported at once);
// - a recovery notice when a problem notice was the last one shown and the run is clean.
// The session start claims the notice by renaming it (adapter side, automation.mjs) and records what it
// showed in doctor-notice-shown.json. A pending notice that no longer applies is withdrawn.
export const DOCTOR_NOTICE_RELATIVE = '.brain/runtime/state/doctor-notice.json';
export const DOCTOR_NOTICE_SHOWN_RELATIVE = '.brain/runtime/state/doctor-notice-shown.json';
const ROUTINE_ROWS = new Set(['Working tree status']);
const NOTICE_REPEAT_DAYS = 7;
const NOTICE_TEXT_CHARACTERS = 400;

function statePath(root, relative) {
  return path.join(root, ...relative.split('/'));
}

function readStateJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function problemNoticeText(date, problems) {
  const head = `${date}: ${problems.length} problem row(s): `;
  const tail = '. Run /brain-doctor for details.';
  const names = problems.map((item) => `${item.check} ${item.status}`);
  for (let shown = names.length; shown >= 1; shown -= 1) {
    const text = `${head}${names.slice(0, shown).join(', ')}${shown < names.length ? ', …' : ''}${tail}`;
    if (text.length <= NOTICE_TEXT_CHARACTERS) return text;
  }
  return `${date}: ${problems.length} problem row(s). Run /brain-doctor for details.`;
}

export function scheduledDoctorHarness(config) {
  try {
    if (config !== null && testBrainAcceptedConfiguration(config).length === 0) {
      return psEq(psGetPath(config, 'harnesses', 'claudeCode', 'enabled'), true) ? 'ClaudeCode' : 'Kilo';
    }
  } catch { /* fall through */ }
  return 'ClaudeCode';
}

export async function runScheduledDoctor({ targetRoot, now = () => Date.now(), harness, ...options } = {}) {
  const root = vaultRoot(canonicalPath(targetRoot));
  let config = null;
  try { config = readBrainJson(path.join(root, '.brain', 'config.json')); } catch { config = null; }
  const started = now();
  let problems;
  let healthy = false;
  try {
    const result = await invokeBrainDoctor({ targetRoot: root, mode: 'Verify', harness: harness ?? scheduledDoctorHarness(config), write: () => {}, ...options });
    healthy = result.healthy;
    problems = result.results
      .filter((item) => (item.Status === 'FAIL' || item.Status === 'WARN') && !ROUTINE_ROWS.has(item.Check))
      .map((item) => ({ check: item.Check, status: item.Status }));
  } catch {
    problems = [{ check: 'Doctor run', status: 'FAIL' }];
  }
  const finished = now();
  const fingerprint = createHash('sha256').update(JSON.stringify(problems.map((item) => `${item.check}\u0000${item.status}`).sort()), 'utf8').digest('hex');
  const at = new Date(finished).toISOString();
  writeBrainJsonAtomic(statePath(root, SCHEDULED_DOCTOR_STATE_RELATIVE), {
    schemaVersion: 1,
    lastRun: { at, durationMs: Math.max(0, finished - started), healthy, problems, fingerprint },
  });

  const shown = readStateJson(statePath(root, DOCTOR_NOTICE_SHOWN_RELATIVE));
  const shownAt = Date.parse(shown?.at ?? '');
  const date = localDateText(new Date(finished));
  let notice = null;
  if (problems.length > 0) {
    const recentlyShown = shown?.kind === 'problem' && shown?.fingerprint === fingerprint
      && Number.isFinite(shownAt) && finished - shownAt < NOTICE_REPEAT_DAYS * 86_400_000;
    if (!recentlyShown) notice = { kind: 'problem', text: problemNoticeText(date, problems) };
  } else if (shown?.kind === 'problem') {
    notice = { kind: 'recovery', text: `${date}: the problems reported earlier are fixed; the scheduled doctor found no problem row.` };
  }
  const noticePath = statePath(root, DOCTOR_NOTICE_RELATIVE);
  if (notice) writeBrainJsonAtomic(noticePath, { schemaVersion: 1, ...notice, fingerprint, createdAt: at });
  else rmSync(noticePath, { force: true });
  return { healthy, problems, notice: notice?.kind ?? 'none', durationMs: Math.max(0, finished - started) };
}
