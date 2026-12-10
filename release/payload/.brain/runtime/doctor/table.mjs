// Emulation of `$results | Format-Table -AutoSize -Wrap | Out-String -Width 240` for the doctor table
// (the table layout of the 0.4.x doctor, which printed it with Windows PowerShell 5.1; verified against
// golden vectors in tests/node/fixtures/format-table/).
// - Column width: the longest cell (the whole string, newlines included) or the header; while the
//   table is wider than 240, the widest column shrinks by one.
// - Cells are left-aligned and padded; columns are separated by one space; every line is padded to
//   the full table width. The underline repeats '-' for the header label length.
// - Wrapping follows PowerShell's GenerateLinesWithWordWrap: '\r' is dropped, '\n' starts a line, a
//   word carries its trailing space or tab, a word that does not fit moves to the next line, and a
//   word wider than the column is split by characters starting on the current line.
// - Width is the UTF-16 length, as Out-String measures it for a non-DBCS console code page.
// The returned text uses '\n' line endings: a leading empty line, the table lines, two empty lines.

export const TABLE_WIDTH = 240;
const SOFT_HYPHEN = '­';
const HARD_HYPHEN = '‑';
const NON_BREAKING_SPACE = ' ';

function displayLength(text) {
  return String(text).length;
}

function* words(line) {
  let current = '';
  for (const character of line) {
    if (character === ' ' || character === '\t' || character === SOFT_HYPHEN) {
      yield { word: current, delimiter: character };
      current = '';
    } else if (character === HARD_HYPHEN || character === NON_BREAKING_SPACE) {
      yield { word: current, delimiter: '' };
      current = '';
    } else {
      current += character;
    }
  }
  yield { word: current, delimiter: '' };
}

function splitLines(value) {
  return String(value).replaceAll('\r', '').split('\n');
}

// StringManipulationHelper.GenerateLinesWithWordWrap.
export function wrapCell(value, firstLineLength, followingLinesLength = firstLineLength) {
  const text = String(value ?? '');
  if (text === '') return [''];
  const result = [];
  for (const line of splitLines(text)) {
    if (displayLength(line) <= firstLineLength) {
      result.push(line);
      continue;
    }
    let spacesLeft = firstLineLength;
    let lineWidth = firstLineLength;
    let firstLine = true;
    let single = '';
    for (const { word, delimiter } of words(line)) {
      let wordToAdd = word;
      if (delimiter === SOFT_HYPHEN) {
        if (displayLength(wordToAdd) + displayLength(SOFT_HYPHEN) === spacesLeft) wordToAdd += '-';
      } else if (delimiter) {
        wordToAdd += delimiter;
      }
      const wordWidth = displayLength(wordToAdd);
      if (lineWidth === 0) {
        if (firstLine) { firstLine = false; lineWidth = followingLinesLength; }
        if (lineWidth === 0) break;
        spacesLeft = lineWidth;
      }
      if (wordWidth > lineWidth) {
        for (const unit of wordToAdd.split('')) {
          let characterToAdd = unit;
          let characterWidth = displayLength(unit);
          if (characterWidth > lineWidth) { characterToAdd = '?'; characterWidth = 1; }
          if (characterWidth > spacesLeft) {
            result.push(single);
            single = characterToAdd;
            if (firstLine) { firstLine = false; lineWidth = followingLinesLength; }
            spacesLeft = lineWidth - characterWidth;
          } else {
            single += characterToAdd;
            spacesLeft -= characterWidth;
          }
        }
      } else if (wordWidth > spacesLeft) {
        result.push(single);
        single = wordToAdd;
        if (firstLine) { firstLine = false; lineWidth = followingLinesLength; }
        spacesLeft = lineWidth - wordWidth;
      } else {
        single += wordToAdd;
        spacesLeft -= wordWidth;
      }
    }
    result.push(single);
  }
  return result;
}

function pad(text, width) {
  const missing = width - displayLength(text);
  return missing > 0 ? text + ' '.repeat(missing) : text;
}

// Column widths for -AutoSize, shrunk to the available width like ColumnWidthManager.TrimToFit.
export function columnWidths(headers, rows, tableWidth = TABLE_WIDTH) {
  const widths = headers.map((header, index) => Math.max(displayLength(header), ...rows.map((row) => displayLength(row[index] ?? ''))));
  const total = () => widths.reduce((sum, width) => sum + width, 0) + (widths.length - 1);
  while (total() > tableWidth) {
    let widest = 0;
    for (let index = 1; index < widths.length; index += 1) if (widths[index] > widths[widest]) widest = index;
    if (widths[widest] <= 1) break;
    widths[widest] -= 1;
  }
  return widths;
}

// The text Out-String returns for the table (with '\n' newlines).
export function formatTable(results, { headers = ['Check', 'Status', 'Detail'], tableWidth = TABLE_WIDTH } = {}) {
  const rows = results.map((result) => headers.map((header) => String(result[header] ?? result[header.toLowerCase()] ?? '')));
  const widths = columnWidths(headers, rows, tableWidth);
  const lines = [];
  const render = (cells) => cells.map((cell, index) => pad(cell, widths[index])).join(' ');
  lines.push(render(headers));
  lines.push(render(headers.map((header) => '-'.repeat(displayLength(header)))));
  for (const row of rows) {
    const cellLines = row.map((cell, index) => wrapCell(cell, widths[index]));
    const height = Math.max(...cellLines.map((cell) => cell.length));
    for (let line = 0; line < height; line += 1) lines.push(render(cellLines.map((cell) => cell[line] ?? '')));
  }
  return `\n${lines.map((line) => `${line}\n`).join('')}\n\n`;
}
