// Person notes in people/: summarizer and compiler prompt contracts, upsert-person validation, store
// persistence through the compile transaction, marker safety, index links, and checkpoint paths.
// Every name here is invented test data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COMPILE_SYSTEM,
  PEOPLE_INDEX_END,
  PEOPLE_INDEX_START,
  PERSON_BLOCK_END,
  PERSON_BLOCK_START,
  SUMMARY_SYSTEM,
  createCheckpoint,
  inspectPeopleIndex,
  inspectPersonNote,
  persistCompiledKnowledgeBatch,
  persistCompiledKnowledgeOperations,
  personCompileContext,
  readProcessedDailyLedger,
  recoverTransactions,
  validateKnowledgeOperation,
  validatePersonName,
  validateSummary,
} from '../../release/payload/.brain/runtime/index.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const temporaryRoots = [];
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const TURKISH_NAME = 'Çağrı Işıkgöz';

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function person(overrides = {}) {
  return {
    name: 'Robin Example',
    relation: '',
    involvement: 'Reviews the sample design documents.',
    facts: [{ date: '2026-10-01', text: 'Agreed to review the sample design.' }],
    sourceDigests: [DIGEST_A],
    ...overrides,
  };
}

function upsert(overrides) {
  return { type: 'upsert-person', person: person(overrides) };
}

async function vault() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-people-'));
  temporaryRoots.push(root);
  await mkdir(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await mkdir(path.join(root, 'people'), { recursive: true });
  await mkdir(path.join(root, 'workspace'), { recursive: true });
  await writeFile(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  await writeFile(path.join(root, 'knowledge', 'index.md'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
  await writeFile(path.join(root, 'people', '_index.md'), '# People\n\nHuman-written introduction.\n');
  await writeFile(path.join(root, 'memory', 'processed-daily.json'), `${JSON.stringify({
    $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [],
  }, null, 2)}\n`);
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*',
    '# firstbrain:workspace-independent:start',
    '# firstbrain:workspace-independent:end',
    '',
  ].join('\n'));
  return root;
}

function batchOptions(personContext = new Map()) {
  return {
    allowedSourceDigests: new Set([DIGEST_A, DIGEST_B]),
    existingContext: new Map(),
    retirementContext: new Map(),
    personContext,
    today: '2026-10-24',
  };
}

async function context(root, text) {
  return (await personCompileContext(root, text)).preconditions;
}

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

test('summarizer prompt defines the people-entry contract', () => {
  assert.match(SUMMARY_SYSTEM, /Name — relation to the user — /u);
  assert.match(SUMMARY_SYSTEM, /only real humans the user named or discussed/u);
  assert.match(SUMMARY_SYSTEM, /Include the relation only when the user explicitly stated it/u);
  assert.match(SUMMARY_SYSTEM, /Never infer, guess, or embellish a relation/u);
  assert.match(SUMMARY_SYSTEM, /Never list AI agents, subagents, teammates, assistants, model names, bots/u);
  assert.match(SUMMARY_SYSTEM, /slot-46/u);
  assert.match(SUMMARY_SYSTEM, /even when the topic is personal, family, or health related/u);
  assert.match(SUMMARY_SYSTEM, /under 200 characters/u);
  // The summary result shape and its validator bounds are unchanged.
  assert.match(SUMMARY_SYSTEM, /"people":\["Name — relation to the user — /u);
  const longest = `${'P'.repeat(20)} — ${'r'.repeat(40)} — ${'i'.repeat(134)}`;
  assert.equal(longest.length, 200);
  assert.equal(validateSummary({
    eventId: 'people-summary', sourceDigest: DIGEST_A, date: '2026-10-24', title: 'People', summary: 'People summary.',
    facts: [], decisions: [], projects: [], people: [longest], threadUpdates: [], tags: [],
  }).people[0], longest);
  assert.throws(() => validateSummary({
    eventId: 'people-summary', sourceDigest: DIGEST_A, date: '2026-10-24', title: 'People', summary: 'People summary.',
    facts: [], decisions: [], projects: [], people: [`${longest}x`], threadUpdates: [], tags: [],
  }), /people\[0\]/u);
});

test('compiler prompt allowlists upsert-person with context and identity rules', () => {
  assert.match(COMPILE_SYSTEM, /"type":"upsert-person","person":\{"name":/u);
  assert.match(COMPILE_SYSTEM, /personCatalog lists existing person note names; personContext holds the current generated profile/u);
  assert.match(COMPILE_SYSTEM, /upsert only when it is in personContext/u);
  assert.match(COMPILE_SYSTEM, /relation is non-empty only when a summary states the user's relation explicitly; never infer one/u);
  assert.match(COMPILE_SYSTEM, /never merge people the summaries distinguish/u);
  assert.match(COMPILE_SYSTEM, /without \/ \\ : \* \? " < > \| # \^ \[ \]/u);
});

test('payload AGENTS.md stays within 100 lines and states person-note ownership', async () => {
  const text = await readFile(path.join(packageRoot, 'release', 'payload', 'AGENTS.md'), 'utf8');
  const lines = text.replace(/\r?\n$/u, '').split(/\r?\n/u);
  assert.ok(lines.length <= 100, `payload AGENTS.md has ${lines.length} lines`);
  assert.match(text, /person facts to `people\/<Name>\.md` outside its generated\s+block/u);
  assert.match(text, /the `firstbrain:generated-person` blocks in `people\/`, and the generated block of\s+`people\/_index\.md`/u);
  assert.match(text, /the rest of `people\/`[\s\S]{0,60}is user-owned/u);
});

test('person names keep Turkish letters and reject paths, invalid characters, and reserved names', () => {
  for (const name of [TURKISH_NAME, 'Ayşe Öztürk', 'İlker Ünal', 'Jean-Luc O’Neil', 'Dr. Sample Person', 'Ada']) {
    assert.equal(validatePersonName(name), name);
  }
  assert.equal(validatePersonName('Şevval'), 'Şevval', 'decomposed input must normalize to NFC');
  for (const name of [
    '', ' Leading', 'Trailing ', 'Double  Space', '../Outside', 'nested/name', 'back\\slash', 'C:drive', 'quote"name',
    'star*', 'question?', 'pipe|alias', 'hash#heading', 'caret^block', '[[link]]', 'angle<name>', 'tab\tname', 'line\nbreak',
    '_index', '.hidden', 'ends.', 'CON', 'nul', 'Com1', 'LPT9.backup', '12345', 'x'.repeat(81),
  ]) {
    assert.throws(() => validatePersonName(name), /format|forbidden|reserved|between/iu, `accepted ${JSON.stringify(name)}`);
  }
});

test('upsert-person validation is strict about shape, provenance, dates, and size', () => {
  const valid = validateKnowledgeOperation(upsert({ name: TURKISH_NAME, relation: 'colleague' }));
  assert.equal(valid.person.name, TURKISH_NAME);
  assert.equal(valid.person.relation, 'colleague');
  for (const [operation, pattern] of [
    [upsert({ name: '../escape' }), /forbidden/u],
    [upsert({ name: 'people/Robin' }), /forbidden/u],
    [{ type: 'upsert-person', person: person(), extra: true }, /unexpected/iu],
    [{ type: 'upsert-person', person: { ...person(), tags: [] } }, /unexpected/iu],
    [upsert({ sourceDigests: [] }), /must not be empty/u],
    [upsert({ sourceDigests: ['not-a-digest'] }), /format/u],
    [upsert({ sourceDigests: [DIGEST_A, DIGEST_A] }), /unique/u],
    [upsert({ relation: 'colleague\nfriend' }), /single line/u],
    [upsert({ relation: 'r'.repeat(201) }), /between/u],
    [upsert({ involvement: '' }), /between/u],
    [upsert({ involvement: 'i'.repeat(4_001) }), /between/u],
    [upsert({ involvement: 'Hidden <!-- firstbrain:generated-person:end --> marker' }), /comment markers/u],
    [upsert({ facts: [{ date: '2026-02-30', text: 'Impossible date.' }] }), /calendar date/u],
    [upsert({ facts: [{ date: '2026-10-01', text: 't'.repeat(501) }] }), /between/u],
    [upsert({ facts: [{ date: '2026-10-01', text: 'Fact', source: 'x' }] }), /unexpected/iu],
    [upsert({ facts: Array.from({ length: 101 }, () => ({ date: '2026-10-01', text: 'Fact.' })) }), /at most 100/u],
    [upsert({ involvement: 'User: first turn\nAssistant: second turn' }), /transcript/u],
  ]) {
    assert.throws(() => validateKnowledgeOperation(operation), pattern, JSON.stringify(operation).slice(0, 120));
  }
});

test('a new person note gets a human section, one generated block, and an index link in the compile transaction', async () => {
  const root = await vault();
  const pair = { eventId: 'people-create', sourceDigest: DIGEST_A };
  const result = await persistCompiledKnowledgeBatch(root, [upsert({ name: TURKISH_NAME, relation: 'colleague' })], [pair], batchOptions());
  const relative = path.join('people', `${TURKISH_NAME}.md`);
  assert.deepEqual(result.skippedPeople, []);
  assert.ok(result.paths.includes(relative));
  assert.ok(result.paths.includes(path.join('people', '_index.md')));
  const note = await readFile(path.join(root, relative), 'utf8');
  assert.ok(note.startsWith(`# ${TURKISH_NAME}\n\n## Notes\n\n${PERSON_BLOCK_START}\n`));
  assert.ok(note.endsWith(`${PERSON_BLOCK_END}\n`));
  assert.match(note, /- Relation: colleague/u);
  assert.match(note, /- 2026-10-01 — Agreed to review the sample design\./u);
  assert.match(note, new RegExp(`- \`${DIGEST_A}\``, 'u'));
  assert.equal(inspectPersonNote(note).state, 'block');
  const index = await readFile(path.join(root, 'people', '_index.md'), 'utf8');
  assert.ok(index.startsWith('# People\n\nHuman-written introduction.\n\n'));
  assert.match(index, new RegExp(`${PEOPLE_INDEX_START}\\n## Generated person profiles\\n\\n- \\[\\[${TURKISH_NAME}\\]\\]\\n${PEOPLE_INDEX_END}\\n$`, 'u'));
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, [pair]);
});

test('an update replaces only the generated block, preserves human bytes, and unions provenance', async () => {
  const root = await vault();
  await persistCompiledKnowledgeBatch(root, [upsert({})], [{ eventId: 'people-first', sourceDigest: DIGEST_A }], batchOptions());
  const target = path.join(root, 'people', 'Robin Example.md');
  const created = await readFile(target, 'utf8');
  const human = '# Robin Example\r\n\r\n## Notes\r\n\r\nMet at the sample meetup; prefers short calls.\r\n\r\n';
  const humanTail = '\r\n\r\n## My own follow-ups\r\n\r\n- Send the draft.\r\n';
  const block = created.slice(created.indexOf(PERSON_BLOCK_START), created.indexOf(PERSON_BLOCK_END) + PERSON_BLOCK_END.length);
  await writeFile(target, `${human}${block}${humanTail}`);
  const preconditions = await context(root, 'Robin Example reviewed the design again.');
  await persistCompiledKnowledgeBatch(root, [upsert({
    relation: 'design reviewer',
    involvement: 'Leads reviews of the sample design documents.',
    facts: [
      { date: '2026-10-01', text: 'Agreed to review the sample design.' },
      { date: '2026-10-20', text: 'Approved the second draft.' },
    ],
    sourceDigests: [DIGEST_B],
  })], [{ eventId: 'people-second', sourceDigest: DIGEST_B }], batchOptions(preconditions));
  const updated = await readFile(target, 'utf8');
  assert.ok(updated.startsWith(human), 'human text before the block changed');
  assert.ok(updated.endsWith(humanTail), 'human text after the block changed');
  const inspection = inspectPersonNote(updated);
  assert.equal(inspection.state, 'block');
  assert.match(inspection.block, /- Relation: design reviewer/u);
  assert.match(inspection.block, /- 2026-10-20 — Approved the second draft\./u);
  assert.match(inspection.block, new RegExp(DIGEST_A, 'u'), 'historical digest dropped');
  assert.match(inspection.block, new RegExp(DIGEST_B, 'u'));
  assert.equal((updated.match(/firstbrain:generated-person:/gu) ?? []).length, 2);
});

test('a human-only note receives an appended block without changing its existing bytes', async () => {
  const root = await vault();
  const target = path.join(root, 'people', 'Robin Example.md');
  const human = '# Robin Example\n\nKnown from the sample project; no trailing newline';
  await writeFile(target, human);
  const preconditions = await context(root, 'Robin Example');
  assert.deepEqual([...preconditions.values()], [{ blockSha256: null }]);
  await persistCompiledKnowledgeBatch(root, [upsert({})], [{ eventId: 'people-append', sourceDigest: DIGEST_A }], batchOptions(preconditions));
  const updated = await readFile(target, 'utf8');
  assert.ok(updated.startsWith(`${human}\n\n${PERSON_BLOCK_START}\n`));
  assert.equal(inspectPersonNote(updated).state, 'block');
});

test('malformed or duplicated markers, missing context, and name collisions are skipped and reported', async () => {
  const root = await vault();
  const duplicated = `# Sam Duplicate\n\n${PERSON_BLOCK_START}\none\n${PERSON_BLOCK_END}\n${PERSON_BLOCK_START}\ntwo\n${PERSON_BLOCK_END}\n`;
  const incomplete = `# Kim Incomplete\n\n${PERSON_BLOCK_START}\nno end marker\n`;
  const inline = `# Lee Inline\n\nText ${PERSON_BLOCK_START}\n${PERSON_BLOCK_END}\n`;
  const files = {
    'Sam Duplicate.md': duplicated,
    'Kim Incomplete.md': incomplete,
    'Lee Inline.md': inline,
    'Robin Example.md': '# Robin Example\n\nHuman only.\n',
    'Alex Case.md': '# Alex Case\n',
  };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(root, 'people', name), content);
  for (const content of [duplicated, incomplete, inline]) assert.equal(inspectPersonNote(content).state, 'malformed');
  const pair = { eventId: 'people-skips', sourceDigest: DIGEST_A };
  const result = await persistCompiledKnowledgeBatch(root, [
    upsert({ name: 'Sam Duplicate' }),
    upsert({ name: 'Kim Incomplete' }),
    upsert({ name: 'Lee Inline' }),
    upsert({ name: 'Robin Example' }),
    upsert({ name: 'alex case' }),
    upsert({ name: 'Taylor New' }),
  ], [pair], batchOptions(new Map()));
  assert.deepEqual(result.skippedPeople, [
    { name: 'Sam Duplicate', reason: 'malformed-generated-markers' },
    { name: 'Kim Incomplete', reason: 'malformed-generated-markers' },
    { name: 'Lee Inline', reason: 'malformed-generated-markers' },
    { name: 'Robin Example', reason: 'existing-note-not-in-context' },
    { name: 'alex case', reason: 'name-conflicts-with-existing-note' },
  ]);
  for (const [name, content] of Object.entries(files)) assert.equal(await readFile(path.join(root, 'people', name), 'utf8'), content, name);
  assert.equal(inspectPersonNote(await readFile(path.join(root, 'people', 'Taylor New.md'), 'utf8')).state, 'block');
  const index = await readFile(path.join(root, 'people', '_index.md'), 'utf8');
  assert.match(index, /- \[\[Taylor New\]\]/u);
  assert.doesNotMatch(index, /Sam Duplicate|Kim Incomplete|Lee Inline|Robin Example/u);
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, [pair], 'skips must not block ledger advancement');
  const names = await readdir(path.join(root, 'people'));
  assert.equal(names.filter((name) => name.toLowerCase() === 'alex case.md').length, 1);
});

test('a malformed people index is skipped while person notes are still written', async () => {
  const root = await vault();
  const index = `# People\n\n${PEOPLE_INDEX_START}\n- [[Someone]]\n`;
  await writeFile(path.join(root, 'people', '_index.md'), index);
  assert.equal(inspectPeopleIndex(index).state, 'malformed');
  const result = await persistCompiledKnowledgeBatch(root, [upsert({})], [{ eventId: 'people-index', sourceDigest: DIGEST_A }], batchOptions());
  assert.deepEqual(result.skippedPeople, [{ name: '_index.md', reason: 'malformed-index-markers' }]);
  assert.equal(await readFile(path.join(root, 'people', '_index.md'), 'utf8'), index);
  assert.equal(inspectPersonNote(await readFile(path.join(root, 'people', 'Robin Example.md'), 'utf8')).state, 'block');
});

test('an absent people index is created and an existing index block is updated in place', async () => {
  const root = await vault();
  await rm(path.join(root, 'people', '_index.md'));
  await persistCompiledKnowledgeOperations(root, [upsert({ name: 'Zoe Sample' })], { today: '2026-10-24' });
  let index = await readFile(path.join(root, 'people', '_index.md'), 'utf8');
  assert.equal(index, `# People\n\n${PEOPLE_INDEX_START}\n## Generated person profiles\n\n- [[Zoe Sample]]\n${PEOPLE_INDEX_END}\n`);
  await writeFile(path.join(root, 'people', '_index.md'), `${index}\nHuman footer.\n`);
  await persistCompiledKnowledgeOperations(root, [upsert({ name: 'Ada Sample' })], { today: '2026-10-24' });
  index = await readFile(path.join(root, 'people', '_index.md'), 'utf8');
  assert.match(index, /- \[\[Ada Sample\]\]\n- \[\[Zoe Sample\]\]\n/u);
  assert.ok(index.endsWith(`${PEOPLE_INDEX_END}\n\nHuman footer.\n`));
});

test('a stale generated-block precondition fails the batch without writing anything', async () => {
  const root = await vault();
  await persistCompiledKnowledgeBatch(root, [upsert({})], [{ eventId: 'people-stale-1', sourceDigest: DIGEST_A }], batchOptions());
  const preconditions = await context(root, 'Robin Example');
  const target = path.join(root, 'people', 'Robin Example.md');
  const raced = (await readFile(target, 'utf8')).replace('Reviews the sample design documents.', 'Changed by another writer.');
  await writeFile(target, raced);
  const ledgerBefore = await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8');
  await assert.rejects(persistCompiledKnowledgeBatch(root, [upsert({ sourceDigests: [DIGEST_B] })],
    [{ eventId: 'people-stale-2', sourceDigest: DIGEST_B }], batchOptions(preconditions)), /precondition changed/u);
  assert.equal(await readFile(target, 'utf8'), raced);
  assert.equal(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'), ledgerBefore);
});

test('a fault during promotion rolls back person notes, index, and ledger together', async () => {
  const root = await vault();
  const indexBefore = await readFile(path.join(root, 'people', '_index.md'), 'utf8');
  await assert.rejects(persistCompiledKnowledgeBatch(root, [upsert({})], [{ eventId: 'people-fault', sourceDigest: DIGEST_A }], {
    ...batchOptions(), transaction: { faultAfterPromotion: 2 },
  }), /SIMULATED_PROCESS_TERMINATION/u);
  await recoverTransactions(root);
  await assert.rejects(access(path.join(root, 'people', 'Robin Example.md')), /ENOENT/u);
  assert.equal(await readFile(path.join(root, 'people', '_index.md'), 'utf8'), indexBefore);
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, []);
});

test('duplicate person identities and non-allowlisted digests are rejected before mutation', async () => {
  const root = await vault();
  await assert.rejects(persistCompiledKnowledgeBatch(root, [upsert({}), upsert({ name: 'ROBIN EXAMPLE' })],
    [{ eventId: 'people-dup', sourceDigest: DIGEST_A }], batchOptions()), /Duplicate person/u);
  await assert.rejects(persistCompiledKnowledgeBatch(root, [upsert({ sourceDigests: ['c'.repeat(64)] })],
    [{ eventId: 'people-digest', sourceDigest: DIGEST_A }], batchOptions()), /not allowlisted/u);
  await assert.rejects(access(path.join(root, 'people', 'Robin Example.md')), /ENOENT/u);
});

test('compile person context is bounded, relevance-selected, and never supplies malformed notes', async () => {
  const root = await vault();
  await persistCompiledKnowledgeOperations(root, [upsert({ name: TURKISH_NAME }), upsert({ name: 'Unmentioned Person' })], { today: '2026-10-24' });
  await writeFile(path.join(root, 'people', 'Broken Marker.md'), `# Broken Marker\n${PERSON_BLOCK_START}\n`);
  const result = await personCompileContext(root, `Summary mentions ${TURKISH_NAME.toLocaleLowerCase('tr')} and Broken Marker.`);
  assert.deepEqual(result.personCatalog, ['Broken Marker', TURKISH_NAME, 'Unmentioned Person']);
  assert.deepEqual(result.personContext.map((item) => item.name), [TURKISH_NAME]);
  const content = await readFile(path.join(root, 'people', `${TURKISH_NAME}.md`), 'utf8');
  const block = inspectPersonNote(content).block;
  assert.equal(result.personContext[0].generatedProfile, block);
  assert.equal([...result.preconditions.values()][0].blockSha256, sha256(block));
  const bounded = await personCompileContext(root, `Summary mentions ${TURKISH_NAME}.`, { contextCharacters: 100, catalogCharacters: 20 });
  assert.deepEqual(bounded.personContext, []);
  assert.deepEqual(bounded.personCatalog, ['Broken Marker']);
});

test('automatic checkpoints accept top-level person notes and the people index only', async () => {
  const root = await vault();
  execFileSync('git', ['init', '-q'], { cwd: root });
  const result = await persistCompiledKnowledgeOperations(root, [upsert({ name: TURKISH_NAME })], { today: '2026-10-24' });
  const checkpoint = await createCheckpoint(root, { mode: 'automatic', now: new Date(2026, 9, 24, 12, 0, 0), paths: result.paths });
  assert.equal(checkpoint.committed, true);
  const committed = execFileSync('git', ['-c', 'core.quotePath=false', 'show', '--pretty=', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.match(committed, new RegExp(`people/${TURKISH_NAME}\\.md`, 'u'));
  assert.match(committed, /people\/_index\.md/u);
  await mkdir(path.join(root, 'people', 'nested'), { recursive: true });
  await writeFile(path.join(root, 'people', 'nested', 'Other.md'), '# Other\n');
  await assert.rejects(createCheckpoint(root, { mode: 'automatic', now: new Date(2026, 9, 25, 12, 0, 0), paths: ['people/nested/Other.md'] }),
    /top-level people/u);
  await writeFile(path.join(root, 'people', 'notes.txt'), 'text\n');
  await assert.rejects(createCheckpoint(root, { mode: 'automatic', now: new Date(2026, 9, 25, 12, 0, 0), paths: ['people/notes.txt'] }),
    /top-level people/u);
});

test('invalid upsert-person operations are dropped and reported while the rest of the result is kept', async () => {
  const runtime = await import('../../release/payload/.brain/runtime/index.mjs');
  const allowed = new Set([DIGEST_A]);
  const knowledge = {
    type: 'upsert-knowledge',
    article: { slug: 'kept-concept', title: 'Kept concept', body: 'Kept.', sourceDigests: [DIGEST_A], tags: [] },
  };
  const skipped = [];
  const operations = runtime.compileResult({ operations: [
    knowledge,
    upsert({}),
    upsert({ name: '../Escape' }),
    upsert({ name: 'Oversize Person', involvement: 'i'.repeat(4_001) }),
    upsert({ name: 'Bad Digest', sourceDigests: ['not-a-digest'] }),
    upsert({ name: 'Foreign Digest', sourceDigests: [DIGEST_B] }),
    upsert({ name: 'robin example' }),
    { type: 'upsert-person', person: { name: 'Shape Only' } },
  ] }, allowed, new Map(), new Map(), new Map(), runtime, 16, skipped);
  assert.deepEqual(operations.map((item) => item.type === 'upsert-person' ? item.person.name : item.article.slug), ['kept-concept', 'Robin Example']);
  assert.deepEqual(skipped, [
    { name: '(invalid name)', reason: 'invalid-person-operation' },
    { name: 'Oversize Person', reason: 'invalid-person-operation' },
    { name: 'Bad Digest', reason: 'invalid-person-operation' },
    { name: 'Foreign Digest', reason: 'person-digest-not-allowlisted' },
    { name: 'robin example', reason: 'duplicate-person-in-batch' },
    { name: 'Shape Only', reason: 'invalid-person-operation' },
  ]);
  // Invalid knowledge operations still fail the whole result.
  assert.throws(() => runtime.compileResult({ operations: [upsert({}), { ...knowledge, article: { ...knowledge.article, slug: '../bad' } }] },
    allowed, new Map(), new Map(), new Map(), runtime, 16, []), (error) => error.code === 'SCHEMA_FAILURE' && error.stage === 'compile-operation');
  // The operation limit still applies to the raw result.
  assert.throws(() => runtime.compileResult({ operations: Array.from({ length: 17 }, () => upsert({ name: '../x' })) },
    allowed, new Map(), new Map(), new Map(), runtime, 16, []), (error) => error.code === 'SCHEMA_FAILURE' && error.stage === 'compile-result');
});
