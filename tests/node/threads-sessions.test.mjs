// Summarizer thread context (every thread ID plus a relevant full-text subset), open-on-existing
// thread merging, and the deterministic memory/recent-sessions.md renderer. Every name, title, and
// thread below is synthetic.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';

const {
  AUTOMATION_LIMITS,
  RECENT_SESSION_LIMIT,
  RECENT_SESSION_THREAD_LIMIT,
  SUMMARY_SYSTEM,
  mergeActiveThreads,
  recentSessionsBody,
  recentSessionsContent,
  renderRecentSessions,
  summarizeSession,
  summarySessionIdentity,
  summaryThreadContext,
} = runtime;
const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const temporaryRoots = [];

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryVault() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-threads-'));
  temporaryRoots.push(root);
  await mkdir(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  return root;
}

const thread = (id, text = `Finish ${id}.`) => ({ id, text });

// One serialized daily entry in the runtime's exact format.
function entry({ eventId, title, prose = `${title} happened. More detail follows.`, facts = [], decisions = [], updates = [] }) {
  const digest = createDigest(eventId);
  const bullets = (items) => (items.length ? items.map((item) => `- ${item}`).join('\n') : '- None recorded');
  const updateLines = updates.length
    ? updates.map(([id, operation, text = 'Keep going.']) => (operation === 'resolve' ? `- \`${id}\` — resolved` : `- \`${id}\` — ${operation}: ${text}`)).join('\n')
    : '- No thread changes';
  return [
    `<!-- firstbrain:summary-entry:begin eventId=${eventId} sourceDigest=${digest} -->`,
    `## ${title}`, '', `- Event ID: \`${eventId}\``, `- Source digest: \`${digest}\``, '- Tags: none', '',
    prose, '', '### Explicit facts', '', bullets(facts), '', '### Decisions', '', bullets(decisions), '',
    '### Projects', '', '- None recorded', '', '### People', '', '- None recorded', '', '### Thread updates', '', updateLines,
    `<!-- firstbrain:summary-entry:end eventId=${eventId} sourceDigest=${digest} -->`, '',
  ].join('\n');
}

function createDigest(value) {
  let hex = '';
  for (const character of value) hex += character.charCodeAt(0).toString(16);
  return hex.repeat(64).slice(0, 64).replace(/[^a-f0-9]/gu, 'a');
}

const session = (name, part) => `claude:${name.repeat(64).slice(0, 64)}:${String(part).padStart(64, '0')}`;
const daily = (date, entries) => ({ date, content: `# Validated Session Summaries — ${date}\n\n${entries.join('\n')}` });

test('summary thread context lists every ID by recency and picks relevant full threads', () => {
  const threads = [
    thread('alpha-old-work'), thread('beta-recent-work'), thread('delta-untouched'),
    thread('firstbrain-source-sync-secrets-vault'), thread('pending-status-setup'),
    thread('zulu-harbor-migration', 'Move the harbor service.'), thread('zz-same-job'),
  ];
  // Touch order runs from the oldest to the newest touch.
  const touches = new Map([['alpha-old-work', '2026-10-01'], ['zulu-harbor-migration', '2026-10-02'], ['beta-recent-work', '2026-10-03']]);
  const context = summaryThreadContext(threads, {
    touches, jobTouched: ['zz-same-job'], text: 'We discussed the Harbor plan, the secrets of FirstBrain, and pending status setup.',
  });
  assert.deepEqual(context.existingThreadIds, [
    'zz-same-job', 'beta-recent-work', 'zulu-harbor-migration', 'alpha-old-work',
    'delta-untouched', 'firstbrain-source-sync-secrets-vault', 'pending-status-setup',
  ]);
  const ids = context.existingThreads.map((item) => item.id);
  // Same-job first; then token matches (more first: secrets+kilo+brain beats harbor), then recency.
  assert.deepEqual(ids.slice(0, 3), ['zz-same-job', 'firstbrain-source-sync-secrets-vault', 'zulu-harbor-migration']);
  assert.equal(context.existingThreads.find((item) => item.id === 'zulu-harbor-migration').text, 'Move the harbor service.');
  // Generic ID tokens never count as a topic match, so that thread only arrives with the recency fill.
  assert.equal(ids.at(-1), 'pending-status-setup');
});

test('a project the chunk mentions ranks its threads above incidental token matches', () => {
  const threads = [thread('video-publish-gate'), thread('harbor-tools-linear-sync'), thread('harbortools-setup')];
  const text = 'Continue HarborTools: the video publish step and the linear board.';
  const plain = summaryThreadContext(threads, { text });
  assert.deepEqual(plain.existingThreads.map((item) => item.id), ['harbor-tools-linear-sync', 'video-publish-gate', 'harbortools-setup']);
  const boosted = summaryThreadContext(threads, { text, projectNames: ['harbor-tools', 'other-project'] });
  assert.deepEqual(boosted.existingThreads.map((item) => item.id), ['harbor-tools-linear-sync', 'harbortools-setup', 'video-publish-gate']);
});

test('the ID list is cut from the least recent end and the full-text budget never drops same-job threads', () => {
  const threads = Array.from({ length: 50 }, (_, index) => thread(`thread-${String(index).padStart(2, '0')}`, 'x'.repeat(200)));
  const touches = new Map(threads.slice(0, 10).map((item) => [item.id, '2026-10-01']));
  const context = summaryThreadContext(threads, {
    touches, jobTouched: ['thread-45', 'thread-46'], text: 'unrelated words only', idCharacters: 2 + 12 * 20, threadCharacters: 500,
  });
  assert.equal(context.existingThreadIds.length, 20);
  assert.deepEqual(context.existingThreadIds.slice(0, 4), ['thread-46', 'thread-45', 'thread-09', 'thread-08']);
  assert.ok(JSON.stringify(context.existingThreadIds).length <= 2 + 12 * 20);
  // Both same-job threads exceed the 500-character budget together and are still included.
  assert.deepEqual(context.existingThreads.map((item) => item.id), ['thread-46', 'thread-45']);
});

test('opening an existing thread ID updates it; updates of unknown IDs are ignored; resolve matches only its ID', () => {
  const merged = mergeActiveThreads([{ id: 'alpha-thread', text: 'Old text.', lastEventId: 'e0', lastSourceDigest: '0'.repeat(64) }], [{
    eventId: 'e1', sourceDigest: '1'.repeat(64),
    threadUpdates: [
      { id: 'alpha-thread', operation: 'open', text: 'Reopened with new detail.' },
      { id: 'ghost-thread', operation: 'update', text: 'Never existed.' },
      { id: 'beta-thread', operation: 'open', text: 'New thread.' },
      { id: 'gamma-thread', operation: 'resolve', text: '' },
    ],
  }]);
  assert.deepEqual(merged, [
    { id: 'alpha-thread', text: 'Reopened with new detail.', lastEventId: 'e1', lastSourceDigest: '1'.repeat(64) },
    { id: 'beta-thread', text: 'New thread.', lastEventId: 'e1', lastSourceDigest: '1'.repeat(64) },
  ]);
});

test('the summary prompt keeps the people rules and adds the thread discipline rules', () => {
  for (const rule of [
    /existingThreadIds lists every active thread ID, most recently touched first/u,
    /Offers or suggestions the user has not accepted, and steps completed within this chunk, are not threads/u,
    /if one exists, update it with its exact ID instead/u,
    /"<project>-<topic>"/u,
    /Any ID in existingThreadIds may be updated or resolved/u,
    /another thread supersedes it/u,
    /Never omit, replace, or resolve an existing thread merely because this chunk does not mention it/u,
    /Never list AI agents, subagents, teammates, assistants, model names, bots/u,
    /Never output a credential value/u,
  ]) assert.match(SUMMARY_SYSTEM, rule);
});

test('summarizeSession sends every thread ID, carries same-job threads across chunks, and keeps the full list', async () => {
  const root = await temporaryVault();
  // 150 active threads; the alphabetical slice the old input used would end long before the z-threads.
  const threads = Array.from({ length: 150 }, (_, index) => thread(`topic${String(index).padStart(3, '0')}-work`, `Open work number ${index}.`));
  threads.push(thread('zulu-harbor-migration', 'Move the harbor service.'));
  await writeFile(path.join(root, '.brain', 'runtime', 'state', 'memory-dedup.json'), `${JSON.stringify({
    schemaVersion: 2, eventIds: {}, sourceDigests: {}, activeThreads: threads,
  }, null, 2)}\n`);
  await mkdir(path.join(root, 'projects'), { recursive: true });
  for (const name of ['Harbor Tools.md', '_index.md', 'Bad#Name.md', 'notes.txt']) await writeFile(path.join(root, 'projects', name), '# Note\n');
  const inputs = [];
  const responses = [
    { kind: 'summary', title: 'Harbor planning', summary: 'Harbor planning moved forward.', facts: ['A harbor fact.'], decisions: [], projects: [], people: [],
      threadUpdates: [{ id: 'harbor-tools-rollout', operation: 'open', text: 'Roll out the harbor tools.' }], tags: [] },
    { kind: 'summary', title: 'Harbor rollout', summary: 'The rollout continued.', facts: [], decisions: [], projects: [], people: [],
      threadUpdates: [{ id: 'topic000-work', operation: 'open', text: 'Reopened, now with detail.' }], tags: [] },
    { kind: 'no-content' },
  ];
  const ctx = {
    root, runtime,
    config: { automation: { maxChunksPerIdle: 8, compileValidatedMemory: false }, git: { automaticCheckpoint: false } },
    limits: { ...AUTOMATION_LIMITS, sourceCharacters: 60 },
    clock: () => new Date(2026, 9, 25, 10, 0, 0),
    invoke: async (_kind, _system, input) => { inputs.push(input); return JSON.stringify(responses[inputs.length - 1] ?? { kind: 'no-content' }); },
  };
  const result = await summarizeSession(ctx, {
    sessionKey: 'thread-session', eventPrefix: 'claude',
    loadMessages: async () => [
      { role: 'user', text: 'Plan the Harbor migration and the harbor tools rollout now.', messageDigest: 'm1' },
      { role: 'assistant', text: 'The harbor tools rollout is planned for the next session.', messageDigest: 'm2' },
      { role: 'user', text: 'Nothing else to add today, thanks for the help with it.', messageDigest: 'm3' },
    ],
  });
  assert.equal(result.summarized, 2);
  assert.ok(inputs.length >= 3);
  for (const input of inputs) {
    assert.deepEqual(Object.keys(input), ['projectNames', 'existingThreadIds', 'existingThreads', 'messages']);
    assert.deepEqual(input.projectNames, ['harbor-tools']);
    assert.ok(JSON.stringify(input.existingThreadIds).length <= AUTOMATION_LIMITS.existingThreadIdCharacters);
    assert.ok(input.existingThreads.reduce((total, item) => total + item.id.length + item.text.length, 0) <= AUTOMATION_LIMITS.existingThreadCharacters + 200);
  }
  assert.equal(inputs[0].existingThreadIds.length, 151);
  assert.ok(inputs[0].existingThreadIds.includes('zulu-harbor-migration'));
  // The chunk names the harbor, so the late-alphabet thread arrives with its full text.
  assert.equal(inputs[0].existingThreads[0].id, 'zulu-harbor-migration');
  // The thread opened by chunk one leads both lists of chunk two, with its text.
  assert.equal(inputs[1].existingThreadIds[0], 'harbor-tools-rollout');
  assert.deepEqual(inputs[1].existingThreads[0], { id: 'harbor-tools-rollout', text: 'Roll out the harbor tools.' });
  assert.equal(inputs[1].existingThreadIds.length, 152);
  assert.deepEqual(inputs[2].existingThreadIds.slice(0, 2), ['topic000-work', 'harbor-tools-rollout']);
  assert.equal(inputs[2].existingThreads.find((item) => item.id === 'topic000-work').text, 'Reopened, now with detail.');
  // The persisted state keeps every thread (no truncation) and the reopened thread's new text.
  const state = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'memory-dedup.json'), 'utf8'));
  assert.equal(state.activeThreads.length, 152);
  assert.equal(state.activeThreads.find((item) => item.id === 'topic000-work').text, 'Reopened, now with detail.');
  const recent = await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8');
  assert.match(recent, /^- 2026-10-25 · claude · Harbor planning → Harbor rollout \(2 parts\) · \[\[memory\/daily\/2026-10-25\|daily\]\]\n {2}The rollout continued\.\n {2}Threads: `topic000-work`, `harbor-tools-rollout`$/mu);
  await assert.rejects(readFile(path.join(root, 'memory', 'last-session.md')), /ENOENT/u);
});

test('recent sessions group entries by session with first and last titles, part counts, and daily links', () => {
  const body = recentSessionsBody([
    daily('2026-10-23', [
      entry({ eventId: session('a', 1), title: 'Alpha start', facts: ['Fact.'], updates: [['alpha-one', 'open']] }),
      entry({ eventId: session('b', 1), title: 'Beta only', prose: 'Beta did one thing! Then another.', decisions: ['Decide.'] }),
    ]),
    daily('2026-10-24', [
      entry({ eventId: session('a', 2), title: 'Alpha middle', updates: [['alpha-two', 'update'], ['alpha-one', 'resolve']] }),
      entry({ eventId: session('c', 1), title: 'Empty chat' }),
      entry({ eventId: session('a', 3), title: 'Alpha end', prose: 'Alpha wrapped up the work. It is done.' }),
    ]),
  ]);
  const lines = body.split('\n');
  assert.equal(lines[0], '## Automatically generated recent sessions');
  assert.match(lines[2], /^Up to 10 sessions active from 2026-10-11 through 2026-10-24, newest first;/u);
  assert.deepEqual(lines.slice(4), [
    '- 2026-10-24 · claude · Alpha start → Alpha end (3 parts) · [[memory/daily/2026-10-24|daily]]',
    '  Alpha wrapped up the work.',
    '  Threads: `alpha-two`',
    '- 2026-10-23 · claude · Beta only · [[memory/daily/2026-10-23|daily]]',
    '  Beta did one thing!',
  ]);
  // The session without facts, decisions, or thread updates is skipped.
  assert.doesNotMatch(body, /Empty chat/u);
});

test('recent sessions cap sessions, thread IDs, and sentences, and use a date-anchored window', () => {
  const many = Array.from({ length: 13 }, (_, index) => entry({
    eventId: session(String.fromCharCode(100 + index), 1), title: `Session ${index}`, facts: ['Fact.'],
    updates: index === 12 ? Array.from({ length: 7 }, (_, item) => [`thread-${item}`, 'open']) : [],
    prose: index === 12 ? `${'word '.repeat(80)}end.` : `Session ${index} sentence.`,
  }));
  const old = entry({ eventId: session('o', 1), title: 'Outside the window', facts: ['Fact.'] });
  const body = recentSessionsBody([daily('2026-09-01', [old]), daily('2026-10-20', many)]);
  const heads = body.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(heads.length, RECENT_SESSION_LIMIT);
  assert.equal(heads[0], '- 2026-10-20 · claude · Session 12 · [[memory/daily/2026-10-20|daily]]');
  assert.equal(heads.at(-1), '- 2026-10-20 · claude · Session 3 · [[memory/daily/2026-10-20|daily]]');
  assert.doesNotMatch(body, /Outside the window/u);
  const threads = /^ {2}Threads: (.+)$/mu.exec(body)[1].split(', ');
  assert.equal(threads.length, RECENT_SESSION_THREAD_LIMIT);
  assert.deepEqual(threads, ['`thread-6`', '`thread-5`', '`thread-4`', '`thread-3`', '`thread-2`']);
  const sentence = body.split('\n')[5];
  assert.ok(sentence.length <= 2 + 220, `sentence has ${sentence.length} characters`);
  assert.match(sentence, /^ {2}word word .*…$/u);
  // Identical inputs render identical bytes, whatever the clock says.
  assert.equal(recentSessionsBody([daily('2026-10-20', many), daily('2026-09-01', [old])]), body);
});

test('recent sessions treat other event ID shapes as single sessions and skip unparseable daily files', () => {
  assert.deepEqual(summarySessionIdentity('kilo:abc:def'), { key: 'kilo:abc', harness: 'kilo' });
  assert.deepEqual(summarySessionIdentity('event-1'), { key: 'event:event-1', harness: '' });
  assert.deepEqual(summarySessionIdentity('legacy:one'), { key: 'event:legacy:one', harness: 'legacy' });
  const body = recentSessionsBody([
    daily('2026-10-20', [entry({ eventId: 'event-1', title: 'Legacy one', facts: ['Fact.'] }), entry({ eventId: 'event-2', title: 'Legacy two', facts: ['Fact.'] })]),
    { date: '2026-10-21', content: '<!-- firstbrain:summary-entry:begin eventId=broken sourceDigest=' + 'a'.repeat(64) + ' -->\n## Broken\n' },
  ]);
  assert.match(body, /^- 2026-10-20 · Legacy two · \[\[memory\/daily\/2026-10-20\|daily\]\]$/mu);
  assert.match(body, /^- 2026-10-20 · Legacy one · /mu);
  assert.match(recentSessionsBody([]), /No validated session with facts, decisions, or thread updates was found/u);
  // Text outside the generated markers is kept on rewrite.
  const first = recentSessionsContent('', body);
  assert.match(first, /^# Recent Sessions\n/u);
  const edited = first.replace('# Recent Sessions', '# Recent Sessions\n\nUser note.');
  assert.match(recentSessionsContent(edited, recentSessionsBody([])), /User note\.[\s\S]*No validated session/u);
});

test('the data-step renderer prints exactly the runtime rendering and writes nothing', async () => {
  const root = await temporaryVault();
  await writeFile(path.join(root, 'memory', 'daily', '2026-10-20.md'), daily('2026-10-20', [
    entry({ eventId: session('r', 1), title: 'Renderer check', facts: ['Fact.'], updates: [['renderer-thread', 'open']] }),
  ]).content);
  const before = await readdir(path.join(root, 'memory'));
  const output = execFileSync(process.execPath, [path.join(packageRoot, 'scripts', 'lib', 'recent-sessions-step.mjs'), root], { encoding: 'utf8' });
  const rendered = Buffer.from(output.trim(), 'base64').toString('utf8');
  assert.equal(rendered, await renderRecentSessions(root));
  assert.match(rendered, /^- 2026-10-20 · claude · Renderer check · \[\[memory\/daily\/2026-10-20\|daily\]\]$/mu);
  assert.deepEqual(await readdir(path.join(root, 'memory')), before);
  assert.throws(() => execFileSync(process.execPath, [path.join(packageRoot, 'scripts', 'lib', 'recent-sessions-step.mjs'), 'relative'], { stdio: 'pipe' }));
});
