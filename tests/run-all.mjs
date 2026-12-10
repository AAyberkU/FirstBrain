#!/usr/bin/env node
// The source test suite and the Fast (DEV overlay) test gate:
//
//   node tests/run-all.mjs [--gate full|quick|minimal]
//
// Full (the default) runs every test group (required before cutting a release, and available for any
// Fast Apply). Quick always runs the parse, Node, checkpoint, and Fast route (local-update) groups, and
// adds the installer/updater and lifecycle groups only when files changed since the last Full pass
// need them. Minimal runs only the parse, Node, checkpoint, and Fast route groups; Fast Apply accepts it
// only with the explicit, user-approved --skip-slow-tests override.
//
// On success it records a pass bound to the SHA-256 digest of this exact source tree (see
// scripts/lib/package-fast.mjs) with suite 'tests/run-all.mjs'; scripts/local-update.mjs Apply refuses
// any tree without a matching record. The Node group runs alone first; the other groups then run as
// parallel processes, each with its own temporary root. Exits 0 on success and 1 on any failure.
//
// Groups (by file name under tests/node):
//   parse        `node --check` of every .mjs file of the source tree
//   node         every other tests/node/*.test.mjs file (one `node --test` run)
//   checkpoint   brain-checkpoint.test.mjs
//   localupdate  local-update.test.mjs
//   installer    installer.test.mjs, build-release.test.mjs, updater.test.mjs, updater-*.test.mjs
//   lifecycle    lifecycle.test.mjs, lifecycle-*.test.mjs, upgrade-*.test.mjs (live-shaped Full upgrades)
//
// Notes:
// - Each file of the parallel groups is one job, except the files SUITE_SPLITS splits into case groups
//   and slices (the updater fault loops run as 3 slices each); a split job gets FIRSTBRAIN_TEST_SLICE
//   and, when the split names one, FIRSTBRAIN_TEST_GROUP.
// - The latest pass is recorded in <key>.json and the latest Full pass, with its per-file baseline, in
//   <key>.full.json; the Quick gate reads only a baseline recorded by tests/run-all.mjs
//   (scripts/lib/package-fast.mjs).
// - Every job, the Node group included, gets its own temporary root (TMP, TEMP, and TMPDIR), removed
//   after the run.
// - The files checked by the parse group come from the source-tree file list of the digest (Git's
//   tracked plus non-ignored untracked files outside .git, releases, node_modules, coverage, and dist),
//   not from a file-system walk that also sees ignored files and nested worktrees.
// - A selected group without test files fails the run instead of silently testing nothing.
// - The release archives (releases/<version>) are not published. In a checkout without them, the tests
//   that replay or compare an archive skip with a reason starting with ARCHIVE_SKIP_PREFIX, and the
//   summary prints one NOTE for all of them instead of one warning per test.
//   FIRSTBRAIN_REQUIRE_RELEASE_ARCHIVES=1 makes those tests fail instead (release validation).
// - The Quick gate uses the path rules PACKAGE_QUICK_SAFE_PATTERNS and PACKAGE_LIFECYCLE_PATTERNS of
//   scripts/lib/package-fast.mjs.
// - NODE_TEST_CONTEXT is cleared as well, so a run started from inside `node --test` still reports in
//   the normal formats. Names are compared case-insensitively on every OS.
// - Every inherited KILO_BRAIN_* variable (the names before the 1.0.0 rename) is cleared too, so a
//   stale shell cannot leak into a suite; a legacy root override (KILO_BRAIN_TEST_PASS_ROOT,
//   KILO_BRAIN_TRANSACTION_ROOT, KILO_BRAIN_BACKUP_ROOT) set without its FIRSTBRAIN_* replacement
//   fails the run instead of silently choosing another root.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { joinRelative } from '../scripts/lib/compat.mjs';
import {
  assertPackageNoLegacyRootOverrides,
  assertPackageNodeVersion,
  getPackageEntryScriptPath,
  getPackageScriptRoot,
  rejectRepeatedArgument,
} from '../scripts/lib/package-common.mjs';
import {
  PACKAGE_LIFECYCLE_PATTERNS,
  PACKAGE_QUICK_SAFE_PATTERNS,
  getPackageQuickGateSelection,
  getPackageSourceTreeDigest,
  getPackageSourceTreeFiles,
  getPackageSourceTreeHashes,
  getPackageTreeDigestFromHashes,
  writePackageTestPassRecord,
} from '../scripts/lib/package-fast.mjs';

export const RUN_ALL_SUITE = 'tests/run-all.mjs';
const USAGE = 'Usage: node tests/run-all.mjs [--gate full|quick|minimal]';
const GATES = Object.freeze({ full: 'Full', quick: 'Quick', minimal: 'Minimal' });

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

/** `--gate <full|quick|minimal>` (or `--gate=<value>`), case-insensitive; default Full. */
export function parseRunAllArguments(argv) {
  const options = { gate: 'Full' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    if (name !== 'gate') throw new Error(`Unknown argument: ${argument}`);
    rejectRepeatedArgument(seen, name, argument);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing a value for --gate. ${USAGE}`);
      value = String(argv[index]);
    }
    const gate = Object.hasOwn(GATES, value.toLowerCase()) ? GATES[value.toLowerCase()] : null;
    if (gate === null) {
      throw new Error(`Invalid --gate value '${value}'; expected full, quick, or minimal.`);
    }
    options.gate = gate;
  }
  return options;
}

// ---------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------

// Test doubles, harness markers, and Kilo and Git overrides the runner clears, plus NODE_TEST_CONTEXT
// (a nested `node --test` would otherwise report to a parent test runner instead of through the
// reporters below).
export const CLEARED_VARIABLES = Object.freeze([
  'FIRSTBRAIN_TRANSACTION_ROOT', 'FIRSTBRAIN_BACKUP_ROOT', 'FIRSTBRAIN_INTERNAL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PROJECT_DIR',
  'KILO_PURE', 'KILO_CONFIG', 'KILO_CONFIG_CONTENT', 'KILO_CONFIG_DIR', 'KILO_DISABLE_PROJECT_CONFIG',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES',
  'NODE_TEST_CONTEXT',
]);

/**
 * True for a variable the runner clears: every FIRSTBRAIN_TEST_* test double or fault injection except
 * FIRSTBRAIN_TEST_PASS_ROOT, every KILO_BRAIN_* variable (the pre-1.0 names, none of which is read any
 * more), and the harness, Kilo, and Git overrides above (case-insensitive).
 */
export function isClearedVariable(name) {
  const upper = String(name).toUpperCase();
  if (upper.startsWith('FIRSTBRAIN_TEST_') && upper !== 'FIRSTBRAIN_TEST_PASS_ROOT') return true;
  if (upper.startsWith('KILO_BRAIN_')) return true;
  return CLEARED_VARIABLES.includes(upper);
}

/**
 * Deterministic environment: caller-shell test doubles, fault injections, harness markers, and Git or
 * Kilo overrides must never leak into the suites (each suite sets the doubles it needs itself).
 * Removes them from `env` in place and returns the removed names.
 */
export function clearTestEnvironment(env = process.env) {
  const removed = [];
  for (const name of Object.keys(env)) {
    if (!isClearedVariable(name)) continue;
    delete env[name];
    removed.push(name);
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------
// Groups and the Quick gate
// ---------------------------------------------------------------------------------------------

export const ALWAYS_GROUPS = Object.freeze(['parse', 'node', 'checkpoint', 'localupdate']);

/** The group of a tests/node/*.test.mjs file, by file name. */
export function getNodeTestGroup(fileName) {
  const name = String(fileName);
  if (/^(?:installer|build-release|updater(?:-[^/\\]*)?)\.test\.mjs$/u.test(name)) return 'installer';
  if (/^(?:lifecycle(?:-[^/\\]*)?|upgrade-[^/\\]+)\.test\.mjs$/u.test(name)) return 'lifecycle';
  if (name === 'local-update.test.mjs') return 'localupdate';
  if (name === 'brain-checkpoint.test.mjs') return 'checkpoint';
  return 'node';
}

// The Quick-gate path rules live in scripts/lib/package-fast.mjs (see the comment there).
export const RUN_ALL_QUICK_SAFE_PATTERNS = PACKAGE_QUICK_SAFE_PATTERNS;
export const RUN_ALL_LIFECYCLE_PATTERNS = PACKAGE_LIFECYCLE_PATTERNS;

/** getPackageQuickGateSelection with the runner's path rules and its own Full baseline. */
export function getRunAllQuickGateSelection(packageRoot, hashes) {
  return getPackageQuickGateSelection(packageRoot, hashes, { quickSafePatterns: RUN_ALL_QUICK_SAFE_PATTERNS, lifecyclePatterns: RUN_ALL_LIFECYCLE_PATTERNS, suite: RUN_ALL_SUITE });
}

/**
 * The groups of a gate and the header lines printed for it. `selection` is the Quick-gate selection.
 */
export function planRunAllGroups(gate, { selection = null } = {}) {
  const groups = [...ALWAYS_GROUPS];
  const lines = [];
  const notes = [];
  if (gate === 'Full') {
    groups.push('installer', 'lifecycle');
    lines.push('Gate: Full (every test group).');
  } else if (gate === 'Minimal') {
    lines.push('Gate: Minimal (installer, updater, and lifecycle groups are skipped; Fast Apply needs --skip-slow-tests).');
  } else {
    if (selection.lifecycle) groups.push('lifecycle');
    if (selection.installer) groups.push('installer');
    lines.push(`Gate: Quick (${selection.reason}).`);
    for (const item of selection.changed.slice(0, 20)) lines.push(`  changed since the last Full pass: ${item}`);
  }
  lines.push(`Groups: ${groups.join(', ')}`);
  return { groups, lines, notes };
}

// Optional splits of one test file into independent case groups and slices, each run as its own
// parallel job with FIRSTBRAIN_TEST_SLICE=<k>/<n> and, when the split names a group,
// FIRSTBRAIN_TEST_GROUP=<group>. A file listed here must read the variables its splits set; together
// its jobs must run exactly the cases of one unsplit run. The updater fault loops (the generic ones
// and the legacy 0.4.2 -> 1.0.0 ones) read FIRSTBRAIN_TEST_SLICE (tests/node/helpers/updater-fixture.mjs
// testSlice) and run as 3 slices each.
export const SUITE_SPLITS = Object.freeze({
  'updater-apply-faults.test.mjs': Object.freeze([Object.freeze({ slices: 3, weight: 110 })]),
  'updater-finalize-faults.test.mjs': Object.freeze([Object.freeze({ slices: 3, weight: 105 })]),
  'upgrade-legacy-faults.test.mjs': Object.freeze([Object.freeze({ slices: 3, weight: 120 })]),
});

// Expected relative durations (roughly seconds of a parallel Full run on the development machine), so
// the longest jobs start first; unlisted files default to 50 (updater files to 110).
const JOB_WEIGHTS = Object.freeze({
  'installer.test.mjs': 140, 'lifecycle.test.mjs': 140, 'upgrade-firstbrain.test.mjs': 140, 'local-update.test.mjs': 120, 'build-release.test.mjs': 60,
  'brain-checkpoint.test.mjs': 90,
});

const GROUP_TITLES = Object.freeze({
  checkpoint: 'Checkpoint tests',
  localupdate: 'Fast route (DEV overlay) tests',
  installer: 'Installer and updater tests',
  lifecycle: 'Fast and Full lifecycle tests',
});

function jobWeight(group, fileName) {
  if (Object.hasOwn(JOB_WEIGHTS, fileName)) return JOB_WEIGHTS[fileName];
  if (/^updater/u.test(fileName)) return 110;
  return 50;
}

/**
 * The parallel jobs: one per test file of a selected parallel group (or one per split), each with its
 * relative file path, display name, weight, and extra environment; sorted by weight, longest first
 * (a stable sort, so equal weights keep the file order).
 */
export function getRunAllJobs(filesByGroup, groups, splits = SUITE_SPLITS) {
  const jobs = [];
  for (const group of ['checkpoint', 'localupdate', 'lifecycle', 'installer']) {
    if (!groups.includes(group)) continue;
    for (const relative of filesByGroup[group] ?? []) {
      const fileName = relative.split('/').at(-1);
      const title = `${GROUP_TITLES[group]}: ${fileName}`;
      const weight = jobWeight(group, fileName);
      const fileSplits = Object.hasOwn(splits, fileName) ? splits[fileName] : null;
      if (!fileSplits) {
        jobs.push({ group, file: relative, name: title, weight, env: {} });
        continue;
      }
      for (const split of fileSplits) {
        const count = split.slices ?? 1;
        for (let slice = 0; slice < count; slice += 1) {
          const label = [split.group, count > 1 ? `${slice}/${count}` : ''].filter((part) => part).join(' ');
          const env = { FIRSTBRAIN_TEST_SLICE: `${slice}/${count}` };
          if (split.group) env.FIRSTBRAIN_TEST_GROUP = split.group;
          jobs.push({
            group,
            file: relative,
            name: label ? `${title} ${label}` : title,
            weight: split.weight ?? weight,
            env,
          });
        }
      }
    }
  }
  return jobs.sort((left, right) => right.weight - left.weight);
}

/** The test files of every group: tests/node/*.test.mjs by name (sorted). */
export function getRunAllTestFiles(packageRoot) {
  const filesByGroup = { node: [], checkpoint: [], localupdate: [], installer: [], lifecycle: [] };
  const list = (relative) => {
    const directory = joinRelative(packageRoot, relative);
    let names = [];
    try { names = fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.test\.mjs$/iu.test(entry.name)).map((entry) => entry.name); } catch { names = []; }
    return names.sort();
  };
  for (const name of list('tests/node')) filesByGroup[getNodeTestGroup(name)].push(`tests/node/${name}`);
  return filesByGroup;
}

// ---------------------------------------------------------------------------------------------
// Test output
// ---------------------------------------------------------------------------------------------

/**
 * Counts and skipped tests from a TAP report: the last
 * `# <name> <n>` line of each counter (-1 when absent) and every `ok <n> - <name> # SKIP <reason>`
 * line, nested subtests included.
 */
export function parseTapReport(text) {
  const lines = String(text).split(/\r?\n/u);
  const skipped = [];
  for (const line of lines) {
    const match = /^\s*ok \d+ - (.+?) # SKIP\s*(.*)$/iu.exec(line);
    if (match) skipped.push(`Node test skipped: ${match[1].trim()} (${match[2].trim()})`);
  }
  const counts = {};
  for (const name of ['tests', 'pass', 'fail', 'skipped', 'todo', 'cancelled']) {
    const pattern = new RegExp(`^# ${name} (\\d+)$`, 'iu');
    const matches = lines.filter((line) => pattern.test(line));
    counts[name] = matches.length > 0 ? Number(pattern.exec(matches.at(-1))[1]) : -1;
  }
  const summary = `${counts.tests} tests, ${counts.pass} passed, ${counts.fail} failed, ${counts.skipped} skipped`;
  return { counts, skipped, summary };
}

// The skip reason of a test that needs a release archive (releases/<version>) this checkout does not
// have (tests/node/helpers/release-archives.mjs archiveSkip). The archives are kept in the development
// checkout but not published, so a public clone skips those tests; the runner reports them as one note.
export const ARCHIVE_SKIP_PREFIX = 'release archive not in this checkout:';

/**
 * Folds the archive skips among `warnings` (`Node test skipped: <name> (<reason>)` lines) into one
 * note. Returns `{ warnings, note }`: the other warnings in order, and the note ('' when no test was
 * skipped for a missing archive).
 */
export function foldArchiveSkips(warnings) {
  const kept = [];
  const missing = new Set();
  let count = 0;
  for (const warning of warnings) {
    const text = String(warning);
    const index = text.indexOf(ARCHIVE_SKIP_PREFIX);
    if (index < 0) {
      kept.push(warning);
      continue;
    }
    count += 1;
    for (const name of text.slice(index + ARCHIVE_SKIP_PREFIX.length).replace(/\)\s*$/u, '').split(',')) {
      if (name.trim()) missing.add(name.trim());
    }
  }
  if (count === 0) return { warnings: kept, note: '' };
  const note = `${count} test${count === 1 ? '' : 's'} skipped because release archives are not in this checkout `
    + `(${[...missing].sort().join(', ')}); they run fully when releases/ is present.`;
  return { warnings: kept, note };
}

/** A run failed unless it exited 0 with a TAP summary of no failed and no cancelled tests. */
export function testRunFailed(exitCode, counts) {
  return exitCode !== 0 || counts.fail !== 0 || counts.cancelled > 0;
}

/** `{0:N0}` of a number of seconds (invariant digits; midpoints round away from zero). */
export function formatSeconds(seconds) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(seconds);
}

const GIT_LINE_ENDING_WARNING = /^warning: in the working copy of /iu;

// ---------------------------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------------------------

function elapsedSeconds(start) {
  return Number(process.hrtime.bigint() - start) / 1e9;
}

/** Spawns a child and resolves `{ code, stdout, stderr, seconds }` when it exits. */
function runChild(file, args, { cwd, env, inherit = false }) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const stdout = [];
    const stderr = [];
    let child;
    try {
      child = spawn(file, args, { cwd, env, windowsHide: true, stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: error?.message ?? String(error), seconds: elapsedSeconds(start) });
      return;
    }
    if (!inherit) {
      child.stdout.on('data', (chunk) => stdout.push(chunk));
      child.stderr.on('data', (chunk) => stderr.push(chunk));
    }
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; });
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? (signal ? 1 : -1),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8') + (spawnError ? `${spawnError.message}\n` : ''),
        seconds: elapsedSeconds(start),
      });
    });
  });
}

/** Runs `tasks` (functions returning promises) with at most `limit` running; results in task order. */
async function runPool(tasks, limit, onFinished = () => {}) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      results[index] = await tasks[index]();
      onFinished(index, results[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

export function getRunAllConcurrency() {
  return Math.max(2, os.availableParallelism());
}

/** A per-job environment: the cleared process environment plus its own temporary root. */
function jobEnvironment(tempRoot, extra = {}) {
  fs.mkdirSync(tempRoot, { recursive: true });
  const env = { ...process.env };
  clearTestEnvironment(env);
  for (const name of Object.keys(env)) {
    if (['TMP', 'TEMP', 'TMPDIR'].includes(name.toUpperCase())) delete env[name];
  }
  return { ...env, TMP: tempRoot, TEMP: tempRoot, TMPDIR: tempRoot, ...extra };
}

function nodeTestArguments(files, tapPath) {
  return ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tapPath}`, ...files];
}

function readTextIfPresent(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

// ---------------------------------------------------------------------------------------------
// Parse group
// ---------------------------------------------------------------------------------------------

/** `node --check` of every file (relative to the package root); throws on the first failure in order. */
async function checkNodeSyntax(packageRoot, files, env) {
  const tasks = files.map((relative) => () => runChild(process.execPath, ['--check', joinRelative(packageRoot, relative)], { cwd: packageRoot, env }));
  const results = await runPool(tasks, getRunAllConcurrency());
  results.forEach((result, index) => {
    if (result.code !== 0) {
      const detail = `${result.stderr}${result.stdout}`.trim().split(/\r?\n/u).filter((line) => line.trim().length > 0).join('; ');
      throw new Error(`Node.js syntax errors in ${joinRelative(packageRoot, files[index])}: ${detail}`);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

/**
 * Runs the selected gate for the package at `packageRoot`. `write(line)` prints one stdout line.
 * Throws on any failure (nothing is recorded then); returns the pass-record path.
 */
export async function runAll(argv, { packageRoot, write = (line) => process.stdout.write(`${line}\n`) } = {}) {
  assertPackageNodeVersion();
  const options = parseRunAllArguments(argv);
  const suiteStart = process.hrtime.bigint();
  const timings = [];
  const warnings = [];
  // A legacy root override must be renamed, not silently dropped by the clearing below.
  assertPackageNoLegacyRootOverrides();
  clearTestEnvironment(process.env);

  const hashes = getPackageSourceTreeHashes(packageRoot);
  const initialTree = getPackageTreeDigestFromHashes(hashes);
  write(`Source tree: ${initialTree}`);
  const filesByGroup = getRunAllTestFiles(packageRoot);
  const selection = options.gate === 'Quick' ? getRunAllQuickGateSelection(packageRoot, hashes) : null;
  const plan = planRunAllGroups(options.gate, { selection });
  const { groups } = plan;
  for (const line of plan.lines) write(line);
  for (const note of plan.notes) {
    write(`NOTE: ${note}`);
    warnings.push(note);
  }
  for (const group of groups) {
    if (group === 'parse') continue;
    if (filesByGroup[group].length === 0) throw new Error(`Test group ${group} has no test files; nothing would test it.`);
  }

  const suiteRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'firstbrain-suite-')));
  try {
    // Parse group.
    const sourceFiles = getPackageSourceTreeFiles(packageRoot);
    const moduleFiles = sourceFiles.filter((relative) => relative.endsWith('.mjs'));
    let start = process.hrtime.bigint();
    await checkNodeSyntax(packageRoot, moduleFiles, jobEnvironment(path.join(suiteRoot, 'parse')));
    timings.push(`Node.js syntax check: ${formatSeconds(elapsedSeconds(start))} s (${moduleFiles.length} files)`);

    // Node runs alone first: its lock and timing tests are kept away from the parallel load.
    write('Running Node.js runtime tests...');
    start = process.hrtime.bigint();
    const nodeTap = path.join(suiteRoot, 'node.tap');
    await new Promise((resolve) => { process.stdout.write('', resolve); });
    const nodeRun = await runChild(process.execPath, nodeTestArguments(filesByGroup.node, nodeTap), {
      cwd: packageRoot,
      env: jobEnvironment(path.join(suiteRoot, 'node')),
      inherit: true,
    });
    const nodeReport = parseTapReport(readTextIfPresent(nodeTap));
    warnings.push(...nodeReport.skipped);
    write(`Node.js runtime tests: ${nodeReport.summary}.`);
    if (testRunFailed(nodeRun.code, nodeReport.counts)) throw new Error(`Node.js runtime tests failed with exit code ${nodeRun.code}.`);
    timings.push(`Node.js runtime tests: ${formatSeconds(elapsedSeconds(start))} s (${nodeReport.summary})`);

    // Independent groups run as parallel processes, longest first, at most one per logical processor.
    // Each process has its own temporary root, and every suite keys its locks by its own fixture paths.
    const jobs = getRunAllJobs(filesByGroup, groups);
    const finished = [];
    const tasks = jobs.map((job, index) => async () => {
      const tap = path.join(suiteRoot, `${index}.tap`);
      const run = await runChild(process.execPath, nodeTestArguments([job.file], tap), {
        cwd: packageRoot,
        env: jobEnvironment(path.join(suiteRoot, String(index)), job.env),
      });
      return { job, run, report: parseTapReport(readTextIfPresent(tap)) };
    });
    await runPool(tasks, getRunAllConcurrency(), (index, result) => finished.push(result));
    const failedSuites = [];
    for (const { job, run, report } of finished) {
      write(`----- ${job.name} -----`);
      for (const line of run.stdout.split(/\r?\n/u)) if (!GIT_LINE_ENDING_WARNING.test(line) && line.length > 0) write(line);
      warnings.push(...report.skipped);
      if (testRunFailed(run.code, report.counts)) {
        for (const line of run.stderr.split(/\r?\n/u)) if (!GIT_LINE_ENDING_WARNING.test(line) && line.length > 0) write(line);
        failedSuites.push(`${job.name} (exit code ${run.code})`);
      }
      timings.push(`${job.name}: ${formatSeconds(run.seconds)} s (${report.summary})`);
    }

    const suiteSeconds = elapsedSeconds(suiteStart);
    write('Durations (the groups after the Node.js runtime tests ran in parallel):');
    for (const line of timings) write(`  ${line}`);
    const folded = foldArchiveSkips(warnings);
    warnings.splice(0, warnings.length, ...folded.warnings);
    if (folded.note) {
      write(`NOTE: ${folded.note}`);
      warnings.push(folded.note);
    }
    for (const line of warnings) if (line !== folded.note) write(`WARNING: ${line}`);
    if (failedSuites.length > 0) throw new Error(`Test groups failed: ${failedSuites.join('; ')}`);
    const finalTree = getPackageSourceTreeDigest(packageRoot);
    if (finalTree !== initialTree) throw new Error('The source tree changed while the tests ran; rerun tests/run-all.mjs on a stable tree. No pass record was written.');
    const gate = options.gate.toLowerCase();
    const record = writePackageTestPassRecord(packageRoot, initialTree, { durationSeconds: suiteSeconds, warnings, gate, groups, hashes, suite: RUN_ALL_SUITE });
    write(`Total duration: ${formatSeconds(suiteSeconds)} s`);
    write(`Fast test gate (${gate}): pass recorded for source tree ${initialTree} (${record})`);
    write('ALL TESTS PASSED');
    return record;
  } finally {
    try { fs.rmSync(suiteRoot, { recursive: true, force: true }); } catch { /* best effort, like -ErrorAction SilentlyContinue */ }
  }
}

// Entry detection goes through getPackageEntryScriptPath (never import.meta.filename/dirname), so
// Node older than 20.11 still reaches assertPackageNodeVersion and fails loudly.
if (getPackageEntryScriptPath(import.meta.url) !== null) {
  try {
    assertPackageNodeVersion();
    const packageRoot = getPackageScriptRoot(import.meta.url);
    runAll(process.argv.slice(2), { packageRoot }).then(
      () => { process.exitCode = 0; },
      (error) => {
        process.stderr.write(`${error?.message ?? String(error)}\n`);
        process.exitCode = 1;
      },
    );
  } catch (error) {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  }
}
