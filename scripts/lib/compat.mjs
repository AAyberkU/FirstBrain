// Value semantics and platform helpers for the package-side scripts.
//
// Releases up to 0.4.2 shipped these tools as Windows PowerShell 5.1 scripts. Their results, hashes, and
// messages are contracts that installed vaults, journals, and users still depend on, so this module
// keeps the rules those scripts applied (strict property access, loose equality coercion, integer
// casts, JSON reading, .NET invariant casing and whitespace) on Windows, macOS, and Linux, plus the
// file-system and process primitives the scripts share. Vault code keeps its own copy
// (.brain/runtime/doctor/compat.mjs); the block between the firstbrain:compat-shared markers is
// byte-identical in both (tests/node/compat-sync.test.mjs). Package code never imports vault code,
// so a broken installed runtime can never block a package rollback.
//
// Known divergences from the Windows PowerShell 5.1 behaviour of the 0.4.x scripts (documented,
// intentionally not emulated):
// - String -eq/-ne use .NET invariant-culture linguistic comparison (ignorable code points such as
//   U+00AD compare equal to nothing, canonical equivalents and 'ss'/'ß' compare equal). psEq uses
//   ordinal ignore-case comparison instead, which is stricter for those exotic inputs only.
// - ConvertFrom-Json (JavaScriptSerializer) also accepts unquoted keys, single-quoted strings,
//   leading zeros, '+' signs, and NaN, and turns "\/Date(n)\/" strings into DateTime. psParseJson
//   accepts strict JSON only. Fractional JSON numbers are .NET Decimal values in PowerShell; here
//   they are doubles, so a fraction beyond double precision can compare differently.
// - Hidden/system file attributes and non-symlink reparse tags (cloud placeholders, dedup) cannot be
//   seen from Node; only symbolic links and junctions count as reparse points.
// - Native command output is decoded as UTF-8; Windows PowerShell 5.1 decodes it with the console
//   OEM code page, so non-ASCII output text can differ.
// - ConvertFrom-Json accepts raw control characters (U+0000..U+001F) inside strings; psParseJson
//   refuses them (RFC 8259) because such files are corrupt, not data PowerShell meant to accept. Its
//   SyntaxError detail text also differs from JavaScriptSerializer's, so 'Invalid JSON in <path>:
//   <detail>' messages match only up to the colon.
// - [int]/[long] casts of exotic strings that .NET routes through Convert.ToInt32(text, base) ('#5'
//   is 5, '#-5' and '##5' fail with base-specific texts) are not emulated; psInt refuses them with
//   the generic 'Input string was not in a correct format.' text.
// - Test-Path -PathType Container/Leaf of a link reads the link's own Directory attribute. Node
//   cannot read it, so a live link takes its target's type and a dangling link counts as a
//   directory (correct for junctions, which are always directories; a dangling file symbolic link,
//   which needs Developer Mode or elevation to create, is Leaf in PowerShell). Every reparse guard
//   still sees dangling links, because existence uses lstat like Test-Path.
// - Get-PackageSha256 opens with FileShare.Read, so it fails while another process holds the file
//   open for writing even when that process shares reading. Node always opens with full sharing and
//   cannot request FileShare.Read, so only writers that deny reading (EBUSY) produce the PowerShell
//   sharing-violation message; a writer that shares reading is not detected.
// - [IO.Path]::GetFullPath expands 8.3 short names with GetLongPathNameW. Node has no short-name
//   API, so netGetFullPath lists each ancestor and matches a '~' component that is not a literal
//   name by the file id of an lstat (the .NET 4.8 algorithm and its quirks are reproduced, see
//   expandShortFileNames). On a volume without stable file ids (FAT/exFAT) such a component keeps
//   its short spelling where .NET would print the long name.
// - GetFullPath refuses only paths longer than 32766 characters or with a segment over 255
//   characters (probed: .NET 4.8 under Windows PowerShell 5.1 runs with the AppContext switches
//   UseLegacyPathHandling and BlockLongPaths off). A host where those switches are on would refuse
//   full paths of 260+ characters that Node accepts.

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// firstbrain:compat-shared:begin
// Shared by scripts/lib/compat.mjs and release/payload/.brain/runtime/doctor/compat.mjs. The text
// between these markers must stay byte-identical in both copies (tests/node/compat-sync.test.mjs):
// .NET invariant casing tables, .NET whitespace, and the path and entry-type rules.

const isWindows = process.platform === 'win32';

// ---------------------------------------------------------------------------------------------
// .NET Framework invariant casing (String.ToLowerInvariant / ToUpperInvariant)
// ---------------------------------------------------------------------------------------------

// Code points whose .NET Framework 4.8 invariant mapping differs from the JavaScript single-code-point
// mapping, generated by comparing every code point in U+0000..U+1FFFF on Windows. Format: ranges in
// base 36 `start[-end][:delta]`; the .NET mapping is `cp + delta` (delta 0, the default, means .NET
// leaves the code point unchanged).
const NET_LOWER_EXCEPTIONS = 'cl,co,cr,du,ov,s4,10k,10m,10o,10q,10s,10u,3bb,3bh,3vk-3xx,5mx,5n4-5oa,5od-5of,61q,6jq,6ju-6jv,8q7,8s0,8se-8sf,8vf,8vh,8vm,wv4,wwo,wwq,x3h,x3k,x3m,x3q,x3s,x3u,x3w,x3y,x40,x42,x44,x46,x48,x4a-x4e,x4g-x4k,x4m,x4o,x4q,x4s,x4u,x4w,x4y,x50-x53,x55,x57-x58,x5a,x5c,x5e,x5g,x5i,x5k,x5m,x5o,x6d,1fhs-1fir,1fn4-1fne,1fng-1fnu,1fnw-1fo2,1fo4-1fo5,1h1c-1h2q,1h74-1h7p,1jfk-1jgf,20cg-20db,20f4-20fs,2olc-2om9';
const NET_UPPER_EXCEPTIONS = '51,8h,an,bf,cl,co,cr,du,fz-g0,gi,gs,gx,h0-h2,h6,h8,hu,hz,il-im,n9,qq,r4-r5,r9-ra,s0-s1,s3,s5,10l,10n,10p,10r,10t,10v,3bk-3cq,3ct-3cv,3y0-3y5,5mo-5mw,5my,5u6,61n,680-687:8,68g-68n:8,68w-693:8,69f:9,69q,69v:9,6b7:9,8rj,8vg,8vi,8vn,8x3,8x9,wv5,wwp,wwr,x3l,x3n-x3o,x3r,x3t,x3v,x3x,x3z,x41,x43,x45,x47,x49,x4l,x4n,x4p,x4r,x4t,x4v,x4x,x4z,x54,x56,x59,x5b,x5d,x5f,x5h,x5j,x5l,x5n,x6e,xub,xv4-xxb,1fiw-1fjv,1fo7-1foh,1foj-1fox,1foz-1fp5,1fp7-1fp8,1h34-1h4i,1h80-1h8l,1jgg-1jhb,20dc-20e7,20fv-20gj,2oma-2on7';

function decodeCaseExceptions(text) {
  const map = new Map();
  for (const item of text.split(',')) {
    const [range, deltaText] = item.split(':');
    const [startText, endText] = range.split('-');
    const start = parseInt(startText, 36);
    const end = endText === undefined ? start : parseInt(endText, 36);
    const delta = deltaText === undefined ? 0 : parseInt(deltaText, 36);
    for (let cp = start; cp <= end; cp += 1) map.set(cp, cp + delta);
  }
  return map;
}

let lowerExceptions = null;
let upperExceptions = null;

function mapCodePoint(cp, upper) {
  if (upper) {
    upperExceptions ??= decodeCaseExceptions(NET_UPPER_EXCEPTIONS);
    if (upperExceptions.has(cp)) return upperExceptions.get(cp);
  } else {
    lowerExceptions ??= decodeCaseExceptions(NET_LOWER_EXCEPTIONS);
    if (lowerExceptions.has(cp)) return lowerExceptions.get(cp);
  }
  if (cp < 0x80) {
    if (upper && cp >= 0x61 && cp <= 0x7a) return cp - 32;
    if (!upper && cp >= 0x41 && cp <= 0x5a) return cp + 32;
    return cp;
  }
  const source = String.fromCodePoint(cp);
  const mapped = upper ? source.toUpperCase() : source.toLowerCase();
  const points = [...mapped];
  return points.length === 1 ? points[0].codePointAt(0) : cp;
}

function changeCase(text, upper) {
  const value = String(text);
  let ascii = true;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) >= 0x80) { ascii = false; break; }
  }
  if (ascii) return upper ? value.toUpperCase() : value.toLowerCase();
  let result = '';
  for (const character of value) {
    const cp = character.codePointAt(0);
    // Lone surrogates are kept as they are.
    result += cp >= 0xd800 && cp <= 0xdfff ? character : String.fromCodePoint(mapCodePoint(cp, upper));
  }
  return result;
}

/** .NET Framework String.ToLowerInvariant (per code point, simple mappings only). */
export function toLowerInvariant(text) { return changeCase(text, false); }

/** .NET Framework String.ToUpperInvariant (per code point, simple mappings only). */
export function toUpperInvariant(text) { return changeCase(text, true); }

/**
 * Comparison key for StringComparison.OrdinalIgnoreCase on .NET Framework: every UTF-16 unit of the
 * Basic Multilingual Plane is upper-cased with the invariant table; surrogate units stay unchanged
 * (probed: supplementary letters such as Deseret never compare equal ignoring case).
 */
export function ordinalIgnoreCaseKey(text) {
  const value = String(text);
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) {
      result += unit >= 0x61 && unit <= 0x7a ? String.fromCharCode(unit - 32) : value[index];
    } else if (unit >= 0xd800 && unit <= 0xdfff) {
      result += value[index];
    } else {
      result += String.fromCodePoint(mapCodePoint(unit, true));
    }
  }
  return result;
}

export function ordinalIgnoreCaseEquals(left, right) {
  return ordinalIgnoreCaseKey(left) === ordinalIgnoreCaseKey(right);
}

export function startsWithOrdinalIgnoreCase(text, prefix) {
  return ordinalIgnoreCaseKey(text).startsWith(ordinalIgnoreCaseKey(prefix));
}

// ---------------------------------------------------------------------------------------------
// .NET whitespace
// ---------------------------------------------------------------------------------------------

// Char.IsWhiteSpace on .NET Framework 4.8 (probed over the whole BMP). It includes U+0085 and does
// not include U+FEFF, unlike the JavaScript \s class and String.prototype.trim.
export const NET_WHITESPACE_CLASS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const NET_WHITESPACE = new RegExp(`^[${NET_WHITESPACE_CLASS}]$`, 'u');
const NET_TRIM = new RegExp(`^[${NET_WHITESPACE_CLASS}]+|[${NET_WHITESPACE_CLASS}]+$`, 'gu');

export function isNetWhiteSpace(character) { return NET_WHITESPACE.test(character); }

/** .NET String.Trim(). */
export function netTrim(text) { return String(text).replace(NET_TRIM, ''); }

/** .NET String.TrimEnd(). */
export function netTrimEnd(text) { return String(text).replace(new RegExp(`[${NET_WHITESPACE_CLASS}]+$`, 'u'), ''); }

/** [string]::IsNullOrWhiteSpace. */
export function isNullOrWhiteSpace(value) {
  if (value === null || value === undefined) return true;
  return netTrim(String(value)).length === 0;
}

// ---------------------------------------------------------------------------------------------
// Paths and the file system
// ---------------------------------------------------------------------------------------------

/** [IO.Path]::GetPathRoot of a full path (a UNC root has no trailing separator). */
export function getPathRoot(fullPath) {
  const root = path.parse(fullPath).root;
  // .NET reports a UNC root without its trailing separator (\\server\share).
  if (isWindows && /^[\\/]{2}[^\\/]/u.test(root)) return root.replace(/[\\/]+$/u, '');
  return root;
}

const GET_FULL_PATH = 'Exception calling "GetFullPath" with "1" argument(s): ';
const ILLEGAL_PATH_CHARACTERS = /["<>|\u0000-\u001f]/u;

/**
 * The character check of [IO.Path]::IsPathRooted on Windows (.NET Framework): '"', '<', '>', '|',
 * and control characters are illegal. No-op on other systems.
 */
export function assertNetPathCharacters(text, method = 'IsPathRooted') {
  if (isWindows && ILLEGAL_PATH_CHARACTERS.test(String(text))) {
    throw new Error(`Exception calling "${method}" with "1" argument(s): "Illegal characters in path."`);
  }
}

const PATH_TOO_LONG = `${GET_FULL_PATH}"The specified path, file name, or both are too long. The fully qualified file name must be less than 260 characters, and the directory name must be less than 248 characters."`;
// Path.TrimEndChars of .NET Framework: trimmed from the end of the normalized path.
const NET_PATH_TRIM_END = /[\t\n\v\f\r \u0085\u00a0]+$/u;
const NET_MAX_LONG_PATH = 32766;
const NET_MAX_COMPONENT = 255;

/** PathInternal.PathStartSkip: leading spaces are ignored before a separator or a drive ("  C:\x"). */
function netPathStartSkip(text) {
  let index = 0;
  while (index < text.length && text[index] === ' ') index += 1;
  if (index === 0) return 0;
  if (index < text.length && (text[index] === '\\' || text[index] === '/')) return index;
  if (index + 1 < text.length && text[index + 1] === ':' && /[A-Za-z]/u.test(text[index])) return index;
  return 0;
}

/**
 * [IO.Path]::GetFullPath. On Windows it reproduces .NET Framework 4.8 as Windows PowerShell 5.1 runs
 * it on this machine (long paths enabled, legacy path handling off; probed):
 * - whitespace-only input is not of a legal form; leading spaces before a separator or a drive are
 *   skipped; a ':' that is not the drive separator after an ASCII letter is not supported;
 * - Win32 normalization: every segment followed by a separator loses one trailing '.' (not '..'),
 *   the last segment loses all trailing dots and spaces;
 * - then the result loses trailing Path.TrimEndChars (tab, LF, VT, FF, CR, space, U+0085, U+00A0);
 * - the result is checked for illegal characters ('"', '<', '>', '|', '*', '?', controls), so a
 *   character removed by '..' or by trimming is accepted;
 * - input or result longer than 32766 characters, or a segment longer than 255, is too long (with
 *   the .NET legacy message text);
 * - when the result contains '~', 8.3 short names are expanded like GetLongPathNameW (see
 *   expandShortFileNames).
 * Elsewhere it is path.resolve.
 */
export function netGetFullPath(input) {
  const original = String(input);
  if (!isWindows) return path.resolve(original);
  if (netTrim(original).length === 0) throw new Error(`${GET_FULL_PATH}"The path is not of a legal form."`);
  const text = original.slice(netPathStartSkip(original));
  if (!/^[\\/]{2}[?.][\\/]/u.test(text)) {
    for (let index = text.indexOf(':'); index !== -1; index = text.indexOf(':', index + 1)) {
      if (index !== 1 || !/[A-Za-z]/u.test(text[0])) throw new Error(`${GET_FULL_PATH}"The given path's format is not supported."`);
    }
  }
  if (text.length > NET_MAX_LONG_PATH) throw new Error(PATH_TOO_LONG);
  const trailingSeparator = /[\\/]$/u.test(text);
  let full = path.resolve(text);
  const root = path.parse(full).root;
  if (full.length > root.length) {
    const segments = full.slice(root.length).split('\\');
    const last = segments.length - 1;
    const cleaned = segments.map((segment, index) => {
      // With a trailing separator the last segment is an inner segment too.
      if (index === last && !trailingSeparator) return segment.replace(/[. ]+$/u, '');
      return /[^.]\.$/u.test(segment) ? segment.slice(0, -1) : segment;
    });
    full = root + cleaned.join('\\');
    if (trailingSeparator && !full.endsWith('\\')) full += '\\';
  }
  full = full.replace(NET_PATH_TRIM_END, '');
  if (ILLEGAL_PATH_CHARACTERS.test(full) || /[*?]/u.test(full)) throw new Error(`${GET_FULL_PATH}"Illegal characters in path."`);
  if (full.length > NET_MAX_LONG_PATH) throw new Error(PATH_TOO_LONG);
  const fullRoot = path.parse(full).root;
  if (full.slice(fullRoot.length).split('\\').some((segment) => segment.length > NET_MAX_COMPONENT)) throw new Error(PATH_TOO_LONG);
  return expandShortFileNames(full);
}

const SHORT_NAME_ABORT = Symbol('short-name-abort');
const NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * The name `name` has on disk in `directory` (GetLongPathNameW per component: the stored long name
 * and case), or null when there is no such entry. Links are never followed: a junction keeps its
 * own name. Throws SHORT_NAME_ABORT when the directory cannot be listed for another reason.
 */
function findLongName(directory, name) {
  let entries;
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if (NOT_FOUND_CODES.has(error?.code)) return null;
    throw SHORT_NAME_ABORT;
  }
  if (entries.includes(name)) return name;
  const key = ordinalIgnoreCaseKey(name);
  const literal = entries.find((entry) => ordinalIgnoreCaseKey(entry) === key);
  if (literal !== undefined) return literal;
  if (!name.includes('~')) return null;
  // A short name: Windows resolves it on open, so compare the file id of the entry itself (lstat
  // never follows the final link) with every listed entry, likeliest first.
  let wanted;
  try {
    wanted = fs.lstatSync(`${directory}${directory.endsWith('\\') ? '' : '\\'}${name}`, { bigint: true });
  } catch (error) {
    if (NOT_FOUND_CODES.has(error?.code)) return null;
    throw SHORT_NAME_ABORT;
  }
  const stem = toUpperInvariant(name.slice(0, name.indexOf('~')));
  const likely = (entry) => toUpperInvariant(entry).replace(/[ .]/gu, '').startsWith(stem);
  const ordered = [...entries.filter(likely), ...entries.filter((entry) => !likely(entry))];
  for (const entry of ordered) {
    try {
      const candidate = fs.lstatSync(`${directory}${directory.endsWith('\\') ? '' : '\\'}${entry}`, { bigint: true });
      if (candidate.ino === wanted.ino && candidate.dev === wanted.dev && wanted.ino !== 0n) return entry;
    } catch { /* an entry that vanished or cannot be read is not the one */ }
  }
  // The entry exists but its long name cannot be determined (no file ids): keep the name as given.
  return name;
}

/**
 * LongPathHelper.TryExpandShortFileName of .NET Framework 4.8 (probed): GetLongPathNameW on the
 * whole path, which replaces every component with its stored long name and case; when the whole
 * path does not exist, on the longest existing prefix, with the missing rest appended unchanged.
 * Quirk reproduced: the output buffer holds only the original path length, and the retry after
 * growing it re-queries the full path, so when the expanded prefix is longer than the path, .NET
 * moves one more component up (and expands nothing when that leaves only the root). Device paths
 * are not expanded, and any error other than "not found" leaves the path unchanged.
 */
function expandShortFileNames(full) {
  if (!full.includes('~') || /^[\\/]{2}[?.][\\/]/u.test(full)) return full;
  const root = path.parse(full).root;
  let rest = full.slice(root.length);
  const trailing = rest.endsWith('\\');
  if (trailing) rest = rest.slice(0, -1);
  if (rest.length === 0) return full;
  const parts = rest.split('\\');
  const resolved = [];
  let directory = root;
  try {
    for (const part of parts) {
      const name = part === '' ? null : findLongName(directory, part);
      if (name === null) break;
      resolved.push(name);
      directory = `${directory}${directory.endsWith('\\') ? '' : '\\'}${name}`;
    }
  } catch (error) {
    if (error === SHORT_NAME_ABORT) return full;
    throw error;
  }
  const suffix = trailing ? '\\' : '';
  if (resolved.length === parts.length) return `${root}${resolved.join('\\')}${suffix}`;
  let kept = resolved.length;
  if (kept > 0 && root.length + resolved.join('\\').length > full.length) kept -= 1;
  if (kept === 0) return full;
  return `${root}${[...resolved.slice(0, kept), ...parts.slice(kept)].join('\\')}${suffix}`;
}

/** [IO.Path]::GetFullPath + TrimEnd of separators; a drive or file-system root keeps its separator. */
export function canonicalPath(input) {
  const full = netGetFullPath(input);
  const root = getPathRoot(full);
  if (ordinalIgnoreCaseEquals(full, root)) return full;
  return full.replace(/[\\/]+$/u, '');
}

/** True when `candidate` is `parent` or below it (OrdinalIgnoreCase on every OS). */
export function isPathInside(parent, candidate) {
  const root = canonicalPath(parent).replace(/[\\/]+$/u, '') + path.sep;
  const child = canonicalPath(candidate).replace(/[\\/]+$/u, '') + path.sep;
  return startsWithOrdinalIgnoreCase(child, root);
}

/**
 * The type Test-Path sees for an entry: 'file', 'directory', or null when absent. Like Test-Path, the
 * entry itself counts (lstat), so a dangling junction or symbolic link exists; intermediate links are
 * followed. A live link takes its target's type, a dangling link counts as a directory (see the
 * divergence list). Never throws.
 */
function entryType(filePath) {
  let status;
  try { status = fs.lstatSync(filePath, { throwIfNoEntry: false }); } catch { return null; }
  if (status === undefined) return null;
  if (!status.isSymbolicLink()) return status.isDirectory() ? 'directory' : 'file';
  try {
    const target = fs.statSync(filePath, { throwIfNoEntry: false });
    if (target !== undefined) return target.isDirectory() ? 'directory' : 'file';
  } catch { /* dangling or unreadable target */ }
  return 'directory';
}

/** Test-Path (any type; a dangling link exists; never throws). */
export function exists(filePath) {
  return entryType(filePath) !== null;
}

/** Test-Path -PathType Leaf. */
export function isFile(filePath) {
  return entryType(filePath) === 'file';
}

/** Test-Path -PathType Container (a dangling junction is a container, as in PowerShell). */
export function isDirectory(filePath) {
  return entryType(filePath) === 'directory';
}

/** FileAttributes.ReparsePoint on the entry itself (symbolic links and junctions). */
export function isReparsePoint(filePath) {
  try { return fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink() === true; } catch { return false; }
}

// firstbrain:compat-shared:end

// ---------------------------------------------------------------------------------------------
// PowerShell values: StrictMode property access, type tests, conversions, comparisons
// ---------------------------------------------------------------------------------------------

/** A JSON object as PowerShell sees a PSCustomObject: a plain object or an ordered Map. */
export function isPsObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (value instanceof Map) return true;
  if (Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Own property names in order (PSObject.Properties.Name). */
export function psKeys(value) {
  if (value instanceof Map) return [...value.keys()];
  if (isPsObject(value)) return Object.keys(value);
  return [];
}

function findKey(value, name) {
  const wanted = String(name);
  const keys = psKeys(value);
  if (keys.includes(wanted)) return wanted;
  const key = ordinalIgnoreCaseKey(wanted);
  return keys.find((candidate) => ordinalIgnoreCaseKey(candidate) === key);
}

function readKey(value, key) {
  return value instanceof Map ? value.get(key) : value[key];
}

export function strictPropertyError(name) {
  return new Error(`The property '${name}' cannot be found on this object. Verify that the property exists.`);
}

/**
 * `$PSObject.Properties[name]`: `{ name, value }` for a case-insensitive own property, else null.
 * Only JSON objects (and a string's Length) have properties here.
 */
export function psProperty(value, name) {
  if (typeof value === 'string') {
    return ordinalIgnoreCaseEquals(name, 'Length') ? { name: 'Length', value: value.length } : null;
  }
  if (!isPsObject(value)) return null;
  const key = findKey(value, name);
  return key === undefined ? null : { name: key, value: readKey(value, key) };
}

export function psHas(value, name) {
  return psProperty(value, name) !== null;
}

/**
 * `$value.name` under Set-StrictMode -Version 2.0 (probed): case-insensitive lookup; a missing
 * property, a $null parent, or a scalar parent throws; arrays enumerate the member of every element
 * (and throw unless every element has it); a string has Length and an array Count/Length.
 */
export function psGet(value, name) {
  if (value === null || value === undefined) throw strictPropertyError(name);
  if (Array.isArray(value)) {
    if (ordinalIgnoreCaseEquals(name, 'Count') || ordinalIgnoreCaseEquals(name, 'Length')) return value.length;
    if (value.length === 0 || !value.every((item) => isPsObject(item) && findKey(item, name) !== undefined)) throw strictPropertyError(name);
    const result = [];
    for (const item of value) {
      const member = readKey(item, findKey(item, name));
      if (Array.isArray(member)) result.push(...member); else result.push(member);
    }
    return result;
  }
  const property = psProperty(value, name);
  if (property === null) throw strictPropertyError(name);
  return property.value;
}

/** `$value.name = x` on an existing property (case-insensitive); otherwise the PowerShell error. */
export function psSet(value, name, newValue) {
  const key = isPsObject(value) ? findKey(value, name) : undefined;
  if (key === undefined) throw new Error(`The property '${name}' cannot be found on this object. Verify that the property exists and can be set.`);
  if (value instanceof Map) value.set(key, newValue); else value[key] = newValue;
}

/**
 * `@($value)` of a value (not of a pipeline): an array stays, anything else becomes a one-element
 * array. As in PowerShell, `@($null)` has one $null element (probed); undefined, which PowerShell does
 * not have, becomes empty.
 */
export function psArray(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** LanguagePrimitives.IsTrue. */
export function psTruthy(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) {
    if (value.length === 0) return false;
    if (value.length === 1) return psTruthy(value[0]);
    return true;
  }
  return true;
}

/**
 * .NET Framework Double formatting: `G15` is what [string] and ToString() print, `R` round-trips
 * (G15 when that parses back to the same value, otherwise G17).
 */
export function formatNetDouble(value, format = 'G15') {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  if (format === 'R') {
    const short = formatNetDoubleG(value, 15);
    return Number(short) === value ? short : formatNetDoubleG(value, 17);
  }
  return formatNetDoubleG(value, 15);
}

function formatNetDoubleG(value, precision) {
  if (value === 0) return '0';
  const [mantissa, exponentText] = value.toExponential(precision - 1).split('e');
  const exponent = Number(exponentText);
  const negative = mantissa.startsWith('-');
  const digits = mantissa.replace('-', '').replace('.', '').replace(/0+$/u, '') || '0';
  const sign = negative ? '-' : '';
  if (exponent > -5 && exponent < precision) {
    if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
    if (digits.length <= exponent + 1) return `${sign}${digits}${'0'.repeat(exponent + 1 - digits.length)}`;
    return `${sign}${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
  }
  const fraction = digits.length > 1 ? `.${digits.slice(1)}` : '';
  const exponentDigits = String(Math.abs(exponent)).padStart(2, '0');
  return `${sign}${digits[0]}${fraction}E${exponent < 0 ? '-' : '+'}${exponentDigits}`;
}

/** [string]$value: null is '', booleans are True/False, numbers use the invariant culture. */
export function psString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return numberText(value);
  if (Array.isArray(value)) return value.map((item) => psString(item)).join(' ');
  if (isPsObject(value)) {
    const parts = psKeys(value).map((key) => {
      const item = readKey(value, key);
      // Nested arrays print their type name and nested objects print nothing (probed).
      const text = Array.isArray(item) ? 'System.Object[]' : isPsObject(item) ? '' : psString(item);
      return `${key}=${text}`;
    });
    return `@{${parts.join('; ')}}`;
  }
  return String(value);
}

const DECIMAL_LIMIT = 79228162514264337593543950335;

/**
 * Text of a number read from JSON. Windows PowerShell 5.1 reads JSON integers as Int32/Int64/Decimal
 * and fractions without an exponent as Decimal, which print with their digits; only exponent tokens
 * and values beyond Decimal are Doubles (G15 text). JSON is where numbers come from here, so integers
 * print as digits and fractions in Decimal range print in fixed notation (the shortest round-trip
 * digits, which equal the token for minimal tokens). A Decimal's trailing zeros (1.10) and integers
 * beyond 2^53 cannot be reproduced from a double: documented divergence.
 */
function numberText(value) {
  if (Number.isNaN(value) || !Number.isFinite(value)) return formatNetDouble(value);
  const magnitude = Math.abs(value);
  if (Number.isInteger(value) && magnitude <= DECIMAL_LIMIT) return BigInt(value).toString();
  if (magnitude >= 1e-28 && magnitude <= DECIMAL_LIMIT) return fixedNotation(value);
  return formatNetDouble(value, 'G15');
}

function fixedNotation(value) {
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/u.exec(text);
  if (!match) return text;
  const [, sign, first, rest = '', exponentText] = match;
  const exponent = Number(exponentText);
  const digits = first + rest;
  if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
  return `${sign}${digits.padEnd(exponent + 1, '0')}`;
}

function typeLabel(value) {
  if (Array.isArray(value)) return 'System.Object[]';
  if (isPsObject(value)) return 'System.Management.Automation.PSCustomObject';
  return 'System.Object';
}

function valueLabel(value) {
  return Array.isArray(value) ? 'System.Object[]' : psString(value);
}

function roundHalfEven(value) {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference > 0.5) return floor + 1;
  if (difference < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

const INTEGER_TYPES = {
  Int32: { min: -2147483648n, max: 2147483647n },
  Int64: { min: -9223372036854775808n, max: 9223372036854775807n },
};

// Strings PowerShell converts to integers: thousands separators, hexadecimal, and decimal or
// exponent notation (rounded half to even). Probed with Windows PowerShell 5.1.
const DECIMAL_INTEGER_TEXT = /^[+-]?[0-9][0-9,]*$/u;
const HEX_INTEGER_TEXT = /^0x([0-9a-f]+)$/iu;
const REAL_TEXT = /^[+-]?(?:[0-9][0-9,]*\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?$/iu;

function convertIntegral(value, typeName) {
  const { min, max } = INTEGER_TYPES[typeName];
  const conversionError = (detail) => new Error(`Cannot convert value "${psString(value)}" to type "System.${typeName}". Error: "${detail}"`);
  const rangeMessage = `Value was either too large or too small for an ${typeName}.`;
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') {
    if (value < min || value > max) throw conversionError(rangeMessage);
    return Number(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw conversionError(rangeMessage);
    const rounded = Number.isInteger(value) ? value : roundHalfEven(value);
    if (rounded < Number(min) || rounded > Number(max)) {
      throw conversionError(typeName === 'Int64' && !Number.isInteger(value) ? 'Arithmetic operation resulted in an overflow.' : rangeMessage);
    }
    return rounded === 0 ? 0 : rounded;
  }
  if (typeof value === 'string') {
    if (value.length === 0) return 0;
    const text = netTrim(value);
    if (text.length === 0) throw conversionError('Index was outside the bounds of the array.');
    if (DECIMAL_INTEGER_TEXT.test(text)) {
      const parsed = BigInt(text.replaceAll(',', ''));
      if (parsed < min || parsed > max) throw conversionError(rangeMessage);
      return Number(parsed);
    }
    const hex = HEX_INTEGER_TEXT.exec(text);
    if (hex) {
      const bits = typeName === 'Int32' ? 32n : 64n;
      const parsed = BigInt(`0x${hex[1]}`);
      // PowerShell parses hexadecimal text as the unsigned type first (probed wording).
      if (parsed >= (1n << bits)) throw conversionError(`Value was either too large or too small for a U${typeName}.`);
      return Number(BigInt.asIntN(Number(bits), parsed));
    }
    if (REAL_TEXT.test(text)) {
      const parsed = Number(text.replaceAll(',', ''));
      const rounded = roundHalfEven(parsed);
      if (!Number.isFinite(parsed) || rounded < Number(min) || rounded > Number(max)) throw conversionError('Input string was not in a correct format.');
      return rounded === 0 ? 0 : rounded;
    }
    throw conversionError('Input string was not in a correct format.');
  }
  throw new Error(`Cannot convert the "${valueLabel(value)}" value of type "${typeLabel(value)}" to type "System.${typeName}".`);
}

/** [int]$value. */
export function psInt(value) { return convertIntegral(value, 'Int32'); }

/** [long]/[int64]$value. */
export function psLong(value) { return convertIntegral(value, 'Int64'); }

/** [double]$value. */
export function psDouble(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    if (value.length === 0) return 0;
    const text = netTrim(value);
    const hex = HEX_INTEGER_TEXT.exec(text);
    if (hex) return Number(BigInt(`0x${hex[1]}`));
    if (text.length > 0 && REAL_TEXT.test(text)) return Number(text.replaceAll(',', ''));
    throw new Error(`Cannot convert value "${value}" to type "System.Double". Error: "Input string was not in a correct format."`);
  }
  throw new Error(`Cannot convert the "${valueLabel(value)}" value of type "${typeLabel(value)}" to type "System.Double".`);
}

/** Parses a string the way a numeric -eq right-hand side is parsed; null when it is not a number. */
function numberFromString(text) {
  const trimmed = netTrim(text);
  if (trimmed.length === 0) return null;
  const hex = HEX_INTEGER_TEXT.exec(trimmed);
  if (hex) return Number(BigInt(`0x${hex[1]}`));
  if (!REAL_TEXT.test(trimmed)) return null;
  const parsed = Number(trimmed.replaceAll(',', ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function scalarEquals(left, right, caseSensitive) {
  if (left === null || left === undefined) return right === null || right === undefined;
  if (typeof left === 'string') {
    if (right === null || right === undefined) return false;
    const text = psString(right);
    return caseSensitive ? left === text : ordinalIgnoreCaseEquals(left, text);
  }
  if (typeof left === 'boolean') return left === psTruthy(right);
  if (typeof left === 'number' || typeof left === 'bigint') {
    const number = Number(left);
    if (right === null || right === undefined) return false;
    if (typeof right === 'boolean') return number === (right ? 1 : 0);
    if (typeof right === 'number' || typeof right === 'bigint') return number === Number(right);
    if (typeof right === 'string') {
      const parsed = numberFromString(right);
      return parsed !== null && parsed === number;
    }
    return false;
  }
  return left === right;
}

/** `$left -eq $right` as a condition (array left-hand sides filter, then IsTrue). */
export function psEq(left, right) {
  if (Array.isArray(left)) return psTruthy(left.filter((item) => scalarEquals(item, right, false)));
  return scalarEquals(left, right, false);
}

/** `$left -ne $right` as a condition. */
export function psNe(left, right) {
  if (Array.isArray(left)) return psTruthy(left.filter((item) => !scalarEquals(item, right, false)));
  return !scalarEquals(left, right, false);
}

/** `$left -ceq $right` as a condition. */
export function psCeq(left, right) {
  if (Array.isArray(left)) return psTruthy(left.filter((item) => scalarEquals(item, right, true)));
  return scalarEquals(left, right, true);
}

/** `$left -cne $right` as a condition. */
export function psCne(left, right) {
  if (Array.isArray(left)) return psTruthy(left.filter((item) => !scalarEquals(item, right, true)));
  return !scalarEquals(left, right, true);
}

/** `$collection -contains $value` (case-insensitive). */
export function psContains(collection, value) {
  return psArray(collection).some((item) => scalarEquals(item, value, false));
}

/** `$collection -ccontains $value`. */
export function psCContains(collection, value) {
  return psArray(collection).some((item) => scalarEquals(item, value, true));
}

/** Mandatory [string] parameter binding: '' and $null are refused with the PowerShell message. */
export function psMandatoryString(value, parameterName) {
  const text = psString(value);
  if (text.length === 0) throw new Error(`Cannot bind argument to parameter '${parameterName}' because it is an empty string.`);
  return text;
}

// ---------------------------------------------------------------------------------------------
// JSON (ConvertFrom-Json)
// ---------------------------------------------------------------------------------------------

/** A JSON number token kept as its source text (for byte-exact canonical rewrites). */
export class JsonNumber {
  constructor(raw) { this.raw = raw; }
  valueOf() { return Number(this.raw); }
  toJSON() { return Number(this.raw); }
}

const MAX_JSON_DEPTH = 100;

/**
 * Strict JSON parser that rejects object keys colliding case-insensitively, like ConvertFrom-Json in
 * Windows PowerShell 5.1 (same-case duplicates keep the last value, as there). With `ordered`, objects
 * are Maps (insertion order also for integer-like keys) and numbers are JsonNumber tokens.
 */
export function parseJsonText(text, { ordered = false } = {}) {
  const source = String(text);
  let index = 0;
  const fail = (message) => { throw new SyntaxError(`${message} (${index}): ${source.length > 200 ? `${source.slice(0, 200)}...` : source}`); };
  const skip = () => {
    while (index < source.length) {
      const code = source.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1; else break;
    }
  };
  const parseString = () => {
    index += 1;
    let result = '';
    let start = index;
    while (true) {
      if (index >= source.length) fail('Unterminated string passed in.');
      const code = source.charCodeAt(index);
      if (code === 0x22) { result += source.slice(start, index); index += 1; return result; }
      if (code < 0x20) fail('Invalid control character in string.');
      if (code !== 0x5c) { index += 1; continue; }
      result += source.slice(start, index);
      const escape = source[index + 1];
      if (escape === 'u') {
        const hex = source.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) fail('Unrecognized escape sequence.');
        result += String.fromCharCode(parseInt(hex, 16));
        index += 6;
      } else {
        const mapped = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[escape];
        if (mapped === undefined) fail('Unrecognized escape sequence.');
        result += mapped;
        index += 2;
      }
      start = index;
    }
  };
  const numberPattern = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const parseValue = (depth) => {
    skip();
    if (index >= source.length) fail('Invalid JSON primitive: .');
    const character = source[index];
    if (character === '{') {
      if (depth >= MAX_JSON_DEPTH) fail('RecursionLimit exceeded.');
      index += 1;
      const entries = [];
      const seen = new Map();
      skip();
      if (source[index] === '}') { index += 1; return buildObject(entries); }
      while (true) {
        skip();
        if (source[index] !== '"') fail("Invalid object passed in, member name expected.");
        const key = parseString();
        skip();
        if (source[index] !== ':') fail("Invalid object passed in, ':' or '}' expected.");
        index += 1;
        const value = parseValue(depth + 1);
        const folded = ordinalIgnoreCaseKey(key);
        if (seen.has(folded)) {
          const prior = seen.get(folded);
          if (prior !== key) throw new SyntaxError(`Cannot convert the JSON string because a dictionary that was converted from the string contains the duplicated keys '${prior}' and '${key}'.`);
          const existing = entries.findIndex(([name]) => name === key);
          entries[existing][1] = value;
        } else {
          seen.set(folded, key);
          entries.push([key, value]);
        }
        skip();
        if (source[index] === ',') { index += 1; continue; }
        if (source[index] === '}') { index += 1; return buildObject(entries); }
        fail("Invalid object passed in, ':' or '}' expected.");
      }
    }
    if (character === '[') {
      if (depth >= MAX_JSON_DEPTH) fail('RecursionLimit exceeded.');
      index += 1;
      const items = [];
      skip();
      if (source[index] === ']') { index += 1; return items; }
      while (true) {
        items.push(parseValue(depth + 1));
        skip();
        if (source[index] === ',') { index += 1; continue; }
        if (source[index] === ']') { index += 1; return items; }
        fail('Invalid array passed in, \',\' expected.');
      }
    }
    if (character === '"') return parseString();
    for (const [literal, value] of [['true', true], ['false', false], ['null', null]]) {
      if (source.startsWith(literal, index)) { index += literal.length; return value; }
    }
    numberPattern.lastIndex = index;
    const match = numberPattern.exec(source);
    if (!match) fail(`Invalid JSON primitive: ${source.slice(index).split(/[,}\]\s]/u)[0]}.`);
    index += match[0].length;
    const number = Number(match[0]);
    if (!Number.isFinite(number)) fail(`Invalid JSON primitive: ${match[0]}.`);
    return ordered ? new JsonNumber(match[0]) : number;
  };
  const buildObject = (entries) => {
    if (ordered) return new Map(entries);
    const result = {};
    for (const [key, value] of entries) {
      if (key === '__proto__') Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
      else result[key] = value;
    }
    return result;
  };
  skip();
  if (index >= source.length) return null;
  const value = parseValue(0);
  skip();
  if (index < source.length) fail('Invalid JSON primitive: .');
  return value;
}

/**
 * `$text | ConvertFrom-Json` for file content already decoded: a leading BOM is ignored, empty or
 * whitespace-only text yields null, keys colliding case-insensitively are refused.
 */
export function psParseJson(text) {
  let source = String(text);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  return parseJsonText(source);
}

// ---------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------

/** [DateTime]::UtcNow.ToString('o'): seven fraction digits and Z. */
export function dotnetUtcNow(date = new Date()) {
  return date.toISOString().replace(/\.(\d{3})Z$/u, '.$10000Z');
}

/** Get-Date -Format 'yyyy-MM-dd' in local time. */
export function localDateText(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'). */
export function compactUtcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/gu, '').replace('.', '');
}

/** [Guid]::NewGuid().ToString('N'). */
export function newGuidN() {
  return randomUUID().replaceAll('-', '');
}

// ---------------------------------------------------------------------------------------------
// Text decoding and hashing
// ---------------------------------------------------------------------------------------------

/**
 * Lenient decoding with BOM detection (StreamReader / Get-Content -Encoding UTF8 / ReadAllText):
 * UTF-8, UTF-16 LE/BE, and UTF-32 LE/BE byte-order marks are honoured and removed; everything else is
 * UTF-8 with replacement characters.
 */
export function readTextLenient(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const at = (offset) => buffer[offset];
  if (buffer.length >= 4 && at(0) === 0xff && at(1) === 0xfe && at(2) === 0 && at(3) === 0) return decodeUtf32(buffer.subarray(4), true);
  if (buffer.length >= 4 && at(0) === 0 && at(1) === 0 && at(2) === 0xfe && at(3) === 0xff) return decodeUtf32(buffer.subarray(4), false);
  if (buffer.length >= 3 && at(0) === 0xef && at(1) === 0xbb && at(2) === 0xbf) return new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(3));
  if (buffer.length >= 2 && at(0) === 0xff && at(1) === 0xfe) return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(buffer.subarray(2));
  if (buffer.length >= 2 && at(0) === 0xfe && at(1) === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    for (let index = 0; index + 1 < swapped.length; index += 2) {
      const first = swapped[index];
      swapped[index] = swapped[index + 1];
      swapped[index + 1] = first;
    }
    return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(swapped);
  }
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer);
}

function decodeUtf32(buffer, littleEndian) {
  let result = '';
  for (let offset = 0; offset + 3 < buffer.length; offset += 4) {
    const cp = littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
    result += cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '�' : String.fromCodePoint(cp);
  }
  if (buffer.length % 4 !== 0) result += '�';
  return result;
}

/**
 * Strict UTF-8 (`New-Object UTF8Encoding($false, $true)`). The BOM stays part of the text unless
 * `stripBom` is set. Throws a TypeError on invalid bytes.
 */
export function decodeUtf8Strict(bytes, { stripBom = false } = {}) {
  let buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (stripBom && buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) buffer = buffer.subarray(3);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
}

export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256Text(text) {
  return sha256Bytes(Buffer.from(String(text), 'utf8'));
}

/** SHA-256 (lowercase hex) of everything readable from an open descriptor. */
export function sha256Descriptor(descriptor) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  while (true) {
    const read = fs.readSync(descriptor, buffer, 0, buffer.length, null);
    if (read === 0) break;
    hash.update(buffer.subarray(0, read));
  }
  return hash.digest('hex');
}

export function sha256File(filePath) {
  const descriptor = fs.openSync(filePath, 'r');
  try {
    return sha256Descriptor(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Split-Path -Parent: '' at a root. */
export function parentPath(filePath) {
  const parent = path.dirname(filePath);
  return parent === filePath ? '' : parent;
}

/**
 * Walks from the first existing ancestor of `target` up to the file-system root and throws
 * `<messagePrefix><path>` at the first symbolic link or junction.
 */
export function assertNoReparseAncestors(target, messagePrefix) {
  let current = canonicalPath(target);
  while (!exists(current)) {
    const parent = parentPath(current);
    if (isNullOrWhiteSpace(parent) || ordinalIgnoreCaseEquals(parent, current)) break;
    current = parent;
  }
  while (!isNullOrWhiteSpace(current)) {
    if (exists(current) && isReparsePoint(current)) throw new Error(`${messagePrefix}${current}`);
    const parent = parentPath(current);
    if (isNullOrWhiteSpace(parent) || ordinalIgnoreCaseEquals(parent, current)) break;
    current = parent;
  }
}

/** Joins a root with a relative path written with either separator. */
export function joinRelative(root, relative) {
  return path.join(root, ...String(relative).split(/[\\/]/u));
}

/**
 * Write-PackageFileAtomic: writes `<path>.firstbrain-dev-overlay.tmp` (create-new, flushed), then
 * replaces the destination, or with `createOnly` creates it without ever replacing an existing file.
 * The deterministic temporary name lets recovery remove a half-written file; it is always deleted.
 */
export function writeFileAtomic(filePath, bytes, { createOnly = false } = {}) {
  const temporary = `${filePath}.firstbrain-dev-overlay.tmp`;
  if (exists(temporary) || isReparsePoint(temporary)) fs.rmSync(temporary, { force: true });
  try {
    const descriptor = fs.openSync(temporary, 'wx');
    try {
      fs.writeSync(descriptor, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (createOnly) {
      if (exists(filePath)) throw new Error(`Create-only destination already exists: ${filePath}`);
      renameNoReplace(temporary, filePath);
    } else {
      fs.renameSync(temporary, filePath);
    }
  } finally {
    if (exists(temporary)) fs.rmSync(temporary, { force: true });
  }
}

/**
 * Move-Item without -Force: moves `source` to `destination` and fails when the destination exists.
 * Uses a hard link (atomic create-only); file systems without hard links fall back to an exclusive copy.
 */
export function renameNoReplace(source, destination) {
  try {
    fs.linkSync(source, destination);
  } catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EINVAL'].includes(error?.code)) throw error;
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    const descriptor = fs.openSync(destination, 'r+');
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  }
  fs.unlinkSync(source);
}

/** CreateDirectory without -Force: true when created, false when it already exists. */
export function createDirectoryExclusive(directory) {
  try {
    fs.mkdirSync(directory);
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

/** Splits native command output into lines like PowerShell (CR, LF, or CRLF; no trailing empty line). */
export function splitOutputLines(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r\n|\r|\n/u);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function decodeOutput(value) {
  if (value === null || value === undefined) return '';
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
}

/** Runs a process synchronously; `{ exitCode, stdout, stderr, timedOut, error }`. */
export function runProcess(file, args = [], { cwd, env, timeoutMs, input, maxBuffer = 256 * 1024 * 1024, windowsVerbatimArguments = false } = {}) {
  const result = spawnSync(file, args, {
    cwd,
    env,
    input,
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
    windowsVerbatimArguments,
  });
  const timedOut = result.error?.code === 'ETIMEDOUT';
  return {
    exitCode: result.status ?? (result.signal ? 1 : null),
    stdout: decodeOutput(result.stdout),
    stderr: decodeOutput(result.stderr),
    timedOut,
    error: result.error && !timedOut ? result.error : undefined,
  };
}

// Arguments passed through cmd.exe are fixed tokens or provider names; anything else is refused.
const SAFE_CMD_ARGUMENT = /^[A-Za-z0-9._~-]+$/u;

/**
 * Runs an executable the way `& $executable @Arguments 2>&1` does: `.cmd`/`.bat` files go through
 * cmd.exe (required since Node 20.12), `.mjs`/`.js`/`.cjs` scripts run with the current Node.
 * Returns `{ exitCode, lines }` with stdout lines followed by stderr lines.
 */
export function runCommandLines(executable, args, { cwd, env } = {}) {
  let result;
  if (/\.(?:mjs|cjs|js)$/iu.test(executable)) {
    result = runProcess(process.execPath, [executable, ...args], { cwd, env });
  } else if (isWindows && /\.(?:cmd|bat)$/iu.test(executable)) {
    for (const argument of args) {
      if (!SAFE_CMD_ARGUMENT.test(argument)) throw new Error(`Unsafe command argument: ${argument}`);
    }
    const commandLine = `"${executable}"${args.map((argument) => ` ${argument}`).join('')}`;
    result = runProcess(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], { cwd, env, windowsVerbatimArguments: true });
  } else {
    result = runProcess(executable, args, { cwd, env });
  }
  if (result.error) throw result.error;
  return { exitCode: result.exitCode, lines: [...splitOutputLines(result.stdout), ...splitOutputLines(result.stderr)] };
}

/**
 * `git -C <root> <args> 2>&1` with the PowerShell helper contract: throws
 * `git <args> failed with exit code N: <output>` unless the exit code is allowed; `output` is the
 * trimmed stdout and stderr lines joined with '\n'.
 */
export function runGit(root, args, allowedExitCodes = [0], { env } = {}) {
  const result = runProcess('git', ['-C', root, ...args], { env });
  if (result.error?.code === 'ENOENT') throw new Error('Git is required but git.exe is not available on PATH.');
  if (result.error) throw result.error;
  const lines = [...splitOutputLines(result.stdout), ...splitOutputLines(result.stderr)];
  const exitCode = result.exitCode;
  if (!allowedExitCodes.includes(exitCode)) throw new Error(`git ${args.join(' ')} failed with exit code ${exitCode}: ${lines.join('\n')}`);
  return { exitCode, output: netTrim(lines.join('\n')) };
}

function pathExtensions() {
  if (!isWindows) return [''];
  return (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
}

/**
 * Get-Command lookup on PATH: for each directory in order, `name` + each PATHEXT extension and then
 * the bare name (Windows); on other systems an executable file named `name`. Null when absent.
 */
export function resolveExecutable(names) {
  const list = Array.isArray(names) ? names : [names];
  const directories = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const name of list) {
    const hasExtension = path.extname(name) !== '';
    for (const directory of directories) {
      const candidates = isWindows && !hasExtension ? [...pathExtensions().map((extension) => name + extension), name] : [name];
      for (const candidate of candidates) {
        const full = path.join(directory, candidate);
        if (!isFile(full)) continue;
        if (!isWindows) {
          try { fs.accessSync(full, fs.constants.X_OK); } catch { continue; }
        }
        return full;
      }
    }
  }
  return null;
}

/** Kills a process tree (taskkill /T /F on Windows, the process group elsewhere). */
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); }
  catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

/** Throws unless the running Node.js is 20.11 or later. */
export function assertNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 20 || (major === 20 && minor < 11)) throw new Error('Node.js 20.11 or later is required.');
}
