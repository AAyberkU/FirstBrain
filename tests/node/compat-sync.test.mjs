// The package copy (scripts/lib/compat.mjs) and the vault copy (release/payload/.brain/runtime/doctor/
// compat.mjs) of the value-semantics helpers must not drift apart:
// - the block between the firstbrain:compat-shared markers (casing tables, .NET whitespace, path and
//   entry-type rules) is byte-identical;
// - every other function both copies export either has byte-identical declaration text, or (where the
//   copies have different signatures or internals) gives the same results on a shared case table.
// A new export that appears in both copies without being covered here fails the last test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const SOURCE_ROOT = path.resolve(import.meta.dirname, '..', '..');
const PACKAGE_PATH = path.join(SOURCE_ROOT, 'scripts', 'lib', 'compat.mjs');
const VAULT_PATH = path.join(SOURCE_ROOT, 'release', 'payload', '.brain', 'runtime', 'doctor', 'compat.mjs');
const BEGIN = '// firstbrain:compat-shared:begin';
const END = '// firstbrain:compat-shared:end';

const packageText = fs.readFileSync(PACKAGE_PATH, 'utf8');
const vaultText = fs.readFileSync(VAULT_PATH, 'utf8');
const packageCompat = await import(pathToFileURL(PACKAGE_PATH).href);
const vaultCompat = await import(pathToFileURL(VAULT_PATH).href);

function sharedBlock(text, name) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  assert.ok(start >= 0 && end > start, `${name} has no firstbrain:compat-shared block`);
  assert.equal(text.indexOf(BEGIN, start + 1), -1, `${name} has more than one shared block`);
  return text.slice(start, end + END.length);
}

/** Top-level declarations (`[export] function|const|class name`) and their full text. */
function declarations(text) {
  const lines = text.split(/\r?\n/u);
  const map = new Map();
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(?:export )?(?:async )?(?:function\*? |const |class |let )([A-Za-z0-9_$]+)/u.exec(lines[index]);
    if (!match) continue;
    let end = index;
    if (/\{\s*$/u.test(lines[index]) || !/;\s*$|\}\s*$/u.test(lines[index])) {
      while (end < lines.length && !/^(?:\}|\};|\]\);|\}\);|\];|\);)\s*$/u.test(lines[end])) end += 1;
    }
    map.set(match[1], lines.slice(index, end + 1).join('\n'));
    index = end;
  }
  return map;
}

function exportedNamesIn(text) {
  return new Set([...text.matchAll(/^export (?:async )?(?:function\*? |const |class |let )([A-Za-z0-9_$]+)/gmu)].map((match) => match[1]));
}

const blockText = sharedBlock(packageText, 'scripts/lib/compat.mjs');
const blockNames = exportedNamesIn(blockText);

// Shared exports outside the block whose declaration text must be identical.
const IDENTICAL_TEXT = ['dotnetUtcNow', 'killTree', 'localDateText', 'sha256Bytes', 'sha256Text', 'strictPropertyError'];

function outcome(fn) {
  try {
    const value = fn();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, message: error?.message ?? String(error) };
  }
}

function describe(input) {
  return JSON.stringify(input, (key, value) => (value === undefined ? '<undefined>' : value));
}

/**
 * Both copies give the same outcome for every case. `known` pins the documented divergences:
 * `[input, packageOutcome, vaultOutcome]`, where an outcome is `{ ok, value }`, `{ ok: false, message }`,
 * or a predicate; a change on either side fails the test, so a divergence cannot grow silently.
 */
function sameOutcome(name, call, cases, known = []) {
  for (const input of cases) {
    const expected = outcome(() => call(packageCompat, input));
    const actual = outcome(() => call(vaultCompat, input));
    assert.deepEqual(actual, expected, `${name} differs for ${describe(input)}`);
  }
  for (const [input, packageExpected, vaultExpected] of known) {
    for (const [label, module, expected] of [['package', packageCompat, packageExpected], ['vault', vaultCompat, vaultExpected]]) {
      const actual = outcome(() => call(module, input));
      if (typeof expected === 'function') assert.ok(expected(actual), `${name} (${label}) changed its pinned outcome for ${describe(input)}: ${describe(actual)}`);
      else assert.deepEqual(actual, expected, `${name} (${label}) changed its pinned outcome for ${describe(input)}`);
    }
  }
}

const throws = (result) => result.ok === false && typeof result.message === 'string' && result.message.length > 0;

const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'firstbrain-compat-sync-')));
test.after(() => { fs.rmSync(tempRoot, { recursive: true, force: true }); });

// Behaviour tables for the shared exports whose copies differ in signature or internals.
const BEHAVIOUR = {
  psGet: () => sameOutcome('psGet', (m, [object, name]) => m.psGet(object, name), [
    [{ Mixed: 1 }, 'mixed'], [{ a: { b: 2 } }, 'A'], [{ a: 1 }, 'missing'], [null, 'a'], [undefined, 'a'], [{ a: null }, 'a'],
  ]),
  psHas: () => sameOutcome('psHas', (m, [object, name]) => m.psHas(object, name), [
    [{ Mixed: 1 }, 'mixed'], [{ a: 1 }, 'b'], [{ a: null }, 'A'], [null, 'a'],
  ]),
  psProperty: () => sameOutcome('psProperty', (m, [object, name]) => m.psProperty(object, name), [
    [{ Mixed: 1 }, 'mixed'], [{ a: 1 }, 'b'], [{ a: null }, 'A'],
  ]),
  psEq: () => sameOutcome('psEq', (m, [left, right]) => m.psEq(left, right), comparisonCases()),
  psNe: () => sameOutcome('psNe', (m, [left, right]) => m.psNe(left, right), comparisonCases()),
  psCeq: () => sameOutcome('psCeq', (m, [left, right]) => m.psCeq(left, right), comparisonCases()),
  psCne: () => sameOutcome('psCne', (m, [left, right]) => m.psCne(left, right), comparisonCases()),
  psContains: () => sameOutcome('psContains', (m, [collection, value]) => m.psContains(collection, value), [
    [['A', 'b'], 'a'], [['A', 'b'], 'c'], [[1, 2], '2'], [[], 'a'], [['true'], true],
  ]),
  // Documented divergence: the package copy accepts invariant thousands separators in integer text
  // ('1,000'), as the 0.4.x installer and updater did; the doctor never reads such values.
  psInt: () => sameOutcome('psInt', (m, value) => m.psInt(value), castCases(), [
    ['1,000', { ok: true, value: 1000 }, { ok: false, message: 'Cannot convert value "1,000" to type "System.Int32". Error: "Input string was not in a correct format."' }],
  ]),
  // Documented divergence: Int64 text beyond 2^53 is parsed exactly by the package copy (then rounded
  // to a double) and refused as out of range by the vault copy (no doctor value is that large).
  psLong: () => sameOutcome('psLong', (m, value) => m.psLong(value), castCases(), [
    ['9007199254740993', { ok: true, value: 9007199254740992 }, { ok: false, message: 'Cannot convert value "9007199254740993" to type "System.Int64". Error: "Value was either too large or too small for an Int64."' }],
    ['1,000', { ok: true, value: 1000 }, { ok: false, message: 'Cannot convert value "1,000" to type "System.Int64". Error: "Input string was not in a correct format."' }],
  ]),
  psDouble: () => sameOutcome('psDouble', (m, value) => m.psDouble(value), [null, true, false, 0, 2.5, '7', ' 8 ', '1e3', '-0.5', '']),
  // Documented divergence: an integral double beyond 1e15 prints all digits in the package copy (a JSON
  // integer token beyond Int64 was a Decimal) and in .NET "R" form in the vault copy.
  psString: () => sameOutcome('psString', (m, value) => m.psString(value), [null, undefined, true, false, 0, 1.5, -3, 123456789, 'x', ''], [
    [1e21, { ok: true, value: '1000000000000000000000' }, { ok: true, value: '1E+21' }],
  ]),
  psTruthy: () => sameOutcome('psTruthy', (m, value) => m.psTruthy(value), [null, undefined, '', 'x', 'False', 0, 1, true, false, [], [0], [0, 0], {}, ['']]),
  // Syntax errors: both copies throw; only the caller's 'Invalid JSON in <path>: ' prefix is a contract.
  psParseJson: () => sameOutcome('psParseJson', (m, text) => m.psParseJson(text), [
    '{"a":1}', '\ufeff{"a":[1,2,{"b":null}]}', '{"a":1,"A":2}', '[1,2]', '"text"',
    '',
  ], [['{"a":', throws, throws]]),
  readTextLenient: () => sameOutcome('readTextLenient', (m, bytes) => m.readTextLenient(Buffer.from(bytes)), [
    [0x61, 0x62], [0xef, 0xbb, 0xbf, 0x61], [0xff, 0xfe, 0x61, 0x00], [0xfe, 0xff, 0x00, 0x61], [0x61, 0xff, 0x62], [],
  ]),
  sha256File: () => {
    const file = path.join(tempRoot, 'hash.txt');
    fs.writeFileSync(file, 'firstbrain\n');
    sameOutcome('sha256File', (m, target) => m.sha256File(target), [file, path.join(tempRoot, 'missing.txt')].map((item) => item));
  },
  assertNoReparseAncestors: () => {
    const plain = path.join(tempRoot, 'plain', 'child');
    fs.mkdirSync(plain, { recursive: true });
    const cases = [[plain, 'Reparse: '], [path.join(plain, 'missing', 'deeper'), 'Reparse: ']];
    const link = path.join(tempRoot, 'link');
    try {
      fs.symlinkSync(plain, link, process.platform === 'win32' ? 'junction' : 'dir');
      cases.push([path.join(link, 'below'), 'Reparse: ']);
    } catch { /* links unavailable: the plain cases still run */ }
    sameOutcome('assertNoReparseAncestors', (m, [target, prefix]) => m.assertNoReparseAncestors(target, prefix), cases);
  },
  resolveExecutable: () => {
    const name = path.basename(process.execPath);
    sameOutcome('resolveExecutable', (m, names) => {
      const found = m.resolveExecutable(names);
      return found === null ? null : found.toLowerCase();
    }, [[name], ['firstbrain-no-such-program.exe']]);
  },
  runGit: () => {
    fs.mkdirSync(path.join(tempRoot, 'git'), { recursive: true });
    sameOutcome('runGit', (m, args) => {
      const result = m.runGit(path.join(tempRoot, 'git'), args, [0, 128, 129]);
      return { exitCode: result.exitCode, output: result.output };
    }, [['--version'], ['rev-parse', '--is-inside-work-tree']]);
  },
  // The vault copy is asynchronous (it streams with an output limit and kills the tree on timeout);
  // the package copy is synchronous. Their results agree.
  runProcess: async () => {
    for (const args of [['-e', "process.stdout.write('out\\n'); process.stderr.write('err\\n')"], ['-e', 'process.exit(3)']]) {
      const shape = (result) => ({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr });
      const expected = shape(packageCompat.runProcess(process.execPath, args, { cwd: tempRoot }));
      const actual = shape(await vaultCompat.runProcess(process.execPath, args, { cwd: tempRoot }));
      assert.deepEqual(actual, expected, `runProcess differs for ${describe(args)}`);
    }
  },
};

function comparisonCases() {
  return [
    ['true', true], ['Healthy', 'healthy'], ['a', 'A'], [1, '1'], [1, '1.0'], [1, 'x'], [null, null], [null, 0], [0, null],
    [true, 'x'], [false, ''], [true, 1], [2.5, '2.5'], ['', null], ['\u0130', 'i'], ['\u0131', 'I'], ['\u00df', 'SS'],
  ];
}

function castCases() {
  return [null, undefined, true, false, 0, 2.5, 3.5, -2.5, '7', ' 8 ', '0x1F', '1e3', 'x', '', 2147483648];
}

test('the firstbrain:compat-shared block is byte-identical in both copies', () => {
  assert.equal(sharedBlock(vaultText, 'doctor/compat.mjs'), blockText);
  assert.ok(blockNames.has('toLowerInvariant') && blockNames.has('canonicalPath') && blockNames.has('isPathInside'));
});

test('shared exports outside the block have identical declaration text where listed', () => {
  const packageDeclarations = declarations(packageText);
  const vaultDeclarations = declarations(vaultText);
  for (const name of IDENTICAL_TEXT) {
    assert.ok(packageDeclarations.has(name) && vaultDeclarations.has(name), `${name} is not declared in both copies`);
    assert.equal(vaultDeclarations.get(name), packageDeclarations.get(name), `${name} declaration text drifted`);
  }
});

for (const [name, check] of Object.entries(BEHAVIOUR)) {
  test(`shared export ${name} behaves the same in both copies`, async () => { await check(); });
}

test('shared casing and path helpers agree on sample inputs (sanity check of the block)', () => {
  sameOutcome('toLowerInvariant', (m, value) => m.toLowerInvariant(value), ['ABC', 'İI', 'ΣΑΣ', 'Ǆ', '𐐀']);
  sameOutcome('toUpperInvariant', (m, value) => m.toUpperInvariant(value), ['abc', 'ıi', 'ß', 'ǆ']);
  sameOutcome('isPathInside', (m, [parent, child]) => m.isPathInside(parent, child), [
    [tempRoot, path.join(tempRoot, 'a')], [path.join(tempRoot, 'a'), path.join(tempRoot, 'ab')], [tempRoot, tempRoot],
  ]);
  sameOutcome('canonicalPath', (m, value) => m.canonicalPath(value), [`${tempRoot}${path.sep}`, path.join(tempRoot, 'x', '..', 'y')]);
});

test('every export the two copies share is covered by this test', () => {
  const shared = Object.keys(packageCompat).filter((name) => Object.hasOwn(vaultCompat, name));
  const uncovered = shared.filter((name) => !blockNames.has(name) && !IDENTICAL_TEXT.includes(name) && !Object.hasOwn(BEHAVIOUR, name));
  assert.deepEqual(uncovered, [], 'add each new shared export to the shared block, IDENTICAL_TEXT, or BEHAVIOUR');
});

test('killTree from both copies stops a child process', async () => {
  for (const module of [packageCompat, vaultCompat]) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    await new Promise((resolve) => { child.once('spawn', resolve); });
    const exited = new Promise((resolve) => { child.once('exit', resolve); });
    module.killTree(child.pid);
    await exited;
    assert.notEqual(child.exitCode === 0 && child.signalCode === null, true);
  }
});
