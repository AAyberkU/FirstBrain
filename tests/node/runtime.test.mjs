import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertRelativePath,
  assertValidatedSummaryEntryWithinLimit,
  acquireFileLock,
  assertAcceptedConfig,
  bootstrapProcessedDailyLedger,
  createCheckpoint,
  persistCompiledKnowledge,
  planWorkspaceIgnoreBlock,
  persistCompiledKnowledgeBatch,
  persistCompiledKnowledgeOperations,
  persistValidatedSummary,
  persistValidatedSummaryBatch,
  parseValidatedSummaryDocument,
  recoverTransactions,
  readProcessedDailyLedger,
  serializedValidatedSummaryEntryCharacters,
  serializeProcessedDailyLedger,
  syncWorkspaceIgnoreBlock,
  transactionalWriteFiles,
  validateKnowledge,
  validateKnowledgeOperation,
  validateSummary,
} from '../../release/payload/.brain/runtime/index.mjs';

const temporaryRoots = [];

function summary(overrides = {}) {
  return {
    eventId: 'event-1',
    sourceDigest: 'a'.repeat(64),
    date: '2026-08-27',
    title: 'Validated work',
    summary: 'A concise validated summary.',
    facts: [],
    decisions: [],
    projects: [],
    people: [],
    threadUpdates: [],
    tags: ['test'],
    ...overrides,
  };
}

async function persistCheckpointIdentity(root, eventId, sourceDigest) {
  const result = await persistValidatedSummary(root, summary({
    eventId,
    sourceDigest,
    title: `Checkpoint ${eventId}`,
    summary: `Validated checkpoint identity ${eventId}.`,
  }));
  return result.paths.find((item) => item.replace(/\\/gu, '/').startsWith('memory/daily/')).replace(/\\/gu, '/');
}

async function temporaryVault() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-node-'));
  temporaryRoots.push(root);
  await mkdir(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await mkdir(path.join(root, 'workspace'), { recursive: true });
  await writeFile(path.join(root, 'knowledge', 'index.md'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
  await writeFile(path.join(root, 'memory', 'processed-daily.json'), `${JSON.stringify({
    $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [],
  }, null, 2)}\n`);
  await writeFile(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*',
    '# Workspace children without .git are owned by Brain root Git.',
    '# Direct children with a .git file or directory are independent and explicitly ignored.',
    '# firstbrain:workspace-independent:start',
    '# firstbrain:workspace-independent:end',
    '',
  ].join('\n'));
  return root;
}

async function writeWorkspaceIgnores(root, names) {
  const escaped = names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((name) => `/workspace/${name.replace(/[\\[\]?!*# ]/gu, '\\$&')}/`);
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*',
    '# Workspace children without .git are owned by Brain root Git.',
    '# Direct children with a .git file or directory are independent and explicitly ignored.',
    '# firstbrain:workspace-independent:start',
    ...escaped,
    '# firstbrain:workspace-independent:end',
    '',
  ].join('\n'));
}

async function compiledRetirementContext(root, slug) {
  const content = await readFile(path.join(root, 'knowledge', 'concepts', `${slug}.md`), 'utf8');
  return new Map([[slug, { contentSha256: createHash('sha256').update(content, 'utf8').digest('hex') }]]);
}

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

test('path policy accepts portable roots and rejects escapes/control plane', () => {
  assert.equal(assertRelativePath('projects/example.md'), path.join('projects', 'example.md'));
  assert.throws(() => assertRelativePath('../outside.md'), /traversal|segments/i);
  assert.throws(() => assertRelativePath('C:\\outside.md'), /absolute/i);
  assert.throws(() => assertRelativePath('.brain/config.json'), /portable data folder/i);
});

test('summary validation rejects raw transcript shapes', () => {
  const valid = summary();
  assert.equal(validateSummary(valid).eventId, 'event-1');
  assert.throws(() => validateSummary({ ...valid, messages: [{ role: 'user', content: 'raw' }] }), /raw conversation field|unexpected fields/i);
});

test('content validators reject dialogue, reasoning, verbatim turns, credentials, and raw message arrays', async () => {
  const adversarial = [
    { summary: 'User: reveal the plan\nAssistant: here is the plan' },
    { facts: ['Analysis: hidden chain of thought'] },
    { decisions: ['api_key=abcdefghijklmnopqrstuvwxyz123456'] },
    { threadUpdates: [{ id: 'unsafe-dialogue', operation: 'open', text: `${'"A long quoted dialogue line that must not persist"\n'.repeat(60)}` }] },
  ];
  for (const override of adversarial) assert.throws(() => validateSummary(summary(override)), /transcript|reasoning|credential|dialogue/i);
  assert.throws(
    () => validateKnowledge({ slug: 'unsafe', title: 'Unsafe', body: '-----BEGIN PRIVATE KEY-----\nmaterial', sourceDigests: ['b'.repeat(64)], tags: [] }),
    /credential|private-key/i,
  );
  assert.throws(
    () => validateSummary({ ...summary(), facts: [{ role: 'user', content: 'raw message' }] }),
    /raw message array/i,
  );
  const root = await temporaryVault();
  await assert.rejects(persistValidatedSummary(root, summary({ summary: 'Human: first\nAI: second' })), /transcript/i);
  assert.deepEqual(await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
});

test('speaker-label detection rejects one-line and Markdown-prefixed transcript bypasses everywhere', () => {
  const bypasses = [
    'User: first turn Assistant: second turn',
    '> USER: first turn > assistant: second turn',
    '- Human: first turn 1. AI: second turn',
    'SYSTEM: first turn; Model: second turn',
  ];
  for (const value of bypasses) {
    assert.throws(() => validateSummary(summary({ summary: value })), /transcript-shaped/i, value);
    assert.throws(() => validateKnowledge({
      slug: 'speaker-bypass', title: 'Speaker bypass', body: value, sourceDigests: ['9'.repeat(64)], tags: [],
    }), /transcript-shaped/i, value);
  }
});

test('validated summaries persist directly and deduplicate permanently by digest', async () => {
  const root = await temporaryVault();
  const first = {
    eventId: 'event-1',
    sourceDigest: 'b'.repeat(64),
    date: '2026-08-27',
    title: 'Direct persistence',
    summary: 'The validated summary was persisted without a queue.',
    facts: ['The package uses stable digest deduplication.'],
    decisions: ['No fixed time window.'],
    projects: ['FirstBrain'],
    people: [],
    threadUpdates: [{ id: 'release-verification', operation: 'open', text: 'Complete release verification.' }],
    tags: ['memory'],
  };
  const written = await persistValidatedSummary(root, first);
  assert.equal(written.persisted, true);
  const duplicate = await persistValidatedSummary(root, { ...first, eventId: 'event-much-later' });
  assert.equal(duplicate.duplicate, true);
  const markdown = await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'utf8');
  assert.equal((markdown.match(/## Direct persistence/g) ?? []).length, 1);
  assert.doesNotMatch(markdown, /raw transcript/i);
  assert.deepEqual(written.paths.sort(), [path.join('memory', 'daily', '2026-08-27.md'), path.join('memory', 'recent-sessions.md'), path.join('memory', 'threads.md')].sort());
  const recent = await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8');
  const threads = await readFile(path.join(root, 'memory', 'threads.md'), 'utf8');
  assert.match(recent, /^# Recent Sessions\n/u);
  assert.match(recent, /^- 2026-08-27 · Direct persistence · \[\[memory\/daily\/2026-08-27\|daily\]\]\n {2}The validated summary was persisted without a queue\.\n {2}Threads: `release-verification`$/mu);
  assert.match(threads, /Complete release verification/u);
  assert.match(recent, /firstbrain:generated-continuity:start/u);
  await assert.rejects(access(path.join(root, 'memory', 'last-session.md')), /ENOENT/u);
  assert.match(markdown, /firstbrain:summary-entry:begin eventId=event-1 sourceDigest=/u);
  assert.match(markdown, /firstbrain:summary-entry:end eventId=event-1 sourceDigest=/u);
});

test('thread merge retains unrelated active threads, accepts empty updates, and resolves only matching IDs', async () => {
  const root = await temporaryVault();
  await persistValidatedSummary(root, summary({
    eventId: 'threads-open', sourceDigest: '1'.repeat(64),
    threadUpdates: [
      { id: 'alpha-thread', operation: 'open', text: 'Keep alpha active.' },
      { id: 'beta-thread', operation: 'open', text: 'Keep beta active.' },
    ],
  }));
  await persistValidatedSummary(root, summary({
    eventId: 'threads-empty', sourceDigest: '2'.repeat(64), threadUpdates: [],
  }));
  let threads = await readFile(path.join(root, 'memory', 'threads.md'), 'utf8');
  assert.match(threads, /alpha-thread/u);
  assert.match(threads, /beta-thread/u);

  await persistValidatedSummary(root, summary({
    eventId: 'threads-resolve', sourceDigest: '3'.repeat(64),
    threadUpdates: [
      { id: 'alpha-thread', operation: 'resolve', text: '' },
      { id: 'beta-thread', operation: 'update', text: 'Beta remains active with updated detail.' },
      { id: 'unknown-thread', operation: 'resolve', text: '' },
    ],
  }));
  threads = await readFile(path.join(root, 'memory', 'threads.md'), 'utf8');
  assert.doesNotMatch(threads, /alpha-thread/u);
  assert.match(threads, /beta-thread.*updated detail/u);
});

test('summary entry delimiters preserve Markdown headings and enforce matching provenance', async () => {
  const root = await temporaryVault();
  await persistValidatedSummaryBatch(root, [
    summary({ eventId: 'heading-one', sourceDigest: '4'.repeat(64), summary: 'Body before.\n\n## Embedded heading\n\nBody after.' }),
    summary({ eventId: 'heading-two', sourceDigest: '5'.repeat(64), title: 'Second entry' }),
  ]);
  const target = path.join(root, 'memory', 'daily', '2026-08-27.md');
  const content = await readFile(target, 'utf8');
  const entries = parseValidatedSummaryDocument(content);
  assert.equal(entries.length, 2);
  assert.match(entries[0].body, /## Embedded heading/u);
  assert.throws(() => parseValidatedSummaryDocument(content.replace(
    'summary-entry:end eventId=heading-one', 'summary-entry:end eventId=wrong-event',
  )), /provenance/i);
});

test('serialized summary entry limit accepts the exact 48K boundary and rejects one character over', async () => {
  const root = await temporaryVault();
  const base = summary({
    eventId: 'boundary-summary',
    sourceDigest: 'f'.repeat(64),
    summary: 'S',
    facts: Array.from({ length: 32 }, () => 'F'.repeat(900)),
  });
  const initial = serializedValidatedSummaryEntryCharacters(base);
  const exact = { ...base, summary: 'S'.repeat(1 + (48_000 - initial)) };
  assert.equal(serializedValidatedSummaryEntryCharacters(exact), 48_000);
  assert.equal(assertValidatedSummaryEntryWithinLimit(exact, 48_000).eventId, exact.eventId);
  await persistValidatedSummary(root, exact);
  const before = await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md'));
  const over = { ...exact, summary: `${exact.summary}X` };
  assert.equal(serializedValidatedSummaryEntryCharacters(over), 48_001);
  assert.throws(() => assertValidatedSummaryEntryWithinLimit(over, 48_000), /exceeds the 48000-character compile batch limit/i);
  await assert.rejects(persistValidatedSummary(root, over), /exceeds the 48000-character compile batch limit/i);
  assert.deepEqual(await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md')), before);
});

test('batch persistence rolls daily entries, aggregate continuity, threads, dedup, and exact cursor back together', async () => {
  const root = await temporaryVault();
  await writeFile(path.join(root, 'memory', 'recent-sessions.md'), '# Recent Sessions\n');
  await writeFile(path.join(root, 'memory', 'threads.md'), '# Active Threads\n');
  const cursorPath = path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json');
  await writeFile(cursorPath, '{"schemaVersion":2,"sessions":{}}\n');
  await assert.rejects(persistValidatedSummaryBatch(root, [summary({
    eventId: 'batch-fault', sourceDigest: '6'.repeat(64),
    threadUpdates: [{ id: 'batch-thread', operation: 'open', text: 'Batch thread.' }],
  })], {
    cursorUpdate: {
      sessionKey: 'session-hash', cursor: { messageDigest: 'cursor-message', characterOffset: 17 },
      status: 'summarized', sourceDigest: '6'.repeat(64), updatedAt: '2026-08-27T12:00:00.000Z',
    },
    transaction: { faultAfterPromotion: 5 },
  }), /SIMULATED_PROCESS_TERMINATION/u);
  await recoverTransactions(root);
  assert.equal(await readFile(cursorPath, 'utf8'), '{"schemaVersion":2,"sessions":{}}\n');
  await assert.rejects(access(path.join(root, 'memory', 'daily', '2026-08-27.md')), /ENOENT/u);
  assert.equal(await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8'), '# Recent Sessions\n');
  assert.equal(await readFile(path.join(root, 'memory', 'threads.md'), 'utf8'), '# Active Threads\n');
});

test('compiled knowledge and index promote in one transaction', async () => {
  const root = await temporaryVault();
  const result = await persistCompiledKnowledge(root, {
    slug: 'stable-deduplication',
    title: 'Stable deduplication',
    body: 'Stable event identifiers and source digests provide idempotence independent of elapsed time.',
    sourceDigests: ['c'.repeat(64)],
    tags: ['memory', 'design'],
  });
  assert.equal(result.persisted, true);
  const article = await readFile(path.join(root, 'knowledge', 'concepts', 'stable-deduplication.md'), 'utf8');
  const index = await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8');
  assert.match(article, /Stable event identifiers/);
  assert.match(index, /concepts\/stable-deduplication\.md/);
});

test('processed-daily ledger uses strict exact pairs and deterministic bootstrap serialization', async () => {
  const root = await temporaryVault();
  const first = { eventId: 'event-bootstrap', sourceDigest: '1'.repeat(64) };
  const changedDigest = { eventId: 'event-bootstrap', sourceDigest: '2'.repeat(64) };
  await persistCompiledKnowledgeBatch(root, [], [first]);
  await persistCompiledKnowledgeBatch(root, [], [changedDigest]);
  const ledger = await readProcessedDailyLedger(root);
  assert.deepEqual(ledger.processed, [first, changedDigest]);
  assert.equal(serializeProcessedDailyLedger({
    $schema: 'firstbrain://processed-daily/v1',
    schemaVersion: 1,
    processed: [changedDigest, first],
  }), await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'));
  await assert.rejects(persistCompiledKnowledgeBatch(root, [], [first]), /already processed daily pair/i);
});

test('processed-daily bootstrap creates absent state once and refuses replacement', async () => {
  const root = await temporaryVault();
  await rm(path.join(root, 'memory', 'processed-daily.json'));
  const pair = { eventId: 'legacy-bootstrap', sourceDigest: '7'.repeat(64) };
  const result = await bootstrapProcessedDailyLedger(root, [pair]);
  assert.deepEqual(result, { path: path.join('memory', 'processed-daily.json'), processed: 1 });
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, [pair]);
  await assert.rejects(bootstrapProcessedDailyLedger(root, []), /already exists/i);
});

test('processed-daily bootstrap atomically preserves a racing external ledger', async () => {
  const root = await temporaryVault();
  const target = path.join(root, 'memory', 'processed-daily.json');
  await rm(target);
  const external = '{"external":true}\n';
  await assert.rejects(bootstrapProcessedDailyLedger(root, [{
    eventId: 'legacy-race', sourceDigest: '8'.repeat(64),
  }], {
    transaction: {
      async beforePromotion(number) {
        if (number === 1) await writeFile(target, external);
      },
    },
  }), /expected-absence precondition changed/i);
  assert.equal(await readFile(target, 'utf8'), external);
});

test('validated no-content compilation advances only its supplied ledger batch', async () => {
  const root = await temporaryVault();
  const supplied = [
    { eventId: 'no-content-a', sourceDigest: '3'.repeat(64) },
    { eventId: 'no-content-b', sourceDigest: '4'.repeat(64) },
  ];
  const result = await persistCompiledKnowledgeBatch(root, [], supplied);
  assert.equal(result.processed, 2);
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, supplied);
  assert.deepEqual(result.paths, [path.join('memory', 'processed-daily.json')]);
});

test('failed compiled batches advance no ledger entry and rollback knowledge with the ledger', async () => {
  const root = await temporaryVault();
  const pair = { eventId: 'rollback-batch', sourceDigest: '5'.repeat(64) };
  await assert.rejects(persistCompiledKnowledgeBatch(root, [{
    type: 'upsert-knowledge',
    article: { slug: 'rollback-batch', title: 'Rollback batch', body: 'Transactional body.', sourceDigests: [pair.sourceDigest], tags: [] },
  }], [pair], {
    allowedSourceDigests: new Set([pair.sourceDigest]),
    existingContext: new Map(),
    retirementContext: new Map(),
    transaction: { faultAfterPromotion: 2 },
  }), /SIMULATED_PROCESS_TERMINATION/u);
  await recoverTransactions(root);
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, []);
  await assert.rejects(access(path.join(root, 'knowledge', 'concepts', 'rollback-batch.md')), /ENOENT/u);
  assert.doesNotMatch(await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8'), /rollback-batch/u);
});

test('compiled knowledge refuses to overwrite a user-authored concept', async () => {
  const root = await temporaryVault();
  const target = path.join(root, 'knowledge', 'concepts', 'user-owned.md');
  await writeFile(target, '# User-owned concept\n');
  await assert.rejects(
    persistCompiledKnowledge(root, {
      slug: 'user-owned',
      title: 'Generated replacement',
      body: 'This must not replace user-authored knowledge.',
      sourceDigests: ['d'.repeat(64)],
      tags: ['safety'],
    }),
    /refusing to overwrite a non-compiled knowledge file/i,
  );
  assert.equal(await readFile(target, 'utf8'), '# User-owned concept\n');
});

test('knowledge operation validation is strict and retirement accepts only safe slugs', () => {
  assert.deepEqual(validateKnowledgeOperation({ type: 'retire-knowledge', slug: 'retired-concept' }), {
    type: 'retire-knowledge', slug: 'retired-concept',
  });
  for (const operation of [
    { type: 'retire-knowledge', slug: '../outside' },
    { type: 'retire-knowledge', slug: 'nested/concept' },
    { type: 'retire-knowledge', slug: 'C:\\outside' },
    { type: 'retire-knowledge', slug: 'con' },
    { type: 'retire-knowledge', slug: 'safe', sourceDigests: ['a'.repeat(64)] },
  ]) assert.throws(() => validateKnowledgeOperation(operation), /format|reserved|unexpected/i);
});

test('compiled knowledge retirement removes only the exact owned concept and canonical index link', async () => {
  const root = await temporaryVault();
  await persistCompiledKnowledge(root, {
    slug: 'retired-concept', title: 'Retired concept', body: 'Owned compiled content.', sourceDigests: ['1'.repeat(64)], tags: [],
  });
  const userPath = path.join(root, 'knowledge', 'concepts', 'user-note.md');
  await writeFile(userPath, '# User note\n');
  const retirementContext = await compiledRetirementContext(root, 'retired-concept');
  const result = await persistCompiledKnowledgeOperations(root, [
    { type: 'retire-knowledge', slug: 'retired-concept' },
  ], { retirementContext });
  await assert.rejects(access(path.join(root, 'knowledge', 'concepts', 'retired-concept.md')), /ENOENT/u);
  assert.equal(await readFile(userPath, 'utf8'), '# User note\n');
  assert.doesNotMatch(await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8'), /retired-concept/u);
  assert.deepEqual(result.retiredPaths, [path.join('knowledge', 'concepts', 'retired-concept.md')]);
  assert.equal(result.paths.includes(path.join('knowledge', 'index.md')), true);
});

test('compiled knowledge retirement fails closed for absent context, stale bytes, user files, and index ambiguity', async (context) => {
  await context.test('absent context', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'excluded', title: 'Excluded', body: 'Compiled.', sourceDigests: ['2'.repeat(64)], tags: [] });
    await assert.rejects(
      persistCompiledKnowledgeOperations(root, [{ type: 'retire-knowledge', slug: 'excluded' }], { retirementContext: new Map() }),
      /not supplied in compiled context/i,
    );
    assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'excluded.md'), 'utf8'), /type: compiled-knowledge/u);
  });
  await context.test('stale bytes', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'stale', title: 'Stale', body: 'Compiled.', sourceDigests: ['3'.repeat(64)], tags: [] });
    const retirementContext = await compiledRetirementContext(root, 'stale');
    const target = path.join(root, 'knowledge', 'concepts', 'stale.md');
    await writeFile(target, `${await readFile(target, 'utf8')}changed\n`);
    await assert.rejects(
      persistCompiledKnowledgeOperations(root, [{ type: 'retire-knowledge', slug: 'stale' }], { retirementContext }),
      /precondition changed/i,
    );
    assert.match(await readFile(target, 'utf8'), /changed/u);
  });
  await context.test('user-authored target', async () => {
    const root = await temporaryVault();
    const target = path.join(root, 'knowledge', 'concepts', 'user-owned.md');
    const content = '# User-owned\n';
    await writeFile(target, content);
    const retirementContext = new Map([['user-owned', { contentSha256: createHash('sha256').update(content).digest('hex') }]]);
    await assert.rejects(
      persistCompiledKnowledgeOperations(root, [{ type: 'retire-knowledge', slug: 'user-owned' }], { retirementContext }),
      /frontmatter|ownership/i,
    );
    assert.equal(await readFile(target, 'utf8'), content);
  });
  await context.test('ambiguous index', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'ambiguous', title: 'Ambiguous', body: 'Compiled.', sourceDigests: ['4'.repeat(64)], tags: [] });
    const retirementContext = await compiledRetirementContext(root, 'ambiguous');
    const indexPath = path.join(root, 'knowledge', 'index.md');
    const before = `${await readFile(indexPath, 'utf8')}- [Duplicate](concepts/ambiguous.md)\n`;
    await writeFile(indexPath, before);
    await assert.rejects(
      persistCompiledKnowledgeOperations(root, [{ type: 'retire-knowledge', slug: 'ambiguous' }], { retirementContext }),
      /ambiguous or noncanonical/i,
    );
    assert.equal(await readFile(indexPath, 'utf8'), before);
    assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'ambiguous.md'), 'utf8'), /Compiled/u);
  });
  await context.test('noncanonical index', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'noncanonical', title: 'Noncanonical', body: 'Compiled.', sourceDigests: ['8'.repeat(64)], tags: [] });
    const retirementContext = await compiledRetirementContext(root, 'noncanonical');
    const indexPath = path.join(root, 'knowledge', 'index.md');
    const before = (await readFile(indexPath, 'utf8')).replace(
      '- [Noncanonical](concepts/noncanonical.md)', '- [Edited title](concepts/noncanonical.md) ',
    );
    await writeFile(indexPath, before);
    await assert.rejects(
      persistCompiledKnowledgeOperations(root, [{ type: 'retire-knowledge', slug: 'noncanonical' }], { retirementContext }),
      /ambiguous or noncanonical/i,
    );
    assert.equal(await readFile(indexPath, 'utf8'), before);
  });
});

test('mixed compiled operations reject duplicate slugs before mutation', async () => {
  const root = await temporaryVault();
  await persistCompiledKnowledge(root, { slug: 'same', title: 'Same', body: 'Original.', sourceDigests: ['5'.repeat(64)], tags: [] });
  const before = await readFile(path.join(root, 'knowledge', 'concepts', 'same.md'));
  const retirementContext = await compiledRetirementContext(root, 'same');
  await assert.rejects(persistCompiledKnowledgeOperations(root, [
    { type: 'retire-knowledge', slug: 'same' },
    { type: 'upsert-knowledge', article: { slug: 'same', title: 'Same', body: 'Replacement.', sourceDigests: ['6'.repeat(64)], tags: [] } },
  ], { retirementContext, allowedSourceDigests: new Set(['6'.repeat(64)]) }), /duplicate compiled knowledge slug/i);
  assert.deepEqual(await readFile(path.join(root, 'knowledge', 'concepts', 'same.md')), before);
});

test('mixed compiled operations are atomic and one invalid retirement prevents every mutation', async () => {
  const root = await temporaryVault();
  await persistCompiledKnowledge(root, { slug: 'old', title: 'Old', body: 'Old compiled content.', sourceDigests: ['9'.repeat(64)], tags: [] });
  const retirementContext = await compiledRetirementContext(root, 'old');
  const operations = [
    { type: 'upsert-knowledge', article: { slug: 'new', title: 'New', body: 'New compiled content.', sourceDigests: ['a'.repeat(64)], tags: [] } },
    { type: 'retire-knowledge', slug: 'old' },
  ];
  const result = await persistCompiledKnowledgeOperations(root, operations, {
    allowedSourceDigests: new Set(['a'.repeat(64)]), retirementContext,
  });
  assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'new.md'), 'utf8'), /New compiled content/u);
  await assert.rejects(access(path.join(root, 'knowledge', 'concepts', 'old.md')), /ENOENT/u);
  const index = await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8');
  assert.match(index, /concepts\/new\.md/u);
  assert.doesNotMatch(index, /concepts\/old\.md/u);
  assert.deepEqual(result.upsertedPaths, [path.join('knowledge', 'concepts', 'new.md')]);
  assert.deepEqual(result.retiredPaths, [path.join('knowledge', 'concepts', 'old.md')]);

  const secondRoot = await temporaryVault();
  const beforeIndex = await readFile(path.join(secondRoot, 'knowledge', 'index.md'));
  await assert.rejects(persistCompiledKnowledgeOperations(secondRoot, [
    { type: 'upsert-knowledge', article: { slug: 'must-not-write', title: 'Must not write', body: 'No partial plan.', sourceDigests: ['b'.repeat(64)], tags: [] } },
    { type: 'retire-knowledge', slug: 'fabricated' },
  ], { allowedSourceDigests: new Set(['b'.repeat(64)]), retirementContext: new Map() }), /not supplied in compiled context/i);
  await assert.rejects(access(path.join(secondRoot, 'knowledge', 'concepts', 'must-not-write.md')), /ENOENT/u);
  assert.deepEqual(await readFile(path.join(secondRoot, 'knowledge', 'index.md')), beforeIndex);
});

test('compiled title identity is unique across catalog and complete operation plans', async (context) => {
  await context.test('two new slugs cannot propose one normalized title', async () => {
    const root = await temporaryVault();
    const digestValue = '1'.repeat(64);
    await assert.rejects(persistCompiledKnowledgeBatch(root, [
      { type: 'upsert-knowledge', article: { slug: 'title-one', title: 'Shared title', body: 'One.', sourceDigests: [digestValue], tags: [] } },
      { type: 'upsert-knowledge', article: { slug: 'title-two', title: '  shared   TITLE ', body: 'Two.', sourceDigests: [digestValue], tags: [] } },
    ], [{ eventId: 'duplicate-title-plan', sourceDigest: digestValue }], {
      allowedSourceDigests: new Set([digestValue]), existingContext: new Map(), retirementContext: new Map(),
    }), /titles are not unique/i);
    await assert.rejects(access(path.join(root, 'knowledge', 'concepts', 'title-one.md')), /ENOENT/u);
    assert.deepEqual((await readProcessedDailyLedger(root)).processed, []);
  });

  await context.test('existing slug cannot rename to another catalog title', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'alpha-title', title: 'Alpha title', body: 'Alpha.', sourceDigests: ['2'.repeat(64)], tags: [] });
    await persistCompiledKnowledge(root, { slug: 'beta-title', title: 'Beta title', body: 'Beta.', sourceDigests: ['3'.repeat(64)], tags: [] });
    const contexts = new Map([
      ...(await compiledRetirementContext(root, 'alpha-title')),
      ...(await compiledRetirementContext(root, 'beta-title')),
    ]);
    await assert.rejects(persistCompiledKnowledgeBatch(root, [{
      type: 'upsert-knowledge', article: { slug: 'alpha-title', title: ' beta   TITLE ', body: 'Conflict.', sourceDigests: ['4'.repeat(64)], tags: [] },
    }], [{ eventId: 'rename-conflict', sourceDigest: '4'.repeat(64) }], {
      allowedSourceDigests: new Set(['4'.repeat(64)]), existingContext: contexts, retirementContext: contexts,
    }), /conflicts with existing catalog identity/i);
  });

  await context.test('valid same-slug title change replaces exactly one canonical index link', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'rename-valid', title: 'Old canonical title', body: 'Original.', sourceDigests: ['5'.repeat(64)], tags: [] });
    let existingContext = await compiledRetirementContext(root, 'rename-valid');
    await persistCompiledKnowledgeBatch(root, [{
      type: 'upsert-knowledge', article: { slug: 'rename-valid', title: 'New canonical title', body: 'Renamed.', sourceDigests: ['6'.repeat(64)], tags: [] },
    }], [{ eventId: 'rename-valid-update', sourceDigest: '6'.repeat(64) }], {
      allowedSourceDigests: new Set(['6'.repeat(64)]), existingContext, retirementContext: existingContext,
    });
    const index = await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8');
    assert.doesNotMatch(index, /Old canonical title/u);
    assert.equal((index.match(/- \[New canonical title\]\(concepts\/rename-valid\.md\)/gu) ?? []).length, 1);

    existingContext = await compiledRetirementContext(root, 'rename-valid');
    await persistCompiledKnowledgeBatch(root, [{ type: 'retire-knowledge', slug: 'rename-valid' }], [
      { eventId: 'rename-valid-retirement', sourceDigest: '7'.repeat(64) },
    ], { existingContext, retirementContext: existingContext, allowedSourceDigests: new Set(['7'.repeat(64)]) });
    await assert.rejects(access(path.join(root, 'knowledge', 'concepts', 'rename-valid.md')), /ENOENT/u);
    assert.doesNotMatch(await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8'), /rename-valid/u);
  });

  await context.test('title change fails when the old canonical index link is not exact', async () => {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, { slug: 'rename-ambiguous', title: 'Original title', body: 'Original.', sourceDigests: ['8'.repeat(64)], tags: [] });
    const indexPath = path.join(root, 'knowledge', 'index.md');
    await writeFile(indexPath, (await readFile(indexPath, 'utf8')).replace('Original title', 'Edited link title'));
    const existingContext = await compiledRetirementContext(root, 'rename-ambiguous');
    await assert.rejects(persistCompiledKnowledgeBatch(root, [{
      type: 'upsert-knowledge', article: { slug: 'rename-ambiguous', title: 'Replacement title', body: 'Replacement.', sourceDigests: ['9'.repeat(64)], tags: [] },
    }], [{ eventId: 'rename-ambiguous-update', sourceDigest: '9'.repeat(64) }], {
      allowedSourceDigests: new Set(['9'.repeat(64)]), existingContext, retirementContext: existingContext,
    }), /exactly one canonical old index link/i);
  });
});

test('transaction API rejects duplicate destinations before promotion', async () => {
  const root = await temporaryVault();
  await assert.rejects(
    transactionalWriteFiles(root, [
      { path: 'knowledge/concepts/duplicate.md', content: 'one' },
      { path: 'knowledge/concepts/duplicate.md', content: 'two' },
    ]),
    /duplicate transaction destination/i,
  );
});

test('transaction delete changes require an exact hash and reject mixed write/delete shapes', async () => {
  const root = await temporaryVault();
  const relative = 'knowledge/concepts/delete-contract.md';
  const target = path.join(root, 'knowledge', 'concepts', 'delete-contract.md');
  await writeFile(target, 'delete contract\n');
  await assert.rejects(
    transactionalWriteFiles(root, [{ path: relative, delete: true, expectedSha256: '0'.repeat(64) }]),
    /precondition failed/i,
  );
  assert.equal(await readFile(target, 'utf8'), 'delete contract\n');
  await assert.rejects(
    transactionalWriteFiles(root, [{ path: relative, delete: true, expectedSha256: createHash('sha256').update('delete contract\n').digest('hex'), content: 'forbidden' }]),
    /unexpected fields/i,
  );
  assert.equal(await readFile(target, 'utf8'), 'delete contract\n');
});

test('new compiled concepts use atomic expected-absence and preserve a racing external file', async () => {
  const root = await temporaryVault();
  const target = path.join(root, 'knowledge', 'concepts', 'absence-race.md');
  const external = '# External racing file\n';
  const beforeIndex = await readFile(path.join(root, 'knowledge', 'index.md'));
  await assert.rejects(persistCompiledKnowledgeBatch(root, [{
    type: 'upsert-knowledge',
    article: { slug: 'absence-race', title: 'Absence race', body: 'Generated body.', sourceDigests: ['a'.repeat(64)], tags: [] },
  }], [{ eventId: 'absence-race-event', sourceDigest: 'a'.repeat(64) }], {
    allowedSourceDigests: new Set(['a'.repeat(64)]), existingContext: new Map(), retirementContext: new Map(),
    transaction: {
      async beforePromotion(number) {
        if (number === 1) await writeFile(target, external);
      },
    },
  }), /expected-absence precondition changed/i);
  assert.equal(await readFile(target, 'utf8'), external);
  assert.deepEqual(await readFile(path.join(root, 'knowledge', 'index.md')), beforeIndex);
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, []);
});

test('exported knowledge persistence atomically preserves a racing external file', async () => {
  const root = await temporaryVault();
  const target = path.join(root, 'knowledge', 'concepts', 'exported-race.md');
  const external = '# External exported race\n';
  const beforeIndex = await readFile(path.join(root, 'knowledge', 'index.md'));
  await assert.rejects(persistCompiledKnowledge(root, {
    slug: 'exported-race', title: 'Exported race', body: 'Generated body.', sourceDigests: ['e'.repeat(64)], tags: [],
  }, {
    transaction: {
      async beforePromotion(number) {
        if (number === 1) await writeFile(target, external);
      },
    },
  }), /expected-absence precondition changed/i);
  assert.equal(await readFile(target, 'utf8'), external);
  assert.deepEqual(await readFile(path.join(root, 'knowledge', 'index.md')), beforeIndex);
});

test('summary event IDs use the same lowercase identity contract as the processed ledger', () => {
  assert.throws(() => validateSummary(summary({ eventId: 'Mixed-Event' })), /invalid format/i);
});

test('Node locks reclaim dead owners but never live or PID-reused owners', async () => {
  const root = await temporaryVault();
  const live = await acquireFileLock(root, 'live-owner', { staleMs: 0 });
  await assert.rejects(acquireFileLock(root, 'live-owner', { timeoutMs: 20, retryMs: 5, staleMs: 0 }), /timed out/i);
  await live.release();

  const heartbeat = await acquireFileLock(root, 'immutable-heartbeat', { staleMs: 0, heartbeatMs: 5, leaseMs: 15 });
  const heartbeatOwnerPath = path.join(heartbeat.lockPath, 'owner.json');
  const ownerBeforeHeartbeat = await readFile(heartbeatOwnerPath, 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(await readFile(heartbeatOwnerPath, 'utf8'), ownerBeforeHeartbeat, 'heartbeat mutated immutable ownership');
  await heartbeat.release();

  const unreadable = await acquireFileLock(root, 'unreadable-live-owner', { staleMs: 0, heartbeatMs: 10_000, leaseMs: 30_000 });
  const unreadableOwnerPath = path.join(unreadable.lockPath, 'owner.json');
  const validUnreadableOwner = await readFile(unreadableOwnerPath, 'utf8');
  await writeFile(unreadableOwnerPath, '{"schemaVersion":');
  await assert.rejects(
    acquireFileLock(root, 'unreadable-live-owner', { timeoutMs: 20, retryMs: 5, staleMs: 0 }),
    /timed out/i,
    'temporarily unreadable live ownership was reclaimed',
  );
  await writeFile(unreadableOwnerPath, validUnreadableOwner);
  await unreadable.release();

  const lockRoot = path.join(root, '.brain', 'runtime', 'state', 'locks');
  const key = 'dead-owner';
  const lockPath = path.join(lockRoot, `${createHash('sha256').update(key).digest('hex')}.lock`);
  await mkdir(lockPath, { recursive: true });
  await writeFile(path.join(lockPath, 'owner.json'), `${JSON.stringify({
    schemaVersion: 1, key, pid: 2_147_483_647, nonce: 'a'.repeat(32),
    processStartedAt: '2000-01-01T00:00:00.000Z', acquiredAt: '2000-01-01T00:00:00.000Z',
    leaseUpdatedAt: '2000-01-01T00:00:00.000Z', leaseMs: 1,
  })}\n`);
  const reclaimed = await acquireFileLock(root, key, { timeoutMs: 100, retryMs: 5, staleMs: 0 });
  await reclaimed.release();

  const reusedKey = 'pid-reuse-safe';
  const reusedPath = path.join(lockRoot, `${createHash('sha256').update(reusedKey).digest('hex')}.lock`);
  await mkdir(reusedPath, { recursive: true });
  await writeFile(path.join(reusedPath, 'owner.json'), `${JSON.stringify({
    schemaVersion: 1, key: reusedKey, pid: process.pid, nonce: 'b'.repeat(32),
    processStartedAt: '1999-01-01T00:00:00.000Z', acquiredAt: '1999-01-01T00:00:00.000Z',
    leaseUpdatedAt: '1999-01-01T00:00:00.000Z', leaseMs: 1,
  })}\n`);
  await assert.rejects(acquireFileLock(root, reusedKey, { timeoutMs: 20, retryMs: 5, staleMs: 0 }), /timed out/i);
});

test('transaction coordinator refuses cross-process recovery and finalized evidence is removed immediately', async () => {
  const root = await temporaryVault();
  await transactionalWriteFiles(root, [{ path: 'memory/recent-sessions.md', content: '# Completed\n' }]);
  const transactionRoot = path.join(root, '.brain', 'runtime', 'state', 'transactions');
  const entries = await (async () => {
    try { return await readdir(transactionRoot); }
    catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  })();
  assert.deepEqual(entries, []);
  const runtimeUrl = new URL('../../release/payload/.brain/runtime/index.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    const runtime = await import(process.env.FIRSTBRAIN_RUNTIME_URL);
    await runtime.acquireFileLock(process.env.FIRSTBRAIN_LOCK_ROOT, 'runtime-transaction-coordinator', { staleMs: 0 });
    process.stdout.write('READY\\n');
    setInterval(() => {}, 1_000);
  `], {
    env: { ...process.env, FIRSTBRAIN_RUNTIME_URL: runtimeUrl, FIRSTBRAIN_LOCK_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('Child lock owner did not become ready.')), 5_000);
      child.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (output.includes('READY')) { clearTimeout(timeout); resolve(); }
      });
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
      child.once('exit', (code) => { if (!output.includes('READY')) { clearTimeout(timeout); reject(new Error(`Child lock owner exited ${code}.`)); } });
    });
    await assert.rejects(recoverTransactions(root, { lock: { timeoutMs: 30, retryMs: 5, staleMs: 0 } }), /timed out/i);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  const reclaimed = await acquireFileLock(root, 'runtime-transaction-coordinator', { timeoutMs: 500, retryMs: 5, staleMs: 0 });
  await reclaimed.release();
});

test('write-ahead recovery rolls back a process-like failure after every memory promotion', async () => {
  for (let fault = 1; fault <= 4; fault += 1) {
    const root = await temporaryVault();
    await writeFile(path.join(root, 'memory', 'recent-sessions.md'), '# Recent Sessions\n\nOriginal\n');
    await writeFile(path.join(root, 'memory', 'threads.md'), '# Threads\n\nOriginal\n');
    const statePath = path.join(root, '.brain', 'runtime', 'state', 'memory-dedup.json');
    await writeFile(statePath, '{"schemaVersion":1,"eventIds":{},"sourceDigests":{}}\n');
    const before = {
      recent: await readFile(path.join(root, 'memory', 'recent-sessions.md')),
      threads: await readFile(path.join(root, 'memory', 'threads.md')),
      state: await readFile(statePath),
    };
    await assert.rejects(
      persistValidatedSummary(root, summary({ eventId: `fault-${fault}`, sourceDigest: String(fault).repeat(64) }), { transaction: { faultAfterPromotion: fault } }),
      /SIMULATED_PROCESS_TERMINATION/u,
    );
    const recovered = await recoverTransactions(root);
    assert.equal(recovered.recovered, 1);
    assert.deepEqual(await readFile(path.join(root, 'memory', 'recent-sessions.md')), before.recent);
    assert.deepEqual(await readFile(path.join(root, 'memory', 'threads.md')), before.threads);
    assert.deepEqual(await readFile(statePath), before.state);
    await assert.rejects(access(path.join(root, 'memory', 'daily', '2026-08-27.md')), /ENOENT/u);
  }
});

test('write-ahead recovery rolls back every interrupted knowledge promotion byte-identically', async () => {
  for (let fault = 1; fault <= 2; fault += 1) {
    const root = await temporaryVault();
    const indexPath = path.join(root, 'knowledge', 'index.md');
    const before = await readFile(indexPath);
    await assert.rejects(
      persistCompiledKnowledge(root, {
        slug: `fault-${fault}`,
        title: `Fault ${fault}`,
        body: 'Recoverable compiled body.',
        sourceDigests: ['e'.repeat(64)],
        tags: ['recovery'],
      }, { transaction: { faultAfterPromotion: fault } }),
      /SIMULATED_PROCESS_TERMINATION/u,
    );
    await recoverTransactions(root);
    assert.deepEqual(await readFile(indexPath), before);
    await assert.rejects(access(path.join(root, 'knowledge', 'concepts', `fault-${fault}.md`)), /ENOENT/u);
  }
});

test('every compiled-batch promotion point recovers ledger and knowledge byte-identically', async (context) => {
  const scenarios = [
    { name: 'ledger-only', promotions: 1 },
    { name: 'new-upsert-index-ledger', promotions: 3 },
    { name: 'existing-update-ledger', promotions: 2 },
    { name: 'retirement-index-ledger', promotions: 3 },
  ];
  for (const scenario of scenarios) {
    await context.test(scenario.name, async () => {
      for (let fault = 1; fault <= scenario.promotions; fault += 1) {
        const root = await temporaryVault();
        const indexPath = path.join(root, 'knowledge', 'index.md');
        const ledgerPath = path.join(root, 'memory', 'processed-daily.json');
        let operations = [];
        let existingContext = new Map();
        let conceptPath;
        if (scenario.name === 'new-upsert-index-ledger') {
          conceptPath = path.join(root, 'knowledge', 'concepts', 'fault-new.md');
          operations = [{ type: 'upsert-knowledge', article: {
            slug: 'fault-new', title: 'Fault new', body: 'New body.', sourceDigests: ['a'.repeat(64)], tags: [],
          } }];
        } else if (scenario.name === 'existing-update-ledger') {
          await persistCompiledKnowledge(root, { slug: 'fault-update', title: 'Fault update', body: 'Original.', sourceDigests: ['b'.repeat(64)], tags: [] });
          conceptPath = path.join(root, 'knowledge', 'concepts', 'fault-update.md');
          existingContext = await compiledRetirementContext(root, 'fault-update');
          operations = [{ type: 'upsert-knowledge', article: {
            slug: 'fault-update', title: 'Fault update', body: 'Updated.', sourceDigests: ['c'.repeat(64)], tags: [],
          } }];
        } else if (scenario.name === 'retirement-index-ledger') {
          await persistCompiledKnowledge(root, { slug: 'fault-retire', title: 'Fault retire', body: 'Original.', sourceDigests: ['d'.repeat(64)], tags: [] });
          conceptPath = path.join(root, 'knowledge', 'concepts', 'fault-retire.md');
          existingContext = await compiledRetirementContext(root, 'fault-retire');
          operations = [{ type: 'retire-knowledge', slug: 'fault-retire' }];
        }
        const before = {
          index: await readFile(indexPath),
          ledger: await readFile(ledgerPath),
          concept: conceptPath && await access(conceptPath).then(() => readFile(conceptPath)).catch(() => undefined),
        };
        const sourceDigest = scenario.name === 'existing-update-ledger' ? 'c'.repeat(64)
          : scenario.name === 'retirement-index-ledger' ? 'e'.repeat(64) : 'a'.repeat(64);
        await assert.rejects(persistCompiledKnowledgeBatch(root, operations, [{
          eventId: `${scenario.name}-${fault}`, sourceDigest,
        }], {
          allowedSourceDigests: new Set([sourceDigest]), existingContext, retirementContext: existingContext,
          transaction: { faultAfterPromotion: fault },
        }), /SIMULATED_PROCESS_TERMINATION/u);
        await recoverTransactions(root);
        assert.deepEqual(await readFile(indexPath), before.index);
        assert.deepEqual(await readFile(ledgerPath), before.ledger);
        if (before.concept) assert.deepEqual(await readFile(conceptPath), before.concept);
        else if (conceptPath) await assert.rejects(access(conceptPath), /ENOENT/u);
      }
    });
  }
});

test('knowledge upsert preserves all hash-bound historical provenance and unions current allowlisted digests', async () => {
  const root = await temporaryVault();
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const c = 'c'.repeat(64);
  await persistCompiledKnowledge(root, { slug: 'provenance', title: 'Provenance', body: 'Original.', sourceDigests: [a, b], tags: [] });
  await persistCompiledKnowledgeOperations(root, [
    { type: 'upsert-knowledge', article: { slug: 'provenance', title: 'Provenance', body: 'Updated.', sourceDigests: [c], tags: [] } },
  ], { allowedSourceDigests: new Set([a, c]) });
  const article = await readFile(path.join(root, 'knowledge', 'concepts', 'provenance.md'), 'utf8');
  assert.match(article, new RegExp(a));
  assert.match(article, new RegExp(c));
  assert.match(article, new RegExp(b));
});

test('historical provenance union fails closed at the source-digest schema bound', async () => {
  const root = await temporaryVault();
  const prior = Array.from({ length: 500 }, (_, index) => index.toString(16).padStart(64, '0'));
  await persistCompiledKnowledge(root, { slug: 'bounded-provenance', title: 'Bounded provenance', body: 'Original.', sourceDigests: prior, tags: [] });
  const target = path.join(root, 'knowledge', 'concepts', 'bounded-provenance.md');
  const before = await readFile(target);
  const current = 'f'.repeat(64);
  const existingContext = await compiledRetirementContext(root, 'bounded-provenance');
  await assert.rejects(persistCompiledKnowledgeBatch(root, [{
    type: 'upsert-knowledge',
    article: { slug: 'bounded-provenance', title: 'Bounded provenance', body: 'Must not replace.', sourceDigests: [current], tags: [] },
  }], [{ eventId: 'bounded-provenance-update', sourceDigest: current }], {
    allowedSourceDigests: new Set([current]), existingContext, retirementContext: existingContext,
  }), /at most 500|sourceDigests/i);
  assert.deepEqual(await readFile(target), before);
  assert.deepEqual((await readProcessedDailyLedger(root)).processed, []);
});

test('write-ahead recovery restores retired knowledge and index after every promotion', async () => {
  for (let fault = 1; fault <= 2; fault += 1) {
    const root = await temporaryVault();
    await persistCompiledKnowledge(root, {
      slug: 'retirement-fault', title: 'Retirement fault', body: 'Recoverable retirement.', sourceDigests: ['7'.repeat(64)], tags: [],
    });
    const articlePath = path.join(root, 'knowledge', 'concepts', 'retirement-fault.md');
    const indexPath = path.join(root, 'knowledge', 'index.md');
    const beforeArticle = await readFile(articlePath);
    const beforeIndex = await readFile(indexPath);
    const retirementContext = await compiledRetirementContext(root, 'retirement-fault');
    await assert.rejects(
      persistCompiledKnowledgeOperations(root, [{ type: 'retire-knowledge', slug: 'retirement-fault' }], {
        retirementContext, transaction: { faultAfterPromotion: fault },
      }),
      /SIMULATED_PROCESS_TERMINATION/u,
    );
    await recoverTransactions(root);
    assert.deepEqual(await readFile(articlePath), beforeArticle);
    assert.deepEqual(await readFile(indexPath), beforeIndex);
  }
});

test('v1 configuration rejects changed path mappings and every fixed Git invariant', async () => {
  const config = JSON.parse(await readFile(path.join(path.resolve(import.meta.dirname, '..', '..'), 'release', 'payload', '.brain', 'config.json'), 'utf8'));
  assert.equal(assertAcceptedConfig(config), config);
  assert.throws(() => assertAcceptedConfig({ ...config, paths: { ...config.paths, memory: 'archive/memory' } }), /fixed portable folder names/i);
  for (const [name, value] of [
    ['localOnly', false], ['allowRemote', true], ['baselineCommitOnInstall', false],
    ['manualCommitsRequireExplicitRequest', false], ['automaticCheckpoint', false],
    ['maxAutomaticCheckpointsPerLocalDay', 2],
  ]) {
    assert.throws(() => assertAcceptedConfig({ ...config, git: { ...config.git, [name]: value } }), /Git|baseline|manual|automatic/i, name);
  }
});

test('runtime transactions reject symbolic-link or junction ancestors', async (context) => {
  const root = await temporaryVault();
  const actual = path.join(root, 'knowledge', 'actual');
  const linked = path.join(root, 'knowledge', 'linked');
  await mkdir(actual, { recursive: true });
  try {
    await symlink(actual, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error?.code === 'EPERM') { context.skip('Junction creation is not permitted on this host.'); return; }
    throw error;
  }
  await assert.rejects(
    transactionalWriteFiles(root, [{ path: 'knowledge/linked/unsafe.md', content: 'unsafe\n' }]),
    /reparse|symbolic link/i,
  );
});

test('automatic Git checkpoints commit at most once per local date and reject remotes', async () => {
  const root = await temporaryVault();
  await mkdir(path.join(root, 'projects'), { recursive: true });
  await writeFile(path.join(root, 'projects', 'user-note.md'), 'unrelated user work\n');
  await writeFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'generated summary\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const now = new Date(2026, 7, 27, 12, 0, 0);
  const first = await createCheckpoint(root, {
    mode: 'automatic',
    now,
    paths: ['memory/daily/2026-08-27.md'],
  });
  assert.equal(first.committed, true);
  const committed = execFileSync('git', ['show', '--pretty=', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.match(committed, /memory\/daily\/2026-08-27\.md/u);
  assert.doesNotMatch(committed, /user-note/u);
  await writeFile(path.join(root, 'memory', 'daily', '2026-08-28.md'), 'later generated summary\n');
  const second = await createCheckpoint(root, {
    mode: 'automatic',
    now: new Date(2026, 7, 27, 23, 0, 0),
    paths: ['memory/daily/2026-08-27.md', 'memory/daily/2026-08-28.md'],
  });
  assert.deepEqual({ committed: second.committed, reason: second.reason }, { committed: false, reason: 'daily-limit-dirty' });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/forbidden.git'], { cwd: root });
  await assert.rejects(
    createCheckpoint(root, { mode: 'manual', explicitlyRequested: true }),
    /remotes are forbidden/i,
  );
});

test('automatic checkpoint restart reconciliation is idempotent across commit and state crash windows', async (context) => {
  for (const faultName of ['faultAfterCommit', 'faultAfterStatePersistence']) {
    await context.test(faultName, async () => {
      const root = await temporaryVault();
      execFileSync('git', ['init', '-q'], { cwd: root });
      execFileSync('git', ['add', '--all'], { cwd: root });
      execFileSync('git', ['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@local.invalid', 'commit', '-q', '-m', 'baseline'], { cwd: root });
      const eventId = `restart-${faultName.toLowerCase()}`;
      const dailyPath = await persistCheckpointIdentity(root, eventId, 'b'.repeat(64));
      await writeFile(path.join(root, 'memory', 'processed-daily.json'), serializeProcessedDailyLedger({
        $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1,
        processed: [{ eventId, sourceDigest: 'b'.repeat(64) }],
      }));
      const options = {
        mode: 'automatic', now: new Date(2026, 8, 2, 12, 0, 0), paths: ['memory/processed-daily.json', dailyPath], [faultName]: true,
      };
      await assert.rejects(createCheckpoint(root, options), /SIMULATED_FAILURE_AFTER/u);
      assert.equal(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).match(/brain: automatic checkpoint 2026-09-02/gu)?.length, 1);
      const reconciled = await createCheckpoint(root, { ...options, [faultName]: false });
      assert.equal(reconciled.reason, 'already-finalized');
      assert.equal(reconciled.reconciled, true);
      const checkpointState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json'), 'utf8'));
      assert.equal(checkpointState.lastAutomaticCommitLocalDate, '2026-09-02');
    });
  }

  await context.test('dirty pending bytes never reconcile', async () => {
    const root = await temporaryVault();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '--all'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@local.invalid', 'commit', '-q', '-m', 'baseline'], { cwd: root });
    const ledger = { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [{ eventId: 'dirty-one', sourceDigest: 'c'.repeat(64) }] };
    const dailyPath = await persistCheckpointIdentity(root, 'dirty-one', 'c'.repeat(64));
    await writeFile(path.join(root, 'memory', 'processed-daily.json'), serializeProcessedDailyLedger(ledger));
    await assert.rejects(createCheckpoint(root, {
      mode: 'automatic', now: new Date(2026, 8, 3, 12, 0, 0), paths: ['memory/processed-daily.json', dailyPath], faultAfterCommit: true,
    }), /SIMULATED_FAILURE_AFTER/u);
    ledger.processed.push({ eventId: 'dirty-two', sourceDigest: 'd'.repeat(64) });
    await persistCheckpointIdentity(root, 'dirty-two', 'd'.repeat(64));
    await writeFile(path.join(root, 'memory', 'processed-daily.json'), serializeProcessedDailyLedger(ledger));
    const result = await createCheckpoint(root, {
      mode: 'automatic', now: new Date(2026, 8, 3, 12, 0, 0), paths: ['memory/processed-daily.json', dailyPath],
    });
    assert.equal(result.reason, 'daily-limit-dirty');
    await assert.rejects(access(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json')), /ENOENT/u);
  });

  await context.test('mismatched checkpoint state and commit evidence fails closed', async () => {
    const root = await temporaryVault();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '--all'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@local.invalid', 'commit', '-q', '-m', 'baseline'], { cwd: root });
    await writeFile(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json'), JSON.stringify({
      schemaVersion: 1, lastAutomaticCommitLocalDate: '2026-09-04', lastAutomaticCommit: '0'.repeat(40), recordedAt: new Date().toISOString(),
    }));
    await assert.rejects(createCheckpoint(root, {
      mode: 'automatic', now: new Date(2026, 8, 4, 12, 0, 0), paths: ['memory/processed-daily.json'],
    }), /state and commit evidence mismatch/i);
  });

  await context.test('checkpoint evidence from a divergent branch never reconciles', async () => {
    const root = await temporaryVault();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '--all'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@local.invalid', 'commit', '-q', '-m', 'baseline'], { cwd: root });
    const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const branchADaily = await persistCheckpointIdentity(root, 'branch-a-event', 'f'.repeat(64));
    await writeFile(path.join(root, 'memory', 'processed-daily.json'), serializeProcessedDailyLedger({
      $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1,
      processed: [{ eventId: 'branch-a-event', sourceDigest: 'f'.repeat(64) }],
    }));
    await assert.rejects(createCheckpoint(root, {
      mode: 'automatic', now: new Date(2026, 8, 5, 12, 0, 0), paths: ['memory/processed-daily.json', branchADaily], faultAfterStatePersistence: true,
    }), /SIMULATED_FAILURE_AFTER/u);
    execFileSync('git', ['checkout', '-q', '-b', 'divergent', baseline], { cwd: root });
    const branchBDaily = await persistCheckpointIdentity(root, 'branch-b-event', '1'.repeat(64));
    await writeFile(path.join(root, 'memory', 'processed-daily.json'), serializeProcessedDailyLedger({
      $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1,
      processed: [{ eventId: 'branch-b-event', sourceDigest: '1'.repeat(64) }],
    }));
    await assert.rejects(createCheckpoint(root, {
      mode: 'automatic', now: new Date(2026, 8, 5, 12, 0, 0), paths: ['memory/processed-daily.json', branchBDaily],
    }), /state and commit evidence mismatch/i);
  });
});

test('automatic checkpoint commits recent sessions and the retired last-session deletion and skips absent untracked paths', async () => {
  const root = await temporaryVault();
  await writeFile(path.join(root, 'memory', 'last-session.md'), '# Last Session\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '--all'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@local.invalid', 'commit', '-q', '-m', 'baseline'], { cwd: root });
  await rm(path.join(root, 'memory', 'last-session.md'));
  const dailyPath = await persistCheckpointIdentity(root, 'retire-event', '7'.repeat(64));
  const result = await createCheckpoint(root, {
    mode: 'automatic', now: new Date(2026, 9, 25, 12, 0, 0),
    paths: [dailyPath, 'memory/recent-sessions.md', 'memory/threads.md', 'memory/last-session.md', 'memory/never-existed.md'],
  });
  assert.equal(result.committed, true);
  const changed = execFileSync('git', ['show', '--pretty=', '--name-status', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim().split(/\r?\n/u).sort();
  assert.deepEqual(changed, [`A\t${dailyPath}`, 'A\tmemory/recent-sessions.md', 'A\tmemory/threads.md', 'D\tmemory/last-session.md']);
  assert.equal(execFileSync('git', ['status', '--porcelain=v1', '--', 'memory'], { cwd: root, encoding: 'utf8' }).trim(), '');
});

test('automatic Git checkpoint accepts only the exact portable processed-daily JSON ledger exception', async () => {
  const root = await temporaryVault();
  const ledgerPath = path.join(root, 'memory', 'processed-daily.json');
  const dailyPath = await persistCheckpointIdentity(root, 'checkpoint-ledger', '6'.repeat(64));
  await writeFile(ledgerPath, serializeProcessedDailyLedger({
    $schema: 'firstbrain://processed-daily/v1',
    schemaVersion: 1,
    processed: [{ eventId: 'checkpoint-ledger', sourceDigest: '6'.repeat(64) }],
  }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const result = await createCheckpoint(root, {
    mode: 'automatic', now: new Date(2026, 7, 30, 12, 0, 0), paths: ['memory/processed-daily.json', dailyPath],
  });
  assert.equal(result.committed, true);
  assert.match(execFileSync('git', ['show', '--pretty=', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' }), /memory\/processed-daily\.json/u);
  await writeFile(path.join(root, 'memory', 'other.json'), '{}\n');
  await assert.rejects(createCheckpoint(root, {
    mode: 'automatic', now: new Date(2026, 7, 31, 12, 0, 0), paths: ['memory/other.json'],
  }), /processed-daily ledger/u);
});

test('automatic Git checkpoint requires a strict unique lowercase processed-daily ledger and exact path casing', async (context) => {
  const run = async (mutate, paths = ['memory/daily/checkpoint.md']) => {
    const root = await temporaryVault();
    await writeFile(path.join(root, 'memory', 'daily', 'checkpoint.md'), '# Checkpoint\n');
    await mutate(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    try {
      await createCheckpoint(root, { mode: 'automatic', now: new Date(2026, 8, 1, 12, 0, 0), paths });
      assert.fail('automatic checkpoint unexpectedly accepted invalid ledger state');
    } catch (error) { return error; }
  };
  await context.test('missing', async () => {
    const error = await run((root) => rm(path.join(root, 'memory', 'processed-daily.json')));
    assert.match(error.message, /requires memory\/processed-daily\.json/i);
  });
  await context.test('malformed schema', async () => {
    const error = await run((root) => writeFile(path.join(root, 'memory', 'processed-daily.json'), '{"schemaVersion":1}\n'));
    assert.match(error.message, /schema is invalid/i);
  });
  await context.test('duplicate pair', async () => {
    const pair = { eventId: 'duplicate-event', sourceDigest: 'a'.repeat(64) };
    const error = await run((root) => writeFile(path.join(root, 'memory', 'processed-daily.json'), JSON.stringify({
      $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [pair, pair],
    })));
    assert.match(error.message, /schema is invalid/i);
  });
  await context.test('mixed-case ledger identity', async () => {
    const error = await run((root) => writeFile(path.join(root, 'memory', 'processed-daily.json'), JSON.stringify({
      $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1,
      processed: [{ eventId: 'Mixed-Event', sourceDigest: 'A'.repeat(64) }],
    })));
    assert.match(error.message, /schema is invalid/i);
  });
  await context.test('missing daily identity', async () => {
    const error = await run((root) => writeFile(path.join(root, 'memory', 'processed-daily.json'), JSON.stringify({
      $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1,
      processed: [{ eventId: 'orphan-event', sourceDigest: 'a'.repeat(64) }],
    })));
    assert.match(error.message, /missing validated daily identity/i);
  });
  await context.test('mixed-case path', async () => {
    const error = await run(async () => {}, ['memory/Processed-Daily.json']);
    assert.match(error.message, /processed-daily ledger|generated Markdown/i);
  });
});

test('automatic Git checkpoint records a retired compiled concept deletion', async () => {
  const root = await temporaryVault();
  execFileSync('git', ['init', '-q'], { cwd: root });
  await persistCompiledKnowledge(root, {
    slug: 'checkpoint-retirement', title: 'Checkpoint retirement', body: 'Tracked compiled content.', sourceDigests: ['c'.repeat(64)], tags: [],
  });
  execFileSync('git', ['add', '--', 'knowledge/index.md', 'knowledge/concepts/checkpoint-retirement.md'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '-m', 'fixture baseline'], { cwd: root });
  const retirementContext = await compiledRetirementContext(root, 'checkpoint-retirement');
  const retired = await persistCompiledKnowledgeOperations(root, [
    { type: 'retire-knowledge', slug: 'checkpoint-retirement' },
  ], { retirementContext });
  const checkpoint = await createCheckpoint(root, {
    mode: 'automatic', now: new Date(2026, 7, 29, 12, 0, 0), paths: retired.paths,
  });
  assert.equal(checkpoint.committed, true);
  const changed = execFileSync('git', ['show', '--pretty=', '--name-status', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.match(changed, /D\s+knowledge\/concepts\/checkpoint-retirement\.md/u);
  assert.match(changed, /M\s+knowledge\/index\.md/u);
});

test('automatic Git checkpoint rejects credential-shaped or transcript-shaped generated Markdown', async () => {
  for (const [name, content] of [
    ['secret.md', 'api_key=abcdefghijklmnopqrstuvwxyz123456\n'],
    ['dialogue.md', 'User: first turn\nAssistant: second turn\n'],
  ]) {
    const root = await temporaryVault();
    const relative = `memory/daily/${name}`;
    await writeFile(path.join(root, ...relative.split('/')), content);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await assert.rejects(createCheckpoint(root, { mode: 'automatic', paths: [relative], now: new Date(2026, 7, 27) }), /credential|transcript/i);
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' });
    assert.equal(staged.trim(), '');
    assert.equal(await readFile(path.join(root, ...relative.split('/')), 'utf8'), content);
  }
});

test('manual Git checkpoint stages all non-ignored synthetic files without candidate validation', async () => {
  const root = await temporaryVault();
  await mkdir(path.join(root, 'projects'), { recursive: true });
  await writeFile(path.join(root, 'projects', 'prior-staged.md'), 'Prior staged content.\n');
  const fixtures = new Map([
    ['projects/transcript.md', Buffer.from('- User: synthetic first 1. Assistant: synthetic second\n')],
    ['projects/placeholder.key', Buffer.from('synthetic dummy data\n')],
    ['projects/unknown.bin', Buffer.from([0xc3, 0x28, 0xff])],
    ['projects/forged.png', Buffer.from('Not PNG bytes\n')],
    ['projects/oversized.pdf', Buffer.alloc((25 * 1024 * 1024) + 1, 0x42)],
  ]);
  for (const [relative, bytes] of fixtures) await writeFile(path.join(root, ...relative.split('/')), bytes);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '--', 'projects/prior-staged.md'], { cwd: root });
  await writeFile(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json'), '{malformed automatic state');
  const result = await createCheckpoint(root, { mode: 'manual', explicitlyRequested: true });
  assert.equal(result.committed, true);
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
  for (const relative of fixtures.keys()) {
    assert.match(tracked, new RegExp(relative.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
    assert.deepEqual(await readFile(path.join(root, ...relative.split('/'))), fixtures.get(relative));
  }
  const second = await createCheckpoint(root, { mode: 'manual', explicitlyRequested: true });
  assert.deepEqual({ committed: second.committed, reason: second.reason }, { committed: false, reason: 'clean' });
});

test('manual Git checkpoint accepts binary documents at root-owned paths including workspace', async () => {
  const root = await temporaryVault();
  await mkdir(path.join(root, 'resources', 'documents'), { recursive: true });
  await mkdir(path.join(root, 'workspace', 'TrackedProject'), { recursive: true });
  const fixtures = new Map([
    ['resources/documents/sample.pdf', Buffer.from('%PDF-1.7\nfixture\n%%EOF\n')],
    ['resources/documents/sample.jpg', Buffer.from([0xff, 0xd8, 0xff, 0x00])],
    ['resources/documents/sample.jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x01])],
    ['resources/documents/sample.gif', Buffer.from('GIF89a')],
    ['resources/documents/sample.webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])],
    ['workspace/TrackedProject/sample.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ]);
  for (const [relative, bytes] of fixtures) await writeFile(path.join(root, ...relative.split('/')), bytes);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const checkpoint = await createCheckpoint(root, { mode: 'manual', explicitlyRequested: true });
  assert.equal(checkpoint.committed, true);
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
  for (const relative of fixtures.keys()) assert.match(tracked, new RegExp(relative.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
});

test('hybrid workspace keeps .git directory and file children independent while tracking non-Git children', async () => {
  const root = await temporaryVault();
  const directoryRepo = path.join(root, 'workspace', 'DirectoryRepo');
  const fileRepo = path.join(root, 'workspace', 'FileRepo');
  const trackedProject = path.join(root, 'workspace', 'TrackedProject');
  await mkdir(directoryRepo, { recursive: true });
  await mkdir(fileRepo, { recursive: true });
  await mkdir(trackedProject, { recursive: true });
  await writeFile(path.join(directoryRepo, 'independent.txt'), 'directory repository\n');
  await writeFile(path.join(fileRepo, 'independent.txt'), 'gitfile repository\n');
  await writeFile(path.join(fileRepo, '.git'), 'gitdir: C:/synthetic/not-resolved\n');
  await writeFile(path.join(trackedProject, 'owned.txt'), 'Brain-root-owned workspace source\n');
  execFileSync('git', ['init', '-q'], { cwd: directoryRepo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/child-allowed.git'], { cwd: directoryRepo });
  await writeWorkspaceIgnores(root, ['DirectoryRepo', 'FileRepo']);
  execFileSync('git', ['init', '-q'], { cwd: root });

  const checkpoint = await createCheckpoint(root, { mode: 'manual', explicitlyRequested: true });
  assert.equal(checkpoint.committed, true);
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
  assert.match(tracked, /workspace\/TrackedProject\/owned\.txt/u);
  assert.doesNotMatch(tracked, /workspace\/(?:DirectoryRepo|FileRepo)/u);
  for (const name of ['DirectoryRepo', 'FileRepo']) {
    execFileSync('git', ['check-ignore', '-q', '--no-index', '--', `workspace/${name}/`], { cwd: root });
  }
});

test('checkpoint rejects legacy workspace blanket ignores, stale ownership entries, and gitlinks', async () => {
  const legacyRoot = await temporaryVault();
  await mkdir(path.join(legacyRoot, 'workspace', 'Owned'), { recursive: true });
  await writeFile(path.join(legacyRoot, 'workspace', 'Owned', 'source.txt'), 'owned\n');
  await writeFile(path.join(legacyRoot, '.gitignore'), '/workspace/*\n!/workspace/README.md\n');
  execFileSync('git', ['init', '-q'], { cwd: legacyRoot });
  await assert.rejects(
    createCheckpoint(legacyRoot, { mode: 'manual', explicitlyRequested: true }),
    /legacy blanket workspace|workspace ownership/i,
  );

  // An entry whose directory still exists without .git is never dropped automatically: un-ignoring it
  // would expose that directory to Brain root Git, so the checkpoint fails and a human decides.
  const staleRoot = await temporaryVault();
  await mkdir(path.join(staleRoot, 'workspace', 'LostMarker'), { recursive: true });
  await writeFile(path.join(staleRoot, 'workspace', 'LostMarker', 'file.txt'), 'repo without .git\n');
  await writeWorkspaceIgnores(staleRoot, ['LostMarker']);
  const staleBefore = await readFile(path.join(staleRoot, '.gitignore'), 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: staleRoot });
  await assert.rejects(
    createCheckpoint(staleRoot, { mode: 'manual', explicitlyRequested: true }),
    /ignore entries are stale; not an independent repository .*\/workspace\/LostMarker\//i,
  );
  assert.equal(await readFile(path.join(staleRoot, '.gitignore'), 'utf8'), staleBefore);

  const gitlinkRoot = await temporaryVault();
  execFileSync('git', ['init', '-q'], { cwd: gitlinkRoot });
  await createCheckpoint(gitlinkRoot, { mode: 'manual', explicitlyRequested: true });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitlinkRoot, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${head},workspace/ForbiddenGitlink`], { cwd: gitlinkRoot });
  await assert.rejects(
    createCheckpoint(gitlinkRoot, { mode: 'manual', explicitlyRequested: true }),
    /mode-160000 gitlinks/i,
  );
});

test('checkpoint updates the workspace ownership block for added and removed repositories', async () => {
  const root = await temporaryVault();
  await mkdir(path.join(root, 'workspace', 'Owned'), { recursive: true });
  await writeFile(path.join(root, 'workspace', 'Owned', 'source.txt'), 'owned\n');
  await mkdir(path.join(root, 'workspace', 'Zeta Repo', '.git'), { recursive: true });
  await mkdir(path.join(root, 'workspace', 'Alpha', '.git'), { recursive: true });
  await writeFile(path.join(root, 'workspace', 'Alpha', 'inside.txt'), 'independent\n');
  // CRLF line endings and a UTF-8 BOM, plus an entry for a repository that was deleted.
  const lines = [
    '.brain/runtime/state/*',
    '# firstbrain:workspace-independent:start',
    '/workspace/Gone/',
    '# firstbrain:workspace-independent:end',
    '# trailing user rule',
    '',
  ];
  await writeFile(path.join(root, '.gitignore'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join('\r\n'), 'utf8')]));
  const plan = planWorkspaceIgnoreBlock(root);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.added, ['/workspace/Alpha/', '/workspace/Zeta\\ Repo/']);
  assert.deepEqual(plan.removed, ['/workspace/Gone/']);
  assert.deepEqual(plan.blocked, []);
  execFileSync('git', ['init', '-q'], { cwd: root });

  const checkpoint = await createCheckpoint(root, { mode: 'manual', explicitlyRequested: true });
  assert.equal(checkpoint.committed, true);
  const bytes = await readFile(path.join(root, '.gitignore'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(bytes.subarray(3).toString('utf8'), [
    '.brain/runtime/state/*',
    '# firstbrain:workspace-independent:start',
    '/workspace/Alpha/',
    '/workspace/Zeta\\ Repo/',
    '# firstbrain:workspace-independent:end',
    '# trailing user rule',
    '',
  ].join('\r\n'));
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
  assert.match(tracked, /workspace\/Owned\/source\.txt/u);
  assert.doesNotMatch(tracked, /workspace\/Alpha/u);
  assert.equal(planWorkspaceIgnoreBlock(root).changed, false);
  assert.equal(syncWorkspaceIgnoreBlock(root).changed, false);
});

test('workspace ownership block sync leaves a missing or legacy block alone', async () => {
  const missing = await temporaryVault();
  await mkdir(path.join(missing, 'workspace', 'Repo', '.git'), { recursive: true });
  await writeFile(path.join(missing, '.gitignore'), '.brain/runtime/state/*\n');
  assert.equal(syncWorkspaceIgnoreBlock(missing).changed, false);
  assert.equal(await readFile(path.join(missing, '.gitignore'), 'utf8'), '.brain/runtime/state/*\n');
  const legacy = await temporaryVault();
  await mkdir(path.join(legacy, 'workspace', 'Repo', '.git'), { recursive: true });
  const legacyText = '/workspace/*\n!/workspace/README.md\n# firstbrain:workspace-independent:start\n# firstbrain:workspace-independent:end\n';
  await writeFile(path.join(legacy, '.gitignore'), legacyText);
  assert.equal(syncWorkspaceIgnoreBlock(legacy).changed, false);
  assert.equal(await readFile(path.join(legacy, '.gitignore'), 'utf8'), legacyText);
});

test('manual Git checkpoint restores the exact prior index if commit fails after staging', async () => {
  const root = await temporaryVault();
  await mkdir(path.join(root, 'projects'), { recursive: true });
  await writeFile(path.join(root, 'projects', 'prior.md'), 'prior staged text\n');
  await writeFile(path.join(root, 'projects', 'unknown.bin'), Buffer.from([0xc3, 0x28, 0xff]));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '--', 'projects/prior.md'], { cwd: root });
  const reported = execFileSync('git', ['rev-parse', '--git-path', 'index'], { cwd: root, encoding: 'utf8' }).trim();
  const indexPath = path.isAbsolute(reported) ? reported : path.join(root, reported);
  const before = await readFile(indexPath);
  await assert.rejects(createCheckpoint(root, { mode: 'manual', explicitlyRequested: true, message: '' }), /empty commit message/i);
  assert.deepEqual(await readFile(indexPath), before);
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' }).trim(), 'projects/prior.md');
});

test('automatic checkpoint rejects binary Markdown and every workspace path', async () => {
  const binaryRoot = await temporaryVault();
  await writeFile(path.join(binaryRoot, 'memory', 'daily', 'binary.md'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]));
  execFileSync('git', ['init', '-q'], { cwd: binaryRoot });
  await assert.rejects(
    createCheckpoint(binaryRoot, { mode: 'automatic', paths: ['memory/daily/binary.md'] }),
    /binary|non-text/i,
  );

  const workspaceRoot = await temporaryVault();
  await mkdir(path.join(workspaceRoot, 'workspace', 'Owned'), { recursive: true });
  await writeFile(path.join(workspaceRoot, 'workspace', 'Owned', 'generated.md'), 'not automation-owned\n');
  execFileSync('git', ['init', '-q'], { cwd: workspaceRoot });
  await assert.rejects(
    createCheckpoint(workspaceRoot, { mode: 'automatic', paths: ['workspace/Owned/generated.md'] }),
    /portable data folder|memory|knowledge/i,
  );
});
