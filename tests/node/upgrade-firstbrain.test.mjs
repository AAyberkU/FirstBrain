// The live-shaped Kilo Brain 0.4.2 -> FirstBrain 1.0.0 upgrade (scripts/update.mjs) on temporary
// vaults: a 0.4.2 installation replayed from releases/0.4.2 with an active schema 2 DEV overlay shaped
// like the live vault (replaced runtime, instruction, plugin, and PowerShell files, the two review tools
// added, both 2026-10-25 data steps recorded), a PowerShell-formatted configuration with git.backup and
// the secrets vault mode and no language key, and real-shaped generated memory: daily summary files
// (one about 350 KB, one CRLF, one without a final newline; 200 entries whose bodies mention
// kilo-brain thread IDs, tags, and markers in prose), continuity blocks, person notes (non-ASCII names,
// a BOM, a note without a block, user text around the block), the people index, and a .gitignore with
// the workspace block, the seeded comment, and user lines. Plan, Apply, Verify, and Finalize must
// rename exactly the generated identity (and nothing else), move the version marker, rename the Kilo
// plugin files, convert the configuration, and leave a healthy Claude Code vault; --mode rollback,
// injected faults in the identity data step, a terminated rollback, and a user edit in the window must
// restore the exact predecessor bytes.
//
// FIRSTBRAIN_TEST_LIVE_VAULT (optional, never set by tests/run-all.mjs) names a real vault whose
// memory/daily files (four of them), memory/threads.md, people notes (four, a non-ASCII one among
// them), .gitignore, and .brain/config.json layout are copied into the temporary fixture instead of
// the synthetic ones. Only those paths are read; the copies live in the temporary directory and are
// deleted with it. Nothing is ever written to that vault.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, test } from 'node:test';

import * as identity from '../../release/payload/.brain/runtime/lib/identity.mjs';
import { getPackagePathKey } from '../../scripts/lib/package-common.mjs';
import { archivedRelease, installArchivedRelease } from './helpers/archived-install.mjs';
import { archiveSkip } from './helpers/release-archives.mjs';
import {
  applyLiveLikeOverlay,
  commitAll,
  createUpdaterContext,
  LEGACY_ARCHIVES,
  disposeUpdaterContext,
  findJournals,
  git,
  LIVE_LIKE_ADDED,
  PREDECESSOR_VERSION,
  readJson,
  readText,
  RELEASE_PLUGIN_ADDED,
  RELEASE_REMOVED,
  runNode,
  TARGET_VERSION,
  update,
} from './helpers/updater-fixture.mjs';
import { cleanEnv, copyTree, doctorRow, doctorRows } from './helpers/vault-fixture.mjs';

const LIVE_VAULT = process.env.FIRSTBRAIN_TEST_LIVE_VAULT ? path.resolve(process.env.FIRSTBRAIN_TEST_LIVE_VAULT) : null;
const STATE = '.brain/runtime/state';
const LEDGER = `${STATE}/dev-overlay.json`;
const PENDING = `${STATE}/package-update-pending.json`;
const sha = (value) => createHash('sha256').update(value).digest('hex');

let context;
let base;
let baseSnapshot;
let backupUrl;
let identityTargets;
let finalized;

// ---------------------------------------------------------------------------------------------
// Fixture content
// ---------------------------------------------------------------------------------------------

// The layout Windows PowerShell 5.1 ConvertTo-Json writes (the 0.4.2 updater wrote the live config
// this way): `"key":  value`, nested members indented four columns past the value's column.
function powerShellJson(value, column = 0) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value);
  const keys = Object.keys(value);
  if (keys.length === 0) return '{\n\n' + ' '.repeat(column) + '}';
  const lines = keys.map((key, index) => {
    const prefix = `${' '.repeat(column + 4)}${JSON.stringify(key)}:  `;
    return `${prefix}${powerShellJson(value[key], prefix.length)}${index < keys.length - 1 ? ',' : ''}`;
  });
  return `{\n${lines.join('\n')}\n${' '.repeat(column)}}`;
}

function entry(index, { size = 0 } = {}) {
  const eventId = `claude:${sha(`event-${index}`)}:${sha(`part-${index}`)}`;
  const digest = sha(`digest-${index}`);
  const filler = size > 0 ? ` ${'Durable detail of the fixture session. '.repeat(Math.ceil(size / 39))}`.slice(0, size) : '';
  const text = [
    `<!-- kilo-brain:summary-entry:begin eventId=${eventId} sourceDigest=${digest} -->`,
    `## Fixture session ${index}`, '', `- Event ID: \`${eventId}\``, `- Source digest: \`${digest}\``, '- Tags: `kilo-brain`, `fixture`', '',
    `Worked on the \`kilo-brain-source-sync-topic-${index % 7}\` thread and marked kilo-brain:generated-continuity in prose.${filler}`, '',
    '### Explicit facts', '', '- A fixture fact.', '', '### Decisions', '', '- None recorded', '', '### Projects', '', '- Kilo Brain', '',
    '### People', '', '- None recorded', '', '### Thread updates', '', '- None recorded',
    `<!-- kilo-brain:summary-entry:end eventId=${eventId} sourceDigest=${digest} -->`,
  ].join('\n');
  return { text, pair: { eventId, sourceDigest: digest } };
}

function writeFile(root, relative, content) {
  const file = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

const personBlock = (lines) => ['<!-- kilo-brain:generated-person:start -->', '## Generated', '', ...lines, '<!-- kilo-brain:generated-person:end -->'].join('\n');

/** Synthetic real-shaped generated memory (no personal data). Returns the processed pairs. */
function writeSyntheticMemory(vault) {
  const pairs = [];
  let index = 0;
  const day = (date, count, { size = 0, newline = '\n', finalNewline = true } = {}) => {
    const entries = [];
    for (let item = 0; item < count; item += 1) {
      const made = entry(index, { size });
      index += 1;
      entries.push(made.text);
      pairs.push(made.pair);
    }
    let text = `# Validated Session Summaries — ${date}\n\n${entries.join('\n\n')}${finalNewline ? '\n' : ''}`;
    if (newline === '\r\n') text = text.replace(/\n/gu, '\r\n');
    writeFile(vault, `memory/daily/${date}.md`, text);
  };
  day('2026-11-01', 120, { size: 2400 }); // about 350 KB
  day('2026-11-02', 20, { newline: '\r\n' });
  day('2026-11-03', 15, { finalNewline: false });
  day('2026-11-04', 15);
  day('2026-11-05', 15);
  day('2026-11-06', 15);
  writeFile(vault, 'memory/threads.md', [
    '# Active Threads', '', '<!-- kilo-brain:generated-continuity:start -->', '## Automatically generated active threads', '',
    '- `kilo-brain-source-sync-identity` — Rename the package.', '- `fixture-thread` — Finish the fixture.',
    '<!-- kilo-brain:generated-continuity:end -->', '', 'User notes below the generated section mention Kilo Brain.', '',
  ].join('\n'));
  writeFile(vault, 'people/Ayşe Yılmaz.md', `# Ayşe Yılmaz\n\nUser text above the block.\n\n${personBlock(['- Mentioned in a fixture session.'])}\n\nUser text below the block mentions kilo-brain.\n`);
  writeFile(vault, 'people/Çağrı Öztürk.md', `﻿# Çağrı Öztürk\r\n\r\n${personBlock(['- A CRLF note with a BOM.']).replace(/\n/gu, '\r\n')}\r\n`);
  writeFile(vault, 'people/Robin Example.md', `# Robin Example\n\n${personBlock(['- Worked on Kilo Brain.'])}\n`);
  writeFile(vault, 'people/Jo Smith.md', `# Jo Smith\n\n## Notes\n\nOwn notes first.\n\n${personBlock(['- Second fixture person.'])}\n`);
  writeFile(vault, 'people/No Block.md', '# No Block\n\nOnly user text; no generated block.\n');
  writeFile(vault, 'people/_index.md', [
    '# People', '', 'User introduction.', '', '<!-- kilo-brain:generated-people-index:start -->',
    '- [[people/Ayşe Yılmaz|Ayşe Yılmaz]]', '- [[people/Jo Smith|Jo Smith]]', '<!-- kilo-brain:generated-people-index:end -->', '',
  ].join('\n'));
  fs.appendFileSync(path.join(vault, '.gitignore'), '\n# User rules\n/scratch/\n*.local.md\n');
  return pairs;
}

/** Copies the real-shaped files of FIRSTBRAIN_TEST_LIVE_VAULT (read-only). Returns the processed pairs. */
function copyLiveMemory(vault) {
  const daily = fs.readdirSync(path.join(LIVE_VAULT, 'memory', 'daily')).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/u.test(name)).sort();
  const bySize = [...daily].sort((left, right) => fs.statSync(path.join(LIVE_VAULT, 'memory', 'daily', right)).size - fs.statSync(path.join(LIVE_VAULT, 'memory', 'daily', left)).size);
  const chosen = [...new Set([bySize[0], daily[0], daily[Math.floor(daily.length / 2)], daily.at(-1)])];
  const pairs = [];
  for (const name of chosen) {
    const bytes = fs.readFileSync(path.join(LIVE_VAULT, 'memory', 'daily', name));
    writeFile(vault, `memory/daily/${name}`, bytes);
    const text = bytes.toString('utf8');
    for (const match of text.matchAll(/^<!-- kilo-brain:summary-entry:begin eventId=(\S+) sourceDigest=([a-f0-9]{64}) -->\r?$/gmu)) pairs.push({ eventId: match[1], sourceDigest: match[2] });
  }
  writeFile(vault, 'memory/threads.md', fs.readFileSync(path.join(LIVE_VAULT, 'memory', 'threads.md')));
  const people = fs.readdirSync(path.join(LIVE_VAULT, 'people')).filter((name) => name.endsWith('.md') && name !== '_index.md').sort();
  const nonAscii = people.filter((name) => /[^\x00-\x7f]/u.test(name));
  for (const name of [...new Set([nonAscii[0], nonAscii.at(-1), people[0], people.at(-1)])].filter(Boolean)) {
    writeFile(vault, `people/${name}`, fs.readFileSync(path.join(LIVE_VAULT, 'people', name)));
  }
  const ignore = fs.readFileSync(path.join(LIVE_VAULT, '.gitignore'));
  writeFile(vault, '.gitignore', ignore);
  // Every workspace repository the ownership block names exists as an independent repository.
  const block = /# kilo-brain:workspace-independent:start\r?\n([\s\S]*?)# kilo-brain:workspace-independent:end/u.exec(ignore.toString('utf8'));
  for (const line of (block?.[1] ?? '').split(/\r?\n/u).filter(Boolean)) {
    const repository = path.join(vault, ...line.replace(/^\/|\/$/gu, '').split('/'));
    fs.mkdirSync(repository, { recursive: true });
    spawnSync('git', ['init', '-q', repository], { windowsHide: true, env: cleanEnv() });
  }
  return pairs;
}

/** Every file outside .git: relative path -> SHA-256 (runtime state included). */
function snapshot(root) {
  const map = new Map();
  const walk = (directory) => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, item.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (relative === '.git' || relative.startsWith('workspace/') && item.name === '.git') continue;
      if (item.isDirectory()) walk(full);
      else if (item.isFile()) map.set(relative, sha(fs.readFileSync(full)));
    }
  };
  walk(root);
  return map;
}

function snapshotDifference(left, right, ignore = () => false) {
  const differences = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    if (ignore(key)) continue;
    if (left.get(key) !== right.get(key)) differences.push(`${key}: ${left.get(key) ?? 'absent'} -> ${right.get(key) ?? 'absent'}`);
  }
  return differences.sort();
}

function copyBase(name) {
  const target = path.join(context.scratch, 'targets', name);
  copyTree(base, target);
  return target;
}

const doctor = (vault, extra = {}) => runNode(context, vault, path.join(vault, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify', '--harness', 'claude-code'], { CLAUDECODE: null, ...extra });

function countText(root, files, pattern) {
  return files.reduce((total, relative) => total + (fs.readFileSync(path.join(root, ...relative.split('/')), 'utf8').match(pattern) ?? []).length, 0);
}

// ---------------------------------------------------------------------------------------------
// The predecessor fixture
// ---------------------------------------------------------------------------------------------

// Every case starts from the live-shaped fixture, which replays releases/0.4.2.
const NO_ARCHIVE = archiveSkip(...LEGACY_ARCHIVES);

before(() => {
  if (NO_ARCHIVE) return;
  context = createUpdaterContext('firstbrain-upgrade-', { legacy: true });
  base = path.join(context.scratch, 'live-shaped-042');
  installArchivedRelease(archivedRelease(PREDECESSOR_VERSION), base);
  const pairs = LIVE_VAULT ? copyLiveMemory(base) : writeSyntheticMemory(base);
  // User-owned files outside the identity targets that mention the old name.
  writeFile(base, '.ignore', '# Search exclusions; kilo-brain:generated-continuity sections are generated.\nworkspace/\n');
  writeFile(base, 'knowledge/notes/kilo-brain.md', '---\ntags: [kilo-brain]\n---\n# Kilo Brain notes\n\nUser-owned note about Kilo Brain.\n');
  writeFile(base, 'archive/old-plan.md', '# Old plan\n\n<!-- kilo-brain:generated-continuity:start -->\nArchived copy, not a target.\n<!-- kilo-brain:generated-continuity:end -->\n');
  writeFile(base, 'secrets/example.md', '---\nsensitivity: secret\ntags: [secret]\n---\n# Example service\n\n- Value: fixture-not-a-real-secret\n');
  // The ledger lists every pair in strict ordinal order of `eventId\nsourceDigest`, like the runtime writes it.
  const key = (pair) => `${pair.eventId}\n${pair.sourceDigest}`;
  pairs.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0));
  writeFile(base, 'memory/processed-daily.json', `${JSON.stringify({ $schema: 'kilo-brain://processed-daily/v1', schemaVersion: 1, processed: pairs }, null, 2)}\n`);
  commitAll(base, 'Fixture real-shaped memory');
  backupUrl = path.join(context.scratch, 'backup.git');
  spawnSync('git', ['init', '--bare', '-q', backupUrl], { windowsHide: true, env: cleanEnv() });
  applyLiveLikeOverlay(base, backupUrl);
  // The configuration in the layout the 0.4.2 (PowerShell) tooling wrote, without a language key.
  const config = readJson(base, '.brain/config.json');
  assert.equal(Object.hasOwn(config, 'language'), false);
  assert.deepEqual(config.secrets, { mode: 'vault' });
  if (LIVE_VAULT) {
    const live = fs.readFileSync(path.join(LIVE_VAULT, '.brain', 'config.json'), 'utf8');
    const url = JSON.parse(live).git.backup.url;
    writeFile(base, '.brain/config.json', live.replace(JSON.stringify(url), JSON.stringify(backupUrl)));
  } else {
    writeFile(base, '.brain/config.json', `${powerShellJson(config)}\n`);
  }
  assert.deepEqual(readJson(base, '.brain/config.json').git.backup.url, backupUrl);
  commitAll(base, 'brain: automatic checkpoint 2026-12-10');
  // Health records the 0.4.2 runtime left (runtime state, ignored by Git).
  writeFile(base, `${STATE}/claude-health.json`, `${JSON.stringify({ schemaVersion: 1, adapter: 'kilo-brain-claude', version: PREDECESSOR_VERSION, status: 'healthy', code: 'READY', stage: 'session-start', updatedAt: new Date().toISOString(), lastFailure: null })}\n`);
  writeFile(base, `${STATE}/plugin-health.json`, `${JSON.stringify({ schemaVersion: 1, plugin: 'kilo-brain', version: PREDECESSOR_VERSION, status: 'healthy', code: 'READY', stage: 'startup', updatedAt: new Date().toISOString(), lastFailure: null })}\n`);
  assert.equal(git(base, ['status', '--porcelain']), '', 'The predecessor fixture is not checkpointed.');
  identityTargets = [...snapshot(base).keys()].filter((relative) => identity.identityRuleOf(relative) !== null).sort();
  baseSnapshot = snapshot(base);
});

after(() => disposeUpdaterContext(context));

// ---------------------------------------------------------------------------------------------
// The upgrade
// ---------------------------------------------------------------------------------------------

describe('live-shaped 0.4.2 -> 1.0.0 upgrade', { concurrency: false, skip: NO_ARCHIVE }, () => {
  test('the fixture holds the pre-1.0 identity everywhere the identity step looks', () => {
    assert.ok(fs.existsSync(path.join(base, '.beyin-version')) && !fs.existsSync(path.join(base, '.firstbrain-version')));
    assert.ok(fs.existsSync(path.join(base, '.kilo', 'plugin', 'kilo-brain.mjs')) && fs.existsSync(path.join(base, LEDGER)));
    const legacy = identityTargets.reduce((total, relative) => total + identity.countLegacyIdentityLines(relative, readText(base, relative)), 0);
    if (!LIVE_VAULT) {
      // 200 entries (400 marker lines), 2 continuity files (4), 4 person blocks (8), the index (2),
      // the .gitignore block (2), and the ledger identity (1).
      assert.equal(legacy, 400 + 4 + 8 + 2 + 2 + 1);
      assert.ok(fs.statSync(path.join(base, 'memory', 'daily', '2026-11-01.md')).size > 340 * 1024);
    } else {
      assert.ok(legacy > 0);
    }
  });

  test('Plan is read-only and lists the identity step targets, the plugin rename, and the marker move', () => {
    const target = copyBase('plan');
    const before = snapshot(target);
    const plan = update(context, target, 'plan');
    assert.equal(plan.exitCode, 0, plan.output);
    assert.deepEqual(snapshotDifference(before, snapshot(target)), [], 'Plan changed the vault.');
    assert.match(plan.stdout, /^Package identity: kilo-brain -> firstbrain \(pre-1.0 identity moves to FirstBrain\)\.$/mu);
    assert.match(plan.stdout, /^Kilo plugin files: \.kilo\/plugin\/kilo-brain\.js, \.kilo\/plugin\/kilo-brain\.mjs -> \.kilo\/plugin\/firstbrain\.js, \.kilo\/plugin\/firstbrain\.mjs /mu);
    assert.match(plan.stdout, /^Version marker: \.beyin-version stays 0\.4\.2 through Verify; Finalize commits \.firstbrain-version = 1\.0\.0 with the deletion of \.beyin-version/mu);
    assert.match(plan.stdout, /^DEV overlay: absorbing revision [a-f0-9]{64} \(ledger schema 2\)/mu);
    const listed = /\* 2026-12-10-firstbrain-identity: (\d+) file\(s\)\n((?: {6}~ .+\n)*)/u.exec(plan.stdout);
    assert.ok(listed, plan.stdout);
    const files = listed[2].trim().split('\n').map((line) => line.trim().replace(/^~ /u, '')).sort();
    const expected = identityTargets.filter((relative) => identity.countLegacyIdentityLines(relative, readText(target, relative)) > 0 || /^# Kilo Brain local runtime state\r?$/mu.test(relative === '.gitignore' ? readText(target, relative) : '')).sort();
    assert.deepEqual(files, expected);
    assert.equal(Number(listed[1]), expected.length);
  });

  test('Apply, Verify, and Finalize rename exactly the generated identity and leave a clean FirstBrain vault', () => {
    const target = copyBase('upgrade');
    const before = snapshot(target);
    const daily = identityTargets.filter((relative) => relative.startsWith('memory/daily/'));
    const threadIds = countText(target, daily, /kilo-brain-source-sync-/gu);
    const tags = countText(target, daily, /`kilo-brain`/gu);
    const preHead = git(target, ['rev-parse', 'HEAD']);
    for (const mode of ['apply', 'verify', 'finalize']) {
      const result = update(context, target, mode);
      assert.equal(result.exitCode, 0, `${mode}: ${result.output}`);
    }
    const after = snapshot(target);
    // Every changed target keeps its size and changes only 10-byte family tokens on identity lines.
    for (const relative of identityTargets) {
      const prior = Buffer.from(fs.readFileSync(path.join(base, ...relative.split('/'))));
      const now = fs.readFileSync(path.join(target, ...relative.split('/')));
      assert.equal(now.length, prior.length, `${relative} changed size`);
      assert.deepEqual(identity.checkIdentityCandidate(relative, prior.toString('utf8'), now.toString('utf8')), [], relative);
      assert.equal(identity.countLegacyIdentityLines(relative, now.toString('utf8')), 0, `${relative} keeps a legacy marker line`);
    }
    assert.equal(countText(target, daily, /kilo-brain-source-sync-/gu), threadIds, 'thread IDs changed');
    assert.equal(countText(target, daily, /`kilo-brain`/gu), tags, 'tags changed');
    // Files outside the upgrade's reach are byte-identical.
    const release = readJson(context.release, 'release/manifest.json');
    const managed = new Set(release.files.filter((record) => record.managed).map((record) => record.installPath));
    const owned = (relative) => managed.has(relative) || identityTargets.includes(relative) || RELEASE_REMOVED.includes(relative)
      || LIVE_LIKE_ADDED.includes(relative) || relative.startsWith(`${STATE}/`)
      || ['.brain/config.json', '.brain/managed/installed-manifest.json', '.beyin-version', '.firstbrain-version'].includes(relative);
    assert.deepEqual(snapshotDifference(before, after, owned), [], 'The upgrade changed files it does not own.');
    for (const relative of ['secrets/example.md', '.ignore', 'knowledge/notes/kilo-brain.md', 'archive/old-plan.md']) assert.equal(after.get(relative), before.get(relative), relative);
    // Ledger, manifest, overlay, plugin, and markers.
    const ledger = readJson(target, 'memory/processed-daily.json');
    assert.equal(ledger.$schema, 'firstbrain://processed-daily/v1');
    assert.deepEqual(ledger.processed, readJson(base, 'memory/processed-daily.json').processed);
    const installed = readJson(target, '.brain/managed/installed-manifest.json');
    assert.deepEqual([installed.package, installed.version], ['firstbrain', TARGET_VERSION]);
    assert.ok(!fs.existsSync(path.join(target, LEDGER)) && !fs.existsSync(path.join(target, PENDING)));
    for (const removed of RELEASE_REMOVED) assert.ok(!fs.existsSync(path.join(target, ...removed.split('/'))), removed);
    for (const added of RELEASE_PLUGIN_ADDED) assert.ok(fs.existsSync(path.join(target, ...added.split('/'))), added);
    assert.equal(readText(target, '.firstbrain-version'), `${TARGET_VERSION}\n`);
    assert.ok(!fs.existsSync(path.join(target, '.beyin-version')));
    assert.equal(git(target, ['show', 'HEAD:.firstbrain-version']), TARGET_VERSION);
    assert.equal(git(target, ['ls-tree', '--name-only', 'HEAD', '--', '.beyin-version']), '');
    assert.equal(git(target, ['rev-parse', 'HEAD^']), preHead);
    assert.equal(git(target, ['log', '-1', '--format=%s%n%an <%ae>']), `Upgrade to FirstBrain ${TARGET_VERSION} from Kilo Brain ${PREDECESSOR_VERSION}\nFirstBrain Updater <firstbrain@localhost>`);
    assert.equal(git(target, ['-c', 'core.quotepath=off', 'status', '--porcelain']), '', 'The upgraded vault is not clean.');
    // The configuration: language added after brainVersion, every other byte of the layout kept.
    const priorConfig = readText(base, '.brain/config.json');
    const config = readJson(target, '.brain/config.json');
    assert.equal(config.language, 'Turkish');
    assert.deepEqual(Object.keys(config).slice(0, 4), ['$schema', 'schemaVersion', 'brainVersion', 'language']);
    assert.deepEqual(config.secrets, { mode: 'vault' });
    assert.deepEqual(config.git.backup, readJson(base, '.brain/config.json').git.backup);
    assert.deepEqual(config.harnesses, readJson(base, '.brain/config.json').harnesses);
    // Values and property order are preserved (the updater rewrites the file as two-space JSON, so the
    // PowerShell layout of the 0.4.2 tooling is normalized).
    const expectedConfig = {};
    for (const [key, value] of Object.entries(JSON.parse(priorConfig))) {
      expectedConfig[key] = key === 'brainVersion' ? TARGET_VERSION : value;
      if (key === 'brainVersion') expectedConfig.language = 'Turkish';
    }
    assert.deepEqual(config, expectedConfig);
    assert.deepEqual(Object.keys(config), Object.keys(expectedConfig));
    assert.equal(readText(target, '.brain/config.json'), `${JSON.stringify(expectedConfig, null, 2)}\n`);
    // The journal lives under the new external root only; the pre-1.0 root is never written.
    assert.equal(findJournals(context, target).length, 1);
    assert.equal(findJournals(context, target)[0].journal.status, 'Complete');
    assert.equal(fs.existsSync(context.env.FIRSTBRAIN_TEST_LEGACY_TRANSACTION_ROOT), false, 'The pre-1.0 transaction root was written.');
    finalized = target;
  });

  test('the upgraded vault is healthy with the Claude Code harness; the pre-1.0 health record warns until a session starts', async () => {
    assert.ok(finalized, 'The upgrade case did not finish.');
    const first = doctor(finalized);
    assert.equal(first.exitCode, 0, first.output);
    assert.match(first.stdout, /\nVERDICT: HEALTHY\n$/u);
    assert.equal(doctorRow(first.stdout, 'Legacy identity markers').status, 'PASS');
    assert.equal(doctorRow(first.stdout, 'Official version marker').status, 'PASS');
    assert.equal(doctorRow(first.stdout, 'Claude adapter health').status, 'WARN');
    assert.match(doctorRow(first.stdout, 'Claude adapter health').detail.replace(/\s+/gu, ' '), /predates the FirstBrain rename/u);
    assert.deepEqual(doctorRows(first.stdout).filter((row) => row.status === 'FAIL'), []);
    // The first Claude Code session start refreshes the record.
    const adapter = await import(pathToFileURL(path.join(finalized, '.brain', 'runtime', 'claude', 'adapter.mjs')).href);
    const previous = process.env.FIRSTBRAIN_TEST_CLAUDE_EXE;
    process.env.FIRSTBRAIN_TEST_CLAUDE_EXE = context.env.FIRSTBRAIN_TEST_CLAUDE_EXE;
    let start;
    try {
      start = JSON.parse(await adapter.handleHook(finalized, { hook_event_name: 'SessionStart', source: 'startup' }, { spawnWorker: () => {} }));
    } finally {
      if (previous === undefined) delete process.env.FIRSTBRAIN_TEST_CLAUDE_EXE; else process.env.FIRSTBRAIN_TEST_CLAUDE_EXE = previous;
    }
    assert.match(start.hookSpecificOutput.additionalContext, /^FirstBrain generated continuity context \(bounded; never a raw transcript\):\n\nReply language: Turkish\. The main agent replies to the user in Turkish unless the user asks for another language\.\n/u);
    assert.equal(readJson(finalized, `${STATE}/claude-health.json`).adapter, 'firstbrain-claude');
    const second = doctor(finalized);
    assert.equal(second.exitCode, 0, second.output);
    assert.match(second.stdout, /\nVERDICT: HEALTHY\n$/u);
    assert.doesNotMatch(doctorRow(second.stdout, 'Claude adapter health').detail, /predates/u);
  });

  test('the 1.0.0 runtime reads the renamed memory, regenerates continuity in the new family, and checkpoints as FirstBrain', async () => {
    assert.ok(finalized, 'The upgrade case did not finish.');
    const store = await import(pathToFileURL(path.join(finalized, '.brain', 'runtime', 'memory-store.mjs')).href);
    const pairs = [];
    for (const relative of identityTargets.filter((item) => item.startsWith('memory/daily/'))) {
      for (const item of store.parseValidatedSummaryDocument(readText(finalized, relative), { secretsMode: 'vault' })) pairs.push(item.eventId);
    }
    assert.equal(pairs.length, readJson(finalized, 'memory/processed-daily.json').processed.length);
    const rendered = await store.renderRecentSessions(finalized, { secretsMode: 'vault' });
    assert.match(rendered, /^<!-- firstbrain:generated-continuity:start -->$/mu);
    assert.doesNotMatch(rendered, /^<!-- kilo-brain:/mu);
    writeFile(finalized, 'projects/after-upgrade.md', '# After the upgrade\n');
    const checkpoint = runNode(context, finalized, path.join(finalized, '.brain', 'managed', 'scripts', 'brain-checkpoint.mjs'), ['--mode', 'manual']);
    assert.equal(checkpoint.exitCode, 0, checkpoint.output);
    assert.match(checkpoint.stdout, /^CHECKPOINT CREATED: [a-f0-9]{40,64} \(Manual\)$/mu);
    assert.equal(git(finalized, ['log', '-1', '--format=%an <%ae>']), 'FirstBrain <firstbrain@localhost>');
  });
});

// ---------------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------------

describe('byte-exact rollback of the upgrade', { concurrency: false, skip: NO_ARCHIVE }, () => {
  // Runtime write locks (directories) may remain empty; only files are compared.
  const exact = (target, label) => assert.deepEqual(snapshotDifference(baseSnapshot, snapshot(target)), [], `${label} did not restore the exact predecessor bytes.`);
  const relocated = (target) => {
    // A copy keeps every byte of the base, so the snapshots compare directly.
    assert.deepEqual(snapshotDifference(baseSnapshot, snapshot(target)), []);
  };

  test('--mode rollback after Apply and after Verify restores the exact predecessor', () => {
    for (const stop of ['apply', 'verify']) {
      const target = copyBase(`rollback-after-${stop}`);
      relocated(target);
      const head = git(target, ['rev-parse', 'HEAD']);
      for (const mode of stop === 'apply' ? ['apply'] : ['apply', 'verify']) assert.equal(update(context, target, mode).exitCode, 0, mode);
      assert.ok(fs.existsSync(path.join(target, PENDING)));
      const rollback = update(context, target, 'rollback');
      assert.equal(rollback.exitCode, 0, rollback.output);
      assert.match(rollback.stdout, /^Restored every journaled destination of the 0\.4\.2 to 1\.0\.0 update: /mu);
      exact(target, `Rollback after ${stop}`);
      assert.equal(git(target, ['rev-parse', 'HEAD']), head);
      assert.equal(findJournals(context, target)[0].journal.status, 'RolledBack');
      // The rolled-back vault can be upgraded again.
      assert.equal(update(context, target, 'plan').exitCode, 0);
    }
  });

  test('--mode rollback is refused once the upgrade commit exists', () => {
    assert.ok(finalized, 'The upgrade case did not finish.');
    const result = update(context, finalized, 'rollback');
    assert.notEqual(result.exitCode, 0);
  });

  test('a fault in the identity data step, at the plugin rename, or in a terminated rollback restores the exact predecessor', () => {
    // The mutation numbers of this fixture, from a probe Apply: 1 is the pending marker, then the
    // journal's mutations in order.
    const probe = copyBase('fault-probe');
    assert.equal(update(context, probe, 'apply').exitCode, 0);
    const mutations = findJournals(context, probe)[0].journal.mutations;
    const number = (predicate) => mutations.findIndex(predicate) + 2;
    const identityData = mutations.map((mutation, index) => ({ mutation, fault: index + 2 })).filter(({ mutation }) => (mutation.steps ?? []).includes(identity.IDENTITY_STEP_ID));
    assert.ok(identityData.length >= 6, `the identity step changed only ${identityData.length} file(s)`);
    const faults = [...new Set([
      identityData[0].fault, identityData[Math.floor(identityData.length / 2)].fault, identityData.at(-1).fault,
      number((mutation) => mutation.path === '.gitignore'), number((mutation) => mutation.path === 'memory/processed-daily.json'),
      number((mutation) => mutation.path === '.kilo/plugin/kilo-brain.mjs'), number((mutation) => mutation.path === '.kilo/plugin/firstbrain.mjs'),
    ])];
    for (const fault of faults) {
      assert.ok(fault >= 2, `fault ${fault}`);
      const target = copyBase(`fault-${fault}`);
      const result = update(context, target, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(fault) });
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stderr, `Injected update failure after mutation ${fault}.\n`);
      exact(target, `Apply fault ${fault}`);
    }
    // A rollback terminated after it journaled a restoration; --mode rollback completes it.
    const terminated = copyBase('fault-terminated-rollback');
    const killed = update(context, terminated, 'apply', { FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION: String(identityData.at(-1).fault), FIRSTBRAIN_TEST_TERMINATE_UPDATE_ROLLBACK_AT: 'restoring-journaled' });
    assert.notEqual(killed.exitCode, 0);
    assert.match(update(context, terminated, 'plan').stderr, /inactive-owner recovery/u);
    const completed = update(context, terminated, 'rollback');
    assert.equal(completed.exitCode, 0, completed.output);
    exact(terminated, 'The completed rollback');
  });

  test('a person note edited after Apply blocks Verify; rollback keeps the edit, renames its markers back, and warns', () => {
    const target = copyBase('user-edit');
    assert.equal(update(context, target, 'apply').exitCode, 0);
    const person = identityTargets.find((relative) => relative.startsWith('people/') && relative !== 'people/_index.md' && /firstbrain:generated-person:start/u.test(readText(target, relative)));
    assert.ok(person, 'No renamed person note.');
    fs.appendFileSync(path.join(target, ...person.split('/')), '\nUser edit after Apply.\n');
    const verify = update(context, target, 'verify');
    assert.notEqual(verify.exitCode, 0, 'Verify accepted an edited data-step file.');
    const rollback = update(context, target, 'rollback');
    assert.equal(rollback.exitCode, 0, rollback.output);
    assert.match(rollback.output, new RegExp(person.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), 'The rollback did not name the edited file.');
    const restored = readText(target, person);
    assert.equal(restored, `${readText(base, person)}\nUser edit after Apply.\n`, 'The rollback lost the user edit or left new markers.');
    assert.deepEqual(snapshotDifference(baseSnapshot, snapshot(target), (relative) => relative === person), [], 'The rollback changed other files.');
  });
});

// ---------------------------------------------------------------------------------------------
// Safety checks before mutation
// ---------------------------------------------------------------------------------------------

describe('pre-1.0 external state and variables', { concurrency: false, skip: NO_ARCHIVE }, () => {
  test('unfinished work in the pre-1.0 transaction root blocks Plan and Apply', () => {
    const target = copyBase('legacy-root');
    const legacyRoot = context.env.FIRSTBRAIN_TEST_LEGACY_TRANSACTION_ROOT;
    const folder = path.join(legacyRoot, getPackagePathKey(target));
    try {
      fs.mkdirSync(path.join(folder, 'dev-overlay'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'dev-overlay', '000013.json'), JSON.stringify({ status: 'Applying' }));
      for (const mode of ['plan', 'apply']) {
        const result = update(context, target, mode);
        assert.notEqual(result.exitCode, 0, mode);
        assert.match(result.stderr, /^The Kilo Brain transaction root still records unfinished work for this vault /u);
      }
      fs.writeFileSync(path.join(folder, 'dev-overlay', '000013.json'), JSON.stringify({ status: 'Complete' }));
      fs.mkdirSync(path.join(folder, 'update.lock'));
      assert.match(update(context, target, 'apply').stderr, /\(lock .+update\.lock\)/u);
      fs.rmdirSync(path.join(folder, 'update.lock'));
      assert.equal(update(context, target, 'plan').exitCode, 0);
      // A pre-1.0 root variable without its new name is refused, never honored.
      const renamed = update(context, target, 'plan', { FIRSTBRAIN_TRANSACTION_ROOT: null, KILO_BRAIN_TRANSACTION_ROOT: path.join(context.scratch, 'old-root') });
      assert.notEqual(renamed.exitCode, 0);
      assert.equal(renamed.stderr, 'The environment variable KILO_BRAIN_TRANSACTION_ROOT is no longer read; rename KILO_BRAIN_TRANSACTION_ROOT to FIRSTBRAIN_TRANSACTION_ROOT.\n');
      assert.deepEqual(snapshotDifference(baseSnapshot, snapshot(target)), []);
    } finally {
      fs.rmSync(legacyRoot, { recursive: true, force: true });
    }
  });
});
