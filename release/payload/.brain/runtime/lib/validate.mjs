import { containsAnyMarkerFamily } from './identity.mjs';

const RAW_KEYS = new Set([
  'rawtranscript',
  'transcript',
  'messages',
  'rawmessages',
  'conversation',
  'chatlog',
  'reasoning',
  'chainofthought',
  'prompt',
  'response',
  'dialogue',
  'turns',
]);

const FIXED_PATHS = Object.freeze({
  inbox: 'inbox',
  projects: 'projects',
  areas: 'areas',
  resources: 'resources',
  people: 'people',
  goals: 'goals',
  decisions: 'decisions',
  journal: 'journal',
  knowledge: 'knowledge',
  archive: 'archive',
  memory: 'memory',
  templates: 'templates',
});

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function rejectRawShape(value, trail = '$') {
  if (Array.isArray(value)) {
    if (value.some((item) => plainObject(item)
      && typeof item.role === 'string'
      && (typeof item.content === 'string' || typeof item.text === 'string' || Array.isArray(item.parts)))) {
      throw new Error(`Raw message array is forbidden: ${trail}`);
    }
    value.forEach((item, index) => rejectRawShape(item, `${trail}[${index}]`));
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
    if (RAW_KEYS.has(normalized)) throw new Error(`Raw conversation field is forbidden: ${trail}.${key}`);
    rejectRawShape(child, `${trail}.${key}`);
  }
}

// A role word followed by a colon is a speaker turn only where a turn can start: at the start of the
// text or a line, after sentence or Markdown punctuation (. ! ? ; : > * • | + # ) ` quotes, or a
// "- " list marker), or after a letter-free line prefix such as a timestamp ("[10:02] User:"). A
// capitalized multi-letter role mid-line also counts when an earlier turn on the
// same line already counted ("User: first turn Assistant: second turn"). Prose such as "a preference
// from the user: …", "(user: later)", "Design System: Tailwind" and names such as "Plan A:" are not
// turns, so mentions spread over a composed file never add up to a false rejection.
// .brain/runtime/doctor/safety.mjs (getBrainSpeakerTurnCount) implements the same rule; keep the two
// identical.
const SPEAKER_LABEL = /\b(user|assistant|system|human|model|ai|speaker\s*\d+|q|a)\s*:/giu;
const TURN_PUNCTUATION = new Set([
  '\n', '\r', '.', '!', '?', ';', ':', '>', '*', '•', '|', '+', '#', ')', '`', '"', '“', '”',
]);

function lineStart(value, index) {
  if (index === 0) return 0;
  return Math.max(value.lastIndexOf('\n', index - 1), value.lastIndexOf('\r', index - 1)) + 1;
}

function turnPosition(value, index) {
  let position = index - 1;
  while (position >= 0 && (value[position] === ' ' || value[position] === '\t')) position -= 1;
  if (position < 0 || TURN_PUNCTUATION.has(value[position])) return true;
  if (value[position] === '-' && (position === 0 || ' \t\r\n'.includes(value[position - 1]))) return true;
  // Only digits, punctuation, or spaces before it on its line, as in "[10:02] User:" or "— User:".
  return !/\p{L}/u.test(value.slice(lineStart(value, index), index));
}

function speakerLabelCount(value) {
  let count = 0;
  let countedLine = -1;
  for (const match of value.matchAll(SPEAKER_LABEL)) {
    const role = match[1];
    const line = lineStart(value, match.index);
    const continuesTurns = line === countedLine && role.length > 1 && role[0] !== role[0].toLowerCase();
    if (continuesTurns || turnPosition(value, match.index)) {
      count += 1;
      countedLine = line;
    }
  }
  return count;
}

// Opt-in secrets vault (`.brain/config.json` `secrets.mode`). `block` (the default when the block is
// absent) rejects credential material in every persistent text. `vault` lets the user keep credentials
// in `secrets/` and commit them like any other file: the persistence checks stop rejecting credential
// patterns, while every model-generated memory object is redacted to SECRET_REFERENCE before it is
// validated and written. Hidden-reasoning and transcript checks are identical in both modes.
export const SECRETS_MODES = Object.freeze(['block', 'vault']);
export const SECRET_REFERENCE = '[secret → secrets/]';

export function secretsModeOf(config) {
  return config?.secrets?.mode === 'vault' ? 'vault' : 'block';
}

function secretsMode(options) {
  const mode = options?.secretsMode ?? 'block';
  if (!SECRETS_MODES.includes(mode)) throw new TypeError('secretsMode must be "block" or "vault".');
  return mode;
}

// Single source of truth for credential detection and redaction. `detect` decides whether text holds
// credential material; `redact` (global) covers the whole credential so it can be replaced.
const PRIVATE_KEY_LABEL = '(?:RSA |EC |OPENSSH )?PRIVATE KEY';
const CREDENTIAL_RULES = Object.freeze([
  {
    detect: new RegExp(`-----BEGIN ${PRIVATE_KEY_LABEL}-----`, 'u'),
    // The whole PEM block; without an END line, the header and the base64 lines that follow it.
    redact: new RegExp(`-----BEGIN ${PRIVATE_KEY_LABEL}-----(?:[\\s\\S]*?-----END ${PRIVATE_KEY_LABEL}-----|(?:\\s*[A-Za-z0-9+/=]{16,})*)`, 'gu'),
    replacement: SECRET_REFERENCE,
  },
  { detect: /\bsk-[a-zA-Z0-9_-]{16,}\b/u, replacement: SECRET_REFERENCE },
  { detect: /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/u, replacement: SECRET_REFERENCE },
  { detect: /\bAKIA[A-Z0-9]{16}\b/u, replacement: SECRET_REFERENCE },
  { detect: /\bBearer\s+[a-zA-Z0-9._~+/-]{20,}=*\b/iu, replacement: SECRET_REFERENCE },
  { detect: /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/u, replacement: SECRET_REFERENCE },
  {
    // `key = value` style: the key name, separator, and opening quote stay; only the value is replaced.
    detect: /\b(api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token)(\s*[:=]\s*)(["']?)[a-zA-Z0-9._~+/-]{12,}/iu,
    redact: /\b(api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token)(\s*[:=]\s*)(["']?)[a-zA-Z0-9._~+/-]{12,}[^\s"'`,;)\]]*/giu,
    replacement: `$1$2$3${SECRET_REFERENCE}`,
  },
].map((rule) => Object.freeze({ ...rule, redact: rule.redact ?? new RegExp(rule.detect.source, `${rule.detect.flags}g`) })));

export function containsCredential(value) {
  return typeof value === 'string' && CREDENTIAL_RULES.some((rule) => rule.detect.test(value));
}

// Deterministically replaces every credential match with SECRET_REFERENCE. Idempotent: the reference
// itself never matches a credential pattern.
export function redactCredentials(value) {
  if (typeof value !== 'string') throw new TypeError('Redaction input must be a string.');
  let text = value;
  for (let pass = 0; pass < 4 && containsCredential(text); pass += 1) {
    for (const rule of CREDENTIAL_RULES) text = text.replace(rule.redact, rule.replacement);
  }
  return text;
}

// Redaction leaves text without credential material unchanged, so ordinary identifiers stay exact. A
// credential-shaped tag or thread-update ID could not pass its pattern once redacted, so that tag or
// thread update is dropped and the rest of the summary is kept; any other credential-shaped
// identifier (slug, person name) fails validation as in block mode.
function redactCredentialFields(value, key) {
  if (typeof value === 'string') return redactCredentials(value);
  if (Array.isArray(value)) {
    if (key === 'tags') return value.filter((item) => !containsCredential(item));
    const kept = key === 'threadUpdates' ? value.filter((item) => !(plainObject(item) && containsCredential(item.id))) : value;
    return kept.map((item) => redactCredentialFields(item, key));
  }
  if (plainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redactCredentialFields(child, childKey)]));
  }
  return value;
}

export function assertSafePersistentText(value, name = 'persistent text', options = {}) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string.`);
  if (secretsMode(options) === 'block' && containsCredential(value)) {
    throw new Error(`${name} contains credential or private-key material.`);
  }
  if (/(?:<think>|<\/think>|\bchain[ -]of[ -]thought\b|^\s*(?:analysis|reasoning|scratchpad)\s*:)/imu.test(value)) {
    throw new Error(`${name} contains hidden-reasoning markers.`);
  }
  if (speakerLabelCount(value) >= 2) {
    throw new Error(`${name} contains transcript-shaped speaker turns.`);
  }
  const quotedLines = value.split(/\r?\n/u).filter((line) => /^\s*["“][^"”]{20,}["”]\s*$/u.test(line)).length;
  if (value.length >= 2_000 && quotedLines >= 4) {
    throw new Error(`${name} contains long verbatim dialogue.`);
  }
  return value;
}

export function assertSafePersistentContent(value, trail = '$', options = {}) {
  rejectRawShape(value, trail);
  if (typeof value === 'string') {
    assertSafePersistentText(value, trail, options);
    return value;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafePersistentContent(item, `${trail}[${index}]`, options));
    return value;
  }
  if (plainObject(value)) {
    for (const [key, child] of Object.entries(value)) assertSafePersistentContent(child, `${trail}.${key}`, options);
  }
  return value;
}

// In vault mode, model output is redacted before validation so every persisted copy is clean.
function vaultInput(value, options) {
  return secretsMode(options) === 'vault' && plainObject(value) ? redactCredentialFields(value) : value;
}

function exactKeys(value, required) {
  const actual = Object.keys(value).sort();
  const expected = [...required].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`Unexpected fields. Expected: ${expected.join(', ')}; received: ${actual.join(', ')}`);
  }
}

function string(value, name, minimum, maximum, pattern) {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum) {
    throw new TypeError(`${name} must be a string between ${minimum} and ${maximum} characters.`);
  }
  if (pattern && !pattern.test(value)) throw new Error(`${name} has an invalid format.`);
  return value;
}

function stringArray(value, name, maximumItems, maximumLength, pattern) {
  if (!Array.isArray(value) || value.length > maximumItems) {
    throw new TypeError(`${name} must be an array with at most ${maximumItems} entries.`);
  }
  return value.map((item, index) => string(item, `${name}[${index}]`, 0, maximumLength, pattern));
}

const DIGEST = /^[a-f0-9]{64}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TAG = /^[a-zA-Z0-9][a-zA-Z0-9_/-]{0,63}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EVENT_ID = /^[a-z0-9:._-]+$/;
const THREAD_ID = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const WINDOWS_DEVICE_SLUG = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

// Field limits of a validated summary: `text` limits are characters, `items` limits are list entries.
// validateSummary enforces them; fitSummaryToLimits shortens model output to them first.
export const SUMMARY_LIMITS = Object.freeze({
  title: 200,
  summary: 20_000,
  facts: Object.freeze({ items: 100, text: 1_000 }),
  decisions: Object.freeze({ items: 100, text: 1_000 }),
  projects: Object.freeze({ items: 100, text: 200 }),
  people: Object.freeze({ items: 100, text: 200 }),
  threadUpdates: Object.freeze({ items: 100, text: 1_000 }),
  tags: Object.freeze({ items: 50, text: 64 }),
  ruleCandidates: Object.freeze({ items: 5, text: 300 }),
});

// Summary fields; `ruleCandidates` is optional (summaries written before it, thread-review entries,
// and model output without it stay valid).
const SUMMARY_KEYS = Object.freeze(['eventId', 'sourceDigest', 'date', 'title', 'summary', 'facts', 'decisions', 'projects', 'people', 'threadUpdates', 'tags']);

function threadUpdates(value) {
  const limits = SUMMARY_LIMITS.threadUpdates;
  if (!Array.isArray(value) || value.length > limits.items) {
    throw new TypeError(`threadUpdates must be an array with at most ${limits.items} entries.`);
  }
  const seen = new Set();
  return value.map((item, index) => {
    if (!plainObject(item)) throw new TypeError(`threadUpdates[${index}] must be a plain object.`);
    exactKeys(item, ['id', 'operation', 'text']);
    const id = string(item.id, `threadUpdates[${index}].id`, 1, 120, THREAD_ID);
    if (seen.has(id)) throw new Error(`threadUpdates contains duplicate thread ID: ${id}`);
    seen.add(id);
    const operation = string(item.operation, `threadUpdates[${index}].operation`, 4, 7);
    if (!['open', 'update', 'resolve'].includes(operation)) throw new Error(`threadUpdates[${index}].operation is invalid.`);
    const text = string(item.text, `threadUpdates[${index}].text`, 0, limits.text);
    if (operation !== 'resolve' && !text.trim()) throw new Error(`threadUpdates[${index}].text is required for ${operation}.`);
    if (operation === 'resolve' && text !== '') throw new Error(`threadUpdates[${index}].text must be empty for resolve.`);
    return Object.freeze({ id, operation, text });
  });
}

// `options.secretsMode` ('block' by default): in vault mode, credential material in free-text fields is
// redacted to SECRET_REFERENCE instead of rejecting the summary.
export function validateSummary(input, options = {}) {
  if (!plainObject(input)) throw new TypeError('Summary must be a plain object.');
  const value = vaultInput(input, options);
  assertSafePersistentContent(value, '$', options);
  exactKeys(value, Object.hasOwn(value, 'ruleCandidates') ? [...SUMMARY_KEYS, 'ruleCandidates'] : SUMMARY_KEYS);
  const result = {
    eventId: string(value.eventId, 'eventId', 1, 256, EVENT_ID),
    sourceDigest: string(value.sourceDigest, 'sourceDigest', 64, 64, DIGEST).toLowerCase(),
    date: string(value.date, 'date', 10, 10, DATE),
    title: string(value.title, 'title', 1, SUMMARY_LIMITS.title),
    summary: string(value.summary, 'summary', 1, SUMMARY_LIMITS.summary),
    facts: stringArray(value.facts, 'facts', SUMMARY_LIMITS.facts.items, SUMMARY_LIMITS.facts.text),
    decisions: stringArray(value.decisions, 'decisions', SUMMARY_LIMITS.decisions.items, SUMMARY_LIMITS.decisions.text),
    projects: stringArray(value.projects, 'projects', SUMMARY_LIMITS.projects.items, SUMMARY_LIMITS.projects.text),
    people: stringArray(value.people, 'people', SUMMARY_LIMITS.people.items, SUMMARY_LIMITS.people.text),
    threadUpdates: threadUpdates(value.threadUpdates),
    tags: stringArray(value.tags, 'tags', SUMMARY_LIMITS.tags.items, SUMMARY_LIMITS.tags.text, TAG),
  };
  // Rule candidates: lasting rules or corrections the user stated, one line each (the daily entry
  // writes them as list items); blank items are dropped.
  if (Object.hasOwn(value, 'ruleCandidates')) {
    result.ruleCandidates = Object.freeze(stringArray(value.ruleCandidates, 'ruleCandidates', SUMMARY_LIMITS.ruleCandidates.items, SUMMARY_LIMITS.ruleCandidates.text)
      .map((item, index) => {
        if (/[\r\n]/u.test(item)) throw new Error(`ruleCandidates[${index}] must be one line.`);
        return item.trim();
      })
      .filter(Boolean));
  }
  const parsed = new Date(`${result.date}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== result.date) {
    throw new Error('date is not a valid calendar date.');
  }
  return Object.freeze(result);
}

// Shortens text to `limit` characters, preferring a sentence and then a word boundary in the last
// 40%, and marks the cut with an ellipsis. Never splits a UTF-16 surrogate pair.
function shortenText(value, limit) {
  if (value.length <= limit) return value;
  let cut = value.slice(0, limit - 1);
  const floor = Math.floor(limit * 0.6);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  const word = cut.lastIndexOf(' ');
  if (sentence >= floor) cut = cut.slice(0, sentence + 1);
  else if (word >= floor) cut = cut.slice(0, word);
  if (isHighSurrogate(cut.charCodeAt(cut.length - 1))) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Shortens a thread text by replacing its middle with " … ", keeping the start (current state) and
// the end (usually the open next steps), each cut moved to a nearby word boundary.
function elideMiddle(value, limit) {
  if (value.length <= limit) return value;
  const keep = limit - 3;
  const headBudget = Math.floor(keep * 0.6);
  const tailBudget = keep - headBudget;
  let headEnd = headBudget;
  let tailStart = value.length - tailBudget;
  const headSpace = value.lastIndexOf(' ', headBudget);
  if (headSpace >= Math.floor(headBudget * 0.8)) headEnd = headSpace;
  const tailSpace = value.indexOf(' ', tailStart);
  if (tailSpace !== -1 && tailSpace - tailStart <= Math.floor(tailBudget * 0.2)) tailStart = tailSpace + 1;
  if (isHighSurrogate(value.charCodeAt(headEnd - 1))) headEnd -= 1;
  if (isLowSurrogate(value.charCodeAt(tailStart))) tailStart += 1;
  return `${value.slice(0, headEnd).trimEnd()} … ${value.slice(tailStart).trimStart()}`;
}

// In block mode a credential must still reject the summary, and shortening could cut it out of its
// detection pattern, so such text is left whole for validateSummary. Vault mode redacted it already.
function fitText(value, limit, options, shorten = shortenText) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  if (secretsMode(options) !== 'vault' && containsCredential(value)) return value;
  return shorten(value, limit);
}

// The daily entry writes the title, list items, and thread texts on one line each (memory-store
// oneLine), so they are flattened the same way first and validation sees exactly the written text.
function writtenLine(value) {
  return typeof value === 'string' ? value.replace(/\r?\n/gu, ' ') : value;
}

function fitList(value, limits, options) {
  if (!Array.isArray(value)) return value;
  return value.slice(0, limits.items).map((item) => fitText(writtenLine(item), limits.text, options));
}

// Model output that exceeds a length or count limit is shortened instead of rejected: one over-long
// field must not discard the whole summary, because the session cursor would then stay put and every
// later attempt would fail on the same text. Values of the wrong type are left for validateSummary.
// In vault mode, redaction runs first so the shortened text stays within the limits after it.
export function fitSummaryToLimits(input, options = {}) {
  if (!plainObject(input)) return input;
  const value = vaultInput(input, options);
  const fitted = { ...value };
  if ('title' in fitted) fitted.title = fitText(writtenLine(fitted.title), SUMMARY_LIMITS.title, options);
  if ('summary' in fitted) fitted.summary = fitText(fitted.summary, SUMMARY_LIMITS.summary, options);
  for (const key of ['facts', 'decisions', 'projects', 'people', 'ruleCandidates']) {
    if (key in fitted) fitted[key] = fitList(fitted[key], SUMMARY_LIMITS[key], options);
  }
  // A shortened tag would break its format, so an over-long tag is dropped instead.
  if (Array.isArray(fitted.tags)) {
    fitted.tags = fitted.tags
      .filter((tag) => typeof tag !== 'string' || tag.length <= SUMMARY_LIMITS.tags.text)
      .slice(0, SUMMARY_LIMITS.tags.items);
  }
  if (Array.isArray(fitted.threadUpdates)) {
    fitted.threadUpdates = fitted.threadUpdates.slice(0, SUMMARY_LIMITS.threadUpdates.items).map((item) => (
      plainObject(item) && typeof item.text === 'string'
        ? { ...item, text: fitText(writtenLine(item.text), SUMMARY_LIMITS.threadUpdates.text, options, elideMiddle) }
        : item
    ));
  }
  return fitted;
}

// Search keywords of a compiled article: short terms and synonyms (any script, for example English and
// Turkish) that a user might type to find it. Each is one line of 1 to 48 characters that starts with a
// letter or digit; duplicates (compared case-insensitively) and blank items are dropped.
export const KNOWLEDGE_KEYWORD_LIMITS = Object.freeze({ items: 32, text: 48 });
const KEYWORD = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .+#/'&-]*$/u;

export function validateKnowledgeKeywords(value, name = 'keywords') {
  const items = stringArray(value, name, KNOWLEDGE_KEYWORD_LIMITS.items, KNOWLEDGE_KEYWORD_LIMITS.text);
  const seen = new Set();
  const keywords = [];
  items.forEach((item, index) => {
    const keyword = item.normalize('NFC').trim().replace(/\s+/gu, ' ');
    if (!keyword) return;
    if (!KEYWORD.test(keyword)) throw new Error(`${name}[${index}] has an invalid format.`);
    const identity = keyword.toLocaleLowerCase('en-US');
    if (seen.has(identity)) return;
    seen.add(identity);
    keywords.push(keyword);
  });
  return Object.freeze(keywords);
}

// `keywords` is optional: an article without it keeps the five-line frontmatter of earlier releases.
export function validateKnowledge(input, options = {}) {
  if (!plainObject(input)) throw new TypeError('Knowledge article must be a plain object.');
  const value = vaultInput(input, options);
  assertSafePersistentContent(value, '$', options);
  const keys = ['slug', 'title', 'body', 'sourceDigests', 'tags'];
  exactKeys(value, Object.hasOwn(value, 'keywords') ? [...keys, 'keywords'] : keys);
  const digests = stringArray(value.sourceDigests, 'sourceDigests', 500, 64, DIGEST).map((item) => item.toLowerCase());
  if (digests.length === 0) throw new Error('sourceDigests must not be empty.');
  if (new Set(digests).size !== digests.length) throw new Error('sourceDigests must be unique.');
  const article = {
    slug: validateKnowledgeSlug(value.slug),
    title: string(value.title, 'title', 1, 200),
    body: string(value.body, 'body', 1, 100_000),
    sourceDigests: digests,
    tags: stringArray(value.tags, 'tags', 50, 64, TAG),
  };
  if (Object.hasOwn(value, 'keywords')) article.keywords = validateKnowledgeKeywords(value.keywords);
  return Object.freeze(article);
}

export function validateKnowledgeSlug(value, name = 'slug') {
  const slug = string(value, name, 1, 120, SLUG);
  if (WINDOWS_DEVICE_SLUG.test(slug)) throw new Error(`${name} uses a reserved Windows device name.`);
  return slug;
}

// Person note names become `people/<Name>.md` and Obsidian `[[Name]]` links. Letters of any script
// (including Turkish ç, ğ, ı, İ, ö, ş, ü) are kept; path separators, Windows-invalid characters,
// Obsidian link syntax (# ^ [ ] |), control characters, reserved device names, and names that start
// with `.` or `_` (reserved for `_index.md`) are rejected.
const PERSON_NAME_FORBIDDEN = /[\u0000-\u001f\u007f<>:"/\\|?*#^[\]]/u;
const PERSON_MARKUP = /<!--|-->/u;

export function validatePersonName(value, name = 'person.name') {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string.`);
  const normalized = string(value.normalize('NFC'), name, 1, 80);
  if (normalized !== normalized.trim() || /\s{2,}/u.test(normalized) || /[\t\r\n]/u.test(normalized)) {
    throw new Error(`${name} has an invalid format.`);
  }
  if (PERSON_NAME_FORBIDDEN.test(normalized)) throw new Error(`${name} contains a path separator or forbidden character.`);
  if (normalized.startsWith('.') || normalized.startsWith('_') || normalized.endsWith('.')) {
    throw new Error(`${name} has an invalid format.`);
  }
  if (!/\p{L}/u.test(normalized)) throw new Error(`${name} has an invalid format.`);
  if (WINDOWS_DEVICE_SLUG.test(normalized.split('.')[0].trim())) throw new Error(`${name} uses a reserved Windows device name.`);
  return normalized;
}

function personText(value, name, minimum, maximum, singleLine) {
  const text = string(value, name, minimum, maximum);
  if (PERSON_MARKUP.test(text)) throw new Error(`${name} must not contain HTML comment markers.`);
  // A bare family token of either marker family would turn the note's generated block malformed.
  if (containsAnyMarkerFamily(text)) throw new Error(`${name} must not contain generated-marker names.`);
  if (singleLine && /[\r\n]/u.test(text)) throw new Error(`${name} must be a single line.`);
  return text;
}

export function validatePerson(input, options = {}) {
  if (!plainObject(input)) throw new TypeError('Person profile must be a plain object.');
  const value = vaultInput(input, options);
  assertSafePersistentContent(value, '$', options);
  exactKeys(value, ['name', 'relation', 'involvement', 'facts', 'sourceDigests']);
  if (!Array.isArray(value.facts) || value.facts.length > 100) throw new TypeError('facts must be an array with at most 100 entries.');
  const facts = value.facts.map((item, index) => {
    if (!plainObject(item)) throw new TypeError(`facts[${index}] must be a plain object.`);
    exactKeys(item, ['date', 'text']);
    const date = string(item.date, `facts[${index}].date`, 10, 10, DATE);
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) throw new Error(`facts[${index}].date is not a valid calendar date.`);
    const text = personText(item.text, `facts[${index}].text`, 1, 500, true);
    if (!text.trim()) throw new Error(`facts[${index}].text must not be blank.`);
    return Object.freeze({ date, text });
  });
  const digests = stringArray(value.sourceDigests, 'sourceDigests', 500, 64, DIGEST).map((item) => item.toLowerCase());
  if (digests.length === 0) throw new Error('sourceDigests must not be empty.');
  if (new Set(digests).size !== digests.length) throw new Error('sourceDigests must be unique.');
  const involvement = personText(value.involvement, 'involvement', 1, 4_000, false);
  if (!involvement.trim()) throw new Error('involvement must not be blank.');
  return Object.freeze({
    name: validatePersonName(value.name),
    relation: personText(value.relation, 'relation', 0, 200, true).trim(),
    involvement,
    facts: Object.freeze(facts),
    sourceDigests: digests,
  });
}

export function validateKnowledgeOperation(input, options = {}) {
  if (!plainObject(input)) throw new TypeError('Knowledge operation must be a plain object.');
  const value = vaultInput(input, options);
  assertSafePersistentContent(value, '$', options);
  if (value.type === 'upsert-knowledge') {
    exactKeys(value, ['type', 'article']);
    return Object.freeze({ type: 'upsert-knowledge', article: validateKnowledge(value.article, options) });
  }
  if (value.type === 'retire-knowledge') {
    exactKeys(value, ['type', 'slug']);
    return Object.freeze({ type: 'retire-knowledge', slug: validateKnowledgeSlug(value.slug) });
  }
  if (value.type === 'upsert-person') {
    exactKeys(value, ['type', 'person']);
    return Object.freeze({ type: 'upsert-person', person: validatePerson(value.person, options) });
  }
  throw new Error('Knowledge operation type is invalid.');
}

// Optional git.backup: the single private remote the checkpoint may push to. Mirrored by
// testBrainBackupConfiguration in .brain/runtime/doctor/brain-common.mjs and
// testPackageBackupConfiguration in the package's scripts/lib/package-common.mjs.
export const BACKUP_CONFIG_KEYS = Object.freeze(['enabled', 'remote', 'url', 'pushAfterCheckpoint']);
export const BACKUP_CONFIG_REQUIREMENT = 'git.backup must be absent or contain exactly enabled, remote, url, and pushAfterCheckpoint, with a safe remote name and an https, ssh, or local Git URL without embedded credentials (required when enabled)';
const BACKUP_REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const BACKUP_URL_PATTERNS = Object.freeze([
  /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/[^\s@?#]+$/u,
  /^ssh:\/\/(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/[^\s?#]+$/u,
  /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s\\]+$/u,
  /^file:\/\/\/[^\s?#]+$/u,
  /^[A-Za-z]:[\\/][^\u0000-\u001f\u007f]*$/u,
  /^\/[^\u0000-\u001f\u007f]+$/u,
]);

export function isSafeBackupRemoteName(value) {
  return typeof value === 'string' && BACKUP_REMOTE_NAME.test(value)
    && !value.includes('..') && !value.endsWith('.') && !value.endsWith('.lock');
}

export function isSafeBackupUrl(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048
    && !/[\u0000-\u001f\u007f]/u.test(value) && BACKUP_URL_PATTERNS.some((pattern) => pattern.test(value));
}

export function isValidBackupConfig(value) {
  return plainObject(value)
    && Object.keys(value).length === BACKUP_CONFIG_KEYS.length && BACKUP_CONFIG_KEYS.every((key) => Object.hasOwn(value, key))
    && typeof value.enabled === 'boolean' && typeof value.pushAfterCheckpoint === 'boolean'
    && isSafeBackupRemoteName(value.remote) && typeof value.url === 'string'
    && (value.url === '' ? value.enabled === false : isSafeBackupUrl(value.url));
}

// Optional `language` (the reply language of the main agent): a language name such as "English",
// "Turkish", or "Chinese (Simplified)"; absent means DEFAULT_LANGUAGE. One line of letters, marks,
// spaces, apostrophes, hyphens, and parentheses that starts with a letter, ends with a letter, mark,
// or closing parenthesis, has no repeated spaces, and has at most 64 characters. The same rule is
// applied by doctor/brain-common.mjs (testBrainLanguage) and by the package installer and updater
// (scripts/lib/package-common.mjs testPackageLanguageName); a test keeps the three in agreement.
export const DEFAULT_LANGUAGE = 'English';
export const LANGUAGE_REQUIREMENT = 'language must be absent or a language name such as "English" or "Turkish" (letters, spaces, apostrophes, hyphens, and parentheses; at most 64 characters)';
const LANGUAGE_PATTERN = /^\p{L}(?:[\p{L}\p{M} '()-]{0,62}[\p{L}\p{M})])?$/u;

export function isValidLanguage(value) {
  return typeof value === 'string' && value.length <= 64 && LANGUAGE_PATTERN.test(value) && !/ {2}/u.test(value);
}

// The configured reply language, DEFAULT_LANGUAGE when absent or invalid.
export function replyLanguageOf(config) {
  return isValidLanguage(config?.language) ? config.language : DEFAULT_LANGUAGE;
}

// The one line of session context that names the reply language. The Claude Code SessionStart hook
// and the Kilo plugin inject exactly this line.
export function replyLanguageLine(config) {
  const language = replyLanguageOf(config);
  return `Reply language: ${language}. The main agent replies to the user in ${language} unless the user asks for another language.`;
}

// Optional top-level `maintenance` block: every property optional, each an integer in its range;
// absent properties use MAINTENANCE_DEFAULTS. The same rule is in brain-common.mjs (doctor) and
// scripts/lib/package-common.mjs (installer and updater).
export const MAINTENANCE_DEFAULTS = Object.freeze({
  rulesWarnBytes: 20_480,
  inboxMaxAgeDays: 30,
  catchUpSessionsPerRun: 3,
});
export const MAINTENANCE_RANGES = Object.freeze({
  rulesWarnBytes: Object.freeze([1_024, 10_485_760]),
  inboxMaxAgeDays: Object.freeze([1, 3_650]),
  catchUpSessionsPerRun: Object.freeze([1, 50]),
});
export const MAINTENANCE_REQUIREMENT = 'maintenance must be absent or contain only rulesWarnBytes (1024-10485760), inboxMaxAgeDays (1-3650), and catchUpSessionsPerRun (1-50) as integers';

export function isValidMaintenanceConfig(value) {
  if (!plainObject(value)) return false;
  return Object.entries(value).every(([key, item]) => Object.hasOwn(MAINTENANCE_RANGES, key)
    && Number.isInteger(item) && item >= MAINTENANCE_RANGES[key][0] && item <= MAINTENANCE_RANGES[key][1]);
}

// The effective maintenance settings: configured values when the block is valid, defaults otherwise.
export function maintenanceSettings(config) {
  const block = config?.maintenance;
  if (block === undefined || !isValidMaintenanceConfig(block)) return { ...MAINTENANCE_DEFAULTS };
  return { ...MAINTENANCE_DEFAULTS, ...block };
}

// Optional top-level `search` block: `autoContext` (boolean, default false) turns on the Claude Code
// UserPromptSubmit hint. The same rule is in brain-common.mjs (doctor) and
// scripts/lib/package-common.mjs (installer and updater).
export const SEARCH_DEFAULTS = Object.freeze({ autoContext: false });
export const SEARCH_REQUIREMENT = 'search must be absent or contain only autoContext as a boolean';

export function isValidSearchConfig(value) {
  return plainObject(value) && Object.entries(value).every(([key, item]) => key === 'autoContext' && typeof item === 'boolean');
}

// The effective search settings: configured values when the block is valid, defaults otherwise.
export function searchSettings(config) {
  const block = config?.search;
  if (block === undefined || !isValidSearchConfig(block)) return { ...SEARCH_DEFAULTS };
  return { ...SEARCH_DEFAULTS, ...block };
}

// Optional top-level `review` block (the monthly brain-review; see claude/adapter.mjs): every property
// optional; absent properties use REVIEW_DEFAULTS. `gateCommand` (optional) is the usage command the
// review runs before a model stage: an argument array whose program prints the plan usage as JSON; when
// it is absent the review uses the built-in reader (claude/usage.mjs). The
// same rule is in brain-common.mjs (doctor) and scripts/lib/package-common.mjs (installer and updater).
export const REVIEW_DEFAULTS = Object.freeze({
  enabled: false,
  intervalDays: 28,
  windowHours: 24,
  firstRunDays: 30,
  proposeModel: 'opus',
  verifyModel: 'opus',
  effort: 'medium',
  fiveHourLimit: 70,
  weeklyLimit: 92,
  estimatedWeeklyPercent: 8,
  checkpointBeforeApply: true,
});
export const REVIEW_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const REVIEW_REQUIREMENT = 'review must be absent or contain only enabled and checkpointBeforeApply (booleans), intervalDays (7-365), windowHours (1-168), and firstRunDays (1-365) as integers, proposeModel and verifyModel (Claude model aliases or IDs), effort (low, medium, high, xhigh, or max), fiveHourLimit and weeklyLimit (above 0, at most 100), estimatedWeeklyPercent (0-100), and gateCommand (1 to 32 non-empty single-line strings)';
const REVIEW_INTEGER_RANGES = Object.freeze({ intervalDays: [7, 365], windowHours: [1, 168], firstRunDays: [1, 365] });
const CLAUDE_MODEL_PATTERN = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9-]+)(?:\[1m\])?$/u;

export function isValidReviewConfig(value) {
  if (!plainObject(value)) return false;
  return Object.entries(value).every(([key, item]) => {
    if (key === 'enabled' || key === 'checkpointBeforeApply') return typeof item === 'boolean';
    if (Object.hasOwn(REVIEW_INTEGER_RANGES, key)) return Number.isInteger(item) && item >= REVIEW_INTEGER_RANGES[key][0] && item <= REVIEW_INTEGER_RANGES[key][1];
    if (key === 'proposeModel' || key === 'verifyModel') return typeof item === 'string' && CLAUDE_MODEL_PATTERN.test(item);
    if (key === 'effort') return REVIEW_EFFORTS.includes(item);
    if (key === 'fiveHourLimit' || key === 'weeklyLimit') return typeof item === 'number' && Number.isFinite(item) && item > 0 && item <= 100;
    if (key === 'estimatedWeeklyPercent') return typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 100;
    if (key === 'gateCommand') {
      return Array.isArray(item) && item.length >= 1 && item.length <= 32
        && item.every((part) => typeof part === 'string' && part.length >= 1 && part.length <= 2_048 && !/[\u0000-\u001f\u007f]/u.test(part));
    }
    return false;
  });
}

// The effective review settings: configured values when the block is valid, defaults otherwise.
export function reviewSettings(config) {
  const block = config?.review;
  if (block === undefined || !isValidReviewConfig(block)) return { ...REVIEW_DEFAULTS };
  return { ...REVIEW_DEFAULTS, ...block };
}

// Optional top-level `keepWarm` block (the brain-keepwarm skill; see claude/keepwarm.mjs): every
// property optional; absent properties use KEEPWARM_DEFAULTS. `maxHours` and `weeklyLimitPercent` are
// null (no limit, the default) or a number. The block holds limits only: keep-warm itself is off until
// it is turned on in a session. The same rule is in brain-common.mjs (doctor) and
// scripts/lib/package-common.mjs (installer and updater).
export const KEEPWARM_DEFAULTS = Object.freeze({
  maxHours: null,
  weeklyLimitPercent: null,
  wakeBeforeExpiryMinutes: 5,
  pollSeconds: 30,
});
export const KEEPWARM_REQUIREMENT = 'keepWarm must be absent or contain only maxHours (null, or above 0 and at most 720), weeklyLimitPercent (null, or above 0 and at most 100), wakeBeforeExpiryMinutes (1-30), and pollSeconds (an integer from 5 through 300)';

export function isValidKeepWarmConfig(value) {
  if (!plainObject(value)) return false;
  const limit = (item, max) => item === null || (typeof item === 'number' && Number.isFinite(item) && item > 0 && item <= max);
  return Object.entries(value).every(([key, item]) => {
    if (key === 'maxHours') return limit(item, 720);
    if (key === 'weeklyLimitPercent') return limit(item, 100);
    if (key === 'wakeBeforeExpiryMinutes') return typeof item === 'number' && Number.isFinite(item) && item >= 1 && item <= 30;
    if (key === 'pollSeconds') return Number.isInteger(item) && item >= 5 && item <= 300;
    return false;
  });
}

// The effective keep-warm settings: configured values when the block is valid, defaults otherwise.
export function keepWarmSettings(config) {
  const block = config?.keepWarm;
  if (block === undefined || !isValidKeepWarmConfig(block)) return { ...KEEPWARM_DEFAULTS };
  return { ...KEEPWARM_DEFAULTS, ...block };
}

export function assertAcceptedConfig(config) {
  if (!plainObject(config)) throw new TypeError('Configuration must be a JSON object.');
  const modelPattern = /^[A-Za-z0-9._~-]+\/\S+$/u;
  const claudeModelPattern = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9-]+)(?:\[1m\])?$/u;
  const kilo = config.harnesses?.kilo;
  const claudeCode = config.harnesses?.claudeCode;
  const exactKeys = (value, keys) => plainObject(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
  const required = [
    [config.schemaVersion === 1, 'schemaVersion must be 1'],
    [config.brainVersion === '1.1.0', 'brainVersion must be 1.1.0'],
    [config.scope?.work === true && config.scope?.personal === true, 'work and personal scope must both be enabled'],
    [config.models?.useExistingKiloAuthentication === true, 'existing Kilo authentication must be used'],
    [config.models?.separateApiKeyAllowed === false, 'separate API keys must be disabled'],
    [modelPattern.test(config.models?.summary ?? '') && modelPattern.test(config.models?.compile ?? ''), 'configured models must use provider/model references'],
    [exactKeys(config.harnesses, ['kilo', 'claudeCode']), 'harnesses must contain exactly kilo and claudeCode'],
    [exactKeys(kilo, ['enabled']) && typeof kilo.enabled === 'boolean', 'harnesses.kilo must contain only a boolean enabled flag'],
    [exactKeys(claudeCode, ['enabled', 'summaryModel', 'compileModel', 'useExistingClaudeAuthentication', 'summaryMinCharacters'])
      && typeof claudeCode.enabled === 'boolean', 'harnesses.claudeCode must contain exactly the accepted properties'],
    [claudeModelPattern.test(claudeCode?.summaryModel ?? '') && claudeModelPattern.test(claudeCode?.compileModel ?? ''), 'Claude Code models must be Claude aliases or claude- model IDs'],
    [claudeCode?.useExistingClaudeAuthentication === true, 'Claude Code must use the existing Claude login'],
    [Number.isInteger(claudeCode?.summaryMinCharacters) && claudeCode.summaryMinCharacters >= 0 && claudeCode.summaryMinCharacters <= 24_000, 'summaryMinCharacters must be an integer from 0 through 24000'],
    [kilo?.enabled === true || claudeCode?.enabled === true, 'at least one harness must be enabled'],
    [config.automation?.enabled === true, 'automation must be enabled'],
    [config.automation?.persistOnSessionBoundary === true, 'session-boundary persistence must be enabled'],
    [config.automation?.compileValidatedMemory === true, 'validated-memory compilation must be enabled'],
    [Number.isInteger(config.automation?.compileLocalHour) && config.automation.compileLocalHour >= 0 && config.automation.compileLocalHour <= 23, 'compileLocalHour must be an integer from 0 through 23'],
    [Number.isInteger(config.automation?.maxChunksPerIdle) && config.automation.maxChunksPerIdle >= 1 && config.automation.maxChunksPerIdle <= 32, 'maxChunksPerIdle must be an integer from 1 through 32'],
    [Number.isInteger(config.automation?.compileRetryMaxAttempts) && config.automation.compileRetryMaxAttempts >= 1 && config.automation.compileRetryMaxAttempts <= 10, 'compileRetryMaxAttempts must be an integer from 1 through 10'],
    [Number.isInteger(config.automation?.compileRetryBackoffMinutes) && config.automation.compileRetryBackoffMinutes >= 1 && config.automation.compileRetryBackoffMinutes <= 1440, 'compileRetryBackoffMinutes must be an integer from 1 through 1440'],
    [config.memory?.candidateQueue === false, 'candidate queue must be disabled'],
    [config.memory?.rawTranscripts === false, 'raw transcript storage must be disabled'],
    [config.memory?.persistValidatedSummaries === true, 'validated summaries must persist directly'],
    [config.memory?.persistCompiledKnowledge === true, 'compiled knowledge must persist directly'],
    [config.git?.localOnly === true && config.git?.allowRemote === false, 'Git must be local-only with no remote'],
    [config.git?.backup === undefined || isValidBackupConfig(config.git.backup), BACKUP_CONFIG_REQUIREMENT],
    [config.git?.baselineCommitOnInstall === true, 'the installation baseline commit must be enabled'],
    [config.git?.manualCommitsRequireExplicitRequest === true, 'manual commits must require an explicit request'],
    [config.git?.automaticCheckpoint === true, 'automatic checkpoints must be enabled'],
    [config.git?.maxAutomaticCheckpointsPerLocalDay === 1, 'automatic checkpoints must be limited to one per local day'],
    [config.cloudSync?.enabled === false, 'cloud sync must be disabled'],
    [config.mem0?.enabled === false, 'Mem0 must be disabled'],
    [config.persona?.enabled === false, 'persona must be disabled'],
    [config.language === undefined || isValidLanguage(config.language), LANGUAGE_REQUIREMENT],
    [config.secrets === undefined || (exactKeys(config.secrets, ['mode']) && SECRETS_MODES.includes(config.secrets.mode)), 'secrets must be absent or contain only mode "block" or "vault"'],
    [config.maintenance === undefined || isValidMaintenanceConfig(config.maintenance), MAINTENANCE_REQUIREMENT],
    [config.search === undefined || isValidSearchConfig(config.search), SEARCH_REQUIREMENT],
    [config.review === undefined || isValidReviewConfig(config.review), REVIEW_REQUIREMENT],
    [config.keepWarm === undefined || isValidKeepWarmConfig(config.keepWarm), KEEPWARM_REQUIREMENT],
    [Object.keys(FIXED_PATHS).every((key) => config.paths?.[key] === FIXED_PATHS[key])
      && Object.keys(config.paths ?? {}).length === Object.keys(FIXED_PATHS).length, 'v1 path mappings must use the fixed portable folder names'],
  ];
  const failures = required.filter(([ok]) => !ok).map(([, message]) => message);
  if (failures.length) throw new Error(`Configuration violates accepted requirements: ${failures.join('; ')}`);
  return config;
}
