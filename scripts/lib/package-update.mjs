// The Full updater internals (the reviewed migration edge, the external update journal, Apply with
// journaled rollback, Verify, and the crash-safe Finalize commit).
// scripts/update.mjs is the entry point.
//
// Function names, the order of checks, and messages follow the 0.4.x updater, whose journals stay
// readable. Overlay absorption and migration data steps reuse ./package-fast.mjs; release manifests,
// paths, Git, and the install transaction helpers come from ./package-common.mjs.
//
// Behaviour notes (covered by tests):
// - The predecessor version is the `from` of the single reviewed edge in migrations/index.json whose
//   `to` is this package version. Each release supports exactly one edge, so an older vault upgrades
//   release by release (no multi-hop run). With no such edge (or more than one) the message is
//   `Exactly one reviewed migration must exist to <version>.`, because no `from` is known.
// - removeManagedPaths: every listed predecessor managed path is backed up externally, removed by
//   Apply (mutation kind `retire`; directories that became empty are journaled in
//   `removedDirectories` before they are removed), recreated byte-for-byte by rollback, and its
//   deletion is staged by Finalize. Edges up to 0.4.2 (the 0.4.1 -> 0.4.2 edge included) still refuse
//   removals with the 0.4.x message. Plan prints a `Managed removals` line only for an edge with removals.
// - The target lock is the lock directory of enterPackageTargetLock (shared with the Fast route); it is
//   taken after the external roots were checked.
// - Owner identity: Node cannot read another process's start time on Windows. An owner record carries
//   a `beacon` (a named pipe that disappears with its process, see getOwnerBeacon in package-fast.mjs)
//   that decides liveness on Windows. Otherwise an owner is active when its pid is alive (and not this
//   process's own pid, which can only be a reused pid) unless its start time is known to differ by more
//   than a second (Linux /proc, macOS ps) or predates this boot, or (Windows) the live pid now runs a
//   program other than Node.
// - A predecessor vault without the hybrid-workspace helper (.brain/runtime/doctor/brain-common.mjs,
//   which 0.4.2 did not ship) is checked with the hash-verified helper of this release's payload, the
//   code Apply installs.
// - Configuration, journal, and pending-marker JSON is written with JSON.stringify (two-space indent).
//   The migrated .brain/config.json keeps its parsed value and property order; its whitespace layout is
//   not a contract.
// - When a commit appeared but Finalize then failed before it was journaled, the original error is
//   rethrown.
// - Identity (the 0.4.2 -> 1.0.0 move from the pre-1.0 identity to FirstBrain): an edge may declare an
//   `identity` block naming the predecessor package (only `kilo-brain`) and the version-marker move
//   (`.beyin-version` -> `.firstbrain-version`). The predecessor identity is accepted only on the
//   predecessor side (installed manifest, absorbed overlay ledger, HEAD and working marker); every
//   target-side check requires `firstbrain` and `.firstbrain-version`. Daily summary markers and the
//   processed-daily ledger identity are read in both families, and the identity data step is the only
//   step allowed to change `.gitignore` and the ledger. Finalize commits the new marker and the
//   deletion of the old one, writes the new marker last (the commit point), then deletes the old one.
// - Rollback (`--mode rollback`, Applied and Verified states only) restores the journaled bytes like a
//   failed Apply. A data-step file edited after Apply is never overwritten: an identity-step file gets
//   its markers renamed back in place, any other edited file keeps its live bytes; either way a copy of
//   the live bytes is saved beside the backups and a warning names it.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  NET_WHITESPACE_CLASS,
  decodeUtf8Strict,
  dotnetUtcNow,
  compactUtcStamp,
  exists,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isPsObject,
  isReparsePoint,
  joinRelative,
  netTrim,
  newGuidN,
  ordinalIgnoreCaseEquals,
  parentPath,
  psArray,
  psCContains,
  psCne,
  psContains,
  psDouble,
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
  readTextLenient,
  renameNoReplace,
  runGit,
  runProcess,
  sha256Text,
  toLowerInvariant,
} from './compat.mjs';
import { JsonNumber, convertToPackageCanonicalJson } from './canonical-json.mjs';
import {
  FINALIZE_VERSION_RELATIVE_PATH,
  HYBRID_BOUNDARY_HELPER_RELATIVE_PATH,
  LEGACY_PACKAGE_DISPLAY_NAME,
  LEGACY_PACKAGE_NAMES,
  LEGACY_VERSION_MARKER_NAME,
  MINIMUM_CLAUDE_CODE_VERSION,
  PACKAGE_DISPLAY_NAME,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  SUPPORTED_KILO_VERSION,
  VERSION_MARKER_NAME,
  VERSION_MARKER_NAMES,
  assertPackageHybridWorkspaceBoundary,
  assertPackageInstalledPayload,
  assertPackageKiloProjectConfig,
  assertPackageKiloRuntime,
  assertPackageNoRemote,
  assertPackageNoReparseAncestors,
  copyPackageFileCreateNew,
  formatPackageKiloVersionWarning,
  getPackageBackupConfigFailures,
  getPackageCanonicalPath,
  getPackageClaudeCodeStatus,
  getPackageEnabledHarnesses,
  getPackageHarnessConfigFailures,
  getPackageHybridWorkspaceGitIgnoreMigration,
  getPackageKeepWarmConfigFailures,
  getPackageLanguageConfigFailures,
  getPackageMaintenanceConfigFailures,
  getPackageReviewConfigFailures,
  getPackageSearchConfigFailures,
  getPackageSecretsConfigFailures,
  getPackageManagedEntries,
  getPackagePathKey,
  getPackageSha256,
  getPackageTargetVersionMarkers,
  getPackageTransactionRoots,
  getPackageVersionMarkerName,
  invokePackageGit,
  newPackageInstalledManifestContent,
  readPackageJson,
  readPackageVersionMarker,
  resolvePackageRelativePath,
  testPackageLanguageName,
  testPackageManagedInstallPath,
  testPackagePathInside,
  writePackageJsonAtomic,
} from './package-common.mjs';
import {
  FAST_LEDGER_RELATIVE,
  FAST_PENDING_RELATIVE,
  IDENTITY_OPERATION,
  IDENTITY_STEP_ID,
  LEGACY_PROCESSED_DAILY_SCHEMA,
  PROCESSED_DAILY_SCHEMA,
  PsOrderedDictionary,
  convertPackageIdentityMarkers,
  getOwnerBeacon,
  getPackageIdentityFileKind,
  getPackageIdentityLegacyMarkerFiles,
  getPackageDataStepCatalog,
  getPackageFastExpectedState,
  invokePackageDataSteps,
  invokePackageJsonAddProperty,
  processStartedUtc,
  readPackageFastLedger,
  nodeImageNames,
  testOwnerBeaconAlive,
  testOwnerPidReused,
  testOwnerStartedBeforeBoot,
  testProcessAlive,
  utf8Bytes,
} from './package-fast.mjs';

export const UPDATE_PENDING_RELATIVE_PATH = '.brain/runtime/state/package-update-pending.json';
export const UPDATE_LEDGER_RELATIVE_PATH = FAST_LEDGER_RELATIVE;
/** Edges up to this target version predate removal support and keep refusing removeManagedPaths. */
export const UPDATE_LAST_EDGE_WITHOUT_REMOVALS = '0.4.2';

const isWindows = process.platform === 'win32';
const SHA256_PATTERN = /^[a-f0-9]{64}(?=\n?$)/iu;
const GIT_OBJECT_PATTERN = /^[a-f0-9]{40,64}(?=\n?$)/iu;
const VERSION_PATTERN = /^\p{Nd}+\.\p{Nd}+\.\p{Nd}+(?=\n?$)/u;
const MODEL_REFERENCE = new RegExp(`^[A-Za-z0-9._~-]+/[^${NET_WHITESPACE_CLASS}]+(?=\\n?$)`, 'iu');
// Either family (kilo-brain before the 1.0.0 rename, firstbrain after it); a pair never mixes them.
const SUMMARY_MARKER = /^<!-- (kilo-brain|firstbrain):summary-entry:(begin|end) eventId=([a-z0-9:._-]{1,256}) sourceDigest=([a-f0-9]{64}) -->$/u;
const SUMMARY_MARKER_PREFIXES = Object.freeze(['<!-- kilo-brain:summary-entry:', '<!-- firstbrain:summary-entry:']);
/** The first target version whose configuration contract accepts the optional reply language. */
const LANGUAGE_CONTRACT_VERSION = '1.0.0';
const LINE_SPLIT = /\r?\n/u;
const WORKING_COPY_WARNING = /^warning: in the working copy of /iu;
const FIXED_PATHS = ['inbox', 'projects', 'areas', 'resources', 'people', 'goals', 'decisions', 'journal', 'knowledge', 'archive', 'memory', 'templates'];

function fail(message) {
  return new Error(message);
}

function plain(value) {
  return value instanceof JsonNumber ? Number(value.raw) : value;
}

/**
 * The run state of the updater: the reviewed edge, its configuration migration mode, the
 * reviewed data steps, and the mutation counter of the fault hook. resetUpdateState() starts a run.
 */
export const updateState = {
  fromVersion: '',
  dataSteps: [],
  configMode: '',
  addedConfigValues: null,
  removePaths: [],
  identity: null,
  rollbackWarnings: [],
  mutationCounter: 0,
};

export function resetUpdateState() {
  updateState.fromVersion = '';
  updateState.dataSteps = [];
  updateState.configMode = '';
  updateState.addedConfigValues = null;
  updateState.removePaths = [];
  updateState.identity = null;
  updateState.rollbackWarnings = [];
  updateState.mutationCounter = 0;
}

function fromVersion() {
  if (isNullOrWhiteSpace(updateState.fromVersion)) throw fail('The reviewed migration edge is not loaded.');
  return updateState.fromVersion;
}

/** The predecessor package identity of the loaded edge (its identity block, else this package). */
export function getUpdatePredecessorPackage() {
  return updateState.identity !== null ? updateState.identity.fromPackage : PACKAGE_NAME;
}

/** The predecessor version-marker name of the loaded edge (its identity block, else `.firstbrain-version`). */
export function getUpdatePredecessorMarker() {
  return updateState.identity !== null ? updateState.identity.fromVersionMarker : VERSION_MARKER_NAME;
}

/** True when the loaded edge moves the version marker (its identity block names a different marker). */
function markerMoves() {
  return getUpdatePredecessorMarker() !== VERSION_MARKER_NAME;
}

/** True when the loaded edge runs the identity-markers data operation. */
export function getUpdateIdentityStepDeclared() {
  return updateState.dataSteps.some((step) => psArray(step.operations).some((operation) => psString(plain(psGet(operation, 'op'))) === IDENTITY_OPERATION));
}

/** System.Version-like comparison of `major.minor.build` texts. */
export function compareUpdateVersions(left, right) {
  const a = String(left).split('.').map((part) => Number.parseInt(part, 10));
  const b = String(right).split('.').map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? -1) - (b[index] ?? -1);
    if (difference !== 0) return difference;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Shapes and the configuration contract
// ---------------------------------------------------------------------------------------------

export function assertUpdateSamePathSet(expected, actual, name) {
  const expectedSet = new Map();
  for (const value of psArray(expected)) {
    const text = psString(value);
    const key = toLowerInvariant(text);
    if (expectedSet.has(key)) throw fail(`${name} expected path set contains a duplicate: ${text}`);
    expectedSet.set(key, text);
  }
  const actualSet = new Map();
  for (const value of psArray(actual)) {
    const text = psString(value);
    const key = toLowerInvariant(text);
    if (actualSet.has(key)) throw fail(`${name} actual path set contains a duplicate: ${text}`);
    actualSet.set(key, text);
  }
  if (expectedSet.size !== actualSet.size) throw fail(`${name} path count is not the reviewed count.`);
  for (const [key, text] of expectedSet) {
    if (!actualSet.has(key) || actualSet.get(key) !== text) throw fail(`${name} path set does not match the reviewed migration: ${text}`);
  }
}

/** `$Value.PSObject.Properties.Name`: a JSON object's names; a string has Length. */
function propertyNames(value) {
  if (typeof value === 'string') return ['Length'];
  return psKeys(value).map(String);
}

export function assertUpdateExactKeys(value, allowed, name) {
  if (value === null || value === undefined) throw fail(`${name} is missing.`);
  const actual = propertyNames(value);
  const unexpected = actual.filter((item) => !psContains(allowed, item));
  const missing = allowed.filter((item) => !psContains(actual, item));
  if (unexpected.length > 0 || missing.length > 0) throw fail(`${name} contains missing or unsupported properties.`);
}

export function testUpdateHarnessContractVersion(version) {
  const text = psString(version);
  if (!VERSION_PATTERN.test(text)) throw fail(`Unsupported configuration contract version: ${text}`);
  return compareUpdateVersions(text, '0.4.0') >= 0;
}

export function assertUpdateConfigurationValue(config, expectedVersion) {
  // Accepted contracts from 0.4.0 onward include the harnesses block directly after models; earlier
  // (historical) contracts have none. The 0.4.1 contract differs from 0.4.0 only in brainVersion.
  const harnessContract = testUpdateHarnessContractVersion(expectedVersion);
  const topLevel = ['$schema', 'schemaVersion', 'brainVersion', 'scope', 'models'];
  if (harnessContract) topLevel.push('harnesses');
  topLevel.push('automation', 'memory', 'git', 'cloudSync', 'mem0', 'persona', 'paths');
  // The top-level secrets block is optional (the opt-in secrets vault); validated by
  // getPackageSecretsConfigFailures, like the runtime and the doctor accept it.
  if (config !== null && config !== undefined && isPsObject(config) && psProperty(config, 'secrets') !== null) topLevel.push('secrets');
  // The optional reply language (1.0.0 and later); validated by getPackageLanguageConfigFailures.
  const languageContract = compareUpdateVersions(expectedVersion, LANGUAGE_CONTRACT_VERSION) >= 0;
  if (languageContract && config !== null && config !== undefined && isPsObject(config) && psProperty(config, 'language') !== null) topLevel.push('language');
  // The optional maintenance, search, review, and keepWarm blocks (1.0.0 and later: added by Fast changes after
  // the 1.0.0 release and written explicitly by fresh installations since); each is validated like the
  // installer, the runtime, and the doctor validate it, and an upgrade preserves it.
  const optionalBlocks = languageContract && config !== null && config !== undefined && isPsObject(config)
    ? ['maintenance', 'search', 'review', 'keepWarm'].filter((name) => psProperty(config, name) !== null)
    : [];
  topLevel.push(...optionalBlocks);
  assertUpdateExactKeys(config, topLevel, 'Brain configuration');
  const get = (...names) => names.reduce((value, name) => psGet(value, name), config);
  assertUpdateExactKeys(get('scope'), ['work', 'personal'], 'scope configuration');
  assertUpdateExactKeys(get('models'), ['summary', 'compile', 'useExistingKiloAuthentication', 'separateApiKeyAllowed'], 'models configuration');
  assertUpdateExactKeys(get('automation'), ['enabled', 'persistOnSessionBoundary', 'compileValidatedMemory', 'compileLocalHour', 'maxChunksPerIdle', 'compileRetryMaxAttempts', 'compileRetryBackoffMinutes'], 'automation configuration');
  assertUpdateExactKeys(get('memory'), ['candidateQueue', 'persistValidatedSummaries', 'persistCompiledKnowledge', 'rawTranscripts', 'deduplication'], 'memory configuration');
  // git.backup is optional (the opt-in backup remote); validated by getPackageBackupConfigFailures.
  const gitKeys = ['localOnly', 'allowRemote', 'baselineCommitOnInstall', 'manualCommitsRequireExplicitRequest', 'automaticCheckpoint', 'maxAutomaticCheckpointsPerLocalDay'];
  const git = get('git');
  if (git !== null && git !== undefined && psProperty(git, 'backup') !== null) gitKeys.push('backup');
  assertUpdateExactKeys(git, gitKeys, 'Git configuration');
  assertUpdateExactKeys(get('cloudSync'), ['enabled'], 'cloudSync configuration');
  assertUpdateExactKeys(get('mem0'), ['enabled'], 'Mem0 configuration');
  assertUpdateExactKeys(get('persona'), ['enabled'], 'persona configuration');
  assertUpdateExactKeys(get('paths'), FIXED_PATHS, 'paths configuration');

  const failures = [];
  if (psNe(get('schemaVersion'), 1) || psNe(get('brainVersion'), expectedVersion)) failures.push('configuration version');
  if (psNe(get('scope', 'work'), true) || psNe(get('scope', 'personal'), true)) failures.push('full work and personal scope');
  if (psNe(get('models', 'useExistingKiloAuthentication'), true) || psNe(get('models', 'separateApiKeyAllowed'), false)) failures.push('existing Kilo authentication only');
  if (!MODEL_REFERENCE.test(psString(get('models', 'summary'))) || !MODEL_REFERENCE.test(psString(get('models', 'compile')))) failures.push('provider/model references');
  if (harnessContract) for (const harnessFailure of getPackageHarnessConfigFailures(config)) failures.push(harnessFailure);
  if (psNe(get('automation', 'enabled'), true) || psNe(get('automation', 'persistOnSessionBoundary'), true) || psNe(get('automation', 'compileValidatedMemory'), true)) failures.push('automatic summary and compilation');
  if (psInt(get('automation', 'compileLocalHour')) < 0 || psInt(get('automation', 'compileLocalHour')) > 23) failures.push('compile local hour');
  if (psInt(get('automation', 'maxChunksPerIdle')) < 1 || psInt(get('automation', 'maxChunksPerIdle')) > 32) failures.push('bounded idle chunks');
  if (psInt(get('automation', 'compileRetryMaxAttempts')) < 1 || psInt(get('automation', 'compileRetryMaxAttempts')) > 10) failures.push('bounded retry attempts');
  if (psInt(get('automation', 'compileRetryBackoffMinutes')) < 1 || psInt(get('automation', 'compileRetryBackoffMinutes')) > 1440) failures.push('bounded retry backoff');
  if (psNe(get('memory', 'candidateQueue'), false) || psNe(get('memory', 'rawTranscripts'), false) || psNe(get('memory', 'persistValidatedSummaries'), true)
    || psNe(get('memory', 'persistCompiledKnowledge'), true) || psNe(get('memory', 'deduplication'), 'stable-source-id-or-content-digest')) failures.push('memory and privacy policy');
  if (psNe(get('git', 'localOnly'), true) || psNe(get('git', 'allowRemote'), false) || psNe(get('git', 'baselineCommitOnInstall'), true)
    || psNe(get('git', 'manualCommitsRequireExplicitRequest'), true) || psNe(get('git', 'automaticCheckpoint'), true)
    || psInt(get('git', 'maxAutomaticCheckpointsPerLocalDay')) !== 1) failures.push('local Git policy');
  for (const backupFailure of getPackageBackupConfigFailures(config)) failures.push(backupFailure);
  if (psNe(get('cloudSync', 'enabled'), false) || psNe(get('mem0', 'enabled'), false) || psNe(get('persona', 'enabled'), false)) failures.push('v1 exclusions');
  for (const secretsFailure of getPackageSecretsConfigFailures(config)) failures.push(secretsFailure);
  if (languageContract) for (const languageFailure of getPackageLanguageConfigFailures(config)) failures.push(languageFailure);
  if (languageContract) {
    for (const blockFailure of [...getPackageMaintenanceConfigFailures(config), ...getPackageSearchConfigFailures(config), ...getPackageReviewConfigFailures(config), ...getPackageKeepWarmConfigFailures(config)]) failures.push(blockFailure);
  }
  for (const name of FIXED_PATHS) {
    if (psNe(psString(get('paths', name)), name)) { failures.push('fixed v1 paths'); break; }
  }
  if (failures.length > 0) throw fail(`Configuration violates the accepted ${expectedVersion} contract: ${failures.join(', ')}`);
}

/** Compact JSON used only to compare two values for equality. */
function jsonValue(value) {
  return JSON.stringify(value === undefined ? null : value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function getUpdateAbsorbedConfigOperations() {
  const operations = [];
  for (const step of updateState.dataSteps) {
    for (const operation of psArray(step.operations)) {
      if (psString(plain(psGet(operation, 'op'))) === 'json-add-property' && psString(plain(psGet(operation, 'path'))) === '.brain/config.json') operations.push(operation);
    }
  }
  return operations;
}

export function removeUpdateAbsorbedConfigProperties(config) {
  const clone = cloneJson(config);
  for (const operation of getUpdateAbsorbedConfigOperations()) {
    const pointer = psArray(psGet(operation, 'pointer')).map((segment) => psString(plain(segment)));
    let node = clone;
    for (let index = 0; index < pointer.length - 1 && node !== null; index += 1) {
      const property = psProperty(node, pointer[index]);
      node = property !== null && isPsObject(property.value) ? property.value : null;
    }
    if (node !== null) {
      const leaf = psProperty(node, pointer[pointer.length - 1]);
      if (leaf !== null) delete node[leaf.name];
    }
  }
  return clone;
}

export function addUpdateAbsorbedConfigProperties(config) {
  const operations = getUpdateAbsorbedConfigOperations();
  if (operations.length === 0) return config;
  let bytes = utf8Bytes(`${convertToPackageCanonicalJson(config)}\n`);
  for (const operation of operations) bytes = invokePackageJsonAddProperty(bytes, operation, '.brain/config.json');
  return psParseJson(bytes.toString('utf8'));
}

function findKey(object, name) {
  return Object.keys(object).find((key) => ordinalIgnoreCaseEquals(key, name));
}

/**
 * Version-only migration: the source must satisfy the predecessor contract, brainVersion is promoted
 * in place, and every other property keeps its exact value and position. Additive migration: as
 * above, and the reviewed added properties are copied from the hash-verified release payload
 * configuration and inserted directly after models. Version-and-defaults migration (0.4.2 -> 1.0.0):
 * as version-only, and each reviewed `addedWhenAbsent` property the source lacks is inserted with its
 * reviewed value directly after brainVersion (`language: "Turkish"`, because every 0.4.2 vault was
 * instructed to reply in Turkish); a property already present keeps its value.
 */
export function convertToUpdateTargetConfiguration(sourceConfig, migration) {
  void migration;
  const source = cloneJson(sourceConfig);
  // Configuration properties added by reviewed data steps may already exist because a Fast overlay
  // applied the step: the predecessor contract is checked without them and their existing values are
  // preserved (the step adds them only when absent).
  assertUpdateConfigurationValue(removeUpdateAbsorbedConfigProperties(source), fromVersion());
  if (updateState.configMode === 'VersionOnly') {
    const versioned = {};
    for (const [key, value] of Object.entries(source)) versioned[key] = value;
    const versionKey = findKey(versioned, 'brainVersion');
    if (versionKey === undefined) throw fail('The predecessor configuration lacks brainVersion.');
    versioned[versionKey] = PACKAGE_VERSION;
    const promoted = addUpdateAbsorbedConfigProperties(versioned);
    assertUpdateConfigurationValue(promoted, PACKAGE_VERSION);
    const strippedSource = removeUpdateAbsorbedConfigProperties(source);
    const strippedTarget = removeUpdateAbsorbedConfigProperties(promoted);
    if (Object.keys(strippedSource).join('\n') !== Object.keys(strippedTarget).join('\n')) throw fail('Version-only configuration migration changed the property set or order.');
    for (const [key, value] of Object.entries(strippedSource)) {
      if (key === 'brainVersion') continue;
      if (jsonValue(value) !== jsonValue(psGet(strippedTarget, key))) throw fail(`Version-only configuration migration changed a preserved property: ${key}`);
    }
    return promoted;
  }
  if (updateState.configMode === 'VersionAndDefaults') {
    if (updateState.addedConfigValues === null) throw fail('Reviewed default configuration values are not loaded.');
    const versionKey = findKey(source, 'brainVersion');
    if (versionKey === undefined) throw fail('The predecessor configuration lacks brainVersion.');
    const added = [];
    const target = {};
    for (const [key, value] of Object.entries(source)) {
      target[key] = key === versionKey ? PACKAGE_VERSION : value;
      if (key !== versionKey) continue;
      for (const name of updateState.addedConfigValues.keys()) {
        if (findKey(source, name) !== undefined) continue;
        target[name] = cloneJson(updateState.addedConfigValues.get(name));
        added.push(name);
      }
    }
    const promoted = addUpdateAbsorbedConfigProperties(target);
    assertUpdateConfigurationValue(promoted, PACKAGE_VERSION);
    const strippedSource = removeUpdateAbsorbedConfigProperties(source);
    const strippedTarget = removeUpdateAbsorbedConfigProperties(promoted);
    const targetKeys = Object.keys(strippedTarget).filter((key) => !added.includes(key));
    if (Object.keys(strippedSource).join('\n') !== targetKeys.join('\n')) throw fail('Version-and-defaults configuration migration changed the property set or order.');
    for (const [key, value] of Object.entries(strippedSource)) {
      if (key === versionKey) continue;
      if (jsonValue(value) !== jsonValue(psGet(strippedTarget, key))) throw fail(`Version-and-defaults configuration migration changed a preserved property: ${key}`);
    }
    return promoted;
  }
  if (updateState.configMode !== 'Additive') throw fail('The reviewed configuration migration mode is not loaded.');
  if (updateState.addedConfigValues === null) throw fail('Reviewed added configuration values are not loaded.');
  const target = {};
  let anchored = false;
  for (const [key, value] of Object.entries(source)) {
    target[key] = value;
    if (key === 'models') {
      for (const name of updateState.addedConfigValues.keys()) {
        if (findKey(target, name) !== undefined || psProperty(source, name) !== null) throw fail(`The predecessor configuration already contains the added property: ${name}`);
        target[name] = cloneJson(updateState.addedConfigValues.get(name));
      }
      anchored = true;
    }
  }
  if (!anchored) throw fail('The predecessor configuration lacks the models anchor required by the additive migration.');
  const versionKey = findKey(target, 'brainVersion') ?? 'brainVersion';
  target[versionKey] = PACKAGE_VERSION;
  assertUpdateConfigurationValue(target, PACKAGE_VERSION);
  for (const [key, value] of Object.entries(source)) {
    if (key === 'brainVersion') continue;
    if (jsonValue(value) !== jsonValue(psGet(target, key))) throw fail(`Additive configuration migration changed a preserved property: ${key}`);
  }
  return target;
}

// ---------------------------------------------------------------------------------------------
// Harness gates
// ---------------------------------------------------------------------------------------------

/**
 * Runtime gates follow the enabled harnesses of the configuration that will be (or is) installed.
 * Kilo is a hard gate. Claude Code is advisory: a Kilo-only user must be able to upgrade, so a
 * missing, unparseable, or too-old Claude Code CLI is reported as a warning, never a failure.
 */
export function assertUpdateHarnessRuntimeForConfig(packageRoot, config) {
  const enabled = getPackageEnabledHarnesses(config);
  let kiloStatus = null;
  if (enabled.kilo) {
    kiloStatus = assertPackageKiloRuntime(packageRoot, path.join(packageRoot, 'release', 'payload', '.kilo', 'kilo.json'), '', config);
  }
  const claude = enabled.claudeCode ? getPackageClaudeCodeStatus(packageRoot) : null;
  return {
    kilo: enabled.kilo,
    kiloStatus,
    claudeCode: enabled.claudeCode,
    claudeCodeSupported: claude !== null && claude.supported,
    claudeCodeVersion: claude !== null ? psString(claude.version) : '',
    claudeCodeDetail: claude !== null ? psString(claude.detail) : '',
  };
}

export function assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration) {
  const configPath = joinRelative(targetRoot, '.brain/config.json');
  if (state.name === 'Source') {
    const targetConfig = convertToUpdateTargetConfiguration(readPackageJson(configPath), migration);
    return assertUpdateHarnessRuntimeForConfig(packageRoot, targetConfig);
  }
  return assertUpdateHarnessRuntimeForConfig(packageRoot, readPackageJson(configPath));
}

export function formatUpdateHarnessGates(gates) {
  let kilo;
  if (!gates.kilo) kilo = 'Kilo harness disabled (gate skipped)';
  else if (gates.kiloStatus.matches) kilo = `Kilo ${gates.kiloStatus.version} (tested) and configured models verified`;
  else kilo = `Kilo ${gates.kiloStatus.version} (tested: ${SUPPORTED_KILO_VERSION}) and configured models verified`;
  let claude;
  if (!gates.claudeCode) claude = 'Claude Code harness disabled (check skipped)';
  else if (gates.claudeCodeSupported) claude = `Claude Code ${gates.claudeCodeVersion} >= ${MINIMUM_CLAUDE_CODE_VERSION} verified`;
  else claude = 'Claude Code CLI not verified (warning only)';
  const lines = [`Harness gates: ${kilo}; ${claude}.`];
  const kiloWarning = formatPackageKiloVersionWarning(gates.kiloStatus);
  if (kiloWarning) lines.push(kiloWarning);
  if (gates.claudeCode && !gates.claudeCodeSupported) {
    lines.push(`WARNING: Claude Code harness unavailable: ${gates.claudeCodeDetail} The upgrade continues; install Claude Code ${MINIMUM_CLAUDE_CODE_VERSION} or later, or set harnesses.claudeCode.enabled to false. Until then the installed doctor reports the Claude Code adapter as failed. Kilo is unaffected.`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Migration edge
// ---------------------------------------------------------------------------------------------

export function getUpdateAddManagedPaths(migration) {
  if (psProperty(migration, 'addManagedPaths') === null) return [];
  return psArray(psGet(migration, 'addManagedPaths')).map((item) => psString(item));
}

/** The reviewed removals of the loaded edge (always empty for edges up to 0.4.2). */
export function getUpdateRemoveManagedPaths() {
  return [...updateState.removePaths];
}

export function getUpdateReplaceManagedPaths(migration) {
  return psArray(psGet(migration, 'replaceManagedPaths')).map((item) => psString(item));
}

export function getUpdateJournalPath(targetRoot) {
  const roots = getPackageTransactionRoots();
  const folder = path.join(roots.transactions, getPackagePathKey(targetRoot));
  return path.join(folder, `update-${fromVersion()}-to-${PACKAGE_VERSION}.json`);
}

export function assertUpdateExternalRoots(targetRoot) {
  const roots = getPackageTransactionRoots();
  for (const root of [roots.transactions, roots.backups]) {
    assertPackageNoReparseAncestors(root);
    if (ordinalIgnoreCaseEquals(root, targetRoot) || testPackagePathInside(targetRoot, root)) {
      throw fail(`Update transaction state must remain outside the target: ${root}`);
    }
  }
  return roots;
}

/** The reviewed migration edge to this package version, with its data steps and configuration mode. */
export function getUpdateMigration(packageRoot, manifest) {
  const registry = readPackageJson(joinRelative(packageRoot, 'migrations/index.json'));
  if (psNe(psGet(registry, 'schemaVersion'), 1) || psNe(psGet(registry, 'package'), PACKAGE_NAME) || psNe(psGet(registry, 'targetVersion'), PACKAGE_VERSION)) {
    throw fail('Migration registry identity, schema, or target version is invalid.');
  }
  // The edge is the single reviewed migration
  // whose `to` is this package version, and its `from` is the predecessor version.
  const edges = psArray(psGet(registry, 'migrations')).filter((edge) => psEq(psGet(edge, 'to'), PACKAGE_VERSION) && psEq(psGet(edge, 'reviewed'), true));
  if (edges.length !== 1) throw fail(`Exactly one reviewed migration must exist to ${PACKAGE_VERSION}.`);
  const from = psString(psGet(edges[0], 'from'));
  if (!VERSION_PATTERN.test(from) || compareUpdateVersions(from, PACKAGE_VERSION) >= 0) throw fail(`Exactly one reviewed migration must exist from ${from} to ${PACKAGE_VERSION}.`);
  updateState.fromVersion = from;
  const specPath = resolvePackageRelativePath(packageRoot, psString(psGet(edges[0], 'spec')));
  const spec = readPackageJson(specPath);
  if (psNe(psGet(spec, 'schemaVersion'), 1) || psNe(psGet(spec, 'package'), PACKAGE_NAME) || psNe(psGet(spec, 'from'), from) || psNe(psGet(spec, 'to'), PACKAGE_VERSION)) {
    throw fail('Migration spec identity, schema, or version edge is invalid.');
  }
  // Optional predecessor identity: the package was renamed (kilo-brain -> firstbrain) and its version
  // marker moved (.beyin-version -> .firstbrain-version) in 1.0.0. Only the hard-coded predecessor
  // names are accepted, and only for a predecessor version that wrote the legacy marker.
  updateState.identity = null;
  if (psProperty(spec, 'identity') !== null) {
    const identity = psGet(spec, 'identity');
    assertUpdateExactKeys(identity, ['fromPackage', 'fromVersionMarker', 'toVersionMarker'], 'Migration identity contract');
    const fromPackage = psGet(identity, 'fromPackage');
    if (typeof fromPackage !== 'string' || !LEGACY_PACKAGE_NAMES.includes(fromPackage)
      || psGet(identity, 'fromVersionMarker') !== LEGACY_VERSION_MARKER_NAME || psGet(identity, 'toVersionMarker') !== VERSION_MARKER_NAME
      || getPackageVersionMarkerName(from) !== LEGACY_VERSION_MARKER_NAME || getPackageVersionMarkerName(PACKAGE_VERSION) !== VERSION_MARKER_NAME) {
      throw fail('Migration identity contract is invalid.');
    }
    updateState.identity = { fromPackage, fromVersionMarker: LEGACY_VERSION_MARKER_NAME, toVersionMarker: VERSION_MARKER_NAME };
  } else if (getPackageVersionMarkerName(from) !== VERSION_MARKER_NAME) {
    throw fail(`The ${from} to ${PACKAGE_VERSION} migration must declare the predecessor identity block.`);
  }
  const removals = psGet(spec, 'removeManagedPaths');
  updateState.removePaths = [];
  if (compareUpdateVersions(PACKAGE_VERSION, UPDATE_LAST_EDGE_WITHOUT_REMOVALS) <= 0) {
    if (psArray(removals).length !== 0) throw fail(`The ${from} to ${PACKAGE_VERSION} migration does not permit managed path removal.`);
  } else if (!Array.isArray(removals)) {
    throw fail('Migration removeManagedPaths must be an array.');
  }
  // Optional reviewed data steps shared with the Fast route. They are idempotent, so a step a Fast
  // overlay already applied is a no-op here.
  updateState.dataSteps = [];
  if (psProperty(spec, 'dataSteps') !== null) {
    if (!Array.isArray(psGet(spec, 'dataSteps'))) throw fail('Migration dataSteps must be an array.');
    const catalog = getPackageDataStepCatalog(packageRoot);
    const selected = [];
    for (const id of psGet(spec, 'dataSteps')) {
      const step = catalog.filter((item) => item.id === psString(id));
      if (step.length !== 1) throw fail(`Migration data step is not declared in data-steps/index.json: ${psString(id)}`);
      selected.push(step[0]);
    }
    // The identity rename runs last, after every step that may create or change marker files, and only
    // on an edge that declares the predecessor identity.
    const identitySteps = selected.filter((step) => psArray(step.operations).some((operation) => psString(plain(psGet(operation, 'op'))) === IDENTITY_OPERATION));
    if (identitySteps.length > 1 || (identitySteps.length === 1 && (selected.at(-1) !== identitySteps[0] || updateState.identity === null))) {
      throw fail(`Migration data step ${IDENTITY_STEP_ID} must be declared once, last, and only on an edge with a predecessor identity block.`);
    }
    updateState.dataSteps = selected;
  }
  const mutableConfigProperty = psProperty(spec, 'mutableConfig');
  if (mutableConfigProperty === null || mutableConfigProperty.value === null) throw fail('Migration mutable-config contract is missing.');
  const mutableConfig = mutableConfigProperty.value;
  const config = (name) => psGet(mutableConfig, name);
  updateState.addedConfigValues = null;
  updateState.configMode = '';
  if (psProperty(mutableConfig, 'onlyChangedProperty') !== null) {
    // Version-only variant: brainVersion is the only changed property and nothing is added.
    assertUpdateExactKeys(mutableConfig, ['path', 'fromSchemaVersion', 'toSchemaVersion', 'onlyChangedProperty', 'preserveOtherProperties'], 'Migration mutable-config contract');
    if (psCne(config('path'), '.brain/config.json') || psNe(config('fromSchemaVersion'), 1) || psNe(config('toSchemaVersion'), 1)
      || typeof config('onlyChangedProperty') !== 'string' || psCne(config('onlyChangedProperty'), 'brainVersion') || psNe(config('preserveOtherProperties'), true)) {
      throw fail('Migration must change only brainVersion and preserve all other configuration properties.');
    }
    updateState.configMode = 'VersionOnly';
  } else if (psProperty(mutableConfig, 'addedWhenAbsent') !== null) {
    // Version-and-defaults variant: brainVersion changes, and each reviewed default is added (directly
    // after brainVersion) only when the predecessor configuration lacks it.
    assertUpdateExactKeys(mutableConfig, ['path', 'fromSchemaVersion', 'toSchemaVersion', 'changedProperties', 'addedWhenAbsent', 'preserveOtherProperties'], 'Migration mutable-config contract');
    const defaults = config('addedWhenAbsent');
    if (psCne(config('path'), '.brain/config.json') || psNe(config('fromSchemaVersion'), 1) || psNe(config('toSchemaVersion'), 1)
      || !Array.isArray(config('changedProperties')) || config('changedProperties').map(psString).join('\n') !== 'brainVersion'
      || !isPsObject(defaults) || propertyNames(defaults).join('\n') !== 'language' || !testPackageLanguageName(psGet(defaults, 'language'))
      || psNe(config('preserveOtherProperties'), true)) {
      throw fail('Migration must change only brainVersion, add only a valid reply language when it is absent, and preserve all other configuration properties.');
    }
    updateState.addedConfigValues = new Map([['language', psGet(defaults, 'language')]]);
    updateState.configMode = 'VersionAndDefaults';
  } else {
    assertUpdateExactKeys(mutableConfig, ['path', 'fromSchemaVersion', 'toSchemaVersion', 'changedProperties', 'addedProperties', 'addedValuesSource', 'preserveOtherProperties'], 'Migration mutable-config contract');
    if (psCne(config('path'), '.brain/config.json') || psNe(config('fromSchemaVersion'), 1) || psNe(config('toSchemaVersion'), 1)
      || !Array.isArray(config('changedProperties')) || config('changedProperties').map(psString).join('\n') !== 'brainVersion'
      || !Array.isArray(config('addedProperties')) || config('addedProperties').map(psString).join('\n') !== 'harnesses'
      || psCne(config('addedValuesSource'), 'release/payload/.brain/config.json') || psNe(config('preserveOtherProperties'), true)) {
      throw fail('Migration must change only brainVersion, add only harnesses from the release payload configuration, and preserve all other configuration properties.');
    }
    // The added values come from the release payload configuration, whose bytes the release manifest
    // has already hash-verified; they must satisfy the complete target contract.
    const addedSource = readPackageJson(resolvePackageRelativePath(packageRoot, psString(config('addedValuesSource'))));
    assertUpdateConfigurationValue(addedSource, PACKAGE_VERSION);
    const added = new Map();
    for (const name of config('addedProperties')) added.set(psString(name), cloneJson(psGet(addedSource, psString(name))));
    updateState.addedConfigValues = added;
    updateState.configMode = 'Additive';
  }
  // The hash-verified release default configuration must satisfy the complete target contract.
  assertUpdateConfigurationValue(readPackageJson(resolvePackageRelativePath(packageRoot, 'release/payload/.brain/config.json')), PACKAGE_VERSION);
  if (psHas(spec, 'mutableGitIgnore')) {
    const gitIgnore = psGet(spec, 'mutableGitIgnore');
    assertUpdateExactKeys(gitIgnore, ['path', 'fromPolicy', 'toPolicy', 'preserveOtherBytes', 'deriveIndependentWorkspaceChildren'], 'Migration mutable-gitignore contract');
    if (psNe(psGet(gitIgnore, 'path'), '.gitignore') || psNe(psGet(gitIgnore, 'fromPolicy'), 'legacy-workspace-default-deny-v1')
      || psNe(psGet(gitIgnore, 'toPolicy'), 'hybrid-workspace-independent-block-v1') || psNe(psGet(gitIgnore, 'preserveOtherBytes'), true)
      || psNe(psGet(gitIgnore, 'deriveIndependentWorkspaceChildren'), true)) {
      throw fail('Migration mutable-gitignore contract is invalid.');
    }
  }
  if (!psHas(spec, 'processedDailyLedger')) throw fail('Migration processed-daily ledger bootstrap contract is missing.');
  const ledger = psGet(spec, 'processedDailyLedger');
  assertUpdateExactKeys(ledger, ['path', 'sourcePattern', 'preserve', 'requirePresent'], 'Migration processed-daily ledger contract');
  if (psNe(psGet(ledger, 'path'), 'memory/processed-daily.json') || psNe(psGet(ledger, 'sourcePattern'), 'memory/daily/*.md')
    || psNe(psGet(ledger, 'preserve'), 'exact-existing-ledger') || psNe(psGet(ledger, 'requirePresent'), true)) {
    throw fail('Migration processed-daily ledger bootstrap contract is invalid.');
  }
  if (!Array.isArray(psGet(spec, 'replaceManagedPaths'))) throw fail('Migration replaceManagedPaths must be an array.');
  const replacePaths = getUpdateReplaceManagedPaths(spec);
  const replaceKeys = new Set(replacePaths.map((item) => toLowerInvariant(item)));
  let addPaths = [];
  if (psProperty(spec, 'addManagedPaths') !== null) {
    if (!Array.isArray(psGet(spec, 'addManagedPaths'))) throw fail('Migration addManagedPaths must be an array.');
    addPaths = getUpdateAddManagedPaths(spec);
    for (const item of addPaths) {
      if (replaceKeys.has(toLowerInvariant(item))) throw fail(`Migration add path is also a replacement path: ${item}`);
      if (!testPackageManagedInstallPath(item) || psContains(VERSION_MARKER_NAMES, item) || item === '.brain/managed/installed-manifest.json') {
        throw fail(`Migration add path is not a package-managed payload path: ${item}`);
      }
      resolvePackageRelativePath(packageRoot, `release/payload/${item}`);
    }
  }
  // Removals: predecessor managed paths the target release no longer ships.
  if (Array.isArray(removals)) {
    const addKeys = new Set(addPaths.map((item) => toLowerInvariant(item)));
    const seen = new Set();
    for (const value of removals) {
      if (typeof value !== 'string') throw fail(`Migration remove path is not a package-managed path: ${psString(value)}`);
      const key = toLowerInvariant(value);
      if (seen.has(key)) throw fail(`Migration remove path is listed more than once: ${value}`);
      seen.add(key);
      if (replaceKeys.has(key)) throw fail(`Migration remove path is also a replacement path: ${value}`);
      if (addKeys.has(key)) throw fail(`Migration remove path is also an added path: ${value}`);
      if (!testPackageManagedInstallPath(value) || psContains(VERSION_MARKER_NAMES, value) || value === '.brain/managed/installed-manifest.json'
        || ordinalIgnoreCaseEquals(value, '.brain/runtime/VERSION') || toLowerInvariant(value).startsWith('.brain/runtime/state/')) {
        throw fail(`Migration remove path is not a package-managed path: ${value}`);
      }
      resolvePackageRelativePath(packageRoot, `release/payload/${value}`);
      updateState.removePaths.push(value);
    }
  }
  // Predecessor managed set == replaceManagedPaths + removeManagedPaths (checked against the installed
  // manifest); target release managed set == replaceManagedPaths + addManagedPaths.
  const targetManaged = getPackageManagedEntries(manifest).map((entry) => psString(psGet(entry, 'installPath')));
  assertUpdateSamePathSet([...replacePaths, ...addPaths], targetManaged, 'Target release managed');
  return spec;
}

export function getUpdateEntryMap(manifest) {
  const map = new PsOrderedDictionary();
  for (const entry of getPackageManagedEntries(manifest)) map.set(psString(psGet(entry, 'installPath')), entry);
  return map;
}

// ---------------------------------------------------------------------------------------------
// Predecessor state
// ---------------------------------------------------------------------------------------------

/**
 * The hybrid workspace boundary through the target's installed Node helper, or, for a predecessor that
 * predates the Node helper, through the hash-verified helper this release installs (see the header).
 */
const releaseBoundaryModules = new Map();
export async function assertUpdateHybridWorkspaceBoundary(packageRoot, targetRoot) {
  if (isFile(resolvePackageRelativePath(targetRoot, HYBRID_BOUNDARY_HELPER_RELATIVE_PATH))) {
    await assertPackageHybridWorkspaceBoundary(targetRoot);
    return;
  }
  const helper = resolvePackageRelativePath(packageRoot, `release/payload/${HYBRID_BOUNDARY_HELPER_RELATIVE_PATH}`);
  if (!isFile(helper)) throw fail('Hybrid workspace validation requires the installed runtime helper.');
  const url = `${pathToFileURL(helper).href}?sha256=${getPackageSha256(helper)}`;
  if (!releaseBoundaryModules.has(url)) releaseBoundaryModules.set(url, import(url));
  const module = await releaseBoundaryModules.get(url);
  if (typeof module.assertBrainHybridWorkspaceBoundary !== 'function') throw fail('Hybrid workspace validation requires the installed runtime helper.');
  await module.assertBrainHybridWorkspaceBoundary(targetRoot);
}

export function assertUpdateSourceInstalledManifest(targetRoot, migration) {
  const installedPath = joinRelative(targetRoot, '.brain/managed/installed-manifest.json');
  const installed = readPackageJson(installedPath);
  // The predecessor identity of the reviewed edge (kilo-brain for 0.4.2), never this package's name.
  if (psNe(psGet(installed, 'schemaVersion'), 1) || psCne(psGet(installed, 'package'), getUpdatePredecessorPackage()) || psNe(psGet(installed, 'version'), fromVersion())) {
    throw fail('Installed predecessor manifest identity, schema, or version is invalid.');
  }
  const installedSha256 = getPackageSha256(installedPath);
  const records = psArray(psGet(installed, 'files'));
  assertUpdateSamePathSet([...getUpdateReplaceManagedPaths(migration), ...getUpdateRemoveManagedPaths()], records.map((record) => psString(psGet(record, 'path'))), 'Installed predecessor manifest');
  for (const record of records) {
    const expectedHash = toLowerInvariant(psString(psGet(record, 'sha256')));
    if (!SHA256_PATTERN.test(expectedHash) || psLong(psGet(record, 'size')) < 0) throw fail(`Installed predecessor manifest contains an invalid record: ${psString(psGet(record, 'path'))}`);
  }
  // An active DEV overlay is absorbed rather than refused: its ledger must be intact and hash-bound to
  // this exact predecessor manifest, and the current bytes must equal the overlay-expected state.
  const overlay = readPackageFastLedger(targetRoot, installed, installedSha256, { allowLegacy: true, packageName: getUpdatePredecessorPackage() });
  const expected = getPackageFastExpectedState(installed, overlay);
  for (const [relative, value] of expected.state.entries()) {
    const target = resolvePackageRelativePath(targetRoot, psString(relative));
    if (value === null) {
      if (exists(target)) throw fail(`DEV overlay removed path is present: ${relative}`);
      continue;
    }
    if (!isFile(target)) throw fail(`Installed predecessor managed file is missing: ${relative}`);
    if (isReparsePoint(target)) throw fail(`Installed predecessor managed file is a reparse point: ${relative}`);
    if (fs.statSync(target).size !== psLong(value.size)) throw fail(`Installed predecessor managed size mismatch: ${relative}`);
    if (psNe(getPackageSha256(target), psString(value.sha256))) throw fail(`Installed predecessor managed hash mismatch: ${relative}`);
  }
  return { path: installedPath, data: installed, sha256: installedSha256, overlay, expected };
}

/** The `*.md` files of a directory (full names), sorted ordinally. */
function dailyMarkdownFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (entry.isFile() || (entry.isSymbolicLink() && isFile(full))) files.push(full);
  }
  return files.sort();
}

export function getUpdateValidatedDailyPairs(targetRoot) {
  const dailyRoot = resolvePackageRelativePath(targetRoot, 'memory/daily');
  if (!isDirectory(dailyRoot)) throw fail('The daily memory directory is missing.');
  const seen = new Map();
  for (const file of dailyMarkdownFiles(dailyRoot)) {
    assertPackageNoReparseAncestors(file);
    let content;
    try { content = decodeUtf8Strict(fs.readFileSync(file)); } catch { throw fail(`Daily memory is not strict UTF-8: ${file}`); }
    let open = null;
    for (const line of content.split(LINE_SPLIT)) {
      if (!SUMMARY_MARKER_PREFIXES.some((prefix) => line.includes(prefix))) continue;
      const match = SUMMARY_MARKER.exec(line);
      if (match === null) throw fail(`Daily memory contains an invalid summary marker: ${file}`);
      const pair = { family: match[1], eventId: match[3], sourceDigest: match[4] };
      if (match[2] === 'begin') {
        if (open !== null) throw fail(`Daily memory contains a nested summary marker: ${file}`);
        open = pair;
        continue;
      }
      if (open === null || open.eventId !== pair.eventId || open.sourceDigest !== pair.sourceDigest) {
        throw fail(`Daily memory contains an orphan or mismatched summary marker: ${file}`);
      }
      if (open.family !== pair.family) throw fail(`Daily memory contains a summary marker pair that mixes the kilo-brain and firstbrain families: ${file}`);
      const key = `${pair.eventId}\n${pair.sourceDigest}`;
      if (seen.has(key)) throw fail(`Daily memory contains a duplicate validated summary identity: ${pair.eventId}`);
      seen.set(key, { eventId: pair.eventId, sourceDigest: pair.sourceDigest });
      open = null;
    }
    if (open !== null) throw fail(`Daily memory contains an unclosed summary marker: ${file}`);
  }
  const ordered = [...seen.keys()].sort().map((key) => seen.get(key));
  const canonical = ordered.map((pair) => `${pair.eventId}\t${pair.sourceDigest}`).join('\n') + (ordered.length > 0 ? '\n' : '');
  return { pairs: ordered, count: ordered.length, setSha256: sha256Text(canonical) };
}

/** SHA-256 of the canonical JSON of a ledger's `processed` array (identity-independent). */
export function getUpdateProcessedSha256(ledger) {
  return sha256Text(convertToPackageCanonicalJson(psArray(psGet(ledger, 'processed'))));
}

/**
 * The processed-daily ledger shape and its pairs against the validated daily baseline. `schemas` are
 * the accepted `$schema` identities: either family on the predecessor side, only firstbrain once the
 * identity step applied.
 */
export function assertUpdateProcessedDailyLedgerValue(ledger, expected, { allowPendingDaily = false, schemas = [PROCESSED_DAILY_SCHEMA, LEGACY_PROCESSED_DAILY_SCHEMA] } = {}) {
  if (!isPsObject(ledger)) throw fail('Processed-daily ledger root type is invalid.');
  assertUpdateExactKeys(ledger, ['$schema', 'schemaVersion', 'processed'], 'Processed-daily ledger');
  const schema = psGet(ledger, '$schema');
  const schemaVersion = plain(psGet(ledger, 'schemaVersion'));
  const processed = psGet(ledger, 'processed');
  if (typeof schema !== 'string' || !schemas.includes(schema) || typeof schemaVersion !== 'number' || psDouble(schemaVersion) !== 1 || !Array.isArray(processed)) {
    throw fail('Processed-daily ledger identity or types are invalid.');
  }
  if (!allowPendingDaily && processed.length !== psInt(expected.count)) throw fail('Processed-daily ledger pair count does not match the validated daily baseline.');
  const dailyPairs = new Set(expected.pairs.map((pair) => `${psString(pair.eventId)}\n${psString(pair.sourceDigest)}`));
  let priorKey = null;
  for (let index = 0; index < processed.length; index += 1) {
    const entry = processed[index];
    if (!isPsObject(entry)) throw fail('Processed-daily ledger entry type is invalid.');
    assertUpdateExactKeys(entry, ['eventId', 'sourceDigest'], `Processed-daily ledger entry ${index}`);
    const eventId = psGet(entry, 'eventId');
    const sourceDigest = psGet(entry, 'sourceDigest');
    if (typeof eventId !== 'string' || typeof sourceDigest !== 'string') throw fail('Processed-daily ledger entry types are invalid.');
    const key = `${eventId}\n${sourceDigest}`;
    if (priorKey !== null && priorKey >= key) throw fail('Processed-daily ledger entries are not strictly sorted and unique.');
    if (!dailyPairs.has(key)) throw fail('Processed-daily ledger references a missing validated daily identity.');
    if (!allowPendingDaily && (eventId !== expected.pairs[index].eventId || sourceDigest !== expected.pairs[index].sourceDigest)) {
      throw fail('Processed-daily ledger does not exactly match the validated daily baseline.');
    }
    priorKey = key;
  }
}

/** Remote policy, and HEAD's version marker (the marker name that `expectedVersion` writes) is exactly that version. */
export function assertUpdateGitBase(targetRoot, expectedVersion) {
  assertPackageNoRemote(targetRoot);
  const marker = getPackageVersionMarkerName(expectedVersion);
  const headVersion = netTrim(invokePackageGit(targetRoot, ['show', `HEAD:${marker}`]).output);
  if (psNe(headVersion, expectedVersion)) throw fail(`HEAD:${marker} must be exactly ${expectedVersion}.`);
}

/** The predecessor working marker of the loaded edge is exactly `fromVersion`, and a moved-to marker is absent. */
export function assertUpdatePredecessorMarker(targetRoot, message) {
  const markers = getPackageTargetVersionMarkers(targetRoot);
  const predecessor = getUpdatePredecessorMarker() === VERSION_MARKER_NAME ? markers.current : markers.legacy;
  if (psNe(predecessor, fromVersion()) || (markerMoves() && markers.currentPresent)) throw fail(message);
}

export function assertUpdatePredecessorKiloProjectConfig(configPath) {
  const config = readPackageJson(configPath);
  if (psNe(psGet(config, 'share'), 'disabled') || psNe(psGet(config, 'snapshot'), false)) throw fail('Predecessor Kilo project config must keep sharing and snapshots disabled.');
  const keys = propertyNames(config);
  const allowed = ['$schema', 'share', 'snapshot', 'lsp', 'permission'];
  if (keys.filter((key) => !psContains(allowed, key)).length > 0) throw fail('Predecessor Kilo project config contains an unsupported field.');
  const hasLsp = psContains(keys, 'lsp');
  const hasPermission = psContains(keys, 'permission');
  if (hasLsp !== hasPermission) throw fail('Predecessor Kilo project config has a partial LSP policy.');
  if (hasLsp) {
    if (psNe(psGet(config, 'lsp'), true) || psNe(psGet(psGet(config, 'permission'), 'lsp'), 'allow')) throw fail('Predecessor LSP policy is invalid.');
    const permissionKeys = propertyNames(psGet(config, 'permission'));
    if (permissionKeys.length !== 1 || psNe(permissionKeys[0], 'lsp')) throw fail('Predecessor Kilo permission policy is invalid.');
  }
}

/**
 * Create-only gate: every new managed path must be absent, committable (not ignored by the user-owned
 * .gitignore), and untracked before Apply. Existing bytes are never overwritten.
 */
export function assertUpdateAddPathsAbsent(targetRoot, migration, overlayAdded = []) {
  for (const relative of getUpdateAddManagedPaths(migration)) {
    const destination = resolvePackageRelativePath(targetRoot, relative);
    const ignored = invokePackageGit(targetRoot, ['check-ignore', '-q', '--no-index', '--', relative], [0, 1]);
    if (ignored.exitCode === 0) throw fail(`New managed path is ignored by the user-owned .gitignore and could not be committed: ${relative}`);
    // A path an intact DEV overlay already added is replaced from its verified overlay bytes.
    if (psCContains(overlayAdded, relative)) continue;
    if (exists(destination)) throw fail(`New managed path already exists in the target; the upgrade only creates absent paths and never overwrites: ${relative}`);
    const indexed = invokePackageGit(targetRoot, ['ls-files', '--', relative]).output;
    if (!isNullOrWhiteSpace(indexed)) throw fail(`New managed path is already tracked by Brain root Git: ${relative}`);
  }
}

export async function assertUpdateSourceState(packageRoot, targetRoot, migration) {
  assertUpdatePredecessorMarker(targetRoot, `Update source marker ${getUpdatePredecessorMarker()} must be exactly ${fromVersion()}${markerMoves() ? ` and ${VERSION_MARKER_NAME} must not exist yet` : ''}.`);
  const sourceManifest = assertUpdateSourceInstalledManifest(targetRoot, migration);
  const config = readPackageJson(joinRelative(targetRoot, '.brain/config.json'));
  assertUpdateConfigurationValue(config, fromVersion());
  assertUpdatePredecessorKiloProjectConfig(joinRelative(targetRoot, '.kilo/kilo.json'));
  assertUpdateGitBase(targetRoot, fromVersion());
  const hasGitIgnoreMigration = psHas(migration, 'mutableGitIgnore');
  const gitIgnore = hasGitIgnoreMigration ? getPackageHybridWorkspaceGitIgnoreMigration(targetRoot) : null;
  if (!hasGitIgnoreMigration) await assertUpdateHybridWorkspaceBoundary(packageRoot, targetRoot);
  const ledgerPath = resolvePackageRelativePath(targetRoot, psString(psGet(psGet(migration, 'processedDailyLedger'), 'path')));
  if (!isFile(ledgerPath)) throw fail('The processed-daily ledger must exist before its preservation migration.');
  const pendingPath = resolvePackageRelativePath(targetRoot, UPDATE_PENDING_RELATIVE_PATH);
  if (exists(pendingPath)) throw fail('A package-update pending marker already exists and must be recovered before a new update.');
  assertUpdateAddPathsAbsent(targetRoot, migration, sourceManifest.expected.added);
  // Retiring the ledger must not lose the record of a data step a Fast overlay applied: the release
  // must declare every such step (with the same spec bytes) in its migration dataSteps.
  if (sourceManifest.overlay !== null) {
    for (const applied of sourceManifest.overlay.dataSteps) {
      const declared = updateState.dataSteps.filter((step) => step.id === psString(applied.id));
      if (declared.length !== 1) throw fail(`The active DEV overlay applied data step ${applied.id}, which this release's migration does not declare in dataSteps; Full refuses to retire its record. Roll the overlay back or use a release that absorbs the step.`);
      if (declared[0].specSha256 !== psString(applied.specSha256)) throw fail(`The active DEV overlay applied data step ${applied.id} with different spec bytes than this release declares; Full refuses to absorb it.`);
    }
  }
  const dailyBaseline = getUpdateValidatedDailyPairs(targetRoot);
  const ledger = readPackageJson(ledgerPath);
  assertUpdateProcessedDailyLedgerValue(ledger, dailyBaseline, { allowPendingDaily: true });
  // Data steps may create or delete portable files (for example memory/recent-sessions.md): each is
  // journaled as data-create (rollback deletes the exact created bytes) or data-delete (backed up,
  // recreated by rollback), and Finalize stages it.
  const dataResult = invokePackageDataSteps(targetRoot, updateState.dataSteps, { skipIds: [], excludePaths: ['.brain/config.json'], allowCreateDelete: true });
  const ledgerRelative = psString(psGet(psGet(migration, 'processedDailyLedger'), 'path'));
  for (const change of dataResult.changes) {
    // The ledger identity and the .gitignore markers change only through the identity step, and only
    // on an edge that does not migrate .gitignore itself.
    const identityOwned = (change.path === ledgerRelative || change.path === '.gitignore')
      && change.steps.length === 1 && change.steps[0] === IDENTITY_STEP_ID && !hasGitIgnoreMigration
      && change.priorSha256 !== null && change.targetSha256 !== null;
    if (testPackageManagedInstallPath(change.path) || ((change.path === ledgerRelative || change.path === '.gitignore') && !identityOwned)) throw fail(`Migration data step targets a path the updater owns separately: ${change.path}`);
    if (change.priorSha256 === null && invokePackageGit(targetRoot, ['check-ignore', '-q', '--no-index', '--', change.path], [0, 1]).exitCode === 0) {
      throw fail(`A file a migration data step creates is ignored by the user-owned .gitignore and could not be committed: ${change.path}`);
    }
  }
  // The ledger bytes expected after Apply: the identity step's candidate when it renames the ledger.
  const ledgerChange = dataResult.changes.find((change) => change.path === ledgerRelative) ?? null;
  const ledgerSha256 = getPackageSha256(ledgerPath);
  if (ledgerChange !== null && ledgerChange.priorSha256 !== ledgerSha256) throw fail('The processed-daily ledger changed while the migration data steps were evaluated.');
  return {
    installed: sourceManifest,
    config,
    gitIgnore,
    dailyBaseline,
    ledger: {
      path: ledgerPath,
      sha256: ledgerSha256,
      targetSha256: ledgerChange !== null ? ledgerChange.targetSha256 : ledgerSha256,
      processedSha256: getUpdateProcessedSha256(ledger),
      count: psArray(psGet(ledger, 'processed')).length,
    },
    overlay: sourceManifest.overlay,
    overlayExpected: sourceManifest.expected,
    dataChanges: dataResult.changes,
  };
}

export function assertUpdateTargetManagedFiles(targetRoot, manifest) {
  for (const entry of getPackageManagedEntries(manifest)) {
    const relative = psString(psGet(entry, 'installPath'));
    const target = resolvePackageRelativePath(targetRoot, relative);
    if (!isFile(target)) throw fail(`Updated managed file is missing: ${relative}`);
    if (fs.statSync(target).size !== psLong(psGet(entry, 'size')) || psNe(getPackageSha256(target), toLowerInvariant(psString(psGet(entry, 'sha256'))))) {
      throw fail(`Updated managed file does not match the ${PACKAGE_VERSION} release: ${relative}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The external journal
// ---------------------------------------------------------------------------------------------

export function getUpdateTransaction(targetRoot) {
  const journalPath = getUpdateJournalPath(targetRoot);
  if (!isFile(journalPath)) throw fail('The external update transaction journal is missing.');
  const data = readPackageJson(journalPath);
  if (psNe(psGet(data, 'schemaVersion'), 1) || psNe(psGet(data, 'package'), PACKAGE_NAME) || psNe(psGet(data, 'operation'), 'update')
    || psNe(psGet(data, 'fromVersion'), fromVersion()) || psNe(psGet(data, 'toVersion'), PACKAGE_VERSION) || psNe(psGet(data, 'target'), getPackageCanonicalPath(targetRoot))) {
    throw fail('Update transaction journal identity, version, operation, or target is invalid.');
  }
  if (!Array.isArray(data.createdDirectories)) data.createdDirectories = psArray(data.createdDirectories ?? []);
  if (!Array.isArray(data.mutations)) data.mutations = psArray(data.mutations ?? []);
  return { path: journalPath, data };
}

export function saveUpdateJournal(transaction) {
  transaction.data.updatedUtc = dotnetUtcNow();
  writePackageJsonAtomic(transaction.path, transaction.data);
}

/**
 * This process's start time for an owner record (the 'o' format). On Linux and macOS the record is the value
 * getProcessStartTime reads back later (same source, same truncation), so testUpdateOwnerActive
 * compares like with like. Node's own estimate (Date.now() - uptime) runs late by the runtime's
 * startup time, and against the whole-second `ps -o lstart` value on macOS (or a slow start on
 * Linux) the gap could exceed the one-second tolerance and make a live owner look inactive, which
 * would let Plan or Verify recover a Finalize that is still running. Windows has no start-time
 * source here (its beacon decides liveness) and keeps the estimate.
 */
export function getOwnerProcessStartedUtc() {
  const own = getProcessStartTime(process.pid);
  return own === null ? processStartedUtc() : dotnetUtcNow(new Date(own.time));
}

/** This process's owner record: `{ pid, processStartedUtc, nonce }`. */
export function getUpdateOwner() {
  const owner = { pid: process.pid, processStartedUtc: getOwnerProcessStartedUtc(), nonce: newGuidN() };
  // Windows: a beacon that disappears with this process.
  const beacon = getOwnerBeacon();
  if (beacon !== null) owner.beacon = beacon;
  return owner;
}

/** The start time of another process in epoch milliseconds and its resolution, or null when unknown. */
export function getProcessStartTime(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(fields[19]);
      const bootLine = fs.readFileSync('/proc/stat', 'utf8').split('\n').find((line) => line.startsWith('btime '));
      const boot = Number(bootLine?.split(' ')[1]);
      if (!Number.isFinite(ticks) || !Number.isFinite(boot)) return null;
      return { time: boot * 1000 + (ticks * 1000) / 100, resolutionMs: 1000 };
    } catch { return null; }
  }
  if (process.platform === 'darwin') {
    const result = runProcess('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } });
    const time = Date.parse(netTrim(result.stdout));
    return result.exitCode === 0 && Number.isFinite(time) ? { time, resolutionMs: 1000 } : null;
  }
  return null;
}

/**
 * Whether the recorded owner process still runs: its pid is alive, it is not this process (a journal
 * read at startup was written by another process, so our own pid there is a reused pid), its recorded
 * start predates no reboot, and its start time, where the platform reports one, matches within a second.
 */
export function testUpdateOwnerActive(owner) {
  try {
    const beacon = testOwnerBeaconAlive(psProperty(owner, 'beacon')?.value ?? null);
    if (beacon !== null) return beacon;
    const pid = psInt(psGet(owner, 'pid'));
    if (pid === process.pid || !testProcessAlive(pid)) return false;
    const recordedText = psString(psGet(owner, 'processStartedUtc'));
    if (testOwnerStartedBeforeBoot(recordedText)) return false;
    // Windows: a live pid now held by a program other than Node was reused after the owner died.
    if (testOwnerPidReused(pid, nodeImageNames())) return false;
    const recorded = Date.parse(recordedText);
    const actual = getProcessStartTime(pid);
    if (actual === null || !Number.isFinite(recorded)) return true;
    return Math.abs(actual.time - recorded) <= actual.resolutionMs;
  } catch {
    return false;
  }
}

export function assertUpdateCandidateManifest(transaction, manifest) {
  const candidate = psString(transaction.data.candidateInstalledManifest);
  if (!isFile(candidate) || psNe(getPackageSha256(candidate), psString(transaction.data.candidateInstalledManifestSha256))) {
    throw fail('External candidate installed manifest is missing or corrupt.');
  }
  const value = readPackageJson(candidate);
  if (psNe(psGet(value, 'package'), PACKAGE_NAME) || psNe(psGet(value, 'version'), PACKAGE_VERSION)) throw fail('Candidate installed manifest identity or version is invalid.');
  const managed = getPackageManagedEntries(manifest);
  assertUpdateSamePathSet(managed.map((entry) => psString(psGet(entry, 'installPath'))), psArray(psGet(value, 'files')).map((item) => psString(psGet(item, 'path'))), 'Candidate installed manifest');
  const recorded = new PsOrderedDictionary();
  for (const item of psArray(psGet(value, 'files'))) recorded.set(psString(psGet(item, 'path')), item);
  for (const entry of managed) {
    const record = recorded.get(psString(psGet(entry, 'installPath')));
    if (psNe(psString(psGet(record, 'sha256')), psString(psGet(entry, 'sha256'))) || psLong(psGet(record, 'size')) !== psLong(psGet(entry, 'size'))) {
      throw fail(`Candidate installed manifest does not match release: ${psString(psGet(entry, 'installPath'))}`);
    }
  }
}

function mutationsOf(transaction, kind) {
  return transaction.data.mutations.filter((mutation) => psEq(mutation.kind, kind));
}

export async function assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction, { allowCommitCreated = false } = {}) {
  const status = psString(transaction.data.status);
  const allowedStatus = allowCommitCreated ? ['Applied', 'Verified', 'CommitCreated'] : ['Applied', 'Verified'];
  if (!psContains(allowedStatus, status)) throw fail(`Update transaction status is not applied: ${status}`);
  assertUpdatePredecessorMarker(targetRoot, `Pending update must retain the ${fromVersion()} marker (${getUpdatePredecessorMarker()}).`);
  assertUpdateTargetManagedFiles(targetRoot, manifest);
  const configPath = joinRelative(targetRoot, '.brain/config.json');
  assertUpdateConfigurationValue(readPackageJson(configPath), PACKAGE_VERSION);
  const configMutations = transaction.data.mutations.filter((mutation) => psEq(mutation.kind, 'config') && psEq(mutation.path, '.brain/config.json'));
  if (configMutations.length !== 1) throw fail('Pending update does not contain exactly one reviewed config mutation.');
  if (psNe(getPackageSha256(configPath), psString(configMutations[0].targetSha256))) throw fail('The migrated configuration changed during the pending update.');
  assertPackageKiloProjectConfig(joinRelative(targetRoot, '.kilo/kilo.json'));
  const hasGitIgnoreMigration = psHas(migration, 'mutableGitIgnore');
  const gitIgnoreMutations = transaction.data.mutations.filter((mutation) => psEq(mutation.kind, 'gitignore') && psEq(mutation.path, '.gitignore'));
  if (hasGitIgnoreMigration) {
    if (gitIgnoreMutations.length !== 1) throw fail('Pending update does not contain exactly one reviewed .gitignore mutation.');
    if (psNe(getPackageSha256(joinRelative(targetRoot, '.gitignore')), psString(gitIgnoreMutations[0].targetSha256))) throw fail('The migrated user-owned .gitignore changed during the pending update.');
  } else if (gitIgnoreMutations.length !== 0) throw fail('Pending update contains an unexpected .gitignore mutation.');
  const ledgerRelative = psString(psGet(psGet(migration, 'processedDailyLedger'), 'path'));
  if (transaction.data.mutations.filter((mutation) => psEq(mutation.kind, 'create') && psEq(mutation.path, ledgerRelative)).length !== 0) {
    throw fail('Pending update contains an unexpected processed-daily ledger mutation.');
  }
  const addPaths = getUpdateAddManagedPaths(migration);
  const replacePaths = getUpdateReplaceManagedPaths(migration);
  const devOverlay = transaction.data.devOverlay ?? null;
  const overlayAdded = devOverlay !== null ? psArray(devOverlay.added).map(psString) : [];
  const overlayRemoved = devOverlay !== null ? psArray(devOverlay.removed).map(psString) : [];
  const expectedCreates = [...addPaths.filter((item) => !psCContains(overlayAdded, item)), ...overlayRemoved.filter((item) => psCContains(replacePaths, item))];
  const createMutations = mutationsOf(transaction, 'create').map((mutation) => psString(mutation.path));
  if (expectedCreates.length > 0 || createMutations.length > 0) {
    if (expectedCreates.length === 0 || createMutations.length === 0) throw fail('Pending update create-only mutations do not match the reviewed added managed paths.');
    assertUpdateSamePathSet(expectedCreates, createMutations, 'Pending update create-only');
  }
  const expectedRemovals = overlayAdded.filter((item) => !psCContains(addPaths, item));
  const removeMutations = mutationsOf(transaction, 'remove').map((mutation) => psString(mutation.path));
  if (expectedRemovals.length > 0 || removeMutations.length > 0) {
    if (expectedRemovals.length === 0 || removeMutations.length === 0) throw fail('Pending update removals do not match the absorbed DEV overlay additions.');
    assertUpdateSamePathSet(expectedRemovals, removeMutations, 'Pending update removal');
  }
  for (const relative of removeMutations) {
    if (exists(resolvePackageRelativePath(targetRoot, relative))) throw fail(`A removed DEV overlay addition reappeared during the pending update: ${relative}`);
  }
  // Reviewed removals: every listed path an absorbed overlay did not already remove.
  const expectedRetires = getUpdateRemoveManagedPaths().filter((item) => !psCContains(overlayRemoved, item));
  const retireMutations = mutationsOf(transaction, 'retire').map((mutation) => psString(mutation.path));
  if (expectedRetires.length > 0 || retireMutations.length > 0) {
    if (expectedRetires.length === 0 || retireMutations.length === 0) throw fail('Pending update removals do not match the reviewed removed managed paths.');
    assertUpdateSamePathSet(expectedRetires, retireMutations, 'Pending update retired');
  }
  for (const relative of getUpdateRemoveManagedPaths()) {
    if (exists(resolvePackageRelativePath(targetRoot, relative))) throw fail(`A removed managed path reappeared during the pending update: ${relative}`);
  }
  // The absorbed overlay ledger stays retired, and no new Fast overlay may start during a Full update.
  if (mutationsOf(transaction, 'overlay-ledger').length !== (devOverlay !== null ? 1 : 0)) throw fail('Pending update does not match its absorbed DEV overlay record.');
  for (const relative of [UPDATE_LEDGER_RELATIVE_PATH, FAST_PENDING_RELATIVE]) {
    if (exists(resolvePackageRelativePath(targetRoot, relative))) throw fail(`A DEV overlay ledger or pending marker appeared during the pending Full update: ${relative}`);
  }
  for (const mutation of [...mutationsOf(transaction, 'data'), ...mutationsOf(transaction, 'data-create')]) {
    const dataPath = resolvePackageRelativePath(targetRoot, psString(mutation.path));
    if (!isFile(dataPath) || psNe(getPackageSha256(dataPath), psString(mutation.targetSha256))) throw fail(`A migrated data-step file changed during the pending update: ${psString(mutation.path)}`);
  }
  for (const mutation of mutationsOf(transaction, 'data-delete')) {
    if (exists(resolvePackageRelativePath(targetRoot, psString(mutation.path)))) throw fail(`A file a migration data step deleted reappeared during the pending update: ${psString(mutation.path)}`);
  }
  const dailyBaseline = getUpdateValidatedDailyPairs(targetRoot);
  if (psInt(transaction.data.legacyDailyPairCount) !== dailyBaseline.count || psString(transaction.data.legacyDailyPairSetSha256) !== dailyBaseline.setSha256) {
    throw fail('Validated daily identities changed during the pending update.');
  }
  // processedLedgerSha256 holds the ledger bytes expected after Apply (the identity step's rename when
  // it applies); the processed pairs themselves must be exactly the source pairs.
  const ledgerPath = resolvePackageRelativePath(targetRoot, ledgerRelative);
  if (psNe(getPackageSha256(ledgerPath), psString(transaction.data.processedLedgerSha256))) throw fail('The preserved processed-daily ledger changed during the pending update.');
  const ledger = readPackageJson(ledgerPath);
  const identityStep = getUpdateIdentityStepDeclared();
  assertUpdateProcessedDailyLedgerValue(ledger, dailyBaseline, { allowPendingDaily: true, schemas: identityStep ? [PROCESSED_DAILY_SCHEMA] : [PROCESSED_DAILY_SCHEMA, LEGACY_PROCESSED_DAILY_SCHEMA] });
  if (psArray(psGet(ledger, 'processed')).length !== psInt(transaction.data.processedLedgerPairCount)) throw fail('The preserved processed-daily ledger count changed during the pending update.');
  if (!isNullOrWhiteSpace(psString(transaction.data.processedLedgerProcessedSha256 ?? '')) && psNe(getUpdateProcessedSha256(ledger), psString(transaction.data.processedLedgerProcessedSha256))) {
    throw fail('The processed-daily ledger pairs changed during the pending update.');
  }
  // A half-applied identity rename can never be finalized: no legacy marker line may remain.
  if (identityStep) {
    const legacy = getPackageIdentityLegacyMarkerFiles(targetRoot);
    if (legacy.length > 0) throw fail(`Legacy kilo-brain identity markers remain after the identity step: ${legacy.join(', ')}`);
  }
  await assertUpdateHybridWorkspaceBoundary(packageRoot, targetRoot);
  assertUpdateCandidateManifest(transaction, manifest);
  const installedPath = joinRelative(targetRoot, '.brain/managed/installed-manifest.json');
  if (status !== 'CommitCreated') {
    if (psNe(getPackageSha256(installedPath), psString(transaction.data.sourceInstalledManifestSha256))) throw fail('The predecessor installed manifest changed during pending update.');
    const installed = readPackageJson(installedPath);
    if (psNe(psGet(installed, 'version'), fromVersion())) throw fail(`Verify requires the installed manifest to remain at ${fromVersion()}.`);
    assertUpdateGitBase(targetRoot, fromVersion());
    if (!isFile(resolvePackageRelativePath(targetRoot, UPDATE_PENDING_RELATIVE_PATH))) throw fail('The target update-pending marker is missing.');
  } else {
    const installed = readPackageJson(installedPath);
    if (psNe(psGet(installed, 'version'), PACKAGE_VERSION) || psNe(getPackageSha256(installedPath), psString(transaction.data.candidateInstalledManifestSha256))) throw fail('Commit-created recovery requires the exact target installed manifest.');
    assertUpdateGitBase(targetRoot, PACKAGE_VERSION);
  }
}

/**
 * Get-Process kilo/kilo-desktop (skipped while a test Kilo executable is configured). The process
 * listing is shared with the Fast route (scripts/local-update.mjs).
 */
export async function assertUpdateNoActiveKilo() {
  if (!isNullOrWhiteSpace(process.env.FIRSTBRAIN_TEST_KILO_EXE)) return;
  const { testKiloRunning } = await import('../local-update.mjs');
  if (testKiloRunning()) throw fail('Stop every running Kilo process before update mutation, then rerun this stage.');
}

export function newUpdateBackupFile(source, backupRoot, name) {
  const folder = path.join(backupRoot, 'files');
  if (!isDirectory(folder)) fs.mkdirSync(folder, { recursive: true });
  const destination = path.join(folder, name);
  copyPackageFileCreateNew(source, destination);
  if (psNe(getPackageSha256(destination), getPackageSha256(source))) throw fail(`External update backup verification failed: ${source}`);
  return destination;
}

function temporaryFor(relative) {
  return `${relative}.${PACKAGE_NAME}-update-${newGuidN()}.tmp`;
}

const pad3 = (value) => String(value).padStart(3, '0');

export function newUpdateTransaction(packageRoot, targetRoot, manifest, migration, sourceState) {
  const roots = assertUpdateExternalRoots(targetRoot);
  const key = getPackagePathKey(targetRoot);
  const journalPath = getUpdateJournalPath(targetRoot);
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  const backupRoot = path.join(roots.backups, key, `${compactUtcStamp()}-${newGuidN()}`);
  fs.mkdirSync(backupRoot, { recursive: true });

  const entryMap = getUpdateEntryMap(manifest);
  const mutations = [];
  const { overlay, overlayExpected } = sourceState;
  const overlayAdded = [...overlayExpected.added];
  const overlayRemoved = [...overlayExpected.removed];
  const sourceOf = (relative) => resolvePackageRelativePath(packageRoot, psString(psGet(entryMap.get(relative), 'path')));
  const targetHashOf = (relative) => toLowerInvariant(psString(psGet(entryMap.get(relative), 'sha256')));
  let index = 0;
  for (const relative of getUpdateReplaceManagedPaths(migration)) {
    const target = resolvePackageRelativePath(targetRoot, relative);
    if (psCContains(overlayRemoved, relative)) {
      // A DEV overlay removed this predecessor path: the target bytes are recreated create-only.
      if (exists(target)) throw fail(`DEV overlay removed path appeared after planning: ${relative}`);
      mutations.push({ kind: 'create', path: relative, source: sourceOf(relative), backup: '', priorSha256: '', targetSha256: targetHashOf(relative), temporaryPath: temporaryFor(relative), status: 'Planned' });
      index += 1;
      continue;
    }
    // Backups capture the current bytes, which are the overlaid bytes when a DEV overlay is active,
    // so a Full rollback returns to the overlaid state.
    const backup = newUpdateBackupFile(target, backupRoot, `${pad3(index)}.bak`);
    mutations.push({ kind: 'managed', path: relative, source: sourceOf(relative), backup, priorSha256: getPackageSha256(target), targetSha256: targetHashOf(relative), temporaryPath: temporaryFor(relative), status: 'Planned' });
    index += 1;
  }

  // Create-only managed paths introduced by this release: nothing exists to back up, and rollback
  // deletes only bytes this transaction created (plus the empty directories it journaled). A path an
  // intact DEV overlay already added is replaced from its backed-up overlay bytes instead.
  let overlayIndex = 0;
  const addSet = getUpdateAddManagedPaths(migration);
  for (const relative of addSet) {
    const destination = resolvePackageRelativePath(targetRoot, relative);
    if (psCContains(overlayAdded, relative)) {
      const backup = newUpdateBackupFile(destination, backupRoot, `overlay-${pad3(overlayIndex)}.bak`);
      overlayIndex += 1;
      mutations.push({ kind: 'managed', path: relative, source: sourceOf(relative), backup, priorSha256: getPackageSha256(destination), targetSha256: targetHashOf(relative), temporaryPath: temporaryFor(relative), status: 'Planned' });
      continue;
    }
    if (exists(destination)) throw fail(`New managed path appeared after planning: ${relative}`);
    mutations.push({ kind: 'create', path: relative, source: sourceOf(relative), backup: '', priorSha256: '', targetSha256: targetHashOf(relative), temporaryPath: temporaryFor(relative), status: 'Planned' });
  }

  // Reviewed removals: the current bytes (overlaid bytes when an overlay replaced the
  // path) are backed up, Apply deletes them, and rollback recreates them byte-for-byte.
  let retireIndex = 0;
  for (const relative of getUpdateRemoveManagedPaths()) {
    if (psCContains(overlayRemoved, relative)) continue;
    const destination = resolvePackageRelativePath(targetRoot, relative);
    const backup = newUpdateBackupFile(destination, backupRoot, `retire-${pad3(retireIndex)}.bak`);
    retireIndex += 1;
    mutations.push({ kind: 'retire', path: relative, source: '', backup, priorSha256: getPackageSha256(destination), targetSha256: '', temporaryPath: temporaryFor(relative), status: 'Planned' });
  }

  // DEV overlay additions that the target release does not ship are removed (backed up first).
  const overlayOrphans = overlayAdded.filter((item) => !psCContains(addSet, item));
  for (const relative of overlayOrphans) {
    const destination = resolvePackageRelativePath(targetRoot, relative);
    const backup = newUpdateBackupFile(destination, backupRoot, `overlay-${pad3(overlayIndex)}.bak`);
    overlayIndex += 1;
    mutations.push({ kind: 'remove', path: relative, source: '', backup, priorSha256: getPackageSha256(destination), targetSha256: '', temporaryPath: temporaryFor(relative), status: 'Planned' });
  }

  // Reviewed migration data steps that still change something (already-applied steps are no-ops).
  let dataIndex = 0;
  for (const change of sourceState.dataChanges) {
    const destination = resolvePackageRelativePath(targetRoot, change.path);
    if (change.priorSha256 === null) {
      // Created by the step: nothing to back up; rollback deletes only these exact bytes.
      if (exists(destination)) throw fail(`Migration data-step target changed after planning: ${change.path}`);
      const candidate = path.join(backupRoot, `data-${pad3(dataIndex)}.new`);
      fs.writeFileSync(candidate, change.targetBytes);
      if (getPackageSha256(candidate) !== change.targetSha256) throw fail(`Migration data-step candidate hash mismatch: ${change.path}`);
      dataIndex += 1;
      mutations.push({ kind: 'data-create', path: change.path, source: candidate, backup: '', priorSha256: '', targetSha256: change.targetSha256, temporaryPath: temporaryFor(change.path), steps: [...change.steps], status: 'Planned' });
      continue;
    }
    if (!isFile(destination) || getPackageSha256(destination) !== change.priorSha256) throw fail(`Migration data-step target changed after planning: ${change.path}`);
    if (change.targetSha256 === null) {
      // Deleted by the step: backed up, removed by Apply, recreated byte-for-byte by rollback.
      const backup = newUpdateBackupFile(destination, backupRoot, `data-${pad3(dataIndex)}.bak`);
      dataIndex += 1;
      mutations.push({ kind: 'data-delete', path: change.path, source: '', backup, priorSha256: change.priorSha256, targetSha256: '', temporaryPath: temporaryFor(change.path), steps: [...change.steps], status: 'Planned' });
      continue;
    }
    const backup = newUpdateBackupFile(destination, backupRoot, `data-${pad3(dataIndex)}.bak`);
    const candidate = path.join(backupRoot, `data-${pad3(dataIndex)}.new`);
    fs.writeFileSync(candidate, change.targetBytes);
    if (getPackageSha256(candidate) !== change.targetSha256) throw fail(`Migration data-step candidate hash mismatch: ${change.path}`);
    dataIndex += 1;
    mutations.push({ kind: 'data', path: change.path, source: candidate, backup, priorSha256: change.priorSha256, targetSha256: change.targetSha256, temporaryPath: temporaryFor(change.path), steps: [...change.steps], status: 'Planned' });
  }

  // The absorbed DEV overlay ledger is retired by Apply and restored byte-for-byte by rollback.
  let devOverlay = null;
  if (overlay !== null) {
    const ledgerFile = resolvePackageRelativePath(targetRoot, UPDATE_LEDGER_RELATIVE_PATH);
    const ledgerBackup = newUpdateBackupFile(ledgerFile, backupRoot, 'dev-overlay-ledger.bak');
    mutations.push({ kind: 'overlay-ledger', path: UPDATE_LEDGER_RELATIVE_PATH, source: '', backup: ledgerBackup, priorSha256: getPackageSha256(ledgerFile), targetSha256: '', temporaryPath: temporaryFor(UPDATE_LEDGER_RELATIVE_PATH), status: 'Planned' });
    devOverlay = {
      schemaVersion: psInt(overlay.schemaVersion),
      revisionSha256: psString(overlay.revisionSha256),
      ledgerSha256: psString(overlay.sha256),
      added: overlayAdded,
      removed: overlayRemoved,
      replaced: [...overlayExpected.replaced],
      orphansRemoved: overlayOrphans,
    };
  }

  const configPath = joinRelative(targetRoot, '.brain/config.json');
  const configBackup = newUpdateBackupFile(configPath, backupRoot, `${pad3(index)}.bak`);
  const migrated = convertToUpdateTargetConfiguration(psParseJson(readTextLenient(fs.readFileSync(configPath))), migration);
  const candidateConfig = path.join(backupRoot, 'candidate-config.json');
  writePackageJsonAtomic(candidateConfig, migrated);
  mutations.push({ kind: 'config', path: '.brain/config.json', source: candidateConfig, backup: configBackup, priorSha256: getPackageSha256(configPath), targetSha256: getPackageSha256(candidateConfig), temporaryPath: temporaryFor('.brain/config.json'), status: 'Planned' });

  if (sourceState.gitIgnore !== null) {
    const plan = sourceState.gitIgnore;
    if (psNe(plan.path, '.gitignore')) throw fail('Source-state planning produced an invalid .gitignore migration.');
    const gitIgnorePath = joinRelative(targetRoot, '.gitignore');
    if (psNe(getPackageSha256(gitIgnorePath), plan.priorSha256)) throw fail('The user-owned .gitignore changed after migration planning.');
    const gitIgnoreBackup = newUpdateBackupFile(gitIgnorePath, backupRoot, `${pad3(index + 1)}.bak`);
    const candidateGitIgnore = path.join(backupRoot, 'candidate-gitignore');
    fs.writeFileSync(candidateGitIgnore, plan.targetBytes);
    if (psNe(getPackageSha256(candidateGitIgnore), plan.targetSha256)) throw fail('External .gitignore migration candidate hash mismatch.');
    mutations.push({ kind: 'gitignore', path: '.gitignore', source: candidateGitIgnore, backup: gitIgnoreBackup, priorSha256: plan.priorSha256, targetSha256: plan.targetSha256, temporaryPath: temporaryFor('.gitignore'), status: 'Planned' });
  }

  const installedPath = joinRelative(targetRoot, '.brain/managed/installed-manifest.json');
  const installedBackup = newUpdateBackupFile(installedPath, backupRoot, `${pad3(index + 2)}.bak`);
  const candidateInstalled = path.join(backupRoot, 'candidate-installed-manifest.json');
  fs.writeFileSync(candidateInstalled, newPackageInstalledManifestContent(manifest), 'utf8');
  const head = netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD']).output);
  const journal = {
    schemaVersion: 1,
    package: PACKAGE_NAME,
    operation: 'update',
    fromVersion: fromVersion(),
    toVersion: PACKAGE_VERSION,
    target: getPackageCanonicalPath(targetRoot),
    packageRoot: getPackageCanonicalPath(packageRoot),
    status: 'Applying',
    startedUtc: dotnetUtcNow(),
    updatedUtc: dotnetUtcNow(),
    owner: getUpdateOwner(),
    backupRoot,
    sourceHead: head,
    sourceInstalledManifestSha256: sourceState.installed.sha256,
    legacyDailyPairCount: sourceState.dailyBaseline.count,
    legacyDailyPairSetSha256: sourceState.dailyBaseline.setSha256,
    processedLedgerPairCount: sourceState.ledger.count,
    // Expected ledger bytes after Apply (the identity step's candidate when it renames the ledger),
    // the source bytes, and the identity-independent digest of the processed pairs.
    processedLedgerSha256: sourceState.ledger.targetSha256,
    processedLedgerSourceSha256: sourceState.ledger.sha256,
    processedLedgerProcessedSha256: sourceState.ledger.processedSha256,
    identity: updateState.identity,
    installedManifestBackup: installedBackup,
    candidateInstalledManifest: candidateInstalled,
    candidateInstalledManifestSha256: getPackageSha256(candidateInstalled),
    pendingPath: UPDATE_PENDING_RELATIVE_PATH,
    pendingCreated: false,
    gitIndexPath: '',
    gitIndexBackup: '',
    gitIndexSha256: '',
    finalizeGitIndex: '',
    finalizeGitIndexSha256: '',
    finalizeGitIndexState: 'None',
    expectedTree: '',
    targetCommit: '',
    mutations,
    devOverlay,
    createdDirectories: [],
    // Directories that a retired path left empty, journaled before Apply removes them.
    removedDirectories: [],
    finalizeMutation: {
      path: '.brain/managed/installed-manifest.json',
      backup: installedBackup,
      priorSha256: getPackageSha256(installedPath),
      targetSha256: getPackageSha256(candidateInstalled),
      temporaryPath: temporaryFor('.brain/managed/installed-manifest.json'),
      status: 'Planned',
    },
  };
  writePackageJsonAtomic(journalPath, journal);
  return { path: journalPath, data: journal };
}

// ---------------------------------------------------------------------------------------------
// Apply, rollback, and recovery
// ---------------------------------------------------------------------------------------------

/**
 * Replaces an existing file with `temporary` by rename.
 * Windows refuses to rename over a file with the ReadOnly attribute (EPERM), so on Windows that
 * attribute is cleared first; the promoted file then carries the temporary file's attributes. POSIX rename already replaces a read-only
 * file in a writable directory, so nothing changes there.
 */
export function renameOverFile(temporary, destination) {
  if (process.platform === 'win32') {
    let mode = null;
    try { mode = fs.statSync(destination).mode; } catch { /* a missing destination is the caller's error */ }
    if (mode !== null && (mode & 0o200) === 0) fs.chmodSync(destination, mode | 0o666);
  }
  fs.renameSync(temporary, destination);
}

export function copyUpdatePromotedFile(targetRoot, source, relativeDestination, relativeTemporary, expectedHash) {
  const destination = resolvePackageRelativePath(targetRoot, relativeDestination);
  const temporary = resolvePackageRelativePath(targetRoot, relativeTemporary);
  if (!isFile(destination)) throw fail(`Update destination disappeared: ${relativeDestination}`);
  if (exists(temporary)) throw fail(`Update temporary path collision: ${relativeTemporary}`);
  try {
    copyPackageFileCreateNew(source, temporary);
    if (psNe(getPackageSha256(temporary), expectedHash)) throw fail(`Update temporary hash mismatch: ${relativeDestination}`);
    renameOverFile(temporary, destination);
    if (psNe(getPackageSha256(destination), expectedHash)) throw fail(`Promoted update hash mismatch: ${relativeDestination}`);
  } finally {
    if (exists(temporary)) { try { fs.rmSync(temporary, { force: true }); } catch { /* SilentlyContinue */ } }
  }
}

export function copyUpdateCreatedFile(targetRoot, source, relativeDestination, relativeTemporary, expectedHash) {
  const destination = resolvePackageRelativePath(targetRoot, relativeDestination);
  const temporary = resolvePackageRelativePath(targetRoot, relativeTemporary);
  if (exists(destination)) throw fail(`Create-only update destination already exists: ${relativeDestination}`);
  if (exists(temporary)) throw fail(`Update temporary path collision: ${relativeTemporary}`);
  try {
    if (!isDirectory(path.dirname(destination))) throw fail(`Create-only update destination parent is missing: ${relativeDestination}`);
    copyPackageFileCreateNew(source, temporary);
    if (psNe(getPackageSha256(temporary), expectedHash)) throw fail(`Update temporary hash mismatch: ${relativeDestination}`);
    renameNoReplace(temporary, destination);
    if (psNe(getPackageSha256(destination), expectedHash)) throw fail(`Promoted update hash mismatch: ${relativeDestination}`);
  } finally {
    if (exists(temporary)) { try { fs.rmSync(temporary, { force: true }); } catch { /* SilentlyContinue */ } }
  }
}

/**
 * Write-ahead journaling: each missing ancestor is recorded before it is created so rollback and
 * inactive-owner recovery can remove exactly the directories this transaction introduced.
 */
export function addUpdateDirectoryTracked(targetRoot, directory, transaction) {
  const root = getPackageCanonicalPath(targetRoot);
  const missing = [];
  let cursor = getPackageCanonicalPath(directory);
  while (!isDirectory(cursor)) {
    if (exists(cursor)) throw fail(`Update directory path is occupied by a non-directory: ${cursor}`);
    if (ordinalIgnoreCaseEquals(cursor, root) || !testPackagePathInside(root, cursor)) throw fail(`Update directory escapes the target: ${cursor}`);
    missing.push(cursor);
    cursor = parentPath(cursor);
  }
  for (let index = missing.length - 1; index >= 0; index -= 1) {
    const relative = missing[index].slice(root.length + 1).replaceAll('\\', '/');
    resolvePackageRelativePath(targetRoot, relative);
    transaction.data.createdDirectories.push(relative);
    saveUpdateJournal(transaction);
    fs.mkdirSync(missing[index]);
  }
}

// Directories that are never pruned when a retired path leaves them empty.
const PROTECTED_DIRECTORIES = ['.brain/runtime', '.brain/managed', '.brain/runtime/state'];

/**
 * For removeManagedPaths: removes the directories a retired path left empty, deepest
 * first, journaling each before it is removed so rollback recreates it. Top-level folders and the
 * runtime and managed roots are kept.
 */
function pruneUpdateRetiredDirectories(targetRoot, relative, transaction) {
  if (!Array.isArray(transaction.data.removedDirectories)) transaction.data.removedDirectories = psArray(transaction.data.removedDirectories ?? []);
  const segments = relative.split('/');
  for (let depth = segments.length - 1; depth >= 2; depth -= 1) {
    const directoryRelative = segments.slice(0, depth).join('/');
    if (PROTECTED_DIRECTORIES.some((item) => ordinalIgnoreCaseEquals(item, directoryRelative))) return;
    const directory = resolvePackageRelativePath(targetRoot, directoryRelative);
    if (!isDirectory(directory) || isReparsePoint(directory) || fs.readdirSync(directory).length !== 0) return;
    transaction.data.removedDirectories.push(directoryRelative);
    saveUpdateJournal(transaction);
    fs.rmdirSync(directory);
  }
}

export function invokeUpdateFaultAfterMutation() {
  updateState.mutationCounter += 1;
  const requested = process.env.FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION;
  if (!isNullOrWhiteSpace(requested)) {
    const value = psInt(requested);
    if (value === updateState.mutationCounter) throw fail(`Injected update failure after mutation ${value}.`);
  }
}

/** Kills this process at a named boundary (Stop-Process -Force: no finally block runs). */
function terminateAt(variable, boundary) {
  const requested = process.env[variable];
  if (requested !== undefined && psEq(requested, boundary)) process.kill(process.pid, 'SIGKILL');
}

export function invokeUpdateFinalizeTermination(boundary) {
  terminateAt('FIRSTBRAIN_TEST_TERMINATE_UPDATE_FINALIZE_AT', boundary);
}

export function invokeUpdateRollbackTermination(boundary) {
  terminateAt('FIRSTBRAIN_TEST_TERMINATE_UPDATE_ROLLBACK_AT', boundary);
}

function pendingMarkerValue(transaction, timeName) {
  return { schemaVersion: 1, package: PACKAGE_NAME, fromVersion: fromVersion(), toVersion: PACKAGE_VERSION, transaction: transaction.path, [timeName]: dotnetUtcNow() };
}

export function writeUpdatePendingMarker(targetRoot, transaction) {
  const pending = resolvePackageRelativePath(targetRoot, UPDATE_PENDING_RELATIVE_PATH);
  if (exists(pending)) throw fail('A package-update pending marker already exists.');
  writePackageJsonAtomic(pending, pendingMarkerValue(transaction, 'createdUtc'));
  transaction.data.pendingCreated = true;
  saveUpdateJournal(transaction);
  invokeUpdateFaultAfterMutation();
}

export function removeUpdatePendingMarker(targetRoot, transaction) {
  const pending = resolvePackageRelativePath(targetRoot, UPDATE_PENDING_RELATIVE_PATH);
  if (!exists(pending)) return;
  if (!isFile(pending)) throw fail('The package-update pending marker is not a regular file.');
  const value = readPackageJson(pending);
  const names = propertyNames(value);
  const required = ['schemaVersion', 'package', 'fromVersion', 'toVersion', 'transaction'];
  if (required.some((name) => !psContains(names, name)) || psNe(psGet(value, 'schemaVersion'), 1) || psNe(psGet(value, 'package'), PACKAGE_NAME)
    || psNe(psGet(value, 'fromVersion'), fromVersion()) || psNe(psGet(value, 'toVersion'), PACKAGE_VERSION) || psNe(psString(psGet(value, 'transaction')), transaction.path)) {
    throw fail('The package-update pending marker is not owned by this transaction.');
  }
  fs.rmSync(pending, { force: true });
}

function restoreBackedUpPath(targetRoot, transaction, mutation) {
  // Deleted by Apply: restore the exact backed-up bytes when they are absent.
  if (!isFile(psString(mutation.backup)) || psNe(getPackageSha256(psString(mutation.backup)), psString(mutation.priorSha256))) {
    throw fail(`Rollback backup is missing or corrupt: ${psString(mutation.path)}`);
  }
  const destination = resolvePackageRelativePath(targetRoot, psString(mutation.path));
  if (isFile(destination)) {
    if (psNe(getPackageSha256(destination), psString(mutation.priorSha256))) throw fail(`Rollback refuses unrecognized bytes at a removed path: ${psString(mutation.path)}`);
  } else if (exists(destination)) {
    throw fail(`Rollback refuses a non-file at a removed path: ${psString(mutation.path)}`);
  } else {
    mutation.status = 'Restoring';
    saveUpdateJournal(transaction);
    const parent = path.dirname(destination);
    if (!isDirectory(parent)) fs.mkdirSync(parent, { recursive: true });
    copyUpdateCreatedFile(targetRoot, psString(mutation.backup), psString(mutation.path), psString(mutation.temporaryPath), psString(mutation.priorSha256));
  }
  mutation.status = 'RolledBack';
  saveUpdateJournal(transaction);
}

/**
 * Rollback of a data-step file whose live bytes are neither its prior nor its target bytes (edited
 * after Apply, for example a people note): the live bytes are never discarded. They are copied beside
 * the backups first. A file the identity step renamed gets its firstbrain markers renamed back in
 * place (so the predecessor runtime never sees a firstbrain block and appends a second one); any other
 * file keeps its live bytes. A warning names the copy and the pre-step backup.
 */
function restoreUpdateEditedDataFile(targetRoot, transaction, mutation, destination) {
  const relative = psString(mutation.path);
  const live = fs.readFileSync(destination);
  const keptRoot = path.join(psString(transaction.data.backupRoot), 'kept');
  if (!isDirectory(keptRoot)) fs.mkdirSync(keptRoot, { recursive: true });
  const index = transaction.data.mutations.indexOf(mutation);
  const liveCopy = path.join(keptRoot, `${pad3(index)}-${sha256Text(relative).slice(0, 12)}.live`);
  if (!isFile(liveCopy)) {
    fs.writeFileSync(liveCopy, live);
    if (psNe(getPackageSha256(liveCopy), getPackageSha256(destination))) throw fail(`Rollback could not save the edited bytes of ${relative}.`);
  }
  mutation.liveBackup = liveCopy;
  const identityFile = psArray(mutation.steps ?? []).map(psString).includes(IDENTITY_STEP_ID) && getPackageIdentityFileKind(relative) !== null;
  const restored = identityFile ? convertPackageIdentityMarkers(relative, live, { inverse: true }).bytes : live;
  if (!restored.equals(live)) {
    mutation.status = 'Restoring';
    saveUpdateJournal(transaction);
    const temporary = resolvePackageRelativePath(targetRoot, psString(mutation.temporaryPath));
    if (exists(temporary)) fs.rmSync(temporary, { force: true });
    try {
      fs.writeFileSync(temporary, restored, { flag: 'wx' });
      renameOverFile(temporary, destination);
    } finally {
      if (exists(temporary)) { try { fs.rmSync(temporary, { force: true }); } catch { /* SilentlyContinue */ } }
    }
    mutation.status = 'RolledBackEdited';
    updateState.rollbackWarnings.push(`WARNING: ${relative} was edited after Apply; its identity markers were renamed back to ${LEGACY_PACKAGE_DISPLAY_NAME} and your edit was kept (copy of the edited bytes: ${liveCopy}; pre-update bytes: ${psString(mutation.backup)}).`);
  } else {
    mutation.status = 'KeptEdited';
    updateState.rollbackWarnings.push(`WARNING: ${relative} was edited after Apply and was kept as it is (copy of the kept bytes: ${liveCopy}; pre-update bytes: ${psString(mutation.backup)}).`);
  }
  saveUpdateJournal(transaction);
}

export function invokeUpdateRollback(targetRoot, transaction) {
  transaction.data.status = 'RollingBack';
  saveUpdateJournal(transaction);
  const mutations = [...transaction.data.mutations].reverse();
  for (const mutation of mutations) {
    const temporary = resolvePackageRelativePath(targetRoot, psString(mutation.temporaryPath));
    if (exists(temporary)) fs.rmSync(temporary, { force: true });
    if (!psContains(['Promoting', 'Applied', 'Restoring'], psString(mutation.status))) continue;
    const kind = psString(mutation.kind);
    if (['remove', 'overlay-ledger', 'retire', 'data-delete'].includes(kind)) {
      restoreBackedUpPath(targetRoot, transaction, mutation);
      continue;
    }
    if (psEq(kind, 'create') || psEq(kind, 'data-create')) {
      const destination = resolvePackageRelativePath(targetRoot, psString(mutation.path));
      if (isFile(destination)) {
        if (psNe(getPackageSha256(destination), psString(mutation.targetSha256))) throw fail(`Rollback refuses unrecognized created bytes: ${psString(mutation.path)}`);
        fs.rmSync(destination, { force: true });
        invokeUpdateRollbackTermination('created-removed-before-journal');
      } else if (exists(destination)) throw fail(`Rollback refuses a non-file create-only destination: ${psString(mutation.path)}`);
      mutation.status = 'RolledBack';
      saveUpdateJournal(transaction);
      continue;
    }
    if (!isFile(psString(mutation.backup)) || psNe(getPackageSha256(psString(mutation.backup)), psString(mutation.priorSha256))) {
      throw fail(`Rollback backup is missing or corrupt: ${psString(mutation.path)}`);
    }
    const destination = resolvePackageRelativePath(targetRoot, psString(mutation.path));
    if (!isFile(destination)) throw fail(`Rollback destination disappeared: ${psString(mutation.path)}`);
    const currentHash = getPackageSha256(destination);
    if (psEq(kind, 'data') && psNe(currentHash, psString(mutation.priorSha256)) && psNe(currentHash, psString(mutation.targetSha256))) {
      restoreUpdateEditedDataFile(targetRoot, transaction, mutation, destination);
      continue;
    }
    if (psNe(currentHash, psString(mutation.priorSha256))) {
      if (psNe(currentHash, psString(mutation.targetSha256))) throw fail(`Rollback refuses unrecognized destination bytes: ${psString(mutation.path)}`);
      mutation.status = 'Restoring';
      saveUpdateJournal(transaction);
      invokeUpdateRollbackTermination('restoring-journaled');
      copyUpdatePromotedFile(targetRoot, psString(mutation.backup), psString(mutation.path), psString(mutation.temporaryPath), psString(mutation.priorSha256));
      invokeUpdateRollbackTermination('restored-before-journal');
    }
    mutation.status = 'RolledBack';
    saveUpdateJournal(transaction);
  }
  // Remove only journaled directories this transaction created, deepest first, and only when empty;
  // a directory that now holds other content is left in place rather than deleting foreign bytes.
  const createdDirectories = psArray(transaction.data.createdDirectories).map(psString).reverse();
  for (const relative of createdDirectories) {
    const directory = resolvePackageRelativePath(targetRoot, relative);
    if (isDirectory(directory)) {
      if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
    } else if (exists(directory)) throw fail(`Rollback found a non-directory at a journaled created directory: ${relative}`);
  }
  // Directories a retired path left empty exist again (restoring a retired file has
  // already recreated its parents; this also covers a crash between journaling and removal).
  for (const relative of psArray(transaction.data.removedDirectories ?? []).map(psString)) {
    const directory = resolvePackageRelativePath(targetRoot, relative);
    if (!exists(directory)) fs.mkdirSync(directory, { recursive: true });
    else if (!isDirectory(directory)) throw fail(`Rollback found a non-directory at a journaled removed directory: ${relative}`);
  }
  removeUpdatePendingMarker(targetRoot, transaction);
  transaction.data.pendingCreated = false;
  transaction.data.status = 'RolledBack';
  saveUpdateJournal(transaction);
}

export async function invokeUpdateApply(packageRoot, targetRoot, manifest, migration, sourceState) {
  const transaction = newUpdateTransaction(packageRoot, targetRoot, manifest, migration, sourceState);
  try {
    writeUpdatePendingMarker(targetRoot, transaction);
    for (const mutation of transaction.data.mutations) {
      const destination = resolvePackageRelativePath(targetRoot, psString(mutation.path));
      const kind = psString(mutation.kind);
      if (['remove', 'overlay-ledger', 'retire', 'data-delete'].includes(kind)) {
        if (!isFile(destination) || psNe(getPackageSha256(destination), psString(mutation.priorSha256))) throw fail(`Update destination changed after planning: ${psString(mutation.path)}`);
        mutation.status = 'Promoting';
        saveUpdateJournal(transaction);
        fs.rmSync(destination, { force: true });
        if (kind === 'retire') pruneUpdateRetiredDirectories(targetRoot, psString(mutation.path), transaction);
        mutation.status = 'Applied';
        saveUpdateJournal(transaction);
        invokeUpdateFaultAfterMutation();
        continue;
      }
      const created = psEq(kind, 'create') || psEq(kind, 'data-create');
      if (created) {
        if (exists(destination)) throw fail(`Create-only update destination changed after planning: ${psString(mutation.path)}`);
        addUpdateDirectoryTracked(targetRoot, path.dirname(destination), transaction);
      } else if (!isFile(destination) || psNe(getPackageSha256(destination), psString(mutation.priorSha256))) {
        throw fail(`Update destination changed after planning: ${psString(mutation.path)}`);
      }
      mutation.status = 'Promoting';
      saveUpdateJournal(transaction);
      if (created) copyUpdateCreatedFile(targetRoot, psString(mutation.source), psString(mutation.path), psString(mutation.temporaryPath), psString(mutation.targetSha256));
      else copyUpdatePromotedFile(targetRoot, psString(mutation.source), psString(mutation.path), psString(mutation.temporaryPath), psString(mutation.targetSha256));
      mutation.status = 'Applied';
      saveUpdateJournal(transaction);
      invokeUpdateFaultAfterMutation();
    }
    transaction.data.status = 'Applied';
    saveUpdateJournal(transaction);
    await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction);
    return transaction;
  } catch (error) {
    const failure = error?.message ?? String(error);
    try {
      invokeUpdateRollback(targetRoot, transaction);
      transaction.data.error = failure;
      saveUpdateJournal(transaction);
    } catch (rollbackError) {
      transaction.data.status = 'RollbackFailed';
      transaction.data.error = failure;
      transaction.data.rollbackError = rollbackError?.message ?? String(rollbackError);
      saveUpdateJournal(transaction);
    }
    throw fail([failure, ...updateState.rollbackWarnings].join('\n'));
  }
}

/** True when the external journal of this edge records an abandoned Apply or an interrupted rollback. */
export function testUpdateAbandonedTransaction(targetRoot) {
  if (!isFile(getUpdateJournalPath(targetRoot))) return false;
  return psContains(['Applying', 'RollingBack', 'RollbackFailed'], psString(getUpdateTransaction(targetRoot).data.status));
}

export function invokeUpdateRecoverPrevious(targetRoot, write) {
  const transaction = getUpdateTransaction(targetRoot);
  const status = psString(transaction.data.status);
  if (!psContains(['Applying', 'RollingBack', 'RollbackFailed'], status)) throw fail(`Transaction status '${status}' is not an abandoned Apply transaction.`);
  if (testUpdateOwnerActive(transaction.data.owner)) throw fail('The update transaction owner is still active; recovery is forbidden.');
  invokeUpdateRollback(targetRoot, transaction);
  write(`Recovered the abandoned update by restoring only journaled destinations: ${transaction.path}`);
  for (const line of updateState.rollbackWarnings) write(line);
}

/**
 * Operator rollback (`update.mjs --mode rollback`) of an Applied or Verified update, before Finalize
 * creates the upgrade commit: restores every journaled destination from its verified backup exactly
 * like a failed Apply (managed files, configuration, removed paths, the absorbed DEV overlay ledger,
 * and data-step files; an edited data-step file is handled by restoreUpdateEditedDataFile), removes the
 * created paths and the pending marker, and leaves the journal RolledBack. Refused after the upgrade
 * commit exists (CommitCreated), where only Finalize can complete the update.
 */
export async function invokeUpdateOperatorRollback(targetRoot, transaction, write) {
  const status = psString(transaction.data.status);
  if (psEq(status, 'CommitCreated')) throw fail('The upgrade commit already exists, so the update can no longer be rolled back; run --mode finalize to complete it.');
  if (!psContains(['Applied', 'Verified'], status)) throw fail(`Rollback requires an Applied or Verified update; the transaction status is ${status}.`);
  if (testUpdateOwnerActive(transaction.data.owner)) throw fail('The update transaction owner is still active; rollback is forbidden.');
  await assertUpdateNoActiveKilo();
  invokeUpdateRollback(targetRoot, transaction);
  write(`Restored every journaled destination of the ${fromVersion()} to ${PACKAGE_VERSION} update: ${transaction.path}`);
  for (const line of updateState.rollbackWarnings) write(line);
}

// ---------------------------------------------------------------------------------------------
// Finalize
// ---------------------------------------------------------------------------------------------

export function getUpdatePathLines(targetRoot, args) {
  const output = invokePackageGit(targetRoot, ['-c', 'core.safecrlf=false', '-c', 'core.quotepath=off', ...args]).output;
  return output.split(LINE_SPLIT).filter((line) => !isNullOrWhiteSpace(line) && !WORKING_COPY_WARNING.test(line));
}

export function assertUpdateGitOperationState(targetRoot) {
  if (invokePackageGit(targetRoot, ['symbolic-ref', '-q', 'HEAD'], [0, 1]).exitCode !== 0) throw fail('Updater refuses a detached HEAD.');
  if (invokePackageGit(targetRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], [0, 1]).exitCode === 0) throw fail('Updater refuses an in-progress merge.');
  let gitDirectory = invokePackageGit(targetRoot, ['rev-parse', '--git-dir']).output;
  if (!path.isAbsolute(gitDirectory)) gitDirectory = path.join(targetRoot, gitDirectory);
  if (exists(path.join(gitDirectory, 'rebase-merge')) || exists(path.join(gitDirectory, 'rebase-apply'))) throw fail('Updater refuses an in-progress rebase.');
}

export function assertUpdateWorkingTreeAllowed(targetRoot, allowedUnstaged, expectedHead, { requireMarkerOnly = false } = {}) {
  assertUpdateGitOperationState(targetRoot);
  const head = netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD']).output);
  if (psNe(head, expectedHead)) throw fail('Git HEAD changed after Apply; Finalize will not absorb another commit.');
  const staged = getUpdatePathLines(targetRoot, ['diff', '--cached', '--name-only']);
  if (staged.length > 0) throw fail(`Finalize refuses pre-existing staged changes: ${staged.join(', ')}`);
  // Keys compare case-insensitively.
  const allowed = new Set(allowedUnstaged.map((item) => toLowerInvariant(item)));
  const unstaged = getUpdatePathLines(targetRoot, ['diff', '--name-only']);
  const unexpected = unstaged.filter((line) => !allowed.has(toLowerInvariant(line)));
  if (unexpected.length > 0) throw fail(`Finalize refuses unrelated unstaged changes: ${unexpected.join(', ')}`);
  const untracked = getUpdatePathLines(targetRoot, ['ls-files', '--others', '--exclude-standard']);
  const unexpectedUntracked = untracked.filter((line) => !allowed.has(toLowerInvariant(line)));
  if (unexpectedUntracked.length > 0) throw fail(`Finalize refuses unrelated untracked changes: ${unexpectedUntracked.join(', ')}`);
  // After the upgrade commit only the working version marker may differ from HEAD: still the old
  // content, or (when the edge moves the marker) the new marker still absent and the old one untracked.
  if (requireMarkerOnly && (unstaged.length !== 1 || psNe(unstaged[0], VERSION_MARKER_NAME)
    || untracked.some((line) => !(markerMoves() && psEq(line, getUpdatePredecessorMarker()))))) {
    throw fail('Commit-created recovery requires only the old working-tree version marker to differ.');
  }
}

export function backupUpdateGitIndex(targetRoot, transaction) {
  const reported = invokePackageGit(targetRoot, ['rev-parse', '--git-path', 'index']).output;
  const indexPath = path.isAbsolute(reported) ? reported : path.join(targetRoot, reported);
  if (!isFile(indexPath)) throw fail('Git index is missing before update Finalize.');
  const backup = path.join(psString(transaction.data.backupRoot), `git-index-${newGuidN()}.bak`);
  copyPackageFileCreateNew(indexPath, backup);
  transaction.data.gitIndexPath = indexPath;
  transaction.data.gitIndexBackup = backup;
  transaction.data.gitIndexSha256 = getPackageSha256(backup);
  saveUpdateJournal(transaction);
}

/** Runs Git with GIT_INDEX_FILE pointing at `indexPath` (only for this child process). */
export function invokeUpdateGitWithIndex(targetRoot, indexPath, args, expectedExitCodes = [0]) {
  return runGit(targetRoot, args, expectedExitCodes, { env: { ...process.env, GIT_INDEX_FILE: indexPath } });
}

export function newUpdateFinalizeGitIndex(transaction) {
  const candidate = path.join(psString(transaction.data.backupRoot), 'fi');
  transaction.data.finalizeGitIndex = candidate;
  transaction.data.finalizeGitIndexSha256 = '';
  transaction.data.finalizeGitIndexState = 'Planned';
  saveUpdateJournal(transaction);
  copyPackageFileCreateNew(psString(transaction.data.gitIndexBackup), candidate);
  invokeUpdateFinalizeTermination('alternate-index-created');
  transaction.data.finalizeGitIndexSha256 = getPackageSha256(candidate);
  transaction.data.finalizeGitIndexState = 'Created';
  saveUpdateJournal(transaction);
  return candidate;
}

export function assertUpdateFinalizeGitIndexPath(transaction, candidate) {
  const actual = getPackageCanonicalPath(candidate);
  const backupRoot = psString(transaction.data.backupRoot);
  const allowed = [getPackageCanonicalPath(path.join(backupRoot, 'fi')), getPackageCanonicalPath(path.join(backupRoot, 'fir'))];
  if (!psContains(allowed, actual)) throw fail('Finalize Git index scratch path is outside its transaction-owned allowlist.');
  assertPackageNoReparseAncestors(actual);
}

export function promoteUpdateGitIndex(transaction) {
  const indexPath = psString(transaction.data.gitIndexPath);
  const backupHash = psString(transaction.data.gitIndexSha256);
  const targetPath = psString(transaction.data.finalizeGitIndex);
  const targetHash = psString(transaction.data.finalizeGitIndexSha256);
  if (!isFile(targetPath) || psNe(getPackageSha256(targetPath), targetHash)) throw fail('Finalize Git index candidate is missing or corrupt.');
  const currentHash = getPackageSha256(indexPath);
  if (psEq(currentHash, targetHash)) return;
  if (psNe(currentHash, backupHash)) throw fail('Git index is not a recognized pre-Finalize state; recovery refuses to overwrite it.');
  const temporary = `${indexPath}.${newGuidN()}.finalize`;
  try {
    fs.writeFileSync(temporary, fs.readFileSync(targetPath));
    if (psNe(getPackageSha256(temporary), targetHash)) throw fail('Finalize Git index temporary hash mismatch.');
    renameOverFile(temporary, indexPath);
    if (psNe(getPackageSha256(indexPath), targetHash)) throw fail('Finalize Git index promotion hash mismatch.');
  } finally {
    if (exists(temporary)) { try { fs.rmSync(temporary, { force: true }); } catch { /* SilentlyContinue */ } }
  }
}

export function resetUpdateFinalizeGitIndex(transaction, { preserveExpectedTree = false } = {}) {
  const candidate = psString(transaction.data.finalizeGitIndex);
  if (!isNullOrWhiteSpace(candidate)) {
    assertUpdateFinalizeGitIndexPath(transaction, candidate);
    if (isFile(candidate)) fs.rmSync(candidate, { force: true });
    else if (exists(candidate)) throw fail('Finalize Git index scratch is not a regular file.');
    const lockPath = `${candidate}.lock`;
    assertPackageNoReparseAncestors(lockPath);
    if (isFile(lockPath)) fs.rmSync(lockPath, { force: true });
    else if (exists(lockPath)) throw fail('Finalize Git index scratch lock is not a regular file.');
  }
  transaction.data.finalizeGitIndex = '';
  transaction.data.finalizeGitIndexSha256 = '';
  transaction.data.finalizeGitIndexState = 'Discarded';
  if (!preserveExpectedTree) transaction.data.expectedTree = '';
}

export function ensureUpdateTargetGitIndex(targetRoot, transaction) {
  const indexPath = psString(transaction.data.gitIndexPath);
  const currentHash = getPackageSha256(indexPath);
  const targetHash = psString(transaction.data.finalizeGitIndexSha256);
  if (!isNullOrWhiteSpace(targetHash) && psEq(currentHash, targetHash)) return;
  if (psNe(currentHash, psString(transaction.data.gitIndexSha256))) throw fail('Git index changed after Finalize interruption; recovery refuses to overwrite it.');
  const expectedTree = psString(transaction.data.expectedTree);
  if (!GIT_OBJECT_PATTERN.test(expectedTree)) throw fail('Finalize recovery is missing the expected Git tree.');
  const recordedCandidate = psString(transaction.data.finalizeGitIndex);
  if (!isNullOrWhiteSpace(targetHash) && isFile(recordedCandidate) && psEq(getPackageSha256(recordedCandidate), targetHash)) {
    promoteUpdateGitIndex(transaction);
    return;
  }
  resetUpdateFinalizeGitIndex(transaction, { preserveExpectedTree: true });
  const candidate = path.join(psString(transaction.data.backupRoot), 'fir');
  transaction.data.finalizeGitIndex = candidate;
  transaction.data.finalizeGitIndexSha256 = '';
  transaction.data.finalizeGitIndexState = 'RecoveryPlanned';
  saveUpdateJournal(transaction);
  invokeUpdateGitWithIndex(targetRoot, candidate, ['read-tree', expectedTree]);
  transaction.data.finalizeGitIndexSha256 = getPackageSha256(candidate);
  transaction.data.finalizeGitIndexState = 'RecoveryReady';
  saveUpdateJournal(transaction);
  promoteUpdateGitIndex(transaction);
}

export function restoreUpdateGitIndex(transaction) {
  const backup = transaction.data.gitIndexBackup;
  if (backup === null || backup === undefined || isNullOrWhiteSpace(psString(backup))) return;
  if (psNe(getPackageSha256(psString(backup)), psString(transaction.data.gitIndexSha256))) throw fail('Git index rollback backup is corrupt.');
  const currentHash = getPackageSha256(psString(transaction.data.gitIndexPath));
  if (psEq(currentHash, psString(transaction.data.gitIndexSha256))) return;
  const targetHash = psString(transaction.data.finalizeGitIndexSha256);
  if (isNullOrWhiteSpace(targetHash) || psNe(currentHash, targetHash)) throw fail('Git index is not a recognized updater state; recovery refuses to overwrite it.');
  fs.writeFileSync(psString(transaction.data.gitIndexPath), fs.readFileSync(psString(backup)));
}

export function restoreUpdatePredecessorInstalledManifest(targetRoot, transaction) {
  const mutation = transaction.data.finalizeMutation;
  if (psContains(['Promoting', 'Applied'], psString(mutation.status))) {
    const destination = resolvePackageRelativePath(targetRoot, psString(mutation.path));
    if (!isFile(destination)) throw fail('Installed-manifest rollback destination disappeared.');
    const currentHash = getPackageSha256(destination);
    if (psNe(currentHash, psString(mutation.priorSha256))) {
      if (psNe(currentHash, psString(mutation.targetSha256))) throw fail('Installed-manifest rollback refuses unrecognized destination bytes.');
      copyUpdatePromotedFile(targetRoot, psString(mutation.backup), psString(mutation.path), psString(mutation.temporaryPath), psString(mutation.priorSha256));
    }
    mutation.status = 'Planned';
    saveUpdateJournal(transaction);
  }
}

/**
 * The commit point of Finalize: writes the target version marker (temporary file, then rename) while
 * the predecessor marker still holds exactly the predecessor version. When the edge moves the marker,
 * the new `.firstbrain-version` is created and never replaces an existing file.
 */
export function writeUpdateVersionMarkerLast(packageRoot, targetRoot) {
  const source = resolvePackageRelativePath(packageRoot, FINALIZE_VERSION_RELATIVE_PATH);
  if (psNe(netTrim(readTextLenient(fs.readFileSync(source))), PACKAGE_VERSION)) throw fail('Target version input is invalid.');
  const predecessor = joinRelative(targetRoot, getUpdatePredecessorMarker());
  if (!isFile(predecessor) || psNe(netTrim(readTextLenient(fs.readFileSync(predecessor))), fromVersion())) throw fail('Working version marker changed before final promotion.');
  const destination = joinRelative(targetRoot, VERSION_MARKER_NAME);
  const temporary = joinRelative(targetRoot, `${VERSION_MARKER_NAME}.${newGuidN()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${PACKAGE_VERSION}\n`, 'utf8');
    if (markerMoves()) renameNoReplace(temporary, destination);
    else renameOverFile(temporary, destination);
  } finally {
    if (exists(temporary)) { try { fs.rmSync(temporary, { force: true }); } catch { /* SilentlyContinue */ } }
  }
}

/**
 * After the marker move: deletes the predecessor marker (`.beyin-version`) once the new marker holds
 * the target version, and only while it still reads exactly the predecessor version (idempotent).
 */
export function removeUpdateLegacyVersionMarker(targetRoot) {
  if (!markerMoves()) return;
  const legacy = joinRelative(targetRoot, getUpdatePredecessorMarker());
  if (!exists(legacy)) return;
  if (!isFile(legacy) || psNe(readPackageVersionMarker(targetRoot, getUpdatePredecessorMarker()), fromVersion())) {
    throw fail(`The old version marker ${getUpdatePredecessorMarker()} no longer holds ${fromVersion()}; inspect it and delete it by hand.`);
  }
  if (psNe(readPackageVersionMarker(targetRoot, VERSION_MARKER_NAME), PACKAGE_VERSION)) throw fail(`The old version marker is removed only after ${VERSION_MARKER_NAME} holds ${PACKAGE_VERSION}.`);
  fs.rmSync(legacy, { force: true });
}

// The parent, target version marker ('' when HEAD has none), and tree of HEAD. A HEAD without the
// target marker (for example a substituted commit that still carries only the old marker) is reported
// as an unexpected HEAD by the callers instead of as a raw Git failure.
function headState(targetRoot) {
  const marker = invokePackageGit(targetRoot, ['show', `HEAD:${VERSION_MARKER_NAME}`], [0, 128]);
  return {
    parent: netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD^']).output),
    version: marker.exitCode === 0 ? netTrim(marker.output) : '',
    tree: netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD^{tree}']).output),
  };
}

export async function resolveUpdateFinalizeState(packageRoot, targetRoot, manifest, migration, transaction) {
  const status = psString(transaction.data.status);
  if (!psContains(['Finalizing', 'CommitCreated'], status)) return;
  if (testUpdateOwnerActive(transaction.data.owner)) throw fail('The update Finalize transaction owner is still active; concurrent recovery is forbidden.');

  const markers = getPackageTargetVersionMarkers(targetRoot);
  // The predecessor working marker (the old name when the edge moves it) and whether the target marker
  // was already promoted.
  const predecessor = markerMoves() ? markers.legacy : markers.current;
  const promoted = markerMoves() ? markers.currentPresent : psEq(markers.current, PACKAGE_VERSION);
  const head = netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD']).output);
  const sourceHead = psString(transaction.data.sourceHead);
  const installedSha256 = getPackageSha256(joinRelative(targetRoot, '.brain/managed/installed-manifest.json'));

  if (psEq(status, 'Finalizing') && psEq(head, sourceHead)) {
    if (psNe(predecessor, fromVersion()) || promoted) throw fail('Finalizing recovery found a target marker without an upgrade commit.');
    if (!psContains([psString(transaction.data.sourceInstalledManifestSha256), psString(transaction.data.candidateInstalledManifestSha256)], installedSha256)) {
      throw fail('Finalizing recovery found an unrecognized installed manifest.');
    }
    restoreUpdateGitIndex(transaction);
    restoreUpdatePredecessorInstalledManifest(targetRoot, transaction);
    resetUpdateFinalizeGitIndex(transaction);
    transaction.data.finalizeMutation.status = 'Planned';
    transaction.data.status = 'Verified';
    saveUpdateJournal(transaction);
    await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction);
    return;
  }

  if (psEq(head, sourceHead)) throw fail('Commit-created recovery did not find the recorded upgrade commit.');
  const current = headState(targetRoot);
  if (psNe(current.parent, sourceHead) || psNe(current.version, PACKAGE_VERSION) || psNe(current.tree, psString(transaction.data.expectedTree))) {
    throw fail('Finalize recovery found an unexpected Git HEAD.');
  }
  if (psNe(installedSha256, psString(transaction.data.candidateInstalledManifestSha256))) throw fail('Finalize recovery requires the exact target installed manifest.');
  if (!isNullOrWhiteSpace(psString(transaction.data.targetCommit)) && psNe(psString(transaction.data.targetCommit), head)) throw fail('Finalize recovery target commit does not match Git HEAD.');
  ensureUpdateTargetGitIndex(targetRoot, transaction);
  transaction.data.targetCommit = head;
  transaction.data.status = 'CommitCreated';
  saveUpdateJournal(transaction);

  if (!promoted) {
    // The commit exists but the marker was not promoted yet: Finalize resumes at the marker write.
    if (psNe(predecessor, fromVersion())) throw fail('Finalize recovery found an unsupported version marker.');
    await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction, { allowCommitCreated: true });
    return;
  }
  if (psNe(markers.current, PACKAGE_VERSION)) throw fail('Finalize recovery found an unsupported version marker.');
  if (exists(resolvePackageRelativePath(targetRoot, UPDATE_PENDING_RELATIVE_PATH))) throw fail('Completed marker recovery found an unexpected pending marker.');
  // The marker was promoted; an old marker still holding the predecessor version is the interrupted
  // post-commit cleanup, which completes here.
  if (markerMoves() && markers.legacyPresent) removeUpdateLegacyVersionMarker(targetRoot);
  await assertPackageInstalledPayload(targetRoot, manifest, { requireVersion: true });
  assertUpdateGitBase(targetRoot, PACKAGE_VERSION);
  assertUpdateWorkingTreeAllowed(targetRoot, [], head);
  transaction.data.status = 'Complete';
  saveUpdateJournal(transaction);
}

export async function completeUpdateMarkerPromotion(packageRoot, targetRoot, transaction, manifest, migration) {
  await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction, { allowCommitCreated: true });
  assertUpdateWorkingTreeAllowed(targetRoot, markerMoves() ? [...VERSION_MARKER_NAMES] : [VERSION_MARKER_NAME], psString(transaction.data.targetCommit), { requireMarkerOnly: true });
  removeUpdatePendingMarker(targetRoot, transaction);
  invokeUpdateFinalizeTermination('pending-removed');
  if (process.env.FIRSTBRAIN_TEST_FAIL_UPDATE_FINALIZE_BEFORE_MARKER !== undefined && psEq(process.env.FIRSTBRAIN_TEST_FAIL_UPDATE_FINALIZE_BEFORE_MARKER, '1')) {
    writePackageJsonAtomic(resolvePackageRelativePath(targetRoot, UPDATE_PENDING_RELATIVE_PATH), pendingMarkerValue(transaction, 'recreatedUtc'));
    throw fail('Injected Finalize failure before version-marker promotion.');
  }
  writeUpdateVersionMarkerLast(packageRoot, targetRoot);
  invokeUpdateFinalizeTermination('marker-promoted');
  if (markerMoves()) {
    removeUpdateLegacyVersionMarker(targetRoot);
    invokeUpdateFinalizeTermination('legacy-marker-removed');
  }
  transaction.data.status = 'Complete';
  saveUpdateJournal(transaction);
}

/** Whether a mutation's path is staged by Finalize. */
function stagedByFinalize(targetRoot, mutation) {
  const kind = psString(mutation.kind);
  if (kind === 'overlay-ledger') return false;
  // The retired overlay ledger is ignored runtime state, and a removed path (an overlay addition, or a
  // reviewed removal) is staged only when Git tracks it (an untracked deletion has nothing to stage).
  if (kind === 'remove' || kind === 'retire' || kind === 'data-delete') return !isNullOrWhiteSpace(invokePackageGit(targetRoot, ['ls-files', '--', psString(mutation.path)]).output);
  return true;
}

/**
 * Reviewed removals that an absorbed DEV overlay had already deleted: they get no journaled mutation
 * (nothing is left to back up), but their deletion may still be uncommitted, so Finalize must allow it
 * and stage it when Git still tracks the path (otherwise Finalize would refuse it as unrelated).
 */
function getOverlayRetiredPaths(targetRoot, transaction) {
  const devOverlay = transaction.data.devOverlay ?? null;
  if (devOverlay === null) return [];
  const removed = psArray(devOverlay.removed).map(psString);
  return getUpdateRemoveManagedPaths().filter((item) => psCContains(removed, item) && !exists(resolvePackageRelativePath(targetRoot, item)));
}

export async function invokeUpdateFinalize(packageRoot, targetRoot, manifest, migration, transaction) {
  if (psEq(transaction.data.status, 'CommitCreated')) {
    await completeUpdateMarkerPromotion(packageRoot, targetRoot, transaction, manifest, migration);
    return psString(transaction.data.targetCommit);
  }
  if (psNe(transaction.data.status, 'Verified')) throw fail(`Verify must complete before Finalize. Current update status: ${psString(transaction.data.status)}`);
  await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction);
  const overlayRetired = getOverlayRetiredPaths(targetRoot, transaction);
  const allowed = [...transaction.data.mutations.map((mutation) => psString(mutation.path)), ...overlayRetired];
  assertUpdateWorkingTreeAllowed(targetRoot, allowed, psString(transaction.data.sourceHead));
  await assertUpdateNoActiveKilo();
  backupUpdateGitIndex(targetRoot, transaction);

  transaction.data.status = 'Finalizing';
  transaction.data.owner = getUpdateOwner();
  saveUpdateJournal(transaction);
  invokeUpdateFinalizeTermination('finalizing-journaled');

  let commitCreated = false;
  try {
    const finalizeMutation = transaction.data.finalizeMutation;
    finalizeMutation.status = 'Promoting';
    saveUpdateJournal(transaction);
    copyUpdatePromotedFile(targetRoot, psString(transaction.data.candidateInstalledManifest), psString(finalizeMutation.path), psString(finalizeMutation.temporaryPath), psString(finalizeMutation.targetSha256));
    invokeUpdateFinalizeTermination('manifest-promoted');
    finalizeMutation.status = 'Applied';
    saveUpdateJournal(transaction);
    invokeUpdateFinalizeTermination('manifest-journaled');
    if (process.env.FIRSTBRAIN_TEST_FAIL_UPDATE_FINALIZE_AFTER_MANIFEST !== undefined && psEq(process.env.FIRSTBRAIN_TEST_FAIL_UPDATE_FINALIZE_AFTER_MANIFEST, '1')) {
      throw fail('Injected Finalize failure after installed-manifest promotion.');
    }

    const trackedRetired = overlayRetired.filter((item) => !isNullOrWhiteSpace(invokePackageGit(targetRoot, ['ls-files', '--', item]).output));
    const stagePaths = [...transaction.data.mutations.filter((mutation) => stagedByFinalize(targetRoot, mutation)).map((mutation) => psString(mutation.path)), ...trackedRetired, '.brain/managed/installed-manifest.json'];
    const finalizeIndex = newUpdateFinalizeGitIndex(transaction);
    transaction.data.finalizeGitIndexState = 'Adding';
    saveUpdateJournal(transaction);
    invokeUpdateGitWithIndex(targetRoot, finalizeIndex, ['add', '--', ...stagePaths]);
    invokeUpdateFinalizeTermination('alternate-index-added');
    transaction.data.finalizeGitIndexSha256 = getPackageSha256(finalizeIndex);
    transaction.data.finalizeGitIndexState = 'Added';
    saveUpdateJournal(transaction);
    const versionSource = resolvePackageRelativePath(packageRoot, FINALIZE_VERSION_RELATIVE_PATH);
    const blob = invokePackageGit(targetRoot, ['hash-object', '-w', versionSource]).output.split(LINE_SPLIT).filter((line) => GIT_OBJECT_PATTERN.test(line));
    if (blob.length !== 1) throw fail('Git did not return one valid target-version blob hash.');
    transaction.data.finalizeGitIndexState = 'UpdatingVersion';
    saveUpdateJournal(transaction);
    invokeUpdateGitWithIndex(targetRoot, finalizeIndex, ['update-index', '--add', '--cacheinfo', `100644,${blob[0]},${VERSION_MARKER_NAME}`]);
    // The marker move commits the new marker and the deletion of the old one together.
    const markerPaths = markerMoves() ? [VERSION_MARKER_NAME, getUpdatePredecessorMarker()] : [VERSION_MARKER_NAME];
    if (markerMoves()) invokeUpdateGitWithIndex(targetRoot, finalizeIndex, ['update-index', '--force-remove', '--', getUpdatePredecessorMarker()]);
    invokeUpdateFinalizeTermination('alternate-index-version-updated');
    const staged = invokeUpdateGitWithIndex(targetRoot, finalizeIndex, ['-c', 'core.safecrlf=false', '-c', 'core.quotepath=off', 'diff', '--cached', '--name-only']).output
      .split(LINE_SPLIT).filter((line) => !isNullOrWhiteSpace(line) && !WORKING_COPY_WARNING.test(line));
    const allowedStaged = new Set([...stagePaths, ...markerPaths].map((item) => toLowerInvariant(item)));
    const unexpectedStaged = staged.filter((line) => !allowedStaged.has(toLowerInvariant(line)));
    if (unexpectedStaged.length > 0 || markerPaths.some((marker) => !psContains(staged, marker))) throw fail('Updater staged an unrelated path or omitted the target version marker.');
    const tree = invokeUpdateGitWithIndex(targetRoot, finalizeIndex, ['write-tree']).output.split(LINE_SPLIT).filter((line) => GIT_OBJECT_PATTERN.test(line));
    if (tree.length !== 1) throw fail('Git did not return one valid expected tree hash.');
    transaction.data.expectedTree = tree[0];
    transaction.data.finalizeGitIndexSha256 = getPackageSha256(finalizeIndex);
    transaction.data.finalizeGitIndexState = 'Staged';
    saveUpdateJournal(transaction);
    invokeUpdateFinalizeTermination('index-staged');
    const message = updateState.identity !== null
      ? `Upgrade to ${PACKAGE_DISPLAY_NAME} ${PACKAGE_VERSION} from ${LEGACY_PACKAGE_DISPLAY_NAME} ${fromVersion()}`
      : `Upgrade ${PACKAGE_DISPLAY_NAME} ${fromVersion()} to ${PACKAGE_VERSION}`;
    invokeUpdateGitWithIndex(targetRoot, finalizeIndex, ['-c', `user.name=${PACKAGE_DISPLAY_NAME} Updater`, '-c', `user.email=${PACKAGE_NAME}@localhost`, 'commit', '-q', '-m', message]);
    invokeUpdateFinalizeTermination('commit-created');
    const commit = netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD']).output);
    const created = headState(targetRoot);
    if (psNe(created.parent, psString(transaction.data.sourceHead)) || psNe(created.version, PACKAGE_VERSION) || psNe(created.tree, psString(transaction.data.expectedTree))) {
      throw fail('Upgrade commit parent, version marker, or tree is invalid.');
    }
    transaction.data.finalizeGitIndexSha256 = getPackageSha256(finalizeIndex);
    transaction.data.finalizeGitIndexState = 'TargetReady';
    saveUpdateJournal(transaction);
    promoteUpdateGitIndex(transaction);
    transaction.data.finalizeGitIndexState = 'Promoted';
    saveUpdateJournal(transaction);
    invokeUpdateFinalizeTermination('index-promoted');
    transaction.data.targetCommit = commit;
    transaction.data.status = 'CommitCreated';
    saveUpdateJournal(transaction);
    invokeUpdateFinalizeTermination('commit-journaled');
    commitCreated = true;
    await completeUpdateMarkerPromotion(packageRoot, targetRoot, transaction, manifest, migration);
    return commit;
  } catch (error) {
    if (!commitCreated) {
      const currentHead = netTrim(invokePackageGit(targetRoot, ['rev-parse', 'HEAD']).output);
      if (psNe(currentHead, psString(transaction.data.sourceHead))) {
        try {
          const current = headState(targetRoot);
          if (psEq(current.version, PACKAGE_VERSION) && psEq(current.parent, psString(transaction.data.sourceHead)) && psEq(current.tree, psString(transaction.data.expectedTree))) {
            ensureUpdateTargetGitIndex(targetRoot, transaction);
            transaction.data.targetCommit = currentHead;
            transaction.data.status = 'CommitCreated';
            saveUpdateJournal(transaction);
          }
        } catch { /* fall through to the unexpected-HEAD refusal unless the commit was recorded */ }
        if (psEq(transaction.data.status, 'CommitCreated')) throw error;
        throw fail(`Finalize changed Git HEAD unexpectedly; the ${fromVersion()} marker is retained for manual inspection.`);
      }
      restoreUpdateGitIndex(transaction);
      restoreUpdatePredecessorInstalledManifest(targetRoot, transaction);
      resetUpdateFinalizeGitIndex(transaction);
      transaction.data.status = 'Verified';
      saveUpdateJournal(transaction);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Target state
// ---------------------------------------------------------------------------------------------

export async function getUpdateState(packageRoot, targetRoot, manifest, migration) {
  const initial = getPackageTargetVersionMarkers(targetRoot);
  if (!initial.currentPresent && !(markerMoves() && initial.legacyPresent)) throw fail('Updater requires a complete finalized version marker in the current directory.');
  const journalPath = getUpdateJournalPath(targetRoot);
  let transaction = null;
  if (isFile(journalPath)) {
    transaction = getUpdateTransaction(targetRoot);
    if (psContains(['Finalizing', 'CommitCreated'], psString(transaction.data.status))) {
      await resolveUpdateFinalizeState(packageRoot, targetRoot, manifest, migration, transaction);
    }
  }
  const markers = getPackageTargetVersionMarkers(targetRoot);
  // The marker in effect: the current name when present, else (on an edge that moves it) the old one.
  const version = markers.currentPresent ? markers.current : markers.legacy;
  if (markers.currentPresent && psEq(markers.current, PACKAGE_VERSION)) {
    // Finished upgrade whose old-marker cleanup was interrupted: complete it (any mode does).
    if (markers.legacyPresent) {
      if (markerMoves() && psEq(markers.legacy, fromVersion())) removeUpdateLegacyVersionMarker(targetRoot);
      else throw fail(`Both ${VERSION_MARKER_NAME} and ${LEGACY_VERSION_MARKER_NAME} exist; remove the stale ${LEGACY_VERSION_MARKER_NAME} by hand.`);
    }
    // An exact current installation may carry a later Fast overlay; it must be intact.
    const installedPath = joinRelative(targetRoot, '.brain/managed/installed-manifest.json');
    const currentOverlay = readPackageFastLedger(targetRoot, readPackageJson(installedPath), getPackageSha256(installedPath));
    await assertPackageInstalledPayload(targetRoot, manifest, { requireVersion: true, devOverlay: currentOverlay });
    return { name: 'Current', version, source: null, transaction: null, overlay: currentOverlay };
  }
  if (psNe(version, fromVersion()) || (markers.currentPresent && markerMoves())) throw fail(`No reviewed migration exists from '${version}' to ${PACKAGE_VERSION}.`);
  if (isFile(journalPath)) {
    const status = psString(transaction.data.status);
    if (psContains(['Applied', 'Verified', 'CommitCreated'], status)) {
      await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, transaction, { allowCommitCreated: true });
      return { name: psEq(status, 'CommitCreated') ? 'CommitCreated' : 'Applied', version, source: null, transaction };
    }
    if (psContains(['Applying', 'RollingBack', 'RollbackFailed'], status)) throw fail(`An incomplete update transaction requires explicit inactive-owner recovery: ${journalPath}`);
  }
  const source = await assertUpdateSourceState(packageRoot, targetRoot, migration);
  return { name: 'Source', version, source, transaction: null };
}

/** The canonical path of the transaction root (for the shared Fast/Full target lock). */
export function getUpdateLockParent() {
  return getPackageCanonicalPath(getPackageTransactionRoots().transactions);
}
