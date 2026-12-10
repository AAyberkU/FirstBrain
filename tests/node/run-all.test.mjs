// Tests for tests/run-all.mjs: arguments, environment scrubbing,
// test groups, the Quick-gate path rules, TAP summaries, job planning, and end-to-end runs of the runner
// on small fixture packages (pass records, Quick selection, and every failure path). Everything runs in
// temporary directories with an isolated FIRSTBRAIN_TEST_PASS_ROOT.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import * as runner from '../run-all.mjs';
import { canonicalJsonBytes, getPackageSourceTreeDigest, getPackageSourceTreeFiles, getPackageTestPassPath, PACKAGE_LIFECYCLE_PATTERNS, PACKAGE_QUICK_SAFE_PATTERNS } from '../../scripts/lib/package-fast.mjs';
import { getPackageCanonicalPath, getPackagePathKey } from '../../scripts/lib/package-common.mjs';
import { copyTree, git, removeDirectory, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

let scratch;
before(() => { scratch = tempDirectory('firstbrain-run-all-'); });
after(() => removeDirectory(scratch));

const sha = (character) => character.repeat(64);

function withEnv(values, action) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return action(); } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

describe('arguments', () => {
  test('--gate takes full, quick, or minimal in any letter case; Full is the default', () => {
    assert.deepEqual(runner.parseRunAllArguments([]), { gate: 'Full' });
    assert.deepEqual(runner.parseRunAllArguments(['--gate', 'quick']), { gate: 'Quick' });
    assert.deepEqual(runner.parseRunAllArguments(['--gate=MINIMAL']), { gate: 'Minimal' });
    assert.deepEqual(runner.parseRunAllArguments(['--GATE', 'Full']), { gate: 'Full' });
  });

  test('unknown, repeated, missing, and invalid values are refused', () => {
    assert.throws(() => runner.parseRunAllArguments(['--bogus']), { message: 'Unknown argument: --bogus' });
    assert.throws(() => runner.parseRunAllArguments(['quick']), { message: 'Unknown argument: quick' });
    assert.throws(() => runner.parseRunAllArguments(['-Gate', 'Quick']), { message: 'Unknown argument: -Gate' });
    assert.throws(() => runner.parseRunAllArguments(['--gate', 'quick', '--gate=full']), { message: 'The option --gate is given more than once: --gate=full' });
    assert.throws(() => runner.parseRunAllArguments(['--gate']), /^Error: Missing a value for --gate\. Usage: node tests\/run-all\.mjs/u);
    assert.throws(() => runner.parseRunAllArguments(['--gate', 'fast']), {
      message: "Invalid --gate value 'fast'; expected full, quick, or minimal.",
    });
  });
});

describe('environment', () => {
  test('the harness, Kilo, and Git overrides, every FIRSTBRAIN_TEST_* except the pass root, every pre-1.0 KILO_BRAIN_*, and NODE_TEST_CONTEXT are cleared', () => {
    const env = {
      PATH: 'p',
      FIRSTBRAIN_TEST_PASS_ROOT: 'keep',
      FIRSTBRAIN_TEST_FAIL_DEV_AFTER: '1',
      firstbrain_test_kilo_exe: 'x',
      FIRSTBRAIN_TRANSACTION_ROOT: 't',
      FIRSTBRAIN_BACKUP_ROOT: 'b',
      FIRSTBRAIN_INTERNAL: '1',
      FIRSTBRAIN_REQUIRE_KILO_SMOKE: '1',
      // The pre-1.0 names are never read; a stale shell must not leak them into a suite.
      KILO_BRAIN_TEST_PASS_ROOT: 'old',
      KILO_BRAIN_TEST_FAIL_DEV_AFTER: '1',
      kilo_brain_internal: '1',
      KILO_BRAIN_REQUIRE_KILO_SMOKE: '1',
      CLAUDECODE: '1',
      Claude_Project_Dir: 'c',
      KILO_PURE: '1',
      KILO_CONFIG_CONTENT: '{}',
      GIT_DIR: 'g',
      GIT_CEILING_DIRECTORIES: 'g',
      GIT_AUTHOR_DATE: 'kept',
      NODE_TEST_CONTEXT: 'child-v8',
      NODE_OPTIONS: 'kept',
    };
    const removed = runner.clearTestEnvironment(env);
    assert.deepEqual(Object.keys(env).sort(), ['FIRSTBRAIN_REQUIRE_KILO_SMOKE', 'FIRSTBRAIN_TEST_PASS_ROOT', 'GIT_AUTHOR_DATE', 'NODE_OPTIONS', 'PATH']);
    assert.equal(removed.length, 16);
    assert.equal(runner.isClearedVariable('FIRSTBRAIN_TEST_SLICE'), true);
    assert.equal(runner.isClearedVariable('firstbrain_test_pass_root'), false);
    assert.equal(runner.isClearedVariable('KILO_BRAIN_TEST_PASS_ROOT'), true);
    assert.equal(runner.isClearedVariable('KILO_BRAIN_ANYTHING'), true);
  });
});

describe('groups and the Quick gate', () => {
  test('test files map to groups by name', () => {
    const cases = {
      'installer.test.mjs': 'installer',
      'build-release.test.mjs': 'installer',
      'updater.test.mjs': 'installer',
      'updater-apply-faults.test.mjs': 'installer',
      'lifecycle.test.mjs': 'lifecycle',
      'upgrade-firstbrain.test.mjs': 'lifecycle',
      'upgrade.test.mjs': 'node',
      'identity-markers-step.test.mjs': 'node',
      'identity-sweep.test.mjs': 'node',
      'local-update.test.mjs': 'localupdate',
      'brain-checkpoint.test.mjs': 'checkpoint',
      'brain-doctor.test.mjs': 'node',
      'package-fast.test.mjs': 'node',
      'run-all.test.mjs': 'node',
      'installers.test.mjs': 'node',
    };
    for (const [name, group] of Object.entries(cases)) assert.equal(runner.getNodeTestGroup(name), group, name);
  });

  test('the files of this checkout cover every group the gates need', () => {
    const files = runner.getRunAllTestFiles(SOURCE_ROOT);
    assert.ok(files.node.includes('tests/node/run-all.test.mjs'));
    assert.deepEqual(files.checkpoint, ['tests/node/brain-checkpoint.test.mjs']);
    assert.deepEqual(files.localupdate, ['tests/node/local-update.test.mjs']);
    assert.ok(files.installer.includes('tests/node/installer.test.mjs') && files.installer.includes('tests/node/build-release.test.mjs'));
    for (const list of Object.values(files)) assert.deepEqual(list, [...list].sort());
  });

  describe('Quick-gate selection against a Full baseline', () => {
    let root;
    let passRoot;
    const base = new Map([
      ['README.md', sha('1')],
      ['scripts/install.mjs', sha('2')],
      ['scripts/local-update.mjs', sha('3')],
      ['scripts/lib/package-fast.mjs', sha('4')],
    ]);

    before(() => {
      root = path.join(scratch, 'quick-root');
      passRoot = path.join(scratch, 'quick-passes');
      mkdirSync(root, { recursive: true });
      mkdirSync(passRoot, { recursive: true });
      const record = { schemaVersion: 1, suite: 'tests/run-all.mjs', gate: 'full', sourceRoot: getPackageCanonicalPath(root), files: Object.fromEntries(base) };
      writeFileSync(path.join(passRoot, `${getPackagePathKey(root)}.full.json`), canonicalJsonBytes(record));
    });

    const select = (changes) => withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: passRoot }, () => {
      const hashes = new Map(base);
      for (const [relative, value] of Object.entries(changes)) {
        if (value === null) hashes.delete(relative);
        else hashes.set(relative, value);
      }
      return runner.getRunAllQuickGateSelection(root, hashes);
    });
    const optional = (selection) => ({ installer: selection.installer, lifecycle: selection.lifecycle });

    test('no change selects no optional group', () => {
      const selection = select({});
      assert.equal(selection.reason, 'no file changed since the last Full pass');
      assert.deepEqual(optional(selection), { installer: false, lifecycle: false });
    });

    test('the Node rules decide each path like the spec says', () => {
      const cases = [
        ['scripts/local-update.mjs', false, false],
        // The Full updater imports the lock, ledger, and data-step helpers of package-fast.mjs.
        ['scripts/lib/package-fast.mjs', true, true],
        ['scripts/lib/compat.mjs', true, true],
        ['scripts/lib/package-common.mjs', true, true],
        ['scripts/install.mjs', true, true],
        ['scripts/update.mjs', true, true],
        ['scripts/build-release.mjs', true, true],
        ['scripts/doctor.mjs', true, true],
        ['tests/run-all.mjs', false, false],
        ['tests/node/run-all.test.mjs', false, false],
        ['tests/node/brain-doctor.test.mjs', false, false],
        ['tests/node/fixtures/format-table/short.json', false, false],
        ['tests/node/installer.test.mjs', true, true],
        ['tests/node/build-release.test.mjs', true, true],
        ['tests/node/updater.test.mjs', true, true],
        ['tests/node/updater-recovery.test.mjs', true, true],
        ['tests/node/lifecycle.test.mjs', false, true],
        ['tests/node/upgrade-firstbrain.test.mjs', false, true],
        ['tests/node/helpers/vault-fixture.mjs', true, true],
        ['release/payload/.brain/runtime/doctor/table.mjs', true, true],
        ['release/payload/.brain/managed/scripts/brain-doctor.mjs', true, true],
        ['release/payload/.brain/managed/scripts/brain-checkpoint.mjs', false, false],
        ['release/payload/.brain/runtime/automation.mjs', false, false],
        ['release/payload/.brain/runtime/lib/validate.mjs', false, false],
        ['README.md', false, false],
        ['docs/RELEASE.md', false, false],
        ['CONTRIBUTING.md', false, false],
        ['SECURITY.md', false, false],
        ['package.json', false, false],
        ['.github/workflows/ci.yml', false, false],
        ['tools/demo/record-demo.mjs', false, false],
        ['src/firstbrain.mjs', false, false],
        ['migrations/index.json', true, true],
        ['data-steps/index.json', false, true],
        ['release/finalize/.firstbrain-version', true, true],
        ['release/manifest.template.json', true, true],
        ['release/payload/.brain/config.json', true, true],
        ['tests/fixtures/x.json', true, true],
        // Paths of the retired PowerShell surface are unknown now, so they select every group.
        ['scripts/update.ps1', true, true],
        ['tests/run-all.ps1', true, true],
      ];
      for (const [relative, installer, lifecycle] of cases) {
        assert.deepEqual(optional(select({ [relative]: sha('9') })), { installer, lifecycle }, relative);
      }
    });

    test('the reason names the first path outside the quick-safe set; removed files count as changed', () => {
      const selection = select({ 'scripts/install.mjs': null, 'scripts/local-update.mjs': sha('8') });
      assert.deepEqual(selection.changed, ['scripts/local-update.mjs', 'scripts/install.mjs']);
      assert.equal(selection.reason, '1 changed path(s) outside the quick-safe set (for example scripts/install.mjs)');
      assert.equal(select({ 'scripts/local-update.mjs': sha('8') }).reason, '1 changed path(s), all quick-safe');
    });

    test('the runner uses the path rules of package-fast.mjs', () => {
      assert.equal(runner.RUN_ALL_QUICK_SAFE_PATTERNS, PACKAGE_QUICK_SAFE_PATTERNS);
      assert.equal(runner.RUN_ALL_LIFECYCLE_PATTERNS, PACKAGE_LIFECYCLE_PATTERNS);
      assert.equal([...PACKAGE_QUICK_SAFE_PATTERNS, ...PACKAGE_LIFECYCLE_PATTERNS].some((pattern) => /ps1|powershell/iu.test(pattern)), false);
    });

    test('without a usable Full baseline every group runs', () => {
      const selection = withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: path.join(scratch, 'no-passes') }, () => runner.getRunAllQuickGateSelection(root, base));
      assert.equal(selection.reason, 'no Full-gate baseline is recorded for this checkout, so every group runs');
      assert.deepEqual(optional(selection), { installer: true, lifecycle: true });
    });

    test('the latest pass and the Full baseline have their own record files', () => withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: passRoot }, () => {
      const key = getPackagePathKey(root);
      assert.equal(getPackageTestPassPath(root), path.join(getPackageCanonicalPath(passRoot), `${key}.json`));
      assert.equal(getPackageTestPassPath(root, { fullBaseline: true }), path.join(getPackageCanonicalPath(passRoot), `${key}.full.json`));
    }));

    test('only a Full baseline recorded by tests/run-all.mjs counts', () => {
      // A Full baseline of the retired PowerShell runner (same file name) never ran these suites.
      const other = path.join(scratch, 'quick-passes-other');
      mkdirSync(other, { recursive: true });
      const record = { schemaVersion: 1, suite: 'tests/run-all.ps1', gate: 'full', sourceRoot: getPackageCanonicalPath(root), files: Object.fromEntries(base) };
      for (const suite of ['tests/run-all.ps1', 'tests/other.mjs', undefined]) {
        const misplaced = { ...record, suite };
        if (suite === undefined) delete misplaced.suite;
        writeFileSync(path.join(other, `${getPackagePathKey(root)}.full.json`), canonicalJsonBytes(misplaced));
        const selection = withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: other }, () => runner.getRunAllQuickGateSelection(root, base));
        assert.equal(selection.reason, 'no Full-gate baseline is recorded for this checkout, so every group runs', String(suite));
        assert.deepEqual(optional(selection), { installer: true, lifecycle: true }, String(suite));
      }
      writeFileSync(path.join(other, `${getPackagePathKey(root)}.full.json`), canonicalJsonBytes({ ...record, suite: 'tests/run-all.mjs' }));
      assert.equal(withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: other }, () => runner.getRunAllQuickGateSelection(root, base)).reason, 'no file changed since the last Full pass');
    });
  });

  test('gate plans: groups, header lines, and Quick order', () => {
    assert.deepEqual(runner.planRunAllGroups('Full'), {
      groups: ['parse', 'node', 'checkpoint', 'localupdate', 'installer', 'lifecycle'],
      lines: ['Gate: Full (every test group).', 'Groups: parse, node, checkpoint, localupdate, installer, lifecycle'],
      notes: [],
    });
    assert.deepEqual(runner.planRunAllGroups('Minimal').lines, [
      'Gate: Minimal (installer, updater, and lifecycle groups are skipped; Fast Apply needs --skip-slow-tests).',
      'Groups: parse, node, checkpoint, localupdate',
    ]);
    const changed = Array.from({ length: 25 }, (_, index) => `docs/${String(index).padStart(2, '0')}.md`);
    const quick = runner.planRunAllGroups('Quick', { selection: { changed, installer: true, lifecycle: true, reason: 'some reason' } });
    assert.deepEqual(quick.groups, ['parse', 'node', 'checkpoint', 'localupdate', 'lifecycle', 'installer']);
    assert.equal(quick.lines[0], 'Gate: Quick (some reason).');
    assert.equal(quick.lines.length, 22);
    assert.equal(quick.lines[20], '  changed since the last Full pass: docs/19.md');
    assert.deepEqual(runner.planRunAllGroups('Quick', { selection: { changed: [], installer: false, lifecycle: false, reason: 'r' } }).groups, runner.ALWAYS_GROUPS);
  });

  test('jobs: one per file of a selected parallel group, longest first, with optional case-group slices', () => {
    const files = {
      node: ['tests/node/a.test.mjs'],
      checkpoint: ['tests/node/brain-checkpoint.test.mjs'],
      localupdate: ['tests/node/local-update.test.mjs'],
      installer: ['tests/node/build-release.test.mjs', 'tests/node/installer.test.mjs', 'tests/node/updater-recovery.test.mjs'],
      lifecycle: ['tests/node/lifecycle.test.mjs'],
    };
    const minimal = runner.getRunAllJobs(files, ['parse', 'node', 'checkpoint', 'localupdate']);
    assert.deepEqual(minimal.map((job) => job.name), ['Fast route (DEV overlay) tests: local-update.test.mjs', 'Checkpoint tests: brain-checkpoint.test.mjs']);
    const full = runner.getRunAllJobs(files, ['parse', 'node', 'checkpoint', 'localupdate', 'installer', 'lifecycle']);
    assert.deepEqual(full.map((job) => job.file), [
      'tests/node/lifecycle.test.mjs', 'tests/node/installer.test.mjs', 'tests/node/local-update.test.mjs', 'tests/node/updater-recovery.test.mjs',
      'tests/node/brain-checkpoint.test.mjs', 'tests/node/build-release.test.mjs',
    ]);
    assert.ok(full.every((job) => Object.keys(job.env).length === 0));
    const sliced = runner.getRunAllJobs({ installer: ['tests/node/updater-apply-faults.test.mjs', 'tests/node/updater-finalize-faults.test.mjs'] }, ['installer']);
    assert.deepEqual(sliced.map((job) => [job.name, job.weight, job.env]), [
      ...[0, 1, 2].map((slice) => [`Installer and updater tests: updater-apply-faults.test.mjs ${slice}/3`, 110, { FIRSTBRAIN_TEST_SLICE: `${slice}/3` }]),
      ...[0, 1, 2].map((slice) => [`Installer and updater tests: updater-finalize-faults.test.mjs ${slice}/3`, 105, { FIRSTBRAIN_TEST_SLICE: `${slice}/3` }]),
    ]);
    const split = runner.getRunAllJobs(files, ['installer'], { 'installer.test.mjs': [{ group: 'InstallFresh' }, { group: 'UpgradeApplyFaults', slices: 3, weight: 200 }] });
    assert.deepEqual(split.slice(0, 3).map((job) => [job.name, job.env]), [0, 1, 2].map((slice) => [
      `Installer and updater tests: installer.test.mjs UpgradeApplyFaults ${slice}/3`,
      { FIRSTBRAIN_TEST_GROUP: 'UpgradeApplyFaults', FIRSTBRAIN_TEST_SLICE: `${slice}/3` },
    ]));
    assert.deepEqual(split.find((job) => job.env.FIRSTBRAIN_TEST_GROUP === 'InstallFresh').env, { FIRSTBRAIN_TEST_GROUP: 'InstallFresh', FIRSTBRAIN_TEST_SLICE: '0/1' });
    assert.equal(split.length, 6);
  });

  test('every split test file of this checkout reads FIRSTBRAIN_TEST_SLICE', () => {
    // A split file that ignored the variable would run all of its cases in every slice.
    const helpers = path.join(SOURCE_ROOT, 'tests', 'node', 'helpers');
    for (const [name, splits] of Object.entries(runner.SUITE_SPLITS)) {
      const file = path.join(SOURCE_ROOT, 'tests', 'node', name);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      const viaHelper = /\btestSlice\(\)/u.test(text) && readdirSync(helpers).some((helper) => readFileSync(path.join(helpers, helper), 'utf8').includes('FIRSTBRAIN_TEST_SLICE'));
      assert.ok(text.includes('FIRSTBRAIN_TEST_SLICE') || viaHelper, `${name} does not read FIRSTBRAIN_TEST_SLICE`);
      if (splits.some((split) => split.group)) assert.ok(text.includes('FIRSTBRAIN_TEST_GROUP'), `${name} does not read FIRSTBRAIN_TEST_GROUP`);
    }
  });
});

describe('TAP summaries and number formatting', () => {
  test('counts and skipped tests are read from the TAP report', () => {
    const tap = [
      'TAP version 13',
      '# Subtest: suite',
      '    ok 1 - nested skip # SKIP needs a link',
      '    ok 2 - nested pass',
      'ok 1 - suite',
      'ok 2 - top skip # SKIP',
      'not ok 3 - broken',
      '1..3',
      '# tests 4',
      '# pass 2',
      '# fail 1',
      '# cancelled 0',
      '# skipped 2',
      '# todo 0',
      '',
    ].join('\r\n');
    const report = runner.parseTapReport(tap);
    assert.deepEqual(report.counts, { tests: 4, pass: 2, fail: 1, skipped: 2, todo: 0, cancelled: 0 });
    assert.deepEqual(report.skipped, ['Node test skipped: nested skip (needs a link)', 'Node test skipped: top skip ()']);
    assert.equal(report.summary, '4 tests, 2 passed, 1 failed, 2 skipped');
    assert.equal(runner.testRunFailed(0, report.counts), true);
    const missing = runner.parseTapReport('');
    assert.equal(missing.summary, '-1 tests, -1 passed, -1 failed, -1 skipped');
    assert.equal(runner.testRunFailed(0, missing.counts), true, 'a run without a TAP summary fails');
    assert.equal(runner.testRunFailed(0, { fail: 0, cancelled: 0 }), false);
    assert.equal(runner.testRunFailed(0, { fail: 0, cancelled: 1 }), true);
    assert.equal(runner.testRunFailed(1, { fail: 0, cancelled: 0 }), true);
  });

  test('skips for missing release archives fold into one note; other warnings keep their order', () => {
    const prefix = runner.ARCHIVE_SKIP_PREFIX;
    const folded = runner.foldArchiveSkips([
      'Node test skipped: smoke (no Kilo)',
      `Node test skipped: upgrade (${prefix} releases/0.4.2)`,
      `Node test skipped: older vault (${prefix} releases/0.4.2, releases/0.4.1)`,
      'Node test skipped: beacon (Windows only)',
    ]);
    assert.deepEqual(folded.warnings, ['Node test skipped: smoke (no Kilo)', 'Node test skipped: beacon (Windows only)']);
    assert.equal(folded.note, '2 tests skipped because release archives are not in this checkout (releases/0.4.1, releases/0.4.2); they run fully when releases/ is present.');
    assert.deepEqual(runner.foldArchiveSkips(['Node test skipped: a (b)']), { warnings: ['Node test skipped: a (b)'], note: '' });
    assert.equal(runner.foldArchiveSkips([`x (${prefix} releases/0.4.2)`]).note.startsWith('1 test skipped because'), true);
  });

  test('durations use {0:N0}', () => {
    assert.equal(runner.formatSeconds(0.4), '0');
    assert.equal(runner.formatSeconds(2.5), '3');
    assert.equal(runner.formatSeconds(1234.4), '1,234');
  });
});

// ---------------------------------------------------------------------------------------------
// End-to-end runs on fixture packages
// ---------------------------------------------------------------------------------------------

// A fake test file: asserts the cleared environment and its own temporary root, optionally fails,
// skips, or changes the source tree (the runner starts every test with the package root as cwd).
function fakeTest(name, { fail = false, skip = false, touch = false } = {}) {
  return [
    "import assert from 'node:assert/strict';",
    "import { writeFileSync } from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    "import test from 'node:test';",
    `test(${JSON.stringify(name)}, () => {`,
    "  for (const key of ['FIRSTBRAIN_TEST_FAIL_DEV_AFTER', 'GIT_DIR', 'CLAUDECODE', 'FIRSTBRAIN_TRANSACTION_ROOT']) assert.equal(process.env[key], undefined, key);",
    "  assert.ok(process.env.FIRSTBRAIN_TEST_PASS_ROOT, 'the pass root is kept');",
    "  assert.ok(path.basename(path.dirname(os.tmpdir())).startsWith('firstbrain-suite-'), `own temporary root: ${os.tmpdir()}`);",
    touch ? "  writeFileSync(path.join(process.cwd(), 'docs', 'changed.md'), 'changed\\n');" : '',
    fail ? "  assert.fail('deliberate failure');" : '',
    '});',
    skip ? `test(${JSON.stringify(`${name} skipped`)}, { skip: 'fixture reason' }, () => {});` : '',
    '',
  ].join('\n');
}

// A fake split test: records the slice it ran under, next to the pass root (outside the source tree).
function fakeSliceTest(name) {
  return [
    "import assert from 'node:assert/strict';",
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "import test from 'node:test';",
    `test(${JSON.stringify(name)}, () => {`,
    "  const slice = process.env.FIRSTBRAIN_TEST_SLICE;",
    "  assert.match(slice, /^[0-2]\\/3$/u);",
    "  assert.equal(process.env.FIRSTBRAIN_TEST_GROUP, undefined);",
    "  const marks = `${process.env.FIRSTBRAIN_TEST_PASS_ROOT}-slices`;",
    "  mkdirSync(marks, { recursive: true });",
    "  writeFileSync(path.join(marks, slice.replace('/', '-of-')), 'ran\\n');",
    '});',
    '',
  ].join('\n');
}

function writeFixtureFile(root, relative, content) {
  const file = path.join(root, ...relative.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A minimal package: the runner, its scripts/lib modules, and one test per group. */
function createFixturePackage(name, { files = {}, omit = [] } = {}) {
  const root = path.join(scratch, name);
  for (const module of ['compat.mjs', 'canonical-json.mjs', 'package-common.mjs', 'package-fast.mjs']) {
    copyTree(path.join(SOURCE_ROOT, 'scripts', 'lib', module), path.join(root, 'scripts', 'lib', module));
  }
  copyTree(path.join(SOURCE_ROOT, 'tests', 'run-all.mjs'), path.join(root, 'tests', 'run-all.mjs'));
  const defaults = {
    'README.md': '# Fixture\n',
    'docs/README.md': 'Docs.\n',
    'scripts/local-update.mjs': 'export {};\n',
    'tests/node/basic.test.mjs': fakeTest('basic node test', { skip: true }),
    'tests/node/brain-checkpoint.test.mjs': fakeTest('checkpoint test'),
    'tests/node/local-update.test.mjs': fakeTest('local-update test'),
    'tests/node/installer.test.mjs': fakeTest('installer test'),
    'tests/node/lifecycle.test.mjs': fakeTest('lifecycle test'),
  };
  for (const [relative, content] of Object.entries({ ...defaults, ...files })) {
    if (!omit.includes(relative)) writeFixtureFile(root, relative, content);
  }
  return root;
}

function runRunner(root, args, extraEnv = {}) {
  const passRoot = path.join(root, '..', `${path.basename(root)}-passes`);
  const result = spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      FIRSTBRAIN_TEST_PASS_ROOT: passRoot,
      // Poison the inherited environment: the runner must clear all of these before running tests.
      FIRSTBRAIN_TEST_FAIL_DEV_AFTER: 'ledger',
      FIRSTBRAIN_TRANSACTION_ROOT: path.join(root, 'nowhere'),
      CLAUDECODE: '1',
      NODE_TEST_CONTEXT: 'child-v8',
      FIRSTBRAIN_TEST_SLICE: '9/9',
      FIRSTBRAIN_TEST_GROUP: 'poison',
      KILO_BRAIN_TEST_FAIL_DEV_AFTER: 'ledger',
      ...extraEnv,
    },
  });
  const lines = result.stdout.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n');
  return { code: result.status, stdout: result.stdout, stderr: result.stderr.trim(), lines, passRoot };
}

/** The latest-pass record, or with `suffix` another record file ('.full.json'). */
function readRecord(passRoot, root, suffix = '.json') {
  const file = path.join(passRoot, `${getPackagePathKey(root)}${suffix}`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

function assertNoRecord(run, root) {
  assert.equal(existsSync(run.passRoot) ? readdirSync(run.passRoot).length : 0, 0, `no pass record for ${root}`);
}

describe('end-to-end runs', { concurrency: false }, () => {
  test('Full, then Quick: groups, summary lines, pass records, and the cleared environment', () => {
    const root = createFixturePackage('e2e-full', { files: { 'tests/node/updater-apply-faults.test.mjs': fakeSliceTest('sliced fault loop') } });
    git(root, ['init', '--quiet']);
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', 'fixture']);
    const tree = getPackageSourceTreeDigest(root);
    const run = runRunner(root, ['--gate', 'full'], { GIT_DIR: path.join(root, 'no-such-git-dir') });
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
    const expectedGroups = ['parse', 'node', 'checkpoint', 'localupdate', 'installer', 'lifecycle'];
    assert.equal(run.lines[0], `Source tree: ${tree}`);
    assert.equal(run.lines[1], 'Gate: Full (every test group).');
    assert.equal(run.lines[2], `Groups: ${expectedGroups.join(', ')}`);
    assert.ok(run.lines.includes('Running Node.js runtime tests...'));
    assert.ok(run.lines.includes('Node.js runtime tests: 2 tests, 1 passed, 0 failed, 1 skipped.'), run.stdout);
    for (const name of ['Checkpoint tests: brain-checkpoint.test.mjs', 'Fast route (DEV overlay) tests: local-update.test.mjs', 'Installer and updater tests: installer.test.mjs', 'Fast and Full lifecycle tests: lifecycle.test.mjs']) {
      assert.ok(run.lines.includes(`----- ${name} -----`), name);
      assert.ok(run.lines.some((line) => line.startsWith(`  ${name}: `) && line.endsWith(' s (1 tests, 1 passed, 0 failed, 0 skipped)')), name);
    }
    assert.ok(run.lines.some((line) => /^ {2}Node\.js syntax check: \d+ s \(12 files\)$/u.test(line)), run.stdout);
    // The updater fault loop runs as three slices, each exactly once.
    for (const slice of [0, 1, 2]) assert.ok(run.lines.includes(`----- Installer and updater tests: updater-apply-faults.test.mjs ${slice}/3 -----`), `slice ${slice}`);
    assert.deepEqual(readdirSync(`${run.passRoot}-slices`).sort(), ['0-of-3', '1-of-3', '2-of-3']);
    assert.equal(run.lines.some((line) => line.startsWith('NOTE: ')), false, run.stdout);
    assert.ok(run.lines.includes('WARNING: Node test skipped: basic node test skipped (fixture reason)'));
    const recordPath = path.join(run.passRoot, `${getPackagePathKey(root)}.json`);
    assert.equal(run.lines.at(-3).replace(/^Total duration: \d[\d,]* s$/u, 'ok'), 'ok');
    assert.equal(run.lines.at(-2), `Fast test gate (full): pass recorded for source tree ${tree} (${getPackageCanonicalPath(recordPath)})`);
    assert.equal(run.lines.at(-1), 'ALL TESTS PASSED');

    const record = readRecord(run.passRoot, root);
    assert.equal(record.suite, 'tests/run-all.mjs');
    assert.equal(record.gate, 'full');
    assert.equal(record.sourceTreeSha256, tree);
    assert.equal(record.sourceRoot, getPackageCanonicalPath(root));
    assert.match(record.sourceCommit, /^[a-f0-9]{40}$/u);
    assert.equal(record.sourceDirty, false);
    assert.deepEqual(record.groups, expectedGroups);
    assert.ok(record.warnings.includes('Node test skipped: basic node test skipped (fixture reason)'));
    assert.deepEqual(Object.keys(record.files), getPackageSourceTreeFiles(root));
    assert.deepEqual(readRecord(run.passRoot, root, '.full.json'), record);

    // A changed installer test selects the installer and lifecycle groups.
    const installerTest = path.join(root, 'tests', 'node', 'installer.test.mjs');
    const original = readFileSync(installerTest);
    writeFileSync(installerTest, Buffer.concat([original, Buffer.from('// changed\n')]));
    const quick = runRunner(root, ['--gate', 'quick']);
    assert.equal(quick.code, 0, `${quick.stdout}\n${quick.stderr}`);
    assert.equal(quick.lines[1], 'Gate: Quick (1 changed path(s) outside the quick-safe set (for example tests/node/installer.test.mjs)).');
    assert.equal(quick.lines[2], '  changed since the last Full pass: tests/node/installer.test.mjs');
    assert.equal(quick.lines[3], 'Groups: parse, node, checkpoint, localupdate, lifecycle, installer');
    const quickRecord = readRecord(quick.passRoot, root);
    assert.equal(quickRecord.gate, 'quick');
    assert.equal(Object.hasOwn(quickRecord, 'files'), false);
    assert.equal(quickRecord.sourceDirty, true);
    assert.deepEqual(readRecord(quick.passRoot, root, '.full.json'), record, 'the Full baseline is kept');

    // A quick-safe change (the Node Fast route entry) runs only the groups that always run.
    writeFileSync(installerTest, original);
    writeFileSync(path.join(root, 'scripts', 'local-update.mjs'), 'export const changed = true;\n');
    const safe = runRunner(root, ['--gate', 'quick']);
    assert.equal(safe.code, 0, `${safe.stdout}\n${safe.stderr}`);
    assert.equal(safe.lines[1], 'Gate: Quick (1 changed path(s), all quick-safe).');
    assert.equal(safe.lines[3], 'Groups: parse, node, checkpoint, localupdate');
    assert.equal(safe.lines.some((line) => line.startsWith('----- Installer')), false);
  });

  test('Minimal records a minimal pass without the per-file baseline', () => {
    const root = createFixturePackage('e2e-minimal', { omit: ['tests/node/installer.test.mjs', 'tests/node/lifecycle.test.mjs'] });
    const run = runRunner(root, ['--gate', 'MINIMAL']);
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(run.lines[1], 'Gate: Minimal (installer, updater, and lifecycle groups are skipped; Fast Apply needs --skip-slow-tests).');
    assert.equal(run.lines[2], 'Groups: parse, node, checkpoint, localupdate');
    const record = readRecord(run.passRoot, root);
    assert.equal(record.gate, 'minimal');
    assert.equal(record.sourceCommit, '');
    assert.equal(Object.hasOwn(record, 'files'), false);
    assert.equal(readRecord(run.passRoot, root, '.full.json'), null);
  });

  test('tests skipped for missing release archives in several groups print one note', () => {
    const archiveTest = (name) => [
      "import test from 'node:test';",
      `test(${JSON.stringify(`${name} a`)}, { skip: ${JSON.stringify(`${runner.ARCHIVE_SKIP_PREFIX} releases/0.4.2`)} }, () => {});`,
      `test(${JSON.stringify(`${name} b`)}, { skip: ${JSON.stringify(`${runner.ARCHIVE_SKIP_PREFIX} releases/0.4.2, releases/0.4.1`)} }, () => {});`,
      `test(${JSON.stringify(`${name} runs`)}, () => {});`,
      '',
    ].join('\n');
    const root = createFixturePackage('e2e-archives', {
      files: { 'tests/node/json-validation.test.mjs': archiveTest('json'), 'tests/node/lifecycle.test.mjs': archiveTest('lifecycle') },
    });
    const run = runRunner(root, ['--gate', 'full']);
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
    const notes = run.lines.filter((line) => line.startsWith('NOTE: '));
    assert.deepEqual(notes, ['NOTE: 4 tests skipped because release archives are not in this checkout (releases/0.4.1, releases/0.4.2); they run fully when releases/ is present.']);
    assert.equal(run.lines.some((line) => line.startsWith('WARNING: ') && line.includes(runner.ARCHIVE_SKIP_PREFIX)), false, run.stdout);
    assert.ok(run.lines.includes('WARNING: Node test skipped: basic node test skipped (fixture reason)'), run.stdout);
    assert.equal(run.lines.at(-1), 'ALL TESTS PASSED');
    const record = readRecord(run.passRoot, root);
    assert.deepEqual(record.warnings, ['Node test skipped: basic node test skipped (fixture reason)', notes[0].slice('NOTE: '.length)]);
  });

  test('failures exit 1 with their messages and record nothing', () => {
    const cases = [
      {
        name: 'e2e-job-failure',
        files: { 'tests/node/local-update.test.mjs': fakeTest('local-update test', { fail: true }) },
        stderr: 'Test groups failed: Fast route (DEV overlay) tests: local-update.test.mjs (exit code 1)',
        check: (run) => {
          assert.ok(run.lines.includes('----- Fast route (DEV overlay) tests: local-update.test.mjs -----'));
          assert.ok(run.lines.some((line) => line.includes('deliberate failure')), run.stdout);
          assert.ok(run.lines.some((line) => line.startsWith('  Fast route (DEV overlay) tests: local-update.test.mjs: ') && line.endsWith('(1 tests, 0 passed, 1 failed, 0 skipped)')));
        },
      },
      {
        name: 'e2e-node-failure',
        files: { 'tests/node/basic.test.mjs': fakeTest('basic node test', { fail: true }) },
        stderr: 'Node.js runtime tests failed with exit code 1.',
        check: (run) => assert.ok(run.lines.includes('Node.js runtime tests: 1 tests, 0 passed, 1 failed, 0 skipped.')),
      },
      {
        name: 'e2e-syntax',
        files: { 'scripts/broken.mjs': 'export const = 1;\n' },
        stderr: (root) => new RegExp(`^Node\\.js syntax errors in ${escapeRegExp(path.join(root, 'scripts', 'broken.mjs'))}: .*SyntaxError`, 'u'),
        check: (run) => assert.equal(run.lines.includes('Running Node.js runtime tests...'), false),
      },
      {
        name: 'e2e-tree-change',
        files: { 'tests/node/basic.test.mjs': fakeTest('basic node test', { touch: true }) },
        stderr: 'The source tree changed while the tests ran; rerun tests/run-all.mjs on a stable tree. No pass record was written.',
      },
      {
        name: 'e2e-missing-group',
        args: ['--gate', 'full'],
        omit: ['tests/node/lifecycle.test.mjs'],
        stderr: 'Test group lifecycle has no test files; nothing would test it.',
      },
      {
        name: 'e2e-arguments',
        args: ['--bogus'],
        stderr: 'Unknown argument: --bogus',
      },
    ];
    for (const item of cases) {
      const root = createFixturePackage(item.name, { files: item.files ?? {}, omit: item.omit ?? [] });
      const run = runRunner(root, item.args ?? ['--gate', 'minimal']);
      assert.equal(run.code, 1, `${item.name}: ${run.stdout}\n${run.stderr}`);
      const expected = typeof item.stderr === 'function' ? item.stderr(root) : item.stderr;
      if (expected instanceof RegExp) assert.match(run.stderr, expected, item.name);
      else assert.equal(run.stderr, expected, item.name);
      assert.equal(run.lines.includes('ALL TESTS PASSED'), false, item.name);
      assertNoRecord(run, root);
      item.check?.(run);
    }
  });
});

function escapeRegExp(text) {
  return text.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
}
