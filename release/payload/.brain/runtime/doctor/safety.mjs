// Persistent-text safety checks used by the doctor and the checkpoint: the credential,
// hidden-reasoning, speaker-turn, and validated-summary rules of the 0.4.x doctor. The credential
// pattern is intentionally that subset (case-insensitive, no AWS key IDs or JWTs); the runtime's
// lib/validate.mjs keeps the stricter rules. Messages are doctor detail text.
import { escapeRegExp, NET_BOUNDARY, NET_LINE_END, NET_LINE_START, NET_SPACE } from './compat.mjs';
import { FAMILY_SOURCE, SUMMARY_ENTRY_PREFIXES, summaryEntryMarkerPrefix } from '../lib/identity.mjs';

const B = NET_BOUNDARY;
const S = NET_SPACE;

// $script:BrainCredentialPattern, matched with -match (IgnoreCase) and .NET \b and \s.
export const BRAIN_CREDENTIAL_PATTERN = new RegExp([
  '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----',
  `${B}sk-[a-zA-Z0-9_-]{16,}${B}`,
  `${B}github_pat_[a-zA-Z0-9_]{20,}${B}`,
  `${B}Bearer${S}+[a-zA-Z0-9._~+/-]{20,}`,
  `${B}(api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token)${S}*[:=]${S}*["']?[a-zA-Z0-9._~+/-]{12,}`,
].join('|'), 'iu');

// '(?im)<think>|</think>|chain[ -]of[ -]thought|^\s*(analysis|reasoning|scratchpad)\s*:'
const HIDDEN_REASONING = new RegExp(
  `<think>|</think>|chain[ -]of[ -]thought|${NET_LINE_START}${S}*(analysis|reasoning|scratchpad)${S}*:`,
  'iu',
);

// RegexOptions.IgnoreCase | ECMAScript | CultureInvariant: ASCII \b, \s, and \d, as in JavaScript
// without the u flag (\s spelled out because JavaScript \s is Unicode-aware even then).
const SPEAKER_LABEL = /\b(user|assistant|system|human|model|ai|speaker[ \f\n\r\t\v]*[0-9]+|q|a)[ \f\n\r\t\v]*:/gi;
const TURN_PUNCTUATION = new Set(['\n', '\r', '.', '!', '?', ';', ':', '>', '*', '•', '|', '+', '#', ')', '`', '"', '“', '”']);

function lineStart(content, index) {
  if (index <= 0) return 0;
  return Math.max(content.lastIndexOf('\n', index - 1), content.lastIndexOf('\r', index - 1)) + 1;
}

function turnPosition(content, index) {
  let position = index - 1;
  while (position >= 0 && (content[position] === ' ' || content[position] === '\t')) position -= 1;
  if (position < 0 || TURN_PUNCTUATION.has(content[position])) return true;
  if (content[position] === '-' && (position === 0 || ' \t\r\n'.includes(content[position - 1]))) return true;
  const start = lineStart(content, index);
  for (let cursor = start; cursor < index; cursor += 1) if (/\p{L}/u.test(content[cursor])) return false;
  return true;
}

// Get-BrainSpeakerTurnCount.
export function getBrainSpeakerTurnCount(content) {
  let count = 0;
  let countedLine = -1;
  for (const match of String(content).matchAll(SPEAKER_LABEL)) {
    const role = match[1];
    const first = role.slice(0, 1);
    const line = lineStart(content, match.index);
    const continuesTurns = line === countedLine && role.length > 1 && first !== first.toLowerCase();
    if (continuesTurns || turnPosition(content, match.index)) {
      count += 1;
      countedLine = line;
    }
  }
  return count;
}

export function containsBrainCredential(content) {
  return BRAIN_CREDENTIAL_PATTERN.test(String(content));
}

// Assert-BrainSafePersistentText: in vault mode credential patterns do not throw; the hidden-reasoning
// and transcript checks apply in both modes.
export function assertBrainSafePersistentText(content, name = 'persistent content', secretsMode = 'block') {
  const text = String(content);
  if (secretsMode === 'block' && BRAIN_CREDENTIAL_PATTERN.test(text)) {
    throw new Error(`${name} contains credential or private-key material.`);
  }
  if (HIDDEN_REASONING.test(text)) throw new Error(`${name} contains hidden-reasoning markers.`);
  if (getBrainSpeakerTurnCount(text) >= 2) throw new Error(`${name} contains transcript-shaped speaker turns.`);
}

const SUMMARY_MARKER = new RegExp(
  `${NET_LINE_START}<!-- ${FAMILY_SOURCE}:summary-entry:(begin|end) eventId=([a-z0-9:._-]{1,256}) sourceDigest=([a-f0-9]{64}) -->\\r?${NET_LINE_END}`,
  'gu',
);
export const SUMMARY_BEGIN_MARKER = new RegExp(
  `${NET_LINE_START}<!-- ${FAMILY_SOURCE}:summary-entry:begin eventId=([a-z0-9:._-]{1,256}) sourceDigest=([a-f0-9]{64}) -->\\r?${NET_LINE_END}`,
  'gu',
);
// Delimiters of both marker families are read (lib/identity.mjs); a pair must not mix families.
const SUMMARY_PREFIXES = SUMMARY_ENTRY_PREFIXES.map((prefix) => prefix.toLowerCase());

function countMatches(text, pattern) {
  return [...text.matchAll(pattern)].length;
}

// Assert-BrainValidatedSummaryDocument.
export function assertBrainValidatedSummaryDocument(content, secretsMode = 'block') {
  const text = String(content);
  assertBrainSafePersistentText(text, 'validated summary document', secretsMode);
  const prefixLines = text.split(/\r?\n/u).filter((line) => {
    const lower = line.toLowerCase();
    return SUMMARY_PREFIXES.some((prefix) => lower.includes(prefix));
  });
  const markers = [...text.matchAll(SUMMARY_MARKER)];
  if (prefixLines.length !== markers.length || markers.length % 2 !== 0) {
    throw new Error('Validated summary entry delimiters are malformed or incomplete.');
  }
  for (let index = 0; index < markers.length; index += 2) {
    const begin = markers[index];
    const end = markers[index + 1];
    if (begin[1].toLowerCase() !== 'begin' || end[1].toLowerCase() !== 'end'
      || begin[2].toLowerCase() !== end[2].toLowerCase() || begin[3].toLowerCase() !== end[3].toLowerCase()
      || summaryEntryMarkerPrefix(begin[0]) !== summaryEntryMarkerPrefix(end[0])) {
      throw new Error('Validated summary entry delimiter provenance does not match.');
    }
    const bodyStart = begin.index + begin[0].length;
    const body = text.slice(bodyStart, end.index);
    const eventPattern = new RegExp(`${NET_LINE_START}- Event ID: \`${escapeRegExp(begin[2])}\`\\r?${NET_LINE_END}`, 'gu');
    const digestPattern = new RegExp(`${NET_LINE_START}- Source digest: \`${escapeRegExp(begin[3])}\`\\r?${NET_LINE_END}`, 'gu');
    if (countMatches(body, eventPattern) !== 1 || countMatches(body, digestPattern) !== 1) {
      throw new Error('Validated summary entry provenance is invalid.');
    }
    for (const heading of ['### Explicit facts', '### Decisions', '### Projects', '### People', '### Thread updates']) {
      if (!body.includes(heading)) throw new Error('Validated summary entry structure is invalid.');
    }
  }
}
