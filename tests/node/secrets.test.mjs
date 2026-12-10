// Opt-in secrets vault (`secrets.mode` in .brain/config.json). Every credential below is an obviously
// fake value that only matches the detection patterns.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import { compileResult, secretsOptions } from '../../release/payload/.brain/runtime/automation.mjs';

const {
  AUTOMATION_LIMITS,
  SECRET_REFERENCE,
  assertAcceptedConfig,
  assertSafePersistentText,
  automaticCheckpoint,
  containsCredential,
  createCheckpoint,
  persistCompiledKnowledgeOperations,
  persistValidatedSummaryBatch,
  redactCredentials,
  secretsModeOf,
  summarizeSession,
  validateKnowledgeOperation,
  validateSummary,
} = runtime;

const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const temporaryRoots = [];
const VAULT = Object.freeze({ secretsMode: 'vault' });
const DIGEST = 'c'.repeat(64);

const FAKE = Object.freeze({
  openai: `sk-test-${'x'.repeat(24)}`,
  github: `github_pat_${'F'.repeat(30)}`,
  aws: `AKIA${'Z'.repeat(16)}`,
  bearer: `Bearer ${'b'.repeat(32)}`,
  jwt: `eyJ${'h'.repeat(12)}.${'p'.repeat(12)}.${'s'.repeat(12)}`,
  keyValue: `password = "${'q'.repeat(16)}"`,
  pem: `-----BEGIN RSA PRIVATE KEY-----\n${'M'.repeat(40)}\n${'N'.repeat(40)}==\n-----END RSA PRIVATE KEY-----`,
});
const ALL_FAKES = Object.values(FAKE).join('\n');

function summary(overrides = {}) {
  return {
    eventId: 'secrets-event-1',
    sourceDigest: 'a'.repeat(64),
    date: '2026-10-25',
    title: 'Secrets vault work',
    summary: 'A concise validated summary.',
    facts: [],
    decisions: [],
    projects: [],
    people: [],
    threadUpdates: [],
    tags: ['secrets'],
    ...overrides,
  };
}

function credentialSummary() {
  return summary({
    title: `Rotated ${FAKE.openai}`,
    summary: `Stored the keys.\n${ALL_FAKES}\nDone.`,
    facts: [`GitHub uses ${FAKE.github}`, `api_key: ${'k'.repeat(20)}`],
    decisions: [`Use ${FAKE.bearer} for the deploy API`],
    projects: [`Infra (${FAKE.aws})`],
    people: [`Robin Example — colleague — shared ${FAKE.jwt}`],
    threadUpdates: [
      { id: 'key-rotation', operation: 'open', text: `Rotate ${FAKE.openai} next week` },
      { id: 'sk-rotation-follow-up-thread', operation: 'open', text: 'A credential-shaped thread ID' },
    ],
    tags: ['secrets', FAKE.openai.slice(0, 30).toLowerCase()],
  });
}

async function temporaryVault() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-secrets-'));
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
    '# firstbrain:workspace-independent:start',
    '# firstbrain:workspace-independent:end',
    '',
  ].join('\n'));
  return root;
}

async function filesUnder(root, relative) {
  const result = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(target);
      else result.push(target);
    }
  }
  await visit(path.join(root, relative));
  return result;
}

async function assertNoCredentialFiles(root, relatives) {
  for (const relative of relatives) {
    for (const file of await filesUnder(root, relative)) {
      const content = await readFile(file, 'utf8');
      assert.equal(containsCredential(content), false, `${path.relative(root, file)} still holds credential material`);
    }
  }
}

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

test('redactCredentials replaces every credential kind, keeps key names, and is idempotent', () => {
  for (const [kind, value] of Object.entries(FAKE)) {
    const text = `before ${value} after`;
    assert.equal(containsCredential(text), true, `${kind} is not detected`);
    const redacted = redactCredentials(text);
    assert.equal(containsCredential(redacted), false, `${kind} survived redaction: ${redacted}`);
    assert.ok(redacted.includes(SECRET_REFERENCE), kind);
    assert.ok(redacted.startsWith('before ') && redacted.endsWith(' after'), `${kind} changed surrounding text: ${redacted}`);
    assert.equal(redactCredentials(redacted), redacted, `${kind} redaction is not idempotent`);
  }
  assert.equal(redactCredentials(FAKE.keyValue), `password = "${SECRET_REFERENCE}"`);
  assert.equal(redactCredentials(`API_KEY: ${'k'.repeat(20)}, next`), `API_KEY: ${SECRET_REFERENCE}, next`);
  assert.equal(redactCredentials(`x\n${FAKE.pem}\ny`), `x\n${SECRET_REFERENCE}\ny`);
  assert.equal(redactCredentials(`-----BEGIN PRIVATE KEY-----\n${'Q'.repeat(64)}\nTail sentence.`), `${SECRET_REFERENCE}\nTail sentence.`);
  assert.equal(redactCredentials('GitHub token → secrets/github.md'), 'GitHub token → secrets/github.md');
  assert.equal(containsCredential(SECRET_REFERENCE), false);
  assert.throws(() => redactCredentials(42), /string/u);
});

test('assertSafePersistentText rejects credentials only in block mode and keeps every other check', () => {
  assert.throws(() => assertSafePersistentText(ALL_FAKES, 'sample'), /credential or private-key/u);
  assert.throws(() => assertSafePersistentText(ALL_FAKES, 'sample', { secretsMode: 'block' }), /credential or private-key/u);
  assert.equal(assertSafePersistentText(ALL_FAKES, 'sample', VAULT), ALL_FAKES);
  for (const [unsafe, pattern] of [
    ['User: first\nAssistant: second', /transcript/u],
    ['<think>hidden</think>', /hidden-reasoning/u],
    ['Analysis: private chain of thought', /hidden-reasoning/u],
  ]) {
    assert.throws(() => assertSafePersistentText(unsafe, 'sample', VAULT), pattern);
  }
  assert.throws(() => assertSafePersistentText('text', 'sample', { secretsMode: 'open' }), /secretsMode/u);
});

test('summary validation rejects credentials in block mode and redacts every free-text field in vault mode', () => {
  assert.throws(() => validateSummary(credentialSummary()), /credential/u);
  assert.throws(() => validateSummary(credentialSummary(), { secretsMode: 'block' }), /credential/u);
  const validated = validateSummary(credentialSummary(), VAULT);
  const text = JSON.stringify(validated);
  assert.equal(containsCredential(validated.title), false);
  for (const field of ['summary', 'facts', 'decisions', 'projects', 'people']) {
    assert.equal(containsCredential(JSON.stringify(validated[field])), false, field);
  }
  assert.equal(containsCredential(validated.threadUpdates[0].text), false);
  assert.ok(text.includes(SECRET_REFERENCE));
  assert.match(validated.facts[1], /^api_key: \[secret → secrets\/\]$/u);
  assert.match(validated.people[0], /^Robin Example — colleague — shared \[secret → secrets\/\]$/u);
  // Ordinary identifiers stay exact; a credential-shaped tag or thread-update ID is dropped instead of
  // rewritten, and the rest of the summary is kept.
  assert.equal(validated.eventId, 'secrets-event-1');
  assert.deepEqual(validated.threadUpdates.map((item) => item.id), ['key-rotation']);
  assert.deepEqual(validated.tags, ['secrets']);
  // A credential-shaped slug cannot be redacted into a valid slug, so it fails as in block mode.
  assert.throws(() => validateKnowledgeOperation({ type: 'retire-knowledge', slug: `sk-${'a'.repeat(20)}` }, VAULT), /format/u);
  // Raw message arrays and transcripts are rejected in vault mode too.
  assert.throws(() => validateSummary(summary({ facts: [{ role: 'user', content: 'raw' }] }), VAULT), /raw message array/iu);
  assert.throws(() => validateSummary(summary({ summary: 'User: a\nAssistant: b' }), VAULT), /transcript/u);
});

test('compiled operations are redacted in vault mode and rejected or dropped in block mode', () => {
  const article = { slug: 'deploy-keys', title: `Deploy ${FAKE.aws}`, body: `Keys:\n${FAKE.pem}\n${FAKE.keyValue}`, sourceDigests: [DIGEST], tags: ['deploy'] };
  const person = { name: 'Robin Example', relation: '', involvement: `Owns ${FAKE.github}`, facts: [{ date: '2026-10-25', text: `Shared ${FAKE.jwt}` }], sourceDigests: [DIGEST] };
  assert.throws(() => validateKnowledgeOperation({ type: 'upsert-knowledge', article }), /credential/u);
  const knowledge = validateKnowledgeOperation({ type: 'upsert-knowledge', article }, VAULT);
  assert.equal(containsCredential(JSON.stringify(knowledge)), false);
  assert.equal(knowledge.article.slug, 'deploy-keys');
  const upsertPerson = validateKnowledgeOperation({ type: 'upsert-person', person }, VAULT);
  assert.equal(containsCredential(JSON.stringify(upsertPerson)), false);
  assert.equal(upsertPerson.person.name, 'Robin Example');

  const value = { operations: [{ type: 'upsert-knowledge', article }, { type: 'upsert-person', person }] };
  const allowed = new Set([DIGEST]);
  assert.throws(() => compileResult(value, allowed, new Map(), new Map(), new Map(), runtime, 16, []), /SCHEMA_FAILURE/u);
  const blockSkipped = [];
  const blockOperations = compileResult({ operations: [{ type: 'upsert-person', person }] }, allowed, new Map(), new Map(), new Map(), runtime, 16, blockSkipped);
  assert.deepEqual(blockOperations, []);
  assert.equal(blockSkipped[0].reason, 'invalid-person-operation');
  const vaultSkipped = [];
  const operations = compileResult(value, allowed, new Map(), new Map(), new Map(), runtime, 16, vaultSkipped, VAULT);
  assert.equal(operations.length, 2);
  assert.deepEqual(vaultSkipped, []);
  assert.equal(containsCredential(JSON.stringify(operations)), false);
});

test('configuration accepts an absent, block, or vault secrets block and rejects anything else', async () => {
  const config = JSON.parse(await readFile(path.join(packageRoot, 'release', 'payload', '.brain', 'config.json'), 'utf8'));
  assert.equal(Object.hasOwn(config, 'secrets'), false, 'the payload default keeps block mode by omitting the block');
  assert.doesNotThrow(() => assertAcceptedConfig(structuredClone(config)));
  for (const mode of ['block', 'vault']) assert.doesNotThrow(() => assertAcceptedConfig({ ...config, secrets: { mode } }));
  for (const secrets of [{ mode: 'open' }, { mode: 'VAULT' }, {}, { mode: 'vault', extra: true }, 'vault', null, []]) {
    assert.throws(() => assertAcceptedConfig({ ...config, secrets }), /secrets must be absent/u, JSON.stringify(secrets));
  }
  assert.equal(secretsModeOf(config), 'block');
  assert.equal(secretsModeOf({ secrets: { mode: 'block' } }), 'block');
  assert.equal(secretsModeOf({ secrets: { mode: 'vault' } }), 'vault');
  assert.deepEqual(secretsOptions(undefined), { secretsMode: 'block' });
  assert.deepEqual(secretsOptions({ secrets: { mode: 'vault' } }), VAULT);

  const schema = JSON.parse(await readFile(path.join(packageRoot, 'release', 'payload', '.brain', 'runtime', 'schemas', 'config.schema.json'), 'utf8'));
  assert.equal(schema.required.includes('secrets'), false);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.secrets.required, ['mode']);
  assert.equal(schema.properties.secrets.additionalProperties, false);
  assert.deepEqual(schema.properties.secrets.properties.mode.enum, ['block', 'vault']);
});

test('vault-mode summary persistence writes only redacted daily, continuity, and state files', async () => {
  const blocked = await temporaryVault();
  await assert.rejects(persistValidatedSummaryBatch(blocked, [credentialSummary()]), /credential/u);
  assert.deepEqual(await readdir(path.join(blocked, 'memory', 'daily')), []);

  const root = await temporaryVault();
  await writeFile(path.join(root, 'memory', 'threads.md'), `# Active Threads\n\nUser-owned note: ${FAKE.keyValue}\n`);
  const result = await persistValidatedSummaryBatch(root, [credentialSummary()], VAULT);
  assert.equal(result.persisted, true);
  const daily = await readFile(path.join(root, 'memory', 'daily', '2026-10-25.md'), 'utf8');
  assert.equal(containsCredential(daily), false);
  assert.ok(daily.includes(SECRET_REFERENCE));
  for (const name of ['recent-sessions.md', 'threads.md']) {
    const content = await readFile(path.join(root, 'memory', name), 'utf8');
    const generated = content.slice(content.indexOf('<!-- firstbrain:generated-continuity:start -->'));
    assert.equal(containsCredential(generated), false, name);
  }
  // User-owned bytes outside the generated section are preserved, not rewritten.
  assert.ok((await readFile(path.join(root, 'memory', 'threads.md'), 'utf8')).includes(FAKE.keyValue));
  const state = await readFile(path.join(root, '.brain', 'runtime', 'state', 'memory-dedup.json'), 'utf8');
  assert.equal(containsCredential(state), false);
});

test('summarizeSession accepts a credential-bearing model summary in vault mode and loses it in block mode', async () => {
  const modelSummary = credentialSummary();
  const modelOutput = JSON.stringify({
    kind: 'summary',
    title: modelSummary.title,
    summary: modelSummary.summary,
    facts: modelSummary.facts,
    decisions: modelSummary.decisions,
    projects: modelSummary.projects,
    people: modelSummary.people,
    threadUpdates: modelSummary.threadUpdates,
    tags: modelSummary.tags,
  });
  const context = (root, mode) => ({
    root,
    runtime,
    config: {
      automation: { maxChunksPerIdle: 8, compileValidatedMemory: false },
      git: { automaticCheckpoint: false },
      ...(mode ? { secrets: { mode } } : {}),
    },
    limits: AUTOMATION_LIMITS,
    clock: () => new Date(2026, 9, 25, 10, 0, 0),
    invoke: async () => modelOutput,
  });
  const options = {
    sessionKey: 'secrets-session',
    eventPrefix: 'test',
    loadMessages: async () => [
      { role: 'user', text: `Save my OpenAI key ${FAKE.openai} to the vault.`, messageDigest: 'm1' },
      { role: 'assistant', text: 'Saved to secrets/openai.md.', messageDigest: 'm2' },
    ],
  };

  for (const mode of [undefined, 'block']) {
    const root = await temporaryVault();
    await assert.rejects(summarizeSession(context(root, mode), options), (error) => error.code === 'SCHEMA_FAILURE');
    assert.deepEqual(await readdir(path.join(root, 'memory', 'daily')), []);
  }

  const root = await temporaryVault();
  const result = await summarizeSession(context(root, 'vault'), options);
  assert.equal(result.summarized, 1);
  await assertNoCredentialFiles(root, ['memory', path.join('.brain', 'runtime', 'state')]);
  const daily = await readFile(path.join(root, 'memory', 'daily', '2026-10-25.md'), 'utf8');
  assert.ok(daily.includes(SECRET_REFERENCE));
});

test('vault-mode compile persistence redacts articles and person blocks and keeps user-owned note text', async () => {
  const root = await temporaryVault();
  await mkdir(path.join(root, 'people'), { recursive: true });
  const userText = `# Robin Example\n\nWifi ${FAKE.keyValue}\n`;
  await writeFile(path.join(root, 'people', 'Robin Example.md'), userText);
  const operations = [
    { type: 'upsert-knowledge', article: { slug: 'deploy-keys', title: 'Deploy keys', body: `Use ${FAKE.github}.`, sourceDigests: [DIGEST], tags: [] } },
    { type: 'upsert-person', person: { name: 'Robin Example', relation: '', involvement: `Holds ${FAKE.bearer}`, facts: [], sourceDigests: [DIGEST] } },
  ];

  const blocked = await temporaryVault();
  await mkdir(path.join(blocked, 'people'), { recursive: true });
  await writeFile(path.join(blocked, 'people', 'Robin Example.md'), userText);
  await assert.rejects(persistCompiledKnowledgeOperations(blocked, operations, { today: '2026-10-25' }), /credential/u);
  const blockedPerson = await persistCompiledKnowledgeOperations(blocked, [operations[1]].map((item) => ({
    ...item, person: { ...item.person, involvement: 'Safe involvement.' },
  })), { today: '2026-10-25' });
  assert.deepEqual(blockedPerson.skippedPeople, [{ name: 'Robin Example', reason: 'note-fails-content-safety' }]);

  const result = await persistCompiledKnowledgeOperations(root, operations, { today: '2026-10-25', ...VAULT });
  assert.deepEqual(result.skippedPeople, []);
  await assertNoCredentialFiles(root, [path.join('knowledge', 'concepts')]);
  const note = await readFile(path.join(root, 'people', 'Robin Example.md'), 'utf8');
  assert.ok(note.startsWith(userText), 'user-owned note text changed');
  const block = runtime.inspectPersonNote(note).block;
  assert.equal(containsCredential(block), false);
  assert.ok(block.includes(SECRET_REFERENCE));
});

test('automatic checkpoint commits credential-bearing user text in vault mode and refuses it in block mode', async () => {
  const setup = async () => {
    const root = await temporaryVault();
    execFileSync('git', ['init', '-q'], { cwd: root });
    await mkdir(path.join(root, 'people'), { recursive: true });
    await writeFile(path.join(root, 'people', 'Robin Example.md'), `# Robin Example\n\nWifi ${FAKE.keyValue}\n`);
    return root;
  };
  const now = new Date(2026, 9, 25, 20, 0, 0);
  const blocked = await setup();
  await assert.rejects(createCheckpoint(blocked, { mode: 'automatic', now, paths: ['people/Robin Example.md'] }), /credential/u);
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: blocked, encoding: 'utf8' }).trim(), '');
  await assert.rejects(createCheckpoint(blocked, { mode: 'automatic', now, paths: ['people/Robin Example.md'], secretsMode: 'open' }), /secretsMode/u);

  const root = await setup();
  const ctx = { root, runtime, config: { git: { automaticCheckpoint: true }, secrets: { mode: 'vault' } }, clock: () => now };
  const checkpoint = await automaticCheckpoint(ctx, ['people/Robin Example.md']);
  assert.equal(checkpoint.committed, true);
  const committed = execFileSync('git', ['show', '--pretty=', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.match(committed, /people\/Robin Example\.md/u);

  // The transcript check still applies in vault mode.
  const transcript = await setup();
  await writeFile(path.join(transcript, 'people', 'Robin Example.md'), 'User: first\nAssistant: second\n');
  await assert.rejects(createCheckpoint(transcript, { mode: 'automatic', now, paths: ['people/Robin Example.md'], ...VAULT }), /transcript/u);
});

test('manual checkpoint commits the secrets vault folder', async () => {
  const root = await temporaryVault();
  execFileSync('git', ['init', '-q'], { cwd: root });
  await mkdir(path.join(root, 'secrets'), { recursive: true });
  const entry = ['---', 'sensitivity: secret', 'tags: [secret]', '---', '', '# GitHub', '', '- service: GitHub', '- kind: token',
    '- account: example', `- value: ${FAKE.github}`, '- where used: CI', '- updated: 2026-10-25', ''].join('\n');
  await writeFile(path.join(root, 'secrets', 'github.md'), entry);
  const result = await createCheckpoint(root, { mode: 'manual', explicitlyRequested: true, ...VAULT });
  assert.equal(result.committed, true);
  assert.equal(execFileSync('git', ['show', 'HEAD:secrets/github.md'], { cwd: root, encoding: 'utf8' }), entry);
});
