// Unit tests for scripts/lib/canonical-json.mjs. Number types and their texts were probed with
// Windows PowerShell 5.1 ConvertFrom-Json and [Convert]::ToString(..., InvariantCulture).

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  JsonNumber,
  convertToPackageCanonicalJson,
  convertToPackageJsonString,
  formatJsonNumberToken,
  formatNetDoubleForJson,
  parseOrderedJson,
} from '../../scripts/lib/canonical-json.mjs';

test('string escaping matches ConvertTo-PackageJsonString', () => {
  assert.equal(convertToPackageJsonString('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(convertToPackageJsonString('\b\f\n\r\t'), '"\\b\\f\\n\\r\\t"');
  assert.equal(convertToPackageJsonString('\u0001\u001f'), '"\\u0001\\u001f"');
  assert.equal(convertToPackageJsonString('/<>&\'\u007fü '), '"/<>&\'\u007fü "');
  assert.equal(convertToPackageJsonString('\ud800'), '"\ud800"');
  assert.equal(Buffer.from(convertToPackageJsonString('\ud800'), 'utf8').toString('hex'), '22efbfbd22');
});

test('number tokens keep the PowerShell ConvertFrom-Json types', () => {
  const cases = [
    ['1', '1'], ['-0', '0'], ['2147483648', '2147483648'], ['9223372036854775807', '9223372036854775807'],
    ['9223372036854775808', '9223372036854775808'], ['79228162514264337593543950335', '79228162514264337593543950335'],
    ['79228162514264337593543950336', '7.9228162514264338E+28'], ['1.10', '1.10'], ['-0.0', '0.0'], ['-12.500', '-12.500'],
    ['0.12345678901234567890123456789', '0.1234567890123456789012345679'], ['12345678901234567890.5', '12345678901234567890.5'],
    ['7922816251426433759354395033.55', '7922816251426433759354395034'], ['1.0000000000000000000000000001', '1.0000000000000000000000000001'],
    ['1e2', '100'], ['1.5e-7', '1.5E-07'], ['1E+21', '1E+21'], ['1e15', '1E+15'], ['1e14', '100000000000000'], ['2.5E-5', '2.5E-05'],
  ];
  for (const [raw, expected] of cases) assert.equal(formatJsonNumberToken(raw), expected, raw);
  assert.equal(formatNetDoubleForJson(NaN), 'null');
  assert.equal(formatNetDoubleForJson(0.30000000000000004), '0.30000000000000004');
  assert.equal(formatNetDoubleForJson(-0), '0');
  assert.equal(formatNetDoubleForJson(123456789012345.6), '123456789012345.59');
});

test('Decimal tokens round like .NET Framework Number.NumberToDecimal', () => {
  // Probed with Windows PowerShell 5.1: ConvertFrom-Json then [Convert]::ToString(InvariantCulture).
  const fraction28 = '0.1234567890123456789012345678';
  const cases = [
    // Half to even, with sticky digits after the 5.
    ['0.12345678901234567890123456785', '0.1234567890123456789012345678'],
    ['0.12345678901234567890123456775', '0.1234567890123456789012345678'],
    ['0.123456789012345678901234567850001', '0.1234567890123456789012345679'],
    ['0.12345678901234567890123456784999', '0.1234567890123456789012345678'],
    ['0.123456789012345678901234567850000', '0.1234567890123456789012345678'],
    ['-0.12345678901234567890123456785', '-0.1234567890123456789012345678'],
    // The "exactly half" test looks at no more than 20 digits after the 5.
    [`${fraction28}5${'0'.repeat(19)}1`, '0.1234567890123456789012345679'],
    [`${fraction28}5${'0'.repeat(20)}1`, '0.1234567890123456789012345678'],
    [`${fraction28}75${'0'.repeat(20)}1`, '0.1234567890123456789012345679'],
    // 96-bit limit: digits stop when the value times ten no longer fits; an overflowing round-up drops a digit.
    ['7922816251426433759354395033.45', '7922816251426433759354395033.4'],
    ['7922816251426433759354395033.5', '7922816251426433759354395033.5'],
    ['7922816251426433759354395033.500001', '7922816251426433759354395033.5'],
    ['7922816251426433759354395033.65', '7922816251426433759354395034'],
    ['79228162514264337593543950334.5', '79228162514264337593543950334'],
    ['79228162514264337593543950335.4', '79228162514264337593543950335'],
    ['79228162514264337593543950335.5', '7.9228162514264338E+28'],
    ['99999999999999999999999999999.5', '1E+29'],
    ['12345678901234567890123456789.01', '12345678901234567890123456789'],
    ['1234567890123456789012345678.95', '1234567890123456789012345679.0'],
    ['0.99999999999999999999999999999', '1.0000000000000000000000000000'],
    ['9.9999999999999999999999999999', '10.000000000000000000000000000'],
    // Scale limit 28; beyond it the value is zero with scale 28.
    ['0.00000000000000000000000000005', '0.0000000000000000000000000000'],
    ['0.00000000000000000000000000015', '0.0000000000000000000000000002'],
    ['0.00000000000000000000000000025', '0.0000000000000000000000000002'],
    ['0.000000000000000000000000000050001', '0.0000000000000000000000000001'],
    ['0.00000000000000000000000000006', '0.0000000000000000000000000001'],
    ['0.000000000000000000000000000006', '0.0000000000000000000000000000'],
    ['0.00000000000000000000000000004', '0.0000000000000000000000000000'],
    ['-0.000000000000000000000000000000', '0.0000000000000000000000000000'],
    ['-0.00', '0.00'],
    ['2.5000000000000000000000000000', '2.5000000000000000000000000000'],
    // Only the first 50 significant digits are read.
    [`1.${'0'.repeat(48)}5`, '1.0000000000000000000000000000'],
    [`1.${'0'.repeat(60)}1`, '1.0000000000000000000000000000'],
    [`0.${'1'.repeat(60)}`, '0.1111111111111111111111111111'],
  ];
  for (const [raw, expected] of cases) assert.equal(formatJsonNumberToken(raw), expected, raw);
});

test('canonical layout equals JSON.stringify(value, null, 2) for plain values', () => {
  const value = { schemaVersion: 2, package: 'firstbrain', files: [{ path: 'a', baseSha256: null, size: 12 }], empty: {}, none: [], flag: false };
  assert.equal(convertToPackageCanonicalJson(value), JSON.stringify(value, null, 2));
  assert.equal(convertToPackageCanonicalJson([]), '[]');
  assert.equal(convertToPackageCanonicalJson({}), '{}');
  assert.equal(convertToPackageCanonicalJson(null), 'null');
  assert.equal(convertToPackageCanonicalJson('x'), '"x"');
  assert.equal(convertToPackageCanonicalJson(12n), '12');
});

test('ordered parse keeps source order, including integer-like keys, and raw numbers', () => {
  const text = '{\n  "b": 1,\n  "2": [],\n  "1": {},\n  "s": "a\\u0001\\"\\\\/<ü",\n  "n": [\n    1.10,\n    1e2,\n    null,\n    true\n  ]\n}';
  const parsed = parseOrderedJson(`﻿${text}`);
  assert.ok(parsed instanceof Map);
  assert.deepEqual([...parsed.keys()], ['b', '2', '1', 's', 'n']);
  assert.ok(parsed.get('b') instanceof JsonNumber);
  assert.equal(convertToPackageCanonicalJson(parsed), text.replace('1e2', '100'));
  assert.equal(parseOrderedJson('   '), null);
  assert.throws(() => parseOrderedJson('{"a":1,"A":2}'), /duplicated keys 'a' and 'A'/u);
  assert.throws(() => parseOrderedJson('{"a":1e400}'), /Invalid JSON primitive: 1e400\./u);
  const map = new Map([['z', 1], ['10', 2], ['a', new Map()]]);
  assert.equal(convertToPackageCanonicalJson(map), '{\n  "z": 1,\n  "10": 2,\n  "a": {}\n}');
});

test('depth and type limits', () => {
  let deep = 'x';
  for (let index = 0; index < 64; index += 1) deep = [deep];
  assert.doesNotThrow(() => convertToPackageCanonicalJson(deep));
  deep = [deep];
  assert.throws(() => convertToPackageCanonicalJson(deep), /^Error: JSON value is nested too deeply\.$/u);
  assert.throws(() => convertToPackageCanonicalJson({ a: undefined }), /Unsupported JSON value type: undefined/u);
  assert.throws(() => convertToPackageCanonicalJson(() => 1), /Unsupported JSON value type/u);
});
