// Shared fixtures for the Node Full-updater tests (tests/node/updater*.test.mjs, lifecycle.test.mjs,
// upgrade-*.test.mjs): releases built by scripts/build-release.mjs into a temporary directory, Node
// test doubles for the Kilo and Claude Code CLIs, and helpers to run scripts/update.mjs.
//
// Two predecessors exist. The generic tests use tests/node/helpers/next-release.mjs: the current
// source, built and installed with its own installer, upgraded by a synthetic next release built from
// a temporary source copy (no release archive needed). The legacy-specific tests (upgrade-*.test.mjs)
// replay the immutable releases/0.4.2 archive (tests/node/helpers/archived-install.mjs) and run the
// real 0.4.2 -> 1.0.0 identity upgrade with the updater of the published 1.0.0 release
// (releases/1.0.0), which owns that edge: since 1.1.0 this source's updater runs only the edge to its
// own version. They skip when either archive is absent. Every vault lives under the OS temp
// directory; nothing here touches the live vault.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { convertToPackageCanonicalJson } from '../../../scripts/lib/canonical-json.mjs';
import { dotnetUtcNow } from '../../../scripts/lib/compat.mjs';
import {
  LEGACY_PACKAGE_DATA_STEP_IDS,
  convertPackageIdentityMarkers,
  getPackageDataStepCatalog,
  getPackageFastDigest,
  getPackageIdentityFileKind,
  invokePackageDataSteps,
} from '../../../scripts/lib/package-fast.mjs';
import { archivedRelease, installArchivedRelease } from './archived-install.mjs';
import {
  cleanEnv,
  copyTree,
  PACKAGE_VERSION,
  removeDirectory,
  sha256,
  SOURCE_ROOT,
  tempDirectory,
  writeClaudeMock,
  writeKiloMock,
} from './vault-fixture.mjs';

// The legacy edge: the archived 0.4.2 predecessor and the archived 1.0.0 release that upgrades it.
export const TARGET_VERSION = '1.0.0';
export const PREDECESSOR_VERSION = '0.4.2';
/** The release archives every legacy test needs (pass them to archiveSkip). */
export const LEGACY_ARCHIVES = Object.freeze([PREDECESSOR_VERSION, TARGET_VERSION]);
export const RELEASE_FILES = ['README.md', 'brain.md', 'SETUP.md', 'LICENSE'];
export const RELEASE_DIRECTORIES = ['docs', 'migrations', 'data-steps', 'scripts', 'release', 'src'];
export const FIXTURE_EVENT = 'kilo:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
export const FIXTURE_DIGEST = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FIXTURE_GIT = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost' };

/** `FIRSTBRAIN_TEST_SLICE=k/n` (run-all splits the fault loops across processes); default 0/1. */
export function testSlice() {
  const value = process.env.FIRSTBRAIN_TEST_SLICE ?? '0/1';
  const match = /^(\d+)\/([1-9]\d*)$/u.exec(value);
  if (!match || Number(match[1]) >= Number(match[2])) throw new Error(`Invalid FIRSTBRAIN_TEST_SLICE: ${value}`);
  return { index: Number(match[1]), count: Number(match[2]) };
}

/** The version a source tree builds (its release/finalize/.firstbrain-version). */
export function sourceVersion(source) {
  return fs.readFileSync(path.join(source, 'release', 'finalize', '.firstbrain-version'), 'utf8').trim();
}

/** Builds a release of `source` (default: this checkout) into `output` with scripts/build-release.mjs. */
export function buildRelease(output, source = SOURCE_ROOT) {
  const result = spawnSync(process.execPath, [path.join(source, 'scripts', 'build-release.mjs'), '--output-directory', output], {
    cwd: source, encoding: 'utf8', windowsHide: true, env: cleanEnv(), maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `Release build failed: ${result.stdout}${result.stderr}`);
  return path.join(output, `firstbrain-${sourceVersion(source)}`);
}

/**
 * A source tree of the archived 1.0.0 release at `target`, for builds of an edited legacy edge: the
 * built release without its manifest, its plugin moved from the reserved payload slot to
 * src/firstbrain.mjs (where build-release reads it). Built with its own build-release.mjs it gives
 * back the archived bytes.
 */
export function copyLegacySource(target) {
  copyTree(archivedRelease(TARGET_VERSION), target);
  fs.rmSync(path.join(target, 'release', 'manifest.json'));
  fs.mkdirSync(path.join(target, 'src'), { recursive: true });
  fs.renameSync(path.join(target, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs'), path.join(target, 'src', 'firstbrain.mjs'));
  return target;
}

/** A copy of this source shaped for build-release (no Git, no releases/). */
export function copySource(target) {
  fs.mkdirSync(target, { recursive: true });
  for (const file of RELEASE_FILES) fs.copyFileSync(path.join(SOURCE_ROOT, file), path.join(target, file));
  for (const directory of RELEASE_DIRECTORIES) copyTree(path.join(SOURCE_ROOT, directory), path.join(target, directory));
  return target;
}

export function git(root, args, { env = {}, allowFailure = false } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, env: cleanEnv({ ...FIXTURE_GIT, ...env }) });
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

export function commitAll(root, message) {
  git(root, ['add', '-A']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '-m', message]);
}

/** Directories and file hashes outside .git and runtime state. */
export function targetDigest(root) {
  const lines = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (relative === '.git' || relative === '.brain/runtime/state') continue;
      if (entry.isDirectory()) { lines.push(`dir:${relative}`); walk(full); } else lines.push(`${relative}=${sha256(full)}`);
    }
  };
  walk(root);
  return lines.join('\n');
}

export function readText(root, relative) {
  return fs.readFileSync(path.join(root, ...relative.split('/')), 'utf8');
}

export function writeText(root, relative, text) {
  const file = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

export function readJson(root, relative) {
  return JSON.parse(readText(root, relative).replace(/^﻿/u, ''));
}

export function writeJson(root, relative, value) {
  return writeText(root, relative, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * The version marker in effect: `.firstbrain-version` once it exists (1.0.0 and later, and an upgraded
 * vault), otherwise the pre-1.0 `.beyin-version` of a 0.4.2 predecessor.
 */
export function marker(root) {
  return readText(root, pathExists(root, '.firstbrain-version') ? '.firstbrain-version' : '.beyin-version').trim();
}

export function fileSha(root, relative) {
  return sha256(path.join(root, ...relative.split('/')));
}

export function pathExists(root, relative) {
  return fs.existsSync(path.join(root, ...relative.split('/')));
}

/**
 * A validated daily summary and its processed-daily ledger in the marker `family` of the predecessor:
 * `firstbrain` for a 1.0.0 or later vault, the legacy family (the default) for the 0.4.2 predecessor,
 * whose identity the 1.0.0 identity step renames.
 */
export function addValidatedDailyBaseline(root, { family = 'kilo-brain' } = {}) {
  const entry = `# Daily Memory - 2026-09-16\n\n<!-- ${family}:summary-entry:begin eventId=${FIXTURE_EVENT} sourceDigest=${FIXTURE_DIGEST} -->\n## Predecessor migration fixture\n\n- Event ID: \`${FIXTURE_EVENT}\`\n- Source digest: \`${FIXTURE_DIGEST}\`\n- Tags: \`migration-fixture\`\n\nValidated fixture summary.\n\n### Explicit facts\n\n- None.\n\n### Decisions\n\n- None.\n\n### Projects\n\n- None.\n\n### People\n\n- None.\n\n### Thread updates\n\n- None.\n<!-- ${family}:summary-entry:end eventId=${FIXTURE_EVENT} sourceDigest=${FIXTURE_DIGEST} -->\n`;
  writeText(root, 'memory/daily/2026-09-16.md', entry);
  writeJson(root, 'memory/processed-daily.json', { $schema: `${family}://processed-daily/v1`, schemaVersion: 1, processed: [{ eventId: FIXTURE_EVENT, sourceDigest: FIXTURE_DIGEST }] });
  commitAll(root, 'Fixture validated daily baseline');
}

/**
 * One test file's scratch area: a release (none with `build: false`; with `legacy: true` a copy of
 * the archived 1.0.0 release, the updater of the legacy edge; otherwise a build of this source),
 * isolated external roots, CLI doubles, and a counter for target directories.
 */
export function createUpdaterContext(prefix, { build = true, legacy = false } = {}) {
  const scratch = tempDirectory(prefix);
  const context = {
    scratch,
    release: null,
    updater: null,
    counter: 0,
    env: cleanEnv({
      FIRSTBRAIN_TRANSACTION_ROOT: path.join(scratch, 'external', 'transactions'),
      FIRSTBRAIN_BACKUP_ROOT: path.join(scratch, 'external', 'backups'),
      FIRSTBRAIN_TEST_PASS_ROOT: path.join(scratch, 'external', 'test-passes'),
      // The pre-1.0 transaction root the updater only reads (never the machine's real one).
      FIRSTBRAIN_TEST_LEGACY_TRANSACTION_ROOT: path.join(scratch, 'external', 'legacy-transactions'),
      FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch, { name: 'default-kilo.mjs' }),
      FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch, { name: 'claude-current.mjs' }),
    }),
  };
  for (const name of Object.keys(context.env)) {
    if (/^FIRSTBRAIN_TEST_(FAIL|TERMINATE)_/u.test(name) || name === 'FIRSTBRAIN_TEST_RUNTIME_LOCK_TIMEOUT' || /^KILO_BRAIN_/u.test(name)) delete context.env[name];
  }
  if (legacy) {
    // A copy, so nothing a run writes can reach the immutable archive.
    context.release = path.join(scratch, 'built', `firstbrain-${TARGET_VERSION}`);
    copyTree(archivedRelease(TARGET_VERSION), context.release);
    context.updater = path.join(context.release, 'scripts', 'update.mjs');
  } else if (build) {
    context.release = buildRelease(path.join(scratch, 'built'));
    context.updater = path.join(context.release, 'scripts', 'update.mjs');
  }
  return context;
}

export function disposeUpdaterContext(context) {
  if (context) removeDirectory(context.scratch);
}

export function newTargetPath(context, name) {
  context.counter += 1;
  return path.join(context.scratch, 'targets', `${String(context.counter).padStart(3, '0')}-${name}`);
}

/** The predecessor fixture: the archive installed and finalized, plus the validated daily baseline. */
export function createPredecessorBase(context, name = 'upgrade-base-042') {
  const target = path.join(context.scratch, name);
  installArchivedRelease(archivedRelease(PREDECESSOR_VERSION), target);
  addValidatedDailyBaseline(target);
  return target;
}

/** A byte-identical copy of a fixture vault (journals and locks are keyed by path, so copies are independent). */
export function copyFixture(context, source, name) {
  const target = newTargetPath(context, name);
  copyTree(source, target);
  return target;
}

/** Runs `node <script> <args>` in `cwd` with the context environment plus `extra` (null removes a variable). */
export function runNode(context, cwd, script, args, extra = {}) {
  const env = { ...context.env };
  for (const [name, value] of Object.entries(extra)) {
    if (value === null) delete env[name]; else env[name] = value;
  }
  const result = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { exitCode: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}` };
}

/** Runs one updater mode (`plan`, `apply`, ...) in `target`. */
export function update(context, target, mode, extra = {}, { recover = false, script = context.updater } = {}) {
  return runNode(context, target, script, ['--mode', mode.toLowerCase(), ...(recover ? ['--recover-previous'] : [])], extra);
}

export function lifecycle(context, target, { script = context.updater, extra = {}, modes = ['plan', 'apply', 'verify', 'finalize'] } = {}) {
  for (const mode of modes) {
    const result = update(context, target, mode, extra, { script });
    assert.equal(result.exitCode, 0, `${mode} lifecycle stage failed: ${result.output}`);
  }
}

/**
 * The update journals in the context's transaction root whose target is `target`, for the edge
 * `from` -> `to` (default: the context's edge, else the legacy 0.4.2 -> 1.0.0 edge).
 */
export function findJournals(context, target, from = context.fromVersion ?? PREDECESSOR_VERSION, to = context.toVersion ?? TARGET_VERSION) {
  const root = context.env.FIRSTBRAIN_TRANSACTION_ROOT;
  const found = [];
  if (!fs.existsSync(root)) return found;
  for (const folder of fs.readdirSync(root)) {
    const file = path.join(root, folder, `update-${from}-to-${to}.json`);
    if (!fs.existsSync(file)) continue;
    const journal = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/u, ''));
    if (String(journal.target).toLowerCase() === path.resolve(target).toLowerCase()) found.push({ file, journal });
  }
  return found;
}

/** Edits the migration spec `from` -> `to` of a source copy with `mutate(spec)`. */
export function editMigration(source, mutate, from = PREDECESSOR_VERSION, to = TARGET_VERSION) {
  const file = path.join(source, 'migrations', `${from}-to-${to}`, 'migration.json');
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  mutate(spec);
  fs.writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
}

/** Removes a record from a fixture's installed manifest. */
export function removeInstalledRecord(target, relative) {
  const manifest = readJson(target, '.brain/managed/installed-manifest.json');
  const kept = manifest.files.filter((record) => record.path !== relative);
  assert.equal(kept.length, manifest.files.length - 1, `Installed manifest record is missing for ${relative}`);
  manifest.files = kept;
  writeJson(target, '.brain/managed/installed-manifest.json', manifest);
}

/** Re-records a fixture's installed manifest entry from the file's current bytes. */
export function updateInstalledRecord(target, relative) {
  const manifest = readJson(target, '.brain/managed/installed-manifest.json');
  const record = manifest.files.filter((item) => item.path === relative);
  assert.equal(record.length, 1, `Installed manifest record is missing for ${relative}`);
  const file = path.join(target, ...relative.split('/'));
  record[0].sha256 = sha256(file);
  record[0].size = fs.statSync(file).size;
  writeJson(target, '.brain/managed/installed-manifest.json', manifest);
}

export const PREDECESSOR_OVERLAID = ['AGENTS.md', '.claude/skills/brain-status/SKILL.md', '.brain/runtime/automation.mjs'];

/** Appends a fixture line to a vault file (a Fast-overlaid version of the official bytes). */
function overlayBytes(vault, relative) {
  const file = path.join(vault, ...relative.split('/'));
  fs.appendFileSync(file, /\.(?:m?js)$/u.test(relative) ? '\n// 0.4.2 Fast fixture\n' : /\.ps1$/u.test(relative) ? '\n# 0.4.2 Fast fixture\n' : '\n0.4.2 Fast fixture.\n');
  return file;
}

/**
 * Writes the schema 2 ledger the 0.4.2 Fast route leaves (package kilo-brain) after an Apply that overlaid `files`
 * (`{ path, baseSha256|null, targetSha256|null, targetSize|null }`, already on disk) and recorded
 * `dataSteps` (`{ id, specSha256 }`). Returns the ledger.
 */
export function writePredecessorLedger(vault, files, dataSteps = []) {
  const installedPath = path.join(vault, '.brain', 'managed', 'installed-manifest.json');
  const ordered = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const ledger = {
    schemaVersion: 2,
    package: 'kilo-brain',
    officialVersion: PREDECESSOR_VERSION,
    baseManifestSha256: sha256(installedPath),
    revisionSha256: getPackageFastDigest(ordered, dataSteps),
    previousRevisionSha256: '',
    layer: 1,
    appliedUtc: dotnetUtcNow(new Date(Date.now() - 60000)),
    status: 'active',
    source: { commit: '', dirty: false, treeSha256: 'a'.repeat(64) },
    testGate: { gate: 'quick', override: 'none' },
    files: ordered,
    dataSteps,
  };
  writeText(vault, '.brain/runtime/state/dev-overlay.json', `${convertToPackageCanonicalJson(ledger)}\n`);
  return ledger;
}

/** The ledger and overlaid bytes the 0.4.2 Fast route leaves after an Apply that replaced `PREDECESSOR_OVERLAID`. */
export function applyPredecessorOverlay(vault, relatives = PREDECESSOR_OVERLAID) {
  const installed = readJson(vault, '.brain/managed/installed-manifest.json');
  const files = [];
  for (const relative of relatives) {
    const record = installed.files.find((item) => item.path === relative);
    assert.ok(record, `Installed manifest record is missing for ${relative}`);
    const file = overlayBytes(vault, relative);
    files.push({ path: relative, baseSha256: record.sha256, targetSha256: sha256(file), targetSize: fs.statSync(file).size });
  }
  return writePredecessorLedger(vault, files);
}

// The shape of the live 0.4.2 vault this release upgrades: a Fast overlay that replaced runtime,
// instruction, skill, and plugin files (the PowerShell doctor and checkpoint files this release
// removes among them), added the thread and knowledge review tools, and applied both reviewed data
// steps; and a configuration with an enabled git.backup block and the secrets vault mode.
export const LIVE_LIKE_REPLACED = [
  'AGENTS.md',
  'CLAUDE.md',
  '.brain/runtime/automation.mjs',
  '.brain/runtime/lib/validate.mjs',
  '.claude/skills/brain-doctor/SKILL.md',
  '.kilo/plugin/kilo-brain.mjs',
  '.brain/managed/scripts/brain-checkpoint.ps1',
  '.brain/runtime/powershell/Brain.Common.ps1',
  '.brain/runtime/powershell/Brain.Doctor.ps1',
];
export const LIVE_LIKE_ADDED = ['.brain/runtime/thread-review.mjs', '.brain/runtime/knowledge-review.mjs'];
export const RELEASE_REMOVED = [
  '.brain/managed/scripts/brain-checkpoint.ps1',
  '.brain/managed/scripts/brain-doctor.ps1',
  '.brain/runtime/powershell/Brain.Common.ps1',
  '.brain/runtime/powershell/Brain.Doctor.ps1',
  '.kilo/plugin/kilo-brain.js',
  '.kilo/plugin/kilo-brain.mjs',
];
// The renamed Kilo plugin files the 1.0.0 edge creates.
export const RELEASE_PLUGIN_ADDED = ['.kilo/plugin/firstbrain.js', '.kilo/plugin/firstbrain.mjs'];

/** The configuration blocks the live vault carries beyond the release defaults. */
export function liveLikeConfig(vault, backupUrl) {
  const config = readJson(vault, '.brain/config.json');
  config.git.backup = { enabled: true, remote: 'backup', url: backupUrl, pushAfterCheckpoint: true };
  const ordered = {};
  for (const [key, value] of Object.entries(config)) {
    // The live vault predates the install-time feature choices: the blocks a fresh installation
    // appends after paths are left out, and the secrets block sits before paths as in that vault.
    if (['secrets', 'search', 'review'].includes(key)) continue;
    if (key === 'paths') ordered.secrets = { mode: 'vault' };
    ordered[key] = value;
  }
  writeJson(vault, '.brain/config.json', ordered);
  return ordered;
}

/**
 * Turns an official 0.4.2 vault into the live shape (see LIVE_LIKE_*): the overlay bytes, both data
 * steps applied, the configuration blocks, the backup remote, and a checkpoint commit of everything
 * except the ignored ledger. Returns `{ ledger, backupUrl }`.
 */
export function applyLiveLikeOverlay(vault, backupUrl) {
  const installed = readJson(vault, '.brain/managed/installed-manifest.json');
  const files = [];
  for (const relative of LIVE_LIKE_REPLACED) {
    const record = installed.files.find((item) => item.path === relative);
    assert.ok(record, `Installed manifest record is missing for ${relative}`);
    const file = overlayBytes(vault, relative);
    files.push({ path: relative, baseSha256: record.sha256, targetSha256: sha256(file), targetSize: fs.statSync(file).size });
  }
  for (const relative of LIVE_LIKE_ADDED) {
    // An earlier revision of the tool than this release ships.
    const file = path.join(vault, ...relative.split('/'));
    fs.copyFileSync(path.join(SOURCE_ROOT, 'release', 'payload', ...relative.split('/')), file);
    overlayBytes(vault, relative);
    files.push({ path: relative, baseSha256: null, targetSha256: sha256(file), targetSize: fs.statSync(file).size });
  }
  // Only the two steps the 0.4.2 overlay applied. This engine renders their generated markers in the
  // firstbrain family; the 0.4.2 Fast route wrote kilo-brain, so the written bytes are renamed back.
  const catalog = getPackageDataStepCatalog(SOURCE_ROOT).filter((step) => LEGACY_PACKAGE_DATA_STEP_IDS.includes(step.id));
  assert.deepEqual(catalog.map((step) => step.id), [...LEGACY_PACKAGE_DATA_STEP_IDS]);
  const result = invokePackageDataSteps(vault, catalog, { allowCreateDelete: true });
  for (const change of result.changes) {
    const file = path.join(vault, ...change.path.split('/'));
    if (change.targetBytes === null) fs.rmSync(file);
    else {
      const bytes = getPackageIdentityFileKind(change.path) === null ? change.targetBytes : convertPackageIdentityMarkers(change.path, change.targetBytes, { inverse: true }).bytes;
      fs.writeFileSync(file, bytes);
    }
  }
  const ledger = writePredecessorLedger(vault, files, catalog.map((step) => ({ id: step.id, specSha256: step.specSha256 })));
  liveLikeConfig(vault, backupUrl);
  git(vault, ['remote', 'add', 'backup', backupUrl]);
  commitAll(vault, 'brain: automatic checkpoint 2026-12-09');
  return { ledger, dataChanges: result.changes.map((change) => change.path) };
}

export { PACKAGE_VERSION, sha256, SOURCE_ROOT };
