// Canonical JSON writer and order-preserving JSON reader.
//
// The overlay ledger, the pending marker, lock owners, test-pass records, and data-step JSON rewrites
// are written with these rules, and some of their SHA-256 values are recorded and compared, so the
// output must stay byte-identical to the writer of the 0.4.x Fast route (a PowerShell script), whose
// ledgers and data-step results installed vaults still carry:
// - two-space indentation, `": "`, `{}` and `[]` for empty containers, `\n` line breaks;
// - property order is insertion order, including integer-like keys (use a Map or parseOrderedJson
//   output; plain JavaScript objects move integer-like keys first);
// - strings escape `"`, `\`, \b, \f, \n, \r, \t and other code units below 0x20 as lowercase \u00xx;
//   everything else is written raw (a lone surrogate becomes EF BF BD once encoded as UTF-8);
// - numbers follow the types Windows PowerShell 5.1 ConvertFrom-Json gives them (see
//   formatJsonNumberToken); numbers created in code are integers or .NET doubles.

import { JsonNumber, formatNetDouble, parseJsonText } from './compat.mjs';

export { JsonNumber };

const MAX_DECIMAL_MANTISSA = (1n << 96n) - 1n;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

/** ConvertTo-PackageJsonString. */
export function convertToPackageJsonString(value) {
  const text = String(value);
  let result = '"';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    switch (code) {
      case 0x22: result += '\\"'; break;
      case 0x5c: result += '\\\\'; break;
      case 0x08: result += '\\b'; break;
      case 0x0c: result += '\\f'; break;
      case 0x0a: result += '\\n'; break;
      case 0x0d: result += '\\r'; break;
      case 0x09: result += '\\t'; break;
      default:
        result += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0')}` : text[index];
    }
  }
  return `${result}"`;
}

/** A .NET Double as ConvertTo-PackageCanonicalJson writes it. */
export function formatNetDoubleForJson(value) {
  if (Number.isNaN(value) || !Number.isFinite(value)) return 'null';
  if (value === Math.floor(value) && Math.abs(value) < 1e15) return BigInt(value).toString();
  return formatNetDouble(value, 'R');
}

// Number.NumberToDecimal of .NET Framework 4.8 (Decimal.TryParse, which ConvertFrom-Json uses for
// fractions): digits are accumulated while the value times ten still fits in 96 bits, then rounded.
const DECIMAL_ACCUMULATE_LIMIT = MAX_DECIMAL_MANTISSA / 10n;
const DECIMAL_OVERFLOW_ROUNDED = DECIMAL_ACCUMULATE_LIMIT + 1n;
const NUMBER_MAX_DIGITS = 50;
const DECIMAL_PRECISION = 29;

/**
 * Parses a fraction token exactly like System.Decimal on .NET Framework 4.8 (probed; keeps the
 * scale, so `1.10` stays `1.10`). Quirks reproduced: only the first 50 significant digits are read;
 * rounding is half to even, but the "exactly half" test looks at no more than 20 digits after the 5;
 * a round-up that overflows 96 bits drops one more digit; a value whose scale would exceed 28 digits
 * becomes zero with scale 28. Returns the Convert.ToString(decimal) text, or null when Decimal
 * overflows (PowerShell then reads a Double).
 */
function decimalTokenText(negative, integerDigits, fractionDigits) {
  // Number.ParseNumber: leading zeros are skipped (fraction zeros lower the scale), trailing zeros
  // are kept because the target is Decimal.
  let digits = '';
  let exponent = 0;
  for (const character of integerDigits) {
    if (character === '0' && digits === '') continue;
    if (digits.length < NUMBER_MAX_DIGITS) digits += character;
    exponent += 1;
  }
  for (const character of fractionDigits) {
    if (character === '0' && digits === '') { exponent -= 1; continue; }
    if (digits.length < NUMBER_MAX_DIGITS) digits += character;
  }
  const at = (index) => (index >= 0 && index < digits.length ? digits[index] : '\0');
  let position = 0;
  let mantissa = 0n;
  while ((exponent > 0 || (at(position) !== '\0' && exponent > -28))
    && (mantissa < DECIMAL_ACCUMULATE_LIMIT || (mantissa === DECIMAL_ACCUMULATE_LIMIT && at(position) <= '5'))) {
    mantissa *= 10n;
    if (at(position) !== '\0') { mantissa += BigInt(at(position)); position += 1; }
    exponent -= 1;
  }
  const next = at(position);
  position += 1;
  if (next !== '\0' && next >= '5') {
    let round = true;
    // The digit before the 5 (a NUL before the first digit counts as even).
    if (next === '5' && at(position - 2).charCodeAt(0) % 2 === 0) {
      let count = 20;
      while (at(position) === '0' && count !== 0) { position += 1; count -= 1; }
      if (at(position) === '\0' || count === 0) round = false;
    }
    if (round) {
      mantissa += 1n;
      if (mantissa > MAX_DECIMAL_MANTISSA) {
        mantissa = DECIMAL_OVERFLOW_ROUNDED;
        exponent += 1;
      }
    }
  }
  if (exponent > 0) return null;
  let scale = -exponent;
  if (exponent <= -DECIMAL_PRECISION) {
    mantissa = 0n;
    scale = DECIMAL_PRECISION - 1;
  }
  let text = mantissa.toString();
  if (scale > 0) {
    text = text.padStart(scale + 1, '0');
    text = `${text.slice(0, text.length - scale)}.${text.slice(text.length - scale)}`;
  }
  return negative && mantissa !== 0n ? `-${text}` : text;
}

/**
 * The canonical text of a JSON number token, following the .NET type Windows PowerShell 5.1
 * ConvertFrom-Json produces (probed): integers in Int64 range print as integers; larger integers and
 * fractions without an exponent are Decimal (digits and scale kept, `-0.0` becomes `0.0`); integers
 * beyond Decimal and every token with an exponent are Double (integral and below 1e15 in magnitude:
 * integer text; otherwise the .NET "R" format such as `1E+21` or `1.5E-07`).
 */
export function formatJsonNumberToken(raw) {
  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?([eE][+-]?[0-9]+)?$/u.exec(raw);
  if (!match) throw new Error(`Invalid JSON number: ${raw}`);
  const [, sign, integerDigits, fractionDigits, exponent] = match;
  if (exponent === undefined) {
    if (fractionDigits === undefined) {
      const integer = BigInt(`${sign}${integerDigits}`);
      if (integer >= INT64_MIN && integer <= INT64_MAX) return integer.toString();
      if ((integer < 0n ? -integer : integer) <= MAX_DECIMAL_MANTISSA) return integer.toString();
    } else {
      const text = decimalTokenText(sign === '-', integerDigits, fractionDigits);
      if (text !== null) return text;
    }
  }
  return formatNetDoubleForJson(Number(raw));
}

/** ConvertTo-PackageCanonicalJson (without the trailing newline the callers append). */
export function convertToPackageCanonicalJson(value, depth = 0) {
  if (depth > 64) throw new Error('JSON value is nested too deeply.');
  const pad = '  '.repeat(depth + 1);
  const closePad = '  '.repeat(depth);
  if (value === undefined) throw new Error('Unsupported JSON value type: undefined');
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return convertToPackageJsonString(value);
  if (value instanceof JsonNumber) return formatJsonNumberToken(value.raw);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return formatNetDoubleForJson(value);
  let entries = null;
  if (value instanceof Map) entries = [...value.entries()].map(([key, item]) => [String(key), item]);
  else if (!Array.isArray(value) && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) entries = Object.entries(value);
  if (entries !== null) {
    if (entries.length === 0) return '{}';
    const parts = entries.map(([key, item]) => `${pad}${convertToPackageJsonString(key)}: ${convertToPackageCanonicalJson(item, depth + 1)}`);
    return `{\n${parts.join(',\n')}\n${closePad}}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const parts = value.map((item) => `${pad}${convertToPackageCanonicalJson(item, depth + 1)}`);
    return `[\n${parts.join(',\n')}\n${closePad}]`;
  }
  throw new Error(`Unsupported JSON value type: ${value?.constructor?.name ?? typeof value}`);
}

/**
 * ConvertFrom-Json for canonical rewrites: objects become Maps in source order (integer-like keys
 * included), numbers stay JsonNumber tokens, keys colliding case-insensitively are refused. A leading
 * BOM is ignored; empty or whitespace-only text yields null.
 */
export function parseOrderedJson(text) {
  let source = String(text);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  return parseJsonText(source, { ordered: true });
}
