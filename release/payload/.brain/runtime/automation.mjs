// Harness-neutral Brain automation shared by the Kilo plugin and the Claude Code adapter.
// Adapters supply normalized conversation messages and a model invoker; everything else (bounded
// chunking, strict summary/compile protocols, validation, persistence, the daily compile gate, and
// the automatic checkpoint) is implemented once here on top of the runtime core.
import { createHash, randomBytes } from 'node:crypto';
import { access, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { CONTINUITY_MARKERS, findMarkedBlock, SUMMARY_ENTRY_BEGIN_SOURCE } from './lib/identity.mjs';

export const PACKAGE_ID = 'firstbrain';
// The official version marker at the vault root (`.beyin-version` before 1.0.0; the runtime never
// reads the legacy name).
export const VERSION_MARKER = '.firstbrain-version';
export const PACKAGE_VERSION = '1.1.0';
const STATE_ROOT = path.join('.brain', 'runtime', 'state');
const CURSOR_FILE = path.join(STATE_ROOT, 'plugin-cursors.json');
const COMPILE_FILE = path.join(STATE_ROOT, 'plugin-compile.json');
// Event ID prefix of bulk thread-review entries (REVIEW_EVENT_PREFIX in memory-store.mjs). They carry
// only thread updates, so compilation records them as processed without sending them to the model.
const REVIEW_EVENT_PREFIX = 'review:';
export const UPDATE_PENDING_FILE = path.join(STATE_ROOT, 'package-update-pending.json');

// existingThreadIdCharacters bounds the summary model's list of every active thread ID (least recently
// touched dropped first); existingThreadCharacters bounds the full {id, text} threads chosen for the
// chunk (same-job, then ID tokens found in the chunk, then most recently touched).
// The compact concept catalog is measured against a 1,000,000-token compile model window (Claude Opus
// and GPT-6 Sol both accept it) at a conservative 1.8 characters per token (the catalog JSON measured
// about 1.9): above 50% (900,000 characters) session context warns, and above 75% (1,350,000
// characters) the least relevant concepts are left out so compilation never stops on catalog size.
export const AUTOMATION_LIMITS = Object.freeze({
  sourceCharacters: 24_000,
  injectedMemoryCharacters: 9_000,
  compactionCharacters: 6_000,
  compileSummaryCharacters: 48_000,
  compileBatchCharacters: 96_000,
  compileBatchesPerRun: 2,
  compileContextCharacters: 48_000,
  compileCatalogWarnCharacters: 900_000,
  compileCatalogCharacters: 1_350_000,
  existingThreadCharacters: 12_000,
  existingThreadIdCharacters: 48_000,
  internalSessionHistory: 512,
  compileOperations: 16,
  compileContextRequests: 16,
  personCatalogCharacters: 8_000,
  personContextCharacters: 16_000,
});

export const SUMMARY_SYSTEM = `You are the isolated FirstBrain summarizer. Return exactly one JSON object and no other text.
+Never include raw messages, transcripts, dialogue blocks, hidden reasoning, tool activity, file contents, or quoted conversation.
+Never output a credential value (password, token, API key, private key). If the conversation saved one to the secrets vault, write only a reference such as "GitHub token → secrets/github.md".
+Record only durable, useful information supported by the supplied user and final-assistant text. Do not invent facts.
+If there is no durable content, return exactly {"kind":"no-content"}.
+Input: existingThreadIds lists every active thread ID, most recently touched first; existingThreads gives the full text of the threads most relevant to this chunk; projectNames lists the vault's project note names.
+A thread is unfinished work that needs action in a later session. Offers or suggestions the user has not accepted, and steps completed within this chunk, are not threads.
+Before opening a thread, look for the same topic in existingThreadIds; if one exists, update it with its exact ID instead. Name a new ID after the matching projectNames entry when the work belongs to a project ("<project>-<topic>"), otherwise use a short stable topic prefix.
+Any ID in existingThreadIds may be updated or resolved. Resolve a thread when this chunk shows it is done or another thread supersedes it. Never omit, replace, or resolve an existing thread merely because this chunk does not mention it.
+Represent thread changes explicitly: open creates a new stable lowercase ID, update replaces the whole text of a matching ID (write it complete), and resolve removes only a matching ID. For resolve, text must be empty.
+Keep each thread text under 1,000 characters: the current state and the open next steps, not history. When updating a long thread, rewrite it shorter instead of appending to it.
+Keep the title under 200 characters and each fact and decision under 1,000 characters.
+Never write a role word directly followed by a colon anywhere (user:, assistant:, AI:, model:, system:, human:, Q:, A:); write prose such as "The user wants …" or "the model is Opus".
+Otherwise return exactly this shape:
+{"kind":"summary","title":"concise non-personal heading","summary":"concise synthesized prose","facts":["..."],"decisions":["..."],"projects":["..."],"people":["Name — relation to the user — involvement and durable facts from this chunk"],"threadUpdates":[{"id":"stable-thread-id","operation":"open","text":"concise active thread"}],"tags":["portable-tag"],"ruleCandidates":["..."]}
+ruleCandidates lists at most 5 lasting working rules the user stated in this chunk: an explicit correction of how the assistant works or answers, or a stated lasting preference ("from now on", "always", "never", "I prefer"). Write each as one concise imperative rule under 300 characters on one line, in the user's language. Leave out one-off task instructions, preferences that only apply to the current task, and any rule the chunk shows was already saved to memory/rules.md or another note. Usually it is empty.
+people lists only real humans the user named or discussed, one entry per person, each under 200 characters: "Name — relation to the user — what they are involved in and durable facts from this chunk". Write the name as the user gave it, keeping non-ASCII letters such as ç, ğ, ı, ö, ş, ü.
+Include the relation only when the user explicitly stated it; otherwise write "Name — involvement and facts". Never infer, guess, or embellish a relation.
+Never list AI agents, subagents, teammates, assistants, model names, bots, tools, accounts, or identifiers such as slot-46, rev-45, or a qa teammate in people.
+Record every person the user named even when the topic is personal, family, or health related. Keep different people as separate entries; never merge people the conversation distinguishes.
+Do not add fields. Arrays, including threadUpdates, may be empty. Output strict JSON only.`.replace(/^\+/gmu, '');

export const COMPILE_SYSTEM = `You are the isolated FirstBrain compiler. Return exactly one JSON object and no other text.
+Use only the supplied pending validated summaries, compact concept catalog, and full compiled context. Never output raw messages, transcripts, dialogue, hidden reasoning, or tool instructions.
+Never output a credential value (password, token, API key, private key); keep a vault reference such as "GitHub token → secrets/github.md" as written.
+Return exactly {"operations":[]} when no durable compilation is warranted.
+On the initial phase, either return final operations or request additional existing full context with exactly {"requestContext":["allowlisted-catalog-slug"]}. Never combine these forms.
+On the final phase, return operations and never request more context. There is at most one context-request pass.
+Return up to 16 allowlisted operations in this exact shape:
+{"operations":[{"type":"upsert-knowledge","article":{"slug":"lowercase-hyphen-slug","title":"Title","body":"synthesized Markdown body","sourceDigests":["64-character source digest"],"tags":["portable-tag"],"keywords":["search term"]}},{"type":"retire-knowledge","slug":"existing-compiled-context-slug"}]}
+Every upsert source digest must come from allowedSourceDigests. Update or retire an existing slug only when its full current content is in compiledContext. New slugs and titles must not conflict with catalog identity. Retirement has no sourceDigests field.
+Before creating a slug, look in conceptCatalog for an article on the same subject (same product, project, feature, mechanic, device, or policy). If one exists, extend it by upserting its existing slug instead of opening a new one; request its full context first when it is not in compiledContext.
+When a pending summary changes or supersedes a fact in an existing article, rewrite that article so it states only the current fact (a one-line history note is fine). Retire an article whose whole subject is obsolete or now covered by another article.
+Record durable knowledge only. Leave out transient state such as commits ahead or behind, uncommitted, pushed, or pending status, test-run counts, commit-hash lists, and session narration; that belongs in threads.
+Name slugs and titles after the stable identity of the subject, never after an ordinal or sequence position that can change (chapter, level, batch, or phase numbers). Avoid date suffixes unless the date is the identity.
+The body must not start with the title heading or contain a "Source digests" section; the runtime adds both.
+keywords lists 6 to 16 short search terms (1 to 3 words each, no sentences) that a user might type to find the article: its names, synonyms, abbreviations, and main concepts, in English and in every other language of keywordLanguages (for example the Turkish words for them). When updating an existing article, keep its still-valid keywords from compiledContext and add new ones.
+Person notes: for a real human listed under People in the pending summaries, you may also return {"type":"upsert-person","person":{"name":"Person Name","relation":"","involvement":"synthesized Markdown on what they are involved in","facts":[{"date":"YYYY-MM-DD","text":"one durable fact"}],"sourceDigests":["64-character source digest"]}}.
+name is the person's name exactly as the user gave it, keeping non-ASCII letters, without / \\ : * ? " < > | # ^ [ ]. relation is non-empty only when a summary states the user's relation explicitly; never infer one. Facts are dated durable facts, including personal or health details the user shared.
+personCatalog lists existing person note names; personContext holds the current generated profile of existing notes named in the summaries. For a name in personCatalog, upsert only when it is in personContext, and return the complete updated profile that keeps still-valid facts and adds new ones. Never create person notes for AI agents, subagents, teammates, models, bots, or IDs, and never merge people the summaries distinguish.
+Do not add fields. Output strict JSON only.`.replace(/^\+/gmu, '');

// The vault's `secrets.mode` as runtime options ('block' when the config has no secrets block). In
// vault mode the runtime redacts credential material from every generated memory object and stops
// rejecting credential patterns in persisted text; in block mode credentials are rejected as before.
export function secretsOptions(config) {
  return { secretsMode: config?.secrets?.mode === 'vault' ? 'vault' : 'block' };
}

// The vault's optional git.backup, passed through unchanged; the checkpoint validates it.
export function backupOptions(config) {
  return config?.git?.backup === undefined ? {} : { backup: config.git.backup };
}

export class BrainError extends Error {
  constructor(code, stage, cause) {
    super(code);
    this.name = 'BrainError';
    this.code = code;
    this.stage = stage;
    this.cause = cause;
  }
}

// Adapters define their own BrainError class before the runtime loads, so classification must not
// depend on class identity across module boundaries.
export function isBrainError(error) {
  return error instanceof Error && error.name === 'BrainError' && typeof error.code === 'string';
}

export function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compilationInputDigest(summaryContext, catalog) {
  return digest(JSON.stringify({
    entries: summaryContext.pendingSummaries,
    digests: summaryContext.allowedSourceDigests,
    catalog,
  }));
}

function exactKeys(value, expected, stage) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BrainError('SCHEMA_FAILURE', stage);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new BrainError('SCHEMA_FAILURE', stage);
  }
}

export function localDate(now) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

async function isFile(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

export async function updatePending(root) {
  return isFile(path.join(root, UPDATE_PENDING_FILE));
}

// Stable identity of one normalized conversation message; operational or ineligible messages keep
// their identity so cursors can advance past them.
export function messageDigest(identity, role, text) {
  return digest(`${identity}:${role ?? 'other'}:${digest(text)}`);
}

export function boundedThreadList(items, characterLimit) {
  const result = [];
  let used = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const size = String(item.id ?? '').length + String(item.text ?? '').length;
    if (result.length >= 100 || used + size > characterLimit) break;
    result.push({ id: item.id, text: item.text });
    used += size;
  }
  return result;
}

// ID tokens too generic to identify a thread's topic in chunk text.
const GENERIC_THREAD_TOKENS = new Set([
  'pending', 'decision', 'decisions', 'setup', 'status', 'task', 'tasks', 'work', 'plan', 'plans', 'planning',
  'update', 'updates', 'next', 'step', 'steps', 'todo', 'open', 'follow', 'followup', 'review', 'check',
  'test', 'tests', 'testing', 'issue', 'issues', 'change', 'changes', 'item', 'items', 'note', 'notes',
  'thread', 'session', 'user', 'wait', 'waiting', 'approval', 'approve', 'done', 'final', 'draft', 'later',
  'phase', 'part', 'fix', 'fixes', 'idea', 'ideas', 'question', 'questions', 'verify', 'verification',
]);
const THREAD_ID_TEXT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;

function threadIdTokens(id) {
  return [...new Set(id.split(/[._-]/u).filter((token) => token.length >= 4 && !/^\d+$/u.test(token) && !GENERIC_THREAD_TOKENS.has(token)))];
}

// Number of a thread ID's topic tokens found in the chunk: as a whole word, or (tokens of five or
// more characters) inside a word, so `brain` matches "FirstBrain".
function chunkRelevance(id, words, memo) {
  let score = 0;
  for (const token of threadIdTokens(id)) {
    let hit = memo.get(token);
    if (hit === undefined) {
      hit = words.set.has(token) || (token.length >= 5 && words.joined.includes(token));
      memo.set(token, hit);
    }
    if (hit) score += 1;
  }
  return score;
}

// Thread context for one summary chunk. `threads` is the complete active list ({ id, text }),
// `touches` the daily-file touch order (oldest first), `jobTouched` the IDs opened or updated earlier
// in this job (oldest first), and `text` the chunk's message text.
// - existingThreadIds: every active ID, same-job first, then most recently touched, then the
//   untouched rest by ID, cut from the least recent end at `idCharacters` (JSON size).
// - existingThreads: full threads within `threadCharacters` (at most `maximumThreads`): every same-job
//   thread, then threads whose ID tokens occur in the chunk (more matches first; an ID that starts with
//   a `projectNames` entry the chunk mentions counts two more), then the most recently touched.
export function summaryThreadContext(threads, options = {}) {
  const {
    touches = new Map(), jobTouched = [], text = '', projectNames = [], idCharacters = AUTOMATION_LIMITS.existingThreadIdCharacters,
    threadCharacters = AUTOMATION_LIMITS.existingThreadCharacters, maximumThreads = 100,
  } = options;
  const jobRank = new Map(jobTouched.map((id, index) => [id, index]));
  const touchRank = new Map([...touches.keys()].map((id, index) => [id, index]));
  const ordered = (Array.isArray(threads) ? threads : []).filter((item) => typeof item?.id === 'string' && typeof item.text === 'string')
    .sort((left, right) => {
      const leftJob = jobRank.get(left.id) ?? -1;
      const rightJob = jobRank.get(right.id) ?? -1;
      if (leftJob !== rightJob) return rightJob - leftJob;
      const leftTouch = touchRank.get(left.id) ?? -1;
      const rightTouch = touchRank.get(right.id) ?? -1;
      if (leftTouch !== rightTouch) return rightTouch - leftTouch;
      return compareText(left.id, right.id);
    });
  const existingThreadIds = [];
  let idsUsed = 2;
  for (const thread of ordered) {
    const size = thread.id.length + 3;
    if (idsUsed + size > idCharacters) break;
    existingThreadIds.push(thread.id);
    idsUsed += size;
  }
  const tokens = String(text).toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? [];
  const words = { set: new Set(tokens), joined: ` ${[...new Set(tokens)].join(' ')} ` };
  const memo = new Map();
  // Project names compared without separators, so "Skip Intro" or "skipintro" both mention skip-intro.
  const compactText = tokens.join('');
  const mentioned = (Array.isArray(projectNames) ? projectNames : []).map((name) => String(name).replace(/[._-]/gu, ''))
    .filter((name) => name.length >= 5 && compactText.includes(name));
  const projectBoost = (id) => (mentioned.some((name) => id.replace(/[._-]/gu, '').startsWith(name)) ? 2 : 0);
  const position = new Map(ordered.map((thread, index) => [thread.id, index]));
  const relevant = ordered.filter((thread) => !jobRank.has(thread.id))
    .map((thread) => ({ thread, score: chunkRelevance(thread.id, words, memo) + projectBoost(thread.id) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || position.get(left.thread.id) - position.get(right.thread.id));
  const existingThreads = [];
  const chosen = new Set();
  let used = 0;
  const take = (thread, always) => {
    if (chosen.has(thread.id)) return;
    const size = thread.id.length + thread.text.length;
    if (!always && (existingThreads.length >= maximumThreads || used + size > threadCharacters)) return;
    existingThreads.push({ id: thread.id, text: thread.text });
    chosen.add(thread.id);
    used += size;
  };
  for (const thread of ordered) if (jobRank.has(thread.id)) take(thread, true);
  for (const { thread } of relevant) take(thread, false);
  for (const thread of ordered) take(thread, false);
  return { existingThreadIds, existingThreads };
}

// Lowercase names of `projects/*.md` notes that are valid thread-ID prefixes, so the summary model can
// start new thread IDs with the matching project. Unreadable folders yield no names.
async function vaultProjectNames(root) {
  let entries;
  try {
    entries = await readdir(path.join(root, 'projects'), { withFileTypes: true });
  } catch {
    return [];
  }
  const names = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || !/\.md$/iu.test(entry.name) || entry.name.startsWith('_')) continue;
    const name = entry.name.slice(0, -3).trim().toLocaleLowerCase('en-US').replace(/[\s_]+/gu, '-');
    if (name.length <= 64 && THREAD_ID_TEXT.test(name)) names.add(name);
  }
  return [...names].sort(compareText).slice(0, 200);
}

function cursorStart(messages, cursor) {
  if (!cursor?.messageDigest) return { index: 0, offset: 0 };
  const index = messages.findIndex((message) => message.messageDigest === cursor.messageDigest);
  if (index < 0) return { index: 0, offset: 0 };
  const length = messages[index].text.length;
  const offset = Number.isInteger(cursor.characterOffset) ? cursor.characterOffset : length;
  if (offset < 0 || offset > length) return { index: 0, offset: 0 };
  return offset < length ? { index, offset } : { index: index + 1, offset: 0 };
}

export function nextSourceChunk(messages, cursor, limit) {
  const start = cursorStart(messages, cursor);
  if (start.index >= messages.length) return { complete: true, entries: [], cursor };
  const entries = [];
  let used = 0;
  let nextCursor = cursor;
  for (let index = start.index; index < messages.length; index += 1) {
    const message = messages[index];
    let offset = index === start.index ? start.offset : 0;
    if (!message.role || !message.text) {
      nextCursor = { messageDigest: message.messageDigest, characterOffset: 0 };
      continue;
    }
    while (offset < message.text.length) {
      const available = limit - used;
      if (available <= 0) return { complete: false, entries, cursor: nextCursor };
      const remaining = message.text.length - offset;
      const take = Math.min(available, remaining);
      entries.push({ role: message.role, text: message.text.slice(offset, offset + take) });
      offset += take;
      used += take;
      nextCursor = { messageDigest: message.messageDigest, characterOffset: offset };
      if (used >= limit) {
        const complete = offset >= message.text.length && index === messages.length - 1;
        return { complete, entries, cursor: nextCursor };
      }
    }
  }
  return { complete: true, entries, cursor: nextCursor };
}

// Eligible characters after the cursor; used by adapters that defer summarization until enough new
// conversation has accumulated.
export function pendingSourceCharacters(messages, cursor) {
  const start = cursorStart(messages, cursor);
  let total = 0;
  for (let index = start.index; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message.role || !message.text) continue;
    total += message.text.length - (index === start.index ? start.offset : 0);
  }
  return total;
}

export function parseStrictJsonText(value, stage) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.startsWith('```') || text.endsWith('```')) throw new BrainError('SCHEMA_FAILURE', stage);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BrainError('SCHEMA_FAILURE', stage, error);
  }
}

export function summaryResult(value, metadata, runtime, maximumCharacters, options = {}) {
  if (value?.kind === 'no-content') {
    exactKeys(value, ['kind'], 'summary-result');
    return { kind: 'no-content' };
  }
  const resultKeys = ['kind', 'title', 'summary', 'facts', 'decisions', 'projects', 'people', 'threadUpdates', 'tags'];
  // ruleCandidates is optional: a model following an older prompt or schema may omit it.
  exactKeys(value, Object.hasOwn(value ?? {}, 'ruleCandidates') ? [...resultKeys, 'ruleCandidates'] : resultKeys, 'summary-result');
  if (value.kind !== 'summary') throw new BrainError('SCHEMA_FAILURE', 'summary-result');
  try {
    // Over-long fields are shortened first (fitSummaryToLimits) so one long thread or fact cannot
    // reject the summary and stall the session cursor; every other rule still rejects.
    const summary = runtime.validateSummary(runtime.fitSummaryToLimits({
      eventId: metadata.eventId,
      sourceDigest: metadata.sourceDigest,
      date: metadata.date,
      title: value.title,
      summary: value.summary,
      facts: value.facts,
      decisions: value.decisions,
      projects: value.projects,
      people: value.people,
      threadUpdates: value.threadUpdates,
      tags: value.tags,
      ...(Object.hasOwn(value, 'ruleCandidates') ? { ruleCandidates: value.ruleCandidates } : {}),
    }, options), options);
    runtime.assertValidatedSummaryEntryWithinLimit(summary, maximumCharacters, options);
    return {
      kind: 'summary',
      summary,
    };
  } catch (error) {
    throw new BrainError('SCHEMA_FAILURE', 'summary-result', error);
  }
}

function normalizedTitleIdentity(value) {
  return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

// Name recorded for a skipped person operation: the validated name, or a fixed placeholder so that
// arbitrary invalid model text never reaches runtime state.
function skippedPersonName(runtime, operation) {
  try {
    return runtime.validatePersonName(operation?.person?.name);
  } catch {
    return '(invalid name)';
  }
}

// Validates the compiler result. Invalid knowledge operations fail the whole batch. Person operations
// never do: an invalid, duplicated, or non-allowlisted `upsert-person` is dropped and appended to
// `skippedPeople` ({ name, reason }) so the rest of the batch still persists and advances the ledger.
// `options.hiddenSlugs` are catalog concepts left out of an over-bound catalog; a knowledge operation
// that collides with one (by slug or title) is reported in `options.skippedKnowledge` and skipped,
// because the model could not see it. Every other identity conflict still fails closed.
export function compileResult(value, allowedDigests, fullContext, catalogBySlug, catalogTitleSlugs, runtime, operationLimit, skippedPeople = [], options = {}) {
  const { hiddenSlugs = new Set(), skippedKnowledge = [], ...validation } = options;
  exactKeys(value, ['operations'], 'compile-result');
  if (!Array.isArray(value.operations) || value.operations.length > operationLimit) throw new BrainError('SCHEMA_FAILURE', 'compile-result');
  const slugs = new Set();
  const people = new Set();
  const validatedOperations = value.operations.flatMap((operation) => {
    if (operation !== null && typeof operation === 'object' && operation.type === 'upsert-person') {
      let validated;
      try {
        validated = runtime.validateKnowledgeOperation(operation, validation);
      } catch {
        skippedPeople.push({ name: skippedPersonName(runtime, operation), reason: 'invalid-person-operation' });
        return [];
      }
      // Existing-note context and marker checks happen in the store, which also skips and reports.
      const identity = runtime.personIdentity(validated.person.name);
      if (people.has(identity)) {
        skippedPeople.push({ name: validated.person.name, reason: 'duplicate-person-in-batch' });
        return [];
      }
      if (validated.person.sourceDigests.some((item) => !allowedDigests.has(item))) {
        skippedPeople.push({ name: validated.person.name, reason: 'person-digest-not-allowlisted' });
        return [];
      }
      people.add(identity);
      return [validated];
    }
    let validated;
    try {
      validated = runtime.validateKnowledgeOperation(operation, validation);
    } catch (error) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-operation', error);
    }
    const slug = validated.type === 'upsert-knowledge' ? validated.article.slug : validated.slug;
    if (hiddenSlugs.has(slug) && !fullContext.has(slug)) {
      skippedKnowledge.push({ slug, reason: 'hidden-catalog-slug' });
      return [];
    }
    if (slugs.has(slug)) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-provenance');
    }
    if (validated.type === 'upsert-knowledge' && validated.article.sourceDigests.some((item) => !allowedDigests.has(item))) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-provenance');
    }
    if (catalogBySlug.has(slug) && !fullContext.has(slug)) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-existing-context');
    }
    if (validated.type === 'retire-knowledge' && !catalogBySlug.has(slug)) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-retirement-context');
    }
    slugs.add(slug);
    return validated;
  });
  const operations = validatedOperations.filter((operation) => {
    if (operation.type !== 'upsert-knowledge') return true;
    const owner = catalogTitleSlugs.get(normalizedTitleIdentity(operation.article.title));
    if (!owner || owner === operation.article.slug || !hiddenSlugs.has(owner)) return true;
    skippedKnowledge.push({ slug: operation.article.slug, reason: 'hidden-catalog-title' });
    return false;
  });
  const proposedTitles = new Map([...catalogBySlug].map(([slug, item]) => [slug, normalizedTitleIdentity(item.title)]));
  for (const operation of operations) {
    if (operation.type === 'upsert-person') continue;
    const slug = operation.type === 'upsert-knowledge' ? operation.article.slug : operation.slug;
    if (operation.type === 'retire-knowledge') {
      proposedTitles.delete(slug);
      continue;
    }
    const identity = normalizedTitleIdentity(operation.article.title);
    const existingOwner = catalogTitleSlugs.get(identity);
    if (existingOwner && existingOwner !== slug) throw new BrainError('SCHEMA_FAILURE', 'compile-catalog-identity');
    proposedTitles.set(slug, identity);
  }
  const proposedOwners = new Map();
  for (const [slug, identity] of proposedTitles) {
    if (proposedOwners.has(identity) && proposedOwners.get(identity) !== slug) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-plan-title-identity');
    }
    proposedOwners.set(identity, slug);
  }
  return operations;
}

function contextRequest(value, catalogBySlug, preloaded, limit) {
  exactKeys(value, ['requestContext'], 'compile-context-request');
  if (!Array.isArray(value.requestContext) || value.requestContext.length === 0 || value.requestContext.length > limit) {
    throw new BrainError('SCHEMA_FAILURE', 'compile-context-request');
  }
  const seen = new Set();
  return value.requestContext.map((slug) => {
    if (typeof slug !== 'string' || !catalogBySlug.has(slug) || preloaded.has(slug) || seen.has(slug)) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-context-request');
    }
    seen.add(slug);
    return slug;
  });
}

// Session continuity injection. Pure read side: it renders the generated recent sessions and the
// active threads ordered by their latest open/update in `memory/daily/`, and never changes how
// threads, summaries, daily entries, or ledgers are written. A thread untouched for
// DORMANT_THREAD_DAYS local days is counted on one line instead of listed; it is never resolved.
export const DORMANT_THREAD_DAYS = 14;
const DORMANT_LINE_CHARACTERS = 320;
const THREAD_ID_PATTERN = '[a-z0-9]+(?:[._-][a-z0-9]+)*';
const THREAD_LINE = new RegExp(`^- \`(${THREAD_ID_PATTERN})\` — \\S`, 'u');
const THREAD_TOUCH = new RegExp(`^- \`(${THREAD_ID_PATTERN})\` — (?:open|update):`, 'u');

// The generated section of either marker family (lib/identity.mjs), else the whole content.
function generatedContinuity(content) {
  const found = findMarkedBlock(content, CONTINUITY_MARKERS);
  return found ? content.slice(found.start + found.pair.start.length, found.end - found.pair.end.length) : content;
}

// Whole lines from the start of `text` within `limit` characters; only a single line longer than the
// limit is cut.
function headLines(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf('\n', limit);
  return (cut > 0 ? text.slice(0, cut) : text.slice(0, limit)).trimEnd();
}

function fileSection(header, body, limit) {
  const bounded = headLines(body, limit - header.length - 1);
  return bounded ? `${header}\n${bounded}` : '';
}

// Whole session blocks of memory/recent-sessions.md (a `- ` line plus its indented continuation
// lines), newest first, within `limit`; the generated heading and window line are dropped.
function recentSessionsSection(content, limit) {
  const blocks = [];
  for (const line of generatedContinuity(content).split(/\r?\n/u)) {
    if (!line.trim() || /^#+ /u.test(line) || /^Up to \d+ sessions active from /u.test(line)
      || /^No validated session with facts, decisions, or thread updates/u.test(line)) continue;
    if (/^\s/u.test(line) && blocks.length) blocks[blocks.length - 1].push(line.trimEnd());
    else blocks.push([line.trimEnd()]);
  }
  const header = '## Recent sessions, newest first (memory/recent-sessions.md)';
  let available = limit - header.length;
  const shown = [];
  for (const block of blocks) {
    const text = block.join('\n');
    if (text.length + 1 > available) break;
    shown.push(text);
    available -= text.length + 1;
  }
  return shown.length ? [header, ...shown].join('\n') : '';
}

function activeThreadLines(content) {
  const seen = new Set();
  const threads = [];
  for (const line of generatedContinuity(content).split(/\r?\n/u)) {
    const match = THREAD_LINE.exec(line);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    threads.push({ id: match[1], line: line.trimEnd() });
  }
  return threads;
}

function dormantCutoff(now) {
  return localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - DORMANT_THREAD_DAYS));
}

// Latest open/update of each thread in daily files dated after `cutoff` ('' scans every file); the
// Map's insertion order runs from the oldest to the newest touch. Files and entries are
// chronological, so a later match is a more recent touch.
async function threadTouches(root, cutoff = '') {
  const dailyRoot = path.join(root, 'memory', 'daily');
  let names;
  try {
    names = (await readdir(dailyRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/u.test(entry.name) && entry.name.slice(0, 10) > cutoff)
      .map((entry) => entry.name).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map();
    throw error;
  }
  const touches = new Map();
  for (const name of names) {
    let inThreadUpdates = false;
    for (const line of (await readFile(path.join(dailyRoot, name), 'utf8')).split(/\r?\n/u)) {
      if (line.startsWith('#')) {
        inThreadUpdates = /^#+ Thread updates\s*$/u.test(line);
        continue;
      }
      const match = inThreadUpdates ? THREAD_TOUCH.exec(line) : null;
      if (match) {
        touches.delete(match[1]);
        touches.set(match[1], name.slice(0, 10));
      }
    }
  }
  return touches;
}

function dormantLine(dormant, limit) {
  if (dormant.length === 0) return '';
  const counts = new Map();
  for (const thread of dormant) {
    const prefix = thread.id.split('-')[0];
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  const groups = [...counts].sort((left, right) => right[1] - left[1] || compareText(left[0], right[0]))
    .map(([prefix, count]) => `${prefix} (${count})`);
  const head = `Dormant (untouched ≥${DORMANT_THREAD_DAYS} days, not resolved)`;
  const tail = ` — ${dormant.length} total; read memory/threads.md when needed.`;
  for (let shown = groups.length; shown >= 0; shown -= 1) {
    const listed = groups.slice(0, shown).join(', ') + (shown < groups.length ? (shown ? ', …' : '…') : '');
    const line = `${head}: ${listed}${tail}`;
    if (line.length <= limit) return line;
  }
  return '';
}

function threadsSection(content, touches, limit) {
  const threads = activeThreadLines(content);
  if (threads.length === 0) return '';
  // Map insertion order is oldest to newest touch.
  const rank = new Map([...touches.keys()].map((id, index) => [id, index]));
  const recent = threads.filter((thread) => rank.has(thread.id)).sort((left, right) => rank.get(right.id) - rank.get(left.id));
  const dormant = threads.filter((thread) => !rank.has(thread.id));
  const header = (shown) => `## Active threads, newest first (memory/threads.md): ${shown} of ${recent.length} shown`;
  let available = limit - header(recent.length).length;
  if (available < 0) return '';
  const dormantText = dormantLine(dormant, Math.min(DORMANT_LINE_CHARACTERS, available - 1));
  if (dormantText) available -= dormantText.length + 1;
  const shown = [];
  for (const thread of recent) {
    if (thread.line.length + 1 > available) continue;
    shown.push(thread.line);
    available -= thread.line.length + 1;
  }
  if (shown.length === 0 && !dormantText) return '';
  return [header(shown.length), ...shown, ...(dormantText ? [dormantText] : [])].join('\n');
}

function fileLimit(perFileLimit, name) {
  if (typeof perFileLimit === 'number') return perFileLimit;
  const value = perFileLimit?.[name];
  return Number.isInteger(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
}

// `perFileLimit` is one character limit for every file or a map of file name to limit; files absent
// from the map share whatever remains of `limit`. Every section, including its header, fits its limit.
export async function boundedMemory(ctx, names, limit, perFileLimit = 2_500) {
  const sections = [];
  let remaining = limit;
  let touches;
  for (const name of names) {
    if (remaining <= 0) break;
    const sectionLimit = Math.min(remaining, fileLimit(perFileLimit, name));
    try {
      const content = await readFile(path.join(ctx.root, 'memory', name), 'utf8');
      ctx.runtime.assertSafePersistentText(content, `curated memory ${name}`, secretsOptions(ctx.config));
      let section;
      if (name === 'recent-sessions.md') {
        section = recentSessionsSection(content, sectionLimit);
      } else if (name === 'threads.md') {
        touches ??= await threadTouches(ctx.root, dormantCutoff(typeof ctx.clock === 'function' ? ctx.clock() : new Date()));
        section = threadsSection(content, touches, sectionLimit);
      } else {
        section = fileSection(`## ${name}`, content.trim(), sectionLimit);
      }
      if (!section) continue;
      sections.push(section);
      remaining -= section.length + 2;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new BrainError('WRITE_FAILURE', 'context-read', error);
    }
  }
  return sections.join('\n\n');
}

async function validatedSummaryContext(ctx) {
  const dailyRoot = path.join(ctx.root, 'memory', 'daily');
  let names;
  try {
    names = (await readdir(dailyRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/u.test(entry.name))
      .map((entry) => entry.name).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return { pendingSummaries: [], processedPairs: [], allowedSourceDigests: [], dailyPaths: [], pendingCount: 0, overflowCount: 0 };
    throw new BrainError('WRITE_FAILURE', 'compile-summary-read', error);
  }
  let ledger;
  try {
    ledger = await ctx.runtime.readProcessedDailyLedger(ctx.root);
  } catch (error) {
    throw new BrainError('SCHEMA_FAILURE', 'compile-ledger-read', error);
  }
  const processed = new Set(ledger.processed.map((item) => `${item.eventId}\u0000${item.sourceDigest}`));
  const pending = [];
  const reviewed = [];
  const seen = new Set();
  for (const name of names) {
    const content = await readFile(path.join(dailyRoot, name), 'utf8');
    let entries;
    try {
      entries = ctx.runtime.parseValidatedSummaryDocument(content, secretsOptions(ctx.config));
    } catch (error) {
      throw new BrainError('SCHEMA_FAILURE', 'compile-summary-provenance', error);
    }
    for (const entry of entries) {
      const key = `${entry.eventId}\u0000${entry.sourceDigest}`;
      if (seen.has(key)) throw new BrainError('SCHEMA_FAILURE', 'compile-summary-duplicate');
      seen.add(key);
      if (processed.has(key)) continue;
      if (entry.eventId.startsWith(REVIEW_EVENT_PREFIX)) {
        reviewed.push({ eventId: entry.eventId, sourceDigest: entry.sourceDigest, dailyPath: path.join('memory', 'daily', name) });
        continue;
      }
      try {
        ctx.runtime.assertSafePersistentText(entry.body, 'validated summary compile context', secretsOptions(ctx.config));
      } catch (error) {
        throw new BrainError('SCHEMA_FAILURE', 'compile-summary-safety', error);
      }
      pending.push({
        eventId: entry.eventId,
        sourceDigest: entry.sourceDigest,
        date: name.slice(0, 10),
        markdown: entry.body.trim(),
        dailyPath: path.join('memory', 'daily', name),
      });
    }
  }
  const selected = [];
  let used = 0;
  for (const entry of pending) {
    const size = entry.markdown.length + (selected.length ? 2 : 0);
    if (used + size > (ctx.limits.compileBatchCharacters ?? ctx.limits.compileSummaryCharacters)) break;
    selected.push(entry);
    used += size;
  }
  // Every unprocessed bulk thread-review entry joins the batch's processed pairs and checkpoint daily
  // paths without being sent to the model or counting against the batch cap.
  return {
    pendingSummaries: selected.map(({ dailyPath: _dailyPath, ...entry }) => entry),
    processedPairs: [...selected, ...reviewed].map(({ eventId, sourceDigest }) => ({ eventId, sourceDigest })),
    allowedSourceDigests: [...new Set(selected.map((entry) => entry.sourceDigest))],
    dailyPaths: [...new Set([...selected, ...reviewed].map((entry) => entry.dailyPath))],
    pendingCount: pending.length + reviewed.length,
    overflowCount: pending.length - selected.length,
  };
}

function searchTokens(value) {
  const suffixes = ['ments', 'ment', 'ations', 'ation', 'ingly', 'edly', 'ing', 'ied', 'ies', 'ed', 'es', 's'];
  return new Set(String(value).toLocaleLowerCase('en-US').match(/[a-z0-9]{3,}/gu)?.map((token) => {
    for (const suffix of suffixes) {
      if (token.length > suffix.length + 3 && token.endsWith(suffix)) return token.slice(0, -suffix.length) + (suffix === 'ied' || suffix === 'ies' ? 'y' : '');
    }
    return token;
  }) ?? []);
}

function relevanceScore(summaryTokens, item) {
  let score = 0;
  for (const token of searchTokens(`${item.slug} ${item.title} ${item.tags.join(' ')}`)) {
    if (summaryTokens.has(token)) score += item.slug.includes(token) ? 4 : 2;
  }
  return score;
}

async function compiledCatalog(ctx, summaryContext) {
  const conceptsRoot = path.join(ctx.root, 'knowledge', 'concepts');
  let names;
  try {
    names = (await readdir(conceptsRoot, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => entry.name).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        catalog: [], bySlug: new Map(), titleSlugs: new Map(), preloaded: [], fullContext: new Map(), usedCharacters: 0,
        catalogCharacters: 2, fullCatalogCharacters: 2, totalEntries: 0, hiddenSlugs: new Set(),
      };
    }
    throw new BrainError('WRITE_FAILURE', 'compile-context-read', error);
  }
  const catalog = [];
  const bySlug = new Map();
  const titleSlugs = new Map();
  const updated = new Map();
  for (const name of names) {
    const match = name.match(/^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/u);
    if (!match) continue;
    const slug = match[1];
    const content = await readFile(path.join(conceptsRoot, name), 'utf8');
    let metadata;
    try {
      metadata = ctx.runtime.inspectCompiledKnowledge(content, secretsOptions(ctx.config));
    } catch {
      continue;
    }
    const item = {
      slug,
      title: metadata.title,
      tags: [...metadata.tags],
      fullContentCharacters: content.length,
      contentSha256: digest(content),
    };
    catalog.push(item);
    bySlug.set(slug, { ...item, markdown: content });
    updated.set(slug, /^updated: (\d{4}-\d{2}-\d{2})$/mu.exec(content)?.[1] ?? '');
    const title = normalizedTitleIdentity(metadata.title);
    if (titleSlugs.has(title)) throw new BrainError('SCHEMA_FAILURE', 'compile-catalog-title-identity');
    titleSlugs.set(title, slug);
  }
  const summaryTokens = searchTokens(JSON.stringify(summaryContext.pendingSummaries));
  const fullCatalogCharacters = JSON.stringify(catalog).length;
  // Over the bound, the most relevant concepts (then the most recently updated) are shown in priority
  // order until the bound is reached. Hidden concepts stay in bySlug and titleSlugs, so identity checks
  // still see them; an operation that collides with one is skipped instead of failing the batch.
  let shown = catalog;
  const hiddenSlugs = new Set();
  if (fullCatalogCharacters > ctx.limits.compileCatalogCharacters) {
    const priority = catalog.map((item) => ({ item, score: relevanceScore(summaryTokens, item) }))
      .sort((left, right) => right.score - left.score
        || compareText(updated.get(right.item.slug), updated.get(left.item.slug))
        || compareText(left.item.slug, right.item.slug));
    const kept = new Set();
    let size = 2;
    for (const { item } of priority) {
      const next = size + JSON.stringify(item).length + (kept.size ? 1 : 0);
      if (next > ctx.limits.compileCatalogCharacters) break;
      kept.add(item.slug);
      size = next;
    }
    shown = catalog.filter((item) => kept.has(item.slug));
    for (const item of catalog) if (!kept.has(item.slug)) hiddenSlugs.add(item.slug);
  }
  const catalogCharacters = JSON.stringify(shown).length;
  const ranked = shown.map((item) => ({ item, score: relevanceScore(summaryTokens, item) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || compareText(left.item.slug, right.item.slug));
  const preloaded = [];
  const fullContext = new Map();
  let used = 0;
  for (const { item } of ranked) {
    const full = bySlug.get(item.slug);
    const size = item.slug.length + full.markdown.length + 16;
    if (used + size > ctx.limits.compileContextCharacters) continue;
    preloaded.push({ slug: item.slug, markdown: full.markdown });
    fullContext.set(item.slug, { contentSha256: item.contentSha256 });
    used += size;
  }
  return {
    catalog: shown, bySlug, titleSlugs, preloaded, fullContext, usedCharacters: used, catalogCharacters,
    fullCatalogCharacters, totalEntries: catalog.length, hiddenSlugs,
  };
}

function requestedCompiledContext(ctx, managedContext, requested) {
  const loaded = [];
  let used = managedContext.usedCharacters;
  for (const slug of requested) {
    const item = managedContext.bySlug.get(slug);
    const size = slug.length + item.markdown.length + 16;
    if (used + size > ctx.limits.compileContextCharacters) continue;
    loaded.push({ slug, markdown: item.markdown });
    managedContext.fullContext.set(slug, { contentSha256: item.contentSha256 });
    used += size;
  }
  return loaded;
}

const DEV_OVERLAY_FILE = path.join(STATE_ROOT, 'dev-overlay.json');
const DEV_OVERLAY_PENDING_FILE = path.join(STATE_ROOT, 'dev-overlay-pending.json');
const SHA256 = /^[a-f0-9]{64}$/u;

// Files written by the 0.4.x PowerShell tools may carry a UTF-8 byte order mark.
function withoutByteOrderMark(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function overlayFailure() {
  return new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'dev-overlay');
}

// Mirrors Doctor's Fast-route policy: every package-managed install path except user-owned and
// reserved runtime files may be overlaid (added, replaced, or removed).
function fastManagedPath(relative) {
  if (typeof relative !== 'string' || relative.length < 1 || relative.length > 400) return false;
  for (const segment of relative.split('/')) {
    if (!/^[A-Za-z0-9._@+ -]+$/u.test(segment) || segment === '.' || segment === '..'
      || segment.endsWith(' ') || segment.endsWith('.') || segment.startsWith(' ')) return false;
  }
  const managed = relative === 'AGENTS.md' || relative === 'CLAUDE.md'
    || ['.kilo/', '.claude/', '.brain/runtime/', '.brain/managed/'].some((prefix) => relative.startsWith(prefix));
  if (!managed) return false;
  const lower = relative.toLowerCase();
  if (lower === '.claude/settings.local.json' || lower === '.brain/managed/installed-manifest.json' || lower === '.brain/runtime/version') return false;
  if (lower.startsWith('.brain/runtime/state/') && relative !== '.brain/runtime/state/.gitkeep') return false;
  return true;
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

// Reads the verified DEV overlay (Fast update) ledger, if any, and returns the accepted target hash
// for each overlaid managed path (null for a path the overlay removed). It mirrors Doctor's schema 2
// checks: the ledger must be bound to the exact installed manifest bytes and version, every entry's
// base hash must equal that manifest's record (or be null for an added path), and the revision digest
// must match. A pending overlay transaction or any malformed ledger fails closed.
async function devOverlayTargets(root, installed, manifestBytes) {
  if (await isFile(path.join(root, DEV_OVERLAY_PENDING_FILE))) throw overlayFailure();
  let bytes;
  try {
    bytes = await readFile(path.join(root, DEV_OVERLAY_FILE));
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map();
    throw overlayFailure();
  }
  let ledger;
  try {
    ledger = JSON.parse(withoutByteOrderMark(bytes.toString('utf8')));
  } catch {
    throw overlayFailure();
  }
  const keys = ['schemaVersion', 'package', 'officialVersion', 'baseManifestSha256', 'revisionSha256', 'previousRevisionSha256',
    'layer', 'appliedUtc', 'status', 'source', 'testGate', 'files', 'dataSteps'];
  if (!hasExactKeys(ledger, keys) || ledger.schemaVersion !== 2 || ledger.package !== PACKAGE_ID || ledger.officialVersion !== installed.version
    || ledger.status !== 'active' || ledger.baseManifestSha256 !== digestBytes(manifestBytes)
    || !Number.isInteger(ledger.layer) || ledger.layer < 1
    || (ledger.previousRevisionSha256 !== '' && !SHA256.test(ledger.previousRevisionSha256 ?? ''))
    || !hasExactKeys(ledger.source, ['commit', 'dirty', 'treeSha256']) || typeof ledger.source.commit !== 'string'
    || (ledger.source.commit !== '' && !/^[a-f0-9]{40,64}$/u.test(ledger.source.commit)) || typeof ledger.source.dirty !== 'boolean'
    || !SHA256.test(ledger.source.treeSha256 ?? '') || typeof ledger.appliedUtc !== 'string'
    || !hasExactKeys(ledger.testGate, ['gate', 'override']) || !['full', 'quick', 'minimal', 'skipped'].includes(ledger.testGate.gate)
    || !['none', 'skip-tests', 'skip-slow-tests'].includes(ledger.testGate.override)
    || !Array.isArray(ledger.files) || !Array.isArray(ledger.dataSteps) || ledger.files.length + ledger.dataSteps.length < 1) throw overlayFailure();
  const records = new Map(installed.files.map((item) => [item?.path, item]));
  const targets = new Map();
  const seen = new Set();
  let previous = '';
  for (const entry of ledger.files) {
    if (!hasExactKeys(entry, ['path', 'baseSha256', 'targetSha256', 'targetSize'])) throw overlayFailure();
    const { path: relative, baseSha256, targetSha256, targetSize } = entry;
    if (!fastManagedPath(relative) || relative <= previous || seen.has(relative.toLowerCase())) throw overlayFailure();
    previous = relative;
    seen.add(relative.toLowerCase());
    const record = records.get(relative);
    if (record) {
      if (typeof baseSha256 !== 'string' || String(record.sha256).toLowerCase() !== baseSha256) throw overlayFailure();
    } else if (baseSha256 !== null) throw overlayFailure();
    if (targetSha256 === null) {
      if (baseSha256 === null || targetSize !== null) throw overlayFailure();
    } else if (!SHA256.test(targetSha256 ?? '') || targetSha256 === baseSha256 || !Number.isInteger(targetSize) || targetSize < 0) {
      throw overlayFailure();
    }
    targets.set(relative, targetSha256);
  }
  const stepIds = new Set();
  for (const step of ledger.dataSteps) {
    if (!hasExactKeys(step, ['id', 'specSha256']) || typeof step.id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(step.id)
      || !SHA256.test(step.specSha256 ?? '') || stepIds.has(step.id)) throw overlayFailure();
    stepIds.add(step.id);
  }
  const lines = [
    ...ledger.files.map((item) => `file\t${item.path}\t${item.baseSha256 ?? '-'}\t${item.targetSha256 ?? '-'}\t${item.targetSize ?? '-'}`),
    ...ledger.dataSteps.map((item) => `step\t${item.id}\t${item.specSha256}`),
  ];
  if (ledger.revisionSha256 !== digest(`${lines.join('\n')}\n`)) throw overlayFailure();
  return targets;
}

function digestBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function verifyHashedManagedFile(root, installed, relative, overlay) {
  const record = installed.files.find((item) => item?.path === relative);
  const target = path.join(root, ...relative.split('/'));
  const overlaid = overlay.has(relative);
  if (overlaid && overlay.get(relative) === null) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'managed-hash');
  if ((!overlaid && (!record || !/^[a-f0-9]{64}$/iu.test(record.sha256 ?? ''))) || !(await isFile(target))) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'managed-manifest');
  const actual = digestBytes(await readFile(target));
  const expected = overlaid ? overlay.get(relative) : String(record.sha256).toLowerCase();
  if (actual !== expected) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'managed-hash');
}

async function readInstalledManifest(root) {
  let bytes;
  let installed;
  try {
    bytes = await readFile(path.join(root, '.brain', 'managed', 'installed-manifest.json'));
    installed = JSON.parse(withoutByteOrderMark(bytes.toString('utf8')));
  } catch (error) {
    throw new BrainError('CONFIG_FAILURE', 'startup-read', error);
  }
  if (!Array.isArray(installed?.files)) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'installed-identity');
  return { installed, bytes };
}

export async function verifyManagedFileHashes(root, runtime, relatives) {
  const { installed, bytes } = await readInstalledManifest(root);
  const overlay = relatives.length ? await devOverlayTargets(root, installed, bytes) : new Map();
  for (const relative of relatives) await verifyHashedManagedFile(root, installed, relative, overlay);
}

// Shared startup verification. Adapters name their own required control files and the managed files
// whose installed hashes must match; `recover` reconciles abandoned runtime transactions first.
export async function verifyInstallation(root, runtime, options = {}) {
  const { version = PACKAGE_VERSION, requiredFiles = [], hashedManagedFiles = [], recover = true } = options;
  await runtime.assertNoReparsePath(root, root, { allowEqual: true });
  if (recover) await runtime.recoverTransactions(root);
  const paths = {
    agents: path.join(root, 'AGENTS.md'), version: path.join(root, VERSION_MARKER),
    config: path.join(root, '.brain', 'config.json'), installed: path.join(root, '.brain', 'managed', 'installed-manifest.json'),
    runtimeVersion: path.join(root, '.brain', 'runtime', 'VERSION'),
  };
  const required = [...Object.values(paths), ...requiredFiles.map((relative) => path.join(root, ...relative.split('/')))];
  if (!(await Promise.all(required.map(isFile))).every(Boolean)) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'installed-markers');
  for (const item of required) await runtime.assertNoReparsePath(root, item);
  let marker;
  let runtimeVersion;
  let config;
  let installed;
  try {
    [marker, runtimeVersion, config, installed] = await Promise.all([
      readFile(paths.version, 'utf8'), readFile(paths.runtimeVersion, 'utf8'), runtime.readJson(paths.config), runtime.readJson(paths.installed),
    ]);
  } catch (error) {
    throw new BrainError('CONFIG_FAILURE', 'startup-read', error);
  }
  if (marker.trim() !== version || runtimeVersion.trim() !== version || installed?.package !== PACKAGE_ID || installed?.version !== version || !Array.isArray(installed.files)) {
    throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'installed-identity');
  }
  try {
    runtime.assertAcceptedConfig(config);
  } catch (error) {
    throw new BrainError('CONFIG_FAILURE', 'configuration', error);
  }
  if (hashedManagedFiles.length) await verifyManagedFileHashes(root, runtime, hashedManagedFiles);
  return config;
}

export async function readCursor(ctx, sessionKey) {
  const value = await ctx.runtime.readJson(path.join(ctx.root, CURSOR_FILE), { schemaVersion: 2, sessions: {} });
  if (value?.schemaVersion !== 2 || typeof value.sessions !== 'object' || value.sessions === null) throw new BrainError('WRITE_FAILURE', 'cursor-read');
  return value.sessions[sessionKey];
}

async function compileStateWrite(ctx, value) {
  try {
    await ctx.runtime.atomicWriteJson(path.join(ctx.root, COMPILE_FILE), value);
  } catch (error) {
    throw new BrainError('WRITE_FAILURE', 'compile-state-write', error);
  }
}

// Languages of compiled-article keywords: English plus the configured reply language.
export function keywordLanguages(config, runtime) {
  const language = typeof runtime?.replyLanguageOf === 'function' ? runtime.replyLanguageOf(config) : 'English';
  return [...new Set(['English', language])];
}

// Rebuilds the vault search index after compiled knowledge changed. Best effort: a failure or a
// concurrent rebuild never fails the compile, and a later search rebuilds a stale index anyway.
async function refreshSearchIndex(ctx) {
  if (typeof ctx.runtime.rebuildSearchIndex !== 'function') return;
  try {
    await ctx.runtime.rebuildSearchIndex(ctx.root);
  } catch {
    // The index is derived state; searches detect and rebuild a stale or missing index.
  }
}

async function invokeJson(ctx, kind, system, input, stage) {
  return parseStrictJsonText(await ctx.invoke(kind, system, input), stage);
}

export async function maybeCompile(ctx, options = {}) {
  if (!ctx.config.automation.compileValidatedMemory) return { executed: false, reason: 'disabled', paths: [] };
  const now = ctx.clock();
  if (!options.force && now.getHours() < ctx.config.automation.compileLocalHour) return { executed: false, reason: 'before-local-hour', paths: [] };
  const today = localDate(now);

  return ctx.runtime.withFileLock(ctx.root, 'plugin-compile', async () => {
    const target = path.join(ctx.root, COMPILE_FILE);
    const compileState = await ctx.runtime.readJson(target, { schemaVersion: 2 });
    if (compileState?.schemaVersion !== 2) throw new BrainError('WRITE_FAILURE', 'compile-state-read');
    if (!options.force && compileState.lastAutomaticFinalizeLocalDate === today) {
      return { executed: false, reason: 'successful-date-gate', paths: [] };
    }
    // Compiled output still waiting for its checkpoint (after a manual compile or a failed checkpoint)
    // no longer blocks compilation: the run compiles what is pending and the single daily checkpoint
    // commits both, so clearing a stuck checkpoint never uses up a day without compiling.
    const pendingCheckpointPaths = !options.force && Array.isArray(compileState.pendingCheckpointPaths)
      && compileState.pendingCheckpointPaths.length ? compileState.pendingCheckpointPaths : undefined;
    const checkpointOnly = (pendingCode) => ({
      executed: false,
      reason: 'checkpoint-pending',
      paths: [],
      checkpointPaths: pendingCheckpointPaths,
      requiresAutomaticFinalize: true,
      ...(pendingCode ? { pendingCode } : {}),
    });
    // A forced compile processes one batch per invocation. The automatic daily run drains up to
    // compileBatchesPerRun consecutive batches before its single checkpoint; a later batch failure
    // keeps the earlier persisted batches for that checkpoint and the failed batch retries later.
    const batchLimit = options.force ? 1 : Math.max(1, ctx.limits.compileBatchesPerRun ?? 1);
    let combined;
    for (let batch = 0; batch < batchLimit; batch += 1) {
      let result;
      try {
        result = await compileBatch(ctx, target, today);
      } catch (error) {
        await recordCompileFailure(ctx, target, error);
        // The failed batch retries later; the earlier output still reaches today's checkpoint.
        if (!combined && pendingCheckpointPaths) return checkpointOnly('COMPILE_RETRY_PENDING');
        if (!combined) throw error;
        combined.pendingCode = combined.pendingCode ?? 'COMPILE_RETRY_PENDING';
        break;
      }
      if (!result.executed) {
        if (!combined) return pendingCheckpointPaths ? checkpointOnly(result.pendingCode) : result;
        if (result.pendingCode) combined.pendingCode = combined.pendingCode ?? result.pendingCode;
        break;
      }
      combined = combined ? {
        ...result,
        outcome: combined.outcome === 'persisted' || result.outcome === 'persisted' ? 'persisted' : 'no-content',
        paths: [...new Set([...combined.paths, ...result.paths])],
        processed: combined.processed + result.processed,
        batches: combined.batches + 1,
      } : { ...result, batches: 1 };
      if (!result.remainingPending) break;
    }
    if (combined.outcome === 'persisted') await refreshSearchIndex(ctx);
    return { ...combined, requiresAutomaticFinalize: !options.force };
  });
}

async function compileBatch(ctx, target, today) {
  const now = ctx.clock();
  const compileState = await ctx.runtime.readJson(target, { schemaVersion: 2 });
  if (compileState?.schemaVersion !== 2) throw new BrainError('WRITE_FAILURE', 'compile-state-read');
  const summaryContext = await validatedSummaryContext(ctx);
  if (summaryContext.pendingCount === 0) return { executed: false, reason: 'no-pending-summaries', paths: [] };
  if (summaryContext.processedPairs.length === 0) return { executed: false, reason: 'pending-entry-exceeds-character-cap', paths: [] };
  const managedContext = await compiledCatalog(ctx, summaryContext);
  let people;
  try {
    people = await ctx.runtime.personCompileContext(ctx.root, JSON.stringify(summaryContext.pendingSummaries), {
      catalogCharacters: ctx.limits.personCatalogCharacters ?? AUTOMATION_LIMITS.personCatalogCharacters,
      contextCharacters: ctx.limits.personContextCharacters ?? AUTOMATION_LIMITS.personContextCharacters,
    });
  } catch (error) {
    throw new BrainError('WRITE_FAILURE', 'compile-person-context-read', error);
  }
  const batchDigest = compilationInputDigest(summaryContext, managedContext.catalog);
  const attempts = compileState.attemptLocalDate === today && compileState.attemptedBatchDigest === batchDigest
    ? (compileState.attempts ?? 0) : 0;
  if (attempts >= ctx.config.automation.compileRetryMaxAttempts) return { executed: false, reason: 'retry-exhausted', paths: [], pendingCode: 'COMPILE_RETRY_EXHAUSTED' };
  if (compileState.attemptLocalDate === today && compileState.attemptedBatchDigest === batchDigest
    && compileState.lastRunStatus === 'failed' && compileState.lastAttemptAt) {
    const nextAttempt = new Date(compileState.lastAttemptAt).getTime() + ctx.config.automation.compileRetryBackoffMinutes * 60_000;
    if (now.getTime() < nextAttempt) return { executed: false, reason: 'retry-backoff', paths: [], pendingCode: 'COMPILE_RETRY_PENDING' };
  }
  const nextAttempts = attempts + 1;
  // Catalog size as this attempt measured it; session context and Doctor warn from it.
  const lastCatalog = {
    characters: managedContext.fullCatalogCharacters, concepts: managedContext.totalEntries,
    shownConcepts: managedContext.catalog.length, at: now.toISOString(),
  };
  await compileStateWrite(ctx, {
    ...compileState, schemaVersion: 2, attemptLocalDate: today, attempts: nextAttempts,
    lastAttemptAt: now.toISOString(), attemptedBatchDigest: batchDigest, lastRunStatus: 'running', lastCatalog,
  });
  try {
    const initialInput = {
      phase: 'initial',
      allowedSourceDigests: summaryContext.allowedSourceDigests,
      pendingSummaries: summaryContext.pendingSummaries,
      conceptCatalog: managedContext.catalog,
      compiledContext: managedContext.preloaded,
      personCatalog: people.personCatalog,
      personContext: people.personContext,
      keywordLanguages: keywordLanguages(ctx.config, ctx.runtime),
    };
    // A batch of only bulk thread-review entries makes no model call: it records them as processed.
    let parsed = summaryContext.pendingSummaries.length
      ? await invokeJson(ctx, 'compile', COMPILE_SYSTEM, initialInput, 'compile-result')
      : { operations: [] };
    let suppliedContext = [...managedContext.preloaded];
    if (Object.prototype.hasOwnProperty.call(parsed, 'requestContext')) {
      const requested = contextRequest(parsed, managedContext.bySlug, managedContext.fullContext, ctx.limits.compileContextRequests);
      const loaded = requestedCompiledContext(ctx, managedContext, requested);
      suppliedContext = [...suppliedContext, ...loaded];
      parsed = await invokeJson(ctx, 'compile', COMPILE_SYSTEM, {
        ...initialInput,
        phase: 'final',
        requestedContext: requested,
        compiledContext: suppliedContext,
      }, 'compile-result');
    }
    const droppedPeople = [];
    const skippedKnowledge = [];
    const operations = compileResult(
      parsed,
      new Set(summaryContext.allowedSourceDigests),
      managedContext.fullContext,
      managedContext.bySlug,
      managedContext.titleSlugs,
      ctx.runtime,
      ctx.limits.compileOperations,
      droppedPeople,
      { ...secretsOptions(ctx.config), hiddenSlugs: managedContext.hiddenSlugs, skippedKnowledge },
    );
    let result;
    try {
      result = await ctx.runtime.persistCompiledKnowledgeBatch(ctx.root, operations, summaryContext.processedPairs, {
        allowedSourceDigests: new Set(summaryContext.allowedSourceDigests),
        retirementContext: managedContext.fullContext,
        existingContext: managedContext.fullContext,
        personContext: people.preconditions,
        today,
        ...secretsOptions(ctx.config),
      });
    } catch (error) {
      throw new BrainError('WRITE_FAILURE', 'compile-persist', error);
    }
    const skippedPeople = [...droppedPeople, ...(Array.isArray(result.skippedPeople) ? result.skippedPeople : [])];
    // The retired memory/last-session.md is listed only once it is gone, so the checkpoint commits its
    // deletion (an untracked absent path is skipped there) but never a leftover copy.
    const retiredContinuity = path.join('memory', 'last-session.md');
    const checkpointPaths = [...new Set([
      ...summaryContext.dailyPaths,
      path.join('memory', 'recent-sessions.md'),
      path.join('memory', 'threads.md'),
      ...(await isFile(path.join(ctx.root, retiredContinuity)) ? [] : [retiredContinuity]),
      ...(result.paths ?? []),
    ])];
    const accumulatedCheckpointPaths = [...new Set([
      ...(Array.isArray(compileState.pendingCheckpointPaths) ? compileState.pendingCheckpointPaths : []),
      ...checkpointPaths,
    ])];
    await compileStateWrite(ctx, {
      ...compileState,
      schemaVersion: 2, attemptLocalDate: today, attempts: nextAttempts, lastAttemptAt: now.toISOString(),
      lastSuccessfulLocalDate: today, lastSuccessfulAt: ctx.clock().toISOString(), lastCompiledBatchDigest: batchDigest,
      attemptedBatchDigest: batchDigest, lastRunStatus: operations.length ? 'persisted' : 'no-content', operationCount: operations.length,
      pendingCheckpointPaths: accumulatedCheckpointPaths, lastCatalog,
      // Local, Git-ignored report of person operations the store skipped instead of guessing.
      lastSkippedPeople: skippedPeople.slice(0, 32).map((item) => ({ name: String(item.name).slice(0, 80), reason: item.reason })),
      // Knowledge operations skipped because they collided with a concept left out of the catalog.
      lastSkippedKnowledge: skippedKnowledge.slice(0, 32),
    });
    return {
      executed: true,
      outcome: operations.length ? 'persisted' : 'no-content',
      paths: result.paths ?? [],
      checkpointPaths: accumulatedCheckpointPaths,
      processed: summaryContext.processedPairs.length,
      remainingPending: summaryContext.overflowCount,
      skippedPeople,
    };
  } catch (error) {
    const safe = isBrainError(error) ? error : new BrainError('API_FAILURE', 'compile', error);
    await compileStateWrite(ctx, {
      ...compileState, schemaVersion: 2, attemptLocalDate: today, attempts: nextAttempts,
      lastAttemptAt: now.toISOString(), attemptedBatchDigest: batchDigest, lastRunStatus: 'failed', lastCatalog,
      lastFailure: { code: safe.code, stage: safe.stage, at: ctx.clock().toISOString() },
    });
    throw safe;
  }
}

// Records a batch failure that happened before its attempt was written (summary, catalog, or person
// context reads), so session context and Doctor can say why compilation stalled. It never masks the
// original failure, which the caller rethrows.
async function recordCompileFailure(ctx, target, error) {
  const safe = isBrainError(error) ? error : new BrainError('API_FAILURE', 'compile', error);
  try {
    const state = await ctx.runtime.readJson(target, { schemaVersion: 2 });
    if (state?.schemaVersion !== 2) return;
    await compileStateWrite(ctx, { ...state, lastFailure: { code: safe.code, stage: safe.stage, at: ctx.clock().toISOString() } });
  } catch {
    // Best effort only.
  }
}

// Session-context compile warnings; both strings are empty while compilation is healthy. The catalog
// warning uses the size the last compile attempt measured. `context` goes to the model and `message`
// is one short user-facing line.
export const COMPILE_STALL_HOURS = 48;
const CHECKPOINT_FAILURE_MESSAGE_CHARACTERS = 300;
const SUMMARY_ENTRY_BEGIN = new RegExp(`^${SUMMARY_ENTRY_BEGIN_SOURCE}\\r?$`, 'gmu');

// Compilation is stalled when daily files from the last successful compile day on hold summary
// entries absent from the processed ledger, and both that success and the start of the oldest such
// day are more than COMPILE_STALL_HOURS old (so a few idle days followed by new work is not a stall).
// The ledger and daily entries are read only when the date-level bound could already be exceeded.
async function compileStall(ctx, state, now) {
  const successDate = /^\d{4}-\d{2}-\d{2}$/u.test(state?.lastSuccessfulLocalDate ?? '') ? state.lastSuccessfulLocalDate : '';
  const parsedSuccess = Date.parse(state?.lastSuccessfulAt ?? '');
  const successAt = Number.isFinite(parsedSuccess) ? parsedSuccess : Number.NEGATIVE_INFINITY;
  const dailyRoot = path.join(ctx.root, 'memory', 'daily');
  let dates;
  try {
    dates = (await readdir(dailyRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/u.test(entry.name) && entry.name.slice(0, 10) >= successDate)
      .map((entry) => entry.name.slice(0, 10)).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  const limit = now.getTime() - COMPILE_STALL_HOURS * 3_600_000;
  const dayStart = (date) => {
    const [year, month, day] = date.split('-').map(Number);
    return new Date(year, month - 1, day).getTime();
  };
  if (!dates.length || Math.max(successAt, dayStart(dates[0])) >= limit) return undefined;
  let processed = new Set();
  try {
    const ledger = await ctx.runtime.readProcessedDailyLedger(ctx.root);
    processed = new Set(ledger.processed.map((item) => `${item.eventId}\u0000${item.sourceDigest}`));
  } catch {
    // An unreadable ledger also stops compilation, so every entry counts as waiting.
  }
  let oldest;
  let files = 0;
  let entries = 0;
  for (const date of dates) {
    const content = await readFile(path.join(dailyRoot, `${date}.md`), 'utf8');
    // Bulk thread-review entries carry no knowledge and are recorded by the next compile without a
    // model call, so they never count as waiting.
    const waiting = [...content.matchAll(SUMMARY_ENTRY_BEGIN)]
      .filter((match) => !match[1].startsWith(REVIEW_EVENT_PREFIX) && !processed.has(`${match[1]}\u0000${match[2]}`)).length;
    if (!waiting) continue;
    oldest ??= date;
    files += 1;
    entries += waiting;
  }
  if (!oldest || Math.max(successAt, dayStart(oldest)) >= limit) return undefined;
  return { successDate, successAt, files, entries };
}

// The recorded checkpoint failure while compiled paths still wait for a checkpoint, or undefined.
function checkpointFailure(state) {
  const failure = state?.lastCheckpointFailure;
  const pending = Array.isArray(state?.pendingCheckpointPaths) ? state.pendingCheckpointPaths.length : 0;
  const at = Date.parse(failure?.at ?? '');
  if (!pending || !Number.isFinite(at) || typeof failure.code !== 'string' || typeof failure.stage !== 'string') return undefined;
  const message = typeof failure.message === 'string'
    ? failure.message.replace(/[\u0000-\u001f\u007f]+/gu, ' ').slice(0, CHECKPOINT_FAILURE_MESSAGE_CHARACTERS) : '';
  return { code: failure.code, stage: failure.stage, date: localDate(new Date(at)), message, pending };
}

// The last recorded backup push when it failed and the backup is enabled, or undefined.
async function backupPushFailure(ctx) {
  if (ctx.config?.git?.backup?.enabled !== true) return undefined;
  let state;
  try {
    state = await ctx.runtime.readJson(path.join(ctx.root, '.brain', 'runtime', 'state', 'backup-state.json'), {});
  } catch {
    return undefined;
  }
  const last = state?.lastBackupPush;
  const at = Date.parse(last?.at ?? '');
  if (!last || last.ok !== false || !Number.isFinite(at)) return undefined;
  const clean = (value, fallback) => (typeof value === 'string' && value ? value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').slice(0, CHECKPOINT_FAILURE_MESSAGE_CHARACTERS) : fallback);
  return { remote: clean(last.remote, 'backup'), reason: clean(last.reason, 'unknown reason'), date: localDate(new Date(at)) };
}

export async function compileNotice(ctx) {
  const none = { context: '', message: '' };
  try {
    if (ctx.config?.automation?.compileValidatedMemory !== true) return none;
    const now = typeof ctx.clock === 'function' ? ctx.clock() : new Date();
    let state;
    try {
      state = await ctx.runtime.readJson(path.join(ctx.root, COMPILE_FILE), { schemaVersion: 2 });
    } catch {
      state = {};
    }
    const limits = { ...AUTOMATION_LIMITS, ...(ctx.limits ?? {}) };
    const lines = [];
    const messages = [];

    const checkpoint = checkpointFailure(state);
    const stall = await compileStall(ctx, state, now);
    if (stall) {
      const since = stall.successDate ? `since ${stall.successDate}` : 'yet';
      const failureAt = Date.parse(state?.lastFailure?.at ?? '');
      const failure = Number.isFinite(failureAt) && failureAt > stall.successAt
        && typeof state.lastFailure.code === 'string' && typeof state.lastFailure.stage === 'string'
        ? `Last failure: ${state.lastFailure.code} at ${state.lastFailure.stage} (${localDate(new Date(failureAt))}).`
        : checkpoint
        ? 'No compile failure is recorded since then, but the automatic checkpoint is failing (see below).'
        : `No compile failure is recorded since then; compilation runs at the first session event after ${ctx.config.automation.compileLocalHour}:00 local time.`;
      lines.push(`Compilation has not succeeded ${since}; ${stall.entries} session summaries in ${stall.files} daily file(s) are not compiled into knowledge/. ${failure}`);
      messages.push(`FirstBrain compilation has not succeeded ${since} (${stall.entries} session summaries waiting); run /brain-doctor.`);
    }

    if (checkpoint) {
      const detail = checkpoint.message ? `: ${checkpoint.message}` : '.';
      lines.push(`The automatic Git checkpoint failed on ${checkpoint.date} (${checkpoint.code} at ${checkpoint.stage})${detail} ${checkpoint.pending} compiled file(s) are not committed yet. It retries at every session event after ${ctx.config.automation.compileLocalHour}:00 local time, and compilation keeps running meanwhile.`);
      messages.push(`FirstBrain automatic checkpoint is failing (${checkpoint.pending} compiled file(s) not committed); run /brain-doctor.`);
    }

    const backup = await backupPushFailure(ctx);
    if (backup) {
      lines.push(`The Brain backup push to the "${backup.remote}" remote failed on ${backup.date}: ${backup.reason}. Commits stay local and are not lost; the push retries at the next checkpoint.`);
      messages.push(`FirstBrain backup push is failing (${backup.reason}); run /brain-doctor.`);
    }

    const catalog = state?.lastCatalog;
    if (catalog && Number.isInteger(catalog.characters) && Number.isInteger(catalog.concepts) && Number.isInteger(catalog.shownConcepts)) {
      const hidden = catalog.concepts - catalog.shownConcepts;
      if (catalog.characters > limits.compileCatalogWarnCharacters || hidden > 0) {
        // The trim bound is 75% of the compile model window.
        const share = Math.round((catalog.characters / (limits.compileCatalogCharacters / 0.75)) * 100);
        const skipped = Array.isArray(state.lastSkippedKnowledge) ? state.lastSkippedKnowledge.length : 0;
        const left = hidden > 0 ? ` The last compile left out the ${hidden} least relevant of ${catalog.concepts} concepts.` : '';
        const lost = skipped > 0 ? ` It skipped ${skipped} knowledge update(s) that collided with left-out concepts.` : '';
        lines.push(`The compile concept catalog is about ${share}% of the compile model window (${catalog.concepts} concepts); above 75% the least relevant concepts are left out.${left}${lost} Retiring or merging stale concepts keeps it smaller.`);
        messages.push(`FirstBrain compile catalog is about ${share}% of the model window${hidden > 0 ? `; ${hidden} concept(s) were left out` : ''}${skipped > 0 ? `; ${skipped} update(s) skipped` : ''}.`);
      }
    }
    if (!lines.length) return none;
    return {
      context: ['## Brain compile warning', ...lines, 'Tell the user about this once, briefly, early in the session.'].join('\n'),
      message: messages.join(' '),
    };
  } catch {
    return none;
  }
}

// --- Session-start notices -------------------------------------------------------------------------
// Two advisory lines the Claude Code SessionStart hook adds ahead of the continuity (their length is
// taken from the continuity budget):
// - Unsaved corrections. A summary may carry `ruleCandidates` (lasting rules or corrections the user
//   stated). `.brain/runtime/state/rule-candidates.json` indexes the entries that have them (event ID,
//   date, time, and the SHA-256 of memory/rules.md when they were recorded; no candidate text). A
//   candidate is pending while memory/rules.md still has exactly that content, it is at most
//   RULE_CANDIDATE_SHOW_DAYS old, and it was never shown; it is shown once, read from its daily entry.
//   Nothing is ever written to memory/rules.md.
// - Scheduled doctor. `brain-doctor.mjs --mode scheduled` writes a one-shot notice file; the first
//   session start claims it under a lock by renaming it (only one session can win), shows it once, and records what
//   it showed in doctor-notice-shown.json, which the next scheduled run reads.
const RULE_CANDIDATE_FILE = path.join(STATE_ROOT, 'rule-candidates.json');
const RULE_CANDIDATE_KEEP_DAYS = 30;
const RULE_CANDIDATE_SHOW_DAYS = 14;
const RULE_CANDIDATE_RECORDS = 200;
const RULE_CANDIDATE_LINE_CHARACTERS = 700;
const RULE_CANDIDATE_TEXT_CHARACTERS = 160;
const RULE_CANDIDATE_LOCK = 'rule-candidates';
const DOCTOR_NOTICE_FILE = path.join(STATE_ROOT, 'doctor-notice.json');
const DOCTOR_NOTICE_SHOWN_FILE = path.join(STATE_ROOT, 'doctor-notice-shown.json');
const DOCTOR_NOTICE_CHARACTERS = 400;
const DOCTOR_NOTICE_LOCK = 'doctor-notice';
const DOCTOR_NOTICE_MAXIMUM_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const SHA256_OR_ABSENT = /^(?:[a-f0-9]{64}|absent)$/u;
const NOTICE_EVENT_ID = /^[a-z0-9:._-]{1,256}$/u;
const NOTICE_DATE = /^\d{4}-\d{2}-\d{2}$/u;

async function rulesFileDigest(root) {
  try {
    return createHash('sha256').update(await readFile(path.join(root, 'memory', 'rules.md'))).digest('hex');
  } catch (error) {
    if (error?.code === 'ENOENT') return 'absent';
    throw error;
  }
}

function ruleCandidateRecords(value) {
  if (value?.schemaVersion !== 1 || !Array.isArray(value.candidates)) return [];
  return value.candidates.filter((item) => item && typeof item === 'object'
    && typeof item.eventId === 'string' && NOTICE_EVENT_ID.test(item.eventId)
    && typeof item.date === 'string' && NOTICE_DATE.test(item.date)
    && Number.isFinite(Date.parse(item.recordedAt))
    && typeof item.rulesSha256 === 'string' && SHA256_OR_ABSENT.test(item.rulesSha256)
    && (item.shownAt === undefined || Number.isFinite(Date.parse(item.shownAt))));
}

async function readRuleCandidateRecords(ctx) {
  try {
    return ruleCandidateRecords(await ctx.runtime.readJson(path.join(ctx.root, RULE_CANDIDATE_FILE), { schemaVersion: 1, candidates: [] }));
  } catch {
    return [];
  }
}

// Indexes the validated summaries that carry rule candidates (called after they were persisted).
export async function recordRuleCandidates(ctx, summaries) {
  const recorded = (Array.isArray(summaries) ? summaries : []).filter((summary) => summary?.ruleCandidates?.length);
  if (!recorded.length) return 0;
  const rulesSha256 = await rulesFileDigest(ctx.root);
  const now = typeof ctx.clock === 'function' ? ctx.clock() : new Date();
  return ctx.runtime.withFileLock(ctx.root, RULE_CANDIDATE_LOCK, async () => {
    const current = await readRuleCandidateRecords(ctx);
    const known = new Set(current.map((item) => item.eventId));
    const added = recorded.filter((summary) => !known.has(summary.eventId)).map((summary) => ({
      eventId: summary.eventId,
      date: summary.date,
      recordedAt: now.toISOString(),
      rulesSha256,
      count: summary.ruleCandidates.length,
    }));
    if (!added.length) return 0;
    const cutoff = now.getTime() - RULE_CANDIDATE_KEEP_DAYS * DAY_MS;
    const candidates = [...current, ...added].filter((item) => Date.parse(item.recordedAt) >= cutoff).slice(-RULE_CANDIDATE_RECORDS);
    await ctx.runtime.atomicWriteJson(path.join(ctx.root, RULE_CANDIDATE_FILE), { schemaVersion: 1, candidates });
    return added.length;
  }, { timeoutMs: 10_000 });
}

function clipped(text, limit) {
  const value = String(text).replace(/\s+/gu, ' ').trim();
  return value.length <= limit ? value : `${value.slice(0, limit - 1).trimEnd()}…`;
}

async function ruleCandidateLine(ctx, claim) {
  const records = await readRuleCandidateRecords(ctx);
  if (!records.length) return '';
  const now = (typeof ctx.clock === 'function' ? ctx.clock() : new Date()).getTime();
  const rulesSha256 = await rulesFileDigest(ctx.root);
  const pending = records
    .filter((item) => item.shownAt === undefined && item.rulesSha256 === rulesSha256 && Date.parse(item.recordedAt) >= now - RULE_CANDIDATE_SHOW_DAYS * DAY_MS)
    .sort((left, right) => Date.parse(right.recordedAt) - Date.parse(left.recordedAt));
  if (!pending.length) return '';
  const head = 'Possible unsaved correction(s) from recent sessions: ';
  const tail = '. Check memory/rules.md (or the matching topic or project note); for each one not saved yet, ask the user whether to save it, and never save one without approval.';
  const documents = new Map();
  const parts = [];
  const settled = new Set();
  let length = head.length + tail.length;
  for (const record of pending) {
    if (!documents.has(record.date)) {
      let entries = [];
      try {
        const content = await readFile(path.join(ctx.root, 'memory', 'daily', `${record.date}.md`), 'utf8');
        entries = ctx.runtime.parseValidatedSummaryDocument(content, secretsOptions(ctx.config));
      } catch {
        entries = [];
      }
      documents.set(record.date, entries);
    }
    const entry = documents.get(record.date).find((item) => item.eventId === record.eventId);
    const texts = entry ? ctx.runtime.summaryEntryRuleCandidates(entry.body) : [];
    if (!texts.length) {
      // The entry or its section is gone; nothing to show for it.
      settled.add(record.eventId);
      continue;
    }
    let complete = true;
    for (const text of texts) {
      const addition = `"${clipped(text, RULE_CANDIDATE_TEXT_CHARACTERS)}" (${record.date})`;
      if (length + addition.length + 2 > RULE_CANDIDATE_LINE_CHARACTERS) {
        complete = false;
        break;
      }
      parts.push(addition);
      length += addition.length + 2;
    }
    // A record is marked shown only when all of its candidates fit; the rest wait for a later start.
    if (!complete) break;
    settled.add(record.eventId);
  }
  if (claim && settled.size) {
    const shownAt = new Date(now).toISOString();
    const current = await readRuleCandidateRecords(ctx);
    await ctx.runtime.atomicWriteJson(path.join(ctx.root, RULE_CANDIDATE_FILE), {
      schemaVersion: 1,
      candidates: current.map((item) => (settled.has(item.eventId) && item.shownAt === undefined ? { ...item, shownAt } : item)),
    });
  }
  if (!parts.length) return '';
  return `${head}${parts.join('; ')}${tail}`;
}

function validDoctorNotice(value, now) {
  return value?.schemaVersion === 1 && ['problem', 'recovery'].includes(value.kind)
    && typeof value.text === 'string' && value.text.length > 0 && value.text.length <= DOCTOR_NOTICE_CHARACTERS && !/[\r\n]/u.test(value.text)
    && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(value.fingerprint)
    && Number.isFinite(Date.parse(value.createdAt)) && Date.parse(value.createdAt) >= now - DOCTOR_NOTICE_MAXIMUM_AGE_DAYS * DAY_MS;
}

// Claims the scheduled doctor's one-shot notice (under the doctor-notice lock): the file is renamed
// away first, so the scheduled runner can never rewrite a notice that is being shown.
async function doctorNoticeLine(ctx, claim) {
  const file = path.join(ctx.root, DOCTOR_NOTICE_FILE);
  const now = (typeof ctx.clock === 'function' ? ctx.clock() : new Date()).getTime();
  let source = file;
  if (claim) {
    source = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.claimed`;
    try {
      await rename(file, source);
    } catch {
      return '';
    }
  }
  let notice;
  try {
    notice = JSON.parse(await readFile(source, 'utf8'));
  } catch {
    notice = undefined;
  } finally {
    if (claim) await rm(source, { force: true }).catch(() => {});
  }
  if (!validDoctorNotice(notice, now)) return '';
  if (claim) {
    await ctx.runtime.atomicWriteJson(path.join(ctx.root, DOCTOR_NOTICE_SHOWN_FILE), {
      schemaVersion: 1, kind: notice.kind, fingerprint: notice.fingerprint, noticeCreatedAt: notice.createdAt, at: new Date(now).toISOString(),
    }).catch(() => {});
  }
  return notice.text;
}

// brain-review (claude/adapter.mjs) leaves a one-shot notice (run done, postponed, interrupted, or
// failed) in review-notice.json; the session start claims it by renaming it, like the doctor notice. A
// run whose process died while it was running (its state names an active status and a dead owner PID) is
// reported once even before the next scheduled check sees it.
const REVIEW_NOTICE_FILE = path.join(STATE_ROOT, 'review-notice.json');
const REVIEW_STATE_FILE = path.join(STATE_ROOT, 'review', 'state.json');
const REVIEW_NOTICE_CHARACTERS = 600;
const REVIEW_NOTICE_LOCK = 'review-notice';
const REVIEW_NOTICE_KINDS = Object.freeze(['done', 'postponed', 'postponed-twice', 'interrupted', 'failed']);
const REVIEW_RUNNING = new Set(['collecting', 'proposing', 'verifying', 'planning', 'applying']);

function ownerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function reviewNoticeLine(ctx, claim) {
  const file = path.join(ctx.root, REVIEW_NOTICE_FILE);
  const now = (typeof ctx.clock === 'function' ? ctx.clock() : new Date()).getTime();
  let source = file;
  let notice;
  if (claim) {
    source = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.claimed`;
    try {
      await rename(file, source);
    } catch {
      source = undefined;
    }
  }
  if (source) {
    try {
      notice = JSON.parse(await readFile(source, 'utf8'));
    } catch {
      notice = undefined;
    } finally {
      if (claim) await rm(source, { force: true }).catch(() => {});
    }
  }
  if (notice?.schemaVersion === 1 && REVIEW_NOTICE_KINDS.includes(notice.kind) && typeof notice.text === 'string' && notice.text
    && notice.text.length <= REVIEW_NOTICE_CHARACTERS && !/[\r\n]/u.test(notice.text)
    && Number.isFinite(Date.parse(notice.createdAt)) && Date.parse(notice.createdAt) >= now - DOCTOR_NOTICE_MAXIMUM_AGE_DAYS * DAY_MS) {
    return notice.text;
  }
  // An interrupted scheduled or manual run that nothing reported yet.
  const statePath = path.join(ctx.root, REVIEW_STATE_FILE);
  let state;
  try {
    state = JSON.parse(await readFile(statePath, 'utf8'));
  } catch {
    return '';
  }
  const current = state?.current;
  if (!current || current.dryRun || current.noticed || !REVIEW_RUNNING.has(current.status) || ownerAlive(current.owner?.pid)) return '';
  if (claim) {
    await ctx.runtime.atomicWriteJson(statePath, { ...state, current: { ...current, noticed: true } });
  }
  return `brain-review run ${String(current.runId).slice(0, 32)} was interrupted during ${current.status}; nothing was applied unless it had reached apply. It resumes at the next scheduled check inside its window, or now with: node .brain/runtime/claude/brain-claude.mjs review run`;
}

// --- One-time feature offer ------------------------------------------------------------------------
// Since 1.1.0 a fresh installation turns five features on by default (the private backup remote, the
// secrets vault, the scheduled doctor, the auto-hint, and the monthly brain-review) after asking the
// user (brain.md). An upgrade never changes an existing configuration, so a vault upgraded from an
// earlier release gets one session-start offer instead, listing the features that are off there.
// State: .brain/runtime/state/feature-offer.json, `{ schemaVersion: 1, status, version, at, ... }`:
// - `chosen-at-install`: written by the installer's Apply; the offer never appears.
// - `pending`: written at the first Claude Code session start that runs a FEATURE_OFFER_VERSION or
//   later adapter while the earlier health record (Claude Code, or the Kilo plugin) names an earlier
//   version, the evidence of an upgrade (recordFeatureOfferEvidence). A vault without such evidence
//   (a fresh one, or one whose state was lost) is never offered anything.
// - `shown` (with the offered features) or `not-needed` (all five were already on): set when the
//   pending offer is claimed; nothing is shown again.
const FEATURE_OFFER_FILE = path.join(STATE_ROOT, 'feature-offer.json');
const FEATURE_OFFER_LOCK = 'feature-offer';
export const FEATURE_OFFER_VERSION = '1.1.0';
const FEATURE_OFFER_CHARACTERS = 1_800;
const FEATURE_SCHEDULED_DOCTOR_DAYS = 7;
const VERSION_TEXT = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;
const FEATURE_OFFER_ITEMS = Object.freeze({
  backup: 'backup: a private GitHub copy pushed after the daily checkpoint (add a git.backup block with a private repository URL to .brain/config.json; if the repository is ever public, the whole brain is exposed)',
  secrets: 'secrets vault: the agent keeps credentials in secrets/ and finds them without asking, which speeds work up (set "secrets": {"mode": "vault"}; they are plain text on disk and in the backup, and stay in Git history after deletion)',
  scheduledDoctor: 'scheduled doctor: a daily read-only health check at near-zero cost (node .brain/managed/scripts/brain-doctor.mjs --mode register-schedule)',
  autoHint: 'auto-hint: adds at most about 2,000 characters of matching notes to a prompt (set "search": {"autoContext": true})',
  review: 'monthly brain-review: keeps threads, notes, rules, and profile clean and current, spends about 1.5M tokens a run on a large vault, edits on its own, and every run undoes with one command (set "review": {"enabled": true}, then run node .brain/runtime/claude/brain-claude.mjs review register-schedule)',
});

function compareVersionText(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  return 0;
}

async function readStateRecord(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return undefined;
  }
}

// Records a pending offer when this start is the first one after an upgrade from a version before
// FEATURE_OFFER_VERSION: `previousVersion` is the version of the Claude Code health record before this
// session start rewrote it; the Kilo plugin's health record counts too. Returns true when recorded.
export async function recordFeatureOfferEvidence(ctx, { previousVersion, currentVersion } = {}) {
  if (typeof currentVersion !== 'string' || !VERSION_TEXT.test(currentVersion) || compareVersionText(currentVersion, FEATURE_OFFER_VERSION) < 0) return false;
  const candidates = [previousVersion];
  const plugin = await readStateRecord(path.join(ctx.root, STATE_ROOT, 'plugin-health.json'));
  if (plugin && typeof plugin === 'object') candidates.push(plugin.version);
  const earlier = candidates.filter((value) => typeof value === 'string' && VERSION_TEXT.test(value) && compareVersionText(value, FEATURE_OFFER_VERSION) < 0)
    .sort(compareVersionText);
  if (!earlier.length) return false;
  const file = path.join(ctx.root, FEATURE_OFFER_FILE);
  return ctx.runtime.withFileLock(ctx.root, FEATURE_OFFER_LOCK, async () => {
    if ((await readStateRecord(file)) !== null) return false;
    const now = typeof ctx.clock === 'function' ? ctx.clock() : new Date();
    await ctx.runtime.atomicWriteJson(file, { schemaVersion: 1, status: 'pending', version: currentVersion, from: earlier[0], at: now.toISOString() });
    return true;
  }, { timeoutMs: 2_000 });
}

// The features of FEATURE_OFFER_ITEMS that are off in this vault, in a fixed order.
export async function featuresOff(ctx) {
  const config = ctx.config ?? {};
  const backup = config.git?.backup;
  const off = [];
  if (!(backup && backup.enabled === true)) off.push('backup');
  if (config.secrets?.mode !== 'vault') off.push('secrets');
  const scheduled = await readStateRecord(path.join(ctx.root, STATE_ROOT, 'doctor-scheduled.json'));
  const lastRun = Date.parse(scheduled?.lastRun?.at ?? '');
  const now = (typeof ctx.clock === 'function' ? ctx.clock() : new Date()).getTime();
  if (!(Number.isFinite(lastRun) && now - lastRun <= FEATURE_SCHEDULED_DOCTOR_DAYS * DAY_MS)) off.push('scheduledDoctor');
  if (config.search?.autoContext !== true) off.push('autoHint');
  if (config.review?.enabled !== true) off.push('review');
  return off;
}

async function featureOfferLine(ctx, claim) {
  const file = path.join(ctx.root, FEATURE_OFFER_FILE);
  const record = await readStateRecord(file);
  if (!record || record.schemaVersion !== 1 || record.status !== 'pending') return '';
  const off = await featuresOff(ctx);
  const now = (typeof ctx.clock === 'function' ? ctx.clock() : new Date()).toISOString();
  if (!off.length) {
    if (claim) await ctx.runtime.atomicWriteJson(file, { ...record, status: 'not-needed', claimedAt: now });
    return '';
  }
  if (claim) await ctx.runtime.atomicWriteJson(file, { ...record, status: 'shown', shownAt: now, features: off });
  const text = `Feature offer (shown once): since 1.1.0 FirstBrain turns these features on for new installs after asking, but an upgrade never changes an existing configuration, so they are off in this vault: ${off.map((key) => FEATURE_OFFER_ITEMS[key]).join('; ')}. Offer them to the user once, briefly, with the risk and benefit of each (default yes), and enable only the ones the user accepts.`;
  return clipped(text, FEATURE_OFFER_CHARACTERS);
}

// The `## Brain notices` context section and the user-facing message for one session start. With
// `claim: false` nothing is consumed or marked (measurement and tests).
export async function sessionStartNotices(ctx, options = {}) {
  const claim = options.claim !== false;
  const lines = [];
  const messages = [];
  try {
    // The rename alone is not exclusive on Windows (a rename through an already open handle follows
    // the file), so concurrent session starts also serialize on a lock; a busy lock skips the notice
    // for this start and leaves it for the next one.
    const doctor = claim
      ? await ctx.runtime.withFileLock(ctx.root, DOCTOR_NOTICE_LOCK, () => doctorNoticeLine(ctx, true), { timeoutMs: 2_000 })
      : await doctorNoticeLine(ctx, false);
    if (doctor) {
      lines.push(`Scheduled doctor: ${doctor} Tell the user once, briefly.`);
      messages.push(`FirstBrain scheduled doctor: ${doctor}`);
    }
  } catch {
    /* advisory */
  }
  try {
    const review = claim
      ? await ctx.runtime.withFileLock(ctx.root, REVIEW_NOTICE_LOCK, () => ctx.runtime.withFileLock(ctx.root, 'brain-review-state', () => reviewNoticeLine(ctx, true), { timeoutMs: 2_000 }), { timeoutMs: 2_000 })
      : await reviewNoticeLine(ctx, false);
    if (review) {
      lines.push(`Brain review: ${review} Tell the user once, briefly.`);
      messages.push(`FirstBrain ${review}`);
    }
  } catch {
    /* advisory; a busy notice is shown at a later session start */
  }
  try {
    const offer = claim
      ? await ctx.runtime.withFileLock(ctx.root, FEATURE_OFFER_LOCK, () => featureOfferLine(ctx, true), { timeoutMs: 2_000 })
      : await featureOfferLine(ctx, false);
    if (offer) {
      lines.push(offer);
      messages.push('FirstBrain: some features that new installs turn on are off in this vault; the agent will offer them once.');
    }
  } catch {
    /* advisory; a busy offer is shown at a later session start */
  }
  try {
    const rules = claim
      ? await ctx.runtime.withFileLock(ctx.root, RULE_CANDIDATE_LOCK, () => ruleCandidateLine(ctx, true), { timeoutMs: 2_000 })
      : await ruleCandidateLine(ctx, false);
    if (rules) lines.push(rules);
  } catch {
    /* advisory; a busy index is shown at a later session start */
  }
  if (!lines.length) return { context: '', message: '' };
  return { context: ['## Brain notices', ...lines].join('\n'), message: messages.join(' ') };
}

export async function forceCompile(ctx) {
  return maybeCompile(ctx, { force: true });
}

// The single user-visible result line of a manual compile, shared by both harnesses.
export function compileResultLine(result) {
  const detail = result.failed
    ? `failed (${result.reason})`
    : result.executed
    ? `executed (${result.outcome}; ${result.paths.length} generated path${result.paths.length === 1 ? '' : 's'})`
    : `no-op (${result.reason})`;
  return `FirstBrain handled this compile request through its validated runtime: ${detail}. Do not edit memory or knowledge files directly.`;
}

export async function markAutomaticFinalize(ctx) {
  const now = ctx.clock();
  await ctx.runtime.withFileLock(ctx.root, 'plugin-compile', async () => {
    const target = path.join(ctx.root, COMPILE_FILE);
    const compileState = await ctx.runtime.readJson(target, { schemaVersion: 2 });
    if (compileState?.schemaVersion !== 2) throw new BrainError('WRITE_FAILURE', 'compile-state-read');
    const next = {
      ...compileState,
      lastAutomaticFinalizeLocalDate: localDate(now),
      lastAutomaticFinalizeAt: now.toISOString(),
    };
    delete next.pendingCheckpointPaths;
    delete next.lastCheckpointFailure;
    await compileStateWrite(ctx, next);
  });
}

// One line from the checkpoint's own error (a runtime or Git message, never file contents), bounded,
// so session context and Doctor can say why compiled files are not committed.
export function checkpointFailureMessage(error) {
  const source = error?.cause instanceof Error ? error.cause : error;
  const text = String(source?.message ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return text.length > CHECKPOINT_FAILURE_MESSAGE_CHARACTERS ? `${text.slice(0, CHECKPOINT_FAILURE_MESSAGE_CHARACTERS - 3)}...` : text;
}

// Best effort: records the failure in the compile state next to the paths it left uncommitted. It
// never masks the original failure, which the caller rethrows.
async function recordCheckpointFailure(ctx, error) {
  const safe = isBrainError(error) ? error : new BrainError('GIT_FAILURE', 'checkpoint', error);
  try {
    await ctx.runtime.withFileLock(ctx.root, 'plugin-compile', async () => {
      const target = path.join(ctx.root, COMPILE_FILE);
      const state = await ctx.runtime.readJson(target, { schemaVersion: 2 });
      if (state?.schemaVersion !== 2) return;
      await compileStateWrite(ctx, {
        ...state,
        lastCheckpointFailure: {
          code: safe.code, stage: safe.stage, at: ctx.clock().toISOString(), message: checkpointFailureMessage(safe),
        },
      });
    });
  } catch {
    // Best effort only.
  }
}

export async function automaticCheckpoint(ctx, paths) {
  const unique = [...new Set(paths)];
  if (!ctx.config.git.automaticCheckpoint || unique.length === 0) return { committed: false, reason: 'disabled-or-empty' };
  try {
    if (ctx.checkpointOverride) return await ctx.checkpointOverride(ctx.root, unique, ctx.clock());
    const extra = typeof ctx.checkpointOptions === 'function' ? ctx.checkpointOptions() : (ctx.checkpointOptions ?? {});
    return await ctx.runtime.createCheckpoint(ctx.root, {
      ...extra, ...secretsOptions(ctx.config), ...backupOptions(ctx.config), mode: 'automatic', now: ctx.clock(), paths: unique,
    });
  } catch (error) {
    throw new BrainError('GIT_FAILURE', 'checkpoint', error);
  }
}

// Summarizes the not-yet-processed tail of one harness session, persists every validated result in one
// recoverable batch with the exact cursor, and then runs the shared compile/finalize gate.
// `loadMessages` runs inside the per-session lock and returns normalized messages
// ({ role, text, messageDigest }); `minPendingCharacters` defers summarization until enough new
// eligible text exists.
export async function summarizeSession(ctx, options) {
  const { sessionKey, eventPrefix, loadMessages, minPendingCharacters = 0, lockOptions } = options;
  return ctx.runtime.withFileLock(ctx.root, `plugin-session-${sessionKey}`, async () => {
    const mutations = [];
    let pending = false;
    let pendingCode;
    let deferred = false;
    const messages = await loadMessages();
    let cursor = await readCursor(ctx, sessionKey);
    if (minPendingCharacters > 0 && pendingSourceCharacters(messages, cursor) < minPendingCharacters) deferred = true;
    // The complete active thread list stays in memory for the whole job (merged after every chunk);
    // each chunk gets every ID plus a relevant full-text subset (see summaryThreadContext).
    let activeThreads = [];
    let touches = new Map();
    let projectNames = [];
    const jobTouched = [];
    if (!deferred) {
      try {
        activeThreads = await ctx.runtime.readActiveThreads(ctx.root, {
          maximumItems: Number.POSITIVE_INFINITY,
          maximumCharacters: Number.POSITIVE_INFINITY,
          ...secretsOptions(ctx.config),
        });
        touches = await threadTouches(ctx.root);
      } catch (error) {
        throw new BrainError('WRITE_FAILURE', 'thread-context-read', error);
      }
      projectNames = await vaultProjectNames(ctx.root);
    }
    const validatedSummaries = [];
    let chunks = 0;
    let finalStatus;
    let finalSourceDigest;
    while (!deferred && chunks < ctx.config.automation.maxChunksPerIdle) {
      const chunk = nextSourceChunk(messages, cursor, ctx.limits.sourceCharacters);
      if (chunk.complete && chunk.entries.length === 0 && chunk.cursor === cursor) break;
      const sourceDigest = digest(JSON.stringify({ start: cursor ?? null, entries: chunk.entries, end: chunk.cursor }));
      let status = chunk.entries.length ? 'summarized' : 'no-content';
      if (chunk.entries.length) {
        const metadata = {
          eventId: `${eventPrefix}:${sessionKey}:${digest(JSON.stringify(chunk.cursor))}`,
          sourceDigest,
          date: localDate(ctx.clock()),
        };
        const threadContext = summaryThreadContext(activeThreads, {
          touches,
          jobTouched,
          projectNames,
          text: chunk.entries.map((entry) => entry.text).join('\n'),
          idCharacters: ctx.limits.existingThreadIdCharacters ?? AUTOMATION_LIMITS.existingThreadIdCharacters,
          threadCharacters: ctx.limits.existingThreadCharacters ?? AUTOMATION_LIMITS.existingThreadCharacters,
        });
        const modelValue = await invokeJson(ctx, 'summary', SUMMARY_SYSTEM, {
          projectNames,
          existingThreadIds: threadContext.existingThreadIds,
          existingThreads: threadContext.existingThreads,
          messages: chunk.entries,
        }, 'summary-result');
        const result = summaryResult(modelValue, metadata, ctx.runtime, ctx.limits.compileSummaryCharacters, secretsOptions(ctx.config));
        if (result.kind === 'summary') {
          try {
            validatedSummaries.push(result.summary);
            activeThreads = ctx.runtime.mergeActiveThreads(activeThreads, [result.summary], secretsOptions(ctx.config));
          } catch (error) {
            throw new BrainError('SCHEMA_FAILURE', 'thread-merge', error);
          }
          for (const update of result.summary.threadUpdates) {
            const index = jobTouched.indexOf(update.id);
            if (index >= 0) jobTouched.splice(index, 1);
            if (update.operation !== 'resolve') jobTouched.push(update.id);
          }
        } else status = 'no-content';
      }
      cursor = chunk.cursor;
      finalStatus = status;
      finalSourceDigest = sourceDigest;
      chunks += 1;
      if (chunk.complete) break;
    }
    if (chunks > 0) {
      let persisted;
      try {
        persisted = await ctx.runtime.persistValidatedSummaryBatch(ctx.root, validatedSummaries, {
          recordedAt: ctx.clock().toISOString(),
          maximumSerializedEntryCharacters: ctx.limits.compileSummaryCharacters,
          ...secretsOptions(ctx.config),
          cursorUpdate: {
            sessionKey,
            cursor,
            status: finalStatus,
            sourceDigest: finalSourceDigest,
            updatedAt: ctx.clock().toISOString(),
          },
        });
      } catch (error) {
        throw new BrainError('WRITE_FAILURE', 'summary-batch-persist', error);
      }
      mutations.push(...persisted.paths);
      if (validatedSummaries.some((summary) => summary.ruleCandidates?.length)) {
        // The daily entries hold the candidates; the state index only times them against
        // memory/rules.md for the session-start notice, so a failure here never fails the job.
        try {
          await recordRuleCandidates(ctx, validatedSummaries);
        } catch {
          /* advisory */
        }
      }
    }
    if (!deferred) {
      const remainder = nextSourceChunk(messages, cursor, ctx.limits.sourceCharacters);
      pending = !(remainder.complete && remainder.entries.length === 0 && remainder.cursor === cursor);
      if (pending) pendingCode = 'PENDING_CHUNKS';
    }
    const compiled = await maybeCompile(ctx);
    pendingCode = pendingCode ?? compiled.pendingCode;
    if (compiled.requiresAutomaticFinalize) {
      let checkpointResult;
      try {
        checkpointResult = await automaticCheckpoint(ctx, [...mutations, ...(compiled.checkpointPaths ?? [])]);
      } catch (error) {
        await recordCheckpointFailure(ctx, error);
        throw error;
      }
      if (checkpointResult?.reason === 'daily-limit-dirty') pendingCode = pendingCode ?? 'AUTOMATIC_CHECKPOINT_PENDING';
      else await markAutomaticFinalize(ctx);
    }
    return { pending, pendingCode, deferred, summarized: validatedSummaries.length };
  }, lockOptions);
}
