// FirstBrain identity strings and the two marker families.
//
// Before 1.0.0 the package used a different identity. Every generated vault marker carries the product
// prefix (`<!-- firstbrain:<kind>:<edge> ... -->` in Markdown, `# firstbrain:<kind>:<edge>` in
// .gitignore), and the processed-daily ledger carries `firstbrain://processed-daily/v1`. Vaults
// upgraded from 0.4.x are rewritten once by the data step 2026-12-10-firstbrain-identity, but files
// restored from Git history, sync conflicts, or a partly failed manual edit can still hold the legacy
// `kilo-brain` family. Through all of 1.x every reader accepts both families and every writer emits
// only `firstbrain`; regenerated blocks replace a legacy block (self-heal), and append-only summary
// entries keep the family they were written with.
//
// This module owns every family string. It has no imports, so the doctor and the checkpoint (which
// otherwise load only .brain/runtime/doctor/ modules) and the package's data-step renderer can share
// it without loading the rest of the runtime.

export const PREFIX = 'firstbrain';
export const LEGACY_PREFIX = 'kilo-brain';
// Both families, the current one first. Both tokens are 10 bytes, so a rewrite never changes a
// file's size or any offset.
export const PREFIXES = Object.freeze([PREFIX, LEGACY_PREFIX]);
// Regular-expression source matching either family token (non-capturing).
export const FAMILY_SOURCE = '(?:firstbrain|kilo-brain)';

export const MARKER_KINDS = Object.freeze({
  summaryEntry: 'summary-entry',
  continuity: 'generated-continuity',
  person: 'generated-person',
  peopleIndex: 'generated-people-index',
  workspaceIgnore: 'workspace-independent',
});

// `<prefix>:<kind>:`, the token the runtime uses to recognize any marker of a kind.
export function markerFamily(kind, prefix = PREFIX) {
  return `${prefix}:${kind}:`;
}

// Every family token of a kind, the current one first.
export function markerFamilies(kind) {
  return PREFIXES.map((prefix) => markerFamily(kind, prefix));
}

export function htmlMarker(kind, edge, prefix = PREFIX) {
  return `<!-- ${prefix}:${kind}:${edge} -->`;
}

export function hashMarker(kind, edge, prefix = PREFIX) {
  return `# ${prefix}:${kind}:${edge}`;
}

// A start/end marker pair of one family: { prefix, start, end }.
function htmlPair(kind, prefix) {
  return Object.freeze({ prefix, start: htmlMarker(kind, 'start', prefix), end: htmlMarker(kind, 'end', prefix) });
}

function hashPair(kind, prefix) {
  return Object.freeze({ prefix, start: hashMarker(kind, 'start', prefix), end: hashMarker(kind, 'end', prefix) });
}

// Accepted marker pairs per block kind, the current family first. Writers use element 0.
export const CONTINUITY_MARKERS = Object.freeze(PREFIXES.map((prefix) => htmlPair(MARKER_KINDS.continuity, prefix)));
export const PERSON_MARKERS = Object.freeze(PREFIXES.map((prefix) => htmlPair(MARKER_KINDS.person, prefix)));
export const PEOPLE_INDEX_MARKERS = Object.freeze(PREFIXES.map((prefix) => htmlPair(MARKER_KINDS.peopleIndex, prefix)));
export const WORKSPACE_IGNORE_MARKERS = Object.freeze(PREFIXES.map((prefix) => hashPair(MARKER_KINDS.workspaceIgnore, prefix)));

export const CONTINUITY_START = CONTINUITY_MARKERS[0].start;
export const CONTINUITY_END = CONTINUITY_MARKERS[0].end;
export const PERSON_BLOCK_START = PERSON_MARKERS[0].start;
export const PERSON_BLOCK_END = PERSON_MARKERS[0].end;
export const PEOPLE_INDEX_START = PEOPLE_INDEX_MARKERS[0].start;
export const PEOPLE_INDEX_END = PEOPLE_INDEX_MARKERS[0].end;
export const WORKSPACE_IGNORE_START = WORKSPACE_IGNORE_MARKERS[0].start;
export const WORKSPACE_IGNORE_END = WORKSPACE_IGNORE_MARKERS[0].end;

// Validated daily summary entries.
export const SUMMARY_ENTRY_PREFIX = `<!-- ${markerFamily(MARKER_KINDS.summaryEntry)}`;
export const SUMMARY_ENTRY_PREFIXES = Object.freeze(PREFIXES.map((prefix) => `<!-- ${markerFamily(MARKER_KINDS.summaryEntry, prefix)}`));
// Groups: 1 edge (begin|end), 2 eventId, 3 sourceDigest. The family is non-capturing; use
// summaryEntryMarkerPrefix(match[0]) to read it.
export const SUMMARY_ENTRY_MARKER_SOURCE = `<!-- ${FAMILY_SOURCE}:summary-entry:(begin|end) eventId=([a-z0-9:._-]{1,256}) sourceDigest=([a-f0-9]{64}) -->`;
export const SUMMARY_ENTRY_BEGIN_SOURCE = `<!-- ${FAMILY_SOURCE}:summary-entry:begin eventId=([a-z0-9:._-]{1,256}) sourceDigest=([a-f0-9]{64}) -->`;

export function summaryEntryMarker(edge, provenance) {
  return `${SUMMARY_ENTRY_PREFIX}${edge} ${provenance} -->`;
}

// The family of a matched summary-entry marker (`firstbrain` or `kilo-brain`), or null.
export function summaryEntryMarkerPrefix(text) {
  const value = String(text);
  return PREFIXES.find((prefix) => value.startsWith(`<!-- ${prefix}:`)) ?? null;
}

// True when `line` contains a summary-entry prefix of either family (the runtime counts such a line
// as a delimiter; one that is not an exact marker makes the document malformed).
export function containsSummaryEntryPrefix(line) {
  const value = String(line);
  return SUMMARY_ENTRY_PREFIXES.some((prefix) => value.includes(prefix));
}

// True when `text` contains the family token of `kind` in either family.
export function containsMarkerFamily(text, kind) {
  const value = String(text);
  return markerFamilies(kind).some((family) => value.includes(family));
}

// True when `text` contains any family token of any kind (`firstbrain:<kind>:` or
// `kilo-brain:<kind>:`). Model-output guards use it so a model can never smuggle a marker of either
// family into persisted text.
export function containsAnyMarkerFamily(text) {
  const value = String(text);
  return Object.values(MARKER_KINDS).some((kind) => markerFamilies(kind).some((family) => value.includes(family)));
}

// The first and last index of a generated block of the given pairs: { start, end, pair } for the
// first family whose start and end markers both occur with start before end, else null. `start` is
// the index of the start marker and `end` the index just past the end marker.
export function findMarkedBlock(content, pairs) {
  const text = String(content);
  for (const pair of pairs) {
    const start = text.indexOf(pair.start);
    const end = text.indexOf(pair.end);
    if (start >= 0 && end > start) return { start, end: end + pair.end.length, pair };
  }
  return null;
}

// True when any start or end marker of the given pairs occurs in `content`.
export function containsAnyMarker(content, pairs) {
  const text = String(content);
  return pairs.some((pair) => text.includes(pair.start) || text.includes(pair.end));
}

// Processed-daily ledger identity.
export const PROCESSED_DAILY_SCHEMA = `${PREFIX}://processed-daily/v1`;
export const LEGACY_PROCESSED_DAILY_SCHEMA = `${LEGACY_PREFIX}://processed-daily/v1`;
export const PROCESSED_DAILY_SCHEMAS = Object.freeze([PROCESSED_DAILY_SCHEMA, LEGACY_PROCESSED_DAILY_SCHEMA]);

// ---------------------------------------------------------------------------------------------
// The identity data step (data-steps/2026-12-10-firstbrain-identity, operation identity-markers)
// ---------------------------------------------------------------------------------------------

export const IDENTITY_STEP_ID = '2026-12-10-firstbrain-identity';
export const IDENTITY_OPERATION = 'identity-markers';
export const IDENTITY_STEP_TARGETS = Object.freeze([
  'memory/daily/*.md',
  'memory/threads.md',
  'memory/recent-sessions.md',
  'memory/processed-daily.json',
  'people/*.md',
  '.gitignore',
]);
// The seeded comment of the payload .gitignore (rule G2), the only non-marker line the step rewrites.
export const SEEDED_GITIGNORE_COMMENT = '# FirstBrain local runtime state';
export const LEGACY_SEEDED_GITIGNORE_COMMENT = '# Kilo Brain local runtime state';
export const LEGACY_DISPLAY_NAME = 'Kilo Brain';
export const DISPLAY_NAME = 'FirstBrain';

const LEGACY_SUMMARY_LINE = new RegExp(`^<!-- ${LEGACY_PREFIX}:summary-entry:(?:begin|end) eventId=[a-z0-9:._-]{1,256} sourceDigest=[a-f0-9]{64} -->$`, 'u');
const NEW_SUMMARY_LINE = new RegExp(`^<!-- ${PREFIX}:summary-entry:(?:begin|end) eventId=[a-z0-9:._-]{1,256} sourceDigest=[a-f0-9]{64} -->$`, 'u');

// Rule of a vault-relative target path: 'daily' (S), 'continuity' (C), 'person' (P), 'people-index'
// (I), 'gitignore' (G1, G2), 'ledger' (L), or null for a path outside the step's targets. Matching
// is case-insensitive like the data-step globs; `*` never crosses '/'.
export function identityRuleOf(relativePath) {
  const value = String(relativePath).replaceAll('\\', '/');
  const lower = value.toLowerCase();
  if (/^memory\/daily\/[^/]*\.md$/u.test(lower)) return 'daily';
  if (lower === 'memory/threads.md' || lower === 'memory/recent-sessions.md') return 'continuity';
  if (lower === 'memory/processed-daily.json') return 'ledger';
  if (lower === 'people/_index.md') return 'people-index';
  if (/^people\/[^/]*\.md$/u.test(lower)) return 'person';
  if (lower === '.gitignore') return 'gitignore';
  return null;
}

// Exact legacy marker lines of a rule (without the line terminator and one trailing `\r`).
const LEGACY_EXACT_LINES = Object.freeze({
  continuity: [CONTINUITY_MARKERS[1].start, CONTINUITY_MARKERS[1].end],
  person: [PERSON_MARKERS[1].start, PERSON_MARKERS[1].end],
  'people-index': [PEOPLE_INDEX_MARKERS[1].start, PEOPLE_INDEX_MARKERS[1].end],
  gitignore: [WORKSPACE_IGNORE_MARKERS[1].start, WORKSPACE_IGNORE_MARKERS[1].end],
});

// The marker kind a legacy line may carry in each rule's files.
const RULE_KINDS = Object.freeze({
  daily: MARKER_KINDS.summaryEntry,
  continuity: MARKER_KINDS.continuity,
  person: MARKER_KINDS.person,
  'people-index': MARKER_KINDS.peopleIndex,
  gitignore: MARKER_KINDS.workspaceIgnore,
});

function stripLine(line, first) {
  let value = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (first && value.startsWith('﻿')) value = value.slice(1);
  return value;
}

// True when `line` (one trailing `\r` ignored) is an exact legacy marker line of `kind`
// (a MARKER_KINDS value).
export function isLegacyMarkerLine(line, kind) {
  const value = stripLine(String(line), false);
  if (kind === MARKER_KINDS.summaryEntry) return LEGACY_SUMMARY_LINE.test(value);
  const rule = Object.keys(RULE_KINDS).find((name) => RULE_KINDS[name] === kind);
  return rule !== undefined && LEGACY_EXACT_LINES[rule].includes(value);
}

function isLegacyRuleLine(rule, value) {
  if (rule === 'daily') return LEGACY_SUMMARY_LINE.test(value);
  return LEGACY_EXACT_LINES[rule]?.includes(value) ?? false;
}

// A line the runtime would treat as a marker of the rule's kind (or that looks like a legacy marker),
// so a legacy one that is not exact refuses the step instead of being left behind.
function isLegacyMarkerShaped(rule, value) {
  const trimmed = value.trim();
  if (rule === 'gitignore') {
    return trimmed.startsWith(`# ${LEGACY_PREFIX}:`) || trimmed.startsWith(`#${LEGACY_PREFIX}:`)
      || value.includes(markerFamily(MARKER_KINDS.workspaceIgnore, LEGACY_PREFIX));
  }
  if (trimmed.startsWith(`<!-- ${LEGACY_PREFIX}:`) || trimmed.startsWith(`<!--${LEGACY_PREFIX}:`)) return true;
  if (rule === 'daily') return value.includes(SUMMARY_ENTRY_PREFIXES[1]);
  if (rule === 'continuity') return value.includes(`<!-- ${markerFamily(MARKER_KINDS.continuity, LEGACY_PREFIX)}`);
  // The runtime recognizes person and people-index markers by their bare family token.
  if (rule === 'person' || rule === 'people-index') {
    return value.includes(markerFamily(MARKER_KINDS.person, LEGACY_PREFIX))
      || value.includes(markerFamily(MARKER_KINDS.peopleIndex, LEGACY_PREFIX));
  }
  return false;
}

// Marker lines of either family of a rule, in order: [{ line (1-based), prefix, edge, eventId,
// sourceDigest }]. Used to refuse a pair that mixes families.
function familyMarkerLines(rule, lines) {
  const markers = [];
  lines.forEach((raw, index) => {
    const value = stripLine(raw, index === 0);
    for (const prefix of PREFIXES) {
      if (rule === 'daily') {
        const pattern = prefix === PREFIX ? NEW_SUMMARY_LINE : LEGACY_SUMMARY_LINE;
        if (pattern.test(value)) {
          const parts = /summary-entry:(begin|end) eventId=(\S+) sourceDigest=(\S+) -->$/u.exec(value);
          markers.push({ line: index + 1, prefix, edge: parts[1], eventId: parts[2], sourceDigest: parts[3] });
        }
      } else if (RULE_KINDS[rule]) {
        const kind = RULE_KINDS[rule];
        const pair = rule === 'gitignore' ? hashPair(kind, prefix) : htmlPair(kind, prefix);
        if (value === pair.start) markers.push({ line: index + 1, prefix, edge: 'start' });
        else if (value === pair.end) markers.push({ line: index + 1, prefix, edge: 'end' });
      }
    }
  });
  return markers;
}

function mixedFamilyErrors(rule, markers) {
  const errors = [];
  const open = rule === 'daily' ? 'begin' : 'start';
  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index];
    const next = markers[index + 1];
    if (marker.edge === open && next && next.edge !== open && next.prefix !== marker.prefix) {
      errors.push(`lines ${marker.line} and ${next.line} form a marker pair that mixes the ${marker.prefix} and ${next.prefix} families`);
    }
  }
  return errors;
}

function rewriteLedgerText(text) {
  const token = JSON.stringify(LEGACY_PROCESSED_DAILY_SCHEMA);
  const count = text.split(token).length - 1;
  if (count === 0) return { content: text, changed: false, rewrites: 0, errors: [] };
  if (count !== 1) return { content: text, changed: false, rewrites: 0, errors: [`the legacy ledger identity occurs ${count} times`] };
  let prior;
  try {
    prior = JSON.parse(text.startsWith('﻿') ? text.slice(1) : text);
  } catch (error) {
    return { content: text, changed: false, rewrites: 0, errors: [`the ledger is not valid JSON: ${error.message}`] };
  }
  if (prior === null || typeof prior !== 'object' || Array.isArray(prior) || prior.$schema !== LEGACY_PROCESSED_DAILY_SCHEMA) {
    return { content: text, changed: false, rewrites: 0, errors: ['the legacy ledger identity is not the top-level $schema value'] };
  }
  const at = text.indexOf(token) + 1;
  const content = `${text.slice(0, at)}${PREFIX}${text.slice(at + LEGACY_PREFIX.length)}`;
  let next;
  try {
    next = JSON.parse(content.startsWith('﻿') ? content.slice(1) : content);
  } catch (error) {
    return { content: text, changed: false, rewrites: 0, errors: [`the rewritten ledger is not valid JSON: ${error.message}`] };
  }
  if (next.$schema !== PROCESSED_DAILY_SCHEMA || JSON.stringify(next.processed) !== JSON.stringify(prior.processed)
    || JSON.stringify(next.schemaVersion) !== JSON.stringify(prior.schemaVersion)
    || JSON.stringify(Object.keys(next)) !== JSON.stringify(Object.keys(prior))) {
    return { content: text, changed: false, rewrites: 0, errors: ['the rewritten ledger does not keep schemaVersion and processed'] };
  }
  return { content, changed: true, rewrites: 1, errors: [] };
}

function peopleStructureErrors(rule, content) {
  const errors = [];
  const kind = rule === 'people-index' ? MARKER_KINDS.peopleIndex : MARKER_KINDS.person;
  const foreign = rule === 'people-index' ? MARKER_KINDS.person : MARKER_KINDS.peopleIndex;
  if (containsMarkerFamily(content, foreign)) errors.push('the file contains a marker of another generated block');
  const lines = content.split('\n').map((line, index) => stripLine(line, index === 0));
  const starts = [];
  const ends = [];
  let tokens = 0;
  lines.forEach((value, index) => {
    if (containsMarkerFamily(value, kind)) tokens += 1;
    for (const prefix of PREFIXES) {
      if (value === htmlMarker(kind, 'start', prefix)) starts.push({ index, prefix });
      if (value === htmlMarker(kind, 'end', prefix)) ends.push({ index, prefix });
    }
  });
  if (tokens !== starts.length + ends.length) errors.push('a generated-block marker is not an exact whole line');
  const counts = `${starts.length}+${ends.length}`;
  if (counts !== '0+0' && counts !== '1+1') errors.push(`the generated block has ${starts.length} start and ${ends.length} end markers`);
  else if (counts === '1+1' && (starts[0].index > ends[0].index || starts[0].prefix !== ends[0].prefix)) {
    errors.push('the generated block markers are reordered or mix families');
  }
  return errors;
}

// Rewrites the legacy identity lines of one target file's text (decoded strict UTF-8, a byte order
// mark kept as U+FEFF). Returns { content, changed, rewrites, errors }: `errors` is non-empty when
// the file must refuse the whole step, and then `content` is the unchanged input. Only the 10-byte
// token of each matching line changes (legacy token -> `firstbrain`, legacy display name -> `FirstBrain`
// for the seeded .gitignore comment), so the size and every other byte are preserved. Summary-entry
// equivalence under the runtime parser is checked by the caller (the renderer), which can load the
// runtime; the structural checks here need no other module.
export function rewriteIdentityText(relativePath, text) {
  const rule = identityRuleOf(relativePath);
  if (rule === null) throw new Error(`${relativePath} is not a target of the identity step.`);
  if (typeof text !== 'string') throw new TypeError('Identity rewrite input must be text.');
  if (rule === 'ledger') return rewriteLedgerText(text);
  const lines = text.split('\n');
  const errors = [];
  let rewrites = 0;
  // Rule G2 applies only when the seeded comment occurs exactly once (a copied or duplicated line is
  // user text, so neither is rewritten).
  const seededLines = rule === 'gitignore' ? lines.filter((raw, index) => stripLine(raw, index === 0) === LEGACY_SEEDED_GITIGNORE_COMMENT).length : 0;
  const output = lines.map((raw, index) => {
    const value = stripLine(raw, index === 0);
    if (isLegacyRuleLine(rule, value)) {
      rewrites += 1;
      const at = raw.indexOf(LEGACY_PREFIX);
      return `${raw.slice(0, at)}${PREFIX}${raw.slice(at + LEGACY_PREFIX.length)}`;
    }
    if (rule === 'gitignore' && seededLines === 1 && value === LEGACY_SEEDED_GITIGNORE_COMMENT) {
      rewrites += 1;
      const at = raw.indexOf(LEGACY_DISPLAY_NAME);
      return `${raw.slice(0, at)}${DISPLAY_NAME}${raw.slice(at + LEGACY_DISPLAY_NAME.length)}`;
    }
    if (isLegacyMarkerShaped(rule, value)) errors.push(`line ${index + 1} contains a legacy marker that is not an exact ${rule} marker line`);
    return raw;
  });
  errors.push(...mixedFamilyErrors(rule, familyMarkerLines(rule, lines)));
  if (errors.length) return { content: text, changed: false, rewrites: 0, errors };
  const content = output.join('\n');
  if (rule === 'person' || rule === 'people-index') {
    const structure = peopleStructureErrors(rule, content);
    if (rewrites > 0 && structure.length) return { content: text, changed: false, rewrites: 0, errors: structure };
  }
  return { content, changed: content !== text, rewrites, errors: [] };
}

// Number of legacy identity lines (rules S, C, P, I, G1, and the ledger identity L; not the seeded
// comment G2) in one target file's text. The doctor's `Legacy identity markers` row sums this.
export function countLegacyIdentityLines(relativePath, text) {
  const rule = identityRuleOf(relativePath);
  if (rule === null || typeof text !== 'string') return 0;
  if (rule === 'ledger') {
    try {
      const value = JSON.parse(text.startsWith('﻿') ? text.slice(1) : text);
      return value?.$schema === LEGACY_PROCESSED_DAILY_SCHEMA ? 1 : 0;
    } catch {
      return 0;
    }
  }
  if (!text.includes(LEGACY_PREFIX)) return 0;
  return text.split('\n').filter((raw, index) => isLegacyRuleLine(rule, stripLine(raw, index === 0))).length;
}

// Re-checks a candidate against its prior text: equal length, and every differing character lies
// in a 10-character window where prior holds the legacy token (or the legacy display name for the seeded comment)
// and the candidate holds `firstbrain` (`FirstBrain`), on a line that satisfies the file's rule.
// Returns a list of problems (empty when the candidate is acceptable).
export function checkIdentityCandidate(relativePath, prior, candidate) {
  const rule = identityRuleOf(relativePath);
  if (rule === null) return [`${relativePath} is not a target of the identity step`];
  if (typeof prior !== 'string' || typeof candidate !== 'string') return ['prior and candidate must be text'];
  if (prior.length !== candidate.length) return ['the candidate changes the file length'];
  const problems = [];
  let index = 0;
  while (index < prior.length) {
    if (prior[index] === candidate[index]) {
      index += 1;
      continue;
    }
    const windowStart = [LEGACY_PREFIX, LEGACY_DISPLAY_NAME]
      .map((token) => prior.lastIndexOf(token, index))
      .find((at) => at >= 0 && at <= index && index < at + 10);
    const legacy = windowStart === undefined ? null : prior.slice(windowStart, windowStart + 10);
    const replacement = legacy === LEGACY_PREFIX ? PREFIX : legacy === LEGACY_DISPLAY_NAME ? DISPLAY_NAME : null;
    if (replacement === null || candidate.slice(windowStart, windowStart + 10) !== replacement) {
      problems.push(`unexpected change at character ${index}`);
      break;
    }
    const lineStart = prior.lastIndexOf('\n', windowStart) + 1;
    const lineEndAt = prior.indexOf('\n', windowStart);
    const line = prior.slice(lineStart, lineEndAt < 0 ? prior.length : lineEndAt);
    const value = stripLine(line, lineStart === 0);
    const ok = rule === 'ledger'
      ? prior.slice(windowStart - 1, windowStart + LEGACY_PROCESSED_DAILY_SCHEMA.length + 1) === JSON.stringify(LEGACY_PROCESSED_DAILY_SCHEMA)
      : replacement === DISPLAY_NAME
        ? rule === 'gitignore' && value === LEGACY_SEEDED_GITIGNORE_COMMENT
        : isLegacyRuleLine(rule, value);
    if (!ok) {
      problems.push(`a change at character ${index} is not on an identity line`);
      break;
    }
    index = windowStart + 10;
  }
  return problems;
}
