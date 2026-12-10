// Unit tests for scripts/lib/compat.mjs. Expected values were probed with Windows PowerShell 5.1
// (Set-StrictMode -Version 2.0) and .NET Framework 4.8, so these tests pin Windows behaviour on
// every operating system.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  JsonNumber,
  assertNoReparseAncestors,
  canonicalPath,
  compactUtcStamp,
  createDirectoryExclusive,
  decodeUtf8Strict,
  dotnetUtcNow,
  exists,
  formatNetDouble,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isPathInside,
  isReparsePoint,
  localDateText,
  netGetFullPath,
  netTrim,
  ordinalIgnoreCaseEquals,
  parseJsonText,
  psArray,
  psContains,
  psDouble,
  psEq,
  psGet,
  psHas,
  psInt,
  psKeys,
  psLong,
  psMandatoryString,
  psNe,
  psParseJson,
  psProperty,
  psSet,
  psString,
  psTruthy,
  readTextLenient,
  resolveExecutable,
  runCommandLines,
  runGit,
  sha256Bytes,
  sha256File,
  sha256Text,
  splitOutputLines,
  toLowerInvariant,
  toUpperInvariant,
  writeFileAtomic,
} from '../../scripts/lib/compat.mjs';

const temporaryRoots = [];
test.after(() => {
  for (const root of temporaryRoots) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryDirectory(prefix = 'kb-compat-') {
  // Real path: on macOS the temporary folder sits below the /var symbolic link.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporaryRoots.push(root);
  return root;
}

const errorMessage = (callback) => {
  try { callback(); } catch (error) { return error.message; }
  return null;
};

test('[int] and [long] casts follow Windows PowerShell 5.1', () => {
  const cases = [
    ['5', 5], [' 5 ', 5], ['5.5', 6], ['4.5', 4], [5.5, 6], [2.5, 2], ['0x10', 16], ['1e3', 1000], ['', 0], [true, 1], [null, 0],
    ['+5', 5], ['1,000', 1000], ['0xFFFFFFFF', -1], ['.5', 0], ['5.', 5], ['\t5\n', 5], ['-2147483648.5', -2147483648],
  ];
  for (const [input, expected] of cases) assert.equal(psInt(input), expected, `[int]${JSON.stringify(input)}`);
  const format = (value) => `Cannot convert value "${value}" to type "System.Int32". Error: "Input string was not in a correct format."`;
  assert.equal(errorMessage(() => psInt('abc')), format('abc'));
  assert.equal(errorMessage(() => psInt('5kb')), format('5kb'));
  assert.equal(errorMessage(() => psInt('-0x10')), format('-0x10'));
  assert.equal(errorMessage(() => psInt('1e')), format('1e'));
  assert.equal(errorMessage(() => psInt('2147483647.5')), format('2147483647.5'));
  assert.equal(errorMessage(() => psInt(' ')), 'Cannot convert value " " to type "System.Int32". Error: "Index was outside the bounds of the array."');
  assert.equal(errorMessage(() => psInt(3e9)), 'Cannot convert value "3000000000" to type "System.Int32". Error: "Value was either too large or too small for an Int32."');
  assert.equal(errorMessage(() => psInt('3000000000')), 'Cannot convert value "3000000000" to type "System.Int32". Error: "Value was either too large or too small for an Int32."');
  assert.equal(errorMessage(() => psInt(2147483647.5)), 'Cannot convert value "2147483647.5" to type "System.Int32". Error: "Value was either too large or too small for an Int32."');
  assert.equal(errorMessage(() => psInt(1e300)), 'Cannot convert value "1E+300" to type "System.Int32". Error: "Value was either too large or too small for an Int32."');
  assert.equal(errorMessage(() => psInt([1])), 'Cannot convert the "System.Object[]" value of type "System.Object[]" to type "System.Int32".');
  assert.equal(errorMessage(() => psInt({ a: 1 })), 'Cannot convert the "@{a=1}" value of type "System.Management.Automation.PSCustomObject" to type "System.Int32".');
  assert.equal(psLong(12.5), 12);
  assert.equal(psLong('9223372036854775807'), 9223372036854775807);
  assert.equal(errorMessage(() => psLong('abc')), 'Cannot convert value "abc" to type "System.Int64". Error: "Input string was not in a correct format."');
  assert.equal(errorMessage(() => psLong('9223372036854775808')), 'Cannot convert value "9223372036854775808" to type "System.Int64". Error: "Value was either too large or too small for an Int64."');
  // Hexadecimal text is parsed as the unsigned type first (probed wording).
  assert.equal(errorMessage(() => psInt('0x100000000')), 'Cannot convert value "0x100000000" to type "System.Int32". Error: "Value was either too large or too small for a UInt32."');
  assert.equal(errorMessage(() => psLong('0x1FFFFFFFFFFFFFFFF')), 'Cannot convert value "0x1FFFFFFFFFFFFFFFF" to type "System.Int64". Error: "Value was either too large or too small for a UInt64."');
  assert.equal(psDouble('1.5'), 1.5);
  assert.equal(errorMessage(() => psDouble('abc')), 'Cannot convert value "abc" to type "System.Double". Error: "Input string was not in a correct format."');
});

test('-eq and -ne coerce by the left-hand type and ignore case', () => {
  const cases = [
    ['1', 1, true], [1, '1', true], [1, '1.0', true], [2, '1.5', false], [1, 'abc', false], [1, true, true], [2, true, false],
    [true, 2, true], [true, 'false', true], [true, '', false], [false, 0, true], [false, '0', false], ['true', true, true],
    ['', null, false], [null, '', false], [null, null, true], [1.5, '1.5', true], [1, null, false], [0, null, false], ['x', 1, false],
    // Numbers are taken as JSON values: 1e21 read from a JSON integer is a Decimal printed with digits.
    ['1.0', 1, false], ['1', 1.0, true], ['0.1', 0.1, true], ['1E+21', 1e21, false], ['1000000000000000000000', 1e21, true], ['abc', 'ABC', true], ['i', 'I', true],
    ['\u0131', 'I', false], ['\u0130', 'i', false], ['Healthy', 'healthy', true],
  ];
  for (const [left, right, expected] of cases) {
    assert.equal(psEq(left, right), expected, `${JSON.stringify(left)} -eq ${JSON.stringify(right)}`);
    assert.equal(psNe(left, right), !expected, `${JSON.stringify(left)} -ne ${JSON.stringify(right)}`);
  }
  // Array left-hand sides filter; the condition is the truthiness of the filtered array.
  assert.equal(psNe([1, 2], 1), true);
  assert.equal(psEq([0], 0), false);
  assert.equal(psEq([0, 0], 0), true);
  assert.equal(psContains(['Applying', 'RollbackFailed'], 'applying'), true);
  assert.equal(psContains(['a'], 'b'), false);
});

test('[string] casts, truthiness, and arrays', () => {
  assert.equal(psString(['a', 'b', 1]), 'a b 1');
  assert.equal(psString({ a: 1, b: 'x' }), '@{a=1; b=x}');
  assert.equal(psString({ a: [1, 2], b: { c: 1 } }), '@{a=System.Object[]; b=}');
  // JSON numbers: integers and fractions are .NET Int64/Decimal values printed with their digits.
  assert.equal(psString(1.5e-7), '0.00000015');
  assert.equal(psString(1e21), '1000000000000000000000');
  assert.equal(psString(0.30000000000000004), '0.30000000000000004');
  assert.equal(psString(1e300), '1E+300');
  assert.equal(psString(1e-30), '1E-30');
  assert.equal(psString(true), 'True');
  assert.equal(psString(null), '');
  assert.equal(psString(-0), '0');
  assert.equal(psString(9007199254740991), '9007199254740991');
  assert.equal(psTruthy([]), false);
  assert.equal(psTruthy(['']), false);
  assert.equal(psTruthy(['', '']), true);
  assert.equal(psTruthy('false'), true);
  assert.deepEqual(psArray(null), [null]);
  assert.deepEqual(psArray(undefined), []);
  assert.deepEqual(psArray('x'), ['x']);
});

test('.NET double formatting (G15 and R)', () => {
  const cases = [
    [0.1, '0.1', '0.1'], [1.5e-7, '1.5E-07', '1.5E-07'], [1e21, '1E+21', '1E+21'], [1e15, '1E+15', '1E+15'],
    [123456789012345.6, '123456789012345.59', '123456789012346'], [1e16, '1E+16', '1E+16'],
    [0.30000000000000004, '0.30000000000000004', '0.3'], [1.7976931348623157e308, '1.7976931348623157E+308', '1.79769313486232E+308'],
    [5e-324, '4.94065645841247E-324', '4.94065645841247E-324'], [1234567.0000001, '1234567.0000001', '1234567.0000001'],
    [1e20, '1E+20', '1E+20'], [0.000001, '1E-06', '1E-06'], [0.0001, '0.0001', '0.0001'], [1e-5, '1E-05', '1E-05'],
    [2.5e-5, '2.5E-05', '2.5E-05'], [123456789.123456789, '123456789.12345679', '123456789.123457'], [-1.5e-10, '-1.5E-10', '-1.5E-10'],
    [1e14, '100000000000000', '100000000000000'], [999999999999999.9, '999999999999999.88', '1E+15'],
    [0.1234567890123456789, '0.12345678901234568', '0.123456789012346'],
  ];
  for (const [value, roundTrip, general] of cases) {
    assert.equal(formatNetDouble(value, 'R'), roundTrip, `R ${value}`);
    assert.equal(formatNetDouble(value), general, `G15 ${value}`);
  }
});

test('StrictMode property access', () => {
  const value = psParseJson('{"a":1,"s":"x","arr":[1,2],"n":null}');
  const missing = (name) => `The property '${name}' cannot be found on this object. Verify that the property exists.`;
  assert.equal(errorMessage(() => psGet(value, 'zz')), missing('zz'));
  assert.equal(errorMessage(() => psGet(psGet(value, 'n'), 'x')), missing('x'));
  assert.equal(errorMessage(() => psGet(psGet(value, 's'), 'x')), missing('x'));
  assert.equal(errorMessage(() => psGet(psGet(value, 'arr'), 'x')), missing('x'));
  assert.equal(errorMessage(() => psGet(psGet(value, 'a'), 'x')), missing('x'));
  assert.equal(psGet(psGet(value, 's'), 'length'), 1);
  assert.equal(psGet(value, 'A'), 1);
  assert.deepEqual(psGet(psParseJson('[{"x":1},{"x":2}]'), 'x'), [1, 2]);
  assert.equal(errorMessage(() => psGet(psParseJson('[{"x":1},{"y":2}]'), 'x')), missing('x'));
  assert.deepEqual(psProperty(value, 'A'), { name: 'a', value: 1 });
  assert.equal(psHas(value, 'ARR'), true);
  assert.equal(psHas('text', 'harnesses'), false);
  assert.deepEqual(psKeys(value), ['a', 's', 'arr', 'n']);
  psSet(value, 'S', 'y');
  assert.equal(value.s, 'y');
  assert.equal(errorMessage(() => psSet(value, 'none', 1)), "The property 'none' cannot be found on this object. Verify that the property exists and can be set.");
  assert.equal(errorMessage(() => psMandatoryString('', 'RelativePath')), "Cannot bind argument to parameter 'RelativePath' because it is an empty string.");
  assert.equal(errorMessage(() => psMandatoryString(null, 'RelativePath')), "Cannot bind argument to parameter 'RelativePath' because it is an empty string.");
  assert.equal(psMandatoryString(' ', 'RelativePath'), ' ');
});

test('ConvertFrom-Json rules', () => {
  assert.equal(psParseJson(''), null);
  assert.equal(psParseJson('  \n'), null);
  assert.deepEqual(psParseJson('\ufeff{"a":[5]}'), { a: [5] });
  assert.deepEqual(psParseJson('{"a":1,"a":2}'), { a: 2 });
  assert.equal(errorMessage(() => psParseJson('{"a":1,"A":2}')), "Cannot convert the JSON string because a dictionary that was converted from the string contains the duplicated keys 'a' and 'A'.");
  assert.match(errorMessage(() => psParseJson('{"a":1,}')), /Invalid/u);
  assert.match(errorMessage(() => psParseJson('{"a":1e400}')), /Invalid JSON primitive: 1e400\./u);
  assert.match(errorMessage(() => psParseJson(`${'['.repeat(101)}${']'.repeat(101)}`)), /^RecursionLimit exceeded\./u);
  const proto = psParseJson('{"__proto__":{"x":1}}');
  assert.deepEqual(Object.keys(proto), ['__proto__']);
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  const ordered = parseJsonText('{"b":1,"2":2,"1":1.10}', { ordered: true });
  assert.deepEqual([...ordered.keys()], ['b', '2', '1']);
  assert.ok(ordered.get('1') instanceof JsonNumber);
  assert.equal(ordered.get('1').raw, '1.10');
});

test('.NET invariant casing and OrdinalIgnoreCase', () => {
  assert.equal(toLowerInvariant('\u0130'), '\u0130');
  assert.equal(toLowerInvariant('ABC\u00c7\u011e\u015e\u00d6\u00dc'), 'abc\u00e7\u011f\u015f\u00f6\u00fc');
  assert.equal(toLowerInvariant('I'), 'i');
  assert.equal(toLowerInvariant('\u212a'), '\u212a');
  assert.equal(toLowerInvariant('\u2126'), '\u2126');
  assert.equal(toLowerInvariant('\u1c90'), '\u1c90');
  assert.equal(toLowerInvariant('\u{10400}'), '\u{10428}');
  assert.equal(toLowerInvariant('\u01c5'), '\u01c5');
  assert.equal(toLowerInvariant('\u03a3\u03a3'), '\u03c3\u03c3');
  assert.equal(toUpperInvariant('\u0131'), '\u0131');
  assert.equal(toUpperInvariant('\u017f'), '\u017f');
  assert.equal(toUpperInvariant('\u00b5'), '\u00b5');
  assert.equal(toUpperInvariant('\u00df'), '\u00df');
  assert.equal(toUpperInvariant('\u0250'), '\u2c6f');
  assert.equal(toUpperInvariant('\ua794'), '\ua794');
  assert.equal(toUpperInvariant('\u1f80'), '\u1f88');
  assert.equal(toLowerInvariant('\ud800x'), '\ud800x');
  assert.equal(ordinalIgnoreCaseEquals('\u00e7', '\u00c7'), true);
  assert.equal(ordinalIgnoreCaseEquals('\u0131', 'I'), false);
  assert.equal(ordinalIgnoreCaseEquals('\u0130', 'i'), false);
  assert.equal(ordinalIgnoreCaseEquals('\u212a', 'k'), false);
  assert.equal(ordinalIgnoreCaseEquals('\u{10400}', '\u{10428}'), false);
});

test('.NET whitespace', () => {
  assert.equal(netTrim('\ufeffx\u0085'), '\ufeffx');
  assert.equal(netTrim(' \t\u3000x\u00a0'), 'x');
  assert.equal(isNullOrWhiteSpace('\u2028'), true);
  assert.equal(isNullOrWhiteSpace('\ufeff'), false);
  assert.equal(isNullOrWhiteSpace(undefined), true);
});

test('time formats', () => {
  const date = new Date('2026-12-09T18:27:31.446Z');
  assert.equal(dotnetUtcNow(date), '2026-12-09T18:27:31.4460000Z');
  assert.equal(compactUtcStamp(date), '20261209T182731446Z');
  assert.match(dotnetUtcNow(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/u);
  assert.match(localDateText(), /^\d{4}-\d\d-\d\d$/u);
});

test('text decoding and hashing', () => {
  assert.equal(readTextLenient(Buffer.from([0xef, 0xbb, 0xbf, 0x61])), 'a');
  assert.equal(readTextLenient(Buffer.from([0xff, 0xfe, 0x61, 0x00])), 'a');
  assert.equal(readTextLenient(Buffer.from([0xfe, 0xff, 0x00, 0x61])), 'a');
  assert.equal(readTextLenient(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00])), 'a');
  assert.equal(readTextLenient(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61])), 'a');
  assert.equal(readTextLenient(Buffer.from([0x61, 0xff])), 'a\ufffd');
  assert.equal(decodeUtf8Strict(Buffer.from([0xef, 0xbb, 0xbf, 0x61])), '\ufeffa');
  assert.equal(decodeUtf8Strict(Buffer.from([0xef, 0xbb, 0xbf, 0x61]), { stripBom: true }), 'a');
  assert.throws(() => decodeUtf8Strict(Buffer.from([0xed, 0xa0, 0x80])));
  assert.equal(sha256Text(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Bytes(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const directory = temporaryDirectory();
  const file = path.join(directory, 'a.txt');
  fs.writeFileSync(file, 'abc');
  assert.equal(sha256File(file), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('canonical paths and containment', () => {
  const root = path.parse(process.cwd()).root;
  assert.equal(canonicalPath(root), root);
  const directory = temporaryDirectory();
  assert.equal(canonicalPath(`${directory}${path.sep}${path.sep}`), directory);
  assert.equal(canonicalPath(path.join(directory, 'a', '..', 'b')), path.join(directory, 'b'));
  assert.equal(isPathInside(directory, path.join(directory, 'x', 'y')), true);
  assert.equal(isPathInside(directory, directory), true);
  assert.equal(isPathInside(path.join(directory, 'ab'), path.join(directory, 'abc')), false);
  // OrdinalIgnoreCase on every operating system, like the PowerShell original.
  assert.equal(isPathInside(directory.toUpperCase(), path.join(directory.toLowerCase(), 'x')), true);
  if (process.platform === 'win32') {
    assert.equal(canonicalPath('C:/a//b/'), 'C:\\a\\b');
    assert.equal(canonicalPath('C:\\'), 'C:\\');
    assert.equal(canonicalPath('\\\\server\\share\\'), '\\\\server\\share');
    assert.equal(canonicalPath('\\\\server\\share\\a\\'), '\\\\server\\share\\a');
  }
});

const isWindows = process.platform === 'win32';
const TOO_LONG = 'Exception calling "GetFullPath" with "1" argument(s): "The specified path, file name, or both are too long. The fully qualified file name must be less than 260 characters, and the directory name must be less than 248 characters."';

/** The 8.3 form of an existing path, or null when the volume does not generate short names. */
function shortPathOf(target) {
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"for %I in ("${target}") do @echo %~sI"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
  const text = result.status === 0 ? result.stdout.trim() : '';
  return text.includes('~') && fs.existsSync(text) ? text : null;
}

test('GetFullPath: long paths, segment trimming, and Unicode whitespace (Windows)', { skip: !isWindows }, () => {
  // Probed with Windows PowerShell 5.1 (.NET 4.8, long paths enabled, legacy path handling off).
  const directory = temporaryDirectory();
  const long = `${directory}\\${Array(40).fill('abcdefgh').join('\\')}`;
  assert.ok(long.length > 300);
  assert.equal(canonicalPath(long), long);
  assert.equal(canonicalPath(`${long}\\`), long);
  assert.equal(isPathInside(directory, long), true);
  fs.mkdirSync(long, { recursive: true });
  assert.equal(isDirectory(long), true);
  assert.equal(canonicalPath(`C:\\x\\${'a'.repeat(255)}`), `C:\\x\\${'a'.repeat(255)}`);
  assert.equal(errorMessage(() => canonicalPath(`C:\\x\\${'a'.repeat(256)}`)), TOO_LONG);
  assert.equal(errorMessage(() => canonicalPath(`C:\\x\\${'a'.repeat(256)}\\b`)), TOO_LONG);
  assert.equal(canonicalPath(`C:\\x\\${'a'.repeat(256)}\\..\\b`), 'C:\\x\\b');
  assert.equal(canonicalPath(`C:\\x\\${'a'.repeat(255)}...`), `C:\\x\\${'a'.repeat(255)}`);
  assert.equal(netGetFullPath(`C:${'\\.'.repeat(16380)}\\x\\b`), 'C:\\x\\b');
  assert.equal(errorMessage(() => netGetFullPath(`C:${'\\.'.repeat(16381)}\\x\\b`)), TOO_LONG);
  assert.equal(netGetFullPath(` C:${'\\.'.repeat(16380)}\\x\\b`), 'C:\\x\\b');
  const atLimit = `C:\\${'a'.repeat(200)}`.padEnd(32766, '\\b');
  const limitPath = atLimit.endsWith('\\') ? `${atLimit.slice(0, -1)}c` : atLimit;
  assert.equal(netGetFullPath(limitPath).length, 32766);
  assert.equal(errorMessage(() => netGetFullPath(`${limitPath}c`)), TOO_LONG);
  const cases = [
    ['C:\\x\\b.\\', 'C:\\x\\b\\'], ['C:\\x\\b..\\', 'C:\\x\\b..\\'], ['C:\\x\\b. \\', 'C:\\x\\b. \\'], ['C:\\x\\b \\', 'C:\\x\\b \\'],
    ['C:\\x\\b  .\\', 'C:\\x\\b  \\'], ['C:\\x\\b.\\c', 'C:\\x\\b\\c'], ['C:\\x\\b..\\c', 'C:\\x\\b..\\c'], ['C:\\x\\b .\\c', 'C:\\x\\b \\c'],
    ['C:\\x\\b. .', 'C:\\x\\b'], ['C:\\x\\...', 'C:\\x\\'], ['C:\\x\\...\\c', 'C:\\x\\...\\c'], ['C:\\x\\   \\', 'C:\\x\\   \\'], ['C:\\x\\b\\ ', 'C:\\x\\b\\'],
    ['C:\\x\\b\u00a0', 'C:\\x\\b'], ['C:\\x\\b\u0085', 'C:\\x\\b'], ['C:\\x\\b\u00a0 ', 'C:\\x\\b'], ['C:\\x\\b \u00a0', 'C:\\x\\b'],
    ['C:\\x\\b\u00a0.', 'C:\\x\\b'], ['C:\\x\\b.\u00a0', 'C:\\x\\b.'], ['C:\\x\\b. \u00a0', 'C:\\x\\b.'], ['C:\\x\\b\u00a0.\u00a0', 'C:\\x\\b\u00a0.'],
    ['C:\\x\\b\u00a0\\c', 'C:\\x\\b\u00a0\\c'], ['C:\\x\\b\u00a0\\', 'C:\\x\\b\u00a0\\'], ['C:\\x\\b\\\u00a0', 'C:\\x\\b\\'], ['C:\\\u00a0', 'C:\\'],
    ['C:\\x\\b\u2000', 'C:\\x\\b\u2000'], ['C:\\x\\b\u3000', 'C:\\x\\b\u3000'], ['C:\\x\\b\u1680', 'C:\\x\\b\u1680'], ['C:\\x\\b\ufeff', 'C:\\x\\b\ufeff'],
    ['C:\\x\\b\t', 'C:\\x\\b'], ['C:\\x\\b\t.', 'C:\\x\\b'], ['C:\\x\\b\n', 'C:\\x\\b'], ['C:\\x\\b<\\..\\c', 'C:\\x\\c'], ['C:\\x\\b*\\..\\c', 'C:\\x\\c'],
    [' C:\\x\\b', 'C:\\x\\b'], ['  \\\\server\\share\\x', '\\\\server\\share\\x'],
  ];
  for (const [input, expected] of cases) assert.equal(netGetFullPath(input), expected, JSON.stringify(input));
  const illegal = 'Exception calling "GetFullPath" with "1" argument(s): "Illegal characters in path."';
  const format = 'Exception calling "GetFullPath" with "1" argument(s): "The given path\'s format is not supported."';
  for (const input of ['C:\\x\\b\tc', 'C:\\x\\b\t\\c', 'C:\\x\\b".', 'C:\\x\\b?', 'C:\\x\\b*']) assert.equal(errorMessage(() => netGetFullPath(input)), illegal, JSON.stringify(input));
  for (const input of ['1:\\x', ':x', ' C:\\x:y', '\u00a0C:\\x']) assert.equal(errorMessage(() => netGetFullPath(input)), format, JSON.stringify(input));
});

test('GetFullPath expands 8.3 short names like .NET Framework (Windows)', { skip: !isWindows }, (t) => {
  const directory = temporaryDirectory();
  const longA = path.join(directory, 'Long Directory Name One');
  const longB = path.join(longA, 'Inner Long Name Two');
  const longC = path.join(longB, 'Existing Child');
  fs.mkdirSync(longC, { recursive: true });
  fs.writeFileSync(path.join(longA, 'Some Long File.txt'), 'x');
  fs.mkdirSync(path.join(directory, 'Junction Target Folder', 'Child Long Folder'), { recursive: true });
  fs.symlinkSync(path.join(directory, 'Junction Target Folder'), path.join(directory, 'Junction Long Name'), 'junction');
  const shortC = shortPathOf(longC);
  if (shortC === null) { t.skip('8.3 short names are disabled on this volume'); return; }
  const shortA = shortPathOf(longA);
  const shortB = shortPathOf(longB);
  const shortFile = shortPathOf(path.join(longA, 'Some Long File.txt'));
  const shortJunctionChild = shortPathOf(path.join(directory, 'Junction Long Name', 'Child Long Folder'));
  const nameOf = (full) => path.basename(full);
  // The whole path exists: every component gets its stored long name and case.
  assert.equal(canonicalPath(shortC), longC);
  assert.equal(canonicalPath(shortB.toUpperCase()), longB);
  assert.equal(canonicalPath(`${shortB}\\`), longB);
  assert.equal(canonicalPath(shortFile), path.join(longA, 'Some Long File.txt'));
  assert.equal(canonicalPath(`${shortB}\\..\\${nameOf(shortB)}\\${nameOf(shortC)}`), longC);
  // A junction keeps its own (long) name; nothing behind it is resolved to the target.
  assert.equal(canonicalPath(shortJunctionChild), path.join(directory, 'Junction Long Name', 'Child Long Folder'));
  // Partial paths: the longest existing prefix is expanded, unless its long form is longer than the
  // whole path, in which case .NET 4.8 expands one component less (probed quirk).
  const tail = (count) => 'q'.repeat(count);
  const prefixLength = longC.length;
  const enough = Math.max(1, prefixLength - shortC.length);
  assert.equal(canonicalPath(`${shortC}\\${tail(enough)}`), `${longC}\\${tail(enough)}`);
  if (enough > 1) assert.equal(canonicalPath(`${shortC}\\${tail(enough - 2)}`), `${longB}\\${nameOf(shortC)}\\${tail(enough - 2)}`);
  assert.equal(canonicalPath(`${shortB}\\missing\\${'z'.repeat(200)}`), `${longB}\\missing\\${'z'.repeat(200)}`);
  assert.equal(canonicalPath(`${shortFile}\\${'q'.repeat(200)}`), `${path.join(longA, 'Some Long File.txt')}\\${'q'.repeat(200)}`);
  assert.equal(canonicalPath(`${shortA}\\NOTEX~1\\${'q'.repeat(200)}`), `${longA}\\NOTEX~1\\${'q'.repeat(200)}`);
  assert.equal(canonicalPath(path.join(directory, 'LONGDI~9')), path.join(directory, 'LONGDI~9'));
  // Containment and the transaction-folder key see the long form.
  assert.equal(isPathInside(longB, `${shortC}\\x`), true);
  assert.equal(isPathInside(shortB, path.join(longC, 'x')), true);
  // A dangling junction in the chain stops the expansion like a missing component.
  fs.mkdirSync(path.join(longA, 'Gone Target Folder'));
  fs.symlinkSync(path.join(longA, 'Gone Target Folder'), path.join(longA, 'Dangling Junction Name'), 'junction');
  const shortDangling = shortPathOf(path.join(longA, 'Dangling Junction Name'));
  fs.rmdirSync(path.join(longA, 'Gone Target Folder'));
  assert.equal(canonicalPath(`${shortDangling}\\${'q'.repeat(200)}`), `${path.join(longA, 'Dangling Junction Name')}\\${'q'.repeat(200)}`);
});

test('dangling junctions and symbolic links exist for Test-Path and the reparse guard', () => {
  const directory = temporaryDirectory();
  const prefix = 'Reparse: ';
  const gone = path.join(directory, 'gone');
  fs.mkdirSync(gone);
  const dead = path.join(directory, 'dead');
  fs.symlinkSync(gone, dead, isWindows ? 'junction' : 'dir');
  fs.rmdirSync(gone);
  assert.equal(exists(dead), true);
  assert.equal(isDirectory(dead), true);
  assert.equal(isFile(dead), false);
  assert.equal(isReparsePoint(dead), true);
  assert.equal(exists(path.join(dead, 'x')), false);
  assert.equal(errorMessage(() => assertNoReparseAncestors(dead, prefix)), `${prefix}${dead}`);
  assert.equal(errorMessage(() => assertNoReparseAncestors(path.join(dead, 'x', 'y'), prefix)), `${prefix}${dead}`);
  // A dangling file symbolic link needs Developer Mode or elevation on Windows.
  const deadFile = path.join(directory, 'dead-file');
  let created = true;
  try { fs.symlinkSync(path.join(directory, 'missing.txt'), deadFile, 'file'); } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error?.code)) throw error;
    created = false;
  }
  if (created) {
    assert.equal(exists(deadFile), true);
    assert.equal(isReparsePoint(deadFile), true);
    assert.equal(errorMessage(() => assertNoReparseAncestors(path.join(deadFile, 'x'), prefix)), `${prefix}${deadFile}`);
  }
});

test('reparse-point ancestors are refused', () => {
  const directory = temporaryDirectory();
  const real = path.join(directory, 'real');
  fs.mkdirSync(path.join(real, 'inner'), { recursive: true });
  const link = path.join(directory, 'link');
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(isReparsePoint(link), true);
  assert.equal(isDirectory(link), true);
  const prefix = 'Reparse: ';
  assert.equal(errorMessage(() => assertNoReparseAncestors(path.join(link, 'inner', 'missing', 'file'), prefix)), `${prefix}${link}`);
  assert.equal(errorMessage(() => assertNoReparseAncestors(path.join(real, 'inner', 'missing'), prefix)), null);
  assert.equal(exists(path.join(directory, 'none')), false);
  assert.equal(isFile(path.join(directory, 'none')), false);
});

test('atomic and exclusive file-system primitives', () => {
  const directory = temporaryDirectory();
  const target = path.join(directory, 'file.json');
  writeFileAtomic(target, Buffer.from('one'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'one');
  writeFileAtomic(target, Buffer.from('two'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'two');
  assert.equal(errorMessage(() => writeFileAtomic(target, Buffer.from('three'), { createOnly: true })), `Create-only destination already exists: ${target}`);
  assert.equal(fs.readFileSync(target, 'utf8'), 'two');
  assert.equal(exists(`${target}.firstbrain-dev-overlay.tmp`), false);
  const created = path.join(directory, 'created.json');
  fs.writeFileSync(`${created}.firstbrain-dev-overlay.tmp`, 'stale');
  writeFileAtomic(created, Buffer.from('new'), { createOnly: true });
  assert.equal(fs.readFileSync(created, 'utf8'), 'new');
  assert.equal(exists(`${created}.firstbrain-dev-overlay.tmp`), false);
  const lock = path.join(directory, 'lock');
  assert.equal(createDirectoryExclusive(lock), true);
  assert.equal(createDirectoryExclusive(lock), false);
});

test('processes: output lines, git errors, executable lookup, scripts', () => {
  assert.deepEqual(splitOutputLines('a\r\nb\rc\n\nd\n'), ['a', 'b', 'c', '', 'd']);
  assert.deepEqual(splitOutputLines(''), []);
  const directory = temporaryDirectory();
  const init = runGit(directory, ['init', '-q']);
  assert.equal(init.exitCode, 0);
  const failure = errorMessage(() => runGit(directory, ['rev-parse', '--verify', 'HEAD']));
  assert.match(failure, /^git rev-parse --verify HEAD failed with exit code 128: /u);
  assert.equal(runGit(directory, ['rev-parse', '--verify', 'HEAD'], [0, 128]).exitCode, 128);
  assert.equal(resolveExecutable('firstbrain-test-missing-executable'), null);
  assert.notEqual(resolveExecutable('git'), null);
  const script = path.join(directory, 'echo.mjs');
  fs.writeFileSync(script, "process.stdout.write(process.argv.slice(2).join('|') + '\\nsecond\\n'); process.stderr.write('err\\n'); process.exit(3);\n");
  assert.deepEqual(runCommandLines(script, ['a', 'b']), { exitCode: 3, lines: ['a|b', 'second', 'err'] });
  if (process.platform === 'win32') {
    const batch = path.join(directory, 'mock kilo.cmd');
    fs.writeFileSync(batch, '@echo off\r\nif "%1"=="--version" (\r\n  echo 7.8.1\r\n  exit /b 0\r\n)\r\nexit /b 4\r\n');
    assert.deepEqual(runCommandLines(batch, ['--version']), { exitCode: 0, lines: ['7.8.1'] });
    assert.equal(runCommandLines(batch, ['models', 'openai']).exitCode, 4);
    assert.equal(errorMessage(() => runCommandLines(batch, ['a&b'])), 'Unsafe command argument: a&b');
  }
});
