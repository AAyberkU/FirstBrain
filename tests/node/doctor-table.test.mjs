// The doctor table keeps the layout of the 0.4.x doctor (`Format-Table -AutoSize -Wrap | Out-String
// -Width 240` of Windows PowerShell 5.1). The golden vectors in fixtures/format-table/ were recorded
// from that pipeline before it was retired and run on every OS.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { columnWidths, formatTable, wrapCell } from '../../release/payload/.brain/runtime/doctor/table.mjs';

const fixtures = path.join(import.meta.dirname, 'fixtures', 'format-table');

test('every golden vector renders byte-identically (line endings normalized)', () => {
  const files = readdirSync(fixtures).filter((name) => name.endsWith('.json'));
  assert.ok(files.length >= 20, 'golden vectors are missing');
  for (const file of files) {
    const vector = JSON.parse(readFileSync(path.join(fixtures, file), 'utf8'));
    assert.equal(formatTable(vector.rows), vector.output.replace(/\r\n/gu, '\n'), `vector ${vector.name}`);
  }
});

test('the printed block is an empty line, the table, and two empty lines', () => {
  const text = formatTable([{ Check: 'A', Status: 'PASS', Detail: 'short' }]);
  assert.equal(text, '\nCheck Status Detail\n----- ------ ------\nA     PASS   short \n\n\n');
});

test('wrapping keeps a word with its trailing space and splits words wider than the column', () => {
  assert.deepEqual(wrapCell('aaa bbb ccc', 8), ['aaa bbb ', 'ccc']);
  assert.deepEqual(wrapCell('aaaaaaaaaa', 4), ['aaaa', 'aaaa', 'aa']);
  assert.deepEqual(wrapCell('ab cdefghij', 4), ['ab c', 'defg', 'hij']);
  assert.deepEqual(wrapCell('one\r\ntwo\n\nthree', 10), ['one', 'two', '', 'three']);
  assert.deepEqual(wrapCell('', 10), ['']);
});

test('the widest column shrinks until the table fits 240 characters', () => {
  assert.deepEqual(columnWidths(['Check', 'Status', 'Detail'], [['A', 'PASS', 'x'.repeat(500)]]), [5, 6, 227]);
  assert.deepEqual(columnWidths(['Check', 'Status', 'Detail'], [['Long check name', 'WARN', 'short']]), [15, 6, 6]);
});
