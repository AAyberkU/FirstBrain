import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertSafePersistentText, boundedMemory } from '../../release/payload/.brain/runtime/index.mjs';
import { DORMANT_THREAD_DAYS } from '../../release/payload/.brain/runtime/automation.mjs';

const START = '<!-- firstbrain:generated-continuity:start -->';
const END = '<!-- firstbrain:generated-continuity:end -->';
const NOW = new Date(2026, 9, 20, 12, 0, 0);
const temporaryRoots = [];

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

function threadLine(id, text = `Thread ${id} is still open.`) {
  return `- \`${id}\` — ${text}`;
}

// A generated memory/recent-sessions.md with one block per [title, sentence] pair, newest first.
function recentSessions(sessions) {
  return [
    '# Recent Sessions', '', 'Human note outside the markers.', '', START,
    '## Automatically generated recent sessions', '',
    'Up to 10 sessions active from 2026-10-07 through 2026-10-20, newest first; sessions without facts, decisions, or thread updates are skipped.', '',
    ...sessions.flatMap(([title, sentence], index) => [
      `- 2026-10-20 · claude · ${title} · [[memory/daily/2026-10-20|daily]]`,
      `  ${sentence}`,
      `  Threads: \`thread-${index}\``,
    ]),
    END, '',
  ].join('\n');
}

function threads(lines) {
  return ['# Active Threads', '', 'Human note outside the markers.', '', START,
    '## Automatically generated active threads', '', 'Merged transactionally through validated event `e` on 2026-10-20.', '',
    ...lines, END, ''].join('\n');
}

// One generated daily entry body per touch list; `touches` are [id, operation] pairs in file order.
function daily(touches, noise = []) {
  return [
    '<!-- firstbrain:summary-entry:begin eventId=e sourceDigest=' + 'b'.repeat(64) + ' -->',
    '## Some session', '', '### Explicit facts', '', ...noise.map((id) => threadLine(id, 'open: listed under facts, not a touch.')), '',
    '### Thread updates', '', ...touches.map(([id, operation]) => (
      operation === 'resolve' ? `- \`${id}\` — resolved` : `- \`${id}\` — ${operation}: touched.`
    )),
    '<!-- firstbrain:summary-entry:end eventId=e sourceDigest=' + 'b'.repeat(64) + ' -->', '',
  ].join('\n');
}

async function vault({ recent, active, dailies = {} }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-continuity-'));
  temporaryRoots.push(root);
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  if (recent !== undefined) await writeFile(path.join(root, 'memory', 'recent-sessions.md'), recent);
  if (active !== undefined) await writeFile(path.join(root, 'memory', 'threads.md'), active);
  for (const [date, content] of Object.entries(dailies)) {
    await writeFile(path.join(root, 'memory', 'daily', `${date}.md`), content);
  }
  return { root, runtime: { assertSafePersistentText }, clock: () => NOW };
}

function threadSection(output) {
  const start = output.indexOf('## Active threads');
  assert.ok(start >= 0, 'thread section is missing');
  return output.slice(start).split('\n');
}

function listedIds(output) {
  return threadSection(output).slice(1).flatMap((line) => /^- `([^`]+)`/u.exec(line)?.[1] ?? []);
}

test('threads are injected even when the recent sessions fill their own per-file limit', async () => {
  const ctx = await vault({
    recent: recentSessions(Array.from({ length: 10 }, (_, index) => [`Session ${index}`, `${'S'.repeat(600)}.`])),
    active: threads([threadLine('fresh-thread')]),
    dailies: { '2026-10-19': daily([['fresh-thread', 'open']]) },
  });
  const output = await boundedMemory(ctx, ['recent-sessions.md', 'threads.md'], 9_000, { 'recent-sessions.md': 4_000 });
  assert.ok(output.length <= 9_000);
  assert.deepEqual(listedIds(output), ['fresh-thread']);
  const recentSection = output.slice(0, output.indexOf('\n\n## Active threads'));
  assert.ok(recentSection.length <= 4_000, 'the recent-sessions section exceeds its per-file limit');
  assert.ok((recentSection.match(/^- 2026-10-20 · /gmu) ?? []).length >= 4, 'too few whole sessions fit');
});

test('recent sessions are injected as whole session blocks without the generated heading or user text', async () => {
  const ctx = await vault({
    recent: recentSessions([['Newest work', 'The newest sentence.'], ['Older work', 'An older sentence.']]),
    active: threads([]),
  });
  const output = await boundedMemory(ctx, ['recent-sessions.md', 'threads.md'], 9_000, { 'recent-sessions.md': 4_000 });
  assert.equal(output, [
    '## Recent sessions, newest first (memory/recent-sessions.md)',
    '- 2026-10-20 · claude · Newest work · [[memory/daily/2026-10-20|daily]]',
    '  The newest sentence.',
    '  Threads: `thread-0`',
    '- 2026-10-20 · claude · Older work · [[memory/daily/2026-10-20|daily]]',
    '  An older sentence.',
    '  Threads: `thread-1`',
  ].join('\n'));
  // A session block that does not fit is left out whole, never cut after its first line.
  const tight = await boundedMemory(ctx, ['recent-sessions.md'], 9_000, { 'recent-sessions.md': 200 });
  assert.match(tight, /Threads: `thread-0`$/u);
  assert.doesNotMatch(tight, /Older work/u);
  // The empty generated list (a fresh vault) injects nothing.
  await writeFile(path.join(ctx.root, 'memory', 'recent-sessions.md'), [
    '# Recent Sessions', '', START, '## Automatically generated recent sessions', '',
    'No validated session with facts, decisions, or thread updates was found in `memory/daily/`.', END, '',
  ].join('\n'));
  assert.equal(await boundedMemory(ctx, ['recent-sessions.md'], 9_000), '');
});

test('active threads are ordered by their latest open or update, newest first', async () => {
  const ctx = await vault({
    active: threads(['alpha-one', 'beta-two', 'gamma-three', 'delta-four', 'never-touched'].map((id) => threadLine(id))),
    dailies: {
      '2026-10-12': daily([['gamma-three', 'open'], ['alpha-one', 'open']]),
      '2026-10-15': daily([['beta-two', 'open'], ['gamma-three', 'update']], ['delta-four']),
      '2026-10-18': daily([['alpha-one', 'resolve'], ['delta-four', 'open']]),
    },
  });
  const output = await boundedMemory(ctx, ['threads.md'], 8_000);
  // delta (10-18) > gamma (10-15, after beta) > beta (10-15) > alpha (10-12; resolve is not a touch).
  assert.deepEqual(listedIds(output), ['delta-four', 'gamma-three', 'beta-two', 'alpha-one']);
  assert.match(threadSection(output)[0], /newest first .*: 4 of 4 shown$/u);
  assert.match(output, /Dormant \(untouched ≥14 days, not resolved\): never \(1\) — 1 total;/u);
  assert.doesNotMatch(output, /Human note outside the markers/u);
});

test(`threads untouched for ${DORMANT_THREAD_DAYS} or more local days are dormant`, async () => {
  assert.equal(DORMANT_THREAD_DAYS, 14);
  const ctx = await vault({
    active: threads(['edge-recent', 'edge-dormant', 'old-dormant'].map((id) => threadLine(id))),
    dailies: {
      '2026-09-01': daily([['old-dormant', 'open']]),
      '2026-10-06': daily([['edge-dormant', 'update']]),
      '2026-10-07': daily([['edge-recent', 'open']]),
    },
  });
  const output = await boundedMemory(ctx, ['threads.md'], 8_000);
  assert.deepEqual(listedIds(output), ['edge-recent']);
  assert.match(output, /Dormant \(untouched ≥14 days, not resolved\): edge \(1\), old \(1\) — 2 total; read memory\/threads\.md when needed\.$/u);
});

test('the dormant line groups by first hyphen segment, largest first, and truncates to stay compact', async () => {
  const ids = [
    ...Array.from({ length: 5 }, (_, index) => `echo-rail-${index}`),
    ...Array.from({ length: 3 }, (_, index) => `brain-${index}`),
    'deskembed-one', 'deskembed-two', 'aaa-single',
    ...Array.from({ length: 60 }, (_, index) => `prefix${String(index).padStart(2, '0')}-thread`),
  ];
  const ctx = await vault({ active: threads(ids.map((id) => threadLine(id))) });
  const output = await boundedMemory(ctx, ['threads.md'], 8_000);
  const lines = threadSection(output);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /: 0 of 0 shown$/u);
  const dormant = lines[1];
  assert.ok(dormant.length <= 320, `dormant line has ${dormant.length} characters`);
  assert.match(dormant, /^Dormant \(untouched ≥14 days, not resolved\): echo \(5\), brain \(3\), deskembed \(2\), aaa \(1\), prefix00 \(1\), /u);
  assert.match(dormant, /, … — 71 total; read memory\/threads\.md when needed\.$/u);
});

test('every section fits its limit with whole lines and the dormant line always survives', async () => {
  const ids = Array.from({ length: 40 }, (_, index) => `recent-${String(index).padStart(2, '0')}`);
  const ctx = await vault({
    recent: recentSessions(Array.from({ length: 10 }, (_, index) => [`Session ${index}`, `Summary sentence ${index} with some detail.`])),
    active: threads([...ids.map((id, index) => threadLine(id, `${'x'.repeat(40 + index * 7)}.`)), threadLine('stale-thread')]),
    dailies: { '2026-10-19': daily(ids.map((id) => [id, 'update'])) },
  });
  for (const limit of [60, 150, 400, 1_000, 2_500, 4_000, 8_000]) {
    const output = await boundedMemory(ctx, ['recent-sessions.md', 'threads.md'], limit, { 'recent-sessions.md': Math.floor(limit / 2) });
    assert.ok(output.length <= limit, `output of ${output.length} exceeds ${limit}`);
    if (!output.includes('## Active threads')) continue;
    const lines = threadSection(output);
    for (const line of lines.slice(1)) {
      assert.ok(/^- `recent-\d\d` — x+\.$/u.test(line) || line.startsWith('Dormant ('), `cut or unexpected line: ${line.slice(0, 60)}`);
    }
    // The dormant line is kept whenever the section has room for it (it is always the last line).
    if (limit >= 400) assert.match(lines.at(-1), /^Dormant \(untouched ≥14 days, not resolved\): stale \(1\)/u);
  }
  const recentOnly = await boundedMemory(ctx, ['recent-sessions.md'], 300);
  assert.ok(recentOnly.length <= 300);
  assert.match(recentOnly, /Threads: `thread-\d+`$/u, 'a recent session was cut mid-block');
});

test('plain files are cut at line boundaries and a limit too small for a header yields nothing', async () => {
  const ctx = await vault({});
  await writeFile(path.join(ctx.root, 'memory', 'rules.md'), `# Rules\n${Array.from({ length: 100 }, (_, index) => `- Rule ${index}.`).join('\n')}\n`);
  const bounded = await boundedMemory(ctx, ['rules.md'], 8_000, 200);
  assert.ok(bounded.length <= 200);
  assert.match(bounded, /^## rules\.md\n# Rules\n/u);
  assert.match(bounded, /- Rule \d+\.$/u);
  assert.equal(await boundedMemory(ctx, ['rules.md'], 8), '');
  const full = await boundedMemory(ctx, ['rules.md'], 8_000, { 'rules.md': 4_500 });
  assert.match(full, /- Rule 99\.$/u);
});
