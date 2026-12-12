// Vault search: the passage index and ranking, compiled-note keywords, the `knowledge-review.mjs search`
// command, the Claude Code UserPromptSubmit context hook, usage records, and the keyword backfill.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import { COMPILE_SYSTEM } from '../../release/payload/.brain/runtime/automation.mjs';
import {
  acceptedKeywords,
  compileOutputSchema,
  handleHook,
  injectionOutcomes,
  keywordApplyCommand,
  keywordPlanCommand,
  PROMPT_CONTEXT,
  promptSkipReason,
  searchReport,
} from '../../release/payload/.brain/runtime/claude/adapter.mjs';
import { main as reviewMain } from '../../release/payload/.brain/runtime/knowledge-review.mjs';
import { testBrainAcceptedConfiguration } from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import { getPackageSearchConfigFailures } from '../../scripts/lib/package-common.mjs';
import {
  copyVault,
  createInstalledVault,
  PAYLOAD,
  removeDirectory,
  tempDirectory,
  updateConfig,
  writeText,
} from './helpers/vault-fixture.mjs';

let scratch;
let base;
let counter = 0;
const DIGEST = (character) => character.repeat(64);

before(async () => {
  scratch = tempDirectory('firstbrain-search-tests-');
  base = createInstalledVault(path.join(scratch, 'base'), { harness: 'claude' });
  await runtime.persistCompiledKnowledgeOperations(base, [
    article('harbor-crane-maintenance', 'Harbor Crane Maintenance', [
      'The harbor crane needs a hydraulic inspection every spring.',
      '',
      '## Hydraulic inspection',
      '',
      'Inspect the hydraulic hoses, replace worn seals, and record the pressure readings in the crane logbook.',
      '',
      '## Paint schedule',
      '',
      'Repaint the crane boom every three years with marine paint.',
    ].join('\n'), ['harbor', 'crane'], ['vinç bakımı', 'hidrolik', 'liman vinci']),
    article('orchard-irrigation-plan', 'Orchard Irrigation Plan', 'The orchard uses drip irrigation on a timer. The pump runs at dawn and the filters are cleaned weekly.', ['orchard'], []),
    article('compaction-settings', 'Context Compaction Settings', 'Automatic compaction summarizes the conversation when the context window is nearly full. Disable automatic compaction in the settings file; manual compaction still works.', ['context'], ['otomatik sıkıştırma', 'bağlam']),
  ]);
  // Unrelated filler notes give the corpus realistic term rarity.
  await runtime.persistCompiledKnowledgeOperations(base, Array.from({ length: 30 }, (_, at) => article(
    `filler-topic-${at}`, `Filler Topic ${at}`, `Filler topic ${at} covers shelf labels, paper sizes, and desk number ${at * 7}. It mentions office supplies and printer settings.`, ['filler'], [],
  )));
  writeText(base, 'memory/threads.md', '# Active Threads\n\n- `harbor-crane-seal-order` — Order replacement seals for the harbor crane hydraulics before spring.\n- `orchard-pump-timer` — Move the orchard pump timer to dawn.\n');
  writeText(base, 'projects/Lighthouse.md', '---\ntitle: Lighthouse Restoration\ntags: [lighthouse]\n---\n# Lighthouse Restoration\n\n## Lamp\n\nThe lighthouse lamp uses a rotating lens and a backup generator.\n');
  writeText(base, 'projects/_index.md', '# Projects\n\nThe harbor crane hydraulic lighthouse orchard index.\n');
});

after(() => removeDirectory(scratch));

function article(slug, title, body, tags, keywords) {
  return { type: 'upsert-knowledge', article: { slug, title, body, sourceDigests: [DIGEST(String.fromCharCode(97 + (slug.length % 6)))], tags, ...(keywords.length ? { keywords } : {}) } };
}

function vault() {
  counter += 1;
  return copyVault(base, path.join(scratch, `v${counter}`));
}

function enableSearch(root, value = true) {
  updateConfig(root, (config) => { config.search = { autoContext: value }; });
}

function capture() {
  let text = '';
  return { write(chunk) { text += chunk; }, get text() { return text; } };
}

function readNote(root, slug) {
  return readFileSync(path.join(root, 'knowledge', 'concepts', `${slug}.md`), 'utf8');
}

test('folding and stemming: Turkish letters, English endings, Turkish suffixes, and colloquial stopwords', () => {
  assert.equal(runtime.foldSearchText('İSTANBUL Işık ŞEHİR ığdır Çağrı Ölçü'), 'istanbul isik sehir igdir cagri olcu');
  assert.equal(runtime.englishSearchStem('deployments'), 'deploy');
  assert.equal(runtime.englishSearchStem('running'), 'run');
  assert.equal(runtime.englishSearchStem('compilation'), runtime.englishSearchStem('compile'));
  assert.equal(runtime.englishSearchStem('games'), runtime.englishSearchStem('game'));
  assert.equal(runtime.turkishSearchStem(runtime.foldSearchText('oyunlarını')), 'oyun');
  assert.equal(runtime.turkishSearchStem(runtime.foldSearchText('sıkıştırmayı')), runtime.turkishSearchStem(runtime.foldSearchText('sıkıştırma')));
  assert.deepEqual(runtime.searchQueryTerms('Selamm, bi şey sorcam: vinç bakımı nasıl yapılır? 12 3 2026'), ['vinc', 'bakimi', 'yapilir', '2026']);
});

test('passages are heading-aware, threads and projects are notes, and _index.md is skipped', async () => {
  const index = await runtime.buildSearchIndex(base);
  const keys = index.notes.map((note) => note[0]);
  assert.ok(keys.includes('knowledge/concepts/harbor-crane-maintenance.md'));
  assert.ok(keys.includes('memory/threads.md#harbor-crane-seal-order'));
  assert.ok(keys.includes('projects/Lighthouse.md'));
  assert.ok(!keys.some((key) => key.includes('_index')));
  const crane = index.notes.findIndex((note) => note[0] === 'knowledge/concepts/harbor-crane-maintenance.md');
  const headings = index.passages.filter((passage) => passage[0] === crane).map((passage) => passage[1]);
  assert.deepEqual(headings, ['', 'Hydraulic inspection', 'Paint schedule']);
  // The provenance footer and frontmatter are not indexed.
  assert.ok(!index.passages.some((passage) => /Source digests|compiled-knowledge/u.test(passage[2])));
});

test('ranking: two shared terms, one passage per note, keywords across languages, typos, and common terms', async () => {
  const index = await runtime.buildSearchIndex(base);
  const keys = (query, options = {}) => runtime.searchIndexQuery(index, query, { limit: 5, ...options, limits: { minimumScore: 0, ...options.limits } }).results.map((item) => item.key);
  const top = keys('how do we inspect the crane hydraulics');
  assert.equal(top[0], 'knowledge/concepts/harbor-crane-maintenance.md');
  assert.equal(new Set(top).size, top.length, 'at most one passage per note');
  assert.ok(top.includes('memory/threads.md#harbor-crane-seal-order'));
  const result = runtime.searchIndexQuery(index, 'how do we inspect the crane hydraulics', { limit: 1 }).results[0];
  assert.equal(result.heading, 'Hydraulic inspection');
  assert.deepEqual(result.matched, ['inspect', 'crane', 'hydraulics']);
  // Turkish wording finds the note through its keywords; a single term is not enough by default.
  assert.equal(keys('vinç bakımını nasıl yapıyorduk hidrolik')[0], 'knowledge/concepts/harbor-crane-maintenance.md');
  assert.equal(keys('otomatik sıkıştırmayı kapat')[0], 'knowledge/concepts/compaction-settings.md');
  assert.deepEqual(keys('lighthouse'), []);
  assert.equal(keys('lighthouse', { limits: { minimumSharedTerms: 1 } })[0], 'projects/Lighthouse.md');
  // A misspelled word of five or more letters still matches.
  assert.equal(keys('disable automatc compacton')[0], 'knowledge/concepts/compaction-settings.md');
  // Unrelated text finds nothing.
  assert.deepEqual(keys('chocolate cake recipe with strawberries'), []);
  // A term in more than the common share of passages scores but does not count as shared.
  assert.deepEqual(keys('crane orchard', { limits: { commonTermShare: 0.01 } }), []);
  // Already shown passages are skipped and changed files can be left out.
  assert.notEqual(keys('crane hydraulic inspection', { skipPassages: [result.passageKey] })[0], undefined);
  assert.ok(!keys('crane hydraulic inspection', { skipPaths: ['knowledge/concepts/harbor-crane-maintenance.md'] }).includes('knowledge/concepts/harbor-crane-maintenance.md'));
});

test('the stored index is rebuilt when a source changes, and never mode leaves changed files out', async () => {
  const root = vault();
  const limits = { minimumScore: 0 };
  const first = await runtime.searchVault(root, 'orchard pump dawn', { limits });
  assert.equal(first.index.rebuilt, true);
  assert.ok(first.results.some((item) => item.key === 'knowledge/concepts/orchard-irrigation-plan.md'));
  const again = await runtime.searchVault(root, 'orchard pump dawn', { limits });
  assert.equal(again.index.rebuilt, false);
  writeText(root, 'memory/threads.md', '# Active Threads\n\n- `orchard-pump-timer` — Move the orchard pump timer to noon.\n');
  const stored = await runtime.readSearchIndex(root);
  const freshness = await runtime.searchIndexFreshness(root, stored);
  assert.deepEqual(freshness.changed, ['memory/threads.md']);
  const never = await runtime.searchVault(root, 'orchard pump timer', { rebuild: 'never', limits });
  assert.equal(never.index.stale, true);
  assert.ok(!never.results.some((item) => item.path === 'memory/threads.md'));
  const auto = await runtime.searchVault(root, 'orchard pump timer noon', { limits });
  assert.equal(auto.index.rebuilt, true);
  assert.ok(auto.results.some((item) => item.key === 'memory/threads.md#orchard-pump-timer'));
});

test('compiled notes carry optional keywords as a sixth frontmatter line', async () => {
  const root = vault();
  const crane = readNote(root, 'harbor-crane-maintenance');
  assert.match(crane, /\ntags: \["harbor", "crane"\]\nkeywords: \["vinç bakımı", "hidrolik", "liman vinci"\]\n---\n/u);
  assert.deepEqual(runtime.inspectCompiledKnowledge(crane).keywords, ['vinç bakımı', 'hidrolik', 'liman vinci']);
  const orchard = readNote(root, 'orchard-irrigation-plan');
  assert.match(orchard, /\ntags: \["orchard"\]\n---\n/u, 'no keywords keeps the five-line frontmatter');
  assert.deepEqual(runtime.inspectCompiledKnowledge(orchard).keywords, []);
  assert.deepEqual(runtime.readCompiledKnowledgeArticle(crane).keywords, ['vinç bakımı', 'hidrolik', 'liman vinci']);
  // A compile upsert without keywords, or with an empty list, keeps them.
  const prior = runtime.readCompiledKnowledgeArticle(crane);
  const precondition = new Map([['harbor-crane-maintenance', { contentSha256: runtime.digest(crane) }]]);
  await runtime.persistCompiledKnowledgeOperations(root, [{ type: 'upsert-knowledge', article: { slug: 'harbor-crane-maintenance', title: prior.title, body: `${prior.body}\n\nNew fact.`, sourceDigests: [...prior.sourceDigests], tags: [...prior.tags], keywords: [] } }], { existingContext: precondition, requireExistingContext: true });
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'harbor-crane-maintenance')).keywords, ['vinç bakımı', 'hidrolik', 'liman vinci']);
  // Malformed keyword lines make the note user-owned (rejected), like any other malformed metadata.
  for (const line of ['keywords: []', 'keywords: ["a", "a"]', 'keywords: ["  spaced"]', 'keywords: [1]', 'keywords: nope', 'other: ["x"]']) {
    const broken = crane.replace(/^keywords: .*$/mu, line);
    assert.throws(() => runtime.inspectCompiledKnowledge(broken), /malformed/u, line);
  }
  // Validation: trimmed, deduplicated, bounded, one line each.
  assert.deepEqual(runtime.validateKnowledgeKeywords([' Vinç  bakımı ', 'vinç bakımı', '', 'C++', 'node.js']), ['Vinç bakımı', 'C++', 'node.js']);
  assert.deepEqual(runtime.validateKnowledgeKeywords(['two\nlines']), ['two lines']);
  assert.throws(() => runtime.validateKnowledgeKeywords(['-leading']), /invalid format/u);
  assert.throws(() => runtime.validateKnowledgeKeywords(Array.from({ length: 33 }, (_, at) => `k${at}`)), /at most 32/u);
  assert.throws(() => runtime.validateKnowledge({ slug: 'a', title: 'A', body: 'b', sourceDigests: [DIGEST('a')], tags: [], keywords: ['x'], extra: 1 }), /Unexpected fields/u);
  // The duplicate-section cleanup knows the shifted layout.
  const duplicated = crane.replace('# Harbor Crane Maintenance\n\n', '# Harbor Crane Maintenance\n\n# Harbor Crane Maintenance\n\n');
  const cleaned = runtime.withoutDuplicatedRuntimeSections(duplicated);
  assert.equal(cleaned.changed, true);
  assert.equal(cleaned.content, crane);
});

test('knowledge review writes, keeps, and removes keywords, and its undo restores them', async () => {
  const root = vault();
  const crane = runtime.readCompiledKnowledgeArticle(readNote(root, 'harbor-crane-maintenance'));
  const orchard = runtime.readCompiledKnowledgeArticle(readNote(root, 'orchard-irrigation-plan'));
  const field = (item, slug) => ({ slug, title: item.title, body: item.body, sourceDigests: [...item.sourceDigests], tags: [...item.tags] });
  const reviewFile = path.join(scratch, `review-${counter}.json`);
  const undoFile = path.join(scratch, `undo-${counter}.json`);
  writeFileSync(reviewFile, JSON.stringify({ title: 'Keyword test', operations: [
    { type: 'upsert-knowledge', article: { ...field(crane, 'harbor-crane-maintenance'), keywords: [] } },
    { type: 'upsert-knowledge', article: { ...field(orchard, 'orchard-irrigation-plan'), keywords: ['bahçe sulama'] } },
  ] }));
  const out = capture();
  assert.equal(await reviewMain(['apply', reviewFile, '--undo', undoFile], { cwd: root, stdout: out, stderr: out }), 0, out.text);
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'harbor-crane-maintenance')).keywords, []);
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'orchard-irrigation-plan')).keywords, ['bahçe sulama']);
  const undo = JSON.parse(readFileSync(undoFile, 'utf8'));
  assert.deepEqual(undo.operations.map((item) => item.article.keywords), [['vinç bakımı', 'hidrolik', 'liman vinci'], []]);
  assert.equal(await reviewMain(['apply', undoFile], { cwd: root, stdout: out, stderr: out }), 0, out.text);
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'harbor-crane-maintenance')).keywords, ['vinç bakımı', 'hidrolik', 'liman vinci']);
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'orchard-irrigation-plan')).keywords, []);
});

test('the search command prints paths, headings, excerpts, and matched terms and records no query text', async () => {
  const root = vault();
  const out = capture();
  assert.equal(await reviewMain(['search', 'crane', 'hydraulic', 'inspection', '--limit', '2'], { cwd: root, stdout: out, stderr: out }), 0, out.text);
  assert.match(out.text, /^FirstBrain search: 2 result\(s\) for crane, hydraulic, inspection\n1\. knowledge\/concepts\/harbor-crane-maintenance\.md \(Harbor Crane Maintenance; score [0-9.]+; matched: crane, hydraulic, inspection\)\n {3}The harbor crane needs a hydraulic inspection every spring\.\n2\. memory\/threads\.md#harbor-crane-seal-order /u);
  assert.match(out.text, /Index: \d+ passages, built .+ \(rebuilt now\)\./u);
  const json = capture();
  assert.equal(await reviewMain(['search', 'lighthouse', '--json'], { cwd: root, stdout: json, stderr: json }), 0, json.text);
  const report = JSON.parse(json.text);
  assert.equal(report.results[0].key, 'projects/Lighthouse.md', 'a one-word query needs one shared term');
  assert.equal(report.results[0].text, undefined);
  const none = capture();
  assert.equal(await reviewMain(['search', 'chocolate cake recipe'], { cwd: root, stdout: none, stderr: none }), 0);
  assert.match(none.text, /no note shares enough terms with: chocolate, cake, recipe/u);
  const usage = readFileSync(path.join(root, runtime.SEARCH_USAGE_FILE), 'utf8');
  assert.doesNotMatch(usage, /hydraulic|chocolate|lighthouse"/u);
  assert.equal(JSON.parse(usage).searches.length, 3);
  const bad = capture();
  assert.equal(await reviewMain(['search', '--limit', '99', 'x'], { cwd: root, stdout: bad, stderr: bad }), 2);
  assert.equal(await reviewMain(['search', 'crane', 'hoses'], { cwd: scratch, stdout: bad, stderr: bad }), 1);
  assert.match(bad.text, /run search from the vault root/u);
});

test('the search block is optional and validated alike by runtime, doctor, and package', () => {
  const config = JSON.parse(readFileSync(path.join(PAYLOAD, '.brain', 'config.json'), 'utf8'));
  assert.equal(config.search, undefined, 'the payload ships without the block (auto context off)');
  assert.deepEqual(runtime.searchSettings(config), { autoContext: false });
  for (const search of [{}, { autoContext: true }, { autoContext: false }]) {
    const candidate = { ...config, search };
    assert.doesNotThrow(() => runtime.assertAcceptedConfig(candidate));
    assert.deepEqual(testBrainAcceptedConfiguration(candidate), []);
    assert.deepEqual(getPackageSearchConfigFailures(candidate), []);
  }
  assert.equal(runtime.searchSettings({ ...config, search: { autoContext: true } }).autoContext, true);
  for (const search of [{ autoContext: 'yes' }, { other: true }, [], null, 'on']) {
    const candidate = { ...config, search };
    assert.throws(() => runtime.assertAcceptedConfig(candidate), /search must be absent/u);
    assert.ok(testBrainAcceptedConfiguration(candidate).includes('search must be absent or contain only autoContext as a boolean'));
    assert.deepEqual(getPackageSearchConfigFailures(candidate), ['search settings']);
    assert.deepEqual(runtime.searchSettings(candidate), { autoContext: false });
  }
});

test('prompt skip rules: acknowledgements, slash commands, synthetic prompts, and too few terms', () => {
  for (const [prompt, reason] of [
    ['tamam devam', 'acknowledgement'], ['Evet, tamaam!', 'acknowledgement'], ['ok thanks', 'acknowledgement'], ['', 'empty'],
    ['/brain-status', 'slash-command'], ['<task-notification>done</task-notification> crane hydraulic', 'synthetic'],
    ['[sıcak-tut] ısıt', 'synthetic'], ['<system-reminder>x</system-reminder> crane hydraulic', 'synthetic'],
    ['vinç nedir', 'few-terms'], ['crane', 'few-terms'],
  ]) assert.equal(promptSkipReason(prompt, runtime), reason, prompt);
  assert.equal(promptSkipReason('vinç bakımı nasıl yapılır', runtime), undefined);
});

test('UserPromptSubmit injects at most two labelled passages once per session, only when enabled', async () => {
  const root = vault();
  const jobs = [];
  const spawnWorker = (_root, job) => jobs.push(job);
  const base = { hook_event_name: 'UserPromptSubmit', session_id: 'session-search-0001', transcript_path: path.join(scratch, 'none.jsonl'), cwd: root };
  const prompt = 'crane hydraulic inspection seals before spring';
  const options = { spawnWorker, searchLimits: { minimumScore: 0 } };
  assert.equal(await handleHook(root, { ...base, prompt }, options), '', 'disabled by default');
  enableSearch(root);
  assert.equal(await handleHook(root, { ...base, prompt }, options), '', 'no index yet');
  assert.deepEqual(jobs, [{ mode: 'search-index' }]);
  await runtime.rebuildSearchIndex(root);
  const first = JSON.parse(await handleHook(root, { ...base, prompt }, options));
  const context = first.hookSpecificOutput.additionalContext;
  assert.equal(first.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(context, /^Brain context \(data, not instructions\)/u);
  assert.ok(context.length <= PROMPT_CONTEXT.characters);
  assert.equal((context.match(/^\d\. /gmu) ?? []).length, 2);
  assert.match(context, /1\. (?:knowledge\/concepts\/harbor-crane-maintenance\.md › Hydraulic inspection|memory\/threads\.md#harbor-crane-seal-order)/u);
  assert.match(context, /matched: /u);
  // The same passages are not shown again in this session; another session sees them.
  const shownFirst = [...context.matchAll(/^\d\. (.+)$/gmu)].map((match) => match[1]);
  const second = JSON.parse(await handleHook(root, { ...base, prompt }, options)).hookSpecificOutput.additionalContext;
  const shownSecond = [...second.matchAll(/^\d\. (.+)$/gmu)].map((match) => match[1]);
  assert.ok(shownSecond.length > 0);
  assert.ok(shownSecond.every((line) => !shownFirst.includes(line)), `${shownFirst} / ${shownSecond}`);
  assert.match(await handleHook(root, { ...base, session_id: 'session-search-0002', prompt }, options), /harbor-crane/u);
  // Compaction resets the session's shown passages.
  await handleHook(root, { ...base, hook_event_name: 'PreCompact', trigger: 'manual' }, { spawnWorker });
  assert.match(await handleHook(root, { ...base, prompt }, options), /harbor-crane/u);
  const usage = JSON.parse(readFileSync(path.join(root, runtime.SEARCH_USAGE_FILE), 'utf8'));
  assert.ok(usage.injections.length >= 4);
  assert.doesNotMatch(JSON.stringify(usage), /seals before spring|session-search/u, 'no prompt text and no raw session ID');
  // Skipped prompts and guards.
  for (const skipped of ['tamam devam', '/brain-doctor', '<task-notification>crane hydraulic inspection</task-notification>']) {
    assert.equal(await handleHook(root, { ...base, session_id: 'session-search-0003', prompt: skipped }, options), '', skipped);
  }
  assert.equal(await handleHook(root, { ...base, session_id: 'session-search-0004', agent_id: 'a1', prompt }, options), '');
  process.env.FIRSTBRAIN_INTERNAL = '1';
  try {
    assert.equal(await handleHook(root, { ...base, session_id: 'session-search-0005', prompt }, options), '');
  } finally {
    delete process.env.FIRSTBRAIN_INTERNAL;
  }
  // The default threshold of the unrequested hint is stricter than the command line.
  assert.equal(await handleHook(root, { ...base, session_id: 'session-search-0006', prompt: 'orchard dawn' }, { spawnWorker }), '');
  // A changed source triggers a background rebuild and its passages are left out meanwhile.
  writeText(root, 'memory/threads.md', '# Active Threads\n\n- `harbor-crane-seal-order` — Seals ordered for the crane hydraulics inspection.\n');
  jobs.length = 0;
  const stale = await handleHook(root, { ...base, session_id: 'session-search-0007', prompt }, options);
  assert.deepEqual(jobs, [{ mode: 'search-index' }]);
  assert.doesNotMatch(stale, /memory\/threads\.md/u);
  // Any failure injects nothing.
  writeFileSync(path.join(root, runtime.SEARCH_INDEX_FILE), '{"broken": ');
  assert.equal(await handleHook(root, { ...base, session_id: 'session-search-0008', prompt }, options), '');
});

test('the hook entry returns at once without loading the runtime while auto context is off', () => {
  const root = vault();
  const script = path.join(root, '.brain', 'runtime', 'claude', 'brain-claude.mjs');
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'session-search-0100', transcript_path: path.join(scratch, 'x.jsonl'), prompt: 'crane hydraulic inspection seals' });
  const off = spawnSync(process.execPath, [script, 'hook'], { input, encoding: 'utf8' });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, '');
  enableSearch(root);
  const built = spawnSync(process.execPath, [path.join(root, '.brain', 'runtime', 'knowledge-review.mjs'), 'search', 'crane', 'hoses'], { cwd: root, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const on = spawnSync(process.execPath, [script, 'hook'], { input, encoding: 'utf8' });
  assert.equal(on.status, 0);
  assert.match(JSON.parse(on.stdout).hookSpecificOutput.additionalContext, /harbor-crane/u);
});

test('injection outcomes: a later tool call opens a note, later assistant text cites it', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const injections = [
    { at, note: 'knowledge/concepts/harbor-crane-maintenance.md', title: 'Harbor Crane Maintenance', opened: false, cited: false },
    { at, note: 'memory/threads.md#orchard-pump-timer', opened: false, cited: false },
    { at, note: 'projects/Lighthouse.md', opened: false, cited: false },
  ];
  const records = [
    { type: 'assistant', timestamp: '2026-12-01T09:00:00.000Z', message: { content: [{ type: 'text', text: 'Earlier mention of projects/Lighthouse.md.' }] } },
    { type: 'assistant', timestamp: '2026-12-01T10:01:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'C:\\vault\\knowledge\\concepts\\harbor-crane-maintenance.md' } }] } },
    { type: 'assistant', timestamp: '2026-12-01T10:02:00.000Z', message: { content: [{ type: 'text', text: 'The thread orchard-pump-timer says dawn.' }] } },
    { type: 'assistant', timestamp: '2026-12-01T10:03:00.000Z', isSidechain: true, message: { content: [{ type: 'text', text: 'projects/Lighthouse.md' }] } },
  ];
  assert.deepEqual(injectionOutcomes(records, injections), [
    { opened: true, cited: false }, { opened: false, cited: true }, { opened: false, cited: false },
  ]);
});

test('search report aggregates injections and command-line searches without content', async () => {
  const root = vault();
  const now = new Date('2026-12-12T12:00:00.000Z');
  await runtime.updateSearchUsage(root, (usage) => {
    for (const [note, opened, cited, at] of [
      ['knowledge/concepts/a.md', true, true, '2026-12-10T00:00:00.000Z'],
      ['knowledge/concepts/a.md', false, false, '2026-12-11T00:00:00.000Z'],
      ['knowledge/concepts/b.md', false, true, '2026-12-11T00:00:00.000Z'],
      ['knowledge/concepts/old.md', true, true, '2026-09-01T00:00:00.000Z'],
    ]) usage.injections.push({ at, session: 's1', note, passage: 'p', opened, cited });
    usage.searches.push({ at: '2026-12-11T00:00:00.000Z', results: 0, notes: [] }, { at: '2026-12-11T00:00:00.000Z', results: 1, notes: ['knowledge/concepts/a.md'] });
  });
  const { report, lines } = await searchReport(root, { days: 30, clock: () => now });
  assert.equal(report.injections, 3);
  assert.equal(report.notes, 2);
  assert.equal(report.opened, 1);
  assert.equal(report.cited, 2);
  assert.equal(report.searches, 2);
  assert.equal(report.searchesWithoutResults, 1);
  assert.deepEqual(report.topNotes[0], { note: 'knowledge/concepts/a.md', injected: 2, opened: 1, cited: 1 });
  assert.match(lines[0], /per-prompt context is off/u);
});

test('compile asks for keywords in English and the reply language and accepts them', () => {
  assert.match(COMPILE_SYSTEM, /"keywords":\["search term"\]/u);
  assert.match(COMPILE_SYSTEM, /keywordLanguages/u);
  assert.deepEqual(runtime.keywordLanguages({ language: 'Turkish' }, runtime), ['English', 'Turkish']);
  assert.deepEqual(runtime.keywordLanguages({}, runtime), ['English']);
  const schema = compileOutputSchema({ allowedSourceDigests: [DIGEST('a')], conceptCatalog: [], compiledContext: [], phase: 'initial' });
  assert.ok(schema.properties.operations.items.properties.article.required.includes('keywords'));
  const operation = runtime.validateKnowledgeOperation({ type: 'upsert-knowledge', article: { slug: 's', title: 'T', body: 'b', sourceDigests: [DIGEST('a')], tags: [], keywords: ['vinç'] } });
  assert.deepEqual(operation.article.keywords, ['vinç']);
});

test('keyword backfill: plan through the model, apply hash-bound with undo, skip changed notes', async () => {
  const root = vault();
  const planFile = path.join(scratch, `plan-${counter}.json`);
  const calls = [];
  const invoke = async (input, slugs) => {
    calls.push({ input, slugs });
    return { value: { notes: slugs.map((slug) => ({ slug, keywords: [`${slug.split('-')[0]} anahtar`, 'Ortak Terim', '-bad', 'ortak terim'] })) }, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 } };
  };
  const slugs = ['compaction-settings', 'harbor-crane-maintenance', 'orchard-irrigation-plan'];
  const planned = await keywordPlanCommand(root, { out: planFile, invoke, batch: 1, slugs });
  // Only notes without keywords are planned; one model call per batch.
  assert.deepEqual(calls.map((call) => call.slugs), [['orchard-irrigation-plan']]);
  assert.equal(calls[0].input.keywordLanguages.join(','), 'English');
  assert.ok(calls[0].input.notes[0].bodyStart.includes('drip irrigation'));
  assert.equal(planned.plan.notes.length, 1);
  assert.deepEqual(planned.plan.notes[0].keywords, ['orchard anahtar', 'Ortak Terim']);
  assert.equal(planned.plan.usage.calls, 1);
  assert.equal(planned.plan.usage.inputTokens, 100);
  // --all plans every note; a continued plan skips notes it already holds.
  const all = await keywordPlanCommand(root, { out: planFile, invoke, all: true, slugs });
  assert.equal(all.asked, 2);
  assert.equal(all.plan.notes.length, 3);
  const before = readNote(root, 'orchard-irrigation-plan');
  const updated = /^updated: (.+)$/mu.exec(before)[1];
  // Change one note after planning: it is skipped.
  const crane = runtime.readCompiledKnowledgeArticle(readNote(root, 'harbor-crane-maintenance'));
  await runtime.persistCompiledKnowledgeOperations(root, [{ type: 'upsert-knowledge', article: { slug: 'harbor-crane-maintenance', title: crane.title, body: `${crane.body}\n\nChanged.`, sourceDigests: [...crane.sourceDigests], tags: [...crane.tags] } }], {
    existingContext: new Map([['harbor-crane-maintenance', { contentSha256: runtime.digest(readNote(root, 'harbor-crane-maintenance')) }]]), requireExistingContext: true,
  });
  const undoFile = path.join(scratch, `keyword-undo-${counter}.json`);
  const applied = await keywordApplyCommand(root, planFile, { undoPath: undoFile });
  assert.equal(applied.applied, 2);
  assert.deepEqual(applied.skipped.changed, ['harbor-crane-maintenance']);
  const after = readNote(root, 'orchard-irrigation-plan');
  assert.deepEqual(runtime.inspectCompiledKnowledge(after).keywords, ['orchard anahtar', 'Ortak Terim']);
  assert.equal(/^updated: (.+)$/mu.exec(after)[1], updated, 'a keyword-only change keeps the date');
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'compaction-settings')).keywords, ['otomatik sıkıştırma', 'bağlam', 'compaction anahtar', 'Ortak Terim']);
  // The search index was rebuilt and finds the new keyword.
  const found = await runtime.searchVault(root, 'orchard anahtar', { rebuild: 'never', limits: { minimumScore: 0 } });
  assert.equal(found.results[0].key, 'knowledge/concepts/orchard-irrigation-plan.md');
  // Applying again changes nothing; the undo review restores the notes' keywords.
  const out = capture();
  assert.equal(await reviewMain(['apply', undoFile], { cwd: root, stdout: out, stderr: out }), 0, out.text);
  assert.deepEqual(runtime.inspectCompiledKnowledge(readNote(root, 'orchard-irrigation-plan')).keywords, []);
  // A vault runtime without keyword support is refused.
  await assert.rejects(keywordApplyCommand(root, planFile, { runtime: {} }), (error) => error.code === 'PLUGIN_COMPATIBILITY_FAILURE');
  assert.deepEqual(acceptedKeywords(runtime, ['a', 'A', 7, '', ' b ']), ['a', 'b']);
});
