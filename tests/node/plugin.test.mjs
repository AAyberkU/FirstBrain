import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import plugin, {
  PLUGIN_LIMITS,
  createFirstBrainServer,
  server,
  waitForFirstBrainQueue,
} from '../../src/firstbrain.mjs';
import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import { persistCompiledKnowledge, transactionalWriteFiles } from '../../release/payload/.brain/runtime/index.mjs';
import { PACKAGE_VERSION } from '../../release/payload/.brain/runtime/automation.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const sourcePlugin = path.join(packageRoot, 'src', 'firstbrain.mjs');
const payload = path.join(packageRoot, 'release', 'payload');
const temporaryRoots = [];

function jsonPart(value) {
  return { type: 'text', text: JSON.stringify(value) };
}

function validSummary(title = 'Validated work') {
  return {
    kind: 'summary',
    title,
    summary: 'Durable work was completed and validated.',
    facts: ['A stable fact was recorded.'],
    decisions: ['A durable decision was made.'],
    projects: ['FirstBrain'],
    people: [],
    threadUpdates: [{ id: 'complete-verification', operation: 'open', text: 'Complete verification.' }],
    tags: ['memory'],
  };
}

async function createVault(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-plugin-'));
  temporaryRoots.push(root);
  await cp(path.join(payload, '.brain', 'runtime'), path.join(root, '.brain', 'runtime'), { recursive: true });
  await mkdir(path.join(root, '.brain', 'managed'), { recursive: true });
  await mkdir(path.join(root, '.kilo', 'plugin'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Fixture instructions\n');
  await writeFile(path.join(root, '.firstbrain-version'), `${PACKAGE_VERSION}\n`);
  await writeFile(path.join(root, 'knowledge', 'index.md'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
  for (const [name, content] of Object.entries({
    'profile.md': '# Durable Profile\n',
    'rules.md': '# Durable Rules\n',
    'recent-sessions.md': '# Recent Sessions\n',
    'threads.md': '# Active Threads\n',
  })) {
    await writeFile(path.join(root, 'memory', name), content);
  }
  await cp(path.join(payload, 'memory', 'processed-daily.json'), path.join(root, 'memory', 'processed-daily.json'));

  const config = JSON.parse(await readFile(path.join(payload, '.brain', 'config.json'), 'utf8'));
  // The release payload enables only Claude Code (install.mjs --harness claude, the default); the
  // plugin runs in vaults installed with --harness kilo or both.
  config.harnesses.kilo.enabled = true;
  config.automation.compileLocalHour = options.compileLocalHour ?? 23;
  if (options.maxChunksPerIdle !== undefined) config.automation.maxChunksPerIdle = options.maxChunksPerIdle;
  if (options.compileRetryBackoffMinutes !== undefined) config.automation.compileRetryBackoffMinutes = options.compileRetryBackoffMinutes;
  if (options.compileRetryMaxAttempts !== undefined) config.automation.compileRetryMaxAttempts = options.compileRetryMaxAttempts;
  if (options.summaryModel !== undefined) config.models.summary = options.summaryModel;
  if (options.compileModel !== undefined) config.models.compile = options.compileModel;
  await writeFile(path.join(root, '.brain', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  const kiloConfig = await readFile(path.join(payload, '.kilo', 'kilo.json'));
  await writeFile(path.join(root, '.kilo', 'kilo.json'), kiloConfig);
  const bytes = await readFile(sourcePlugin);
  const pluginPath = path.join(root, '.kilo', 'plugin', 'firstbrain.mjs');
  await writeFile(pluginPath, bytes);
  const entryBytes = Buffer.from("export { default } from './firstbrain.mjs';\n");
  await writeFile(path.join(root, '.kilo', 'plugin', 'firstbrain.js'), entryBytes);
  await writeFile(path.join(root, '.brain', 'managed', 'installed-manifest.json'), `${JSON.stringify({
    schemaVersion: 1,
    package: 'firstbrain',
    version: PACKAGE_VERSION,
    files: [
      {
        path: '.kilo/kilo.json',
        sha256: createHash('sha256').update(kiloConfig).digest('hex'),
        size: kiloConfig.length,
      },
      {
        path: '.kilo/plugin/firstbrain.js',
        sha256: createHash('sha256').update(entryBytes).digest('hex'),
        size: entryBytes.length,
      },
      {
        path: '.kilo/plugin/firstbrain.mjs',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
      },
    ],
  }, null, 2)}\n`);
  return root;
}

async function initializeVaultGit(root) {
  await mkdir(path.join(root, 'workspace'), { recursive: true });
  await writeFile(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  await writeFile(path.join(root, '.gitignore'), [
    '.brain/runtime/state/*',
    '# Workspace children without .git are owned by Brain root Git.',
    '# Direct children with a .git file or directory are independent and explicitly ignored.',
    '# firstbrain:workspace-independent:start',
    '# firstbrain:workspace-independent:end',
    '',
  ].join('\n'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '--all'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=FirstBrain', '-c', 'user.email=firstbrain@local.invalid', 'commit', '-q', '-m', 'baseline'], { cwd: root });
}

function createMockClient({ messageMap, responder, onCreate, toolIDs = ['read', 'mcp_fixture_unknown'], deleteResponder }) {
  let childNumber = 0;
  const calls = { messages: [], create: [], prompt: [], delete: [], toolIDs: [] };
  const session = {
    async messages(request) {
      calls.messages.push(request);
      return { data: messageMap.get(request.path.id) ?? [] };
    },
    async create(request) {
      calls.create.push(request);
      const data = { id: `child-${++childNumber}`, title: request.body.title };
      await onCreate?.(data);
      return { data };
    },
    async prompt(request) {
      calls.prompt.push(request);
      const response = await responder(request, calls.prompt.length);
      return { data: { info: { id: `response-${calls.prompt.length}`, role: 'assistant' }, parts: response } };
    },
    async delete(request) {
      calls.delete.push(request);
      return { data: deleteResponder ? await deleteResponder(request, calls.delete.length) : true };
    },
  };
  const tool = {
    async ids(request) {
      calls.toolIDs.push(request);
      return { data: toolIDs };
    },
  };
  return { client: { session, tool }, calls };
}

async function startPlugin(root, mock, options = {}) {
  const serverOptions = {
    clock: options.clock ?? (() => new Date(2026, 7, 27, 12, 0, 0)),
    limits: options.limits,
    checkpointOptions: options.checkpointOptions,
  };
  if (!options.useRuntimeCheckpoint) serverOptions.checkpoint = options.checkpoint ?? (async () => {});
  const pluginServer = createFirstBrainServer(serverOptions);
  return pluginServer({
    client: mock.client,
    directory: root,
    project: root,
    worktree: root,
    serverUrl: new URL('http://127.0.0.1:1'),
  });
}

async function idle(hooks, sessionID) {
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID } } });
  await waitForFirstBrainQueue(hooks);
}

async function stateText(root) {
  const stateRoot = path.join(root, '.brain', 'runtime', 'state');
  const values = [];
  async function visit(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) await visit(target);
        else values.push(await readFile(target, 'utf8'));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  await visit(stateRoot);
  return values.join('\n');
}

test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

test('module exports the verified local-plugin shape', () => {
  assert.equal(plugin.id, 'firstbrain');
  assert.equal(plugin.server, server);
  assert.equal(typeof plugin.server, 'function');
  assert.deepEqual(Object.keys(plugin).sort(), ['id', 'server']);
});

test('idle callback returns before owned queued model work completes', { timeout: 5_000 }, async () => {
  const root = await createVault();
  const messageMap = new Map([['queued-session', [
    { info: { id: 'queued-user', role: 'user' }, parts: [{ type: 'text', text: 'Queued source.' }] },
  ]]]);
  let releasePrompt;
  let markStarted;
  const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
  const promptStarted = new Promise((resolve) => { markStarted = resolve; });
  const mock = createMockClient({
    messageMap,
    responder: async () => {
      markStarted();
      await promptGate;
      return [jsonPart(validSummary('Queued summary'))];
    },
  });
  const hooks = await startPlugin(root, mock);
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'queued-session' } } });
  await promptStarted;
  assert.equal(mock.calls.delete.length, 0, 'queued work completed before its model gate was released');
  releasePrompt();
  await waitForFirstBrainQueue(hooks);
  assert.equal(mock.calls.delete.length, 1);
});

test('idle queue deduplicates, handles later turns, filters parts, guards recursion, and uses configured models', async () => {
  const root = await createVault();
  const messageMap = new Map([['main-session', [
    {
      info: { id: 'user-1', role: 'user' },
      parts: [
        { type: 'text', text: 'PERSONAL_RAW_SENTINEL first turn' },
        { type: 'reasoning', text: 'FORBIDDEN_REASONING' },
        { type: 'file', text: 'FORBIDDEN_FILE' },
        { type: 'text', text: 'FORBIDDEN_SYNTHETIC', synthetic: true },
      ],
    },
    {
      info: { id: 'assistant-1', role: 'assistant' },
      parts: [
        { type: 'text', text: 'Final assistant result.' },
        { type: 'tool', text: 'FORBIDDEN_TOOL' },
        { type: 'text', text: 'FORBIDDEN_IGNORED', ignored: true },
      ],
    },
  ]]]);
  let hooks;
  let internalID;
  const mock = createMockClient({
    messageMap,
    async onCreate(child) {
      internalID = child.id;
      if (hooks) await hooks.event({ event: { type: 'session.idle', properties: { sessionID: child.id } } });
    },
    responder: async () => [jsonPart(validSummary())],
  });
  hooks = await startPlugin(root, mock);

  await idle(hooks, 'main-session');
  await idle(hooks, 'main-session');
  assert.equal(mock.calls.prompt.length, 1, 'duplicate idle event invoked the model');
  assert.equal(mock.calls.create.length, 1);
  assert.equal(mock.calls.delete.length, 1);
  assert.match(mock.calls.create[0].body.title, /^__FIRSTBRAIN_INTERNAL__:[a-f0-9-]+:summary:/u);
  assert.equal(mock.calls.messages.some((call) => call.path.id === internalID), false, 'internal idle recursed');
  const firstPrompt = mock.calls.prompt[0].body;
  assert.deepEqual(firstPrompt.model, { providerID: 'openai', modelID: 'gpt-6-luna' });
  assert.equal(Object.values(firstPrompt.tools).every((value) => value === false), true);
  assert.equal(firstPrompt.tools.bash, false);
  assert.equal(firstPrompt.tools.edit, false);
  assert.equal(firstPrompt.tools.mcp_fixture_unknown, false);
  assert.match(firstPrompt.parts[0].text, /PERSONAL_RAW_SENTINEL/u);
  assert.doesNotMatch(firstPrompt.parts[0].text, /FORBIDDEN_REASONING|FORBIDDEN_TOOL|FORBIDDEN_FILE|FORBIDDEN_SYNTHETIC|FORBIDDEN_IGNORED/u);

  messageMap.get('main-session').push(
    { info: { id: 'user-2', role: 'user' }, parts: [{ type: 'text', text: 'A legitimate later turn.' }] },
    { info: { id: 'assistant-2', role: 'assistant' }, parts: [{ type: 'text', text: 'Later final result.' }] },
  );
  await idle(hooks, 'main-session');
  assert.equal(mock.calls.prompt.length, 2, 'later turn was incorrectly deduplicated');
  assert.equal(mock.calls.create.length, 2);
  assert.equal(mock.calls.delete.length, 2);
  const laterInput = JSON.parse(mock.calls.prompt[1].body.parts[0].text);
  assert.deepEqual(Object.keys(laterInput), ['projectNames', 'existingThreadIds', 'existingThreads', 'messages']);
  assert.deepEqual(laterInput.existingThreadIds, ['complete-verification']);
  assert.deepEqual(laterInput.existingThreads, [{ id: 'complete-verification', text: 'Complete verification.' }]);
  assert.deepEqual(laterInput.projectNames, []);

  const daily = await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'utf8');
  assert.equal((daily.match(/## Validated work/gu) ?? []).length, 2);
  const storedState = await stateText(root);
  assert.doesNotMatch(storedState, /PERSONAL_RAW_SENTINEL|Final assistant result|FORBIDDEN_/u);

  const nextSessionSystem = { system: [] };
  await hooks['experimental.chat.system.transform']({ sessionID: 'future-session' }, nextSessionSystem);
  assert.match(nextSessionSystem.system.join('\n'), /Durable work was completed and validated/u);
  assert.match(nextSessionSystem.system.join('\n'), /Complete verification/u);
  assert.doesNotMatch(nextSessionSystem.system.join('\n'), /PERSONAL_RAW_SENTINEL|Final assistant result/u);

  const internalSystem = { system: [] };
  await hooks['experimental.chat.system.transform']({ sessionID: internalID }, internalSystem);
  assert.deepEqual(internalSystem.system, []);
});

test('malformed JSON is rejected without cursor advancement and retries successfully', async () => {
  const root = await createVault();
  const messageMap = new Map([['retry-session', [
    { info: { id: 'retry-user', role: 'user' }, parts: [{ type: 'text', text: 'Retry-safe source.' }] },
    { info: { id: 'retry-assistant', role: 'assistant' }, parts: [{ type: 'text', text: 'Retry-safe result.' }] },
  ]]]);
  const mock = createMockClient({
    messageMap,
    responder: async (_request, number) => number === 1
      ? [{ type: 'text', text: 'not-json' }]
      : [jsonPart(validSummary('Recovered summary'))],
  });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'retry-session');
  const firstHealth = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(firstHealth.code, 'SCHEMA_FAILURE');
  const exactRetryChunk = mock.calls.prompt[0].body.parts[0].text;
  await assert.rejects(readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'), /ENOENT/u);

  await idle(hooks, 'retry-session');
  assert.equal(mock.calls.prompt.length, 2);
  assert.equal(mock.calls.prompt[1].body.parts[0].text, exactRetryChunk);
  assert.equal(mock.calls.delete.length, 2, 'child sessions were not deleted across failure and retry');
  const daily = await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'utf8');
  assert.match(daily, /## Recovered summary/u);
  const cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.keys(cursor.sessions).length, 1);
});

test('validated no-content result advances the cursor without writing daily memory', async () => {
  const root = await createVault();
  const messageMap = new Map([['empty-session', [
    { info: { id: 'empty-user', role: 'user' }, parts: [{ type: 'text', text: 'Transient content.' }] },
  ]]]);
  const mock = createMockClient({ messageMap, responder: async () => [jsonPart({ kind: 'no-content' })] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'empty-session');
  await idle(hooks, 'empty-session');
  assert.equal(mock.calls.prompt.length, 1);
  const cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.values(cursor.sessions)[0].status, 'no-content');
  assert.deepEqual(await readdir(path.join(root, 'memory', 'daily')), []);
});

test('oversized single message drains by digest and character offset in one idle job', async () => {
  const root = await createVault();
  const source = 'X'.repeat(30_000);
  const messageMap = new Map([['oversized-session', [
    { info: { id: 'oversized-user', role: 'user' }, parts: [{ type: 'text', text: source }] },
  ]]]);
  const mock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary('Chunk summary'))] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'oversized-session');
  assert.equal(mock.calls.prompt.length, 2);
  const supplied = mock.calls.prompt.flatMap((call) => JSON.parse(call.body.parts[0].text).messages).map((entry) => entry.text).join('');
  assert.equal(supplied, source);
  const cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.values(cursor.sessions)[0].characterOffset, source.length);
  // Both chunks of the job belong to one session: one recent-sessions line with its part count.
  const recent = await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8');
  assert.match(recent, /^- 2026-08-27 · kilo · Chunk summary \(2 parts\) · \[\[memory\/daily\/2026-08-27\|daily\]\]$/mu);
  assert.equal((recent.match(/^- \d{4}-\d{2}-\d{2} · /gmu) ?? []).length, 1);
  await assert.rejects(readFile(path.join(root, 'memory', 'last-session.md')), /ENOENT/u);
});

test('multi-chunk schema failure persists neither earlier summaries nor cursor and retries the exact boundary', async () => {
  const root = await createVault();
  const source = 'R'.repeat(30_000);
  const messageMap = new Map([['chunk-retry', [
    { info: { id: 'chunk-retry-user', role: 'user' }, parts: [{ type: 'text', text: source }] },
  ]]]);
  const mock = createMockClient({
    messageMap,
    responder: async (_request, number) => number === 2 ? [{ type: 'text', text: 'not-json' }] : [jsonPart(validSummary('Retry chunk'))],
  });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'chunk-retry');
  await assert.rejects(readFile(path.join(root, 'memory', 'daily', '2026-08-27.md')), /ENOENT/u);
  await assert.rejects(readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json')), /ENOENT/u);
  assert.equal(JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8')).code, 'SCHEMA_FAILURE');
  const firstBoundary = mock.calls.prompt[0].body.parts[0].text;
  await idle(hooks, 'chunk-retry');
  assert.equal(mock.calls.prompt.length, 4);
  assert.equal(mock.calls.prompt[2].body.parts[0].text, firstBoundary);
  const recent = await readFile(path.join(root, 'memory', 'recent-sessions.md'), 'utf8');
  assert.match(recent, /· Retry chunk \(2 parts\) ·/u);
});

test('aggregate histories over 24k drain every bounded chunk without skipping messages', async () => {
  const root = await createVault();
  const texts = ['A'.repeat(13_000), 'B'.repeat(17_000), 'C'.repeat(19_000)];
  const messageMap = new Map([['aggregate-session', texts.map((text, index) => ({
    info: { id: `aggregate-${index}`, role: index % 2 ? 'assistant' : 'user' }, parts: [{ type: 'text', text }],
  }))]]);
  const mock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary('Aggregate chunk'))] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'aggregate-session');
  assert.ok(mock.calls.prompt.length >= 3);
  const supplied = mock.calls.prompt.flatMap((call) => JSON.parse(call.body.parts[0].text).messages).map((entry) => entry.text).join('');
  assert.equal(supplied, texts.join(''));
});

test('chunk limit leaves explicit pending health and resumes without advancing past pending text', async () => {
  const root = await createVault({ maxChunksPerIdle: 2 });
  const source = 'P'.repeat(70_000);
  const messageMap = new Map([['pending-session', [
    { info: { id: 'pending-user', role: 'user' }, parts: [{ type: 'text', text: source }] },
  ]]]);
  const mock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary('Pending chunk'))] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'pending-session');
  let health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'PENDING_CHUNKS');
  let cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.values(cursor.sessions)[0].characterOffset, 48_000);
  await idle(hooks, 'pending-session');
  health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'READY');
  cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.values(cursor.sessions)[0].characterOffset, source.length);
  const supplied = mock.calls.prompt.flatMap((call) => JSON.parse(call.body.parts[0].text).messages).map((entry) => entry.text).join('');
  assert.equal(supplied, source);
});

test('tool enumeration is mandatory and fails closed before child creation', async () => {
  const root = await createVault();
  const messageMap = new Map([['tool-session', [{ info: { id: 'tool-user', role: 'user' }, parts: [{ type: 'text', text: 'Tool-safe source.' }] }]]]);
  const mock = createMockClient({ messageMap, toolIDs: [], responder: async () => [jsonPart(validSummary())] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'tool-session');
  assert.equal(mock.calls.create.length, 0);
  assert.equal(mock.calls.prompt.length, 0);
  const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'TOOL_ENUMERATION_FAILURE');
});

test('compiler runs at most once per local day and persists allowlisted operations with provenance', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  const messages = [
    { info: { id: 'compile-user-1', role: 'user' }, parts: [{ type: 'text', text: 'Compile this durable fact.' }] },
    { info: { id: 'compile-assistant-1', role: 'assistant' }, parts: [{ type: 'text', text: 'Durable result.' }] },
  ];
  const messageMap = new Map([['compile-session', messages]]);
  let compileCalls = 0;
  const mock = createMockClient({
    messageMap,
    responder: async (request) => {
      if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Compilation source'))];
      compileCalls += 1;
      const input = JSON.parse(request.body.parts[0].text);
      return [jsonPart({
        operations: [{
          type: 'upsert-knowledge',
          article: {
            slug: 'compiled-fact',
            title: 'Compiled fact',
            body: 'A provenance-backed compiled fact.',
            sourceDigests: [input.allowedSourceDigests[0]],
            tags: ['compiled'],
          },
        }],
      })];
    },
  });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => new Date(2026, 7, 27, 20, 0, 0),
    checkpoint: async (_vault, paths) => checkpoints.push(paths),
  });
  await idle(hooks, 'compile-session');
  assert.equal(compileCalls, 1);
  assert.deepEqual(mock.calls.prompt.map((call) => call.body.model), [
    { providerID: 'openai', modelID: 'gpt-6-luna' },
    { providerID: 'openai', modelID: 'gpt-6-sol' },
  ]);
  const article = await readFile(path.join(root, 'knowledge', 'concepts', 'compiled-fact.md'), 'utf8');
  assert.match(article, /type: compiled-knowledge/u);
  assert.match(article, /source-digests/u);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].some((item) => item.endsWith(path.join('knowledge', 'concepts', 'compiled-fact.md'))), true);
  // The retired memory/last-session.md is absent here, so its (possible) deletion is listed too.
  for (const expected of [path.join('memory', 'daily', '2026-08-27.md'), path.join('memory', 'recent-sessions.md'), path.join('memory', 'threads.md'), path.join('memory', 'last-session.md'), path.join('knowledge', 'index.md')]) {
    assert.equal(checkpoints[0].includes(expected), true, `checkpoint omitted ${expected}`);
  }

  messages.push(
    { info: { id: 'compile-user-2', role: 'user' }, parts: [{ type: 'text', text: 'Another same-day fact.' }] },
    { info: { id: 'compile-assistant-2', role: 'assistant' }, parts: [{ type: 'text', text: 'Another durable result.' }] },
  );
  await idle(hooks, 'compile-session');
  assert.equal(compileCalls, 1, 'compiler ran more than once on the same local date');
  const forced = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile', sessionID: 'compile-session', arguments: '' }, forced);
  assert.equal(compileCalls, 2, 'forced compile did not bypass the successful-date gate for changed summaries');
  assert.match(forced.parts[0].text, /: executed \(persisted;/u);
  const duplicate = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile', sessionID: 'compile-session', arguments: '' }, duplicate);
  assert.equal(compileCalls, 2, 'forced compile bypassed summary digest deduplication');
  assert.match(duplicate.parts[0].text, /no-op \(no-pending-summaries\)/u);
});

test('existing-concept upsert preserves historical provenance across two compile batches', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const messages = [{ info: { id: 'provenance-user-1', role: 'user' }, parts: [{ type: 'text', text: 'Provenance topic first batch.' }] }];
  const messageMap = new Map([['provenance-two-batches', messages]]);
  const batchDigests = [];
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') {
      return [jsonPart(validSummary(request.body.parts[0].text.includes('second batch') ? 'Provenance topic second' : 'Provenance topic first'))];
    }
    const input = JSON.parse(request.body.parts[0].text);
    const sourceDigest = input.allowedSourceDigests[0];
    batchDigests.push(sourceDigest);
    return [jsonPart({ operations: [{ type: 'upsert-knowledge', article: {
      slug: 'provenance-topic', title: 'Provenance topic', body: `Compiled batch ${batchDigests.length}.`, sourceDigests: [sourceDigest], tags: ['provenance'],
    } }] })];
  } });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'provenance-two-batches');
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  messages.push({ info: { id: 'provenance-user-2', role: 'user' }, parts: [{ type: 'text', text: 'Provenance topic second batch.' }] });
  await idle(hooks, 'provenance-two-batches');
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  assert.equal(batchDigests.length, 2);
  assert.notEqual(batchDigests[0], batchDigests[1]);
  const article = await readFile(path.join(root, 'knowledge', 'concepts', 'provenance-topic.md'), 'utf8');
  assert.match(article, new RegExp(batchDigests[0]));
  assert.match(article, new RegExp(batchDigests[1]));
});

test('compiler writes person notes from summary people, supplies their generated block, and checkpoints them', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  await mkdir(path.join(root, 'people'), { recursive: true });
  await writeFile(path.join(root, 'people', '_index.md'), '# People\n\nHuman introduction.\n');
  const messages = [{ info: { id: 'people-user-1', role: 'user' }, parts: [{ type: 'text', text: 'Robin Example reviews my designs.' }] }];
  const messageMap = new Map([['people-session', messages]]);
  const inputs = [];
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') {
      return [jsonPart({ ...validSummary('Design review'), people: ['Robin Example — colleague — reviews the sample designs'] })];
    }
    const input = JSON.parse(request.body.parts[0].text);
    inputs.push(input);
    const second = inputs.length > 1;
    return [jsonPart({ operations: [{ type: 'upsert-person', person: {
      name: 'Robin Example',
      relation: 'colleague',
      involvement: second ? 'Reviews and approves the sample designs.' : 'Reviews the sample designs.',
      facts: [{ date: '2026-08-27', text: second ? 'Approved the second draft.' : 'Started reviewing the designs.' }],
      sourceDigests: [input.allowedSourceDigests[0]],
    } }] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => new Date(2026, 7, 27, 20, 0, 0),
    checkpoint: async (_vault, paths) => checkpoints.push(paths),
  });
  await idle(hooks, 'people-session');
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].personCatalog, []);
  assert.deepEqual(inputs[0].personContext, []);
  assert.match(inputs[0].pendingSummaries[0].markdown, /### People\n\n- Robin Example — colleague — reviews the sample designs/u);
  const target = path.join(root, 'people', 'Robin Example.md');
  const created = await readFile(target, 'utf8');
  assert.match(created, /^# Robin Example\n\n## Notes\n\n<!-- firstbrain:generated-person:start -->/u);
  assert.equal(checkpoints.length, 1);
  assert.ok(checkpoints[0].includes(path.join('people', 'Robin Example.md')));
  assert.ok(checkpoints[0].includes(path.join('people', '_index.md')));

  const edited = created.replace('## Notes\n\n', '## Notes\n\nPrefers written feedback.\n\n');
  await writeFile(target, edited);
  messages.push({ info: { id: 'people-user-2', role: 'user' }, parts: [{ type: 'text', text: 'Robin Example approved the draft.' }] });
  await idle(hooks, 'people-session');
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[1].personCatalog, ['Robin Example']);
  assert.equal(inputs[1].personContext.length, 1);
  assert.equal(inputs[1].personContext[0].name, 'Robin Example');
  assert.match(inputs[1].personContext[0].generatedProfile, /Started reviewing the designs\./u);
  const updated = await readFile(target, 'utf8');
  assert.match(updated, /Prefers written feedback\./u);
  assert.match(updated, /Approved the second draft\./u);
  assert.equal((updated.match(/firstbrain:generated-person:/gu) ?? []).length, 2);
  const state = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.deepEqual(state.lastSkippedPeople, []);
});

test('invalid person operations are dropped without failing the batch, its knowledge, other people, or the ledger', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  const messages = [{ info: { id: 'bad-person-user-1', role: 'user' }, parts: [{ type: 'text', text: 'Robin Example and a concept.' }] }];
  const mock = createMockClient({ messageMap: new Map([['bad-person-session', messages]]), responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Mixed batch'))];
    const digest = JSON.parse(request.body.parts[0].text).allowedSourceDigests[0];
    const person = (name, extra = {}) => ({ type: 'upsert-person', person: {
      name, relation: '', involvement: 'Sample involvement.', facts: [{ date: '2026-08-27', text: 'Sample fact.' }], sourceDigests: [digest], ...extra,
    } });
    return [jsonPart({ operations: [
      { type: 'upsert-knowledge', article: { slug: 'mixed-concept', title: 'Mixed concept', body: 'Kept knowledge.', sourceDigests: [digest], tags: [] } },
      person('Robin Example'),
      person('Bad/Name'),
      person('Oversize Person', { involvement: 'x'.repeat(4_001) }),
      person('Foreign Digest', { sourceDigests: ['f'.repeat(64)] }),
    ] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => new Date(2026, 7, 27, 20, 0, 0),
    checkpoint: async (_vault, paths) => checkpoints.push(paths),
  });
  await idle(hooks, 'bad-person-session');
  assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'mixed-concept.md'), 'utf8'), /Kept knowledge\./u);
  assert.match(await readFile(path.join(root, 'people', 'Robin Example.md'), 'utf8'), /firstbrain:generated-person:start/u);
  assert.deepEqual((await readdir(path.join(root, 'people'))).sort(), ['Robin Example.md', '_index.md']);
  const ledger = JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'));
  assert.equal(ledger.processed.length, 1, 'the batch did not advance the ledger');
  const state = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.equal(state.lastRunStatus, 'persisted');
  assert.deepEqual(state.lastSkippedPeople, [
    { name: '(invalid name)', reason: 'invalid-person-operation' },
    { name: 'Oversize Person', reason: 'invalid-person-operation' },
    { name: 'Foreign Digest', reason: 'person-digest-not-allowlisted' },
  ]);
  assert.equal(checkpoints.length, 1);
  assert.ok(checkpoints[0].includes(path.join('people', 'Robin Example.md')));
});

test('compiler retires only slug-addressed compiled context and checkpoints the deletion', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  await persistCompiledKnowledge(root, {
    slug: 'retire-me', title: 'Retire me', body: 'Superseded compiled knowledge.', sourceDigests: ['8'.repeat(64)], tags: [],
  });
  const messageMap = new Map([['retirement-session', [
    { info: { id: 'retire-user', role: 'user' }, parts: [{ type: 'text', text: 'A validated replacement supersedes old compiled knowledge.' }] },
  ]]]);
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Retirement source'))];
    const input = JSON.parse(request.body.parts[0].text);
    assert.deepEqual(input.compiledContext.map((item) => item.slug), ['retire-me']);
    assert.match(input.compiledContext[0].markdown, /type: compiled-knowledge/u);
    return [jsonPart({ operations: [{ type: 'retire-knowledge', slug: 'retire-me' }] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => new Date(2026, 7, 27, 20, 0, 0),
    checkpoint: async (_vault, paths) => checkpoints.push(paths),
  });
  await idle(hooks, 'retirement-session');
  await assert.rejects(readFile(path.join(root, 'knowledge', 'concepts', 'retire-me.md')), /ENOENT/u);
  assert.doesNotMatch(await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8'), /retire-me/u);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].includes(path.join('knowledge', 'concepts', 'retire-me.md')), true);
  assert.equal(checkpoints[0].includes(path.join('knowledge', 'index.md')), true);
});

test('compiler rejects retirement of an existing concept whose full content was not supplied', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  await persistCompiledKnowledge(root, {
    slug: 'included', title: 'Included', body: 'A'.repeat(80), sourceDigests: ['9'.repeat(64)], tags: [],
  });
  await persistCompiledKnowledge(root, {
    slug: 'zz-excluded', title: 'Excluded', body: 'B'.repeat(80), sourceDigests: ['a'.repeat(64)], tags: [],
  });
  const target = path.join(root, 'knowledge', 'concepts', 'included.md');
  const before = await readFile(target);
  const messageMap = new Map([['excluded-retirement', [
    { info: { id: 'excluded-retirement-user', role: 'user' }, parts: [{ type: 'text', text: 'Validated retirement evidence.' }] },
  ]]]);
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Excluded retirement'))];
    const input = JSON.parse(request.body.parts[0].text);
    assert.deepEqual(input.compiledContext.map((item) => item.slug), ['zz-excluded']);
    return [jsonPart({ operations: [{ type: 'retire-knowledge', slug: 'included' }] })];
  } });
  const hooks = await startPlugin(root, mock, {
    clock: () => new Date(2026, 7, 27, 20, 0, 0), limits: { compileContextCharacters: 500 },
  });
  await idle(hooks, 'excluded-retirement');
  assert.deepEqual(await readFile(target), before);
  const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'SCHEMA_FAILURE');
});

test('compiler detects a compiled-context hash race before retirement persistence', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  await persistCompiledKnowledge(root, {
    slug: 'raced', title: 'Raced', body: 'Original compiled bytes.', sourceDigests: ['b'.repeat(64)], tags: [],
  });
  const target = path.join(root, 'knowledge', 'concepts', 'raced.md');
  const messageMap = new Map([['raced-retirement', [
    { info: { id: 'raced-user', role: 'user' }, parts: [{ type: 'text', text: 'Validated retirement evidence.' }] },
  ]]]);
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Raced retirement'))];
    await writeFile(target, `${await readFile(target, 'utf8')}external change\n`);
    return [jsonPart({ operations: [{ type: 'retire-knowledge', slug: 'raced' }] })];
  } });
  const hooks = await startPlugin(root, mock, { clock: () => new Date(2026, 7, 27, 20, 0, 0) });
  await idle(hooks, 'raced-retirement');
  assert.match(await readFile(target, 'utf8'), /external change/u);
  assert.match(await readFile(path.join(root, 'knowledge', 'index.md'), 'utf8'), /raced/u);
  const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'WRITE_FAILURE');
});

test('compiler retries transient API, schema, and persistence failures on the same day with backoff', async (context) => {
  for (const failure of ['api', 'schema', 'persistence']) {
    await context.test(failure, async () => {
      const root = await createVault({ compileLocalHour: 18, compileRetryBackoffMinutes: 5 });
      if (failure === 'persistence') await writeFile(path.join(root, 'knowledge', 'concepts', 'blocked.md'), '# User-owned\n');
      const messageMap = new Map([['compile-retry', [
        { info: { id: `retry-${failure}`, role: 'user' }, parts: [{ type: 'text', text: `Durable ${failure} retry source.` }] },
      ]]]);
      let compileCalls = 0;
      let now = new Date(2026, 7, 27, 20, 0, 0);
      const mock = createMockClient({
        messageMap,
        responder: async (request) => {
          if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary(`Retry ${failure}`))];
          compileCalls += 1;
          if (compileCalls === 1) {
            if (failure === 'api') throw new Error('transient transport');
            if (failure === 'schema') return [{ type: 'text', text: 'malformed-json' }];
            const input = JSON.parse(request.body.parts[0].text);
            return [jsonPart({ operations: [{ type: 'upsert-knowledge', article: {
              slug: 'blocked', title: 'Blocked', body: 'Must fail safely.', sourceDigests: [input.allowedSourceDigests[0]], tags: [],
            } }] })];
          }
          return [jsonPart({ operations: [] })];
        },
      });
      const hooks = await startPlugin(root, mock, { clock: () => now });
      await idle(hooks, 'compile-retry');
      let compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
      assert.equal(compileState.lastRunStatus, 'failed');
      assert.equal(compileState.attempts, 1);
      assert.equal(compileState.lastSuccessfulLocalDate, undefined);
      await idle(hooks, 'compile-retry');
      assert.equal(compileCalls, 1, 'compile retried before backoff elapsed');
      let health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
      assert.equal(health.code, 'COMPILE_RETRY_PENDING');
      now = new Date(2026, 7, 27, 20, 6, 0);
      await idle(hooks, 'compile-retry');
      assert.equal(compileCalls, 2);
      compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
      assert.equal(compileState.lastSuccessfulLocalDate, '2026-08-27');
      assert.equal(compileState.lastRunStatus, 'no-content');
      const state = await stateText(root);
      assert.doesNotMatch(state, /transient transport|malformed-json|Must fail safely/u);
    });
  }
});

test('compiler provenance excludes fabricated, deleted, and context-excluded summary sources', async (context) => {
  await context.test('fabricated digest', async () => {
    const root = await createVault({ compileLocalHour: 18 });
    const messageMap = new Map([['fabricated', [{ info: { id: 'fab-user', role: 'user' }, parts: [{ type: 'text', text: 'Fabrication source.' }] }]]]);
    const mock = createMockClient({ messageMap, responder: async (request) => request.body.model.modelID === 'gpt-6-luna'
      ? [jsonPart(validSummary('Fabrication'))]
      : [jsonPart({ operations: [{ type: 'upsert-knowledge', article: { slug: 'fabricated', title: 'Fabricated', body: 'Unsafe provenance.', sourceDigests: ['f'.repeat(64)], tags: [] } }] })] });
    const hooks = await startPlugin(root, mock, { clock: () => new Date(2026, 7, 27, 20, 0, 0) });
    await idle(hooks, 'fabricated');
    const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
    assert.equal(health.code, 'SCHEMA_FAILURE');
    await assert.rejects(readFile(path.join(root, 'knowledge', 'concepts', 'fabricated.md')), /ENOENT/u);
  });

  await context.test('deleted summary', async () => {
    const root = await createVault({ compileLocalHour: 18 });
    let now = new Date(2026, 7, 27, 12, 0, 0);
    let compileCalls = 0;
    const messageMap = new Map([['deleted', [{ info: { id: 'deleted-user', role: 'user' }, parts: [{ type: 'text', text: 'Deleted source.' }] }]]]);
    const mock = createMockClient({ messageMap, responder: async (request) => {
      if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Deleted'))];
      compileCalls += 1; return [jsonPart({ operations: [] })];
    } });
    const hooks = await startPlugin(root, mock, { clock: () => now });
    await idle(hooks, 'deleted');
    await unlink(path.join(root, 'memory', 'daily', '2026-08-27.md'));
    now = new Date(2026, 7, 27, 20, 0, 0);
    await idle(hooks, 'deleted');
    assert.equal(compileCalls, 0);
  });

  await context.test('context-excluded digest', async () => {
    const root = await createVault({ compileLocalHour: 18 });
    let now = new Date(2026, 7, 27, 12, 0, 0);
    const messageMap = new Map([
      ['old', [{ info: { id: 'old-user', role: 'user' }, parts: [{ type: 'text', text: 'Old source.' }] }]],
      ['new', [{ info: { id: 'new-user', role: 'user' }, parts: [{ type: 'text', text: 'New source.' }] }]],
    ]);
    let excludedDigest;
    const mock = createMockClient({ messageMap, responder: async (request) => {
      if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart({
        ...validSummary(`Source ${request.body.parts[0].text.includes('Old') ? 'old' : 'new'}`),
        facts: Array.from({ length: 4 }, (_, index) => `Bounded source fact ${index} ${'F'.repeat(900)}`),
      })];
      const input = JSON.parse(request.body.parts[0].text);
      assert.equal(input.allowedSourceDigests.length, 1);
      assert.notEqual(input.allowedSourceDigests[0], excludedDigest);
      return [jsonPart({ operations: [{ type: 'upsert-knowledge', article: { slug: 'excluded', title: 'Excluded', body: 'Excluded source.', sourceDigests: [excludedDigest], tags: [] } }] })];
    } });
    const hooks = await startPlugin(root, mock, { clock: () => now, limits: { compileSummaryCharacters: 6_000, compileBatchCharacters: 6_000 } });
    await idle(hooks, 'old');
    await idle(hooks, 'new');
    const completeDaily = await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'utf8');
    excludedDigest = [...completeDaily.matchAll(/Source digest: `([a-f0-9]{64})`/gu)][1][1];
    now = new Date(2026, 7, 27, 20, 0, 0);
    await idle(hooks, 'new');
    const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
    assert.equal(health.code, 'SCHEMA_FAILURE');
  });
});

test('operational command turns advance cursors without summarization and later normal turns survive restart', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const commandMessages = [
    {
      info: { id: 'doctor-command', role: 'user', type: 'command', command: 'brain-doctor' },
      parts: [{ type: 'command', command: 'brain-doctor', text: '/brain-doctor' }],
    },
    { info: { id: 'doctor-tool-record', role: 'tool' }, parts: [{ type: 'command-result', command: 'brain-doctor', synthetic: true, text: 'VERDICT: HEALTHY' }] },
    { info: { id: 'doctor-ack', role: 'assistant' }, parts: [{ type: 'text', text: 'Doctor completed with package-owned operational details.' }] },
  ];
  const separateMessages = [
    { info: { id: 'checkpoint-command', role: 'user' }, parts: [{ type: 'command', command: 'brain-checkpoint', text: '/brain-checkpoint' }] },
    { info: { id: 'checkpoint-result', role: 'assistant', type: 'command-result', commandName: 'brain-checkpoint' }, parts: [{ type: 'command-result', command: 'brain-checkpoint', synthetic: true, text: 'CHECKPOINT NO-OP: selected paths are clean.' }] },
  ];
  const exportedCompileMessages = [
    {
      info: { id: 'exported-compile-user', role: 'user' },
      parts: [{ type: 'text', text: 'FirstBrain handled this compile request through its validated runtime: no-op (no-pending-summaries). Do not edit memory or knowledge files directly.' }],
    },
    {
      info: { id: 'exported-compile-assistant', role: 'assistant', parentID: 'exported-compile-user' },
      parts: [
        { type: 'step-start' },
        { type: 'text', text: 'Derleme doğrulanan runtime üzerinden tamamlandı. Bekleyen özet olmadığı için değişiklik yapılmadı (`no-op: no-pending-summaries`).' },
        { type: 'step-finish' },
        { type: 'text', text: '', synthetic: true, ignored: true, metadata: { kiloMemory: { type: 'startup' } } },
      ],
    },
  ];
  const messageMap = new Map([
    ['operational-session', commandMessages],
    ['separate-command-session', separateMessages],
    ['exported-compile-session', exportedCompileMessages],
  ]);
  const firstMock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary('Must not run'))] });
  const firstHooks = await startPlugin(root, firstMock);
  await idle(firstHooks, 'operational-session');
  await idle(firstHooks, 'separate-command-session');
  await idle(firstHooks, 'exported-compile-session');
  assert.equal(firstMock.calls.prompt.length, 0);
  const cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.keys(cursor.sessions).length, 3);

  const secondMock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary('Later normal work'))] });
  const secondHooks = await startPlugin(root, secondMock);
  await idle(secondHooks, 'operational-session');
  assert.equal(secondMock.calls.prompt.length, 0, 'restart forgot that the operational turn was consumed');
  commandMessages.push(
    { info: { id: 'quoted-prefix-user', role: 'user' }, parts: [{ type: 'text', text: 'FirstBrain handled this compile request through its validated runtime: this quoted prefix is ordinary discussion, not a result.' }] },
    { info: { id: 'normal-user', role: 'user' }, parts: [{ type: 'text', text: 'A durable normal discussion after the command.' }] },
    { info: { id: 'normal-assistant', role: 'assistant' }, parts: [{ type: 'text', text: 'A validated normal outcome.' }] },
  );
  await idle(secondHooks, 'operational-session');
  assert.equal(secondMock.calls.prompt.length, 1);
  const input = JSON.parse(secondMock.calls.prompt[0].body.parts[0].text);
  assert.match(JSON.stringify(input.messages), /durable normal discussion/u);
  assert.match(JSON.stringify(input.messages), /quoted prefix is ordinary discussion/u);
  assert.doesNotMatch(JSON.stringify(input.messages), /brain-doctor|Doctor completed/u);
});

// The result line each operational command prints, in the old (pre-1.0 Kilo Brain) or new wording.
function operationalResult(sessionId) {
  const name = sessionId.endsWith('-old') ? 'Kilo Brain' : 'FirstBrain';
  if (sessionId.startsWith('doctor')) return `${name} doctor verification\nTarget: /tmp/vault\nVERDICT: HEALTHY`;
  if (sessionId.startsWith('compile')) return `${name} handled this compile request through its validated runtime: no-op (no-pending-summaries). Do not edit memory or knowledge files directly.`;
  return 'CHECKPOINT NO-OP: selected paths are clean.';
}

test('real doctor, checkpoint, and compile command bodies (old, new, LF and CRLF) are operational', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const body = async (rel) => (await readFile(path.join(payload, ...rel.split('/')), 'utf8')).replace(/\r\n/gu, '\n').replace(/^---\n[\s\S]*?\n---\n/u, '').trim();
  const doctorNew = await body('.kilo/command/brain-doctor.md');
  const checkpointNew = await body('.kilo/command/brain-checkpoint.md');
  const compileNew = await body('.kilo/command/brain-compile.md');
  assert.match(compileNew, /^The FirstBrain plugin intercepts this command/u);
  // Sessions that span the 1.0.0 upgrade still hold the pre-rename body.
  const compileOld = compileNew.replace('The FirstBrain plugin', 'The Kilo Brain plugin');
  assert.match(doctorNew, /brain-doctor\.mjs/u);
  assert.match(checkpointNew, /brain-checkpoint\.mjs/u);
  const doctorOld = 'Use the `brain-doctor` skill. Run the installed PowerShell doctor in Verify mode from the vault root,\nclassify every result, and do not repair anything unless the user separately requests a specific\nrepair.';
  const checkpointOld = checkpointNew.replace(/``node [^`]+``/u, '`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .brain\\managed\\scripts\\brain-checkpoint.ps1 -Mode Manual`');
  const wordings = {
    'doctor-old': doctorOld,
    'doctor-new': doctorNew,
    'doctor-new-crlf': doctorNew.replace(/\n/gu, '\r\n'),
    'checkpoint-old': checkpointOld,
    'checkpoint-new': checkpointNew,
    'checkpoint-new-crlf': checkpointNew.replace(/\n/gu, '\r\n'),
    'compile-old': compileOld,
    'compile-new': compileNew,
    'compile-new-crlf': compileNew.replace(/\n/gu, '\r\n'),
  };
  const messageMap = new Map();
  for (const [sessionId, text] of Object.entries(wordings)) {
    messageMap.set(sessionId, [
      { info: { id: `${sessionId}-user`, role: 'user' }, parts: [{ type: 'text', text }] },
      { info: { id: `${sessionId}-result`, role: 'assistant' }, parts: [{ type: 'text', text: operationalResult(sessionId) }] },
    ]);
  }
  const mock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary('Must not run'))] });
  const hooks = await startPlugin(root, mock);
  for (const sessionId of messageMap.keys()) await idle(hooks, sessionId);
  assert.equal(mock.calls.prompt.length, 0, 'summarized: ' + JSON.stringify(mock.calls.prompt.map((c) => c.path?.id ?? c.sessionID ?? Object.keys(c))));
  const cursor = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'), 'utf8'));
  assert.equal(Object.keys(cursor.sessions).length, Object.keys(wordings).length);
});

test('pending compilation batches complete entries under 96K and leaves chronological overflow pending', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const messageMap = new Map();
  for (let index = 0; index < 5; index += 1) {
    messageMap.set(`batch-${index}`, [{ info: { id: `batch-user-${index}`, role: 'user' }, parts: [{ type: 'text', text: `Batch source ${index}.` }] }]);
  }
  const compileBatches = [];
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') {
      const source = JSON.parse(request.body.parts[0].text).messages[0].text;
      const index = Number(source.match(/\d+/u)[0]);
      return [jsonPart({ ...validSummary(`Batch ${index}`), summary: String(index).repeat(19_000) })];
    }
    const input = JSON.parse(request.body.parts[0].text);
    compileBatches.push(input.pendingSummaries);
    return [jsonPart({ operations: [] })];
  } });
  const hooks = await startPlugin(root, mock);
  for (let index = 0; index < 5; index += 1) await idle(hooks, `batch-${index}`);
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  assert.equal(compileBatches.length, 1, 'a forced compile ran more than one batch');
  assert.equal(compileBatches[0].length, 4);
  assert.deepEqual(compileBatches[0].map((item) => item.markdown.match(/^## Batch (\d)/u)[1]), ['0', '1', '2', '3']);
  assert.ok(compileBatches[0].every((item) => item.markdown.length > 19_000), 'an entry was truncated');
  let ledger = JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'));
  assert.equal(ledger.processed.length, 4);
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  assert.equal(compileBatches[1].length, 1);
  assert.match(compileBatches[1][0].markdown, /^## Batch 4/u);
  ledger = JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'));
  assert.equal(ledger.processed.length, 5);
});

test('automatic finalize drains at most two compile batches before one checkpoint', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  let now = new Date(2026, 7, 27, 12, 0, 0);
  const messageMap = new Map();
  for (let index = 0; index < 9; index += 1) {
    messageMap.set(`drain-${index}`, [{ info: { id: `drain-user-${index}`, role: 'user' }, parts: [{ type: 'text', text: `Drain source ${index}.` }] }]);
  }
  const order = [];
  const compileBatches = [];
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') {
      const source = JSON.parse(request.body.parts[0].text).messages[0].text;
      const index = Number(source.match(/\d+/u)[0]);
      return [jsonPart({ ...validSummary(`Drain ${index}`), summary: String(index).repeat(19_000) })];
    }
    const input = JSON.parse(request.body.parts[0].text);
    compileBatches.push(input.pendingSummaries.map((item) => item.markdown.match(/^## Drain (\d)/u)[1]));
    order.push(`compile-${compileBatches.length}`);
    return [jsonPart({ operations: [] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => now,
    checkpoint: async (_vault, paths) => {
      order.push('checkpoint');
      checkpoints.push(paths);
      return { committed: true };
    },
  });
  for (let index = 0; index < 9; index += 1) await idle(hooks, `drain-${index}`);
  assert.equal(compileBatches.length, 0);
  now = new Date(2026, 7, 27, 20, 0, 0);
  await idle(hooks, 'drain-0');
  assert.deepEqual(order, ['compile-1', 'compile-2', 'checkpoint']);
  assert.deepEqual(compileBatches, [['0', '1', '2', '3'], ['4', '5', '6', '7']]);
  const ledger = JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'));
  assert.equal(ledger.processed.length, 8);
  assert.ok(checkpoints[0].includes(path.join('memory', 'processed-daily.json')));
  assert.ok(checkpoints[0].includes(path.join('memory', 'daily', '2026-08-27.md')));
  const compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.equal(compileState.lastAutomaticFinalizeLocalDate, '2026-08-27');
  await idle(hooks, 'drain-0');
  assert.equal(compileBatches.length, 2, 'the date gate allowed another automatic batch');
});

test('a later automatic compile batch failure keeps earlier batches and still checkpoints once', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  let now = new Date(2026, 7, 27, 12, 0, 0);
  const messageMap = new Map();
  for (let index = 0; index < 5; index += 1) {
    messageMap.set(`partial-${index}`, [{ info: { id: `partial-user-${index}`, role: 'user' }, parts: [{ type: 'text', text: `Partial source ${index}.` }] }]);
  }
  let compileCalls = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') {
      const source = JSON.parse(request.body.parts[0].text).messages[0].text;
      const index = Number(source.match(/\d+/u)[0]);
      return [jsonPart({ ...validSummary(`Partial ${index}`), summary: String(index).repeat(19_000) })];
    }
    compileCalls += 1;
    if (compileCalls === 2) return [jsonPart({ unexpected: true })];
    return [jsonPart({ operations: [] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => now,
    checkpoint: async (_vault, paths) => {
      checkpoints.push(paths);
      return { committed: true };
    },
  });
  for (let index = 0; index < 5; index += 1) await idle(hooks, `partial-${index}`);
  now = new Date(2026, 7, 27, 20, 0, 0);
  await idle(hooks, 'partial-0');
  assert.equal(compileCalls, 2);
  assert.equal(checkpoints.length, 1);
  const ledger = JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8'));
  assert.equal(ledger.processed.length, 4, 'the failed batch advanced the ledger or the first batch was lost');
  const compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.equal(compileState.lastRunStatus, 'failed');
  assert.equal(compileState.lastAutomaticFinalizeLocalDate, '2026-08-27');
  assert.equal(compileState.pendingCheckpointPaths, undefined);
  const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'COMPILE_RETRY_PENDING');
});

test('over-limit model summary persists neither entry nor cursor and retries the same source', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const messageMap = new Map([['oversized-summary', [{ info: { id: 'oversized-summary-user', role: 'user' }, parts: [{ type: 'text', text: 'Retry this source after an oversized model result.' }] }]]]);
  let summaryCalls = 0;
  const mock = createMockClient({ messageMap, responder: async () => {
    summaryCalls += 1;
    if (summaryCalls === 1) return [jsonPart({ ...validSummary('Oversized model result'), facts: Array.from({ length: 50 }, () => 'F'.repeat(1_000)) })];
    return [jsonPart(validSummary('Retry succeeded'))];
  } });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'oversized-summary');
  await assert.rejects(readFile(path.join(root, 'memory', 'daily', '2026-08-27.md')), /ENOENT/u);
  const cursorPath = path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json');
  await assert.rejects(readFile(cursorPath), /ENOENT/u);
  await idle(hooks, 'oversized-summary');
  assert.equal(summaryCalls, 2);
  assert.match(await readFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'utf8'), /Retry succeeded/u);
  const cursorsAfterRetry = JSON.parse(await readFile(cursorPath, 'utf8'));
  assert.equal(Object.keys(cursorsAfterRetry.sessions).length, 1);
  assert.ok(Object.values(cursorsAfterRetry.sessions)[0]?.messageDigest);
});

test('missing processed ledger fails closed instead of replaying legacy daily summaries', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const messageMap = new Map([['legacy-source', [{ info: { id: 'legacy-user', role: 'user' }, parts: [{ type: 'text', text: 'Legacy migration source.' }] }]]]);
  let compileCalls = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Legacy source'))];
    compileCalls += 1;
    return [jsonPart({ operations: [] })];
  } });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'legacy-source');
  await unlink(path.join(root, 'memory', 'processed-daily.json'));
  const output = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile' }, output);
  assert.equal(compileCalls, 0);
  assert.match(output.parts[0].text, /failed \(failed-schema_failure\)/u);
});

test('compiler sends the full catalog, relevance preload, and one allowlisted context-request pass', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  for (let index = 0; index < 30; index += 1) {
    await persistCompiledKnowledge(root, {
      slug: `concept-${String(index).padStart(2, '0')}`,
      title: `Topic${String(index).padStart(2, '0')}`,
      body: `${String(index).padStart(2, '0')} ${'X'.repeat(1_050)}`,
      sourceDigests: [index.toString(16).padStart(64, '0')],
      tags: [`topic${String(index).padStart(2, '0')}`],
    });
  }
  const messageMap = new Map([['catalog-source', [{ info: { id: 'catalog-user', role: 'user' }, parts: [{ type: 'text', text: 'Topic29 needs a durable update.' }] }]]]);
  let compilePass = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Topic29 update'))];
    compilePass += 1;
    const input = JSON.parse(request.body.parts[0].text);
    if (compilePass === 1) {
      assert.equal(input.phase, 'initial');
      assert.equal(input.conceptCatalog.length, 30);
      assert.ok(input.conceptCatalog.reduce((sum, item) => sum + item.fullContentCharacters, 0) > 24_000);
      assert.ok(input.conceptCatalog.every((item) => Object.keys(item).sort().join(',') === 'contentSha256,fullContentCharacters,slug,tags,title'));
      assert.equal(input.compiledContext[0].slug, 'concept-29');
      assert.ok(input.compiledContext.reduce((sum, item) => sum + item.markdown.length, 0) < 24_000);
      return [jsonPart({ requestContext: ['concept-28'] })];
    }
    assert.equal(input.phase, 'final');
    assert.deepEqual(input.requestedContext, ['concept-28']);
    assert.deepEqual(input.compiledContext.map((item) => item.slug), ['concept-29', 'concept-28']);
    return [jsonPart({ operations: [{
      type: 'upsert-knowledge',
      article: {
        slug: 'concept-28', title: 'Topic28', body: 'Topic28 was updated with supplied full context.',
        sourceDigests: [input.allowedSourceDigests[0]], tags: ['topic28'],
      },
    }] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, { checkpoint: async (...args) => checkpoints.push(args) });
  await idle(hooks, 'catalog-source');
  const output = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile' }, output);
  assert.equal(compilePass, 2);
  assert.equal(checkpoints.length, 0, 'manual compile invoked an automatic checkpoint');
  assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'concept-28.md'), 'utf8'), /updated with supplied full context/u);
  assert.match(output.parts[0].text, /executed \(persisted/u);
});

test('an over-bound catalog leaves out the least relevant concepts and compiles instead of failing', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  for (let index = 0; index < 12; index += 1) {
    await persistCompiledKnowledge(root, {
      slug: `catalog-limit-${index}`, title: `Catalog limit title ${index}`, body: `Body ${index}.`,
      sourceDigests: [index.toString(16).padStart(64, '0')], tags: [`catalog-limit-${index}`],
    });
  }
  await persistCompiledKnowledge(root, {
    slug: 'zebra-relevant', title: 'Zebra relevant', body: 'Zebra body.', sourceDigests: ['e'.repeat(64)], tags: ['zebra'],
  });
  const messageMap = new Map([['catalog-limit-source', [{ info: { id: 'catalog-limit-user', role: 'user' }, parts: [{ type: 'text', text: 'Zebra source.' }] }]]]);
  const catalogs = [];
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Zebra source'))];
    const input = JSON.parse(request.body.parts[0].text);
    catalogs.push(input.conceptCatalog.map((item) => item.slug));
    const sourceDigests = [input.allowedSourceDigests[0]];
    // The first two collide with left-out concepts (slug, then title) and are skipped; the third persists.
    return [jsonPart({ operations: [
      { type: 'upsert-knowledge', article: { slug: 'catalog-limit-9', title: 'Hidden slug reuse', body: 'Skipped.', sourceDigests, tags: [] } },
      { type: 'upsert-knowledge', article: { slug: 'fresh-slug', title: 'Catalog limit title 8', body: 'Skipped.', sourceDigests, tags: [] } },
      { type: 'upsert-knowledge', article: { slug: 'zebra-new', title: 'Zebra new', body: 'Compiled despite the bound.', sourceDigests, tags: ['zebra'] } },
    ] })];
  } });
  const hooks = await startPlugin(root, mock, { limits: { compileCatalogCharacters: 700 } });
  await idle(hooks, 'catalog-limit-source');
  const output = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile' }, output);
  assert.equal(catalogs.length, 1);
  assert.ok(catalogs[0].includes('zebra-relevant'), 'the relevant concept was left out');
  assert.ok(!catalogs[0].includes('catalog-limit-9') && catalogs[0].length < 13, `catalog was not trimmed: ${catalogs[0]}`);
  assert.match(output.parts[0].text, /executed \(persisted/u);
  assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'zebra-new.md'), 'utf8'), /Compiled despite the bound/u);
  assert.match(await readFile(path.join(root, 'knowledge', 'concepts', 'catalog-limit-9.md'), 'utf8'), /Body 9\./u);
  await assert.rejects(readFile(path.join(root, 'knowledge', 'concepts', 'fresh-slug.md'), 'utf8'), { code: 'ENOENT' });
  const state = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.equal(state.lastCatalog.concepts, 13);
  assert.equal(state.lastCatalog.shownConcepts, catalogs[0].length);
  assert.ok(state.lastCatalog.characters > 700);
  assert.deepEqual(state.lastSkippedKnowledge, [
    { slug: 'catalog-limit-9', reason: 'hidden-catalog-slug' },
    { slug: 'fresh-slug', reason: 'hidden-catalog-title' },
  ]);
  assert.equal(JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8')).processed.length, 1);
});

test('a compile failure before the provider call is recorded in the compile state', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  await persistCompiledKnowledge(root, { slug: 'first-identity', title: 'Twin title', body: 'One.', sourceDigests: ['a'.repeat(64)], tags: [] });
  await persistCompiledKnowledge(root, { slug: 'second-identity', title: 'Other title', body: 'Two.', sourceDigests: ['b'.repeat(64)], tags: [] });
  // A hand-edited duplicate title makes the catalog read fail before any attempt is written.
  const second = path.join(root, 'knowledge', 'concepts', 'second-identity.md');
  await writeFile(second, (await readFile(second, 'utf8')).replaceAll('Other title', 'Twin title'));
  const messageMap = new Map([['identity-failure-source', [{ info: { id: 'identity-failure-user', role: 'user' }, parts: [{ type: 'text', text: 'Identity failure source.' }] }]]]);
  let compileProviderCalls = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Identity failure source'))];
    compileProviderCalls += 1;
    return [jsonPart({ operations: [] })];
  } });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'identity-failure-source');
  const output = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile' }, output);
  assert.equal(compileProviderCalls, 0);
  assert.match(output.parts[0].text, /failed \(/u);
  const state = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
  assert.equal(state.lastFailure.code, 'SCHEMA_FAILURE');
  assert.equal(state.lastFailure.stage, 'compile-catalog-title-identity');
});

test('compiler rejects duplicate-title creation against the catalog without ledger advancement', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  await persistCompiledKnowledge(root, {
    slug: 'existing-identity', title: 'Shared Identity', body: 'Existing automation-owned concept.', sourceDigests: ['d'.repeat(64)], tags: [],
  });
  const messageMap = new Map([['identity-source', [{ info: { id: 'identity-user', role: 'user' }, parts: [{ type: 'text', text: 'Create durable identity knowledge.' }] }]]]);
  const mock = createMockClient({ messageMap, responder: async (request) => request.body.model.modelID === 'gpt-6-luna'
    ? [jsonPart(validSummary('Identity source'))]
    : [jsonPart({ operations: [{ type: 'upsert-knowledge', article: {
      slug: 'new-identity', title: '  shared   identity ', body: 'Conflicting duplicate.',
      sourceDigests: [JSON.parse(request.body.parts[0].text).allowedSourceDigests[0]], tags: [],
    } }] })] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'identity-source');
  const output = { parts: [] };
  await hooks['command.execute.before']({ command: 'brain-compile' }, output);
  assert.match(output.parts[0].text, /failed \(failed-schema_failure\)/u);
  await assert.rejects(readFile(path.join(root, 'knowledge', 'concepts', 'new-identity.md')), /ENOENT/u);
  assert.equal(JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8')).processed.length, 0);
});

test('manual compile never checkpoints and manual checkpoint command never invokes AI', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const messageMap = new Map([['manual-source', [{ info: { id: 'manual-user', role: 'user' }, parts: [{ type: 'text', text: 'Manual compilation source.' }] }]]]);
  const checkpoints = [];
  const mock = createMockClient({ messageMap, responder: async (request) => request.body.model.modelID === 'gpt-6-luna'
    ? [jsonPart(validSummary('Manual compilation'))]
    : [jsonPart({ operations: [] })] });
  const hooks = await startPlugin(root, mock, { checkpoint: async (...args) => checkpoints.push(args) });
  await idle(hooks, 'manual-source');
  const promptsBeforeCompile = mock.calls.prompt.length;
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  assert.equal(mock.calls.prompt.length, promptsBeforeCompile + 1);
  assert.equal(checkpoints.length, 0);
  const unchanged = { parts: [{ type: 'text', text: 'manual checkpoint body' }] };
  await hooks['command.execute.before']({ command: 'brain-checkpoint' }, unchanged);
  assert.deepEqual(unchanged.parts, [{ type: 'text', text: 'manual checkpoint body' }]);
  assert.equal(mock.calls.prompt.length, promptsBeforeCompile + 1, 'manual checkpoint invoked AI');
});

test('a pending checkpoint does not block compilation, and checkpoint failures are recorded until a checkpoint succeeds', async () => {
  const root = await createVault({ compileLocalHour: 18 });
  let now = new Date(2026, 7, 27, 12, 0, 0);
  const messageMap = new Map([
    ['pending-first', [{ info: { id: 'pending-first-user', role: 'user' }, parts: [{ type: 'text', text: 'First source before the stuck checkpoint.' }] }]],
    ['pending-second', [{ info: { id: 'pending-second-user', role: 'user' }, parts: [{ type: 'text', text: 'Second source while the checkpoint is stuck.' }] }]],
  ]);
  let compileCalls = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary(`Pending ${compileCalls}`))];
    compileCalls += 1;
    return [jsonPart({ operations: [] })];
  } });
  let failCheckpoint = true;
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => now,
    checkpoint: async (_vault, paths) => {
      if (failCheckpoint) throw new Error('Workspace independent-child ignore entries are stale; missing: /workspace/NewRepo/');
      checkpoints.push(paths);
    },
  });
  const statePath = path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json');
  await idle(hooks, 'pending-first');
  await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
  assert.equal(compileCalls, 1);
  let compileState = JSON.parse(await readFile(statePath, 'utf8'));
  assert.ok(compileState.pendingCheckpointPaths.length > 0);

  // After the local hour the earlier output still waits for its checkpoint, but a new summary is
  // compiled in the same run instead of the run only retrying the checkpoint.
  now = new Date(2026, 7, 27, 20, 0, 0);
  await idle(hooks, 'pending-second');
  assert.equal(compileCalls, 2, 'pending checkpoint blocked compilation');
  assert.equal(checkpoints.length, 0);
  compileState = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(compileState.lastCheckpointFailure.code, 'GIT_FAILURE');
  assert.equal(compileState.lastCheckpointFailure.stage, 'checkpoint');
  assert.match(compileState.lastCheckpointFailure.message, /ignore entries are stale; missing: \/workspace\/NewRepo\//u);
  assert.ok(compileState.pendingCheckpointPaths.includes(path.join('memory', 'processed-daily.json')));
  assert.notEqual(compileState.lastAutomaticFinalizeLocalDate, '2026-08-27');
  const notice = await runtime.compileNotice({ root, runtime, clock: () => now, config: { automation: { compileValidatedMemory: true, compileLocalHour: 18 } } });
  assert.match(notice.context, /automatic Git checkpoint failed on 2026-08-27 \(GIT_FAILURE at checkpoint\): Workspace independent-child ignore entries are stale/u);

  // Once the checkpoint works again, the next session event commits everything and clears the failure.
  failCheckpoint = false;
  now = new Date(2026, 7, 27, 20, 30, 0);
  await idle(hooks, 'pending-second');
  assert.equal(compileCalls, 2, 'finalize without new summaries invoked compile AI');
  assert.equal(checkpoints.length, 1);
  assert.ok(checkpoints[0].includes(path.join('memory', 'processed-daily.json')));
  assert.ok(checkpoints[0].includes(path.join('memory', 'daily', '2026-08-27.md')));
  compileState = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(compileState.pendingCheckpointPaths, undefined);
  assert.equal(compileState.lastCheckpointFailure, undefined);
  assert.equal(compileState.lastAutomaticFinalizeLocalDate, '2026-08-27');
});

test('manual compile paths accumulate durably and a later automatic no-pending finalize checkpoints all paths', async (context) => {
  await context.test('manual no-content batch retains ledger and generated memory paths', async () => {
    const root = await createVault({ compileLocalHour: 18 });
    let now = new Date(2026, 7, 27, 12, 0, 0);
    const messageMap = new Map([['manual-no-content', [{ info: { id: 'manual-no-content-user', role: 'user' }, parts: [{ type: 'text', text: 'Manual no-content source.' }] }]]]);
    let compileCalls = 0;
    const mock = createMockClient({ messageMap, responder: async (request) => {
      if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Manual no-content'))];
      compileCalls += 1;
      return [jsonPart({ operations: [] })];
    } });
    const checkpoints = [];
    const hooks = await startPlugin(root, mock, { clock: () => now, checkpoint: async (_vault, paths) => checkpoints.push(paths) });
    await idle(hooks, 'manual-no-content');
    await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
    assert.equal(checkpoints.length, 0);
    let compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
    assert.ok(compileState.pendingCheckpointPaths.includes(path.join('memory', 'processed-daily.json')));
    now = new Date(2026, 7, 27, 20, 0, 0);
    await idle(hooks, 'manual-no-content');
    assert.equal(compileCalls, 1, 'automatic pending-path finalize unexpectedly invoked compile AI');
    assert.equal(checkpoints.length, 1);
    assert.ok(checkpoints[0].includes(path.join('memory', 'processed-daily.json')));
    assert.ok(checkpoints[0].includes(path.join('memory', 'daily', '2026-08-27.md')));
    compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
    assert.equal(compileState.pendingCheckpointPaths, undefined);
  });

  await context.test('manual create, update, and retirement merge creation/update/deletion paths', async () => {
    const root = await createVault({ compileLocalHour: 18 });
    let now = new Date(2026, 7, 27, 12, 0, 0);
    const messages = [{ info: { id: 'manual-plan-1', role: 'user' }, parts: [{ type: 'text', text: 'Accumulated concept create.' }] }];
    const messageMap = new Map([['manual-path-plan', messages]]);
    let compileCalls = 0;
    const mock = createMockClient({ messageMap, responder: async (request) => {
      if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Accumulated concept'))];
      compileCalls += 1;
      const input = JSON.parse(request.body.parts[0].text);
      if (compileCalls === 3) return [jsonPart({ operations: [{ type: 'retire-knowledge', slug: 'accumulated-concept' }] })];
      return [jsonPart({ operations: [{ type: 'upsert-knowledge', article: {
        slug: 'accumulated-concept', title: 'Accumulated concept', body: `Version ${compileCalls}.`,
        sourceDigests: [input.allowedSourceDigests[0]], tags: ['accumulated'],
      } }] })];
    } });
    const checkpoints = [];
    const hooks = await startPlugin(root, mock, { clock: () => now, checkpoint: async (_vault, paths) => checkpoints.push(paths) });
    for (let index = 1; index <= 3; index += 1) {
      if (index > 1) messages.push({ info: { id: `manual-plan-${index}`, role: 'user' }, parts: [{ type: 'text', text: `Accumulated concept ${index === 2 ? 'update' : 'retire'}.` }] });
      await idle(hooks, 'manual-path-plan');
      await hooks['command.execute.before']({ command: 'brain-compile' }, { parts: [] });
    }
    await assert.rejects(readFile(path.join(root, 'knowledge', 'concepts', 'accumulated-concept.md')), /ENOENT/u);
    assert.equal(checkpoints.length, 0);
    now = new Date(2026, 7, 27, 20, 0, 0);
    await idle(hooks, 'manual-path-plan');
    assert.equal(compileCalls, 3);
    assert.equal(checkpoints.length, 1);
    for (const expected of [
      path.join('knowledge', 'concepts', 'accumulated-concept.md'),
      path.join('knowledge', 'index.md'),
      path.join('memory', 'processed-daily.json'),
      path.join('memory', 'daily', '2026-08-27.md'),
    ]) assert.ok(checkpoints[0].includes(expected), `missing accumulated checkpoint path: ${expected}`);
  });
});

test('automatic flow compiles before checkpoint, preserves the date gate, and retries failures without ledger advancement', async () => {
  const root = await createVault({ compileLocalHour: 18, compileRetryBackoffMinutes: 5 });
  let now = new Date(2026, 7, 27, 12, 0, 0);
  const messages = [{ info: { id: 'auto-user-1', role: 'user' }, parts: [{ type: 'text', text: 'First automatic source.' }] }];
  const messageMap = new Map([['automatic-source', messages]]);
  const order = [];
  let compileCalls = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary(`Automatic ${request.body.parts[0].text.includes('Second') ? 'second' : 'first'}`))];
    compileCalls += 1;
    order.push(`compile-${compileCalls}`);
    return [jsonPart({ operations: [] })];
  } });
  const checkpoints = [];
  const hooks = await startPlugin(root, mock, {
    clock: () => now,
    checkpoint: async (_vault, paths) => {
      order.push('checkpoint');
      checkpoints.push(paths);
      assert.ok(JSON.parse(await readFile(path.join(root, 'memory', 'processed-daily.json'), 'utf8')).processed.length > 0);
      return { committed: true };
    },
  });
  await idle(hooks, 'automatic-source');
  assert.equal(checkpoints.length, 0, 'pre-compile summary consumed the automatic checkpoint slot');
  now = new Date(2026, 7, 27, 20, 0, 0);
  await idle(hooks, 'automatic-source');
  assert.deepEqual(order, ['compile-1', 'checkpoint']);
  assert.ok(checkpoints[0].includes(path.join('memory', 'processed-daily.json')));
  assert.ok(checkpoints[0].includes(path.join('memory', 'daily', '2026-08-27.md')));
  messages.push({ info: { id: 'auto-user-2', role: 'user' }, parts: [{ type: 'text', text: 'Second automatic source.' }] });
  await idle(hooks, 'automatic-source');
  assert.equal(compileCalls, 1);
  assert.equal(checkpoints.length, 1);
  now = new Date(2026, 7, 28, 20, 0, 0);
  await idle(hooks, 'automatic-source');
  assert.equal(compileCalls, 2);
  assert.equal(checkpoints.length, 2);

  const retryRoot = await createVault({ compileLocalHour: 18, compileRetryBackoffMinutes: 5 });
  let retryNow = new Date(2026, 7, 27, 20, 0, 0);
  const retryMap = new Map([['retry-auto', [{ info: { id: 'retry-auto-user', role: 'user' }, parts: [{ type: 'text', text: 'Retry automatic source.' }] }]]]);
  let retryCompileCalls = 0;
  let retryCheckpoints = 0;
  const retryMock = createMockClient({ messageMap: retryMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Retry automatic'))];
    retryCompileCalls += 1;
    return retryCompileCalls === 1 ? [{ type: 'text', text: 'malformed' }] : [jsonPart({ operations: [] })];
  } });
  const retryHooks = await startPlugin(retryRoot, retryMock, { clock: () => retryNow, checkpoint: async () => { retryCheckpoints += 1; } });
  await idle(retryHooks, 'retry-auto');
  assert.equal(retryCheckpoints, 0);
  assert.equal(JSON.parse(await readFile(path.join(retryRoot, 'memory', 'processed-daily.json'), 'utf8')).processed.length, 0);
  await idle(retryHooks, 'retry-auto');
  assert.equal(retryCompileCalls, 1);
  retryNow = new Date(2026, 7, 27, 20, 6, 0);
  await idle(retryHooks, 'retry-auto');
  assert.equal(retryCompileCalls, 2);
  assert.equal(retryCheckpoints, 1);
  assert.equal(JSON.parse(await readFile(path.join(retryRoot, 'memory', 'processed-daily.json'), 'utf8')).processed.length, 1);
});

test('automatic finalize reconciles restart after commit and checkpoint-state crash windows', async (context) => {
  for (const faultName of ['faultAfterCommit', 'faultAfterStatePersistence']) {
    await context.test(faultName, async () => {
      const root = await createVault({ compileLocalHour: 0 });
      await initializeVaultGit(root);
      const messageMap = new Map([[`restart-${faultName}`, [{
        info: { id: `restart-user-${faultName}`, role: 'user' }, parts: [{ type: 'text', text: `Restart finalize ${faultName}.` }],
      }]]]);
      const responder = async (request) => request.body.model.modelID === 'gpt-6-luna'
        ? [jsonPart(validSummary(`Restart ${faultName}`))]
        : [jsonPart({ operations: [] })];
      const firstMock = createMockClient({ messageMap, responder });
      const firstHooks = await startPlugin(root, firstMock, {
        useRuntimeCheckpoint: true,
        checkpointOptions: { [faultName]: true },
      });
      await idle(firstHooks, `restart-${faultName}`);
      let compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
      assert.ok(compileState.pendingCheckpointPaths.length > 0);
      assert.equal(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).match(/brain: automatic checkpoint 2026-08-27/gu)?.length, 1);

      const secondMock = createMockClient({ messageMap, responder });
      const secondHooks = await startPlugin(root, secondMock, { useRuntimeCheckpoint: true });
      await idle(secondHooks, `restart-${faultName}`);
      compileState = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-compile.json'), 'utf8'));
      assert.equal(compileState.pendingCheckpointPaths, undefined);
      assert.equal(compileState.lastAutomaticFinalizeLocalDate, '2026-08-27');
      assert.equal(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).match(/brain: automatic checkpoint 2026-08-27/gu)?.length, 1);
      assert.equal(execFileSync('git', ['status', '--porcelain=v1', '--', 'memory/processed-daily.json'], { cwd: root, encoding: 'utf8' }).trim(), '');
    });
  }
});

test('system and compaction hooks inject only bounded curated memory', async () => {
  const root = await createVault();
  await writeFile(path.join(root, 'memory', 'profile.md'), `# Profile\n${'P'.repeat(10_000)}\n`);
  await writeFile(path.join(root, 'memory', 'rules.md'), `# Rules\n${'R'.repeat(10_000)}\n`);
  await writeFile(path.join(root, 'memory', 'recent-sessions.md'), `# Recent\n${'L'.repeat(10_000)}\n`);
  await writeFile(path.join(root, 'memory', 'threads.md'), `# Threads\n${'T'.repeat(10_000)}\n`);
  await writeFile(path.join(root, 'memory', 'daily', '2026-08-27.md'), 'DAILY_MUST_NOT_BE_INJECTED');
  await writeFile(path.join(root, 'knowledge', 'index.md'), 'BROAD_INDEX_MUST_NOT_BE_INJECTED');
  const mock = createMockClient({ messageMap: new Map(), responder: async () => [] });
  const hooks = await startPlugin(root, mock);

  const systemOutput = { system: [] };
  await hooks['experimental.chat.system.transform']({ sessionID: 'main' }, systemOutput);
  const systemContext = systemOutput.system.join('\n');
  assert.ok(systemContext.length <= PLUGIN_LIMITS.injectedMemoryCharacters + 200);
  assert.doesNotMatch(systemContext, /DAILY_MUST_NOT_BE_INJECTED|BROAD_INDEX_MUST_NOT_BE_INJECTED/u);

  const compactOutput = { context: [] };
  await hooks['experimental.session.compacting']({ sessionID: 'main' }, compactOutput);
  const compactContext = compactOutput.context.join('\n');
  assert.ok(compactContext.length <= PLUGIN_LIMITS.compactionCharacters + 200);
  assert.doesNotMatch(compactContext, /DAILY_MUST_NOT_BE_INJECTED|BROAD_INDEX_MUST_NOT_BE_INJECTED/u);
});

test('system injection keeps a ~4 KB rules file whole and still lists recent threads', async () => {
  const root = await createVault();
  const rules = `# Rules\n${Array.from({ length: 105 }, (_, index) => `- Rule ${String(index).padStart(3, '0')} keeps a durable preference.`).join('\n')}\n`;
  assert.ok(rules.length > 3_900 && rules.length < 4_400);
  await writeFile(path.join(root, 'memory', 'rules.md'), rules);
  await writeFile(path.join(root, 'memory', 'threads.md'), '# Active Threads\n\n- `recent-thread` — Still moving.\n- `quiet-thread` — Untouched.\n');
  await writeFile(path.join(root, 'memory', 'daily', '2026-10-19.md'), '### Thread updates\n\n- `recent-thread` — update: Still moving.\n');
  const mock = createMockClient({ messageMap: new Map(), responder: async () => [] });
  const hooks = await startPlugin(root, mock, { clock: () => new Date(2026, 9, 20, 12) });

  const systemOutput = { system: [] };
  await hooks['experimental.chat.system.transform']({ sessionID: 'main' }, systemOutput);
  const systemContext = systemOutput.system.join('\n');
  assert.match(systemContext, /- Rule 104 keeps a durable preference\./u);
  assert.match(systemContext, /\n- `recent-thread` — Still moving\./u);
  assert.match(systemContext, /Dormant \(untouched ≥14 days, not resolved\): quiet \(1\)/u);
  assert.ok(systemContext.length <= PLUGIN_LIMITS.injectedMemoryCharacters + 200);
});

test('prompt plus cleanup failure stores only child identity and retries boolean deletion promptly', async () => {
  const root = await createVault();
  let deletionSucceeds = false;
  const messageMap = new Map([
    ['cleanup-session', [{ info: { id: 'cleanup-user', role: 'user' }, parts: [{ type: 'text', text: 'CLEANUP_RAW_PROMPT' }] }]],
    ['cleanup-trigger', []],
  ]);
  const mock = createMockClient({
    messageMap,
    responder: async () => { throw new Error('CLEANUP_RAW_RESPONSE'); },
    deleteResponder: async () => deletionSucceeds,
  });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'cleanup-session');
  let health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'CLEANUP_FAILURE');
  const pendingPath = path.join(root, '.brain', 'runtime', 'state', 'pending-cleanup.json');
  let pendingText = await readFile(pendingPath, 'utf8');
  let pending = JSON.parse(pendingText);
  assert.deepEqual(Object.keys(pending.sessions), ['child-1']);
  assert.doesNotMatch(pendingText, /CLEANUP_RAW_PROMPT|CLEANUP_RAW_RESPONSE/u);
  deletionSucceeds = true;
  await idle(hooks, 'cleanup-trigger');
  pendingText = await readFile(pendingPath, 'utf8');
  pending = JSON.parse(pendingText);
  assert.deepEqual(pending.sessions, {});
  assert.ok(mock.calls.delete.length >= 2);
});

test('brain-compile command is intercepted and routed through forced package compilation', async () => {
  const root = await createVault({ compileLocalHour: 23 });
  const messageMap = new Map([['command-source', [{ info: { id: 'command-user', role: 'user' }, parts: [{ type: 'text', text: 'Compile command source.' }] }]]]);
  let compileCalls = 0;
  const mock = createMockClient({ messageMap, responder: async (request) => {
    if (request.body.model.modelID === 'gpt-6-luna') return [jsonPart(validSummary('Command source'))];
    compileCalls += 1;
    return [jsonPart({ operations: [] })];
  } });
  const hooks = await startPlugin(root, mock, { clock: () => new Date(2026, 7, 27, 12, 0, 0) });
  await idle(hooks, 'command-source');
  assert.equal(compileCalls, 0);
  const originalParts = [
    { type: 'text', text: 'free-form original command' },
    { type: 'text', text: 'must be replaced' },
  ];
  const output = { parts: originalParts };
  await hooks['command.execute.before']({ command: 'brain-compile', sessionID: 'command-source', arguments: '' }, output);
  assert.equal(compileCalls, 1);
  assert.strictEqual(output.parts, originalParts);
  assert.equal(originalParts.length, 1);
  assert.deepEqual(Object.keys(originalParts[0]).sort(), ['text', 'type']);
  assert.equal(originalParts[0].type, 'text');
  assert.match(originalParts[0].text, /executed \(no-content; 1 generated path\)/u);
  assert.doesNotMatch(originalParts[0].text, /free-form/u);

  const unchangedParts = [
    { type: 'text', text: 'stale unchanged result' },
    { type: 'text', text: 'must be removed' },
  ];
  const unchanged = { parts: unchangedParts };
  await hooks['command.execute.before']({ command: 'brain-compile', sessionID: 'command-source', arguments: '' }, unchanged);
  assert.equal(compileCalls, 1, 'unchanged-digest command invoked the compiler');
  assert.strictEqual(unchanged.parts, unchangedParts);
  assert.equal(unchangedParts.length, 1);
  assert.deepEqual(Object.keys(unchangedParts[0]).sort(), ['text', 'type']);
  assert.equal(unchangedParts[0].type, 'text');
  assert.match(unchangedParts[0].text, /no-op \(no-pending-summaries\)/u);

  const unrelatedParts = [{ type: 'text', text: 'unrelated command output' }];
  const unrelated = { parts: unrelatedParts };
  await hooks['command.execute.before']({ command: 'other-command', sessionID: 'command-source', arguments: '' }, unrelated);
  assert.strictEqual(unrelated.parts, unrelatedParts);
  assert.deepEqual(unrelatedParts, [{ type: 'text', text: 'unrelated command output' }]);

  await assert.rejects(
    hooks['command.execute.before']({ command: 'brain-compile', sessionID: 'command-source', arguments: '' }, { parts: null }),
    /PLUGIN_COMPATIBILITY_FAILURE/u,
  );
  assert.equal(compileCalls, 1, 'incompatible command output triggered compilation');
});

test('startup rejects mutable v1 path mappings and modified Kilo project policy', async (context) => {
  await context.test('path mapping', async () => {
    const root = await createVault();
    const configPath = path.join(root, '.brain', 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.paths.memory = 'archive/memory';
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const mock = createMockClient({ messageMap: new Map(), responder: async () => [] });
    await startPlugin(root, mock);
    const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
    assert.equal(health.code, 'CONFIG_FAILURE');
  });
  await context.test('Kilo policy hash', async () => {
    const root = await createVault();
    await writeFile(path.join(root, '.kilo', 'kilo.json'), '{"share":"auto","snapshot":true}\n');
    const mock = createMockClient({ messageMap: new Map(), responder: async () => [] });
    await startPlugin(root, mock);
    const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
    assert.equal(health.code, 'CONFIG_FAILURE');
  });
  for (const [name, value] of [
    ['localOnly', false], ['allowRemote', true], ['baselineCommitOnInstall', false],
    ['manualCommitsRequireExplicitRequest', false], ['automaticCheckpoint', false],
    ['maxAutomaticCheckpointsPerLocalDay', 2],
  ]) {
    await context.test(`Git invariant ${name}`, async () => {
      const root = await createVault();
      const configPath = path.join(root, '.brain', 'config.json');
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      config.git[name] = value;
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
      const mock = createMockClient({ messageMap: new Map(), responder: async () => [] });
      await startPlugin(root, mock);
      const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
      assert.equal(health.code, 'CONFIG_FAILURE');
    });
  }
});

test('startup marker failure is fail-closed and visible without model activity', async () => {
  const root = await createVault();
  await unlink(path.join(root, '.firstbrain-version'));
  const mock = createMockClient({ messageMap: new Map(), responder: async () => [jsonPart(validSummary())] });
  const hooks = await startPlugin(root, mock);
  await idle(hooks, 'blocked-session');
  assert.equal(mock.calls.messages.length, 0);
  assert.equal(mock.calls.prompt.length, 0);
  const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.status, 'failed');
  assert.equal(health.code, 'PLUGIN_COMPATIBILITY_FAILURE');
});

test('startup reconciles an interrupted runtime transaction before context reads', async () => {
  const root = await createVault();
  const continuityPath = path.join(root, 'memory', 'recent-sessions.md');
  const original = await readFile(continuityPath);
  await assert.rejects(
    transactionalWriteFiles(root, [
      { path: 'memory/recent-sessions.md', content: '# Interrupted replacement\n' },
      { path: 'memory/threads.md', content: '# Interrupted threads\n' },
    ], { faultAfterPromotion: 1 }),
    /SIMULATED_PROCESS_TERMINATION/u,
  );
  const mock = createMockClient({ messageMap: new Map(), responder: async () => [] });
  await startPlugin(root, mock);
  assert.deepEqual(await readFile(continuityPath), original);
  const health = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8'));
  assert.equal(health.code, 'READY');
});

test('health state classifies API, auth, model, write, and Git failures without error text', async (context) => {
  const scenarios = [
    {
      name: 'API_FAILURE',
      setup(mock) {
        mock.client.session.messages = async () => { throw new Error('transport unavailable'); };
      },
    },
    {
      name: 'AUTH_FAILURE',
      responder: async () => { throw Object.assign(new Error('private authentication detail'), { status: 401 }); },
    },
    {
      name: 'MODEL_FAILURE',
      responder: async () => { throw new Error('configured model unavailable'); },
    },
    {
      name: 'WRITE_FAILURE',
      async afterStart(root) {
        await writeFile(
          path.join(root, '.brain', 'runtime', 'state', 'plugin-cursors.json'),
          '{"schemaVersion":99,"sessions":{}}\n',
        );
      },
    },
    {
      name: 'GIT_FAILURE',
      vaultOptions: { compileLocalHour: 0 },
      responder: async (request) => request.body.model.modelID === 'gpt-6-luna'
        ? [jsonPart(validSummary('Git health summary'))]
        : [jsonPart({ operations: [] })],
      checkpoint: async () => { throw new Error('private Git detail'); },
    },
  ];

  for (const scenario of scenarios) {
    await context.test(scenario.name, async () => {
      const root = await createVault(scenario.vaultOptions);
      const messageMap = new Map([['health-session', [
        { info: { id: 'health-user', role: 'user' }, parts: [{ type: 'text', text: 'HEALTH_RAW_SENTINEL' }] },
      ]]]);
      const mock = createMockClient({
        messageMap,
        responder: scenario.responder ?? (async () => [jsonPart(validSummary('Health summary'))]),
      });
      scenario.setup?.(mock);
      const hooks = await startPlugin(root, mock, { checkpoint: scenario.checkpoint });
      await scenario.afterStart?.(root);
      await idle(hooks, 'health-session');
      const healthText = await readFile(path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'), 'utf8');
      const health = JSON.parse(healthText);
      assert.equal(health.code, scenario.name);
      assert.doesNotMatch(healthText, /HEALTH_RAW_SENTINEL|private authentication detail|private Git detail/u);
    });
  }
});

test('child sessions titled with the FirstBrain or the pre-1.0 Kilo Brain prefix of this installation are never summarized', async () => {
  const root = await createVault();
  const text = (id) => [{ info: { id: `${id}-user`, role: 'user' }, parts: [{ type: 'text', text: `Durable discussion in ${id}.` }] }];
  const messageMap = new Map([['legacy-child', text('legacy-child')], ['new-child', text('new-child')], ['other-install', text('other-install')], ['normal', text('normal')]]);
  const titles = new Map();
  const mock = createMockClient({ messageMap, responder: async () => [jsonPart(validSummary())] });
  mock.client.session.get = async (request) => ({ data: { id: request.path.id, title: titles.get(request.path.id) ?? 'A normal session' } });
  const hooks = await startPlugin(root, mock);
  const { installationId } = JSON.parse(await readFile(path.join(root, '.brain', 'runtime', 'state', 'installation.json'), 'utf8'));
  assert.match(installationId, /^[a-f0-9-]+$/u);
  titles.set('legacy-child', `__KILO_BRAIN_INTERNAL__:${installationId}:summary:legacy`);
  titles.set('new-child', `__FIRSTBRAIN_INTERNAL__:${installationId}:summary:new`);
  // Another installation's prefix is not this plugin's child session.
  titles.set('other-install', '__FIRSTBRAIN_INTERNAL__:00000000-0000-0000-0000-000000000000:summary:other');
  for (const id of ['legacy-child', 'new-child']) await idle(hooks, id);
  assert.equal(mock.calls.prompt.length, 0);
  assert.equal(mock.calls.messages.some((call) => ['legacy-child', 'new-child'].includes(call.path.id)), false);
  await idle(hooks, 'other-install');
  await idle(hooks, 'normal');
  assert.equal(mock.calls.prompt.length, 2);
  for (const call of mock.calls.create) assert.match(call.body.title, /^__FIRSTBRAIN_INTERNAL__:/u);
});
