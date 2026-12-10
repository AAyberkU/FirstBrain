// The identity data step (data-steps/2026-12-10-firstbrain-identity, operation identity-markers) of the
// FirstBrain 1.0.0 rename. Two independent implementations rename the pre-1.0 kilo-brain markers: the
// runtime module the renderer uses (release/payload/.brain/runtime/lib/identity.mjs through
// scripts/lib/identity-markers-step.mjs) and the data-step engine's re-check
// (convertPackageIdentityMarkers in scripts/lib/package-fast.mjs). The shared vectors below prove that
// both accept and refuse the same files and produce byte-identical bytes, rule by rule (S, C, P, I, G1,
// G2, L), with CRLF, BOM, a lone trailing CR, and no final newline; then the renderer, its command
// line, and the engine step agree end to end on a temporary vault.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import * as identity from '../../release/payload/.brain/runtime/lib/identity.mjs';
import * as fast from '../../scripts/lib/package-fast.mjs';
import { HEADER, renderIdentityMarkers } from '../../scripts/lib/identity-markers-step.mjs';
import { cleanEnv, removeDirectory, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

const DIGEST = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const BOM = '﻿';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// One validated daily summary entry in the given family (the structure the runtime and doctor parse).
function entry(eventId, digest = DIGEST, family = 'kilo-brain', { title = 'Fixture session', body = 'Durable fixture work.' } = {}) {
  return [
    `<!-- ${family}:summary-entry:begin eventId=${eventId} sourceDigest=${digest} -->`,
    `## ${title}`, '', `- Event ID: \`${eventId}\``, `- Source digest: \`${digest}\``, '- Tags: `fixture`', '',
    body, '',
    '### Explicit facts', '', '- None recorded', '', '### Decisions', '', '- None recorded', '', '### Projects', '', '- None recorded', '',
    '### People', '', '- None recorded', '', '### Thread updates', '', '- None recorded',
    `<!-- ${family}:summary-entry:end eventId=${eventId} sourceDigest=${digest} -->`,
  ].join('\n');
}

const daily = (...entries) => `# Validated Session Summaries - 2026-12-01\n\n${entries.join('\n\n')}\n`;
const continuityBlock = (family = 'kilo-brain', body = '- 2026-12-01 · claude · Fixture · [[memory/daily/2026-12-01|daily]]') => [
  `<!-- ${family}:generated-continuity:start -->`, '## Automatically generated recent sessions', '', body, `<!-- ${family}:generated-continuity:end -->`,
].join('\n');
const personBlock = (family = 'kilo-brain') => [`<!-- ${family}:generated-person:start -->`, '## Generated', '', '- Mentioned in a fixture session.', `<!-- ${family}:generated-person:end -->`].join('\n');
const indexBlock = (family = 'kilo-brain') => [`<!-- ${family}:generated-people-index:start -->`, '- [[people/Robin Example|Robin Example]]', `<!-- ${family}:generated-people-index:end -->`].join('\n');
const ignoreText = (family = 'kilo-brain', comment = '# Kilo Brain local runtime state') => [
  '# User rule', '/scratch/', '', comment, '.brain/runtime/state/*', '', `# ${family}:workspace-independent:start`, '/workspace/Alpha/', `# ${family}:workspace-independent:end`, '# trailing user rule', '',
].join('\n');
const ledger = (schema = 'kilo-brain://processed-daily/v1', pairs = [{ eventId: 'claude:one', sourceDigest: DIGEST }]) => `${JSON.stringify({ $schema: schema, schemaVersion: 1, processed: pairs }, null, 2)}\n`;
const crlf = (text) => text.replace(/\r?\n/gu, '\r\n');

// [name, vault-relative path, bytes or text, expected outcome: 'rename' | 'unchanged' | 'refuse']
const VECTORS = [
  // Rule S: daily summary entries.
  ['S two legacy entries', 'memory/daily/2026-12-01.md', daily(entry('claude:one'), entry('claude:two', OTHER)), 'rename'],
  ['S CRLF', 'memory/daily/2026-12-02.md', crlf(daily(entry('claude:one'))), 'rename'],
  ['S BOM', 'memory/daily/2026-12-03.md', `${BOM}${daily(entry('claude:one'))}`, 'rename'],
  ['S first line is a marker after a BOM', 'memory/daily/2026-12-04.md', `${BOM}${entry('claude:one')}\n`, 'rename'],
  ['S no final newline, lone trailing CR', 'memory/daily/2026-12-05.md', `# Day\n\n${entry('claude:one')}\r`, 'rename'],
  ['S no final newline', 'memory/daily/2026-12-06.md', `# Day\n\n${entry('claude:one')}`, 'rename'],
  ['S families mixed across pairs (each pair consistent)', 'memory/daily/2026-12-07.md', daily(entry('claude:one', DIGEST, 'firstbrain'), entry('claude:two', OTHER)), 'rename'],
  ['S prose mentions stay', 'memory/daily/2026-12-08.md', daily(entry('claude:one', DIGEST, 'kilo-brain', {
    title: 'kilo-brain: release notes', body: 'Opened `kilo-brain-source-sync-identity` and marked kilo-brain:generated-continuity in prose; tag `kilo-brain`; see `knowledge/concepts/kilo-brain-runtime.md`. Kilo Brain is the old name.',
  })), 'rename'],
  ['S already renamed (idempotent)', 'memory/daily/2026-12-09.md', daily(entry('claude:one', DIGEST, 'firstbrain')), 'unchanged'],
  ['S only prose mentions', 'memory/daily/2026-12-10.md', '# Day\n\n## kilo-brain: notes\n\nThe kilo-brain-source-sync-x thread; Kilo Brain prose.\n', 'unchanged'],
  ['S a pair that mixes families', 'memory/daily/2026-12-11.md', daily(entry('claude:one').replace('<!-- kilo-brain:summary-entry:end', '<!-- firstbrain:summary-entry:end')), 'refuse'],
  ['S indented marker', 'memory/daily/2026-12-12.md', daily(entry('claude:one').replace('<!-- kilo-brain:summary-entry:begin', '  <!-- kilo-brain:summary-entry:begin')), 'refuse'],
  ['S trailing space after a marker', 'memory/daily/2026-12-13.md', daily(entry('claude:one').replace(`sourceDigest=${DIGEST} -->\n## `, `sourceDigest=${DIGEST} --> \n## `)), 'refuse'],
  ['S inline marker in prose', 'memory/daily/2026-12-14.md', daily(entry('claude:one', DIGEST, 'firstbrain', { body: `Quoted <!-- kilo-brain:summary-entry:end eventId=claude:x sourceDigest=${DIGEST} --> in text.` })), 'refuse'],
  ['S wrong marker kind in a daily file', 'memory/daily/2026-12-15.md', `${daily(entry('claude:one'))}\n${continuityBlock()}\n`, 'refuse'],
  ['S not strict UTF-8 with a legacy marker', 'memory/daily/2026-12-16.md', Buffer.concat([Buffer.from(daily(entry('claude:one'))), Buffer.from([0xff, 0x0a])]), 'refuse'],
  ['S not strict UTF-8 without a legacy token', 'memory/daily/2026-12-17.md', Buffer.from([0x23, 0x20, 0xff, 0x0a]), 'unchanged'],
  ['S not strict UTF-8 with only the display name', 'memory/daily/2026-12-18.md', Buffer.concat([Buffer.from('Kilo Brain '), Buffer.from([0xff, 0x0a])]), 'refuse'],
  // Rule C: continuity blocks.
  ['C threads', 'memory/threads.md', `# Active Threads\n\n- \`kilo-brain-source-sync-x\` — open.\n\n${continuityBlock()}\n`, 'rename'],
  ['C recent sessions CRLF and BOM', 'memory/recent-sessions.md', `${BOM}${crlf(`# Recent Sessions\n\n${continuityBlock()}\n`)}`, 'rename'],
  ['C a summary marker in a continuity file', 'memory/threads.md', `# Active Threads\n\n${entry('claude:one')}\n`, 'refuse'],
  // Rules P and I: person notes and the people index.
  ['P non-ASCII note with user text around the block', 'people/Ayşe Yılmaz.md', `# Ayşe Yılmaz\n\nUser text above.\n\n${personBlock()}\n\nUser text below mentions kilo-brain.\n`, 'rename'],
  ['P BOM and CRLF', 'people/Robin Example.md', `${BOM}${crlf(`# Robin\n\n${personBlock()}\n`)}`, 'rename'],
  ['P note without a block', 'people/No Block.md', '# No Block\n\nOnly user text about Kilo Brain.\n', 'unchanged'],
  ['P one legacy and one new block', 'people/Two Blocks.md', `# Two\n\n${personBlock()}\n\n${personBlock('firstbrain')}\n`, 'refuse'],
  ['P a block that mixes families', 'people/Mixed.md', `# Mixed\n\n${personBlock().replace('<!-- kilo-brain:generated-person:end', '<!-- firstbrain:generated-person:end')}\n`, 'refuse'],
  ['P a bare family token in prose', 'people/Token.md', `# Token\n\n${personBlock()}\n\nThe text kilo-brain:generated-person: appears here.\n`, 'refuse'],
  ['P a people-index marker in a person note', 'people/Foreign.md', `# Foreign\n\n${personBlock()}\n${indexBlock()}\n`, 'refuse'],
  ['I people index', 'people/_index.md', `# People\n\n${indexBlock()}\n`, 'rename'],
  // Rules G1 and G2: the .gitignore block and the seeded comment.
  ['G1 and G2', '.gitignore', ignoreText(), 'rename'],
  ['G1 and G2 CRLF', '.gitignore', crlf(ignoreText()), 'rename'],
  ['G2 alone (block already renamed)', '.gitignore', ignoreText('firstbrain'), 'rename'],
  ['G2 duplicated: only the markers change', '.gitignore', `${ignoreText()}# Kilo Brain local runtime state\n`, 'rename'],
  ['G a user rule naming kilo-brain', '.gitignore', `${ignoreText('firstbrain', '# FirstBrain local runtime state')}/kilo-brain/\n`, 'unchanged'],
  ['G1 without the space', '.gitignore', ignoreText().replace('# kilo-brain:workspace-independent:start', '#kilo-brain:workspace-independent:start'), 'refuse'],
  // Rule L: the processed-daily ledger identity.
  ['L ledger', 'memory/processed-daily.json', ledger(), 'rename'],
  ['L ledger with BOM', 'memory/processed-daily.json', `${BOM}${ledger()}`, 'rename'],
  ['L already renamed', 'memory/processed-daily.json', ledger('firstbrain://processed-daily/v1'), 'unchanged'],
  ['L the legacy identity twice', 'memory/processed-daily.json', ledger().replace('"processed": [', '"processed": [\n    "kilo-brain://processed-daily/v1",'), 'refuse'],
  ['L the legacy identity not as $schema', 'memory/processed-daily.json', `${JSON.stringify({ $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [], note: 'kilo-brain://processed-daily/v1' })}\n`, 'refuse'],
  ['L invalid JSON', 'memory/processed-daily.json', '{"$schema": "kilo-brain://processed-daily/v1",', 'refuse'],
];

const asBuffer = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'));

/** The runtime module's verdict (the renderer's line rules): { refused, bytes }. */
function runtimeRename(relative, bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    const mentions = [identity.LEGACY_PREFIX, identity.LEGACY_DISPLAY_NAME].some((token) => bytes.includes(Buffer.from(token)));
    return { refused: mentions, bytes };
  }
  const result = identity.rewriteIdentityText(relative, text);
  if (result.errors.length > 0) return { refused: true, bytes };
  return { refused: false, bytes: Buffer.from(result.content, 'utf8'), text, content: result.content };
}

/** The engine's verdict: { refused, bytes }. */
function engineRename(relative, bytes) {
  const result = fast.convertPackageIdentityMarkers(relative, bytes);
  return { refused: result.refusals.length > 0, bytes: result.bytes, refusals: result.refusals };
}

describe('shared identity vectors', () => {
  for (const [name, relative, value, expected] of VECTORS) {
    test(`${name} (${relative}): ${expected}`, () => {
      const bytes = asBuffer(value);
      assert.equal(identity.identityRuleOf(relative) !== null, true);
      assert.equal(fast.getPackageIdentityFileKind(relative), identity.identityRuleOf(relative) === 'daily' ? 'daily' : identity.identityRuleOf(relative));
      const runtime = runtimeRename(relative, bytes);
      const engine = engineRename(relative, bytes);
      assert.equal(runtime.refused, expected === 'refuse', `runtime: ${name}`);
      assert.equal(engine.refused, expected === 'refuse', `engine: ${name} ${JSON.stringify(engine.refusals)}`);
      if (expected === 'refuse') return;
      assert.deepEqual(runtime.bytes, engine.bytes, `the runtime and the engine differ for ${name}`);
      assert.equal(engine.bytes.length, bytes.length, 'the rename changed the size');
      assert.equal(engine.bytes.equals(bytes), expected === 'unchanged');
      if (expected === 'unchanged') return;
      // Every changed byte lies in a 10-byte token window (kilo-brain -> firstbrain, Kilo Brain -> FirstBrain).
      assert.deepEqual(identity.checkIdentityCandidate(relative, runtime.text, runtime.content), []);
      // The independent re-check the engine applies to the renderer's output accepts it.
      assert.deepEqual(engineRename(relative, engine.bytes).bytes, engine.bytes, 'a second run is not a no-op');
      assert.equal(identity.countLegacyIdentityLines(relative, runtime.content), 0);
      // The inverse rename (the Full rollback of a file edited after Apply) restores the prior bytes of a
      // file that held only the legacy family (it renames every new-family marker back).
      if (!/firstbrain|FirstBrain/u.test(bytes.toString('latin1'))) {
        assert.deepEqual(fast.convertPackageIdentityMarkers(relative, engine.bytes, { inverse: true }).bytes, bytes);
      }
    });
  }

  test('a candidate with any change outside a token window is refused by the re-check', () => {
    const prior = daily(entry('claude:one'));
    const good = identity.rewriteIdentityText('memory/daily/2026-12-01.md', prior).content;
    assert.deepEqual(identity.checkIdentityCandidate('memory/daily/2026-12-01.md', prior, good), []);
    assert.match(identity.checkIdentityCandidate('memory/daily/2026-12-01.md', prior, good.replace('Durable fixture work.', 'Durable fixture worK.')).join(' '), /unexpected change/u);
    assert.match(identity.checkIdentityCandidate('memory/daily/2026-12-01.md', prior, prior.replace('## Fixture session', '## Fixture sessions')).join(' '), /length/u);
    // A token rename on a prose line (not a marker line) is not an identity rename.
    const prose = '# Day\n\nkilo-brain prose\n';
    assert.match(identity.checkIdentityCandidate('memory/daily/2026-12-01.md', prose, prose.replace('kilo-brain', 'firstbrain')).join(' '), /not on an identity line/u);
  });

  test('the doctor counts exactly the legacy marker lines the step renames', () => {
    assert.equal(identity.countLegacyIdentityLines('memory/daily/x.md', daily(entry('claude:one'), entry('claude:two', OTHER, 'firstbrain'))), 2);
    assert.equal(identity.countLegacyIdentityLines('.gitignore', ignoreText()), 2, 'the seeded comment is not a marker line');
    assert.equal(identity.countLegacyIdentityLines('memory/processed-daily.json', ledger()), 1);
    assert.equal(identity.countLegacyIdentityLines('memory/profile.md', daily(entry('claude:one'))), 0);
    assert.equal(identity.isLegacyMarkerLine(`<!-- kilo-brain:summary-entry:end eventId=claude:one sourceDigest=${DIGEST} -->\r`, identity.MARKER_KINDS.summaryEntry), true);
    assert.equal(identity.isLegacyMarkerLine('<!-- kilo-brain:generated-person:start --> ', identity.MARKER_KINDS.person), false);
  });

  test('a 5 MB daily file is renamed in place with identical results', () => {
    const entries = [];
    let size = 0;
    for (let index = 0; size < 5 * 1024 * 1024; index += 1) {
      const text = entry(`claude:${String(index).padStart(6, '0')}`, DIGEST, 'kilo-brain', { body: 'x'.repeat(2000) });
      entries.push(text);
      size += text.length + 2;
    }
    const bytes = Buffer.from(daily(...entries), 'utf8');
    const runtime = runtimeRename('memory/daily/2026-01-01.md', bytes);
    const engine = engineRename('memory/daily/2026-01-01.md', bytes);
    assert.equal(engine.refused, false);
    assert.deepEqual(runtime.bytes, engine.bytes);
    assert.equal(identity.countLegacyIdentityLines('memory/daily/2026-01-01.md', engine.bytes.toString('utf8')), 0);
    assert.equal(identity.countLegacyIdentityLines('memory/daily/2026-01-01.md', bytes.toString('utf8')), entries.length * 2);
  });
});

describe('renderer, command line, and engine step on a vault', () => {
  let root;
  const accepted = VECTORS.filter(([, , , expected]) => expected !== 'refuse');
  // One vector per path (later vectors of the same path are separate cases). A daily file whose first
  // line is a marker right after a BOM is excluded here: the runtime's summary parser (which the
  // renderer also runs as its equivalence check) already treats it as malformed, so the renderer
  // refuses it while the line rules alone accept it (the doctor fails such a vault before an upgrade).
  const byPath = new Map();
  for (const vector of accepted) if (!byPath.has(vector[1]) && vector[1] !== 'memory/daily/2026-12-04.md') byPath.set(vector[1], vector);

  before(() => {
    root = tempDirectory('firstbrain-identity-step-');
    fs.mkdirSync(path.join(root, '.brain'), { recursive: true });
    fs.writeFileSync(path.join(root, '.brain', 'config.json'), '{}\n');
    for (const [, relative, value] of byPath.values()) {
      const file = path.join(root, ...relative.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, asBuffer(value));
    }
    // Names the engine's glob does not admit are not targets of either implementation.
    fs.writeFileSync(path.join(root, 'memory', 'daily', '.hidden.md'), daily(entry('claude:hidden')));
    fs.writeFileSync(path.join(root, 'memory', 'daily', 'notes.txt'), daily(entry('claude:text')));
  });

  after(() => removeDirectory(root));

  test('renderer entries are exactly the engine renames, in ordinal path order', async () => {
    const { entries, refusals } = await renderIdentityMarkers(root);
    assert.deepEqual(refusals, []);
    const expected = [...byPath.values()]
      .map(([, relative, value]) => ({ relative, prior: asBuffer(value), next: engineRename(relative, asBuffer(value)).bytes }))
      .filter((item) => !item.next.equals(item.prior))
      .sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
    assert.deepEqual(entries.map((item) => item.path), expected.map((item) => item.relative));
    for (const [index, item] of expected.entries()) {
      assert.equal(entries[index].priorSha256, sha256(item.prior));
      assert.deepEqual(entries[index].bytes, item.next, item.relative);
    }
    assert.deepEqual(fast.getPackageIdentityLegacyMarkerFiles(root).sort(), expected.filter((item) => item.relative !== '.gitignore' || /# kilo-brain:/u.test(item.prior.toString('utf8'))).map((item) => item.relative).sort());
  });

  test('the command line prints the protocol and the engine step writes the same bytes', () => {
    const cli = spawnSync(process.execPath, [path.join(SOURCE_ROOT, 'scripts', 'lib', 'identity-markers-step.mjs'), root], { encoding: 'utf8', windowsHide: true, env: cleanEnv(), maxBuffer: 256 * 1024 * 1024 });
    assert.equal(cli.status, 0, cli.stderr);
    const lines = cli.stdout.replace(/\n$/u, '').split('\n');
    assert.equal(lines[0], HEADER);
    assert.equal(HEADER, fast.IDENTITY_RENDERER_HEADER);
    const rendered = new Map(lines.slice(1).map((line) => {
      const [relative, prior, base64] = line.split('\t');
      return [relative, { prior, bytes: Buffer.from(base64, 'base64') }];
    }));
    const step = fast.getPackageDataStepCatalog(SOURCE_ROOT).find((item) => item.id === identity.IDENTITY_STEP_ID);
    assert.ok(step, 'The source catalog lacks the identity step.');
    const result = fast.invokePackageDataSteps(root, [step]);
    assert.deepEqual(result.changes.map((change) => change.path).sort(), [...rendered.keys()].sort());
    for (const change of result.changes) {
      assert.deepEqual(change.targetBytes, rendered.get(change.path).bytes, change.path);
      assert.equal(change.priorSha256, rendered.get(change.path).prior);
      assert.deepEqual(change.steps, [identity.IDENTITY_STEP_ID]);
    }
    // Idempotent: once the renamed bytes are written, the step changes nothing and runs no renderer.
    for (const change of result.changes) fs.writeFileSync(path.join(root, ...change.path.split('/')), change.targetBytes);
    assert.deepEqual(fast.invokePackageDataSteps(root, [step]).changes, []);
    assert.deepEqual(fast.getPackageIdentityLegacyMarkerFiles(root), []);
  });

  test('the renderer also refuses a daily file the runtime summary parser rejects', async () => {
    const odd = tempDirectory('firstbrain-identity-parser-');
    try {
      fs.mkdirSync(path.join(odd, 'memory', 'daily'), { recursive: true });
      fs.writeFileSync(path.join(odd, 'memory', 'daily', '2026-12-04.md'), `${BOM}${entry('claude:one')}\n`);
      const { entries, refusals } = await renderIdentityMarkers(odd);
      assert.deepEqual(entries, []);
      assert.match(refusals.join(' '), /^memory\/daily\/2026-12-04\.md: the current file is not a valid summary document/u);
    } finally {
      removeDirectory(odd);
    }
  });

  test('a refused target fails the renderer and the engine step, naming the file, and writes nothing', async () => {
    const refused = tempDirectory('firstbrain-identity-refused-');
    try {
      const write = (relative, value) => {
        const file = path.join(refused, ...relative.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, asBuffer(value));
      };
      write('memory/daily/2026-12-01.md', daily(entry('claude:one')));
      write('people/Two Blocks.md', `# Two\n\n${personBlock()}\n\n${personBlock('firstbrain')}\n`);
      const before = fs.readFileSync(path.join(refused, 'people', 'Two Blocks.md'));
      const { refusals } = await renderIdentityMarkers(refused);
      assert.equal(refusals.length, 1);
      assert.match(refusals[0], /^people\/Two Blocks\.md: /u);
      const cli = spawnSync(process.execPath, [path.join(SOURCE_ROOT, 'scripts', 'lib', 'identity-markers-step.mjs'), refused], { encoding: 'utf8', windowsHide: true, env: cleanEnv() });
      assert.equal(cli.status, 1);
      assert.equal(cli.stdout, '');
      assert.match(cli.stderr, /^identity-markers refused: people\/Two Blocks\.md: /u);
      const step = fast.getPackageDataStepCatalog(SOURCE_ROOT).find((item) => item.id === identity.IDENTITY_STEP_ID);
      assert.throws(() => fast.invokePackageDataSteps(refused, [step]), /refuses to rename the identity markers; nothing was changed[\s\S]*people\/Two Blocks\.md: /u);
      assert.deepEqual(fs.readFileSync(path.join(refused, 'people', 'Two Blocks.md')), before);
    } finally {
      removeDirectory(refused);
    }
  });
});

describe('the identity step specification and the catalog', () => {
  test('the step declares exactly the six targets and only it may write them', () => {
    const step = fast.getPackageDataStepCatalog(SOURCE_ROOT).find((item) => item.id === identity.IDENTITY_STEP_ID);
    assert.deepEqual(step.writes, [...identity.IDENTITY_STEP_TARGETS]);
    assert.deepEqual([...fast.IDENTITY_WRITES], [...identity.IDENTITY_STEP_TARGETS]);
    assert.equal(fast.IDENTITY_STEP_ID, identity.IDENTITY_STEP_ID);
    assert.equal(fast.IDENTITY_OPERATION, identity.IDENTITY_OPERATION);
    // The identity step runs last.
    assert.equal(fast.getPackageDataStepCatalog(SOURCE_ROOT).at(-1).id, identity.IDENTITY_STEP_ID);
    for (const target of [...identity.IDENTITY_STEP_TARGETS, 'memory/daily/2026-12-01.md', 'people/Ayşe.md', 'people/_index.md']) {
      assert.equal(fast.testPackageDataWritablePath(target, { pattern: target.includes('*'), identity: true }), true, target);
    }
    for (const target of ['memory/daily/2026-12-01.md', 'memory/processed-daily.json', 'memory/threads.md']) {
      assert.equal(fast.testPackageDataWritablePath(target), false, `${target} must be writable only by the identity step`);
    }
    // The flag admits the six targets in addition; paths no data step may write stay forbidden.
    for (const forbidden of ['memory/last-session.md', 'knowledge/index.md', '.firstbrain-version', '.beyin-version', 'AGENTS.md', '.kilo/plugin/firstbrain.mjs', '.brain/runtime/state/x.json']) {
      assert.equal(fast.testPackageDataWritablePath(forbidden, { identity: true }), false, forbidden);
    }
  });

  test('the two pre-rename steps keep their frozen kilo-brain spec bytes; no other step may use kilo-brain', () => {
    // SHA-256 recorded by the live 0.4.2 overlay ledger (prefixes in the 1.0.0 rename specification).
    const frozen = { '2026-10-25-recent-sessions': '20656beb', '2026-10-25-knowledge-duplicate-sections': 'c56af624' };
    for (const [id, prefix] of Object.entries(frozen)) {
      const bytes = fs.readFileSync(path.join(SOURCE_ROOT, 'data-steps', id, 'step.json'));
      assert.ok(sha256(bytes).startsWith(prefix), `${id} spec bytes changed: ${sha256(bytes)}`);
      assert.equal(JSON.parse(bytes.toString('utf8')).package, 'kilo-brain');
      assert.equal(fast.getPackageDataStepCatalog(SOURCE_ROOT).find((item) => item.id === id).specSha256, sha256(bytes));
    }
    assert.deepEqual([...fast.LEGACY_PACKAGE_DATA_STEP_IDS], Object.keys(frozen));
    const root = tempDirectory('firstbrain-identity-catalog-');
    try {
      const write = (relative, value) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), JSON.stringify(value));
      };
      const legacyId = '2026-10-25-recent-sessions';
      write('data-steps/index.json', { schemaVersion: 1, package: 'firstbrain', steps: [legacyId] });
      const spec = JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT, 'data-steps', legacyId, 'step.json'), 'utf8'));
      write(`data-steps/${legacyId}/step.json`, { ...spec, package: 'firstbrain' });
      assert.throws(() => fast.getPackageDataStepCatalog(root), /Data step 2026-10-25-recent-sessions identity is invalid\./u);
      write('data-steps/index.json', { schemaVersion: 1, package: 'firstbrain', steps: ['2026-12-11-other'] });
      write('data-steps/2026-12-11-other/step.json', { schemaVersion: 1, package: 'kilo-brain', id: '2026-12-11-other', description: 'd', writes: ['memory/*.md'], operations: [{ op: 'markdown-ensure-block', glob: 'memory/*.md', begin: 'a', end: 'b', content: 'c', placement: 'end' }] });
      assert.throws(() => fast.getPackageDataStepCatalog(root), /Data step 2026-12-11-other identity is invalid\./u);
      write('data-steps/index.json', { schemaVersion: 1, package: 'kilo-brain', steps: [] });
      assert.throws(() => fast.getPackageDataStepCatalog(root), /data-steps\/index\.json identity is invalid\./u);
      // identity-markers takes no properties, and another step may not write its targets.
      write('data-steps/index.json', { schemaVersion: 1, package: 'firstbrain', steps: ['2026-12-11-other'] });
      write('data-steps/2026-12-11-other/step.json', { schemaVersion: 1, package: 'firstbrain', id: '2026-12-11-other', description: 'd', writes: [...identity.IDENTITY_STEP_TARGETS], operations: [{ op: 'identity-markers', extra: true }] });
      assert.throws(() => fast.getPackageDataStepCatalog(root), /identity-markers takes no properties/u);
      write('data-steps/2026-12-11-other/step.json', { schemaVersion: 1, package: 'firstbrain', id: '2026-12-11-other', description: 'd', writes: ['memory/daily/*.md'], operations: [{ op: 'markdown-ensure-block', glob: 'memory/daily/*.md', begin: 'a', end: 'b', content: 'c', placement: 'end' }] });
      assert.throws(() => fast.getPackageDataStepCatalog(root), /forbidden or unsafe write path: memory\/daily\/\*\.md/u);
    } finally {
      removeDirectory(root);
    }
  });
});
