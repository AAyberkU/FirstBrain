// Unit tests for scripts/lib/package-fast.mjs (the Fast route helpers): path
// predicates, data-step rewrites (byte-exact canonical JSON and Markdown blocks), the glob engine,
// ledger validation (and its agreement with the vault doctor), the test gate,
// the Quick-gate selection, runtime and target locks, and the frozen rollback tool closure.
// Everything runs in temporary directories.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import * as fast from '../../scripts/lib/package-fast.mjs';
import { getFrozenToolFiles, parseLocalUpdateArguments, testKiloRunning } from '../../scripts/local-update.mjs';
import { getPackagePathKey } from '../../scripts/lib/package-common.mjs';
import { assertBrainDevOverlay, getBrainDevOverlayDigest } from '../../release/payload/.brain/runtime/doctor/dev-overlay.mjs';
import { git, removeDirectory, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

let scratch;
before(() => { scratch = tempDirectory('firstbrain-fast-unit-'); });
after(() => removeDirectory(scratch));

const sha = (character) => character.repeat(64);
const bytes = (text) => Buffer.from(text, 'utf8');
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function withEnv(values, action) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return action(); } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

describe('path predicates', () => {
  test('safe relative paths and managed overlay paths', () => {
    assert.equal(fast.testPackageSafeRelativePath('memory/profile.md'), true);
    for (const bad of ['', '/x', 'a//b', 'a/./b', 'a/../b', 'a /b', 'a/b.', ' a/b', 'a\\b', 'x'.repeat(401), 'a/b*']) assert.equal(fast.testPackageSafeRelativePath(bad), false, bad);
    assert.equal(fast.testPackageSafeRelativePath('memory/p*.md', { allowWildcards: true }), true);
    assert.equal(fast.testPackageFastManagedPath('.brain/runtime/lib/validate.mjs'), true);
    assert.equal(fast.testPackageFastManagedPath('AGENTS.md'), true);
    for (const reserved of ['.claude/settings.local.json', '.CLAUDE/Settings.Local.json', '.brain/managed/installed-manifest.json', '.brain/runtime/state/x.json', 'memory/profile.md']) {
      assert.equal(fast.testPackageFastManagedPath(reserved), false, reserved);
    }
    assert.equal(fast.testPackageFastManagedPath('.brain/runtime/state/.gitkeep'), true);
  });

  test('stray payload names', () => {
    for (const name of ['.env', '.env.local', 'a/.ENV', 'x.pem', 'x.LOG', 'x.swp', 'a/Thumbs.db', 'desktop.ini', '.DS_Store']) assert.equal(fast.testPackageStrayPayloadName(name), true, name);
    for (const name of ['.envrc', 'environment.md', 'x.pems', 'notes.md']) assert.equal(fast.testPackageStrayPayloadName(name), false, name);
  });

  test('data-step write paths', () => {
    assert.equal(fast.testPackageDataWritablePath('memory/profile.md'), true);
    assert.equal(fast.testPackageDataWritablePath('.brain/config.json'), true);
    assert.equal(fast.testPackageDataWritablePath('.claude/settings.local.json'), true);
    for (const forbidden of ['AGENTS.md', 'agents.md', '.firstbrain-version', '.kilo/x.md', '.brain/runtime/x.mjs', 'workspace/x.md', 'knowledge/index.md', 'memory/daily/2026-01-01.md', 'memory/threads.md', 'memory/processed-daily.json', 'memory/recent-sessions.md']) {
      assert.equal(fast.testPackageDataWritablePath(forbidden), false, forbidden);
    }
    assert.equal(fast.testPackageDataWritablePath('memory/recent-sessions.md', { continuity: true }), true);
    assert.equal(fast.testPackageDataWritablePath('knowledge/concepts/a-b.md', { knowledge: true }), true);
    assert.equal(fast.testPackageDataWritablePath('knowledge/concepts/*.md', { pattern: true, knowledge: true }), true);
    assert.equal(fast.testPackageDataWritablePath('memory/*.md'), false);
    assert.equal(fast.testPackageDataWritablePath('memory/*.md', { pattern: true }), true);
  });
});

describe('data-step rewrites', () => {
  const op = (extra) => new Map(Object.entries({ op: 'json-add-property', path: 'x.json', ...extra }));

  test('json-add-property keeps order, integer-like keys, and PowerShell number text', () => {
    const source = '{\n  "b": 1.10,\n  "2": 1e21,\n  "1": -0.0,\n  "a": {"z": 1.5e-7, "big": 12345678901234567890123456789}\n}\n';
    const result = fast.invokePackageJsonAddProperty(bytes(source), op({ pointer: ['a', 'new'], value: 7 }), 'x.json');
    assert.equal(result.toString('utf8'), '{\n  "b": 1.10,\n  "2": 1E+21,\n  "1": 0.0,\n  "a": {\n    "z": 1.5E-07,\n    "big": 12345678901234567890123456789,\n    "new": 7\n  }\n}\n');
  });

  test('json-add-property inserts after a sibling, keeps CRLF and BOM, and is idempotent', () => {
    const source = Buffer.concat([BOM, bytes('{\r\n  "x": true,\r\n  "y": "a\\u0001\\/"\r\n}\r\n')]);
    const value = new Map([['k', [1, 'two', null]]]);
    const result = fast.invokePackageJsonAddProperty(source, op({ pointer: ['new'], value, after: 'x' }), 'x.json');
    assert.deepEqual(result.subarray(0, 3), BOM);
    assert.equal(result.subarray(3).toString('utf8'), '{\r\n  "x": true,\r\n  "new": {\r\n    "k": [\r\n      1,\r\n      "two",\r\n      null\r\n    ]\r\n  },\r\n  "y": "a\\u0001/"\r\n}\r\n');
    assert.equal(fast.invokePackageJsonAddProperty(result, op({ pointer: ['NEW'], value: 1 }), 'x.json'), result, 'an existing property (any case) is a no-op');
    assert.throws(() => fast.invokePackageJsonAddProperty(source, op({ pointer: ['n'], value: 1, after: 'missing' }), 'x.json'), /lacks the sibling property 'missing'/u);
    assert.throws(() => fast.invokePackageJsonAddProperty(source, op({ pointer: ['X', 'n'], value: 1 }), 'x.json'), /lacks the object X required by the data step/u);
    assert.throws(() => fast.invokePackageJsonAddProperty(bytes('[1]'), op({ pointer: ['n'], value: 1 }), 'x.json'), /x\.json root must be a JSON object\./u);
    assert.throws(() => fast.invokePackageJsonAddProperty(Buffer.from([0xff]), op({ pointer: ['n'], value: 1 }), 'x.json'), /^Error: x\.json is not strict UTF-8\.$/u);
  });

  test('markdown-ensure-block appends with the file newline style and keeps a BOM', () => {
    const block = new Map(Object.entries({ op: 'markdown-ensure-block', glob: 'm/*.md', begin: '<!-- s -->', end: '<!-- e -->', content: 'one\ntwo\n\n', placement: 'end' }));
    assert.equal(fast.invokePackageMarkdownEnsureBlock(bytes(''), block, 'a.md').toString(), '<!-- s -->\none\ntwo\n<!-- e -->\n');
    assert.equal(fast.invokePackageMarkdownEnsureBlock(bytes('# T'), block, 'a.md').toString(), '# T\n\n<!-- s -->\none\ntwo\n<!-- e -->\n');
    const crlf = fast.invokePackageMarkdownEnsureBlock(Buffer.concat([BOM, bytes('# T\r\nx\r\n')]), block, 'a.md');
    assert.deepEqual(crlf.subarray(0, 3), BOM);
    assert.equal(crlf.subarray(3).toString(), '# T\r\nx\r\n\r\n<!-- s -->\r\none\r\ntwo\r\n<!-- e -->\r\n');
    assert.equal(fast.invokePackageMarkdownEnsureBlock(crlf, block, 'a.md'), crlf);
    assert.throws(() => fast.invokePackageMarkdownEnsureBlock(bytes('<!-- s -->  \n'), block, 'a.md'), /markers are unbalanced in a\.md/u);
  });

  test('globs never cross a separator and match case-insensitively', () => {
    assert.equal(fast.convertToPackageGlobRegex('memory/p*.md'), '^memory/p[^/]*\\.md$');
    assert.equal(fast.testPackageGlobMatch('memory/p*.md', 'MEMORY/Profile.MD'), true);
    assert.equal(fast.testPackageGlobMatch('memory/*.md', 'memory/daily/x.md'), false);
    assert.equal(fast.testPackageGlobMatch('a+b (1)/x?.md', 'a+b (1)/x1.md'), true);
    const root = path.join(scratch, 'glob');
    for (const file of ['memory/profile.md', 'memory/people.md', 'memory/rules.md', 'memory/daily/p1.md', 'other/p.md']) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), 'x');
    }
    assert.deepEqual(fast.getPackageVaultGlobMatches(root, 'memory/p*.md'), ['memory/people.md', 'memory/profile.md']);
    assert.deepEqual(fast.getPackageVaultGlobMatches(root, '*/p*.md'), ['memory/people.md', 'memory/profile.md', 'other/p.md']);
    assert.deepEqual(fast.getPackageVaultGlobMatches(root, 'memory/rules.md'), ['memory/rules.md']);
    assert.deepEqual(fast.getPackageVaultGlobMatches(root, 'missing/*.md'), []);
  });

  test('the continuity step creates or deletes files only on the Fast route', () => {
    const root = path.join(scratch, 'continuity');
    mkdirSync(path.join(root, 'memory'), { recursive: true });
    writeFileSync(path.join(root, 'memory', 'last-session.md'), `x\n${fast.FAST_CONTINUITY_START}\nold\n${fast.FAST_CONTINUITY_END}\n`);
    writeFileSync(path.join(root, 'memory', 'recent-sessions.md'), '# Recent Sessions\n');
    const step = { id: 's', specSha256: sha('a'), writes: ['memory/recent-sessions.md', 'memory/last-session.md'], operations: [new Map([['op', 'memory-recent-sessions']])], sourceRoot: SOURCE_ROOT };
    assert.throws(() => fast.invokePackageDataSteps(root, [step]), /Data step s would create or delete memory\/last-session\.md, which only the Fast route \(local-update\.mjs\) supports\./u);
    const result = fast.invokePackageDataSteps(root, [step], { allowCreateDelete: true });
    assert.deepEqual(result.changes.map((change) => [change.path, change.targetSha256]), [['memory/last-session.md', null]]);
    assert.equal(fast.testPackageRetirableContinuity(bytes(`${fast.FAST_CONTINUITY_END}\n${fast.FAST_CONTINUITY_START}\n`)), false);
    // A last-session.md generated before the rename carries the kilo-brain family and is retired too.
    assert.equal(fast.FAST_LEGACY_CONTINUITY_START, '<!-- kilo-brain:generated-continuity:start -->');
    assert.equal(fast.testPackageRetirableContinuity(bytes(`x\n${fast.FAST_LEGACY_CONTINUITY_START}\nold\n${fast.FAST_LEGACY_CONTINUITY_END}\n`)), true);
    assert.equal(fast.testPackageRetirableContinuity(bytes(`x\n${fast.FAST_LEGACY_CONTINUITY_START}\nold\n${fast.FAST_CONTINUITY_END}\n`)), false, 'a pair that mixes families');
  });

  test('the step catalog validates the source declarations', () => {
    const root = path.join(scratch, 'catalog');
    const write = (relative, value) => {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), typeof value === 'string' ? value : JSON.stringify(value));
    };
    write('data-steps/index.json', { schemaVersion: 1, package: 'firstbrain', steps: ['one'] });
    const spec = { schemaVersion: 1, package: 'firstbrain', id: 'one', description: 'd', writes: ['memory/*.md'], operations: [{ op: 'markdown-ensure-block', glob: 'memory/*.md', begin: 'a', end: 'b', content: 'c', placement: 'end' }] };
    write('data-steps/one/step.json', spec);
    const catalog = fast.getPackageDataStepCatalog(root);
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].specSha256, fast.getPackageSha256Bytes(readFileSync(path.join(root, 'data-steps/one/step.json'))));
    const expectFailure = (changed, pattern) => {
      write('data-steps/one/step.json', { ...spec, ...changed });
      assert.throws(() => fast.getPackageDataStepCatalog(root), pattern);
    };
    expectFailure({ extra: 1 }, /Data step one has missing or unsupported properties\./u);
    expectFailure({ id: 'two' }, /Data step one identity is invalid\./u);
    expectFailure({ writes: 5 }, /Data step one writes must be an array\./u);
    expectFailure({ writes: ['.kilo/x.md'] }, /forbidden or unsafe write path: \.kilo\/x\.md/u);
    expectFailure({ operations: [] }, /Data step one declares no operations\./u);
    expectFailure({ operations: [{ op: 'nope' }] }, /Data step one uses an unsupported operation: nope/u);
    expectFailure({ operations: [{ ...spec.operations[0], placement: 'start' }] }, /placement must be 'end'/u);
    write('data-steps/one/step.json', 'not json');
    assert.throws(() => fast.getPackageDataStepCatalog(root), /^Error: Data step one is not valid JSON: /u);
    write('data-steps/one/step.json', spec);
    write('data-steps/index.json', { schemaVersion: 1, package: 'firstbrain', steps: ['one', 'one'] });
    assert.throws(() => fast.getPackageDataStepCatalog(root), /lists an invalid or duplicate step id: one/u);
    write('data-steps/index.json', { schemaVersion: 1, package: 'firstbrain', steps: null });
    assert.throws(() => fast.getPackageDataStepCatalog(root), /lists an invalid or duplicate step id: $/u);
  });
});

describe('overlay ledger', () => {
  let target;
  let manifest;
  const manifestSha = sha('9');
  const ledgerFile = () => path.join(target, '.brain', 'runtime', 'state', 'dev-overlay.json');
  const files = [
    { path: '.brain/runtime/lib/a.mjs', baseSha256: sha('1'), targetSha256: sha('2'), targetSize: 10 },
    { path: '.claude/skills/x/SKILL.md', baseSha256: null, targetSha256: sha('3'), targetSize: 0 },
    { path: '.kilo/command/c.md', baseSha256: sha('4'), targetSha256: null, targetSize: null },
  ];
  const dataSteps = [{ id: 'step-one', specSha256: sha('5') }];
  const ledger = (changes = {}) => ({
    schemaVersion: 2, package: 'firstbrain', officialVersion: '0.4.2', baseManifestSha256: manifestSha,
    revisionSha256: fast.getPackageFastDigest(files, dataSteps), previousRevisionSha256: '', layer: 1, appliedUtc: '2026-01-02T03:04:05.1234567Z', status: 'active',
    source: { commit: '', dirty: false, treeSha256: sha('6') }, testGate: { gate: 'full', override: 'none' }, files, dataSteps, ...changes,
  });

  before(() => {
    target = path.join(scratch, 'ledger-vault');
    mkdirSync(path.join(target, '.brain', 'runtime', 'state'), { recursive: true });
    manifest = { version: '0.4.2', files: [{ path: '.brain/runtime/lib/a.mjs', sha256: sha('1').toUpperCase(), size: 1 }, { path: '.kilo/command/c.md', sha256: sha('4'), size: 1 }] };
  });

  test('the digest equals the vault doctor digest', () => {
    assert.equal(fast.getPackageFastDigest(files, dataSteps), getBrainDevOverlayDigest(files, dataSteps));
  });

  test('a canonical ledger round-trips and the reader agrees with the vault doctor', () => {
    const cases = [
      ['valid', ledger(), true],
      ['digest', ledger({ revisionSha256: sha('0') }), false],
      ['base', ledger({ baseManifestSha256: sha('8') }), false],
      ['layer', ledger({ layer: 0 }), false],
      ['gate', ledger({ testGate: { gate: 'fast', override: 'none' } }), false],
      ['commit', ledger({ source: { commit: 'xyz', dirty: false, treeSha256: sha('6') } }), false],
      ['time', ledger({ appliedUtc: '2026-01-02 03:04:05Z' }), false],
      ['shape', { ...ledger(), extra: 1 }, false],
      ['status', ledger({ status: 'inactive' }), false],
    ];
    for (const [name, value, accepted] of cases) {
      writeFileSync(ledgerFile(), fast.canonicalJsonBytes(value));
      let packageResult;
      try { packageResult = fast.readPackageFastLedger(target, manifest, manifestSha) !== null; } catch { packageResult = false; }
      let doctorResult;
      try { doctorResult = assertBrainDevOverlay(target, manifest, manifestSha) !== null; } catch { doctorResult = false; }
      assert.equal(packageResult, accepted, `package reader: ${name}`);
      assert.equal(doctorResult, accepted, `doctor: ${name}`);
    }
    writeFileSync(ledgerFile(), fast.canonicalJsonBytes(ledger()));
    const read = fast.readPackageFastLedger(target, manifest, manifestSha);
    assert.equal(read.layer, 1);
    assert.deepEqual(read.files, files);
    assert.equal(fast.formatPackageInstalledVersion('0.4.2', read), `0.4.2 + DEV overlay ${read.revisionSha256.slice(0, 8)} (layer 1, source commit unavailable)`);
    const expected = fast.getPackageFastExpectedState(manifest, read);
    assert.deepEqual(expected.added, ['.claude/skills/x/SKILL.md']);
    assert.deepEqual(expected.removed, ['.kilo/command/c.md']);
    assert.equal(expected.state.get('.KILO/command/C.md'), null);
  });

  test('integer fields written as 2.0 or 1e0 are refused like ConvertFrom-Json Decimal and Double', () => {
    const text = fast.canonicalJsonBytes(ledger()).toString('utf8');
    const cases = [
      ['schemaVersion 2.0', text.replace('"schemaVersion": 2,', '"schemaVersion": 2.0,'), /DEV overlay ledger schema version is invalid\./u],
      ['schemaVersion 2e0', text.replace('"schemaVersion": 2,', '"schemaVersion": 2e0,'), /DEV overlay ledger schema version is invalid\./u],
      ['layer 1e0', text.replace('"layer": 1,', '"layer": 1e0,'), /DEV overlay ledger layer or source identity is invalid\./u],
      ['layer 1.0', text.replace('"layer": 1,', '"layer": 1.0,'), /DEV overlay ledger layer or source identity is invalid\./u],
      ['targetSize 10.0', text.replace('"targetSize": 10', '"targetSize": 10.0'), /DEV overlay target record is invalid: \.brain\/runtime\/lib\/a\.mjs/u],
      ['targetSize 0E0', text.replace('"targetSize": 0', '"targetSize": 0E0'), /DEV overlay target record is invalid: \.claude\/skills\/x\/SKILL\.md/u],
    ];
    for (const [name, changed, expected] of cases) {
      assert.notEqual(changed, text, `fixture did not change: ${name}`);
      writeFileSync(ledgerFile(), changed);
      assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha), expected, name);
    }
    // Integer tokens in any spelling ConvertFrom-Json reads as Int32 or Int64 stay valid.
    writeFileSync(ledgerFile(), text.replace('"layer": 1,', '"layer":-0,').replace('"targetSize": 10', '"targetSize":10'));
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha), /layer or source identity is invalid/u, '-0 is the integer 0');
    writeFileSync(ledgerFile(), text.replace('"targetSize": 10', '"targetSize":10'));
    assert.equal(fast.readPackageFastLedger(target, manifest, manifestSha).layer, 1);
    const legacy = { schemaVersion: 1, package: 'firstbrain', officialVersion: '0.4.2', baseManifestSha256: manifestSha, appliedUtc: '2026-01-02T03:04:05Z', status: 'active' };
    const legacyFiles = [{ path: '.brain/runtime/lib/a.mjs', baseSha256: sha('1'), targetSha256: sha('2'), targetSize: 10 }];
    const legacyText = JSON.stringify({ ...legacy, revisionSha256: fast.getPackageFastDigest(legacyFiles, [], 1), files: legacyFiles });
    writeFileSync(ledgerFile(), legacyText);
    assert.equal(fast.readPackageFastLedger(target, manifest, manifestSha, { allowLegacy: true }).schemaVersion, 1);
    writeFileSync(ledgerFile(), legacyText.replace('"targetSize":10', '"targetSize":1e1'));
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha, { allowLegacy: true }), /Legacy DEV overlay record does not match the installed manifest/u);
    // A 0.4.2 ledger carries the pre-1.0 package id: only the Full updater reads it, naming that
    // predecessor identity explicitly; the default (this package) refuses it.
    const predecessor = `${fast.convertToPackageCanonicalJson(ledger({ package: 'kilo-brain' }))}\n`;
    writeFileSync(ledgerFile(), predecessor);
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha), /DEV overlay ledger identity or official base manifest is invalid/u);
    assert.equal(fast.readPackageFastLedger(target, manifest, manifestSha, { packageName: 'kilo-brain' }).revisionSha256, ledger().revisionSha256);
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha, { packageName: 'other-brain' }), /Unsupported DEV overlay ledger package identity: other-brain/u);
    rmSync(ledgerFile());
  });

  test('pending markers, schema 1, and non-JSON ledgers fail closed', () => {
    writeFileSync(ledgerFile(), 'not json');
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha), /^Error: DEV overlay ledger is not valid JSON: /u);
    writeFileSync(ledgerFile(), JSON.stringify({ schemaVersion: 1 }));
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha), /schema 1 \(0\.4\.1\) DEV overlay ledger cannot be validated/u);
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha, { allowLegacy: true }), /Legacy DEV overlay ledger shape is invalid\./u);
    const pending = path.join(target, '.brain', 'runtime', 'state', 'dev-overlay-pending.json');
    writeFileSync(pending, '{}');
    assert.throws(() => fast.readPackageFastLedger(target, manifest, manifestSha), /pending or was interrupted; recover it with local-update\.mjs --mode rollback first\./u);
    rmSync(pending);
    rmSync(ledgerFile());
    assert.equal(fast.readPackageFastLedger(target, manifest, manifestSha), null);
  });
});

describe('source identity and the test gate', () => {
  let sourceRoot;
  const passRoot = () => path.join(scratch, 'passes');

  before(() => {
    sourceRoot = path.join(scratch, 'gate-source');
    for (const [relative, text] of [['a.md', 'a'], ['docs/b.md', 'b'], ['releases/0.1.0/x', 'x'], ['NODE_MODULES/y', 'y']]) {
      mkdirSync(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
      writeFileSync(path.join(sourceRoot, relative), text);
    }
  });

  test('the tree digest lists files outside excluded top-level folders, in ordinal order', () => {
    assert.deepEqual(fast.getPackageSourceTreeFiles(sourceRoot), ['a.md', 'docs/b.md']);
    const expected = fast.getPackageSha256Text(`a.md\t${fast.getPackageSha256Text('a')}\ndocs/b.md\t${fast.getPackageSha256Text('b')}\n`);
    assert.equal(fast.getPackageSourceTreeDigest(sourceRoot), expected);
    assert.equal(fast.getPackageTreeDigestFromHashes(fast.getPackageSourceTreeHashes(sourceRoot)), expected);
    assert.deepEqual(fast.getPackageSourceIdentity(sourceRoot), { root: sourceRoot, commit: '', dirty: false, treeSha256: expected });
  });

  test('a Git checkout uses tracked and non-ignored files only', () => {
    const checkout = path.join(scratch, 'gate-git');
    mkdirSync(path.join(checkout, 'ignored'), { recursive: true });
    writeFileSync(path.join(checkout, '.gitignore'), 'ignored/\n');
    writeFileSync(path.join(checkout, 'ignored', 'x'), 'x');
    writeFileSync(path.join(checkout, 'kept.md'), 'k');
    git(checkout, ['init', '-q']);
    assert.deepEqual(fast.getPackageSourceTreeFiles(checkout), ['.gitignore', 'kept.md']);
    const identity = fast.getPackageSourceIdentity(checkout);
    assert.equal(identity.commit, '');
    assert.equal(identity.dirty, true);
    git(checkout, ['add', '-A']);
    git(checkout, ['commit', '-q', '-m', 'x']);
    const committed = fast.getPackageSourceIdentity(checkout);
    assert.match(committed.commit, /^[a-f0-9]{40}$/u);
    assert.equal(committed.dirty, false);
    assert.equal(fast.formatPackageSourceCommit(committed.commit, true), `${committed.commit.slice(0, 7)} with uncommitted changes`);
  });

  test('only a tests/run-all.mjs pass satisfies the gate', () => withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: passRoot() }, () => {
    const tree = fast.getPackageSourceTreeDigest(sourceRoot);
    const missing = fast.getPackageTestGate(sourceRoot, tree);
    assert.equal(missing.passed, false);
    assert.match(missing.detail, /^no tests\/run-all\.mjs pass is recorded for this source checkout \(/u);
    const recordPath = fast.writePackageTestPassRecord(sourceRoot, tree, { durationSeconds: 1.25, gate: 'quick', groups: ['node'], warnings: ['w'] });
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.deepEqual(Object.keys(record), ['schemaVersion', 'package', 'packageVersion', 'sourceRoot', 'sourceTreeSha256', 'sourceCommit', 'sourceDirty', 'suite', 'gate', 'groups', 'passedUtc', 'durationSeconds', 'warnings']);
    assert.equal(record.suite, 'tests/run-all.mjs');
    assert.equal(record.durationSeconds, 1.2);
    assert.match(record.passedUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/u);
    assert.equal(readFileSync(recordPath, 'utf8'), `${fast.convertToPackageCanonicalJson(record)}\n`);
    const passed = fast.getPackageTestGate(sourceRoot, tree);
    assert.deepEqual([passed.passed, passed.gate], [true, 'quick']);
    assert.equal(passed.detail, `tests/run-all.mjs (quick gate) passed for this exact source tree at ${record.passedUtc}.`);
    // A record of the retired PowerShell runner no longer satisfies the gate.
    writeFileSync(recordPath, fast.canonicalJsonBytes({ ...record, suite: 'tests/run-all.ps1' }));
    assert.equal(fast.getPackageTestGate(sourceRoot, tree).detail, 'the test-pass record belongs to another source checkout or suite.');
    assert.throws(() => fast.writePackageTestPassRecord(sourceRoot, tree, { suite: 'tests/run-all.ps1' }), /^Error: Unsupported test suite: tests\/run-all\.ps1$/u);
    writeFileSync(recordPath, fast.canonicalJsonBytes({ ...record, suite: 'tests/other.mjs' }));
    assert.equal(fast.getPackageTestGate(sourceRoot, tree).detail, 'the test-pass record belongs to another source checkout or suite.');
    writeFileSync(recordPath, fast.canonicalJsonBytes({ ...record, sourceRoot: sourceRoot.toUpperCase() }));
    assert.equal(fast.getPackageTestGate(sourceRoot, tree).passed, true, 'sourceRoot compares case-insensitively');
    assert.match(fast.getPackageTestGate(sourceRoot, sha('0')).detail, /was for a different source tree; rerun tests\/run-all\.mjs\.$/u);
    assert.throws(() => fast.writePackageTestPassRecord(sourceRoot, sha('0')), /The source tree changed while the tests ran/u);
  }));

  test('the Quick gate selects optional groups from the files changed since the last Full pass', () => withEnv({ FIRSTBRAIN_TEST_PASS_ROOT: path.join(scratch, 'passes-quick') }, () => {
    const hashes = fast.getPackageSourceTreeHashes(sourceRoot);
    assert.equal(fast.getPackageQuickGateSelection(sourceRoot, hashes).reason, 'no Full-gate baseline is recorded for this checkout, so every group runs');
    fast.writePackageTestPassRecord(sourceRoot, fast.getPackageTreeDigestFromHashes(hashes), { gate: 'full', hashes });
    const same = fast.getPackageQuickGateSelection(sourceRoot, hashes);
    assert.deepEqual([same.changed, same.installer, same.lifecycle, same.reason], [[], false, false, 'no file changed since the last Full pass']);
    const docs = new Map(hashes);
    docs.set('docs/b.md', sha('1'));
    const quick = fast.getPackageQuickGateSelection(sourceRoot, docs);
    assert.deepEqual([quick.changed, quick.installer, quick.lifecycle, quick.reason], [['docs/b.md'], false, false, '1 changed path(s), all quick-safe']);
    const lib = new Map(hashes);
    lib.set('scripts/lib/package-fast.mjs', sha('2'));
    const slow = fast.getPackageQuickGateSelection(sourceRoot, lib);
    assert.deepEqual([slow.installer, slow.lifecycle], [true, true]);
  }));
});

describe('locks', () => {
  test('runtime locks are taken in order, released by nonce, and a dead or reused owner is reclaimed', () => {
    const target = path.join(scratch, 'lock-vault');
    mkdirSync(target, { recursive: true });
    const lockRoot = path.join(target, '.brain', 'runtime', 'state', 'locks');
    const held = fast.enterPackageRuntimeLocks(target, 0);
    assert.deepEqual(held.map((item) => item.key), [...fast.FAST_RUNTIME_LOCK_KEYS]);
    const owner = JSON.parse(readFileSync(path.join(held[1].path, 'owner.json'), 'utf8'));
    assert.deepEqual(Object.keys(owner), ['schemaVersion', 'key', 'pid', 'nonce', 'processStartedAt', 'acquiredAt', 'leaseMs']);
    assert.equal(owner.pid, process.pid);
    fast.exitPackageRuntimeLocks(held);
    assert.deepEqual(readdir(lockRoot), []);
    const lock = path.join(lockRoot, `${fast.getPackageSha256Text('compiled-knowledge')}.lock`);
    mkdirSync(lock);
    const write = (value) => writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(value));
    write({ schemaVersion: 1, key: 'compiled-knowledge', pid: process.ppid, nonce: 'c'.repeat(32) });
    assert.throws(() => fast.enterPackageRuntimeLocks(target, 0), /holds the runtime lock 'compiled-knowledge'/u);
    assert.deepEqual(readdir(lockRoot), [path.basename(lock)], 'a refused attempt releases the locks it took');
    write({ schemaVersion: 1, key: 'compiled-knowledge', pid: process.pid, nonce: 'c'.repeat(32) });
    assert.equal(fast.testPackageLockOwnerReclaimable(lock), true, 'a record naming this process was left by a process whose pid was reused');
    write({ schemaVersion: 1, key: 'compiled-knowledge', pid: 999999, nonce: 'c'.repeat(32) });
    fast.exitPackageRuntimeLocks(fast.enterPackageRuntimeLocks(target, 0));
    assert.deepEqual(readdir(lockRoot), []);
    mkdirSync(lock);
    assert.equal(fast.testPackageLockOwnerReclaimable(lock), false, 'a fresh lock without an owner record is not reclaimable');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    assert.equal(fast.testPackageLockOwnerReclaimable(lock), true, 'an ownerless lock older than 30 seconds is reclaimable');
  });

  test('the target lock replaces the named mutex', () => {
    const transactions = path.join(scratch, 'tx');
    const target = path.join(scratch, 'target-lock-vault');
    const first = fast.enterPackageTargetLock(transactions, target, 'busy');
    assert.equal(first.path, path.join(transactions, getPackagePathKey(target), 'update.lock'));
    const owner = JSON.parse(readFileSync(path.join(first.path, 'owner.json'), 'utf8'));
    // Windows records the owner's beacon (a named pipe that disappears with the process).
    assert.deepEqual(Object.keys(owner), ['schemaVersion', 'pid', 'nonce', 'processStartedAt', 'acquiredAt', ...(process.platform === 'win32' ? ['beacon'] : [])]);
    if (process.platform === 'win32') assert.equal(owner.beacon, fast.getOwnerBeacon());
    writeFileSync(path.join(first.path, 'owner.json'), JSON.stringify({ ...owner, pid: process.ppid, nonce: 'd'.repeat(32) }));
    const busy = new RegExp(`^Error: busy\\nTarget lock: ${first.path.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')} \\(remove it by hand only when no Apply, Rollback, or update is running\\)\\.$`, 'u');
    assert.throws(() => fast.enterPackageTargetLock(transactions, target, 'busy'), busy);
    fast.exitPackageTargetLock(first);
    assert.equal(readdir(path.dirname(first.path)).includes('update.lock'), true, 'release leaves a lock whose nonce changed');
    // A dead owner: its pid is gone and (on Windows) its beacon no longer exists.
    writeFileSync(path.join(first.path, 'owner.json'), JSON.stringify({ ...owner, pid: 999999, beacon: owner.beacon === undefined ? undefined : `firstbrain-owner-${'0'.repeat(32)}` }));
    const second = fast.enterPackageTargetLock(transactions, target, 'busy');
    fast.exitPackageTargetLock(second);
    assert.deepEqual(readdir(path.dirname(first.path)), []);
  });

  test('a live owner pid recorded before this boot is a reused pid and the target lock is reclaimed', async () => {
    const transactions = path.join(scratch, 'tx-boot');
    const target = path.join(scratch, 'target-boot-vault');
    // A live process that is neither this one nor its parent stands in for an unrelated process
    // that received the crashed owner's pid after a reboot.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    await new Promise((resolve) => child.once('spawn', resolve));
    try {
      const lock = fast.getPackageTargetLockPath(transactions, target);
      mkdirSync(lock, { recursive: true });
      const owner = { schemaVersion: 1, pid: child.pid, nonce: 'e'.repeat(32), processStartedAt: new Date().toISOString(), acquiredAt: new Date().toISOString() };
      writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner));
      assert.throws(() => fast.enterPackageTargetLock(transactions, target, 'busy'), /^Error: busy\nTarget lock: /u, 'a live owner started during this boot keeps the lock');
      writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ ...owner, processStartedAt: '2020-01-01T00:00:00.0000000Z' }));
      const handle = fast.enterPackageTargetLock(transactions, target, 'busy');
      assert.equal(JSON.parse(readFileSync(path.join(lock, 'owner.json'), 'utf8')).pid, process.pid);
      fast.exitPackageTargetLock(handle);
      assert.deepEqual(readdir(path.dirname(lock)), []);
    } finally {
      child.kill();
    }
  });

  test('owner start times are compared with the boot time, with a margin for clock corrections', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const uptimeSeconds = 3600; // booted at 11:00:00
    const at = (text) => fast.testOwnerStartedBeforeBoot(text, { now, uptimeSeconds });
    assert.equal(at('2026-06-01T10:00:00.0000000Z'), true);
    assert.equal(at('2026-06-01T10:57:59Z'), true);
    assert.equal(at('2026-06-01T10:58:01Z'), false, 'within two minutes before boot is not stale');
    assert.equal(at('2026-06-01T11:30:00Z'), false);
    assert.equal(at('not a time'), false);
    assert.equal(at(null), false);
    assert.equal(fast.testOwnerStartedBeforeBoot(fast.processStartedUtc()), false, 'this process never predates the boot');
  });
});

describe('local-update.mjs', () => {
  test('the frozen rollback tools are local-update.mjs and every library it imports', () => {
    assert.deepEqual(getFrozenToolFiles(SOURCE_ROOT), ['scripts/lib/canonical-json.mjs', 'scripts/lib/compat.mjs', 'scripts/lib/package-common.mjs', 'scripts/lib/package-fast.mjs', 'scripts/local-update.mjs']);
  });

  test('arguments', () => {
    assert.deepEqual(parseLocalUpdateArguments(['--mode', 'ROLLBACK', '--all']), { mode: 'Rollback', all: true, skipTests: false, skipSlowTests: false });
    assert.deepEqual(parseLocalUpdateArguments(['--mode', 'Plan', '--Skip-Slow-Tests']), { mode: 'Plan', all: false, skipTests: false, skipSlowTests: true });
    // The single-dash flags of the retired PowerShell script are unknown arguments now.
    assert.throws(() => parseLocalUpdateArguments(['-Mode', 'Plan']), /^Error: Unknown argument: -Mode$/u);
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'plan', '-SkipTests']), /^Error: Unknown argument: -SkipTests$/u);
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'plan', '--skiptests']), /^Error: Unknown argument: --skiptests$/u);
    assert.deepEqual(parseLocalUpdateArguments(['--mode=apply', '--skip-tests']), { mode: 'Apply', all: false, skipTests: true, skipSlowTests: false });
    assert.throws(() => parseLocalUpdateArguments([]), /^Error: Missing required argument --mode \(plan, apply, verify, or rollback\)\.$/u);
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'fast']), /^Error: Invalid --mode value 'fast'; expected plan, apply, verify, or rollback\.$/u);
    assert.throws(() => parseLocalUpdateArguments(['--mode']), /^Error: Missing a value for --mode\.$/u);
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'plan', '--force']), /^Error: Unknown argument: --force$/u);
  });

  test('a repeated flag is refused instead of the last one winning', () => {
    const repeated = (name) => new RegExp(`^Error: --${name} is specified more than once\\.$`, 'u');
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'plan', '--mode', 'apply']), repeated('mode'));
    assert.throws(() => parseLocalUpdateArguments(['--mode=plan', '--MODE', 'plan']), repeated('mode'));
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'rollback', '--all', '--all']), repeated('all'));
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'apply', '--skip-tests', '--Skip-Tests']), repeated('skip-tests'));
    assert.throws(() => parseLocalUpdateArguments(['--mode', 'apply', '--skip-slow-tests', '--skip-slow-tests']), repeated('skip-slow-tests'));
  });

  test('the Kilo process guard fails closed when the process list is unavailable', () => {
    const noProc = () => null;
    for (const platform of ['win32', 'linux']) {
      const missing = () => ({ exitCode: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync ps ENOENT'), { code: 'ENOENT' }) });
      // noProc: /proc is unreadable too, so the Linux fallback cannot help (on a real Linux host it would).
      assert.throws(() => testKiloRunning(missing, platform, noProc), /^Error: Cannot list running processes to verify that Kilo is stopped \((tasklist|ps): spawnSync ps ENOENT\); DEV overlay mutation is refused\.$/u, platform);
      const failing = () => ({ exitCode: 1, stdout: '', stderr: 'access denied\r\n' });
      assert.throws(() => testKiloRunning(failing, platform, noProc), /\((tasklist|ps): access denied\)/u, platform);
    }
    const windowsList = (names) => () => ({ exitCode: 0, stdout: names.map((name) => `"${name}","1","Console","1","1 K"`).join('\r\n'), stderr: '' });
    assert.equal(testKiloRunning(windowsList(['node.exe', 'Kilo.exe']), 'win32'), true);
    assert.equal(testKiloRunning(windowsList(['kilo-desktop.exe']), 'win32'), true);
    assert.equal(testKiloRunning(windowsList(['node.exe', 'kilocode.exe']), 'win32'), false);
    const psList = (names) => () => ({ exitCode: 0, stdout: names.join('\n'), stderr: '' });
    assert.equal(testKiloRunning(psList(['/usr/bin/node', '/opt/Kilo/kilo']), 'linux'), true);
    assert.equal(testKiloRunning(psList(['/usr/bin/node', 'kilocode']), 'darwin'), false);
  });
});

function readdir(directory) {
  try { return readdirSync(directory); } catch { return []; }
}

