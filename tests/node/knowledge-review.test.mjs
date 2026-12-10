// Manual knowledge review (`.brain/runtime/knowledge-review.mjs`), compiled-body normalization, the
// compile prompt's consolidation rules, and the `knowledge-duplicate-sections` data-step renderer.
// Every note below is synthetic.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import {
  REVIEW_OPERATION_LIMIT,
  ReviewInputError,
  applyKnowledgeReview,
  main,
  normalizeReview,
  planKnowledgeReview,
} from '../../release/payload/.brain/runtime/knowledge-review.mjs';

const {
  COMPILE_SYSTEM, PACKAGE_VERSION, digest, inspectCompiledKnowledge, normalizeCompiledKnowledgeBody, persistCompiledKnowledge,
  persistKnowledgeReview, readCompiledKnowledgeArticle, readProcessedDailyLedger, withoutDuplicatedRuntimeSections,
} = runtime;
const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const payload = path.join(packageRoot, 'release', 'payload');
const temporaryRoots = [];
const clock = () => new Date(2026, 9, 25, 12, 0, 0);
const DATE = '2026-10-25';
const D = Array.from({ length: 8 }, (_, index) => digest(`synthetic-source-${index}`));
const LEDGER = path.join('memory', 'processed-daily.json');

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

function noteMarkdown({ title, body, sourceDigests, tags = [] }, date = DATE) {
  return [
    '---', `title: ${JSON.stringify(title)}`, `updated: ${date}`, 'type: compiled-knowledge',
    `source-digests: [${sourceDigests.map((item) => JSON.stringify(item)).join(', ')}]`,
    `tags: [${tags.map((item) => JSON.stringify(item)).join(', ')}]`, '---', '', `# ${title}`, '', body, '',
    '## Source digests', '', ...sourceDigests.map((item) => `- \`${item}\``), '',
  ].join('\n');
}

const harborAlpha = { slug: 'harbor-alpha', title: 'Harbor alpha', body: 'Harbor alpha uses a blue crane.\n\nIt opened in spring.', sourceDigests: [D[0], D[1]], tags: ['harbor'] };
const harborBeta = { slug: 'harbor-beta', title: 'Harbor beta', body: 'Harbor beta keeps a night shift.', sourceDigests: [D[2]], tags: ['harbor', 'shift'] };
const lighthouse = { slug: 'lighthouse', title: 'Lighthouse', body: 'The lighthouse lamp is green.', sourceDigests: [D[3]], tags: [] };

// A vault with the payload runtime, a ledger that records D[0..5], and the given notes (written in the
// runtime's exact layout and linked from the index the way compilation links them).
async function createVault(notes = [harborAlpha, harborBeta, lighthouse], { recorded = D.slice(0, 6) } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-knowledge-review-'));
  temporaryRoots.push(root);
  await cp(path.join(payload, '.brain', 'runtime'), path.join(root, '.brain', 'runtime'), { recursive: true });
  await mkdir(path.join(root, '.brain', 'managed'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await mkdir(path.join(root, 'workspace'), { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Fixture instructions\n');
  await writeFile(path.join(root, '.firstbrain-version'), `${PACKAGE_VERSION}\n`);
  await writeFile(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*', '# firstbrain:workspace-independent:start', '# firstbrain:workspace-independent:end', '',
  ].join('\n'));
  await cp(path.join(payload, '.brain', 'config.json'), path.join(root, '.brain', 'config.json'));
  await writeFile(path.join(root, '.brain', 'managed', 'installed-manifest.json'), `${JSON.stringify({ schemaVersion: 1, package: 'firstbrain', version: PACKAGE_VERSION, files: [] })}\n`);
  await writeFile(path.join(root, LEDGER), `${JSON.stringify({
    $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1,
    processed: [
      ...recorded.map((sourceDigest, index) => ({ eventId: `claude:fixture-session:part-${index}`, sourceDigest })),
      // Bulk thread-review pairs are never knowledge provenance.
      { eventId: `review:${'a'.repeat(64)}:${'b'.repeat(64)}`, sourceDigest: D[7] },
    ],
  }, null, 2)}\n`);
  const links = [];
  for (const note of notes) {
    await writeFile(path.join(root, 'knowledge', 'concepts', `${note.slug}.md`), noteMarkdown(note));
    links.push(`- [${note.title}](concepts/${note.slug}.md)`, '');
  }
  await writeFile(path.join(root, 'knowledge', 'index.md'), ['# Knowledge Index', '', '## Concepts', '', ...links, '## Connections', ''].join('\n'));
  const config = JSON.parse(await readFile(path.join(root, '.brain', 'config.json'), 'utf8'));
  return { root, config, options: { config, clock } };
}

async function snapshot(root) {
  const files = new Map();
  async function walk(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, item.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (relative === '.brain/runtime/state/locks') continue;
      if (item.isDirectory()) await walk(absolute);
      else files.set(relative, await readFile(absolute, 'utf8'));
    }
  }
  await walk(root);
  return files;
}

const notePath = (root, slug) => path.join(root, 'knowledge', 'concepts', `${slug}.md`);
const readNote = (root, slug) => readFile(notePath(root, slug), 'utf8');
const readIndex = (root) => readFile(path.join(root, 'knowledge', 'index.md'), 'utf8');
const indexLinks = (text) => text.split('\n').filter((line) => line.startsWith('- [')).sort();
const upsert = (article) => ({ type: 'upsert-knowledge', article });
const retire = (slug) => ({ type: 'retire-knowledge', slug });

const merged = {
  slug: 'harbor-operations', title: 'Harbor operations',
  body: 'The harbor uses a blue crane and keeps a night shift.', sourceDigests: [D[0], D[1], D[2]], tags: ['harbor'],
};
const mergeReview = { title: 'Merge harbor notes', operations: [upsert(merged), retire('harbor-alpha'), retire('harbor-beta')] };

test('plan validates the review, reports every change, and writes nothing', async () => {
  const { root, options } = await createVault();
  const before = await snapshot(root);
  const report = await planKnowledgeReview(root, mergeReview, options);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(report.mode, 'plan');
  assert.match(report.planDigest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(report.requested, { operations: 3, upserts: 1, retires: 2 });
  assert.deepEqual(report.changes, { created: 1, updated: 0, retired: 2, unchanged: 0 });
  assert.deepEqual([report.notesBefore, report.notesAfter], [3, 2]);
  assert.deepEqual(report.created, ['harbor-operations']);
  assert.deepEqual(report.retired, ['harbor-alpha', 'harbor-beta']);
  assert.deepEqual(report.droppedDigests, []);
  assert.equal(report.written, false);
  assert.deepEqual([...report.paths].sort(), ['knowledge/concepts/harbor-alpha.md', 'knowledge/concepts/harbor-beta.md', 'knowledge/concepts/harbor-operations.md', 'knowledge/index.md']);
  // The plan digest depends only on the file and the touched notes.
  assert.equal((await planKnowledgeReview(root, mergeReview, options)).planDigest, report.planDigest);
});

test('apply merges two notes into one, retires the sources, keeps the ledger, and the undo review restores the exact notes', async () => {
  const { root, options } = await createVault();
  const before = await snapshot(root);
  const undoPath = path.join(root, '..', `${path.basename(root)}-undo.json`);
  temporaryRoots.push(undoPath);
  const report = await applyKnowledgeReview(root, mergeReview, { ...options, undoPath });
  assert.equal(report.written, true);
  assert.equal(report.undoPath, undoPath);
  const created = await readNote(root, 'harbor-operations');
  assert.deepEqual(inspectCompiledKnowledge(created).sourceDigests, [D[0], D[1], D[2]]);
  assert.match(created, /^updated: 2026-10-25$/mu);
  await assert.rejects(readNote(root, 'harbor-alpha'), /ENOENT/u);
  await assert.rejects(readNote(root, 'harbor-beta'), /ENOENT/u);
  assert.equal(await readNote(root, 'lighthouse'), before.get('knowledge/concepts/lighthouse.md'));
  const index = await readIndex(root);
  assert.deepEqual(indexLinks(index), ['- [Harbor operations](concepts/harbor-operations.md)', '- [Lighthouse](concepts/lighthouse.md)']);
  assert.doesNotMatch(index, /\n\n\n/u, 'retired links must not leave doubled blank lines');
  assert.equal(await readFile(path.join(root, LEDGER), 'utf8'), before.get('memory/processed-daily.json'));

  const undo = JSON.parse(await readFile(undoPath, 'utf8'));
  assert.deepEqual(undo, {
    title: 'Undo: Merge harbor notes',
    operations: [upsert(harborAlpha), upsert(harborBeta), retire('harbor-operations')],
  });
  const reverted = await applyKnowledgeReview(root, undo, options);
  assert.deepEqual(reverted.changes, { created: 2, updated: 0, retired: 1, unchanged: 0 });
  const after = await snapshot(root);
  for (const [relative, content] of before) {
    if (relative === 'knowledge/index.md') continue;
    assert.equal(after.get(relative), content, relative);
  }
  await assert.rejects(readNote(root, 'harbor-operations'), /ENOENT/u);
  // The index holds the same links; recreated links are appended at the end of the list.
  assert.deepEqual(indexLinks(await readIndex(root)), indexLinks(before.get('knowledge/index.md')));
});

test('updating an existing note writes exactly the cited digests, skips unchanged upserts, and undo restores the prior digests', async () => {
  const { root, options } = await createVault();
  const original = await readNote(root, 'harbor-alpha');
  const undoPath = path.join(root, '..', `${path.basename(root)}-undo-update.json`);
  temporaryRoots.push(undoPath);
  const report = await applyKnowledgeReview(root, {
    title: 'Fold beta into alpha',
    operations: [
      upsert({ ...harborAlpha, title: 'Harbor', body: 'The harbor uses a blue crane and keeps a night shift.', sourceDigests: [D[0], D[1], D[2]] }),
      retire('harbor-beta'),
      upsert(lighthouse),
    ],
  }, { ...options, undoPath });
  assert.deepEqual(report.changes, { created: 0, updated: 1, retired: 1, unchanged: 1 });
  assert.deepEqual(report.unchanged, ['lighthouse']);
  assert.deepEqual(inspectCompiledKnowledge(await readNote(root, 'harbor-alpha')).sourceDigests, [D[0], D[1], D[2]]);
  assert.deepEqual(indexLinks(await readIndex(root)), ['- [Harbor](concepts/harbor-alpha.md)', '- [Lighthouse](concepts/lighthouse.md)']);
  const undo = JSON.parse(await readFile(undoPath, 'utf8'));
  assert.deepEqual(undo.operations.map((item) => item.article?.slug ?? item.slug), ['harbor-alpha', 'harbor-beta']);
  await applyKnowledgeReview(root, undo, options);
  assert.equal(await readNote(root, 'harbor-alpha'), original);
  assert.deepEqual(indexLinks(await readIndex(root)), ['- [Harbor alpha](concepts/harbor-alpha.md)', '- [Harbor beta](concepts/harbor-beta.md)', '- [Lighthouse](concepts/lighthouse.md)']);
});

test('invented, review-only, and unrecorded source digests are rejected before anything is written', async () => {
  const { root, options } = await createVault();
  const before = await snapshot(root);
  const invented = digest('never-recorded');
  for (const sourceDigests of [[D[0], invented], [D[7]]]) {
    const value = { title: 'Bad provenance', operations: [upsert({ ...merged, sourceDigests })] };
    await assert.rejects(planKnowledgeReview(root, value, options), (error) => error instanceof ReviewInputError && /not recorded provenance/u.test(error.message));
    await assert.rejects(applyKnowledgeReview(root, value, options), /not recorded provenance/u);
  }
  // The store refuses the same input on its own.
  await assert.rejects(persistKnowledgeReview(root, [upsert({ ...merged, sourceDigests: [invented] })], { preconditions: new Map() }), /not recorded provenance/u);
  assert.deepEqual(await snapshot(root), before);
  // A digest held only by a current note (not in the ledger) is accepted.
  const { root: other, options: otherOptions } = await createVault([{ ...lighthouse, sourceDigests: [D[6]] }], { recorded: [D[0]] });
  const report = await planKnowledgeReview(other, { title: 'Note-held digest', operations: [upsert({ ...merged, sourceDigests: [D[6], D[0]] })] }, otherOptions);
  assert.equal(report.changes.created, 1);
});

test('a note that changed after plan or after the snapshot fails the apply', async () => {
  const { root, options } = await createVault();
  const plan = await planKnowledgeReview(root, mergeReview, options);
  // A compile rewrites a touched note between plan and apply.
  await writeFile(notePath(root, 'harbor-beta'), noteMarkdown({ ...harborBeta, body: 'Harbor beta now keeps two night shifts.' }));
  const changed = await snapshot(root);
  await assert.rejects(applyKnowledgeReview(root, mergeReview, { ...options, expectPlan: plan.planDigest }), /plan digest is now [a-f0-9]{64}, not [a-f0-9]{64}/u);
  assert.deepEqual(await snapshot(root), changed);
  // Without --expect-plan the apply is planned against the current bytes.
  const report = await applyKnowledgeReview(root, mergeReview, options);
  assert.notEqual(report.planDigest, plan.planDigest);

  // Store-level preconditions: stale hashes for an update or a retirement, or a vanished note, fail.
  const { root: second } = await createVault();
  const before = await snapshot(second);
  const stale = new Map([['harbor-alpha', { contentSha256: '0'.repeat(64) }]]);
  await assert.rejects(persistKnowledgeReview(second, [upsert({ ...harborAlpha, body: 'Changed.' })], { preconditions: stale }), /precondition changed/u);
  await assert.rejects(persistKnowledgeReview(second, [retire('harbor-alpha')], { preconditions: stale }), /precondition changed/u);
  await assert.rejects(persistKnowledgeReview(second, [upsert({ ...harborAlpha, slug: 'vanished', title: 'Vanished' })], { preconditions: new Map([['vanished', { contentSha256: '1'.repeat(64) }]]) }), /precondition changed/u);
  await assert.rejects(persistKnowledgeReview(second, [upsert({ ...harborAlpha, body: 'No context.' })], { preconditions: new Map() }), /not supplied in full context/u);
  assert.deepEqual(await snapshot(second), before);
});

test('title collisions with remaining notes, missing retirements, and invalid files are rejected with every problem', async () => {
  const { root, options } = await createVault();
  await writeFile(notePath(root, 'user-owned'), '# A user note\n');
  const before = await snapshot(root);
  await assert.rejects(planKnowledgeReview(root, {
    title: 'Bad review',
    operations: [
      upsert({ ...merged, title: '  LIGHTHOUSE ' }),
      retire('ghost-note'),
      upsert({ ...harborBeta, slug: 'user-owned', title: 'User owned' }),
    ],
  }, options), (error) => error instanceof ReviewInputError
    && error.problems.some((item) => /title "lighthouse" would be shared by lighthouse, harbor-operations/u.test(item))
    && error.problems.some((item) => /operations\[1\] \(ghost-note\): cannot retire a slug that does not exist/u.test(item))
    && error.problems.some((item) => /operations\[2\] \(user-owned\): .*not an automation-owned compiled note/u.test(item)));
  assert.deepEqual(await snapshot(root), before);
  // The store rejects a new slug that takes a remaining note's title on its own.
  await assert.rejects(persistKnowledgeReview(root, [upsert({ ...merged, title: 'Lighthouse' })], { preconditions: new Map() }), /conflicts with existing catalog identity/u);
  // Taking the title of a note the same review retires, or swapping a title away, is allowed.
  const taken = await applyKnowledgeReview(root, { title: 'Rename', operations: [upsert({ ...merged, slug: 'lighthouse-tower', title: 'Lighthouse' }), retire('lighthouse')] }, options);
  assert.equal(taken.changes.created, 1);
  assert.deepEqual(indexLinks(await readIndex(root)).filter((line) => /Lighthouse/u.test(line)), ['- [Lighthouse](concepts/lighthouse-tower.md)']);
});

test('malformed review files are rejected with every problem listed', () => {
  for (const [value, pattern] of [
    [[], /must be a JSON object/u],
    [{ title: 'Review', operations: [], extra: true }, /unexpected field\(s\): extra[\s\S]*operations must be an array/u],
    [{ title: 'Two\nlines', operations: [retire('a')] }, /title must be/u],
    [{ title: 'Review', operations: Array.from({ length: REVIEW_OPERATION_LIMIT + 1 }, (_, index) => retire(`n-${index}`)) }, /operations must be an array of 1 to 2000/u],
    [{ title: 'Review', operations: [{ type: 'upsert-person', person: {} }] }, /type must be upsert-knowledge or retire-knowledge/u],
    [{ title: 'Review', operations: [retire('Bad Slug')] }, /operations\[0\] \(Bad Slug\): slug has an invalid format/u],
    [{ title: 'Review', operations: [{ type: 'retire-knowledge', slug: 'a', sourceDigests: [] }] }, /Unexpected fields/u],
    [{ title: 'Review', operations: [upsert({ ...merged, sourceDigests: [] })] }, /sourceDigests must not be empty/u],
    [{ title: 'Review', operations: [retire('dup'), upsert({ ...merged, slug: 'dup' })] }, /slug dup appears more than once/u],
    [{ title: 'Review', operations: [upsert({ ...merged, body: 'User: hi. Assistant: hello.' })] }, /transcript-shaped/u],
    [{ title: 'Review', operations: [upsert({ ...merged, body: 'token sk-abcdefghijklmnopqrstuvwxyz123456' })] }, /credential/u],
  ]) {
    assert.throws(() => normalizeReview(value), (error) => error instanceof ReviewInputError && pattern.test(error.message), JSON.stringify(value).slice(0, 120));
  }
  // Vault mode redacts a credential value instead of rejecting it.
  const redacted = normalizeReview({ title: 'Review', operations: [upsert({ ...merged, body: 'token sk-abcdefghijklmnopqrstuvwxyz123456' })] }, { secretsMode: 'vault' });
  assert.equal(redacted.operations[0].article.body, `token ${runtime.SECRET_REFERENCE}`);
});

test('a duplicated title heading and a model-written Source digests section are stripped from persisted bodies', async () => {
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', '# Harbor alpha\n\nBody text.\n\n## Source digests\n\n- `x`\n'), 'Body text.');
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', '#   harbor   ALPHA  \r\n\r\nBody text.'), 'Body text.');
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', '# Harbor alpha\n# Harbor alpha\n\nBody.'), 'Body.');
  // Other headings, a non-trailing section, and a heading that is the whole body are kept.
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', '# Another title\n\nBody.'), '# Another title\n\nBody.');
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', 'Body.\n\n## Source digests\n\nNotes.\n\n## Later\n\nMore.'), 'Body.\n\n## Source digests\n\nNotes.\n\n## Later\n\nMore.');
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', 'Body.\n\n## Source digests\n\n### Detail\n\n- `x`'), 'Body.');
  assert.equal(normalizeCompiledKnowledgeBody('Harbor alpha', '# Harbor alpha'), '# Harbor alpha');

  // A review upsert and a compile upsert both persist the normalized body inside the runtime layout.
  const { root, options } = await createVault();
  await applyKnowledgeReview(root, { title: 'Normalize', operations: [upsert({ ...merged, body: `# Harbor operations\n\n${merged.body}\n\n## Source digests\n\n- \`${D[0]}\`` })] }, options);
  const reviewed = await readNote(root, 'harbor-operations');
  assert.equal(reviewed, noteMarkdown(merged));
  assert.equal(readCompiledKnowledgeArticle(reviewed).body, merged.body);
  await persistCompiledKnowledge(root, { slug: 'compiled-one', title: 'Compiled one', body: '# Compiled one\n\nCompiled body.', sourceDigests: [D[4]], tags: [] });
  const compiled = await readNote(root, 'compiled-one');
  assert.equal((compiled.match(/^# Compiled one$/gmu) ?? []).length, 1);
  assert.equal((compiled.match(/^## Source digests$/gmu) ?? []).length, 1);
  inspectCompiledKnowledge(compiled);
});

test('apply refuses while a compile holds the plugin-compile lock and writes nothing', async () => {
  const { root, options } = await createVault();
  const before = await snapshot(root);
  const lock = await runtime.acquireFileLock(root, 'plugin-compile');
  try {
    await assert.rejects(applyKnowledgeReview(root, mergeReview, options), /a compile is running/u);
  } finally {
    await lock.release();
  }
  assert.deepEqual(await snapshot(root), before);
  // Plan is read-only and still runs.
  assert.equal((await planKnowledgeReview(root, mergeReview, options)).changes.retired, 2);
});

test('--undo is refused when a prior digest would no longer be recorded anywhere', async () => {
  // D[6] is held only by harbor-beta, not by the ledger; the merge below drops it.
  const { root, options } = await createVault([harborAlpha, { ...harborBeta, sourceDigests: [D[6]] }]);
  const value = { title: 'Lossy merge', operations: [upsert({ ...merged, sourceDigests: [D[0], D[1]] }), retire('harbor-alpha'), retire('harbor-beta')] };
  const plan = await planKnowledgeReview(root, value, options);
  assert.deepEqual(plan.droppedDigests, [D[6]]);
  assert.deepEqual(plan.unrecordedDigests, [D[6]]);
  const before = await snapshot(root);
  const undoPath = path.join(root, '..', `${path.basename(root)}-lossy-undo.json`);
  temporaryRoots.push(undoPath);
  await assert.rejects(applyKnowledgeReview(root, value, { ...options, undoPath }), /--undo could not restore 1 source digest/u);
  assert.deepEqual(await snapshot(root), before);
  await assert.rejects(readFile(undoPath), /ENOENT/u);
  // Without --undo the merge is allowed and reported.
  assert.equal((await applyKnowledgeReview(root, value, options)).written, true);
});

test('a 400-operation review persists in one transaction and its undo reverses it', async () => {
  const { root, options } = await createVault([lighthouse]);
  const notes = Array.from({ length: 400 }, (_, index) => ({
    slug: `bulk-note-${String(index).padStart(3, '0')}`, title: `Bulk note ${index}`, body: `Bulk fact ${index}.`, sourceDigests: [D[index % 5]], tags: ['bulk'],
  }));
  const undoPath = path.join(root, '..', `${path.basename(root)}-bulk-undo.json`);
  temporaryRoots.push(undoPath);
  const started = Date.now();
  const report = await applyKnowledgeReview(root, { title: 'Bulk', operations: notes.map(upsert) }, { ...options, undoPath });
  assert.equal(report.changes.created, 400);
  assert.equal(report.paths.length, 401);
  assert.equal(indexLinks(await readIndex(root)).length, 401);
  assert.equal((await readdir(path.join(root, '.brain', 'runtime', 'state', 'transactions')).catch(() => [])).length, 0);
  const reverted = await applyKnowledgeReview(root, JSON.parse(await readFile(undoPath, 'utf8')), options);
  assert.equal(reverted.changes.retired, 400);
  assert.deepEqual(await readdir(path.join(root, 'knowledge', 'concepts')), ['lighthouse.md']);
  assert.deepEqual(indexLinks(await readIndex(root)), ['- [Lighthouse](concepts/lighthouse.md)']);
  assert.ok(Date.now() - started < 120_000, `bulk review took ${Date.now() - started} ms`);
});

test('the CLI plans and applies from the vault root and exits non-zero on bad input', async () => {
  const { root } = await createVault();
  const script = path.join('.brain', 'runtime', 'knowledge-review.mjs');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  await writeFile(path.join(root, 'review.json'), `﻿${JSON.stringify(mergeReview)}`);
  await writeFile(path.join(root, 'bad.json'), JSON.stringify({ title: 'Bad', operations: [retire('ghost-note')] }));
  const before = await snapshot(root);
  const plan = run('plan', 'review.json');
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /^FirstBrain knowledge review plan: Merge harbor notes$/mu);
  assert.match(plan.stdout, /^Changes: 1 new, 0 updated, 2 retired; 0 upsert\(s\) skipped as unchanged$/mu);
  assert.match(plan.stdout, /^Compiled notes: 3 -> 2$/mu);
  assert.match(plan.stdout, /^Would write 4 file\(s\)\.$/mu);
  const digestLine = /^Plan digest: ([a-f0-9]{64})$/mu.exec(plan.stdout)[1];
  assert.deepEqual(await snapshot(root), before);

  const bad = run('plan', 'bad.json');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Knowledge review plan failed; knowledge was not changed\.[\s\S]*cannot retire a slug that does not exist/u);
  assert.equal(run('plan').status, 2);
  assert.equal(run('plan', 'review.json', '--undo', 'undo.json').status, 2);
  assert.equal(run('apply', 'review.json', '--expect-plan', 'not-a-digest').status, 2);
  assert.equal(run('remove', 'review.json').status, 2);
  assert.equal(run('apply', 'review.json', '--expect-plan', '0'.repeat(64)).status, 1);
  assert.deepEqual(await snapshot(root), before);

  const apply = run('apply', 'review.json', '--json', '--undo', 'undo.json', '--expect-plan', digestLine);
  assert.equal(apply.status, 0, apply.stderr);
  const report = JSON.parse(apply.stdout);
  assert.equal(report.written, true);
  assert.equal(report.undoPath, path.join(root, 'undo.json'));
  assert.equal(JSON.parse(await readFile(path.join(root, 'undo.json'), 'utf8')).operations.length, 3);
  const again = run('apply', 'review.json');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /cannot retire a slug that does not exist/u);
});

test('main reports a missing installation as a failure without writing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-knowledge-review-empty-'));
  temporaryRoots.push(root);
  await writeFile(path.join(root, 'review.json'), JSON.stringify(mergeReview));
  let stderr = '';
  const code = await main(['plan', 'review.json'], { cwd: root, stdout: { write() {} }, stderr: { write(text) { stderr += text; } } });
  assert.equal(code, 1);
  assert.match(stderr, /PLUGIN_COMPATIBILITY_FAILURE at installed-markers/u);
  assert.deepEqual(await readdir(root), ['review.json']);
});

test('the compile prompt carries the consolidation rules', () => {
  for (const pattern of [
    /look in conceptCatalog for an article on the same subject \(same product, project, feature, mechanic, device, or policy\)/u,
    /extend it by upserting its existing slug instead of opening a new one; request its full context first when it is not in compiledContext/u,
    /rewrite that article so it states only the current fact \(a one-line history note is fine\)/u,
    /Retire an article whose whole subject is obsolete or now covered by another article/u,
    /Leave out transient state such as commits ahead or behind, uncommitted, pushed, or pending status, test-run counts, commit-hash lists, and session narration; that belongs in threads/u,
    /never after an ordinal or sequence position that can change \(chapter, level, batch, or phase numbers\)\. Avoid date suffixes unless the date is the identity/u,
    /The body must not start with the title heading or contain a "Source digests" section; the runtime adds both/u,
  ]) assert.match(COMPILE_SYSTEM, pattern);
});

// Notes as the previous runtime wrote them when the model repeated the title heading and its own
// Source digests list.
function duplicatedNote({ title, body, sourceDigests, tags = [] }, { heading = true, section = true, newline = '\n' } = {}) {
  const lines = [
    '---', `title: ${JSON.stringify(title)}`, `updated: ${DATE}`, 'type: compiled-knowledge',
    `source-digests: [${sourceDigests.map((item) => JSON.stringify(item)).join(', ')}]`,
    `tags: [${tags.map((item) => JSON.stringify(item)).join(', ')}]`, '---', '', `# ${title}`, '',
    ...(heading ? [`# ${title}`, ''] : []), ...body.split('\n'),
    ...(section ? ['', '## Source digests', '', `- \`${sourceDigests[0]}\``] : []), '',
    '## Source digests', '', ...sourceDigests.map((item) => `- \`${item}\``), '',
  ];
  return lines.join(newline);
}

test('the data-step helper removes duplicated runtime headings and digest sections, keeps every other byte, and is idempotent', () => {
  const clean = noteMarkdown(harborAlpha);
  for (const [heading, section] of [[true, true], [true, false], [false, true]]) {
    const result = withoutDuplicatedRuntimeSections(duplicatedNote(harborAlpha, { heading, section }));
    assert.equal(result.changed, true);
    assert.equal(result.content, clean);
    assert.deepEqual(result.removed, { titleHeadings: heading ? 1 : 0, sourceDigestSections: section ? 1 : 0 });
    assert.deepEqual(withoutDuplicatedRuntimeSections(result.content), { changed: false, content: clean, removed: { titleHeadings: 0, sourceDigestSections: 0 } });
  }
  // CRLF notes keep their line endings; a case-variant heading counts as the same title.
  const crlf = withoutDuplicatedRuntimeSections(duplicatedNote(harborAlpha, { newline: '\r\n' }));
  assert.equal(crlf.content, clean.replaceAll('\n', '\r\n'));
  assert.equal(withoutDuplicatedRuntimeSections(clean.replace('\n\nHarbor alpha uses', '\n\n#  harbor ALPHA\n\nHarbor alpha uses')).content, clean);
  // A section that holds anything but digest items or is not directly before the footer, another
  // heading, and a removal that would empty the body all leave the note untouched.
  for (const content of [
    clean.replace('It opened in spring.', 'It opened in spring.\n\n## Source digests\n\nFrom the spring summary.'),
    clean.replace('It opened in spring.', `## Source digests\n\n- \`${D[0]}\`\n\nIt opened in spring.`),
    clean.replace('It opened in spring.', 'It opened in spring.\n\n## Source digests\n\n- `not-a-digest`'),
    clean.replace('\n\nHarbor alpha uses', '\n\n# Another heading\n\nHarbor alpha uses'),
    noteMarkdown({ ...harborAlpha, body: '# Harbor alpha' }),
    noteMarkdown({ ...harborAlpha, body: `## Source digests\n\n- \`${D[0]}\`` }),
  ]) {
    const result = withoutDuplicatedRuntimeSections(content);
    assert.equal(result.changed, false, content);
    assert.equal(result.content, content);
  }
  assert.throws(() => withoutDuplicatedRuntimeSections('# Not a compiled note\n'), /frontmatter/u);
  assert.throws(() => withoutDuplicatedRuntimeSections(`﻿${clean}`), /frontmatter/u);
});

test('the data-step renderer lists exactly the notes to clean with their current hashes and writes nothing', async () => {
  const { root } = await createVault([lighthouse]);
  const duplicated = duplicatedNote(harborAlpha);
  await writeFile(notePath(root, 'harbor-alpha'), duplicated);
  await writeFile(notePath(root, 'harbor-beta'), duplicatedNote(harborBeta, { heading: false }).replaceAll('\n', '\r\n'));
  await writeFile(notePath(root, 'user-owned'), '# User note\n\n# User note\n');
  await writeFile(notePath(root, 'bom-note'), `﻿${duplicatedNote({ ...lighthouse, slug: 'bom-note', title: 'Bom note' })}`);
  const before = await snapshot(root);
  const renderer = path.join(packageRoot, 'scripts', 'lib', 'knowledge-duplicates-step.mjs');
  const output = execFileSync(process.execPath, [renderer, root], { encoding: 'utf8' });
  assert.deepEqual(await snapshot(root), before);
  const [header, ...entries] = output.trimEnd().split('\n');
  assert.equal(header, 'firstbrain knowledge-duplicate-sections v1');
  const parsed = entries.map((line) => line.split('\t'));
  assert.deepEqual(parsed.map(([relative]) => relative), ['knowledge/concepts/harbor-alpha.md', 'knowledge/concepts/harbor-beta.md']);
  const [alpha, beta] = parsed;
  assert.equal(alpha[1], digest(duplicated));
  assert.equal(Buffer.from(alpha[2], 'base64').toString('utf8'), noteMarkdown(harborAlpha));
  assert.equal(Buffer.from(beta[2], 'base64').toString('utf8'), noteMarkdown(harborBeta).replaceAll('\n', '\r\n'));
  // Applying the rendered bytes leaves nothing for a second run.
  await writeFile(notePath(root, 'harbor-alpha'), Buffer.from(alpha[2], 'base64'));
  await writeFile(notePath(root, 'harbor-beta'), Buffer.from(beta[2], 'base64'));
  assert.equal(execFileSync(process.execPath, [renderer, root], { encoding: 'utf8' }), `${header}\n`);
  assert.throws(() => execFileSync(process.execPath, [renderer, 'relative'], { stdio: 'pipe' }));
  // The runtime still reads every cleaned note, and the index needs no change.
  const ledger = await readProcessedDailyLedger(root);
  assert.equal(ledger.processed.length, 7);
});
