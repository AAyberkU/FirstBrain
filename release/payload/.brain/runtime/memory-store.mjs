import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readJson, transactionalWriteFiles } from './lib/atomic-write.mjs';
import { withFileLock } from './lib/file-lock.mjs';
import {
  CONTINUITY_END,
  CONTINUITY_MARKERS,
  CONTINUITY_START,
  containsAnyMarker,
  containsSummaryEntryPrefix,
  findMarkedBlock,
  SUMMARY_ENTRY_MARKER_SOURCE,
  summaryEntryMarker,
  summaryEntryMarkerPrefix,
} from './lib/identity.mjs';
import { assertSafePersistentText, validateSummary } from './lib/validate.mjs';

// Generated markers of both families are read (lib/identity.mjs); only `firstbrain` is written.
const GENERATED_START = CONTINUITY_START;
const GENERATED_END = CONTINUITY_END;
const ENTRY_MARKER = new RegExp(`^${SUMMARY_ENTRY_MARKER_SOURCE}\\r?$`, 'gmu');
const THREAD_ID = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const DEFAULT_COMPILE_SUMMARY_CHARACTERS = 48_000;

// Event ID prefix of the synthetic entries written by the bulk thread review
// (`thread-review.mjs`): `review:<plan digest>:<part digest>`. They only carry thread updates, so
// recent sessions leave them out and compilation never sends them to the model.
export const REVIEW_EVENT_PREFIX = 'review:';

// `memory/recent-sessions.md` is derived deterministically from validated daily entries (no model
// call): the RECENT_SESSION_LIMIT most recently active sessions within RECENT_SESSION_SCAN_DAYS days
// of the newest daily file, each as a title line, the first sentence of its latest entry, and the
// threads it opened or updated. Sessions whose entries carry no facts, decisions, or thread updates
// are skipped, and so are bulk thread-review entries. The window is anchored on daily file dates,
// never on the clock, so the same daily files always render the same bytes.
export const RECENT_SESSIONS_FILE = 'recent-sessions.md';
export const RECENT_SESSION_LIMIT = 10;
export const RECENT_SESSION_SCAN_DAYS = 14;
export const RECENT_SESSION_THREAD_LIMIT = 5;
const RECENT_SESSION_SENTENCE_CHARACTERS = 220;
const RECENT_SESSIONS_HEADING = '## Automatically generated recent sessions';
export const RECENT_SESSIONS_HEADER = [
  '# Recent Sessions',
  '',
  'The most recently active sessions, newest first, derived from the validated summaries in',
  '`memory/daily/`. Open the linked daily file for the full entries.',
  '',
].join('\n');
const DAILY_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/u;
const THREAD_UPDATE_LINE = /^- `([a-z0-9]+(?:[._-][a-z0-9]+)*)` — (?:(open|update): |(resolved)\s*$)/u;

// `options.secretsMode` is the vault's `secrets.mode` ('block' by default). In vault mode validated
// summaries are redacted (see validateSummary) and the content checks below do not reject credential
// patterns, so user-owned text around generated sections never blocks persistence.
function safetyOptions(options) {
  return { secretsMode: options?.secretsMode ?? 'block' };
}

function oneLine(value) {
  return value.replace(/\r?\n/g, ' ').trim();
}

function bullets(values) {
  return values.length ? values.map((value) => `- ${oneLine(value)}`).join('\n') : '- None recorded';
}

function threadBullets(values) {
  return values.length ? values.map((item) => `- \`${item.id}\` — ${oneLine(item.text)}`).join('\n') : '- None recorded';
}

function updateBullets(values) {
  return values.length ? values.map((item) => (
    item.operation === 'resolve'
      ? `- \`${item.id}\` — resolved`
      : `- \`${item.id}\` — ${item.operation}: ${oneLine(item.text)}`
  )).join('\n') : '- No thread changes';
}

function summaryBody(summary) {
  return [
    `## ${oneLine(summary.title)}`,
    '',
    `- Event ID: \`${summary.eventId}\``,
    `- Source digest: \`${summary.sourceDigest}\``,
    `- Tags: ${summary.tags.length ? summary.tags.map((tag) => `\`${tag}\``).join(', ') : 'none'}`,
    '',
    summary.summary.trim(),
    '',
    '### Explicit facts',
    '',
    bullets(summary.facts),
    '',
    '### Decisions',
    '',
    bullets(summary.decisions),
    '',
    '### Projects',
    '',
    bullets(summary.projects),
    '',
    '### People',
    '',
    bullets(summary.people),
    '',
    // Written only when the summarizer reported a rule candidate, so every other entry keeps its
    // exact earlier bytes.
    ...(summary.ruleCandidates?.length ? [RULE_CANDIDATES_HEADING, '', bullets(summary.ruleCandidates), ''] : []),
    '### Thread updates',
    '',
    updateBullets(summary.threadUpdates),
    '',
  ].join('\n');
}

export const RULE_CANDIDATES_HEADING = '### Rule candidates';

// The rule candidates of one parsed daily entry body (see summaryBody): the list items between the
// `### Rule candidates` heading and the `### Thread updates` heading that follows it. An entry
// without the section has none.
export function summaryEntryRuleCandidates(body) {
  const lines = String(body).split(/\r?\n/u);
  const threadsAt = lastIndexBefore(lines, '### Thread updates', lines.length);
  const at = lastIndexBefore(lines, RULE_CANDIDATES_HEADING, threadsAt < 0 ? lines.length : threadsAt);
  if (at < 0) return [];
  return lines.slice(at + 1, threadsAt < 0 ? lines.length : threadsAt)
    .filter((line) => line.startsWith('- ') && line.trim() !== '- None recorded')
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
}

function summaryEntry(summary) {
  const provenance = `eventId=${summary.eventId} sourceDigest=${summary.sourceDigest}`;
  return [
    summaryEntryMarker('begin', provenance),
    summaryBody(summary).trimEnd(),
    summaryEntryMarker('end', provenance),
    '',
  ].join('\n');
}

export function serializedValidatedSummaryEntryCharacters(input, options = {}) {
  return summaryEntry(validateSummary(input, safetyOptions(options))).length;
}

export function assertValidatedSummaryEntryWithinLimit(input, maximumCharacters = DEFAULT_COMPILE_SUMMARY_CHARACTERS, options = {}) {
  if (!Number.isInteger(maximumCharacters) || maximumCharacters < 1) throw new TypeError('Summary entry character limit must be a positive integer.');
  const summary = validateSummary(input, safetyOptions(options));
  const characters = summaryEntry(summary).length;
  if (characters > maximumCharacters) {
    throw new Error(`Serialized validated summary entry exceeds the ${maximumCharacters}-character compile batch limit.`);
  }
  return summary;
}

function generatedSection(body) {
  return `${GENERATED_START}\n${body.trim()}\n${GENERATED_END}`;
}

// A section of either marker family is replaced by a `firstbrain` section (self-heal).
function replaceGeneratedSection(existing, body) {
  const section = generatedSection(body);
  const found = findMarkedBlock(existing, CONTINUITY_MARKERS);
  if (found) {
    return `${existing.slice(0, found.start).trimEnd()}\n\n${section}${existing.slice(found.end)}`.trimEnd() + '\n';
  }
  if (containsAnyMarker(existing, CONTINUITY_MARKERS)) throw new Error('Generated continuity markers are incomplete.');
  return `${existing.trimEnd()}\n\n${section}\n`;
}

function lastIndexBefore(lines, heading, before) {
  for (let index = before - 1; index >= 0; index -= 1) {
    if (lines[index].trimEnd() === heading) return index;
  }
  return -1;
}

// Title, summary prose, recorded fact/decision counts, and thread updates of one parsed daily entry
// body (see summaryBody). The fixed trailing sections are located from the end so headings inside
// the summary prose never shift them.
export function summaryEntryOutline(body) {
  const lines = String(body).split(/\r?\n/u);
  const title = oneLine(/^## (.+)$/u.exec(lines[0] ?? '')?.[1] ?? '') || 'Untitled entry';
  const threadsAt = lastIndexBefore(lines, '### Thread updates', lines.length);
  const peopleAt = lastIndexBefore(lines, '### People', threadsAt);
  const projectsAt = lastIndexBefore(lines, '### Projects', peopleAt);
  const decisionsAt = lastIndexBefore(lines, '### Decisions', projectsAt);
  const factsAt = lastIndexBefore(lines, '### Explicit facts', decisionsAt);
  if ([threadsAt, peopleAt, projectsAt, decisionsAt, factsAt].some((index) => index < 0)) {
    return { title, prose: '', facts: 0, decisions: 0, threadUpdates: [] };
  }
  const tagsAt = lines.findIndex((line, index) => index < factsAt && line.startsWith('- Tags: '));
  const recorded = (from, to) => lines.slice(from + 1, to)
    .filter((line) => line.startsWith('- ') && line.trim() !== '- None recorded').length;
  return {
    title,
    prose: lines.slice(tagsAt >= 0 ? tagsAt + 1 : 1, factsAt).join('\n').trim(),
    facts: recorded(factsAt, decisionsAt),
    decisions: recorded(decisionsAt, projectsAt),
    threadUpdates: lines.slice(threadsAt + 1).flatMap((line) => {
      const match = THREAD_UPDATE_LINE.exec(line);
      return match ? [{ id: match[1], operation: match[3] ? 'resolve' : match[2] }] : [];
    }),
  };
}

// Session identity of a validated event ID. Both adapters write `<harness>:<sessionKey>:<digest>`;
// any other shape (older or external events) is its own one-entry session.
export function summarySessionIdentity(eventId) {
  const parts = String(eventId).split(':');
  if (parts.length >= 3 && parts.every(Boolean)) return { key: parts.slice(0, -1).join(':'), harness: parts[0] };
  return { key: `event:${eventId}`, harness: parts.length === 2 && parts[0] ? parts[0] : '' };
}

function shiftedDate(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function firstSentence(prose) {
  const text = oneLine(prose).replace(/\s+/gu, ' ').trim();
  if (!text) return '';
  let sentence = /^(.+?[.!?])(?=\s|$)/u.exec(text)?.[1] ?? text;
  if (sentence.length > RECENT_SESSION_SENTENCE_CHARACTERS) {
    const cut = sentence.lastIndexOf(' ', RECENT_SESSION_SENTENCE_CHARACTERS - 1);
    sentence = `${sentence.slice(0, cut > RECENT_SESSION_SENTENCE_CHARACTERS / 2 ? cut : RECENT_SESSION_SENTENCE_CHARACTERS - 1).trimEnd()}…`;
  }
  return sentence;
}

// Up to RECENT_SESSION_THREAD_LIMIT unique thread IDs the session opened or updated, most recent
// first; a thread whose latest change in the session is a resolve is left out.
function sessionThreadIds(entries) {
  const seen = new Set();
  const ids = [];
  for (const entry of [...entries].reverse()) {
    for (const update of [...entry.threadUpdates].reverse()) {
      if (seen.has(update.id)) continue;
      seen.add(update.id);
      if (update.operation !== 'resolve') ids.push(update.id);
    }
  }
  return ids.slice(0, RECENT_SESSION_THREAD_LIMIT);
}

function sessionBlock(session) {
  const first = session.entries[0];
  const last = session.entries.at(-1);
  const count = session.entries.length;
  const titles = count === 1 ? last.title
    : first.title === last.title ? `${last.title} (${count} parts)` : `${first.title} → ${last.title} (${count} parts)`;
  const lines = [['- ' + last.date, session.harness, titles, `[[memory/daily/${last.date}|daily]]`].filter(Boolean).join(' · ')];
  const sentence = firstSentence(last.prose);
  if (sentence) lines.push(`  ${sentence}`);
  const ids = sessionThreadIds(session.entries);
  if (ids.length) lines.push(`  Threads: ${ids.map((id) => `\`${id}\``).join(', ')}`);
  return lines.join('\n');
}

// Generated body of memory/recent-sessions.md from `documents` ([{ date, content }] daily files in
// any order). A daily file that does not parse as validated entries is skipped, so one damaged file
// never blocks summary persistence (Doctor reports it separately).
export function recentSessionsBody(documents, options = {}) {
  const dated = (Array.isArray(documents) ? documents : [])
    .filter((item) => /^\d{4}-\d{2}-\d{2}$/u.test(item?.date ?? '') && typeof item.content === 'string')
    .sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0));
  const sessions = new Map();
  let oldest = '';
  if (dated.length) oldest = shiftedDate(dated.at(-1).date, -(RECENT_SESSION_SCAN_DAYS - 1));
  let sequence = 0;
  for (const document of dated) {
    if (document.date < oldest) continue;
    let entries;
    try {
      entries = parseValidatedSummaryDocument(document.content, options);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.eventId.startsWith(REVIEW_EVENT_PREFIX)) continue;
      const identity = summarySessionIdentity(entry.eventId);
      const session = sessions.get(identity.key) ?? { harness: identity.harness, entries: [], last: 0 };
      session.entries.push({ ...summaryEntryOutline(entry.body), date: document.date });
      session.last = sequence;
      sequence += 1;
      sessions.set(identity.key, session);
    }
  }
  const ranked = [...sessions.values()]
    .filter((session) => session.entries.some((entry) => entry.facts > 0 || entry.decisions > 0 || entry.threadUpdates.length > 0))
    .sort((left, right) => right.last - left.last)
    .slice(0, RECENT_SESSION_LIMIT);
  if (ranked.length === 0) {
    return [RECENT_SESSIONS_HEADING, '', 'No validated session with facts, decisions, or thread updates was found in `memory/daily/`.'].join('\n');
  }
  return [
    RECENT_SESSIONS_HEADING,
    '',
    `Up to ${RECENT_SESSION_LIMIT} sessions active from ${oldest} through ${dated.at(-1).date}, newest first; sessions without facts, decisions, or thread updates are skipped.`,
    '',
    ...ranked.map(sessionBlock),
  ].join('\n');
}

// Daily files inside the recent-sessions window. `overrides` maps a date to content that replaces (or
// adds) that day's file, so persistence renders the bytes it is about to write.
async function recentDailyDocuments(root, overrides = new Map()) {
  let names = [];
  try {
    names = (await readdir(path.join(root, 'memory', 'daily'), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && DAILY_FILE.test(entry.name)).map((entry) => entry.name.slice(0, 10));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const dates = [...new Set([...names, ...overrides.keys()])].sort();
  if (dates.length === 0) return [];
  const oldest = shiftedDate(dates.at(-1), -(RECENT_SESSION_SCAN_DAYS - 1));
  return Promise.all(dates.filter((date) => date >= oldest).map(async (date) => ({
    date,
    content: overrides.has(date) ? overrides.get(date) : await readFile(path.join(root, 'memory', 'daily', `${date}.md`), 'utf8'),
  })));
}

// Complete memory/recent-sessions.md content for `existing` (text outside the generated markers is
// kept; an empty file gets the package header).
export function recentSessionsContent(existing, body) {
  return replaceGeneratedSection(existing || RECENT_SESSIONS_HEADER, body);
}

// Renders memory/recent-sessions.md for the vault's current daily files without writing anything.
// Used by the Fast data step that creates the file on existing installations.
export async function renderRecentSessions(vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  const safety = safetyOptions(options);
  const existing = await textOrEmpty(path.join(root, 'memory', RECENT_SESSIONS_FILE));
  const content = recentSessionsContent(existing, recentSessionsBody(await recentDailyDocuments(root), safety));
  assertSafePersistentText(content, 'recent-sessions continuity Markdown', safety);
  return content;
}

function threadsBody(activeThreads, summaries) {
  const latest = summaries.at(-1);
  return [
    '## Automatically generated active threads',
    '',
    `Merged transactionally through validated event \`${latest.eventId}\` on ${latest.date}.`,
    '',
    threadBullets(activeThreads),
  ].join('\n');
}

async function textOrEmpty(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function normalizedActiveThreads(value, options = {}) {
  if (!Array.isArray(value)) return [];
  const result = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !THREAD_ID.test(item.id) || seen.has(item.id)
      || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1_000) {
      throw new Error('Active thread state is invalid.');
    }
    assertSafePersistentText(item.text, `active thread ${item.id}`, safetyOptions(options));
    seen.add(item.id);
    result.push({ ...item, id: item.id, text: item.text });
  }
  return result.sort((left, right) => left.id.localeCompare(right.id));
}

export function mergeActiveThreads(existing, summariesOrUpdates, options = {}) {
  const merged = new Map(normalizedActiveThreads(existing, options).map((item) => [item.id, item]));
  const groups = Array.isArray(summariesOrUpdates) ? summariesOrUpdates : [];
  for (const group of groups) {
    const updates = Array.isArray(group?.threadUpdates) ? group.threadUpdates : [group];
    const metadata = Array.isArray(group?.threadUpdates)
      ? { lastEventId: group.eventId, lastSourceDigest: group.sourceDigest }
      : {};
    for (const update of updates) {
      if (!update || typeof update.id !== 'string') continue;
      if (update.operation === 'open') {
        // Opening an ID that is already active updates that thread instead of being dropped.
        merged.set(update.id, { ...(merged.get(update.id) ?? {}), id: update.id, text: update.text, ...metadata });
      } else if (update.operation === 'update') {
        if (merged.has(update.id)) merged.set(update.id, { ...merged.get(update.id), text: update.text, ...metadata });
      } else if (update.operation === 'resolve') {
        merged.delete(update.id);
      }
    }
  }
  return [...merged.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export function parseValidatedSummaryDocument(content, options = {}) {
  if (typeof content !== 'string') throw new TypeError('Validated summary document must be text.');
  const markers = [...content.matchAll(ENTRY_MARKER)];
  const prefixedLines = content.split(/\r?\n/u).filter((line) => containsSummaryEntryPrefix(line));
  if (prefixedLines.length !== markers.length) throw new Error('Validated summary entry delimiter is malformed.');
  if (markers.length % 2 !== 0) throw new Error('Validated summary entry delimiters are incomplete.');
  const entries = [];
  for (let index = 0; index < markers.length; index += 2) {
    const begin = markers[index];
    const end = markers[index + 1];
    if (begin[1] !== 'begin' || end[1] !== 'end' || begin[2] !== end[2] || begin[3] !== end[3]
      || summaryEntryMarkerPrefix(begin[0]) !== summaryEntryMarkerPrefix(end[0])) {
      throw new Error('Validated summary entry delimiter provenance does not match.');
    }
    const bodyStart = begin.index + begin[0].length;
    const body = content.slice(bodyStart, end.index).replace(/^\r?\n/u, '').replace(/\r?\n$/u, '');
    const eventLines = [...body.matchAll(/^- Event ID: `([^`]+)`\r?$/gmu)];
    const digestLines = [...body.matchAll(/^- Source digest: `([a-f0-9]{64})`\r?$/gmu)];
    const required = ['### Explicit facts', '### Decisions', '### Projects', '### People', '### Thread updates'];
    if (eventLines.length !== 1 || digestLines.length !== 1 || eventLines[0][1] !== begin[2]
      || digestLines[0][1] !== begin[3] || !required.every((heading) => body.includes(heading))) {
      throw new Error('Validated summary entry provenance or structure is invalid.');
    }
    assertSafePersistentText(body, 'validated summary entry', safetyOptions(options));
    entries.push({ eventId: begin[2], sourceDigest: begin[3], body });
  }
  return entries;
}

function memoryState(value, options = {}) {
  if (!value || ![1, 2].includes(value.schemaVersion)) throw new Error('Memory deduplication state is invalid.');
  return {
    schemaVersion: 2,
    eventIds: value.eventIds && typeof value.eventIds === 'object' ? value.eventIds : {},
    sourceDigests: value.sourceDigests && typeof value.sourceDigests === 'object' ? value.sourceDigests : {},
    activeThreads: normalizedActiveThreads(value.activeThreads ?? [], options),
  };
}

export async function readActiveThreads(vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  const maximumItems = options.maximumItems ?? 100;
  const maximumCharacters = options.maximumCharacters ?? 8_000;
  return withFileLock(root, 'validated-memory', async () => {
    const state = memoryState(await readJson(
      path.join(root, '.brain', 'runtime', 'state', 'memory-dedup.json'),
      { schemaVersion: 2, eventIds: {}, sourceDigests: {}, activeThreads: [] },
    ), options);
    const selected = [];
    let used = 0;
    for (const item of state.activeThreads) {
      const size = item.id.length + item.text.length;
      if (selected.length >= maximumItems || used + size > maximumCharacters) break;
      selected.push({ id: item.id, text: item.text });
      used += size;
    }
    return selected;
  }, options.lock);
}

function cursorContent(current, update) {
  if (!update || typeof update.sessionKey !== 'string' || !update.sessionKey
    || !update.cursor || typeof update.status !== 'string' || typeof update.sourceDigest !== 'string'
    || typeof update.updatedAt !== 'string') throw new TypeError('A complete cursor update is required.');
  if (current?.schemaVersion !== 2 || typeof current.sessions !== 'object' || current.sessions === null) {
    throw new Error('Invalid cursor state.');
  }
  return `${JSON.stringify({
    schemaVersion: 2,
    sessions: {
      ...current.sessions,
      [update.sessionKey]: {
        ...update.cursor,
        sourceDigest: update.sourceDigest,
        status: update.status,
        updatedAt: update.updatedAt,
      },
    },
  }, null, 2)}\n`;
}

// `options.dryRun` runs every read, validation, and render of the batch under the same lock but writes
// nothing; the result reports what a real run would accept and which paths it would write.
export async function persistValidatedSummaryBatch(vaultRoot, inputs, options = {}) {
  if (!Array.isArray(inputs)) throw new TypeError('Summary batch must be an array.');
  const safety = safetyOptions(options);
  const summaries = inputs.map((input) => assertValidatedSummaryEntryWithinLimit(
    input,
    options.maximumSerializedEntryCharacters ?? DEFAULT_COMPILE_SUMMARY_CHARACTERS,
    safety,
  ));
  const root = path.resolve(vaultRoot);
  const stateRelative = path.join('.brain', 'runtime', 'state', 'memory-dedup.json');
  const cursorRelative = path.join('.brain', 'runtime', 'state', 'plugin-cursors.json');

  const operation = () => withFileLock(root, 'validated-memory', async () => {
    const state = memoryState(await readJson(path.join(root, stateRelative), {
      schemaVersion: 2, eventIds: {}, sourceDigests: {}, activeThreads: [],
    }), safety);
    const accepted = [];
    const batchEvents = new Set();
    const batchDigests = new Set();
    for (const summary of summaries) {
      if (batchEvents.has(summary.eventId) || batchDigests.has(summary.sourceDigest)) {
        throw new Error('Summary batch contains duplicate event identity or source digest.');
      }
      batchEvents.add(summary.eventId);
      batchDigests.add(summary.sourceDigest);
      if (!state.eventIds[summary.eventId] && !state.sourceDigests[summary.sourceDigest]) accepted.push(summary);
    }

    const changes = [];
    const publicPaths = [];
    if (accepted.length) {
      const byDate = new Map();
      for (const summary of accepted) {
        if (!byDate.has(summary.date)) byDate.set(summary.date, []);
        byDate.get(summary.date).push(summary);
      }
      const dailyContents = new Map();
      for (const [date, dated] of byDate) {
        const dailyRelative = path.join('memory', 'daily', `${date}.md`);
        const existing = await textOrEmpty(path.join(root, dailyRelative));
        if (containsSummaryEntryPrefix(existing)) parseValidatedSummaryDocument(existing, safety);
        const header = existing.trimEnd() || `# Validated Session Summaries — ${date}`;
        const content = `${header}\n\n${dated.map(summaryEntry).join('\n').trimEnd()}\n`;
        parseValidatedSummaryDocument(content, safety);
        assertSafePersistentText(content, 'daily summary Markdown', safety);
        changes.push({ path: dailyRelative, content });
        publicPaths.push(dailyRelative);
        dailyContents.set(date, content);
      }

      // Recent sessions are re-derived from the daily files as they will be after this batch; the
      // full thread list lives only in threads.md.
      const activeThreads = mergeActiveThreads(state.activeThreads, accepted, safety);
      const recentRelative = path.join('memory', RECENT_SESSIONS_FILE);
      const threadsRelative = path.join('memory', 'threads.md');
      const [existingRecent, existingThreads, recentDocuments] = await Promise.all([
        textOrEmpty(path.join(root, recentRelative)),
        textOrEmpty(path.join(root, threadsRelative)),
        recentDailyDocuments(root, dailyContents),
      ]);
      const nextRecent = recentSessionsContent(existingRecent, recentSessionsBody(recentDocuments, safety));
      const nextThreads = replaceGeneratedSection(existingThreads || '# Active Threads\n', threadsBody(activeThreads, accepted));
      assertSafePersistentText(nextRecent, 'recent-sessions continuity Markdown', safety);
      assertSafePersistentText(nextThreads, 'threads continuity Markdown', safety);
      changes.push({ path: recentRelative, content: nextRecent }, { path: threadsRelative, content: nextThreads });
      publicPaths.push(recentRelative, threadsRelative);

      const recordedAt = options.recordedAt ?? new Date().toISOString();
      const nextState = {
        schemaVersion: 2,
        eventIds: { ...state.eventIds },
        sourceDigests: { ...state.sourceDigests },
        activeThreads,
      };
      for (const summary of accepted) {
        nextState.eventIds[summary.eventId] = { sourceDigest: summary.sourceDigest, recordedAt };
        nextState.sourceDigests[summary.sourceDigest] = { eventId: summary.eventId, recordedAt };
      }
      changes.push({ path: stateRelative, content: `${JSON.stringify(nextState, null, 2)}\n` });
    }

    if (options.cursorUpdate) {
      const current = await readJson(path.join(root, cursorRelative), { schemaVersion: 2, sessions: {} });
      changes.push({ path: cursorRelative, content: cursorContent(current, options.cursorUpdate) });
    }
    if (changes.length && options.dryRun !== true) await transactionalWriteFiles(root, changes, { ...options.transaction, ...safety });
    return {
      persisted: accepted.length > 0 && options.dryRun !== true,
      duplicate: summaries.length > 0 && accepted.length === 0,
      accepted: accepted.length,
      paths: [...new Set(publicPaths)],
    };
  }, options.lock);

  return options.cursorUpdate
    ? withFileLock(root, 'plugin-cursors', operation, options.cursorLock)
    : operation();
}

export async function persistValidatedSummary(vaultRoot, input, options = {}) {
  const result = await persistValidatedSummaryBatch(vaultRoot, [input], options);
  const summary = validateSummary(input, safetyOptions(options));
  return {
    ...result,
    path: path.join('memory', 'daily', `${summary.date}.md`),
  };
}
