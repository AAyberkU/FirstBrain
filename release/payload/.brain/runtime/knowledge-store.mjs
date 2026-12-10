import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readJson, transactionalWriteFiles } from './lib/atomic-write.mjs';
import { withFileLock } from './lib/file-lock.mjs';
import {
  LEGACY_PROCESSED_DAILY_SCHEMA,
  MARKER_KINDS,
  markerFamilies,
  PEOPLE_INDEX_MARKERS,
  PERSON_MARKERS,
  PROCESSED_DAILY_SCHEMA,
} from './lib/identity.mjs';
import { assertSafePersistentText, redactCredentials, validateKnowledge, validateKnowledgeOperation, validatePersonName } from './lib/validate.mjs';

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
  if (frontmatter.length !== 5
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
  const body = normalized.slice(closing + '\n---\n'.length);
  if (!body.startsWith(`\n# ${title.replace(/\r?\n/gu, ' ')}\n\n`)) throw new Error('Compiled knowledge heading is malformed.');
  const provenance = ['## Source digests', '', ...sourceDigests.map((item) => `- \`${item}\``), ''].join('\n');
  if (!body.endsWith(provenance)) throw new Error('Compiled knowledge provenance footer is malformed.');
  return Object.freeze({ title, sourceDigests: Object.freeze([...sourceDigests]), tags: Object.freeze([...tags]) });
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
  // inspectCompiledKnowledge guarantees five frontmatter lines, the closing `---` (index 6), a blank
  // line, the runtime heading (index 8), and a blank line before the first body line (index 10). The
  // content ends with a newline, so the runtime footer is the last digest-count + 3 split lines.
  const first = /^#[ \t]+(.+?)[ \t]*$/u.exec(text(10));
  if (first && normalizedTitle(first[1]) === normalizedTitle(metadata.title)) {
    let next = 11;
    while (next < lines.length && blank(next)) next += 1;
    return { kind: 'titleHeadings', lines: [...lines.slice(0, 10), ...lines.slice(next)] };
  }
  const footer = lines.length - metadata.sourceDigests.length - 3;
  if (footer < 12 || text(footer) !== '## Source digests' || !blank(footer - 1)) return undefined;
  // A model-written section directly before the footer: its heading, then only digest items and blanks.
  let start = footer - 1;
  let digests = 0;
  while (start > 10 && (blank(start) || DIGEST_ITEM.test(text(start)))) {
    if (!blank(start)) digests += 1;
    start -= 1;
  }
  if (digests === 0 || start <= 10 || !SOURCE_DIGESTS_LINE.test(text(start))) return undefined;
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
// `options.articleDate` is the `updated` date of written notes.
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
        const articleContent = generatedText(articleMarkdown(article, options.articleDate), safety);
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
        const articleContent = generatedText(articleMarkdown(article, options.articleDate), safety);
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
    const changes = [...articleChanges, ...people.changes];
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
