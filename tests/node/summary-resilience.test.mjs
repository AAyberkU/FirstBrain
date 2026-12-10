import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';

const {
  SUMMARY_LIMITS,
  SUMMARY_SYSTEM,
  assertSafePersistentText,
  fitSummaryToLimits,
  persistValidatedSummary,
  summaryResult,
  validateSummary,
} = runtime;

const VAULT = Object.freeze({ secretsMode: 'vault' });
const temporaryRoots = [];

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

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

function modelOutput(overrides = {}) {
  const { eventId, sourceDigest, date, ...fields } = summary(overrides);
  return { kind: 'summary', ...fields };
}

const METADATA = Object.freeze({ eventId: 'claude:test:1', sourceDigest: 'c'.repeat(64), date: '2026-08-27' });

async function temporaryVault() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-resilience-'));
  temporaryRoots.push(root);
  await mkdir(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  return root;
}

function rejectsAsTranscript(value) {
  try {
    assertSafePersistentText(value, 'sample', VAULT);
    return false;
  } catch (error) {
    return /transcript-shaped/u.test(error.message);
  }
}

test('speaker-label detection ignores role words used in ordinary prose', () => {
  const prose = [
    'Terminology preference from the user: say chapter. Orchestration preference from the user: quality first.',
    'Deferred taste fixes (user: fix later, not now). Open for the user: answer engine. Waiting for the user: approval.',
    'Plan A: TikTok 2 to 4. Plan B: TikTok 2 to 3. Option A: keep both.',
    'The summary model: haiku; the compile model: opus.',
    'Fallback for AI: Sonnet.\nPick the Design System: Tailwind.',
  ];
  for (const value of prose) assert.equal(rejectsAsTranscript(value), false, value);
  assert.equal(rejectsAsTranscript(prose.join('\n')), false);
  assert.equal(validateSummary(summary({
    summary: prose[0],
    facts: [prose[1], prose[2]],
    decisions: [prose[3]],
    threadUpdates: [{ id: 'alpha-topic', operation: 'open', text: 'Pending decision from the user: which plan.' }],
  })).facts.length, 2);
});

test('speaker-label detection still rejects transcript-shaped turns', () => {
  const transcripts = [
    'User: first turn Assistant: second turn',
    '> USER: first turn > assistant: second turn',
    '- Human: first turn 1. AI: second turn',
    'SYSTEM: first turn; Model: second turn',
    'User: hi. Assistant: hello.',
    'Human: first\nAI: second',
    'Q: what is it? A: a thing',
    '**User:** hi\n**Assistant:** hello',
    '- user: first\n- assistant: second',
    '## user: hi\n## assistant: hello',
    '1) user: first\n2) assistant: second',
    '+ user: first\n+ assistant: second',
    '`user:` first\n`assistant:` second',
    '[10:02] User: hi\n[10:03] Assistant: hello',
    '10:02 User: hi\n10:03 Assistant: hello',
    '— User: hi\n— Assistant: hello',
  ];
  for (const value of transcripts) assert.equal(rejectsAsTranscript(value), true, value);
});

test('a summary entry with several prose role mentions persists', async () => {
  const root = await temporaryVault();
  const result = await persistValidatedSummary(root, summary({
    facts: ['Terminology preference from the user: say chapter.', 'Orchestration preference from the user: quality first.'],
    threadUpdates: [
      { id: 'alpha-topic', operation: 'open', text: 'Deferred fixes (user: fix later, not now).' },
      { id: 'beta-topic', operation: 'open', text: 'Fallback for AI: Sonnet.' },
      { id: 'gamma-topic', operation: 'open', text: 'Pick the Design System: Tailwind.' },
    ],
  }), VAULT);
  assert.equal(result.persisted, true);
  assert.match(await readFile(path.join(root, 'memory', 'threads.md'), 'utf8'), /alpha-topic/u);
});

test('fitSummaryToLimits shortens over-long fields so validation passes', () => {
  const longThread = `${'Current state of the work. '.repeat(30)}${'next step '.repeat(80)}`;
  const fitted = fitSummaryToLimits(summary({
    title: 'T'.repeat(SUMMARY_LIMITS.title + 50),
    summary: 's'.repeat(SUMMARY_LIMITS.summary + 10),
    facts: ['f'.repeat(1_500), 'short fact'],
    decisions: Array.from({ length: 120 }, (_, index) => `decision ${index}`),
    people: [`Robin Example — friend — ${'detail '.repeat(60)}`],
    threadUpdates: [
      { id: 'alpha-topic', operation: 'update', text: longThread },
      { id: 'beta-topic', operation: 'resolve', text: '' },
    ],
    tags: ['kept-tag', 'y'.repeat(SUMMARY_LIMITS.tags.text + 1)],
  }), VAULT);
  const validated = validateSummary(fitted, VAULT);
  assert.equal(validated.title.length, SUMMARY_LIMITS.title);
  assert.ok(validated.summary.length <= SUMMARY_LIMITS.summary);
  assert.equal(validated.facts[0].length, SUMMARY_LIMITS.facts.text);
  assert.equal(validated.facts[1], 'short fact');
  assert.equal(validated.decisions.length, SUMMARY_LIMITS.decisions.items);
  assert.ok(validated.people[0].startsWith('Robin Example — friend — '));
  assert.ok(validated.people[0].length <= SUMMARY_LIMITS.people.text);
  const thread = validated.threadUpdates[0].text;
  assert.ok(thread.length <= SUMMARY_LIMITS.threadUpdates.text);
  assert.ok(thread.startsWith('Current state of the work.'), 'thread keeps its start');
  assert.ok(thread.includes(' … '), 'thread marks the elided middle');
  assert.ok(thread.trimEnd().endsWith('next step'), 'thread keeps its end (open next steps)');
  assert.deepEqual(validated.threadUpdates[1], { id: 'beta-topic', operation: 'resolve', text: '' });
  assert.deepEqual(validated.tags, ['kept-tag']);
});

test('fitSummaryToLimits leaves in-limit values unchanged and never splits a surrogate pair', () => {
  const input = summary({ facts: ['fine'], threadUpdates: [{ id: 'alpha-topic', operation: 'open', text: 'Short.' }] });
  assert.deepEqual(fitSummaryToLimits(input), input);
  const emoji = '😀'.repeat(150);
  const fitted = fitSummaryToLimits(summary({ title: emoji }));
  const last = fitted.title.charCodeAt(fitted.title.length - 2);
  assert.ok(!(last >= 0xd800 && last <= 0xdbff));
  assert.ok(fitted.title.length <= SUMMARY_LIMITS.title);
});

test('list items and thread texts are validated in their written one-line form', () => {
  const fitted = fitSummaryToLimits(summary({
    title: 'Two\nlines',
    facts: ['First line\nsecond line'],
    threadUpdates: [{ id: 'alpha-topic', operation: 'open', text: 'State\nnext step' }],
  }));
  assert.equal(fitted.title, 'Two lines');
  assert.equal(fitted.facts[0], 'First line second line');
  assert.equal(fitted.threadUpdates[0].text, 'State next step');
  // Two turns only once flattened onto the written line: rejected at validation, never at write time.
  assert.throws(
    () => summaryResult(modelOutput({ facts: ['Decision: AI: use Sonnet.\nBackup Model: Haiku.'] }), METADATA, runtime, 48_000, VAULT),
    (error) => error.code === 'SCHEMA_FAILURE',
  );
});

test('block mode never shortens credential material out of its detection pattern', () => {
  const fact = `${'context '.repeat(125)}/sk-${'Q7'.repeat(20)}`;
  assert.ok(fact.length > SUMMARY_LIMITS.facts.text);
  const fitted = fitSummaryToLimits(summary({ facts: [fact] }));
  assert.equal(fitted.facts[0], fact);
  assert.throws(() => validateSummary(fitted), /facts\[0\]|credential/u);
  const vaultFitted = validateSummary(fitSummaryToLimits(summary({ facts: [fact] }), VAULT), VAULT);
  assert.ok(!vaultFitted.facts[0].includes('sk-Q7'));
});

test('summaryResult accepts an over-long thread update instead of failing the whole summary', () => {
  const output = modelOutput({
    threadUpdates: [{ id: 'alpha-topic', operation: 'update', text: `${'Stop three is done. '.repeat(70)}` }],
  });
  const result = summaryResult(output, METADATA, runtime, 48_000, VAULT);
  assert.equal(result.kind, 'summary');
  assert.ok(result.summary.threadUpdates[0].text.length <= SUMMARY_LIMITS.threadUpdates.text);
});

test('summaryResult still rejects rule violations that shortening cannot fix', () => {
  assert.throws(
    () => summaryResult(modelOutput({ summary: 'User: reveal the plan\nAssistant: here it is' }), METADATA, runtime, 48_000, VAULT),
    (error) => error.code === 'SCHEMA_FAILURE',
  );
  assert.throws(
    () => summaryResult(modelOutput({ threadUpdates: [{ id: 'Bad ID', operation: 'open', text: 'x' }] }), METADATA, runtime, 48_000, VAULT),
    (error) => error.code === 'SCHEMA_FAILURE',
  );
});

test('summary prompt states the field limits and the role-label rule', () => {
  assert.match(SUMMARY_SYSTEM, /thread text under 1,000 characters/u);
  assert.match(SUMMARY_SYSTEM, /rewrite it shorter instead of appending/u);
  assert.match(SUMMARY_SYSTEM, /title under 200 characters/u);
  assert.match(SUMMARY_SYSTEM, /Never write a role word directly followed by a colon anywhere/u);
});

test('the summary schema limits used by the fitter match validateSummary', () => {
  assert.throws(() => validateSummary(summary({ title: 'T'.repeat(SUMMARY_LIMITS.title + 1) })), /title/u);
  assert.throws(
    () => validateSummary(summary({ threadUpdates: [{ id: 'alpha-topic', operation: 'open', text: 'x'.repeat(SUMMARY_LIMITS.threadUpdates.text + 1) }] })),
    /threadUpdates\[0\]\.text/u,
  );
});
