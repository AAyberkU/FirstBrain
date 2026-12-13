// brain-review: configuration, usage gate parsing, input collection, batches, proposal validation, the
// verifier stage, plan and apply (with checkpoint, undo bundle, and one-command undo), dry runs, resume
// from cached model answers, the scheduled check, the session-start notice, and the CLI with the Claude
// test double. No live model call: tests inject `invoke` or use tests/fixtures/claude/mock-claude.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import { sessionStartNotices } from '../../release/payload/.brain/runtime/automation.mjs';
import {
  buildReviewBatches,
  collectReviewInputs,
  knowledgeTopicBatches,
  normalizeReviewProposals,
  readReviewUsage,
  reviewCheckCommand,
  reviewEntryParts,
  reviewEstimateCommand,
  reviewPersonFields,
  reviewProposalSchema,
  reviewRunCommand,
  reviewScheduleDefinition,
  reviewStatusCommand,
  reviewUndoCommand,
} from '../../release/payload/.brain/runtime/claude/adapter.mjs';
import { testBrainAcceptedConfiguration, testBrainReviewConfiguration } from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import { getPackageReviewConfigFailures } from '../../scripts/lib/package-common.mjs';
import {
  cleanEnv,
  copyVault,
  createInstalledVault,
  git,
  readJson,
  removeDirectory,
  SOURCE_ROOT,
  tempDirectory,
  updateConfig,
  writeText,
} from './helpers/vault-fixture.mjs';

const NOW = new Date('2026-12-17T10:00:00Z');
const clock = () => new Date(NOW);
const DIGEST = (character) => character.repeat(64);
const sessionKey = (id) => createHash('sha256').update(`claude-session:${id}`, 'utf8').digest('hex');
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const mockClaude = path.join(SOURCE_ROOT, 'tests', 'fixtures', 'claude', 'mock-claude.mjs');
const brainClaude = (root) => path.join(root, '.brain', 'runtime', 'claude', 'brain-claude.mjs');

const RULES = [
  '# Durable Rules and Corrections',
  '',
  '## Communication',
  '',
  '- Answer in English.',
  '',
  '## Harbor project',
  '',
  '- Harbor crane notes go to the project note.',
  '- Use metric units for crane loads.',
  '',
].join('\n');
const PROFILE = '# Durable Profile\n\n- Current focus: orchard irrigation.\n';
const HARBOR = '# Harbor\n\n## Status\n\n- Next: order crane seals.\n\n## History\n\n- 2026-10-01 project started.\n';

let scratch;
let base;
let sessions;
let counter = 0;

function summary(id, overrides) {
  return {
    eventId: `claude:${sessionKey(id)}:${DIGEST(String(overrides.n))}`,
    sourceDigest: DIGEST(String.fromCharCode(96 + overrides.n)),
    date: overrides.date,
    title: overrides.title,
    summary: overrides.summary ?? `${overrides.title}.`,
    facts: overrides.facts ?? [],
    decisions: overrides.decisions ?? [],
    projects: overrides.projects ?? [],
    people: overrides.people ?? [],
    threadUpdates: overrides.threadUpdates ?? [],
    tags: overrides.tags ?? [],
    ...(overrides.ruleCandidates ? { ruleCandidates: overrides.ruleCandidates } : {}),
  };
}

function article(slug, title, body, tags, digest) {
  return { type: 'upsert-knowledge', article: { slug, title, body, sourceDigests: [DIGEST(digest)], tags } };
}

function sessionRecord(type, text, at, uuid) {
  return type === 'user'
    ? { type: 'user', uuid, timestamp: at, message: { role: 'user', content: text } }
    : { type: 'assistant', uuid, timestamp: at, message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }] } };
}

before(async () => {
  scratch = tempDirectory('firstbrain-review-tests-');
  base = createInstalledVault(path.join(scratch, 'base'), { harness: 'claude' });
  writeText(base, 'memory/rules.md', RULES);
  writeText(base, 'memory/profile.md', PROFILE);
  writeText(base, 'projects/Harbor.md', HARBOR);
  writeText(base, 'decisions/Crane supplier.md', '# Crane supplier\n\nThe crane seals come from the local supplier.\n');
  await runtime.persistValidatedSummaryBatch(base, [
    runtime.validateSummary(summary('sess-alpha-0001', {
      n: 1, date: '2026-12-14', title: 'Harbor crane seals ordered', tags: ['harbor'], projects: ['Harbor'],
      people: ['Deniz Kaya — maintains the harbor crane'],
      threadUpdates: [
        { id: 'harbor-crane-seal-order', operation: 'open', text: 'Order replacement seals for the crane.' },
        { id: 'orchard-pump-timer', operation: 'open', text: 'Move the orchard pump timer to dawn.' },
      ],
    })),
    runtime.validateSummary(summary('sess-beta-0002', {
      n: 2, date: '2026-12-15', title: 'Crane seals delivered and installed', tags: ['harbor'], projects: ['Harbor'],
      facts: ['The new seals were installed on 2026-12-15.'], decisions: ['The crane focus replaces the orchard focus.'],
      ruleCandidates: ['Always answer with short bullet lists.'],
    })),
  ], { recordedAt: NOW.toISOString() });
  await runtime.persistCompiledKnowledgeOperations(base, [
    article('harbor-crane-maintenance', 'Harbor Crane Maintenance', 'The crane needs a hydraulic inspection every spring.', ['harbor'], 'a'),
    article('harbor-crane-paint', 'Harbor Crane Paint', 'Repaint the crane boom every three years with marine paint.', ['harbor'], 'b'),
    article('old-printer-setup', 'Old Printer Setup', 'The office printer uses the legacy driver.', ['harbor'], 'a'),
    article('orchard-irrigation-plan', 'Orchard Irrigation Plan', 'The orchard pump runs at noon.', ['orchard'], 'd'),
  ]);
  await runtime.persistCompiledKnowledgeOperations(base, [{
    type: 'upsert-person',
    person: { name: 'Deniz Kaya', relation: '', involvement: 'Deniz works at the harbor.', facts: [{ date: '2026-12-01', text: 'Works at the harbor.' }, { date: '2026-12-01', text: 'Works at the harbor.' }], sourceDigests: [DIGEST('e')] },
  }], { today: '2026-12-01' });
  git(base, ['add', '-A']);
  git(base, ['commit', '-q', '-m', 'fixture data']);
  sessions = path.join(scratch, 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(path.join(sessions, 'sess-alpha-0001.jsonl'), `${[
    sessionRecord('user', 'Please always answer with short bullet lists from now on.', '2026-12-14T09:00:00Z', 'u1'),
    sessionRecord('assistant', 'Understood, I will use bullets.', '2026-12-14T09:00:05Z', 'a1'),
    sessionRecord('user', 'ok', '2026-12-14T09:01:00Z', 'u2'),
    sessionRecord('user', 'An old message from before the window starts here.', '2026-10-01T09:00:00Z', 'u0'),
  ].map((record) => JSON.stringify(record)).join('\n')}\n`);
  writeFileSync(path.join(sessions, 'sess-beta-0002.jsonl'), `${[
    sessionRecord('user', 'Again: short bullet lists, not long paragraphs, every time.', '2026-12-15T09:00:00Z', 'u3'),
    { type: 'user', uuid: 'tool', timestamp: '2026-12-15T09:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool output text that must not be read' }] } },
  ].map((record) => JSON.stringify(record)).join('\n')}\n`);
  writeFileSync(path.join(sessions, 'sess-other-0003.jsonl'), `${JSON.stringify(sessionRecord('user', 'A message from a session without a summary.', '2026-12-15T10:00:00Z', 'u9'))}\n`);
});

after(() => removeDirectory(scratch));

function vault() {
  counter += 1;
  return copyVault(base, path.join(scratch, `v${counter}`));
}

// The built-in usage reader never runs in these tests: without a gate command the reading is unknown.
const noPlanUsage = async () => ({ known: false, reason: 'no-credentials' });

function options(extra = {}) {
  return { clock, sessionsFolder: sessions, concurrency: 2, readPlanUsage: noPlanUsage, ...extra };
}

function threadsAnswer(input) {
  const doneEntry = input.entries.find((entry) => entry.title.startsWith('Crane seals delivered')).id;
  return {
    proposals: [
      { kind: 'thread-resolve', target: 'harbor-crane-seal-order', reason: 'The seals were installed.', evidence: [doneEntry], confidence: 'high' },
      { kind: 'thread-update', target: 'orchard-pump-timer', text: 'Move the pump timer to dawn; the timer model is chosen.', reason: 'Newer state.', evidence: ['t:orchard-pump-timer'], confidence: 'medium' },
      { kind: 'thread-open', target: 'harbor-paint-boom', text: 'Repaint the crane boom with marine paint.', reason: 'Open work in the project note.', evidence: ['n:projects/Harbor.md'], confidence: 'medium' },
      { kind: 'thread-resolve', target: 'no-such-thread', reason: 'Not active.', evidence: [doneEntry], confidence: 'high' },
      { kind: 'thread-resolve', target: 'orchard-pump-timer', reason: 'Invented evidence.', evidence: ['e:2099-01-01:1'], confidence: 'high' },
    ],
  };
}

function rulesAnswer(input) {
  const ids = input.messages.map((message) => message.id);
  return {
    proposals: [
      { kind: 'rule-add', target: 'memory/rules.md', text: 'Answer with short bullet lists (2026-12-15).', section: 'Communication', reason: 'Stated twice.', evidence: ids, confidence: 'high' },
      { kind: 'rule-fix', target: 'memory/rules.md', edits: [{ find: '- Answer in English.', replace: '- Answer in English unless asked otherwise.' }], reason: 'Clarified.', evidence: [ids[0]], confidence: 'medium' },
      { kind: 'rule-move', target: 'memory/rules.md', moveText: '## Harbor project\n\n- Harbor crane notes go to the project note.\n- Use metric units for crane loads.', moveTo: 'projects/Harbor.md', pointer: '- Harbor project rules: see `projects/Harbor.md`.', reason: 'Project-specific rules.', evidence: [ids[0]], confidence: 'high' },
      { kind: 'profile-fix', target: 'memory/profile.md', edits: [{ find: 'orchard irrigation', replace: 'harbor crane maintenance' }], reason: 'Focus changed.', evidence: [input.entries[0].id], confidence: 'high' },
    ],
  };
}

function answerFor(request, overrides = {}) {
  const { input } = request;
  if (request.stageName === 'verify') {
    return { verdicts: input.proposals.map((item) => ({ id: item.id, verdict: item.kind === 'thread-update' ? 'refute' : 'keep', reason: item.kind === 'thread-update' ? 'Evidence does not show the timer model.' : 'Supported.' })) };
  }
  if (overrides[input.task]) return overrides[input.task](input);
  if (input.task === 'threads') return threadsAnswer(input);
  if (input.task === 'rules') return rulesAnswer(input);
  if (input.task === 'projects') {
    return { proposals: [{ kind: 'project-status', target: 'projects/Harbor.md', edits: [{ find: '- Next: order crane seals.', replace: '- Next: repaint the crane boom.' }], reason: 'Seals are installed.', evidence: [input.projects[0].entries[0].id], confidence: 'high' }] };
  }
  if (input.task === 'people') {
    return { proposals: [{ kind: 'person-fix', target: 'Deniz Kaya', relation: '', involvement: 'Deniz maintains the harbor crane.', facts: [{ date: '2026-12-01', text: 'Works at the harbor.' }, { date: '2026-12-14', text: 'Maintains the harbor crane.' }], reason: 'Duplicate fact and newer role.', evidence: [input.people[0].mentions[0].id], confidence: 'high' }] };
  }
  if (input.task === 'knowledge') {
    return {
      proposals: [
        { kind: 'knowledge-merge', target: 'harbor-crane-maintenance', sources: ['harbor-crane-paint'], append: '## Paint\n\nRepaint the crane boom every three years with marine paint.', reason: 'Same subject.', evidence: ['n:knowledge/concepts/harbor-crane-paint.md'], confidence: 'high' },
        { kind: 'knowledge-retire', target: 'old-printer-setup', reason: 'Obsolete.', evidence: ['n:knowledge/concepts/old-printer-setup.md'], confidence: 'medium' },
        { kind: 'knowledge-fix', target: 'orchard-irrigation-plan', edits: [{ find: 'runs at noon', replace: 'runs at dawn' }], reason: 'Timer moved.', evidence: ['n:knowledge/concepts/orchard-irrigation-plan.md'], confidence: 'high' },
        { kind: 'knowledge-fix', target: 'orchard-irrigation-plan', edits: [{ find: 'pump', replace: 'main pump' }], reason: 'Second change of the same note.', evidence: ['n:knowledge/concepts/orchard-irrigation-plan.md'], confidence: 'medium' },
      ],
    };
  }
  return { proposals: [] };
}

function recordingInvoke(log, overrides) {
  return async (request) => {
    log.push(request);
    return { value: answerFor(request, overrides), usage: { inputTokens: 100, cacheCreationInputTokens: 10, cacheReadInputTokens: 5, outputTokens: 20, costUsd: 0.01 } };
  };
}

function portableSnapshot(root) {
  const files = {};
  const walk = (relative) => {
    const full = path.join(root, ...relative.split('/'));
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else files[child] = sha(path.join(root, ...child.split('/')));
    }
  };
  for (const name of ['memory', 'knowledge', 'projects', 'people', 'inbox', 'decisions']) walk(name);
  files['.brain/runtime/state/memory-dedup.json'] = sha(path.join(root, '.brain', 'runtime', 'state', 'memory-dedup.json'));
  return files;
}

function usageGate(fiveHour, weekly, resetsAt = '2026-12-18T04:59:00Z') {
  return async () => ({ code: 0, stdout: `noise\n${JSON.stringify({ five_hour: { utilization: fiveHour, resets_at: '2026-12-17T12:00:00Z' }, seven_day: { utilization: weekly, resets_at: resetsAt } })}\n`, stderr: '' });
}

// --- Configuration and parsing ---

test('the review config block is validated alike by the runtime, the doctor, and the package scripts', () => {
  const cases = [
    [{}, true],
    [{ enabled: true, intervalDays: 28, windowHours: 24, proposeModel: 'opus', verifyModel: 'claude-opus-5-5', effort: 'high', gateCommand: ['python', '-I', 'usage.py', '--json'] }, true],
    [{ fiveHourLimit: 70, weeklyLimit: 92, estimatedWeeklyPercent: 0, checkpointBeforeApply: false, firstRunDays: 30 }, true],
    [{ intervalDays: 3 }, false],
    [{ effort: 'extreme' }, false],
    [{ proposeModel: 'gpt-6' }, false],
    [{ gateCommand: [] }, false],
    [{ gateCommand: ['python', 'a\nb'] }, false],
    [{ weeklyLimit: 0 }, false],
    [{ unknown: true }, false],
    [[], false],
  ];
  for (const [value, valid] of cases) {
    assert.equal(runtime.isValidReviewConfig(value), valid, JSON.stringify(value));
    assert.equal(testBrainReviewConfiguration(value), valid, JSON.stringify(value));
    assert.deepEqual(getPackageReviewConfigFailures({ review: value }), valid ? [] : ['review settings'], JSON.stringify(value));
  }
  assert.equal(runtime.REVIEW_REQUIREMENT.length > 0, true);
  const config = readJson(base, '.brain/config.json');
  assert.deepEqual(testBrainAcceptedConfiguration({ ...config, review: { enabled: true } }), []);
  assert.match(testBrainAcceptedConfiguration({ ...config, review: { enabled: 'yes' } }).join(';'), /review must be absent/u);
  assert.throws(() => runtime.assertAcceptedConfig({ ...config, review: { windowHours: 0 } }), /review must be absent/u);
  assert.deepEqual(runtime.reviewSettings({ review: { intervalDays: 14 } }).intervalDays, 14);
  assert.deepEqual(runtime.reviewSettings({ review: { intervalDays: 1 } }), { ...runtime.REVIEW_DEFAULTS });
});

test('the usage gate output is read as known only when both windows are readable', async () => {
  const known = await readReviewUsage(['gate'], { runGate: usageGate(40, 60) });
  assert.deepEqual(known, { known: true, fiveHour: 40, weekly: 60, weeklyResetsAt: '2026-12-18T04:59:00.000Z', fiveHourResetsAt: '2026-12-17T12:00:00.000Z' });
  const fresh = await readReviewUsage(['gate'], { runGate: async () => ({ code: 0, stdout: JSON.stringify({ five_hour: { utilization: null, resets_at: null }, seven_day: { utilization: 12, resets_at: '2026-12-18T04:59:00Z' } }) }) });
  assert.equal(fresh.fiveHour, 0);
  // Without a gate command the built-in reader answers (usage.mjs; faked here).
  assert.deepEqual(await readReviewUsage(undefined, { readPlanUsage: noPlanUsage }), { known: false, reason: 'built-in-no-credentials', source: 'built-in' });
  assert.deepEqual(await readReviewUsage([], { readPlanUsage: async () => { throw new Error('boom'); } }), { known: false, reason: 'built-in-failed', source: 'built-in' });
  const builtIn = await readReviewUsage(undefined, { readPlanUsage: async () => ({ known: true, fiveHour: 12, weekly: 34, weeklyResetsAt: '2026-12-18T04:59:00.000Z', fiveHourResetsAt: undefined, raw: {} }) });
  assert.deepEqual(builtIn, { known: true, fiveHour: 12, weekly: 34, weeklyResetsAt: '2026-12-18T04:59:00.000Z', fiveHourResetsAt: undefined, source: 'built-in' });
  // A configured command wins over the built-in reader.
  assert.equal((await readReviewUsage(['gate'], { runGate: usageGate(40, 60), readPlanUsage: async () => { throw new Error('not called'); } })).fiveHour, 40);
  assert.equal((await readReviewUsage(['gate'], { runGate: async () => ({ code: 4, stdout: '{}' }) })).reason, 'gate-exit-4');
  assert.equal((await readReviewUsage(['gate'], { runGate: async () => ({ code: 0, stdout: JSON.stringify({ five_hour: { utilization: 'x' }, seven_day: { utilization: 3 } }) }) })).known, false);
  assert.equal((await readReviewUsage(['gate'], { runGate: async () => { throw Object.assign(new Error('t'), { code: 'ETIMEDOUT' }); } })).reason, 'gate-timeout');
});

test('daily entries, person blocks, and topic batches are parsed without a model', async () => {
  const daily = readFileSync(path.join(base, 'memory', 'daily', '2026-12-15.md'), 'utf8');
  const [entry] = runtime.parseValidatedSummaryDocument(daily);
  const parts = reviewEntryParts(entry.body);
  assert.equal(parts.title, 'Crane seals delivered and installed');
  assert.deepEqual(parts.tags, ['harbor']);
  assert.deepEqual(parts.ruleCandidates, ['Always answer with short bullet lists.']);
  assert.deepEqual(parts.decisions, ['The crane focus replaces the orchard focus.']);
  const person = readFileSync(path.join(base, 'people', 'Deniz Kaya.md'), 'utf8');
  const fields = reviewPersonFields(runtime.inspectPersonNote(person).block);
  assert.equal(fields.involvement, 'Deniz works at the harbor.');
  assert.equal(fields.facts.length, 2);
  assert.deepEqual(fields.sourceDigests, [DIGEST('e')]);
  const notes = [
    { slug: 'a-one', tags: ['alpha', 'x'], body: 'x'.repeat(100) },
    { slug: 'a-two', tags: ['alpha'], body: 'x'.repeat(100) },
    { slug: 'b-one', tags: ['beta'], body: 'x'.repeat(100) },
    { slug: 'b-two', tags: ['beta'], body: 'x'.repeat(100) },
    { slug: 'lonely', tags: [], body: 'x'.repeat(100) },
  ];
  const batches = knowledgeTopicBatches(notes, 900);
  assert.deepEqual(batches.map((batch) => batch.notes.map((note) => note.slug)), [['a-one', 'a-two'], ['b-one', 'b-two'], ['lonely']]);
  assert.deepEqual(knowledgeTopicBatches(notes, 100_000).map((batch) => batch.notes.length), [5]);
});

test('inputs hold the window, user messages of summarized sessions only, and stable evidence IDs', async () => {
  const root = vault();
  const config = runtime.assertAcceptedConfig(readJson(root, '.brain/config.json'));
  const inputs = await collectReviewInputs(root, runtime, config, { since: '2026-11-17T10:00:00.000Z', until: NOW.toISOString() }, { sessionsFolder: sessions });
  assert.equal(inputs.entries.length, 2);
  assert.deepEqual(inputs.entries.map((entry) => entry.id), ['e:2026-12-14:1', 'e:2026-12-15:1']);
  assert.deepEqual(inputs.threads.map((thread) => thread.id).sort(), ['harbor-crane-seal-order', 'orchard-pump-timer']);
  assert.equal(inputs.threads[0].lastTouched, '2026-12-14');
  assert.deepEqual(inputs.messages.map((message) => message.text), [
    'Please always answer with short bullet lists from now on.',
    'Again: short bullet lists, not long paragraphs, every time.',
  ]);
  assert.equal(inputs.messages[0].id, 'm:1');
  assert.equal(inputs.notes.length, 4);
  assert.equal(inputs.people.length, 1);
  assert.equal(inputs.files['memory/rules.md'], sha(path.join(root, 'memory', 'rules.md')));
  const batches = buildReviewBatches(inputs);
  assert.deepEqual(batches.map((batch) => batch.key), ['threads', 'rules', 'projects-1', 'people', 'knowledge-1']);
  for (const batch of batches) {
    const schema = reviewProposalSchema(batch);
    assert.deepEqual(schema.properties.proposals.items.properties.kind.enum, batch.kinds);
  }
  assert.equal(JSON.stringify(batches.find((batch) => batch.key === 'rules').input).includes('tool output text'), false);
  const estimate = await reviewEstimateCommand(root, { clock, sessionsFolder: sessions });
  assert.match(estimate.lines[0], /^REVIEW ESTIMATE: window 2026-11-17\.\.2026-12-17 batches=5 /u);
});

test('proposal shapes are checked strictly and invented evidence is rejected', async () => {
  const root = vault();
  const config = runtime.assertAcceptedConfig(readJson(root, '.brain/config.json'));
  const inputs = await collectReviewInputs(root, runtime, config, { since: '2026-11-17T10:00:00.000Z', until: NOW.toISOString() }, { sessionsFolder: sessions });
  const [threads, rules] = buildReviewBatches(inputs);
  const result = normalizeReviewProposals(threads, threadsAnswer(threads.input), inputs);
  assert.deepEqual(result.accepted.map((item) => item.kind), ['thread-resolve', 'thread-update', 'thread-open']);
  assert.deepEqual(result.invalid.map((item) => item.reason), ['not an active thread', 'no evidence ID from the input']);
  const bad = normalizeReviewProposals(rules, { proposals: [
    { kind: 'rule-add', target: 'memory/rules.md', text: 'two\nlines', reason: 'r', evidence: ['m:1'], confidence: 'high' },
    { kind: 'rule-add', target: 'memory/rules.md', text: 'x', section: 'No Such Section', reason: 'r', evidence: ['m:1'], confidence: 'high' },
    { kind: 'rule-move', target: 'memory/rules.md', moveText: 'x', moveTo: 'secrets/x.md', pointer: 'p', reason: 'r', evidence: ['m:1'], confidence: 'high' },
    { kind: 'rule-move', target: 'memory/rules.md', moveText: 'x', moveTo: 'projects/../AGENTS.md', pointer: 'p', reason: 'r', evidence: ['m:1'], confidence: 'high' },
    { kind: 'profile-fix', target: 'memory/rules.md', edits: [{ find: 'a', replace: 'b' }], reason: 'r', evidence: ['m:1'], confidence: 'high' },
    { kind: 'thread-resolve', target: 'x', reason: 'r', evidence: ['m:1'], confidence: 'high' },
  ] }, inputs);
  assert.equal(bad.accepted.length, 0);
  assert.equal(bad.invalid.length, 6);
});

// --- Runs ---

test('a dry run proposes, verifies, and plans without writing the vault, and reports counts and tokens', async () => {
  const root = vault();
  const before = portableSnapshot(root);
  const calls = [];
  const result = await reviewRunCommand(root, options({ dryRun: true, invoke: recordingInvoke(calls), gateCommand: ['gate'], runGate: usageGate(10, 20) }));
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.deepEqual(portableSnapshot(root), before);
  assert.match(result.lines[0], /^REVIEW DRY RUN: run=2026-12-17-[a-f0-9]{6} proposals=13 invalid=2 refuted=1 kept=12 would-apply=11 skipped=1 calls=10 cached=0 input-tokens=1000 /u);
  assert.equal(calls.filter((call) => call.stageName === 'propose').length, 5);
  assert.equal(calls.filter((call) => call.stageName === 'verify').length, 5);
  for (const call of calls) {
    assert.equal(call.model, 'opus');
    assert.equal(call.effort, 'medium');
  }
  const verifyRules = calls.find((call) => call.stageName === 'verify' && call.input.files);
  assert.equal(verifyRules.input.files['memory/rules.md'], RULES);
  const merge = calls.flatMap((call) => (call.stageName === 'verify' ? call.input.proposals : [])).find((item) => item.kind === 'knowledge-merge');
  assert.equal(merge.context.sources[0].slug, 'harbor-crane-paint');
  assert.match(merge.evidence[0].text, /Repaint the crane boom/u);
  const report = readFileSync(result.lines[0].split('report=')[1], 'utf8');
  assert.match(report, /^---\ntitle: Brain review 2026-12-17 \(dry run\)/u);
  assert.match(report, /\| threads \| 3 \| 2 \| 1 \| 2 \| 2 \| 0 \|/u);
  assert.match(report, /Skipped after verification[\s\S]*another proposal changes the same note/u);
  assert.match(report, /Plan usage: 5-hour 10%, weekly 20% before/u);
  const status = await reviewStatusCommand(root, { runtime });
  assert.match(status.lines.join('\n'), /last dry run: 2026-12-17-/u);
});

test('a real run backs up, applies every surviving change together, reports, notifies once, and undo reverses it', async () => {
  const root = vault();
  updateConfig(root, (config) => { config.review = { gateCommand: ['gate'] }; });
  const beforeBytes = {
    rules: readFileSync(path.join(root, 'memory', 'rules.md')),
    profile: readFileSync(path.join(root, 'memory', 'profile.md')),
    harbor: readFileSync(path.join(root, 'projects', 'Harbor.md')),
    person: readFileSync(path.join(root, 'people', 'Deniz Kaya.md')),
    paint: readFileSync(path.join(root, 'knowledge', 'concepts', 'harbor-crane-paint.md')),
    printer: readFileSync(path.join(root, 'knowledge', 'concepts', 'old-printer-setup.md')),
    maintenance: readFileSync(path.join(root, 'knowledge', 'concepts', 'harbor-crane-maintenance.md')),
    orchard: readFileSync(path.join(root, 'knowledge', 'concepts', 'orchard-irrigation-plan.md')),
    index: readFileSync(path.join(root, 'knowledge', 'index.md')),
  };
  writeText(root, 'inbox/unrelated.md', '# Unrelated user change\n');
  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  const result = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), runGate: usageGate(10, 20) }));
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.match(result.lines[0], /^REVIEW: run=\S+ proposals=13 invalid=2 refuted=1 kept=12 applied=11 skipped=1 /u);
  // Checkpoint before applying (manual mode commits the unrelated change too).
  assert.notEqual(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.match(git(root, ['log', '-1', '--format=%s']).stdout, /brain-review: backup before run/u);
  const threads = readFileSync(path.join(root, 'memory', 'threads.md'), 'utf8');
  assert.doesNotMatch(threads, /harbor-crane-seal-order/u);
  assert.match(threads, /harbor-paint-boom/u);
  assert.match(threads, /Move the orchard pump timer to dawn\./u);
  const rules = readFileSync(path.join(root, 'memory', 'rules.md'), 'utf8');
  assert.equal(rules, '# Durable Rules and Corrections\n\n## Communication\n\n- Answer in English unless asked otherwise.\n- Answer with short bullet lists (2026-12-15).\n\n- Harbor project rules: see `projects/Harbor.md`.\n');
  assert.equal(readFileSync(path.join(root, 'memory', 'profile.md'), 'utf8'), '# Durable Profile\n\n- Current focus: harbor crane maintenance.\n');
  const harbor = readFileSync(path.join(root, 'projects', 'Harbor.md'), 'utf8');
  assert.match(harbor, /- Next: repaint the crane boom\./u);
  assert.match(harbor, /## Rules moved from memory\/rules\.md \(2026-12-17\)\n\n## Harbor project\n\n- Harbor crane notes go to the project note\.\n- Use metric units for crane loads\.\n$/u);
  assert.equal(existsSync(path.join(root, 'knowledge', 'concepts', 'harbor-crane-paint.md')), false);
  assert.equal(existsSync(path.join(root, 'knowledge', 'concepts', 'old-printer-setup.md')), false);
  // Retired notes (the merge source included) are kept byte for byte under archive/, never just deleted.
  assert.deepEqual(readFileSync(path.join(root, 'archive', 'knowledge', '2026-12-17', 'harbor-crane-paint.md')), beforeBytes.paint);
  assert.deepEqual(readFileSync(path.join(root, 'archive', 'knowledge', '2026-12-17', 'old-printer-setup.md')), beforeBytes.printer);
  const merged = readFileSync(path.join(root, 'knowledge', 'concepts', 'harbor-crane-maintenance.md'), 'utf8');
  assert.match(merged, /## Paint\n\nRepaint the crane boom/u);
  assert.match(merged, new RegExp(DIGEST('b')));
  assert.match(readFileSync(path.join(root, 'knowledge', 'concepts', 'orchard-irrigation-plan.md'), 'utf8'), /runs at dawn/u);
  const person = readFileSync(path.join(root, 'people', 'Deniz Kaya.md'), 'utf8');
  assert.match(person, /Deniz maintains the harbor crane\./u);
  assert.equal((person.match(/Works at the harbor\./gu) ?? []).length, 1);
  const report = readFileSync(path.join(root, 'inbox', 'brain-review', '2026-12-17.md'), 'utf8');
  assert.match(report, /Applied: 1 threads closed, 1 threads opened, 1 knowledge notes fixed, 1 knowledge merges, 1 knowledge notes retired, 1 rules added, 1 rules fixed, 1 rules moved, 1 profile facts fixed, 1 project status updates, 1 person profiles fixed\./u);
  assert.match(report, /review undo --run /u);

  // One-shot notice, claimed by exactly one session start.
  const ctx = { root, runtime, config: readJson(root, '.brain/config.json'), clock };
  const first = await sessionStartNotices(ctx);
  assert.match(first.context, /Brain review: brain-review done 2026-12-17: 1 threads closed/u);
  assert.match(first.message, /Report: inbox\/brain-review\/2026-12-17\.md/u);
  assert.equal((await sessionStartNotices(ctx)).context.includes('Brain review'), false);

  // Undo the whole run.
  const undo = await reviewUndoCommand(root, { runtime });
  assert.equal(undo.exitCode, 0, undo.lines.join('\n'));
  assert.deepEqual(readFileSync(path.join(root, 'memory', 'rules.md')), beforeBytes.rules);
  assert.deepEqual(readFileSync(path.join(root, 'memory', 'profile.md')), beforeBytes.profile);
  assert.deepEqual(readFileSync(path.join(root, 'projects', 'Harbor.md')), beforeBytes.harbor);
  assert.deepEqual(readFileSync(path.join(root, 'people', 'Deniz Kaya.md')), beforeBytes.person);
  assert.equal(existsSync(path.join(root, 'inbox', 'brain-review', '2026-12-17.md')), false);
  for (const [name, bytes] of [['harbor-crane-paint', beforeBytes.paint], ['old-printer-setup', beforeBytes.printer], ['harbor-crane-maintenance', beforeBytes.maintenance], ['orchard-irrigation-plan', beforeBytes.orchard]]) {
    assert.deepEqual(readFileSync(path.join(root, 'knowledge', 'concepts', `${name}.md`)), bytes, name);
  }
  assert.deepEqual(readFileSync(path.join(root, 'knowledge', 'index.md')), beforeBytes.index);
  assert.equal(existsSync(path.join(root, 'archive', 'knowledge', '2026-12-17', 'harbor-crane-paint.md')), false);
  assert.match(undo.lines[0], /byte-exact=\d+/u);
  const restoredThreads = readFileSync(path.join(root, 'memory', 'threads.md'), 'utf8');
  assert.match(restoredThreads, /harbor-crane-seal-order/u);
  assert.doesNotMatch(restoredThreads, /harbor-paint-boom/u);
  assert.equal((await reviewUndoCommand(root, { runtime })).lines[0].includes('files restored=0'), true);
});

test('each run moves the earlier unedited reports from the inbox to archive/brain-review, and undo moves them back', async () => {
  const root = vault();
  updateConfig(root, (config) => { config.review = { checkpointBeforeApply: false }; });
  const empty = async () => ({ value: { proposals: [] }, usage: {} });
  const at = (iso) => () => new Date(iso);
  const first = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), skipGate: true }));
  assert.equal(first.exitCode, 0, first.lines.join('\n'));
  const firstReport = path.join(root, 'inbox', 'brain-review', '2026-12-17.md');
  const firstBytes = readFileSync(firstReport);
  const second = await reviewRunCommand(root, options({ invoke: empty, skipGate: true, clock: at('2027-01-14T10:00:00Z') }));
  assert.equal(second.exitCode, 0, second.lines.join('\n'));
  assert.equal(existsSync(firstReport), false);
  assert.deepEqual(readFileSync(path.join(root, 'archive', 'brain-review', '2026-12-17.md')), firstBytes);
  const secondReport = path.join(root, 'inbox', 'brain-review', '2027-01-14.md');
  assert.match(readFileSync(secondReport, 'utf8'), /Earlier reports moved to archive\/brain-review\/: inbox\/brain-review\/2026-12-17\.md\./u);
  // An edited report stays in the inbox.
  writeFileSync(secondReport, `${readFileSync(secondReport, 'utf8')}\nMy own note.\n`);
  const third = await reviewRunCommand(root, options({ invoke: empty, skipGate: true, clock: at('2027-02-11T10:00:00Z') }));
  assert.equal(third.exitCode, 0, third.lines.join('\n'));
  assert.equal(existsSync(secondReport), true);
  assert.equal(existsSync(path.join(root, 'archive', 'brain-review', '2027-01-14.md')), false);
  // Undo of the second run brings the first report back to the inbox.
  const undo = await reviewUndoCommand(root, { runtime, runId: second.run.runId });
  assert.equal(undo.exitCode, 0, undo.lines.join('\n'));
  assert.deepEqual(readFileSync(firstReport), firstBytes);
  assert.equal(existsSync(path.join(root, 'archive', 'brain-review', '2026-12-17.md')), false);
});

test('undo leaves a file alone when it changed after the run', async () => {
  const root = vault();
  updateConfig(root, (config) => { config.review = { checkpointBeforeApply: false }; });
  const result = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), skipGate: true }));
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  writeText(root, 'memory/profile.md', '# Durable Profile\n\n- Edited by the user afterwards.\n');
  const undo = await reviewUndoCommand(root, { runtime });
  assert.match(undo.lines.join('\n'), /Changed since the run \(left as they are\): memory\/profile\.md/u);
  assert.equal(readFileSync(path.join(root, 'memory', 'profile.md'), 'utf8'), '# Durable Profile\n\n- Edited by the user afterwards.\n');
  assert.deepEqual(readFileSync(path.join(root, 'memory', 'rules.md'), 'utf8'), RULES);
});

test('a manual run needs room in the usage gate or --force', async () => {
  const root = vault();
  const blocked = await reviewRunCommand(root, options({ invoke: recordingInvoke([]) }));
  assert.equal(blocked.exitCode, 3);
  assert.match(blocked.lines[0], /^REVIEW: NOT STARTED usage unknown \(built-in-no-credentials\) \(see: brain-claude\.mjs usage; or set review\.gateCommand/u);
  const builtInBusy = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), readPlanUsage: async () => ({ known: true, fiveHour: 75, weekly: 10, weeklyResetsAt: '2026-12-18T04:59:00.000Z' }) }));
  assert.match(builtInBusy.lines[0], /5-hour usage 75% is at or above the 70% limit; run again with --force/u);
  const busy = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), gateCommand: ['gate'], runGate: usageGate(80, 10) }));
  assert.match(busy.lines[0], /5-hour usage 80% is at or above the 70% limit; run again with --force/u);
  const weekly = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), gateCommand: ['gate'], runGate: usageGate(10, 86) }));
  assert.match(weekly.lines[0], /weekly usage 86% plus the run's estimated 8% reaches the 92% limit/u);
  const forced = await reviewRunCommand(root, options({ dryRun: true, force: true, invoke: recordingInvoke([]), gateCommand: ['gate'], runGate: usageGate(10, 86) }));
  assert.equal(forced.exitCode, 0, forced.lines.join('\n'));
});

test('a failed run applies nothing and the next run reuses every cached model answer', async () => {
  const root = vault();
  updateConfig(root, (config) => { config.review = { checkpointBeforeApply: false }; });
  const before = portableSnapshot(root);
  const failing = async (request) => {
    if (request.stageName === 'verify') throw Object.assign(new Error('API_FAILURE'), { name: 'BrainError', code: 'API_FAILURE', stage: 'review-verify-invocation' });
    return { value: answerFor(request), usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const failed = await reviewRunCommand(root, options({ invoke: failing, skipGate: true }));
  assert.equal(failed.exitCode, 1);
  assert.match(failed.lines[0], /^REVIEW: FAILED API_FAILURE at review-verify-invocation/u);
  assert.deepEqual(portableSnapshot(root), before);
  const ctx = { root, runtime, config: readJson(root, '.brain/config.json'), clock };
  assert.match((await sessionStartNotices(ctx)).context, /Brain review: brain-review run \S+ failed \(API_FAILURE at review-verify-invocation\)/u);
  const calls = [];
  const retried = await reviewRunCommand(root, options({ invoke: recordingInvoke(calls), skipGate: true }));
  assert.equal(retried.exitCode, 0, retried.lines.join('\n'));
  assert.equal(calls.filter((call) => call.stageName === 'propose').length, 0);
  assert.match(retried.lines[0], /calls=5 cached=5 /u);
});

test('an interrupted run is reported once at session start and resumed by the next run', async () => {
  const root = vault();
  updateConfig(root, (config) => { config.review = { checkpointBeforeApply: false }; });
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const runId = '2026-12-17-abcdef';
  const runDir = path.join(root, '.brain', 'runtime', 'state', 'review', 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const run = { schemaVersion: 1, kind: 'firstbrain-review-run', runId, dryRun: false, mode: 'scheduled', status: 'proposing', startedAt: NOW.toISOString(), today: '2026-12-17', window: { since: '2026-11-17T10:00:00.000Z', until: NOW.toISOString() }, models: { propose: 'opus', verify: 'opus', effort: 'medium' }, usage: { calls: 0, cachedCalls: 0, inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, costUsd: 0 }, calls: [] };
  writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(run));
  writeText(root, '.brain/runtime/state/review/state.json', JSON.stringify({ schemaVersion: 1, current: { runId, status: 'proposing', dryRun: false, mode: 'scheduled', startedAt: run.startedAt, owner: { pid: Number(dead.stdout) } } }));
  const ctx = { root, runtime, config: readJson(root, '.brain/config.json'), clock };
  const notice = await sessionStartNotices(ctx);
  assert.match(notice.context, /brain-review run 2026-12-17-abcdef was interrupted during proposing; nothing was applied/u);
  assert.equal((await sessionStartNotices(ctx)).context.includes('interrupted'), false);
  const resumed = await reviewRunCommand(root, options({ invoke: recordingInvoke([]), skipGate: true }));
  assert.equal(resumed.exitCode, 0, resumed.lines.join('\n'));
  assert.match(resumed.lines[0], /^REVIEW: run=2026-12-17-abcdef /u);
});

// --- Scheduled check ---

test('the scheduled check runs only when enabled, due, inside the window, and with room; otherwise it waits or postpones', async () => {
  const root = vault();
  const at = (iso) => () => new Date(iso);
  const run = (extra) => reviewCheckCommand(root, { runtime, sessionsFolder: sessions, invoke: recordingInvoke([]), concurrency: 2, readPlanUsage: noPlanUsage, ...extra });
  assert.match((await run({ clock: at('2026-12-17T10:00:00Z'), runGate: usageGate(10, 10) })).lines[0], /^REVIEW CHECK: DISABLED/u);
  updateConfig(root, (config) => { config.review = { enabled: true, gateCommand: ['gate'], checkpointBeforeApply: false }; });
  // Outside the window (the reset is two days away): waits and remembers the reset time.
  const early = await run({ clock: at('2026-12-16T09:00:00Z'), runGate: usageGate(10, 10) });
  assert.match(early.lines[0], /^REVIEW CHECK: WAITING the run window opens at /u);
  const stateFile = path.join(root, '.brain', 'runtime', 'state', 'review', 'state.json');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).usage.weeklyResetsAt, '2026-12-18T04:59:00.000Z');
  // The known reset spares the gate call until the window opens.
  const noGate = await run({ clock: at('2026-12-16T12:00:00Z'), runGate: async () => { throw new Error('gate must not run'); } });
  assert.match(noGate.lines[0], /^REVIEW CHECK: WAITING the run window opens/u);
  // Inside the window with a high 5-hour usage and hours left: waits for the next hourly check.
  const busy = await run({ clock: at('2026-12-17T09:00:00Z'), runGate: usageGate(75, 10) });
  assert.match(busy.lines[0], /^REVIEW CHECK: WAITING 5-hour usage 75%/u);
  // Not enough weekly room: postponed once per window, with a notice.
  const weekly = await run({ clock: at('2026-12-17T10:00:00Z'), runGate: usageGate(10, 90) });
  assert.match(weekly.lines[0], /^REVIEW CHECK: POSTPONED weekly usage 90% plus the run's estimated 8% reaches the 92% limit; next window from Thu 2026-12-24/u);
  const notice = JSON.parse(readFileSync(path.join(root, '.brain', 'runtime', 'state', 'review-notice.json'), 'utf8'));
  assert.equal(notice.kind, 'postponed');
  assert.match(notice.text, /^brain-review postponed: weekly usage 90%/u);
  await run({ clock: at('2026-12-17T11:00:00Z'), runGate: usageGate(10, 91) });
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).postponed.count, 1);
  // The next week's window postpones again: the notice asks to start it by hand.
  const second = await run({ clock: at('2026-12-24T10:00:00Z'), runGate: usageGate(10, 91, '2026-12-25T04:59:00Z') });
  assert.match(second.lines[0], /^REVIEW CHECK: POSTPONED/u);
  const twice = JSON.parse(readFileSync(path.join(root, '.brain', 'runtime', 'state', 'review-notice.json'), 'utf8'));
  assert.equal(twice.kind, 'postponed-twice');
  assert.match(twice.text, /postponed 2 times in a row .* Start it manually\? node \.brain\/runtime\/claude\/brain-claude\.mjs review run$/u);
  // With room it starts a scheduled run; afterwards it is not due for four weeks.
  const started = await run({ clock: at('2026-12-31T10:00:00Z'), runGate: usageGate(10, 20, '2027-01-01T04:59:00Z') });
  assert.equal(started.lines[0], 'REVIEW CHECK: STARTED');
  assert.match(started.lines[1], /^REVIEW: run=2026-12-31-/u);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(state.postponed, undefined);
  assert.equal(state.lastApplied.mode, 'scheduled');
  const later = await run({ clock: at('2027-01-07T10:00:00Z'), runGate: usageGate(10, 20, '2027-01-08T04:59:00Z') });
  assert.match(later.lines[0], /^REVIEW CHECK: NOT DUE before /u);
  const due = await run({ clock: at('2027-01-28T10:00:00Z'), runGate: usageGate(10, 20, '2027-01-29T04:59:00Z') });
  assert.equal(due.lines[0], 'REVIEW CHECK: STARTED');
});

test('the schedule is an hourly per-user task that never wakes the computer', () => {
  const windows = reviewScheduleDefinition({ root: 'C:\\Vault', platform: 'win32', nodePath: 'C:\\node\\node.exe' });
  assert.match(windows.taskName, /^\\FirstBrain\\FirstBrain review [a-f0-9]{8}$/u);
  assert.match(windows.register, /-RepetitionInterval \(New-TimeSpan -Hours 1\)/u);
  assert.match(windows.register, /brain-claude\.mjs" review check'/u);
  assert.match(windows.register, /-MultipleInstances IgnoreNew/u);
  assert.doesNotMatch(windows.register, /WakeToRun/u);
  const mac = reviewScheduleDefinition({ root: '/vault', platform: 'darwin', nodePath: '/usr/bin/node' });
  assert.match(mac.instructions[1], /<key>StartInterval<\/key><integer>3600<\/integer>/u);
  const linux = reviewScheduleDefinition({ root: '/vault', platform: 'linux', nodePath: '/usr/bin/node' });
  assert.match(linux.instructions[1], /^7 \* \* \* \* cd '\/vault' && .* review check/u);
});

test('the CLI runs a dry review through the Claude test double with isolated tool-less calls', () => {
  const root = vault();
  const queue = path.join(scratch, `queue-${counter}.json`);
  const log = path.join(scratch, `log-${counter}.jsonl`);
  writeFileSync(queue, JSON.stringify(Array.from({ length: 5 }, () => ({ proposals: [] }))));
  writeFileSync(log, '');
  // A missing test usage file stands in for the endpoint, so the built-in reader never reaches the network.
  const env = cleanEnv({ FIRSTBRAIN_TEST_CLAUDE_EXE: mockClaude, MOCK_CLAUDE_QUEUE: queue, MOCK_CLAUDE_LOG: log, FIRSTBRAIN_TEST_USAGE_FILE: path.join(scratch, 'no-usage.json') });
  const result = spawnSync(process.execPath, [brainClaude(root), 'review', 'run', '--dry-run', '--force', '--concurrency', '1', '--vault', root], { encoding: 'utf8', env, cwd: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^REVIEW DRY RUN: run=\S+ proposals=0 invalid=0 refuted=0 kept=0 would-apply=0 skipped=0 calls=5 /u);
  assert.match(result.stderr, /review: warning: usage unknown \(built-in-network\); starting anyway \(--force\)/u);
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.internal, '1');
    assert.deepEqual(call.args.slice(0, 5), ['-p', '--model', 'opus', '--effort', 'medium']);
    assert.ok(call.args.includes('--restricted'));
    assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
    assert.ok(call.args.includes('--json-schema'));
  }
  assert.deepEqual(calls.map((call) => call.input.task), ['threads', 'rules', 'projects', 'people', 'knowledge']);
  const usage = spawnSync(process.execPath, [brainClaude(root), 'review', 'run', '--gate', 'not json'], { encoding: 'utf8', env, cwd: root });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /--gate needs a JSON array/u);
  const statusRun = spawnSync(process.execPath, [brainClaude(root), 'review', 'status', '--vault', root], { encoding: 'utf8', env, cwd: root });
  assert.match(statusRun.stdout, /^REVIEW STATUS: scheduled=off every 28 days, window 24 h before the weekly reset, gate=built-in,/u);
  const schedule = spawnSync(process.execPath, [brainClaude(root), 'review', 'register-schedule', '--dry-run', '--vault', root], { encoding: 'utf8', env, cwd: root });
  assert.equal(schedule.status, 0);
  assert.match(schedule.stdout, process.platform === 'win32' ? /SCHEDULE: DRY RUN task=\\FirstBrain\\FirstBrain review [a-f0-9]{8} hourly/u : /SCHEDULE: NOT INSTALLED/u);
});
