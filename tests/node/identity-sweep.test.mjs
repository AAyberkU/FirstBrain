// The identity sweep: the pre-1.0 identity (the legacy package id, display name, environment prefix,
// and version-marker file) may appear in the shipped source tree (releases/ excluded) and in a freshly
// built release only where tests/node/fixtures/identity-allowlist.json lists it with its exact count
// and a reason: legacy-read compatibility code and machine-readable contracts, the files of the one
// 0.4.2 -> 1.0.0 migration edge, the two byte-frozen data-step specs, and tests.
// Documentation and other prose may never mention it: an allowlist entry for prose fails, the edge's
// MIGRATION.md may hold it only inside code spans or code blocks, schema descriptions must not name
// it. Kilo harness names (.kilo/, kilo.json,
// KILO_PURE, brain-* commands) do not match. Any new hit, a changed count, or an allowlist entry that
// matches nothing fails, so every new mention is reviewed. (The upgraded vault is checked by
// tests/node/upgrade-firstbrain.test.mjs, which requires zero legacy marker lines after the upgrade.)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { getPackageSourceTreeFiles } from '../../scripts/lib/package-fast.mjs';
import { cleanEnv, PACKAGE_VERSION, removeDirectory, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

const ALLOWLIST_PATH = 'tests/node/fixtures/identity-allowlist.json';
const allowlist = JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT, ...ALLOWLIST_PATH.split('/')), 'utf8'));
const PATTERN = new RegExp(allowlist.pattern, 'iu');
const PATTERN_GLOBAL = new RegExp(allowlist.pattern, 'giu');
const CATEGORIES = ['compatibility', 'migration-edge', 'frozen', 'test'];
const EDGE = 'migrations/0.4.2-to-1.0.0/';
const EDGE_DOCUMENT = `${EDGE}MIGRATION.md`;
// The two data-step specs written before 1.0.0: installed overlay ledgers record their SHA-256.
const FROZEN_STEPS = Object.freeze({
  'data-steps/2026-10-25-knowledge-duplicate-sections/step.json': 'c56af6248f693af7bc6b9c76cef1a17a89b68bbad27b6a0dc1a6203d4e193868',
  'data-steps/2026-10-25-recent-sessions/step.json': '20656beb2439f291b9788280d81b111fb9de9ede8dda6952bcb0cb6206cef5e8',
});
// Machine-readable files: code and JSON contracts. Everything else (Markdown, text, YAML, files
// without an extension such as LICENSE) is prose.
const CODE_FILE = /\.(?:mjs|js|json)$/u;

let scratch;
let release;

before(() => {
  scratch = tempDirectory('firstbrain-identity-sweep-');
  const built = spawnSync(process.execPath, [path.join(SOURCE_ROOT, 'scripts', 'build-release.mjs'), '--output-directory', path.join(scratch, 'built')], {
    cwd: SOURCE_ROOT, encoding: 'utf8', windowsHide: true, env: cleanEnv(), maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(built.status, 0, `Release build failed: ${built.stdout}${built.stderr}`);
  release = path.join(scratch, 'built', `firstbrain-${PACKAGE_VERSION}`);
});

after(() => removeDirectory(scratch));

const byPath = new Map(allowlist.entries.map((entry) => [entry.path, entry]));

function walk(root, directory = root) {
  const files = [];
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, item.name);
    if (item.isDirectory()) files.push(...walk(root, full));
    else if (item.isFile()) files.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return files;
}

function sourceFiles() {
  return getPackageSourceTreeFiles(SOURCE_ROOT).map((item) => (typeof item === 'string' ? item : item.path ?? item.relative));
}

function readLines(root, relative) {
  return fs.readFileSync(path.join(root, ...relative.split('/')), 'utf8').split(/\r?\n/u);
}

/** Hits of one tree: path -> { lines, pathName, sample }. */
function scan(root, files) {
  const hits = new Map();
  for (const relative of files) {
    if (relative === ALLOWLIST_PATH) continue;
    const matching = readLines(root, relative).filter((line) => PATTERN.test(line));
    const pathName = PATTERN.test(relative);
    if (matching.length > 0 || pathName) hits.set(relative, { lines: matching.length, pathName, sample: matching[0] ?? relative });
  }
  return hits;
}

/** Every hit must be listed with its exact count; returns the entries that matched. */
function assertAllowed(label, hits) {
  const used = new Set();
  const problems = [];
  for (const [relative, hit] of hits) {
    const entry = byPath.get(relative);
    if (!entry) {
      problems.push(`${label}: ${relative} mentions the pre-1.0 identity and has no allowlist entry (first: ${JSON.stringify(hit.sample.trim().slice(0, 160))})`);
      continue;
    }
    used.add(entry);
    if (hit.lines !== entry.lines) problems.push(`${label}: ${relative} has ${hit.lines} matching lines; the allowlist records ${entry.lines} (review the change and update the entry)`);
    if (hit.pathName && entry.pathName !== true) problems.push(`${label}: the file name ${relative} matches and its entry does not allow that`);
  }
  assert.deepEqual(problems, []);
  return used;
}

/** Every string value of a parsed JSON document stored under a "description" key. */
function descriptions(value, found = []) {
  if (Array.isArray(value)) for (const item of value) descriptions(item, found);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'description' && typeof item === 'string') found.push(item);
      else descriptions(item, found);
    }
  }
  return found;
}

test('the allowlist is well-formed: exact per-file counts, a category, a specific reason, and no glob', () => {
  assert.equal(allowlist.pattern, 'kilo[- _]?brain|KILO_BRAIN|beyin');
  const paths = new Set();
  for (const entry of allowlist.entries) {
    assert.ok(typeof entry.path === 'string' && entry.path.length > 0 && !/[*?]/u.test(entry.path), `${entry.path}: one exact path, no glob`);
    assert.ok(!paths.has(entry.path), `duplicate entry ${entry.path}`);
    paths.add(entry.path);
    assert.ok(CATEGORIES.includes(entry.category), `${entry.path}: category ${entry.category}`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.length >= 40, `${entry.path}: a specific reason`);
    assert.ok(Number.isInteger(entry.lines) && entry.lines >= 0, `${entry.path}: an exact line count`);
    assert.equal(entry.maxLinesPerFile, undefined, `${entry.path}: no per-file maximum, only exact counts`);
  }
});

test('the allowlist lists only code, the one migration edge, the frozen specs, and tests; never prose', () => {
  for (const entry of allowlist.entries) {
    const { path: relative, category } = entry;
    // Payload instructions, skills, commands, templates, and seeds carry no pre-1.0 identity at all.
    assert.ok(!/^release\/payload\/(?:AGENTS\.md|CLAUDE\.md|\.claude\/|\.kilo\/command\/|\.kilo\/skill\/|templates\/|memory\/|people\/|\.gitignore)/u.test(relative), `${relative} must not mention the pre-1.0 identity`);
    if (category === 'test') assert.ok(relative.startsWith('tests/'), `${relative}: the test category is only for tests/`);
    else assert.ok(!relative.startsWith('tests/') || relative === 'tests/run-all.mjs', `${relative}: a test file must use the test category`);
    if (category === 'frozen') assert.ok(Object.hasOwn(FROZEN_STEPS, relative), `${relative}: only the two pre-1.0 step specs are frozen`);
    if (category === 'migration-edge') assert.ok(relative.startsWith(EDGE), `${relative}: the migration-edge category is only for ${EDGE}`);
    if (category === 'compatibility') assert.ok(CODE_FILE.test(relative) && !relative.startsWith('docs/'), `${relative}: compatibility entries are code or machine-readable contracts`);
    // No prose anywhere, except the edge's own specification (code spans only, see below).
    const prose = !CODE_FILE.test(relative) && !relative.startsWith('tests/fixtures/');
    if (prose) assert.ok(relative === EDGE_DOCUMENT, `${relative} is documentation or other prose and may not mention the pre-1.0 identity`);
  }
  assert.deepEqual(allowlist.entries.filter((entry) => entry.category === 'frozen').map((entry) => entry.path).sort(), Object.keys(FROZEN_STEPS).sort());
});

test('the two frozen data-step specs are byte-identical to the bytes installed vaults recorded', () => {
  for (const [relative, sha] of Object.entries(FROZEN_STEPS)) {
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(SOURCE_ROOT, ...relative.split('/')))).digest('hex'), sha, `${relative} changed; add a new step id instead`);
  }
});

test('the edge document names the pre-1.0 identity only inside code, schemas only in literals', () => {
  let fenced = false;
  const outside = [];
  for (const [index, line] of readLines(SOURCE_ROOT, EDGE_DOCUMENT).entries()) {
    if (/^\s*```/u.test(line)) { fenced = !fenced; continue; }
    if (!fenced && PATTERN.test(line.replace(/`[^`]*`/gu, ''))) outside.push(`${index + 1}: ${line}`);
  }
  assert.deepEqual(outside, [], `${EDGE_DOCUMENT} names the pre-1.0 identity outside code spans and code blocks`);
  for (const relative of sourceFiles().filter((item) => /\.schema\.json$/u.test(item))) {
    const text = JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT, ...relative.split('/')), 'utf8'));
    assert.deepEqual(descriptions(text).filter((item) => PATTERN.test(item)), [], `${relative}: a schema description names the pre-1.0 identity`);
  }
});

test('the shipped source tree mentions the pre-1.0 identity only where the allowlist says', () => {
  const files = sourceFiles();
  assert.ok(files.length > 100 && files.every((relative) => !relative.startsWith('releases/')));
  const sourceUsed = assertAllowed('source', scan(SOURCE_ROOT, files));
  const releaseUsed = assertAllowed('release', scan(release, walk(release)));
  for (const entry of allowlist.entries) {
    assert.ok(sourceUsed.has(entry) || releaseUsed.has(entry), `The allowlist entry ${entry.path} matches nothing; remove it.`);
    if (entry.releaseOnly) assert.ok(!sourceUsed.has(entry) && releaseUsed.has(entry), `${entry.path} is release-only`);
  }
});

test('the built release ships no pre-1.0 file name and no pre-1.0 identity in its payload instructions', () => {
  const files = walk(release);
  assert.deepEqual(files.filter((relative) => PATTERN.test(relative)), []);
  for (const relative of files.filter((item) => /^release\/payload\/(?:AGENTS\.md|CLAUDE\.md|\.claude\/|\.kilo\/(?:command|skill)\/|templates\/|memory\/|people\/|\.gitignore$|\.brain\/config\.json$)/u.test(item))) {
    assert.doesNotMatch(fs.readFileSync(path.join(release, ...relative.split('/')), 'utf8'), PATTERN, relative);
  }
  // No prose file of the release (documentation, payload READMEs, skills) mentions it either, except
  // the edge's specification, which the previous test restricts.
  for (const relative of files.filter((item) => !CODE_FILE.test(item) && item !== EDGE_DOCUMENT)) {
    assert.doesNotMatch(fs.readFileSync(path.join(release, ...relative.split('/')), 'utf8'), PATTERN, relative);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(release, 'release', 'manifest.json'), 'utf8'));
  assert.equal(manifest.package, 'firstbrain');
  assert.doesNotMatch(JSON.stringify(manifest), PATTERN);
});
