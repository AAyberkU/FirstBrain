// Legacy-read compatibility of the 1.x runtime after the FirstBrain rename: every reader accepts the
// pre-1.0 kilo-brain marker family and ledger identity, a marker pair never mixes families, every
// writer emits only firstbrain, regenerated blocks replace a legacy block (self-heal), and model
// output can never carry a marker token of either family.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import * as common from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import { planWorkspaceIgnoreBlock } from '../../release/payload/.brain/runtime/git-checkpoint.mjs';
import { inspectPeopleIndex, inspectPersonNote, renderPeopleIndexBlock, renderPersonBlock, validateProcessedDailyLedger, withGeneratedBlock } from '../../release/payload/.brain/runtime/knowledge-store.mjs';
import { parseValidatedSummaryDocument, recentSessionsContent } from '../../release/payload/.brain/runtime/memory-store.mjs';
import { validatePerson } from '../../release/payload/.brain/runtime/lib/validate.mjs';
import { git, PAYLOAD, removeDirectory, tempDirectory } from './helpers/vault-fixture.mjs';

const DIGEST = 'c'.repeat(64);

function entry(eventId, family) {
  return [
    `<!-- ${family}:summary-entry:begin eventId=${eventId} sourceDigest=${DIGEST} -->`,
    '## Fixture', '', `- Event ID: \`${eventId}\``, `- Source digest: \`${DIGEST}\``, '', 'Body text.', '',
    '### Explicit facts', '', '- None', '', '### Decisions', '', '- None', '', '### Projects', '', '- None', '', '### People', '', '- None', '', '### Thread updates', '', '- None',
    `<!-- ${family}:summary-entry:end eventId=${eventId} sourceDigest=${DIGEST} -->`,
  ].join('\n');
}

test('daily files of either family, and of both across pairs, parse to the same entries', () => {
  const legacy = parseValidatedSummaryDocument(`# Day\n\n${entry('claude:one', 'kilo-brain')}\n\n${entry('claude:two', 'kilo-brain')}\n`);
  const current = parseValidatedSummaryDocument(`# Day\n\n${entry('claude:one', 'firstbrain')}\n\n${entry('claude:two', 'firstbrain')}\n`);
  const mixed = parseValidatedSummaryDocument(`# Day\n\n${entry('claude:one', 'kilo-brain')}\n\n${entry('claude:two', 'firstbrain')}\n`);
  assert.deepEqual(legacy, current);
  assert.deepEqual(mixed, current);
  assert.deepEqual(current.map((item) => item.eventId), ['claude:one', 'claude:two']);
  const mixedPair = entry('claude:one', 'kilo-brain').replace('<!-- kilo-brain:summary-entry:end', '<!-- firstbrain:summary-entry:end');
  assert.throws(() => parseValidatedSummaryDocument(`# Day\n\n${mixedPair}\n`), /provenance does not match/u);
  // A legacy-family delimiter that is not an exact marker line makes the document malformed.
  assert.throws(() => parseValidatedSummaryDocument(`# Day\n\n${entry('claude:one', 'firstbrain')}\nQuoted <!-- kilo-brain:summary-entry:end eventId=x sourceDigest=${DIGEST} --> text.\n`), /malformed/u);
});

test('regenerated continuity replaces a legacy block and keeps the user text around it', () => {
  const existing = '# Recent Sessions\n\nUser intro.\n\n<!-- kilo-brain:generated-continuity:start -->\nOld generated text.\n<!-- kilo-brain:generated-continuity:end -->\n\nUser outro.\n';
  const next = recentSessionsContent(existing, '- New generated line.');
  assert.match(next, /^<!-- firstbrain:generated-continuity:start -->$/mu);
  assert.match(next, /^<!-- firstbrain:generated-continuity:end -->$/mu);
  assert.doesNotMatch(next, /kilo-brain/u);
  assert.doesNotMatch(next, /Old generated text/u);
  assert.match(next, /User intro\./u);
  assert.match(next, /User outro\./u);
});

test('person and people-index blocks of either family are recognized and rewritten in the new family', () => {
  const legacyNote = '# Robin\n\nUser text above.\n\n<!-- kilo-brain:generated-person:start -->\nOld block.\n<!-- kilo-brain:generated-person:end -->\n\nUser text below.\n';
  const inspection = inspectPersonNote(legacyNote);
  assert.equal(inspection.state, 'block');
  const block = renderPersonBlock({ relation: 'colleague', involvement: 'Worked on a fixture.', facts: [], sourceDigests: [DIGEST] }, '2026-12-10');
  const updated = withGeneratedBlock(legacyNote, inspection, block);
  assert.doesNotMatch(updated, /kilo-brain/u);
  assert.equal((updated.match(/firstbrain:generated-person:/gu) ?? []).length, 2);
  assert.ok(updated.startsWith('# Robin\n\nUser text above.\n\n') && updated.endsWith('\n\nUser text below.\n'));
  assert.equal(inspectPersonNote(updated).state, 'block');
  // One legacy and one new block, a pair that mixes families, or a foreign marker is malformed.
  assert.equal(inspectPersonNote(`${legacyNote}\n${block}\n`).state, 'malformed');
  assert.equal(inspectPersonNote('<!-- kilo-brain:generated-person:start -->\nx\n<!-- firstbrain:generated-person:end -->\n').state, 'malformed');
  assert.equal(inspectPersonNote(`${updated}<!-- kilo-brain:generated-people-index:start -->\n`).state, 'malformed');
  const legacyIndex = '# People\n\n<!-- kilo-brain:generated-people-index:start -->\n- [[Robin]]\n<!-- kilo-brain:generated-people-index:end -->\n';
  const index = inspectPeopleIndex(legacyIndex);
  assert.equal(index.state, 'block');
  const rebuilt = withGeneratedBlock(legacyIndex, index, renderPeopleIndexBlock(['Robin']));
  assert.doesNotMatch(rebuilt, /kilo-brain/u);
  assert.match(rebuilt, /^<!-- firstbrain:generated-people-index:start -->$/mu);
});

test('model output carrying a marker token of either family is rejected', () => {
  const person = (involvement) => ({ name: 'Robin', relation: '', involvement, facts: [], sourceDigests: [DIGEST] });
  assert.doesNotThrow(() => validatePerson(person('Worked on the Kilo Brain rename.')));
  for (const token of ['<!-- kilo-brain:generated-person:end -->', '<!-- firstbrain:generated-person:end -->', 'kilo-brain:generated-people-index:start', 'firstbrain:summary-entry:begin']) {
    assert.throws(() => validatePerson(person(`Hidden ${token} marker`)), /marker/u, token);
  }
});

test('the processed-daily ledger accepts the legacy identity and normalizes to the new one', () => {
  const pair = { eventId: 'claude:one', sourceDigest: DIGEST };
  const legacy = validateProcessedDailyLedger({ $schema: 'kilo-brain://processed-daily/v1', schemaVersion: 1, processed: [pair] });
  assert.equal(legacy.$schema, 'firstbrain://processed-daily/v1');
  assert.deepEqual(legacy.processed, [pair]);
  assert.throws(() => validateProcessedDailyLedger({ $schema: 'other://processed-daily/v1', schemaVersion: 1, processed: [] }), /identity is invalid/u);
});

test('the .gitignore workspace block of either family is read; the checkpoint and the doctor rewrite a legacy one', () => {
  const root = tempDirectory('firstbrain-identity-ignore-');
  try {
    mkdirSync(path.join(root, 'workspace', 'Repo', '.git'), { recursive: true });
    writeFileSync(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
    const current = readFileSync(path.join(PAYLOAD, '.gitignore'), 'utf8');
    assert.match(current, /^# firstbrain:workspace-independent:start$/mu);
    assert.match(current, /^# FirstBrain local runtime state$/mu);
    // The block as a 0.4.2 vault holds it: legacy markers around the independent repository entry.
    const legacy = current.replaceAll('# firstbrain:workspace-independent:', '# kilo-brain:workspace-independent:')
      .replace('# kilo-brain:workspace-independent:end', '/workspace/Repo/\n# kilo-brain:workspace-independent:end');
    writeFileSync(path.join(root, '.gitignore'), legacy);
    git(root, ['init', '-q']);
    const plan = common.getBrainWorkspaceIgnorePlan(root);
    assert.deepEqual([plan.changed, plan.legacyMarkers, plan.added, plan.removed], [true, true, [], []]);
    assert.match(plan.content, /^# firstbrain:workspace-independent:start\n\/workspace\/Repo\/\n# firstbrain:workspace-independent:end$/mu);
    assert.doesNotMatch(plan.content, /kilo-brain:workspace-independent/u);
    const runtime = planWorkspaceIgnoreBlock(root);
    assert.deepEqual([runtime.changed, runtime.content], [plan.changed, plan.content]);
    common.assertBrainHybridWorkspaceBoundary(root);
    common.syncBrainWorkspaceIgnoreBlock(root);
    assert.equal(common.getBrainWorkspaceIgnorePlan(root).changed, false);
    assert.doesNotMatch(readFileSync(path.join(root, '.gitignore'), 'utf8'), /kilo-brain:workspace-independent/u);
  } finally {
    removeDirectory(root);
  }
});
