import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, readJson, transactionalWriteFiles } from './lib/atomic-write.mjs';
import { acquireFileLock, withFileLock } from './lib/file-lock.mjs';
import {
  LEGACY_PROCESSED_DAILY_SCHEMA,
  MARKER_KINDS,
  markerFamilies,
  PEOPLE_INDEX_MARKERS,
  PERSON_MARKERS,
  PROCESSED_DAILY_SCHEMA,
} from './lib/identity.mjs';
import { assertSafePersistentText, redactCredentials, validateKnowledge, validateKnowledgeKeywords, validateKnowledgeOperation, validatePersonName } from './lib/validate.mjs';

const PROCESSED_DAILY_RELATIVE = path.join('memory', 'processed-daily.json');
const EVENT_ID = /^[a-z0-9:._-]{1,256}$/u;
const SOURCE_DIGEST = /^[a-f0-9]{64}$/u;

// `options.secretsMode` is the vault's `secrets.mode` ('block' by default). In vault mode compiled
// operations are redacted during validation, generated blocks are redacted before they are written,
// and the content checks do not reject credential patterns in user-owned text around them.
function safetyOptions(options) {
  return { secretsMode: options?.secretsMode ?? 'block' };
}

function generatedText(text, safety) {
  return safety.secretsMode === 'vault' ? redactCredentials(text) : text;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizedTitle(value) {
  return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

function exactObjectKeys(value, expected, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} must be an object.`);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${name} has unexpected fields.`);
  }
}

function processedPair(value, name = 'processed daily entry') {
  exactObjectKeys(value, ['eventId', 'sourceDigest'], name);
  if (typeof value.eventId !== 'string' || !EVENT_ID.test(value.eventId)) throw new Error(`${name} eventId is invalid.`);
  if (typeof value.sourceDigest !== 'string' || !SOURCE_DIGEST.test(value.sourceDigest)) throw new Error(`${name} sourceDigest is invalid.`);
  return Object.freeze({ eventId: value.eventId, sourceDigest: value.sourceDigest });
}

export function validateProcessedDailyLedger(value) {
  exactObjectKeys(value, ['$schema', 'schemaVersion', 'processed'], 'Processed daily ledger');
  // The legacy (pre-1.0) identity is accepted; the normalized ledger and every write carry the
  // current one, so the next compile that records pairs rewrites it.
  if ((value.$schema !== PROCESSED_DAILY_SCHEMA && value.$schema !== LEGACY_PROCESSED_DAILY_SCHEMA) || value.schemaVersion !== 1 || !Array.isArray(value.processed)) {
    throw new Error('Processed daily ledger identity is invalid.');
  }
  const seen = new Set();
  const processed = value.processed.map((item, index) => {
    const pair = processedPair(item, `processed[${index}]`);
    const key = `${pair.eventId}\u0000${pair.sourceDigest}`;
    if (seen.has(key)) throw new Error('Processed daily ledger contains a duplicate exact pair.');
    seen.add(key);
    return pair;
  }).sort((left, right) => compareText(left.eventId, right.eventId) || compareText(left.sourceDigest, right.sourceDigest));
  return Object.freeze({ $schema: PROCESSED_DAILY_SCHEMA, schemaVersion: 1, processed: Object.freeze(processed) });
}

export function serializeProcessedDailyLedger(value) {
  return `${JSON.stringify(validateProcessedDailyLedger(value), null, 2)}\n`;
}

export async function readProcessedDailyLedger(vaultRoot) {
  const root = path.resolve(vaultRoot);
  return validateProcessedDailyLedger(await readJson(path.join(root, PROCESSED_DAILY_RELATIVE)));
}

export async function bootstrapProcessedDailyLedger(vaultRoot, processedEntries, options = {}) {
  if (!Array.isArray(processedEntries)) throw new TypeError('Processed daily bootstrap entries must be an array.');
  const root = path.resolve(vaultRoot);
  return withFileLock(root, 'compiled-knowledge', async () => {
    const target = path.join(root, PROCESSED_DAILY_RELATIVE);
    try {
      await readFile(target);
      throw new Error('Processed daily ledger already exists; bootstrap refuses replacement.');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const ledger = validateProcessedDailyLedger({
      $schema: PROCESSED_DAILY_SCHEMA,
      schemaVersion: 1,
      processed: processedEntries,
    });
    await transactionalWriteFiles(root, [{
      path: PROCESSED_DAILY_RELATIVE,
      content: serializeProcessedDailyLedger(ledger),
      expectedAbsent: true,
    }], options.transaction);
    return { path: PROCESSED_DAILY_RELATIVE, processed: ledger.processed.length };
  }, options.lock);
}

async function textOrDefault(filePath, fallback) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
}

const LEADING_HEADING = /^#[ \t]+([^\r\n]+?)[ \t]*(?:\r?\n|$)/u;
const SOURCE_DIGESTS_HEADING = /^##[ \t]+source digests[ \t]*\r?$/gimu;

// The runtime writes the title heading and the provenance footer of every compiled article itself, so
// a body that starts with a `# <same title>` heading (title compared like normalizedTitle) or ends with
// its own `## Source digests` section would duplicate them. Both are removed (repeatedly, so the result
// is stable) before persistence, each only when body text remains; every other byte is kept.
export function normalizeCompiledKnowledgeBody(title, body) {
  let text = String(body).trim();
  for (;;) {
    let next = text;
    const heading = LEADING_HEADING.exec(next);
    if (heading && normalizedTitle(heading[1]) === normalizedTitle(String(title))) {
      const rest = next.slice(heading[0].length).trim();
      if (rest) next = rest;
    }
    const sections = [...next.matchAll(SOURCE_DIGESTS_HEADING)];
    const last = sections[sections.length - 1];
    // Trailing means no heading of the same or a higher level follows it.
    if (last && !/^#{1,2}[ \t]/mu.test(next.slice(last.index + last[0].length))) {
      const rest = next.slice(0, last.index).trim();
      if (rest) next = rest;
    }
    if (next === text) return text;
    text = next;
  }
}

function articleMarkdown(article, date = new Date().toISOString().slice(0, 10)) {
  return [
    '---',
    `title: ${JSON.stringify(article.title)}`,
    `updated: ${date}`,
    'type: compiled-knowledge',
    `source-digests: [${article.sourceDigests.map((digest) => JSON.stringify(digest)).join(', ')}]`,
    `tags: [${article.tags.map((tag) => JSON.stringify(tag)).join(', ')}]`,
    // Optional sixth line; an article without keywords keeps the five-line frontmatter byte for byte.
    ...(article.keywords?.length ? [`keywords: [${article.keywords.map((item) => JSON.stringify(item)).join(', ')}]`] : []),
    '---',
    '',
    `# ${article.title.replace(/\r?\n/g, ' ')}`,
    '',
    normalizeCompiledKnowledgeBody(article.title, article.body),
    '',
    '## Source digests',
    '',
    ...article.sourceDigests.map((digest) => `- \`${digest}\``),
    '',
  ].join('\n');
}

function priorSourceDigests(content) {
  const match = content.match(/^source-digests:\s*\[(.*)\]\s*$/mu);
  if (!match) return [];
  try {
    const values = JSON.parse(`[${match[1]}]`);
    return Array.isArray(values) ? values.filter((value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)) : [];
  } catch {
    return [];
  }
}

function parseJsonLine(line, prefix, name) {
  if (!line.startsWith(prefix)) throw new Error(`Compiled knowledge ${name} metadata is malformed.`);
  try {
    return JSON.parse(line.slice(prefix.length));
  } catch (error) {
    throw new Error(`Compiled knowledge ${name} metadata is malformed.`, { cause: error });
  }
}

export function inspectCompiledKnowledge(content, options = {}) {
  if (typeof content !== 'string') throw new TypeError('Compiled knowledge content must be text.');
  const safety = safetyOptions(options);
  assertSafePersistentText(content, 'compiled knowledge content', safety);
  const normalized = content.replaceAll('\r\n', '\n');
  const closing = normalized.indexOf('\n---\n', 4);
  if (!normalized.startsWith('---\n') || closing < 0) throw new Error('Compiled knowledge frontmatter is malformed.');
  const frontmatter = normalized.slice(4, closing).split('\n');
  if ((frontmatter.length !== 5 && frontmatter.length !== 6)
    || (frontmatter.length === 6 && !frontmatter[5].startsWith('keywords: ['))
    || !frontmatter[1].startsWith('updated: ')
    || !/^\d{4}-\d{2}-\d{2}$/u.test(frontmatter[1].slice('updated: '.length))
    || frontmatter[2] !== 'type: compiled-knowledge'
    || !frontmatter[3].startsWith('source-digests: [')
    || !frontmatter[4].startsWith('tags: [')) {
    throw new Error('Compiled knowledge ownership metadata is malformed.');
  }
  const title = parseJsonLine(frontmatter[0], 'title: ', 'title');
  if (typeof title !== 'string' || !title || title.length > 200) throw new Error('Compiled knowledge title metadata is malformed.');
  let sourceDigests;
  let tags;
  try {
    sourceDigests = JSON.parse(frontmatter[3].slice('source-digests: '.length));
    tags = JSON.parse(frontmatter[4].slice('tags: '.length));
  } catch (error) {
    throw new Error('Compiled knowledge array metadata is malformed.', { cause: error });
  }
  validateKnowledge({ slug: 'metadata-check', title, body: 'metadata check', sourceDigests, tags }, safety);
  let keywords = [];
  if (frontmatter.length === 6) {
    let parsed;
    try {
      parsed = JSON.parse(frontmatter[5].slice('keywords: '.length));
    } catch (error) {
      throw new Error('Compiled knowledge keyword metadata is malformed.', { cause: error });
    }
    try {
      keywords = validateKnowledgeKeywords(parsed);
    } catch (error) {
      throw new Error('Compiled knowledge keyword metadata is malformed.', { cause: error });
    }
    // The runtime writes the line only for a non-empty, already normalized list.
    if (keywords.length === 0 || frontmatter[5] !== `keywords: [${keywords.map((item) => JSON.stringify(item)).join(', ')}]`) {
      throw new Error('Compiled knowledge keyword metadata is malformed.');
    }
  }
  const body = normalized.slice(closing + '\n---\n'.length);
  if (!body.startsWith(`\n# ${title.replace(/\r?\n/gu, ' ')}\n\n`)) throw new Error('Compiled knowledge heading is malformed.');
  const provenance = ['## Source digests', '', ...sourceDigests.map((item) => `- \`${item}\``), ''].join('\n');
  if (!body.endsWith(provenance)) throw new Error('Compiled knowledge provenance footer is malformed.');
  return Object.freeze({
    title, sourceDigests: Object.freeze([...sourceDigests]), tags: Object.freeze([...tags]), keywords: Object.freeze([...keywords]),
  });
}

// The article fields of a compiled note as an upsert would carry them: the body without the runtime
// title heading and provenance footer, plus the `updated` date. Re-upserting these fields on the same
// date reproduces the note byte for byte (unless body normalization removes a duplicated heading).
export function readCompiledKnowledgeArticle(content, options = {}) {
  const metadata = inspectCompiledKnowledge(content, options);
  const normalized = content.replaceAll('\r\n', '\n');
  const closing = normalized.indexOf('\n---\n', 4);
  const rest = normalized.slice(closing + '\n---\n'.length);
  const heading = `\n# ${metadata.title.replace(/\r?\n/gu, ' ')}\n\n`;
  const provenance = ['## Source digests', '', ...metadata.sourceDigests.map((item) => `- \`${item}\``), ''].join('\n');
  const body = rest.length >= heading.length + provenance.length ? rest.slice(heading.length, rest.length - provenance.length).trim() : '';
  return Object.freeze({
    title: metadata.title,
    body,
    sourceDigests: metadata.sourceDigests,
    tags: metadata.tags,
    keywords: metadata.keywords,
    updated: normalized.slice(4, closing).split('\n')[1].slice('updated: '.length),
  });
}

const DIGEST_ITEM = /^- `[a-f0-9]{64}`$/u;
const SOURCE_DIGESTS_LINE = /^##[ \t]+source digests[ \t]*$/iu;

// One removal step of withoutDuplicatedRuntimeSections on the note's lines (each may end with '\r'),
// as { kind, lines }, or undefined when nothing duplicates the runtime heading or footer.
function removeOneDuplicatedSection(lines, metadata) {
  const text = (index) => (lines[index] ?? '').replace(/\r$/u, '');
  const blank = (index) => text(index).trim() === '';
  // inspectCompiledKnowledge guarantees five frontmatter lines (six with keywords), the closing `---`
  // (index 6, or 7), a blank line, the runtime heading (index 8), and a blank line before the first body
  // line (index 10); `shift` moves each index by one when the keywords line is present. The content ends
  // with a newline, so the runtime footer is the last digest-count + 3 split lines.
  const shift = metadata.keywords?.length ? 1 : 0;
  const bodyStart = 10 + shift;
  const first = /^#[ \t]+(.+?)[ \t]*$/u.exec(text(bodyStart));
  if (first && normalizedTitle(first[1]) === normalizedTitle(metadata.title)) {
    let next = bodyStart + 1;
    while (next < lines.length && blank(next)) next += 1;
    return { kind: 'titleHeadings', lines: [...lines.slice(0, bodyStart), ...lines.slice(next)] };
  }
  const footer = lines.length - metadata.sourceDigests.length - 3;
  if (footer < bodyStart + 2 || text(footer) !== '## Source digests' || !blank(footer - 1)) return undefined;
  // A model-written section directly before the footer: its heading, then only digest items and blanks.
  let start = footer - 1;
  let digests = 0;
  while (start > bodyStart && (blank(start) || DIGEST_ITEM.test(text(start)))) {
    if (!blank(start)) digests += 1;
    start -= 1;
  }
  if (digests === 0 || start <= bodyStart || !SOURCE_DIGESTS_LINE.test(text(start))) return undefined;
  // Keep exactly one blank line between the remaining body and the runtime footer.
  return { kind: 'sourceDigestSections', lines: [...lines.slice(0, start), ...lines.slice(blank(start - 1) ? footer : footer - 1)] };
}

// Data-step helper for notes written before body normalization. It removes (1) body lines right after
// the runtime title heading that repeat the same title (compared like normalizedTitle), together with
// the blank lines that follow, and (2) a model-written `## Source digests` section of only digest list
// items that sits directly before the runtime provenance footer, keeping that footer. Every other byte
// (line endings included) is kept, the result passes inspectCompiledKnowledge, and running it again
// changes nothing. Throws for a note inspectCompiledKnowledge rejects; returns { changed: false } when
// nothing is duplicated or when a removal would leave the body empty.
export function withoutDuplicatedRuntimeSections(content, options = {}) {
  const metadata = inspectCompiledKnowledge(content, options);
  let lines = content.split('\n');
  const removed = { titleHeadings: 0, sourceDigestSections: 0 };
  for (;;) {
    const next = removeOneDuplicatedSection(lines, metadata);
    if (!next) break;
    if (readCompiledKnowledgeArticle(next.lines.join('\n'), options).body === '') break;
    removed[next.kind] += 1;
    lines = next.lines;
  }
  const result = lines.join('\n');
  return { changed: result !== content, content: result, removed };
}

function contentSha256(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const CONCEPT_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
const REVIEW_EVENT_PREFIX = 'review:';

// Every file of knowledge/concepts/ named like a slug: valid automation-owned notes (slug -> metadata,
// content, and content SHA-256) and the slugs of files inspectCompiledKnowledge rejects (user-owned or
// malformed; never overwritten or retired). Normalized titles of valid notes must be unique.
export async function readCompiledKnowledgeCatalog(vaultRoot, options = {}) {
  const safety = safetyOptions(options);
  const conceptsRoot = path.join(path.resolve(vaultRoot), 'knowledge', 'concepts');
  let names = [];
  try {
    names = (await readdir(conceptsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && CONCEPT_FILE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const notes = new Map();
  const invalid = new Set();
  const titleOwners = new Map();
  for (const name of names) {
    const slug = name.slice(0, -3);
    const content = await textOrDefault(path.join(conceptsRoot, name), '');
    let metadata;
    try { metadata = inspectCompiledKnowledge(content, safety); }
    catch { invalid.add(slug); continue; }
    const identity = normalizedTitle(metadata.title);
    if (titleOwners.has(identity)) throw new Error(`Existing compiled knowledge titles are not unique: ${metadata.title}`);
    titleOwners.set(identity, slug);
    notes.set(slug, { metadata, content, contentSha256: contentSha256(content) });
  }
  return { notes, invalid, titleOwners };
}

// Recorded provenance for a knowledge review: every source digest of a current compiled note plus every
// source digest the processed-daily ledger records for a compiled summary (bulk thread-review entries
// carry no knowledge and are excluded). A review may cite only these digests, never invented ones.
export function recordedKnowledgeSourceDigests(catalog, ledger) {
  const recorded = new Set();
  for (const item of ledger.processed) if (!item.eventId.startsWith(REVIEW_EVENT_PREFIX)) recorded.add(item.sourceDigest);
  for (const note of catalog.notes.values()) for (const item of note.metadata.sourceDigests) recorded.add(item);
  return recorded;
}

function retirementPrecondition(retirementContext, slug) {
  if (!(retirementContext instanceof Map) || !retirementContext.has(slug)) {
    throw new Error(`Compiled knowledge retirement was not supplied in compiled context: ${slug}`);
  }
  const value = retirementContext.get(slug);
  if (!value || typeof value !== 'object' || typeof value.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.contentSha256)) {
    throw new Error(`Compiled knowledge retirement precondition is invalid: ${slug}`);
  }
  return value;
}

function existingMutationPrecondition(existingContext, slug) {
  if (!(existingContext instanceof Map) || !existingContext.has(slug)) {
    throw new Error(`Existing compiled knowledge was not supplied in full context: ${slug}`);
  }
  const value = existingContext.get(slug);
  if (!value || typeof value !== 'object' || typeof value.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.contentSha256)) {
    throw new Error(`Existing compiled knowledge context precondition is invalid: ${slug}`);
  }
  return value;
}

export async function persistCompiledKnowledge(vaultRoot, input, options = {}) {
  const result = await persistCompiledKnowledgeOperations(vaultRoot, [{ type: 'upsert-knowledge', article: input }], options);
  return {
    persisted: result.persisted,
    articlePath: result.articlePaths[0],
    indexPath: result.indexPath,
  };
}

export async function persistCompiledKnowledgeOperations(vaultRoot, inputs, options = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new TypeError('At least one compiled knowledge operation is required.');
  return persistCompiledKnowledgePlan(vaultRoot, inputs, [], options);
}

export async function persistCompiledKnowledgeBatch(vaultRoot, inputs, processedEntries, options = {}) {
  if (!Array.isArray(inputs)) throw new TypeError('Compiled knowledge operations must be an array.');
  if (!Array.isArray(processedEntries) || processedEntries.length === 0) {
    throw new TypeError('A compiled batch requires at least one processed daily entry.');
  }
  return persistCompiledKnowledgePlan(vaultRoot, inputs, processedEntries, {
    ...options,
    requireExistingContext: true,
  });
}

// Manual knowledge review (`.brain/runtime/knowledge-review.mjs`): the reviewed operations persist
// through the same plan as compilation, without a model, a processed-daily pair, or person
// operations. `options.preconditions` maps every existing slug the review upserts or retires to the
// content SHA-256 the review was planned against ({ contentSha256 }); a new slug must still be absent.
// Source digests must be recorded provenance (recordedKnowledgeSourceDigests) and are written exactly
// as given, so an undo review restores the prior digests. Upserts whose bytes would not change are
// left out. `options.dryRun` validates and plans everything under the lock and writes nothing;
// `options.articleDate` is the `updated` date of written notes. `options.archivePaths` (slug -> vault-
// relative POSIX path under `archive/`, ending in `.md`) keeps a byte-exact copy of each retired note
// there, written in the same transaction as the retirement (the path must still be absent).
export async function persistKnowledgeReview(vaultRoot, inputs, options = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new TypeError('A knowledge review requires at least one operation.');
  if (!(options.preconditions instanceof Map)) throw new TypeError('A knowledge review requires content preconditions.');
  const { preconditions, ...rest } = options;
  return persistCompiledKnowledgePlan(vaultRoot, inputs, [], {
    ...rest,
    review: true,
    requireExistingContext: true,
    existingContext: preconditions,
    retirementContext: preconditions,
    allowedSourceDigests: undefined,
    personContext: undefined,
  });
}

// The `updated` date written for a slug: `options.articleDates` (slug -> YYYY-MM-DD, used by the keyword
// backfill so a keyword-only change keeps the note's date), else `options.articleDate`, else today.
function articleDateFor(options, slug) {
  const date = options.articleDates instanceof Map ? options.articleDates.get(slug) : undefined;
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(date) ? date : options.articleDate;
}

async function persistCompiledKnowledgePlan(vaultRoot, inputs, processedEntries, options = {}) {
  const safety = safetyOptions(options);
  const review = options.review === true;
  const operations = inputs.map((input) => validateKnowledgeOperation(input, safety));
  const suppliedPairs = processedEntries.map((item, index) => processedPair(item, `processedEntries[${index}]`));
  const suppliedPairKeys = new Set();
  for (const pair of suppliedPairs) {
    const key = `${pair.eventId}\u0000${pair.sourceDigest}`;
    if (suppliedPairKeys.has(key)) throw new Error('Compiled batch contains a duplicate processed daily pair.');
    suppliedPairKeys.add(key);
  }
  const personOperations = operations.filter((operation) => operation.type === 'upsert-person');
  if (review && personOperations.length) throw new Error('A knowledge review accepts only upsert-knowledge and retire-knowledge operations.');
  const personIdentities = new Set();
  for (const operation of personOperations) {
    const identity = personIdentity(operation.person.name);
    if (personIdentities.has(identity)) throw new Error(`Duplicate person in compiled operations: ${operation.person.name}`);
    personIdentities.add(identity);
    if (options.allowedSourceDigests instanceof Set && operation.person.sourceDigests.some((item) => !options.allowedSourceDigests.has(item))) {
      throw new Error(`Person source digest is not allowlisted: ${operation.person.name}`);
    }
  }
  const knowledgeOperations = operations.filter((operation) => operation.type !== 'upsert-person');
  const slugs = new Set();
  const retiring = new Set();
  const upsertTitles = new Map();
  for (const operation of knowledgeOperations) {
    const slug = operation.type === 'upsert-knowledge' ? operation.article.slug : operation.slug;
    if (slugs.has(slug)) throw new Error(`Duplicate compiled knowledge slug: ${slug}`);
    slugs.add(slug);
    if (operation.type === 'upsert-knowledge' && options.allowedSourceDigests instanceof Set
      && operation.article.sourceDigests.some((item) => !options.allowedSourceDigests.has(item))) {
      throw new Error(`Compiled knowledge source digest is not allowlisted: ${slug}`);
    }
    if (operation.type === 'retire-knowledge') {
      retirementPrecondition(options.retirementContext, slug);
      retiring.add(slug);
    } else {
      upsertTitles.set(slug, normalizedTitle(operation.article.title));
    }
  }
  const root = path.resolve(vaultRoot);
  const indexRelative = path.join('knowledge', 'index.md');
  return withFileLock(root, 'compiled-knowledge', async () => {
    const ledger = await readProcessedDailyLedger(root);
    const priorPairKeys = new Set(ledger.processed.map((item) => `${item.eventId}\u0000${item.sourceDigest}`));
    if (suppliedPairs.some((item) => priorPairKeys.has(`${item.eventId}\u0000${item.sourceDigest}`))) {
      throw new Error('Compiled batch contains an already processed daily pair.');
    }
    const indexPath = path.join(root, indexRelative);
    const existingIndex = await textOrDefault(indexPath, '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
    const lines = existingIndex.replace(/\s+$/u, '').split(/\r?\n/u);
    const catalog = await readCompiledKnowledgeCatalog(root, safety);
    const existingTitleOwners = catalog.titleOwners;
    if (review) {
      const recorded = recordedKnowledgeSourceDigests(catalog, ledger);
      for (const operation of knowledgeOperations) {
        if (operation.type === 'upsert-knowledge' && operation.article.sourceDigests.some((item) => !recorded.has(item))) {
          throw new Error(`Knowledge review source digest is not recorded provenance: ${operation.article.slug}`);
        }
      }
    }
    const proposedTitles = new Map([...catalog.notes].map(([slug, item]) => [slug, normalizedTitle(item.metadata.title)]));
    for (const operation of knowledgeOperations) {
      const slug = operation.type === 'upsert-knowledge' ? operation.article.slug : operation.slug;
      if (operation.type === 'retire-knowledge') {
        proposedTitles.delete(slug);
        continue;
      }
      const identity = normalizedTitle(operation.article.title);
      const existingOwner = existingTitleOwners.get(identity);
      // A title stays taken unless the same plan retires its owner or renames it to another title.
      if (existingOwner && existingOwner !== slug && !retiring.has(existingOwner)
        && (!upsertTitles.has(existingOwner) || upsertTitles.get(existingOwner) === identity)) {
        throw new Error(`Compiled knowledge title conflicts with existing catalog identity: ${operation.article.title}`);
      }
      proposedTitles.set(slug, identity);
    }
    const proposedOwners = new Map();
    for (const [slug, identity] of proposedTitles) {
      if (proposedOwners.has(identity) && proposedOwners.get(identity) !== slug) {
        throw new Error(`Compiled knowledge operation titles are not unique: ${identity}`);
      }
      proposedOwners.set(identity, slug);
    }
    const articleChanges = [];
    const archiveChanges = [];
    const archivedPaths = [];
    const articlePaths = [];
    const upsertedPaths = [];
    const createdPaths = [];
    const updatedPaths = [];
    const unchangedPaths = [];
    const retiredPaths = [];
    for (const operation of knowledgeOperations) {
      const slug = operation.type === 'upsert-knowledge' ? operation.article.slug : operation.slug;
      const articleRelative = path.join('knowledge', 'concepts', `${slug}.md`);
      const existingArticle = await textOrDefault(path.join(root, articleRelative), '');
      articlePaths.push(articleRelative);
      if (operation.type === 'retire-knowledge') {
        if (!existingArticle) throw new Error(`Compiled knowledge retirement target does not exist: ${articleRelative}`);
        const precondition = retirementPrecondition(options.retirementContext, slug);
        if (contentSha256(existingArticle) !== precondition.contentSha256) {
          throw new Error(`Compiled knowledge retirement precondition changed: ${articleRelative}`);
        }
        const metadata = inspectCompiledKnowledge(existingArticle, safety);
        const target = `concepts/${slug}.md`;
        const matches = lines.map((line, index) => ({ line, index })).filter((item) => item.line.includes(target));
        const canonical = `- [${metadata.title.replace(/\r?\n/gu, ' ')}](concepts/${slug}.md)`;
        if (matches.length > 1 || (matches.length === 1 && matches[0].line !== canonical)) {
          throw new Error(`Compiled knowledge index link is ambiguous or noncanonical: ${slug}`);
        }
        if (matches.length === 1) {
          const at = matches[0].index;
          lines.splice(at, 1);
          // Index links are separated by blank lines; drop the blank line the removed link leaves doubled.
          if (at > 0 && lines[at - 1] === '' && lines[at] === '') lines.splice(at, 1);
        }
        articleChanges.push({ path: articleRelative, delete: true, expectedSha256: precondition.contentSha256 });
        retiredPaths.push(articleRelative);
        const archiveTarget = review && options.archivePaths instanceof Map ? options.archivePaths.get(slug) : undefined;
        if (archiveTarget !== undefined) {
          if (typeof archiveTarget !== 'string' || !/^archive\/(?:[^/\\:*?"<>|\u0000-\u001f]+\/)*[^/\\:*?"<>|\u0000-\u001f]+\.md$/u.test(archiveTarget)
            || archiveTarget.split('/').some((part) => part === '.' || part === '..')) {
            throw new Error(`Knowledge review archive path is invalid: ${slug}`);
          }
          const archiveRelative = path.join(...archiveTarget.split('/'));
          archiveChanges.push({ path: archiveRelative, content: existingArticle, expectedAbsent: true });
          archivedPaths.push(archiveRelative);
        }
        continue;
      }

      let article = operation.article;
      let priorMetadata;
      if (existingArticle) {
        try {
          priorMetadata = inspectCompiledKnowledge(existingArticle, safety);
        } catch (error) {
          throw new Error(`Refusing to overwrite a non-compiled knowledge file: ${articleRelative}`, { cause: error });
        }
        let writePrecondition;
        if (options.requireExistingContext) {
          writePrecondition = existingMutationPrecondition(options.existingContext, slug);
          if (contentSha256(existingArticle) !== writePrecondition.contentSha256) {
            throw new Error(`Existing compiled knowledge context precondition changed: ${articleRelative}`);
          }
        }
        // Compilation keeps every historical digest; a review writes exactly the recorded digests it cites.
        if (!review) {
          const preserved = priorSourceDigests(existingArticle);
          article = validateKnowledge({
            ...article,
            sourceDigests: [...new Set([...preserved, ...article.sourceDigests])],
          }, safety);
        }
        // Keywords: an upsert without them (or a compile upsert with an empty list) keeps the note's
        // current keywords; a review that lists them, even as [], writes exactly that list.
        if (priorMetadata.keywords.length && (article.keywords === undefined || (!review && article.keywords.length === 0))) {
          article = { ...article, keywords: priorMetadata.keywords };
        }
        const articleContent = generatedText(articleMarkdown(article, articleDateFor(options, slug)), safety);
        assertSafePersistentText(articleContent, `compiled article ${article.slug}`, safety);
        upsertedPaths.push(articleRelative);
        if (review && articleContent === existingArticle) {
          unchangedPaths.push(articleRelative);
        } else {
          articleChanges.push({ path: articleRelative, content: articleContent, ...(writePrecondition ? { expectedSha256: writePrecondition.contentSha256 } : {}) });
          updatedPaths.push(articleRelative);
        }
      } else {
        // A note the review was planned against has disappeared (for example a compile retired it).
        if (review && options.existingContext.has(slug)) {
          throw new Error(`Existing compiled knowledge context precondition changed: ${articleRelative}`);
        }
        const articleContent = generatedText(articleMarkdown(article, articleDateFor(options, slug)), safety);
        assertSafePersistentText(articleContent, `compiled article ${article.slug}`, safety);
        articleChanges.push({ path: articleRelative, content: articleContent, expectedAbsent: true });
        upsertedPaths.push(articleRelative);
        createdPaths.push(articleRelative);
      }
      const link = `- [${article.title.replace(/\r?\n/g, ' ')}](concepts/${article.slug}.md)`;
      const target = `concepts/${article.slug}.md`;
      const linkMatches = lines.map((line, index) => ({ line, index })).filter((item) => item.line.includes(target));
      if (priorMetadata && priorMetadata.title !== article.title) {
        const priorLink = `- [${priorMetadata.title.replace(/\r?\n/gu, ' ')}](${target})`;
        if (linkMatches.length !== 1 || linkMatches[0].line !== priorLink) {
          throw new Error(`Compiled knowledge title update requires exactly one canonical old index link: ${article.slug}`);
        }
        lines[linkMatches[0].index] = link;
      } else if (linkMatches.length === 0) {
        const connections = lines.findIndex((line) => line.trim() === '## Connections');
        const insertion = connections >= 0 ? connections : lines.length;
        lines.splice(insertion, 0, link, '');
      } else if (linkMatches.length !== 1 || linkMatches[0].line !== link) {
        throw new Error(`Compiled knowledge index link is ambiguous or noncanonical: ${article.slug}`);
      }
    }

    const nextIndex = `${lines.join('\n').replace(/\s+$/u, '')}\n`;
    assertSafePersistentText(nextIndex, 'knowledge index', safety);
    const people = await planPersonChanges(root, personOperations, {
      today: options.today,
      allowedSourceDigests: options.allowedSourceDigests,
      personContext: options.personContext,
      requireExistingContext: options.requireExistingContext,
      secretsMode: safety.secretsMode,
    });
    const changes = [...archiveChanges, ...articleChanges, ...people.changes];
    if (nextIndex !== existingIndex) changes.push({ path: indexRelative, content: nextIndex });
    if (suppliedPairs.length) {
      const nextLedger = {
        $schema: PROCESSED_DAILY_SCHEMA,
        schemaVersion: 1,
        processed: [...ledger.processed, ...suppliedPairs],
      };
      changes.push({ path: PROCESSED_DAILY_RELATIVE, content: serializeProcessedDailyLedger(nextLedger) });
    }
    const dryRun = options.dryRun === true;
    if (changes.length && !dryRun) await transactionalWriteFiles(root, changes, { ...options.transaction, ...safety });
    const paths = [...articlePaths, ...people.paths, ...(nextIndex !== existingIndex ? [indexRelative] : []), ...(suppliedPairs.length ? [PROCESSED_DAILY_RELATIVE] : [])];
    return {
      persisted: !dryRun,
      dryRun,
      articlePaths,
      indexPath: indexRelative,
      upsertedPaths,
      createdPaths,
      updatedPaths,
      unchangedPaths,
      retiredPaths,
      archivedPaths,
      changedPaths: changes.map((item) => item.path),
      notesBefore: catalog.notes.size,
      notesAfter: proposedTitles.size,
      personPaths: people.paths,
      skippedPeople: people.skipped,
      processed: suppliedPairs.length,
      ledgerPath: suppliedPairs.length ? PROCESSED_DAILY_RELATIVE : undefined,
      paths,
    };
  }, options.lock);
}

// Person notes in `people/`. Brain automation owns only the marked generated block of each
// `people/<Name>.md` and the generated link block of `people/_index.md`; every byte outside those
// blocks is user-owned and preserved exactly. Files with malformed or duplicated markers, existing
// notes whose generated block was not supplied to the compiler, and notes whose name collides with a
// differently spelled existing note are skipped and reported instead of guessed. The planner only
// computes transaction changes; persistCompiledKnowledgePlan promotes them in the same recoverable
// transaction as compiled knowledge and the processed-daily ledger.

// Markers of both families (lib/identity.mjs) are read; a block of either family counts as the
// note's one block, and a rewrite replaces it with a `firstbrain` block (self-heal).
export const PERSON_BLOCK_START = PERSON_MARKERS[0].start;
export const PERSON_BLOCK_END = PERSON_MARKERS[0].end;
export const PEOPLE_INDEX_START = PEOPLE_INDEX_MARKERS[0].start;
export const PEOPLE_INDEX_END = PEOPLE_INDEX_MARKERS[0].end;
const PERSON_FAMILIES = markerFamilies(MARKER_KINDS.person);
const INDEX_FAMILIES = markerFamilies(MARKER_KINDS.peopleIndex);

function containsFamily(content, families) {
  return typeof content === 'string' && families.some((family) => content.includes(family));
}
export const PEOPLE_ROOT = 'people';
export const PEOPLE_INDEX_NAME = '_index.md';

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// Case-insensitive identity matching Windows file-name comparison closely enough to keep one note per
// person: NFC, then invariant upper case (so `ı`, `i`, and `I` share an identity and never become two
// files that the file system would treat as one).
export function personIdentity(name) {
  return String(name).normalize('NFC').toUpperCase();
}

// Returns { state: 'none' } when no marker of the family is present, { state: 'block', start, end,
// block, blockSha256 } for exactly one well-formed block whose markers are whole lines, and
// { state: 'malformed', reason } otherwise (incomplete, duplicated, reordered, or inline markers).
// Markers of both families count, so one legacy and one current block are duplicated markers, and a
// start of one family with an end of the other is not exact.
function inspectBlock(content, pairs, families) {
  if (typeof content !== 'string') throw new TypeError('Markdown content must be text.');
  const markers = [];
  let offset = 0;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (families.some((family) => line.includes(family))) markers.push({ line, offset });
    offset += rawLine.length + 1;
  }
  if (markers.length === 0) return Object.freeze({ state: 'none' });
  if (markers.length !== 2) return Object.freeze({ state: 'malformed', reason: markers.length === 1 ? 'incomplete markers' : 'duplicated markers' });
  const pair = pairs.find((candidate) => markers[0].line === candidate.start && markers[1].line === candidate.end);
  if (!pair) {
    return Object.freeze({ state: 'malformed', reason: 'markers are reordered, inline, or not exact' });
  }
  const start = markers[0].offset;
  const end = markers[1].offset + pair.end.length;
  const block = content.slice(start, end);
  return Object.freeze({ state: 'block', start, end, block, blockSha256: sha256(block) });
}

const FOREIGN_MARKER = Object.freeze({ state: 'malformed', reason: 'contains a marker that belongs to another generated block' });

export function inspectPersonNote(content) {
  if (containsFamily(content, INDEX_FAMILIES)) return FOREIGN_MARKER;
  return inspectBlock(content, PERSON_MARKERS, PERSON_FAMILIES);
}

export function inspectPeopleIndex(content) {
  if (containsFamily(content, PERSON_FAMILIES)) return FOREIGN_MARKER;
  return inspectBlock(content, PEOPLE_INDEX_MARKERS, INDEX_FAMILIES);
}

function oneLine(value) {
  return String(value).replace(/\r?\n/gu, ' ').trim();
}

export function priorPersonSourceDigests(block) {
  const heading = block.lastIndexOf('\n### Source digests\n');
  if (heading < 0) return [];
  return [...block.slice(heading).matchAll(/^- `([a-f0-9]{64})`\r?$/gmu)].map((match) => match[1]);
}

export function renderPersonBlock(person, today) {
  const facts = [...person.facts].map((item, index) => ({ ...item, index }))
    .sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : left.index - right.index));
  return [
    PERSON_BLOCK_START,
    '## Brain profile',
    '',
    '_Maintained by Brain automation from validated session summaries. Edit outside this block._',
    '',
    `- Relation: ${person.relation ? oneLine(person.relation) : 'not stated'}`,
    `- Updated: ${today}`,
    '',
    person.involvement.trim(),
    '',
    '### Dated facts',
    '',
    ...(facts.length ? facts.map((item) => `- ${item.date} — ${oneLine(item.text)}`) : ['- None recorded']),
    '',
    '### Source digests',
    '',
    ...person.sourceDigests.map((digest) => `- \`${digest}\``),
    PERSON_BLOCK_END,
  ].join('\n');
}

export function newPersonNote(name, block) {
  return `# ${name}\n\n## Notes\n\n${block}\n`;
}

// Replaces exactly the inspected block, or appends a block after the untouched existing bytes.
export function withGeneratedBlock(content, inspection, block) {
  if (inspection.state === 'block') return `${content.slice(0, inspection.start)}${block}${content.slice(inspection.end)}`;
  if (inspection.state !== 'none') throw new Error('Refusing to write into malformed generated markers.');
  if (content === '') return `${block}\n`;
  return `${content}${content.endsWith('\n') ? '\n' : '\n\n'}${block}\n`;
}

function compareNames(left, right) {
  const order = left.localeCompare(right, 'tr', { sensitivity: 'base' });
  return order || (left < right ? -1 : left > right ? 1 : 0);
}

export function renderPeopleIndexBlock(names) {
  const sorted = [...names].sort(compareNames);
  return [
    PEOPLE_INDEX_START,
    '## Generated person profiles',
    '',
    ...(sorted.length ? sorted.map((name) => `- [[${name}]]`) : ['- None yet']),
    PEOPLE_INDEX_END,
  ].join('\n');
}

async function textOrUndefined(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Top-level person notes keyed by identity. `_index.md` and other `_`/`.` names are not person notes.
export async function listPersonNotes(vaultRoot) {
  const peopleRoot = path.join(vaultRoot, PEOPLE_ROOT);
  let entries;
  try {
    entries = await readdir(peopleRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map();
    throw error;
  }
  const notes = new Map();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const base = entry.name.slice(0, -3);
    let normalized;
    try {
      normalized = validatePersonName(base);
    } catch {
      continue;
    }
    // A differently normalized spelling on disk keeps its own bytes as its name, so an operation for
    // the same identity is reported as a conflict instead of creating a second file.
    const identity = personIdentity(normalized);
    if (notes.has(identity)) continue;
    notes.set(identity, { name: base, relative: path.join(PEOPLE_ROOT, entry.name) });
  }
  return notes;
}

function personPrecondition(personContext, identity) {
  if (!(personContext instanceof Map) || !personContext.has(identity)) return undefined;
  const value = personContext.get(identity);
  if (!value || typeof value !== 'object' || (value.blockSha256 !== null && !/^[a-f0-9]{64}$/u.test(value.blockSha256 ?? ''))) {
    throw new Error('Person context precondition is invalid.');
  }
  return value;
}

// Plans the writes for validated `upsert-person` operations. Returns transaction changes, the changed
// relative paths, and every skipped person with a reason. Throws only for invalid input or a stale
// generated-block precondition (a concurrent automation write), which fails the whole batch.
export async function planPersonChanges(vaultRoot, operations, options = {}) {
  const root = path.resolve(vaultRoot);
  const safety = safetyOptions(options);
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const changes = [];
  const paths = [];
  const skipped = [];
  if (operations.length === 0) return { changes, paths, skipped };
  const notes = await listPersonNotes(root);
  const written = new Map();
  const seen = new Set();
  for (const operation of operations) {
    const person = operation.person;
    const identity = personIdentity(person.name);
    if (seen.has(identity)) throw new Error('Duplicate person identity in compiled operations.');
    seen.add(identity);
    const existing = notes.get(identity);
    if (existing && existing.name !== person.name) {
      skipped.push({ name: person.name, reason: 'name-conflicts-with-existing-note' });
      continue;
    }
    if (options.allowedSourceDigests instanceof Set && person.sourceDigests.some((item) => !options.allowedSourceDigests.has(item))) {
      throw new Error('Person source digest is not allowlisted.');
    }
    const relative = existing ? existing.relative : path.join(PEOPLE_ROOT, `${person.name}.md`);
    const current = existing ? await textOrUndefined(path.join(root, relative)) : undefined;
    if (current === undefined) {
      const block = generatedText(renderPersonBlock(person, today), safety);
      assertSafePersistentText(block, 'generated person block', safety);
      const content = newPersonNote(person.name, block);
      changes.push({ path: relative, content, expectedAbsent: true });
      paths.push(relative);
      written.set(identity, content);
      continue;
    }
    const inspection = inspectPersonNote(current);
    if (inspection.state === 'malformed') {
      skipped.push({ name: person.name, reason: 'malformed-generated-markers' });
      continue;
    }
    if (options.requireExistingContext) {
      const precondition = personPrecondition(options.personContext, identity);
      if (!precondition) {
        skipped.push({ name: person.name, reason: 'existing-note-not-in-context' });
        continue;
      }
      const actual = inspection.state === 'block' ? inspection.blockSha256 : null;
      if (precondition.blockSha256 !== actual) throw new Error(`Person generated-block precondition changed: ${relative}`);
    }
    const prior = inspection.state === 'block' ? priorPersonSourceDigests(inspection.block) : [];
    const merged = { ...person, sourceDigests: [...new Set([...prior, ...person.sourceDigests])] };
    if (merged.sourceDigests.length > 500) throw new Error('Person source digests exceed the schema bound.');
    const block = generatedText(renderPersonBlock(merged, today), safety);
    assertSafePersistentText(block, 'generated person block', safety);
    const content = withGeneratedBlock(current, inspection, block);
    try {
      assertSafePersistentText(content, 'person note', safety);
    } catch {
      // User-owned text that fails the persistence safety rules would block the automatic checkpoint.
      skipped.push({ name: person.name, reason: 'note-fails-content-safety' });
      continue;
    }
    if (content !== current) {
      changes.push({ path: relative, content, expectedSha256: sha256(current) });
      paths.push(relative);
    }
    written.set(identity, content);
  }
  if (written.size === 0) return { changes, paths, skipped };

  // Rebuild the generated index from every person note that holds one well-formed generated block
  // once this plan is applied.
  const indexed = [];
  const allNotes = new Map(notes);
  for (const operation of operations) {
    const identity = personIdentity(operation.person.name);
    if (written.has(identity) && !allNotes.has(identity)) {
      allNotes.set(identity, { name: operation.person.name, relative: path.join(PEOPLE_ROOT, `${operation.person.name}.md`) });
    }
  }
  for (const [identity, note] of allNotes) {
    const content = written.get(identity) ?? await textOrUndefined(path.join(root, note.relative));
    if (content !== undefined && inspectPersonNote(content).state === 'block') indexed.push(note.name);
  }
  const indexRelative = path.join(PEOPLE_ROOT, PEOPLE_INDEX_NAME);
  const existingIndex = await textOrUndefined(path.join(root, indexRelative));
  const indexContent = existingIndex ?? '# People\n';
  const indexInspection = inspectPeopleIndex(indexContent);
  if (indexInspection.state === 'malformed') {
    skipped.push({ name: PEOPLE_INDEX_NAME, reason: 'malformed-index-markers' });
    return { changes, paths, skipped };
  }
  const nextIndex = withGeneratedBlock(indexContent, indexInspection, renderPeopleIndexBlock(indexed));
  try {
    assertSafePersistentText(nextIndex, 'people index', safety);
  } catch {
    skipped.push({ name: PEOPLE_INDEX_NAME, reason: 'note-fails-content-safety' });
    return { changes, paths, skipped };
  }
  if (nextIndex !== existingIndex) {
    changes.push(existingIndex === undefined
      ? { path: indexRelative, content: nextIndex, expectedAbsent: true }
      : { path: indexRelative, content: nextIndex, expectedSha256: sha256(existingIndex) });
    paths.push(indexRelative);
  }
  return { changes, paths, skipped };
}

// Bounded compiler context: the names of existing person notes and the current generated block of
// notes named in the pending summaries. Notes with malformed markers are listed in the catalog but
// never supplied (and therefore never updated).
export async function personCompileContext(vaultRoot, summaryText, limits = {}) {
  const root = path.resolve(vaultRoot);
  const catalogLimit = limits.catalogCharacters ?? 8_000;
  const contextLimit = limits.contextCharacters ?? 16_000;
  const notes = [...(await listPersonNotes(root)).values()].sort((left, right) => compareNames(left.name, right.name));
  const catalog = [];
  let catalogUsed = 0;
  for (const note of notes) {
    if (catalogUsed + note.name.length + 3 > catalogLimit) break;
    catalog.push(note.name);
    catalogUsed += note.name.length + 3;
  }
  const haystack = personIdentity(summaryText);
  const context = [];
  const preconditions = new Map();
  let used = 0;
  for (const note of notes) {
    if (!haystack.includes(personIdentity(note.name))) continue;
    const content = await textOrUndefined(path.join(root, note.relative));
    if (content === undefined) continue;
    const inspection = inspectPersonNote(content);
    if (inspection.state === 'malformed') continue;
    const generated = inspection.state === 'block' ? inspection.block : '';
    const size = note.name.length + generated.length + 32;
    if (used + size > contextLimit) continue;
    context.push({ name: note.name, generatedProfile: generated });
    preconditions.set(personIdentity(note.name), { blockSha256: inspection.state === 'block' ? inspection.blockSha256 : null });
    used += size;
  }
  return { personCatalog: catalog, personContext: context, preconditions };
}

// --- Vault search -----------------------------------------------------------------------------------
//
// Deterministic keyword search over compiled knowledge (`knowledge/concepts/*.md`), the thread entries of
// `memory/threads.md`, and project notes (`projects/*.md`); no model and no embeddings. Notes are split
// into heading-aware passages of about 900 characters. Text is case- and diacritic-folded (Turkish ı and
// İ included), stopwords of English and Turkish are dropped, and every token is indexed under a light
// English stem and a stem without common Turkish suffixes. Passages are ranked with BM25 plus boosts for
// a match in the note title, tags, or keywords and in the passage heading. A query term without an
// exact hit falls back to a prefix match and then, for terms of five or more characters, to an edit
// distance of 1 (2 from eight characters). A result needs at least two distinct matched query terms
// that are not common in the corpus, and each note contributes at most one passage. The prebuilt index
// lives in `.brain/runtime/state/search-index.json` (Git-ignored, rebuildable) and records the size,
// modification time, and SHA-256 of every source file, so a stale index is detected per file.

export const SEARCH_INDEX_FILE = path.join('.brain', 'runtime', 'state', 'search-index.json');
export const SEARCH_ENGINE = 'firstbrain-search/1';
const SEARCH_INDEX_LOCK = 'search-index';
export const SEARCH_LIMITS = Object.freeze({
  passageCharacters: 900,
  passageMaximumCharacters: 1_400,
  queryCharacters: 4_000,
  queryTerms: 24,
  minimumSharedTerms: 2,
  // A term found in more than this share of passages still scores but does not count as shared.
  commonTermShare: 0.12,
  minimumScore: 6,
  excerptCharacters: 320,
  // Score multipliers (times the term's IDF) for a match in the note title, tags, or keywords and in
  // the passage heading.
  metaBoost: 1.5,
  headingBoost: 0.8,
  requireLabelMatch: false,
});
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const MATCH_WEIGHT = Object.freeze({ exact: 1, turkish: 0.9, prefix: 0.7, typo: 0.6 });

const SEARCH_STOPWORDS = new Set(`
a about above after again against all also am an and any are aren as at be because been before being below
between both but by can cannot could did didn do does doesn doing don down during each else etc even ever
every few for from further get gets got had hadn has hasn have haven having he her here hers herself him
himself his how however i if in into is isn it its itself just let lets like ll me might more most must my
myself no nor not now of off on once only or other ought our ours ourselves out over own per please re
really same shall she should shouldn so some still such than that the their theirs them themselves then
there these they this those through thus to too under until up upon us very via was wasn we well were
weren what when where whether which while who whom whose why will with within without won would wouldn yes
yet you your yours yourself yourselves ok okay okey thanks thank hi hello hey sure want need make made
know think see look tell show give take use using used new one two explain describe help btw
acaba ama ancak artik aslinda ayni az bana bazen bazi belki ben beni benim beri bile bir biraz birkac biz
bize bizi bizim boyle bu buna bunda bundan bunlar bunlari bunu bunun burada butun cok cunku da daha de
degil demek diye dolayi en fakat falan filan gibi gore hala hangi hangisi hani hayir hem hemen hep hepsi
her herhangi hic icin ile ilgili ise iste kadar kendi kez ki kim kimse mi mu musun misin miyiz miydi mudur
midir nasil nasildi ne neden nedir neler nerede nereye neydi nicin niye o olan olarak oldu olsun olur on
ona onda onlar onlari onu onun orada oysa peki sadece sana sanki sen seni senin siz size sizi sizin soyle
su suna sunu sunun tamam tamamdir tekrar tum ve veya ya yani yine yok zaten lutfen tesekkurler tesekkur
sagol sagolun evet olabilir lazim gerek gerekiyor var yap yapalim yapar yapmak yapiyor yaptik yaptim yapti
yaptin et etmek ettik edelim bak bakalim bakar goster ver istiyorum isterim ister simdi sonra once
kac nedenle icinde uzerinde arasinda sey seyi seye seyler bi bisey bisi biseyler bisiler selam merhaba naber
dimi vs kisaca hatirliyorum hatirlarsan hatirlatsana unuttum sorcam soler soyler misin musun sence baksana
anlat anlatsana anlatir anlatirmisin yazar yazsana yine gene burda orda nasi tam son yeni hangisiydi
hangisini kimdi nerdeydi neresiydi nasildi nedendi
`.trim().split(/\s+/u));

// A stopword, also when letters are doubled for emphasis (selamm, tamaam).
function isSearchStopword(word) {
  return SEARCH_STOPWORDS.has(word) || SEARCH_STOPWORDS.has(word.replace(/([a-z])\1+/gu, '$1'));
}

const TURKISH_SUFFIXES = Object.freeze([
  'larindan', 'lerinden', 'larinda', 'lerinde', 'larina', 'lerine', 'larini', 'lerini', 'larin', 'lerin',
  'lari', 'leri', 'lar', 'ler', 'daki', 'deki', 'taki', 'teki', 'ndan', 'nden', 'dan', 'den', 'tan', 'ten',
  'nda', 'nde', 'imiz', 'umuz', 'iniz', 'unuz', 'miz', 'muz', 'niz', 'nuz', 'ligi', 'lugu', 'lik', 'luk',
  'masi', 'mesi', 'mak', 'mek', 'abilir', 'ebilir', 'iyorum', 'uyorum', 'iyoruz', 'uyoruz', 'iyor', 'uyor',
  'yor', 'iyo', 'uyo', 'acak', 'ecek', 'mis', 'mus', 'dik', 'duk', 'tik',
  'tuk', 'nin', 'nun', 'yla', 'yle', 'da', 'de', 'ta', 'te', 'in', 'un', 'la', 'le', 'ya', 'ye', 'yi', 'yu',
  'ni', 'nu', 'si', 'su', 'di', 'du', 'ti', 'tu', 'im', 'um', 'i', 'u', 'a', 'e',
]);
const FOLDED_LETTERS = Object.freeze({ 'ı': 'i', 'ø': 'o', 'æ': 'ae', 'ß': 'ss', 'đ': 'd', 'ł': 'l' });

// Case and diacritic folding: lower case (İ and I become i), combining marks removed (ç ğ ö ş ü â become
// c g o s u a), and dotless ı becomes i.
export function foldSearchText(value) {
  return String(value).toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '')
    .replace(/[ıøæßđł]/gu, (character) => FOLDED_LETTERS[character]);
}

function searchWords(folded) {
  return folded.match(/[a-z0-9]+/gu)?.filter((word) => word.length >= 2 && word.length <= 40) ?? [];
}

function dropDoubledConsonant(stem) {
  return /([b-df-hj-np-tv-z])\1$/u.test(stem) && !/(?:ll|ss|zz)$/u.test(stem) && stem.length > 3 ? stem.slice(0, -1) : stem;
}

const ENGLISH_SUFFIXES = Object.freeze([
  ['ational', 4], ['ations', 4], ['ation', 4], ['ments', 3], ['ment', 3], ['ness', 3], ['ingly', 3, true],
  ['ings', 3, true], ['ing', 3, true], ['edly', 3, true], ['ed', 3, true], ['ers', 4], ['er', 4], ['ly', 4],
]);

// A light English stemmer: one plural or verb ending and one derivational suffix, then a final e.
export function englishSearchStem(word) {
  if (word.length < 5 || /^[0-9]/u.test(word)) return word;
  let stem = word;
  if (stem.endsWith('sses')) stem = stem.slice(0, -2);
  else if (stem.endsWith('ies') && stem.length > 5) stem = `${stem.slice(0, -3)}y`;
  else if (/(?:xes|ches|shes|zes)$/u.test(stem)) stem = stem.slice(0, -2);
  else if (stem.endsWith('s') && !/(?:ss|us|is)$/u.test(stem)) stem = stem.slice(0, -1);
  for (const [suffix, minimum, doubled] of ENGLISH_SUFFIXES) {
    if (stem.endsWith(suffix) && stem.length - suffix.length >= minimum) {
      stem = stem.slice(0, -suffix.length);
      if (doubled) stem = dropDoubledConsonant(stem);
      break;
    }
  }
  if (stem.length > 4 && stem.endsWith('e')) stem = stem.slice(0, -1);
  return stem;
}

// Strips common Turkish case, plural, possessive, and verb suffixes (on folded text), up to three
// times, keeping a stem of at least three letters (four for one-letter suffixes).
export function turkishSearchStem(word) {
  if (word.length < 5 || /^[0-9]/u.test(word)) return word;
  let stem = word;
  for (let round = 0; round < 3; round += 1) {
    const suffix = TURKISH_SUFFIXES.find((item) => stem.endsWith(item) && stem.length - item.length >= (item.length === 1 ? 4 : 3));
    if (!suffix) break;
    stem = stem.slice(0, -suffix.length);
  }
  return stem;
}

// Index forms of one folded word: its English stem and the English stem of its Turkish stem.
function wordForms(word) {
  const english = englishSearchStem(word);
  const turkish = englishSearchStem(turkishSearchStem(word));
  return english === turkish ? [english] : [english, turkish];
}

function sha256Text(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function frontmatterOf(text) {
  const normalized = text.replace(/^﻿/u, '').replaceAll('\r\n', '\n');
  if (!normalized.startsWith('---\n')) return { fields: {}, body: normalized };
  const closing = normalized.indexOf('\n---', 4);
  if (closing < 0) return { fields: {}, body: normalized };
  const fields = {};
  for (const line of normalized.slice(4, closing).split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/u.exec(line);
    if (match) fields[match[1].toLowerCase()] = match[2].trim();
  }
  const after = normalized.indexOf('\n', closing + 4);
  return { fields, body: after < 0 ? '' : normalized.slice(after + 1) };
}

function frontmatterString(value) {
  if (!value) return '';
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === 'string') return parsed;
  } catch { /* a plain YAML scalar */ }
  return value.replace(/^['"]|['"]$/gu, '');
}

function frontmatterList(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === 'string');
  } catch { /* a plain YAML flow list */ }
  const inner = /^\[(.*)\]$/u.exec(value)?.[1] ?? value;
  return inner.split(',').map((item) => item.trim().replace(/^['"]|['"]$/gu, '')).filter(Boolean);
}

function collapse(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

// Heading-aware passages: blocks (paragraphs, lists) are grouped under their nearest heading up to about
// `passageCharacters`; a block longer than `passageMaximumCharacters` is cut at sentence or word ends.
function splitIntoPassages(body, limits = SEARCH_LIMITS) {
  const passages = [];
  let heading = '';
  let blocks = [];
  let size = 0;
  const flush = () => {
    const text = collapse(blocks.join('\n'));
    if (text) passages.push({ heading, text });
    blocks = [];
    size = 0;
  };
  const addBlock = (block) => {
    const text = block.trim();
    if (!text) return;
    if (text.length > limits.passageMaximumCharacters) {
      flush();
      let rest = collapse(text);
      while (rest.length > limits.passageMaximumCharacters) {
        const window = rest.slice(0, limits.passageCharacters + 200);
        let cut = Math.max(window.lastIndexOf('. ', limits.passageCharacters), window.lastIndexOf('; ', limits.passageCharacters));
        if (cut < limits.passageCharacters / 2) cut = window.lastIndexOf(' ', limits.passageCharacters);
        if (cut < limits.passageCharacters / 2) cut = limits.passageCharacters;
        passages.push({ heading, text: rest.slice(0, cut + 1).trim() });
        rest = rest.slice(cut + 1).trim();
      }
      if (rest) passages.push({ heading, text: rest });
      return;
    }
    if (size && size + text.length > limits.passageCharacters) flush();
    blocks.push(text);
    size += text.length + 1;
  };
  let block = [];
  let fenced = false;
  for (const line of body.split('\n')) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    const match = !fenced && /^(#{1,6})[ \t]+(.+?)[ \t#]*$/u.exec(line);
    if (match) {
      addBlock(block.join('\n'));
      block = [];
      flush();
      heading = collapse(match[2]);
      continue;
    }
    if (!fenced && !line.trim()) {
      addBlock(block.join('\n'));
      block = [];
      continue;
    }
    block.push(line);
  }
  addBlock(block.join('\n'));
  flush();
  return passages;
}

function markdownNote(relative, text, kind) {
  const { fields, body } = frontmatterOf(text);
  let content = body;
  // The runtime provenance footer of a compiled note carries no searchable text.
  const footer = content.search(/^##[ \t]+source digests[ \t]*$/imu);
  if (footer >= 0 && fields.type === 'compiled-knowledge') content = content.slice(0, footer);
  const title = frontmatterString(fields.title) || /^#[ \t]+(.+)$/mu.exec(content)?.[1]?.trim() || path.posix.basename(relative, '.md');
  content = content.replace(/^\s*#[ \t]+[^\n]*\n/u, '');
  return {
    notes: [{ key: relative, path: relative, kind, title, tags: frontmatterList(fields.tags), keywords: frontmatterList(fields.keywords) }],
    passages: splitIntoPassages(content).map((passage) => ({ note: 0, ...passage })),
  };
}

const THREAD_ENTRY = /^- `([a-z0-9]+(?:[._-][a-z0-9]+)*)` — (.+)$/u;

// Every thread entry of memory/threads.md is its own note (key `memory/threads.md#<id>`) with one passage.
function threadNotes(relative, text) {
  const notes = [];
  const passages = [];
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const match = THREAD_ENTRY.exec(line);
    if (!match) continue;
    notes.push({ key: `${relative}#${match[1]}`, path: relative, kind: 'thread', title: match[1], tags: [], keywords: [] });
    passages.push({ note: notes.length - 1, heading: match[1], text: collapse(match[2]) });
  }
  return { notes, passages };
}

async function searchSourceFile(root, relative) {
  let info;
  try {
    info = await lstat(path.join(root, ...relative.split('/')));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  return { path: relative, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
}

const PROJECT_FILE = /^[^_.].*\.md$/u;

// The current source files ({ path, size, mtimeMs }), sorted by path. Only regular files are read;
// links and other reparse points are skipped.
export async function listSearchSources(vaultRoot) {
  const root = path.resolve(vaultRoot);
  const relatives = [];
  for (const [folder, pattern] of [['knowledge/concepts', CONCEPT_FILE], ['projects', PROJECT_FILE]]) {
    try {
      for (const entry of await readdir(path.join(root, ...folder.split('/')), { withFileTypes: true })) {
        if (entry.isFile() && pattern.test(entry.name)) relatives.push(`${folder}/${entry.name}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  relatives.push('memory/threads.md');
  const files = (await Promise.all(relatives.map((relative) => searchSourceFile(root, relative)))).filter(Boolean);
  return files.sort((left, right) => compareText(left.path, right.path));
}

function parseSearchSource(relative, text) {
  if (relative === 'memory/threads.md') return threadNotes(relative, text);
  return markdownNote(relative, text, relative.startsWith('projects/') ? 'project' : 'knowledge');
}

function addForms(map, words, target) {
  for (const word of words) {
    if (isSearchStopword(word)) continue;
    for (const form of wordForms(word)) {
      let set = map.get(form);
      if (!set) map.set(form, (set = new Set()));
      set.add(target);
    }
  }
}

function separatedWords(value) {
  return value.replace(/[-_./]+/gu, ' ');
}

// Builds the index from the vault's current sources. It only reads the vault.
export async function buildSearchIndex(vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  const clock = options.clock ?? (() => new Date());
  const sources = await listSearchSources(root);
  const files = [];
  const notes = [];
  const passages = [];
  const body = new Map();
  const headings = new Map();
  const meta = new Map();
  let totalLength = 0;
  for (const source of sources) {
    let text;
    try {
      text = await readFile(path.join(root, ...source.path.split('/')), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    const fileIndex = files.length;
    files.push([source.path, source.size, source.mtimeMs, sha256Text(text)]);
    const parsed = parseSearchSource(source.path, text);
    const noteBase = notes.length;
    for (const note of parsed.notes) {
      const noteIndex = notes.length;
      notes.push([note.key, fileIndex, note.kind, note.title]);
      const fields = [note.title, separatedWords(note.title), ...note.tags.map(separatedWords), ...note.keywords];
      addForms(meta, searchWords(foldSearchText(fields.join(' '))), noteIndex);
    }
    for (const passage of parsed.passages) {
      const passageIndex = passages.length;
      const words = searchWords(foldSearchText(passage.text)).filter((word) => !isSearchStopword(word));
      const counts = new Map();
      for (const word of words) {
        for (const form of wordForms(word)) counts.set(form, (counts.get(form) ?? 0) + 1);
      }
      for (const [form, count] of counts) {
        let list = body.get(form);
        if (!list) body.set(form, (list = []));
        list.push(passageIndex, count);
      }
      addForms(headings, searchWords(foldSearchText(separatedWords(passage.heading))), passageIndex);
      passages.push([noteBase + passage.note, passage.heading, passage.text, words.length]);
      totalLength += words.length;
    }
  }
  const asObject = (map, values) => {
    const result = {};
    for (const key of [...map.keys()].sort()) result[key] = values(map.get(key));
    return result;
  };
  return {
    schemaVersion: 1,
    engine: SEARCH_ENGINE,
    builtAt: clock().toISOString(),
    files,
    notes,
    passages,
    averageLength: passages.length ? totalLength / passages.length : 0,
    body: asObject(body, (list) => list),
    headings: asObject(headings, (set) => [...set].sort((left, right) => left - right)),
    meta: asObject(meta, (set) => [...set].sort((left, right) => left - right)),
  };
}

function validSearchIndex(value) {
  return Boolean(value && typeof value === 'object' && value.schemaVersion === 1 && value.engine === SEARCH_ENGINE
    && Array.isArray(value.files) && Array.isArray(value.notes) && Array.isArray(value.passages)
    && value.body && typeof value.body === 'object' && value.headings && typeof value.headings === 'object'
    && value.meta && typeof value.meta === 'object' && typeof value.averageLength === 'number');
}

// The stored index, or undefined when it is missing, unreadable, or built by another engine version.
export async function readSearchIndex(vaultRoot) {
  try {
    const value = JSON.parse(await readFile(path.join(path.resolve(vaultRoot), SEARCH_INDEX_FILE), 'utf8'));
    return validSearchIndex(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// Compares the index with the current sources: files whose size or modification time changed are
// hashed, and only a different SHA-256, a new file, or a removed file makes the index stale.
// Returns { fresh, changed, added, removed } (vault-relative paths).
export async function searchIndexFreshness(vaultRoot, index) {
  const root = path.resolve(vaultRoot);
  const current = new Map((await listSearchSources(root)).map((item) => [item.path, item]));
  const changed = [];
  const removed = [];
  for (const [relative, size, mtimeMs, sha256] of index.files) {
    const now = current.get(relative);
    current.delete(relative);
    if (!now) {
      removed.push(relative);
      continue;
    }
    if (now.size === size && now.mtimeMs === mtimeMs) continue;
    let text;
    try {
      text = await readFile(path.join(root, ...relative.split('/')), 'utf8');
    } catch {
      removed.push(relative);
      continue;
    }
    if (sha256Text(text) !== sha256) changed.push(relative);
  }
  const added = [...current.keys()];
  return { fresh: changed.length === 0 && removed.length === 0 && added.length === 0, changed, added, removed };
}

// Builds and stores the index under the `search-index` lock; while another rebuild holds the lock this
// one returns { busy: true } without waiting (unless options.lockTimeoutMs allows a wait).
export async function rebuildSearchIndex(vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  let lock;
  try {
    lock = await acquireFileLock(root, SEARCH_INDEX_LOCK, { timeoutMs: options.lockTimeoutMs ?? 0 });
  } catch (error) {
    if (/^Timed out waiting for lock/u.test(String(error?.message))) return { busy: true };
    throw error;
  }
  try {
    const started = Date.now();
    const index = await buildSearchIndex(root, options);
    await atomicWriteFile(path.join(root, SEARCH_INDEX_FILE), JSON.stringify(index));
    return { busy: false, index, files: index.files.length, notes: index.notes.length, passages: index.passages.length, milliseconds: Date.now() - started };
  } finally {
    await lock.release();
  }
}

// Meaningful query terms of a text: folded words that are neither stopwords nor one- or two-digit
// numbers, without repeats, at most `queryTerms` of them; text after `queryCharacters` is ignored.
export function searchQueryTerms(text, limits = SEARCH_LIMITS) {
  const words = searchWords(foldSearchText(String(text).slice(0, limits.queryCharacters)));
  const terms = [];
  for (const word of words) {
    if (terms.length >= limits.queryTerms) break;
    if (isSearchStopword(word) || terms.includes(word)) continue;
    if (/^[0-9]+$/u.test(word) && word.length < 3) continue;
    terms.push(word);
  }
  return terms;
}

// Optimal string alignment distance, or limit + 1 as soon as it must exceed `limit`.
function editDistanceWithin(left, right, limit) {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let before = null;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (before && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) value = Math.min(value, before[j - 2] + 1);
      current.push(value);
      if (value < best) best = value;
    }
    if (best > limit) return limit + 1;
    before = previous;
    previous = current;
  }
  return previous[right.length];
}

// The vocabulary terms a query word matches: its exact forms, else vocabulary prefixes of it (or
// short extensions of it), else near spellings (words of five or more characters only).
function matchQueryTerm(word, vocabulary, vocabularyList) {
  const english = englishSearchStem(word);
  const turkish = englishSearchStem(turkishSearchStem(word));
  const exact = [];
  for (const [form, weight] of [[english, MATCH_WEIGHT.exact], [word, MATCH_WEIGHT.exact], [turkish, MATCH_WEIGHT.turkish]]) {
    if (vocabulary.has(form) && !exact.some((item) => item.term === form)) exact.push({ term: form, weight });
  }
  if (exact.length) return exact;
  if (/^[0-9]+$/u.test(word)) return [];
  const forms = [...new Set([word, english, turkish])];
  const prefix = [];
  for (const term of vocabularyList) {
    if (term.length < 4) continue;
    // A vocabulary term that starts the word (an English root with Turkish suffixes such as
    // "mergelenen"), or a short extension of a word of five or more letters ("harbor" of "harborview").
    if (forms.some((form) => (form.startsWith(term) && term.length * 5 >= form.length * 2)
      || (form.length >= 5 && term.startsWith(form) && term.length - form.length <= (form.length >= 6 ? 6 : 4)))) {
      prefix.push({ term, weight: MATCH_WEIGHT.prefix });
      if (prefix.length >= 8) break;
    }
  }
  if (prefix.length) return prefix;
  if (word.length < 5) return [];
  const limit = word.length >= 8 ? 2 : 1;
  const typo = [];
  for (const term of vocabularyList) {
    if (Math.abs(term.length - english.length) > limit || term[0] !== english[0]) continue;
    const distance = editDistanceWithin(english, term, limit);
    if (distance <= limit) typo.push({ term, weight: MATCH_WEIGHT.typo * (distance === 1 ? 1 : 0.85), distance });
  }
  return typo.sort((left, right) => left.distance - right.distance).slice(0, 5);
}

function searchExcerpt(text, needles, limit) {
  if (text.length <= limit) return text;
  const folded = foldSearchText(text);
  let at = -1;
  for (const needle of needles) {
    const match = new RegExp(`(?:^|[^a-z0-9])${needle.replace(/[^a-z0-9]/gu, '')}`, 'u').exec(folded);
    if (match && (at < 0 || match.index < at)) at = match.index;
  }
  let start = 0;
  if (at > limit / 3) {
    const sentence = Math.max(text.lastIndexOf('. ', at), text.lastIndexOf('; ', at));
    start = sentence >= 0 && at - sentence < limit / 2 ? sentence + 2 : Math.max(0, text.lastIndexOf(' ', at - Math.floor(limit / 4)) + 1);
  }
  let end = Math.min(text.length, start + limit);
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end - 1);
    if (space > start + limit / 2) end = space;
  }
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

// Stable identity of one passage, used to avoid showing the same passage twice in a session.
function passageKeyOf(index, passage) {
  const [note, heading, text] = index.passages[passage];
  return sha256Text(`${index.notes[note][0]}\u0000${heading}\u0000${text}`).slice(0, 16);
}

// Ranks the passages of `index` for `query`. Options: limit (default 3), skipPaths (source paths whose
// passages are left out, for example files changed since the index was built), skipPassages (passage
// keys already shown), excerptCharacters, and limits. Returns { terms, results }; each result is
// { key, path, kind, title, heading, excerpt, text, score, matched, passageKey }.
export function searchIndexQuery(index, query, options = {}) {
  const limits = { ...SEARCH_LIMITS, ...(options.limits ?? {}) };
  const terms = searchQueryTerms(query, limits);
  const passageCount = index.passages.length;
  if (terms.length < limits.minimumSharedTerms || passageCount === 0) return { terms, results: [] };
  const vocabulary = new Set([...Object.keys(index.body), ...Object.keys(index.meta), ...Object.keys(index.headings)]);
  const vocabularyList = [...vocabulary];
  const documentFrequency = (term) => (index.body[term]?.length ?? 0) / 2;
  const idf = (term) => {
    const frequency = Math.max(documentFrequency(term), 1);
    return Math.log(1 + (passageCount - frequency + 0.5) / (frequency + 0.5));
  };
  const skipPaths = new Set(options.skipPaths ?? []);
  const skipFiles = new Set(index.files.map((file, at) => (skipPaths.has(file[0]) ? at : -1)).filter((at) => at >= 0));
  // Per passage: the best body (first half) and heading (second half) contribution of each query
  // term; per note: the best title, tag, or keyword contribution of each query term.
  const passageScores = new Map();
  const noteMeta = new Map();
  const scoresOf = (map, key, size) => {
    let value = map.get(key);
    if (!value) map.set(key, (value = new Float64Array(size)));
    return value;
  };
  const width = terms.length;
  const common = new Array(width).fill(true);
  // Query words that resolve to the same vocabulary term (inflections of one root, such as "payment"
  // and "payments" or Turkish "ödeme" and "ödemeleri") count once, through the first of them.
  const claimed = new Set();
  terms.forEach((word, termIndex) => {
    const matches = matchQueryTerm(word, vocabulary, vocabularyList).filter(({ term }) => !claimed.has(term));
    for (const { term } of matches) claimed.add(term);
    for (const { term, weight } of matches) {
      if (documentFrequency(term) / passageCount <= limits.commonTermShare) common[termIndex] = false;
      const termIdf = idf(term) * weight;
      const postings = index.body[term] ?? [];
      for (let at = 0; at < postings.length; at += 2) {
        const passage = postings[at];
        const frequency = postings[at + 1];
        const length = index.passages[passage][3];
        const value = termIdf * (frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * length / (index.averageLength || 1)));
        const scores = scoresOf(passageScores, passage, width * 2);
        if (value > scores[termIndex]) scores[termIndex] = value;
      }
      for (const passage of index.headings[term] ?? []) {
        const scores = scoresOf(passageScores, passage, width * 2);
        if (termIdf * limits.headingBoost > scores[width + termIndex]) scores[width + termIndex] = termIdf * limits.headingBoost;
      }
      for (const note of index.meta[term] ?? []) {
        const scores = scoresOf(noteMeta, note, width);
        if (termIdf * limits.metaBoost > scores[termIndex]) scores[termIndex] = termIdf * limits.metaBoost;
      }
    }
  });
  // A note matched only through its title, tags, or keywords is represented by its first passage.
  if (noteMeta.size) {
    const represented = new Set([...passageScores.keys()].map((passage) => index.passages[passage][0]));
    for (let passage = 0; passage < passageCount; passage += 1) {
      const note = index.passages[passage][0];
      if (noteMeta.has(note) && !represented.has(note)) {
        represented.add(note);
        scoresOf(passageScores, passage, width * 2);
      }
    }
  }
  const shown = new Set(options.skipPassages ?? []);
  const bestByNote = new Map();
  for (const [passage, scores] of passageScores) {
    const note = index.passages[passage][0];
    if (skipFiles.has(index.notes[note][1])) continue;
    const meta = noteMeta.get(note);
    let score = 0;
    let shared = 0;
    let labelled = false;
    const matched = [];
    for (let termIndex = 0; termIndex < width; termIndex += 1) {
      const label = scores[width + termIndex] + (meta ? meta[termIndex] : 0);
      const value = scores[termIndex] + label;
      if (value <= 0) continue;
      score += value;
      matched.push(terms[termIndex]);
      if (!common[termIndex]) shared += 1;
      if (label > 0 && !common[termIndex]) labelled = true;
    }
    if (shared < limits.minimumSharedTerms || score < limits.minimumScore) continue;
    // Optionally a result must also match its note's title, tags, or keywords or its passage heading.
    if (limits.requireLabelMatch && !labelled) continue;
    const previous = bestByNote.get(note);
    if (previous && score <= previous.score) continue;
    const passageKey = passageKeyOf(index, passage);
    if (shown.has(passageKey)) continue;
    bestByNote.set(note, { passage, score, matched, passageKey });
  }
  const excerptCharacters = options.excerptCharacters ?? limits.excerptCharacters;
  const results = [...bestByNote.entries()]
    .sort((left, right) => right[1].score - left[1].score || left[1].passage - right[1].passage)
    .slice(0, options.limit ?? 3)
    .map(([note, item]) => {
      const [key, fileIndex, kind, title] = index.notes[note];
      const [, heading, text] = index.passages[item.passage];
      const needles = item.matched.flatMap((word) => [word, englishSearchStem(word), englishSearchStem(turkishSearchStem(word))]);
      return {
        key, path: index.files[fileIndex][0], kind, title, heading, excerpt: searchExcerpt(text, needles, excerptCharacters), text,
        score: Math.round(item.score * 100) / 100, matched: item.matched, passageKey: item.passageKey,
      };
    });
  return { terms, results };
}

// Searches the vault. options.rebuild: 'auto' (default: a missing or stale index is rebuilt and stored
// first), 'never' (the stored index is searched and the passages of changed or removed files are left
// out; a missing index finds nothing), or 'always'. Other options go to searchIndexQuery. Returns
// { terms, results, index: { builtAt, stale, rebuilt, passages } }.
export async function searchVault(vaultRoot, query, options = {}) {
  const root = path.resolve(vaultRoot);
  const mode = options.rebuild ?? 'auto';
  let index = mode === 'always' ? undefined : await readSearchIndex(root);
  let rebuilt = false;
  let skipPaths = [];
  let stale = index === undefined;
  if (index) {
    const freshness = await searchIndexFreshness(root, index);
    stale = !freshness.fresh;
    if (stale && mode === 'auto') index = undefined;
    else skipPaths = [...freshness.changed, ...freshness.removed];
  }
  if (!index && mode !== 'never') {
    const result = await rebuildSearchIndex(root, options);
    index = result.index ?? await buildSearchIndex(root, options);
    rebuilt = true;
    stale = false;
  }
  if (!index) return { terms: searchQueryTerms(query), results: [], index: { builtAt: null, stale: true, rebuilt: false, passages: 0 } };
  const found = searchIndexQuery(index, query, { ...options, skipPaths });
  return { ...found, index: { builtAt: index.builtAt, stale, rebuilt, passages: index.passages.length } };
}

// Search usage (`.brain/runtime/state/search-usage.json`, Git-ignored): which passages a session was
// shown, one record per injected passage, and one per command-line search. It holds note paths,
// passage keys, hashed session keys, counts, and times; never prompt or query text.
export const SEARCH_USAGE_FILE = path.join('.brain', 'runtime', 'state', 'search-usage.json');
export const SEARCH_USAGE_LIMITS = Object.freeze({ sessions: 200, shownPerSession: 64, injections: 2_000, searches: 1_000 });

function emptySearchUsage() {
  return { schemaVersion: 1, sessions: {}, injections: [], searches: [] };
}

function normalizedSearchUsage(value) {
  if (!value || typeof value !== 'object' || value.schemaVersion !== 1) return emptySearchUsage();
  const sessions = value.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions) ? value.sessions : {};
  return {
    schemaVersion: 1,
    sessions,
    injections: Array.isArray(value.injections) ? value.injections.filter((item) => item && typeof item === 'object') : [],
    searches: Array.isArray(value.searches) ? value.searches.filter((item) => item && typeof item === 'object') : [],
  };
}

export async function readSearchUsage(vaultRoot) {
  try {
    return normalizedSearchUsage(JSON.parse(await readFile(path.join(path.resolve(vaultRoot), SEARCH_USAGE_FILE), 'utf8')));
  } catch {
    return emptySearchUsage();
  }
}

// Applies `mutate(usage)` under the `search-usage` lock and stores the bounded result. A busy lock
// throws after options.timeoutMs (default 500 ms), so callers on a hot path can skip recording.
export async function updateSearchUsage(vaultRoot, mutate, options = {}) {
  const root = path.resolve(vaultRoot);
  return withFileLock(root, 'search-usage', async () => {
    const usage = await readSearchUsage(root);
    const result = await mutate(usage);
    const sessions = Object.entries(usage.sessions)
      .filter(([, item]) => item && typeof item === 'object')
      .sort((left, right) => compareText(String(right[1].updatedAt ?? ''), String(left[1].updatedAt ?? '')))
      .slice(0, SEARCH_USAGE_LIMITS.sessions)
      .map(([key, item]) => [key, { ...item, shown: (Array.isArray(item.shown) ? item.shown : []).slice(-SEARCH_USAGE_LIMITS.shownPerSession) }]);
    const next = {
      schemaVersion: 1,
      sessions: Object.fromEntries(sessions),
      injections: usage.injections.slice(-SEARCH_USAGE_LIMITS.injections),
      searches: usage.searches.slice(-SEARCH_USAGE_LIMITS.searches),
    };
    await atomicWriteFile(path.join(root, SEARCH_USAGE_FILE), `${JSON.stringify(next)}\n`);
    return result;
  }, { timeoutMs: options.timeoutMs ?? 500 });
}
