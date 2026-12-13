// scripts/build-release.mjs: the built release carries every source release byte, a verified
// manifest, the reviewed plugin in the reserved slot, the always-loaded instruction contracts, and no
// PowerShell file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { parseBuildArguments } from '../../scripts/build-release.mjs';
import { getPackageReleaseManifest } from '../../scripts/lib/package-common.mjs';
import { archiveSkip } from './helpers/release-archives.mjs';
import { cleanEnv, copyTree, PACKAGE_VERSION, readJson, removeDirectory, sha256, SOURCE_ROOT, tempDirectory } from './helpers/vault-fixture.mjs';

// The frozen 0.4.2 -> 1.0.0 edge (built and kept, never run by this release) and the edge this release runs.
const PREDECESSOR_VERSION = '0.4.2';
const FROZEN_EDGE = `${PREDECESSOR_VERSION}-to-1.0.0`;
const RELEASE_PREDECESSOR_VERSION = '1.0.0';
const RELEASE_EDGE = `${RELEASE_PREDECESSOR_VERSION}-to-${PACKAGE_VERSION}`;
let scratch;
let release;
let manifest;
let buildOutput;

function build(args, { source = SOURCE_ROOT, cwd = SOURCE_ROOT } = {}) {
  const result = spawnSync(process.execPath, [path.join(source, 'scripts', 'build-release.mjs'), ...args], { cwd, encoding: 'utf8', windowsHide: true, env: cleanEnv() });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}` };
}

function listFiles(root) {
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full); else files.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return files.sort();
}

// A copy of the source inputs a build reads, for cases that must change the source tree.
function sourceCopy(name) {
  const root = path.join(scratch, name);
  for (const item of ['README.md', 'brain.md', 'SETUP.md', 'LICENSE', 'docs', 'migrations', 'data-steps', 'scripts', 'release', 'src/firstbrain.mjs']) {
    copyTree(path.join(SOURCE_ROOT, ...item.split('/')), path.join(root, ...item.split('/')));
  }
  fs.rmSync(path.join(root, 'release', 'manifest.json'), { force: true });
  return root;
}

const readText = (relative) => fs.readFileSync(path.join(release, ...relative.split('/')), 'utf8');

before(() => {
  scratch = tempDirectory('firstbrain-build-tests-');
  buildOutput = build(['--output-directory', path.join(scratch, 'built')]);
  assert.equal(buildOutput.exitCode, 0, `Production release build failed: ${buildOutput.output}`);
  release = path.join(scratch, 'built', `firstbrain-${PACKAGE_VERSION}`);
  manifest = readJson(release, 'release/manifest.json');
});

after(() => {
  removeDirectory(scratch);
});

test('the build prints its summary and writes a manifest the installer accepts', () => {
  const manifestPath = path.join(release, 'release', 'manifest.json');
  assert.equal(buildOutput.stderr, '');
  assert.equal(buildOutput.stdout, [
    'RELEASE BUILD: PASS',
    `Output: ${release}`,
    `Files hashed: ${manifest.files.length}`,
    `Plugin SHA-256: ${sha256(path.join(SOURCE_ROOT, 'src', 'firstbrain.mjs'))}`,
    manifestPath,
    '',
  ].join('\n'));
  assert.deepEqual(Object.keys(manifest), ['schemaVersion', 'package', 'version', 'supportedKiloVersion', 'minimumClaudeCodeVersion', 'requiredModels',
    'generatedUtc', 'hashAlgorithm', 'requiredPlugin', 'finalizeVersion', 'files']);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.package, 'firstbrain');
  assert.equal(manifest.version, PACKAGE_VERSION);
  assert.equal(manifest.minimumClaudeCodeVersion, '2.1.277');
  assert.equal(manifest.supportedKiloVersion, '7.8.1');
  assert.deepEqual(manifest.requiredModels, ['openai/gpt-6-luna', 'openai/gpt-6-sol']);
  assert.match(manifest.generatedUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/u);
  assert.equal(manifest.hashAlgorithm, 'SHA-256');
  assert.equal(manifest.requiredPlugin, 'release/payload/.kilo/plugin/firstbrain.mjs');
  assert.equal(manifest.finalizeVersion, 'release/finalize/.firstbrain-version');
  assert.equal(getPackageReleaseManifest(release).files.length, manifest.files.length);
  const paths = manifest.files.map((entry) => entry.path);
  assert.deepEqual(paths, [...paths].sort(), 'Records are not in ordinal path order.');
  for (const entry of manifest.files) {
    assert.deepEqual(Object.keys(entry), ['path', 'installPath', 'managed', 'role', 'size', 'sha256']);
    const expectedInstall = entry.path.startsWith('release/payload/') ? entry.path.slice('release/payload/'.length) : null;
    assert.equal(entry.installPath, expectedInstall, entry.path);
    const expectedRole = { 'release/payload/.kilo/plugin/firstbrain.mjs': 'plugin', 'release/payload/.kilo/plugin/firstbrain.js': 'plugin-entry', 'release/finalize/.firstbrain-version': 'finalize-version' }[entry.path]
      ?? (expectedInstall === null ? 'package' : 'payload');
    assert.equal(entry.role, expectedRole, entry.path);
    if (expectedInstall === null) assert.equal(entry.managed, false, entry.path);
  }
  for (const node of ['scripts/install.mjs', 'scripts/build-release.mjs', 'scripts/doctor.mjs', 'scripts/update.mjs', 'scripts/local-update.mjs', 'scripts/lib/package-common.mjs', 'scripts/lib/compat.mjs']) {
    assert.ok(paths.includes(node), `The release does not ship ${node}.`);
  }
  assert.deepEqual(paths.filter((item) => /\.ps1$/iu.test(item)), [], 'The release ships a PowerShell file.');
  // The pre-1.0 names are gone from the release layout.
  assert.deepEqual(paths.filter((item) => /kilo-brain|\.beyin-version/u.test(item)), [], 'The release ships a pre-1.0 file name.');
  assert.deepEqual(listFiles(release), [...paths, 'release/manifest.json'].sort(), 'The manifest does not record exactly the built files.');
});

test('built release identity, policy, and always-loaded instruction contracts', () => {
  for (const claudeManaged of ['CLAUDE.md', '.claude/settings.json', '.claude/skills/brain-doctor/SKILL.md', '.brain/runtime/claude/brain-claude.mjs']) {
    const record = manifest.files.filter((entry) => entry.installPath === claudeManaged);
    assert.equal(record.length, 1, `Built manifest is missing ${claudeManaged}.`);
    assert.equal(record[0].managed, true, `${claudeManaged} must be package-managed.`);
  }
  const plugin = manifest.files.filter((entry) => entry.role === 'plugin');
  assert.equal(plugin.length, 1, 'Production manifest must contain exactly one plugin record.');
  assert.equal(plugin[0].sha256, sha256(path.join(SOURCE_ROOT, 'src', 'firstbrain.mjs')), 'Built plugin hash does not match production source.');
  const kiloPolicy = readJson(release, 'release/payload/.kilo/kilo.json');
  assert.equal(kiloPolicy.share, 'disabled');
  assert.equal(kiloPolicy.snapshot, false);
  assert.equal(kiloPolicy.lsp, true);
  assert.equal(kiloPolicy.permission.lsp, 'allow');

  const agents = readText('release/payload/AGENTS.md');
  const agentsLines = agents.split(/\r?\n/u);
  if (agentsLines.at(-1) === '') agentsLines.pop();
  assert.ok(agentsLines.length <= 100, `Built AGENTS.md has ${agentsLines.length} lines; the always-loaded contract must stay at or under 100.`);
  for (const [pattern, label] of [
    ['^# FirstBrain Vault$', 'FirstBrain title'],
    ['Claude Code \\(primary\\) and the experimental Kilo adapter', 'harness roles'],
    ['main agent replies to the user in the reply language set by `language` in `\\.brain/config\\.json`\\s+\\(English when absent; session context names it\\)', 'configurable reply-language rule'],
    ['Subagent prompts and results\\s+are English', 'English subagent language default'],
    ['Never store raw transcripts', 'transcript and credential ban'],
    ['Never store credentials, tokens,\\s+passwords, private keys, or API keys unless `\\.brain/config\\.json` sets\\s+`secrets\\.mode` to `vault`', 'secret storage ban outside vault mode'],
    ['`secrets/<service>\\.md` \\(frontmatter `sensitivity: secret`,\\s+`tags: \\[secret\\]`', 'secrets vault entry format'],
    ['in vault mode a subagent may read `secrets/`', 'vault-mode subagent secrets access'],
    ['which pushes only to the `git\\.backup` remote; no other remote,\\s+cloud sync, Mem0, or persona', 'backup-only remote, push, cloud, Mem0, and persona ban'],
    ['Brain-root commits go only through the installed checkpoint script', 'Brain-root checkpoint scope'],
    ['commit or push there when the user asks or a\\s+`memory/rules\\.md` standing permission covers it', 'independent workspace commit and push rule'],
    ['every force push needs explicit user approval', 'force-push approval rule'],
    ['Never start `/brain-compile` or\\s+`/brain-checkpoint` on your own', 'compile and checkpoint invocation limit'],
    ['`\\.claude/skills/brain-\\*`, `\\.brain/managed`, `\\.brain/runtime`, and `\\.kilo/`', 'package-managed path list'],
    ['firstbrain:generated-continuity', 'generated continuity ownership'],
    ['`firstbrain:summary-entry` blocks', 'summary entry ownership'],
    ['`firstbrain:generated-person` blocks', 'person block ownership'],
    ['`memory/processed-daily\\.json` ledger', 'processed-daily ledger ownership'],
    ['14 or more days is shown as dormant in session context and is never resolved automatically', 'dormant thread rule'],
    ['search them for the topic instead of reading them whole', 'bounded continuity reads'],
    ['git reset --hard', 'parent-owned destructive Git commands'],
    ['publishing, global installs', 'parent-owned publishing and installs'],
    ['State these limits in every delegation prompt', 'delegation prompt limits'],
    ['tier likeliest to give the best result in one attempt', 'quality-first tier routing'],
    ['Split substantial work into independent parts and run them\\s+in parallel', 'parallel-first delegation'],
    ['Run a workflow only for a multi-stage flow fixed in advance', 'bounded workflow orchestration'],
    ['if independent parts are enough, use\\s+subagents', 'subagent default for independent parts'],
    ['After one failed correction, escalate one tier or\\s+take recovery back', 'bounded correction escalation'],
    ['exclusive, disjoint mutable paths', 'exclusive background scope ownership'],
    ['reconcile or discard a stale result', 'stale-result protection'],
  ]) {
    // Case-insensitive, like the original release check.
    assert.match(agents, new RegExp(pattern, 'imu'), `Built AGENTS.md is missing the ${label}.`);
  }
  // The payload is generic: no owner-specific source-sync rule, no fixed reply language, no pre-1.0
  // identity (the source-sync rule lives in the owner's user-owned CLAUDE.local.md).
  assert.doesNotMatch(agents, /Turkish|workspace\/KiloBrain|source[- ]sync|kilo-brain|Kilo Brain|user-data|local-customization|source-related/iu, 'Built AGENTS.md still carries owner-specific or pre-1.0 text.');
  assert.doesNotMatch(agents, /three or more meaningful steps|## Read order|not merely permitted|poll or sleep/iu, 'Built AGENTS.md still contains removed rules.');
  assert.doesNotMatch(agents, /Run workflows only for large work|multi-source research/iu, 'Built AGENTS.md still contains the closed workflow example list.');
  assert.doesNotMatch(agents, /least expensive tier|worth its overhead/iu, 'Built AGENTS.md still contains the cost-first delegation rules.');
  const claude = readText('release/payload/CLAUDE.md');
  assert.match(claude, /Invoke compile or checkpoint only when the user asks/iu);
  assert.match(claude, /ultracode is standing permission, not an order/iu);
  assert.match(claude, /Before starting a workflow, propose it briefly and wait for the user's\s+go-ahead/iu);
  assert.doesNotMatch(claude, /start a workflow without asking/iu);
  assert.doesNotMatch(claude, /when those agents are unavailable|Compile and checkpoint run only when/iu);
  // The template creates no owner-specific output folder (an image folder is ordinary user content).
  assert.equal(manifest.files.some((entry) => /^release\/payload\/generated-images\//u.test(entry.path)), false, 'The built release ships a generated-images folder.');
  assert.doesNotMatch(agents, /generated-images/u, 'Built AGENTS.md still routes generated images.');
  // /brain-remember is generic too: memory routing only, no owner-specific source-sync classification.
  const remember = readText('release/payload/.kilo/command/brain-remember.md');
  const rememberSkill = readText('release/payload/.claude/skills/brain-remember/SKILL.md');
  assert.equal(rememberSkill.replace(/^---[\s\S]*?\n---\n/u, ''), remember.replace(/^---[\s\S]*?\n---\n/u, ''), 'The Claude Code skill and the Kilo command of /brain-remember differ.');
  for (const text of [remember, rememberSkill]) {
    assert.match(text, /following the memory\s+routing in `AGENTS\.md`/u);
    assert.match(text, /Never copy personal or machine-local content into\s+a repository under `workspace\/`/u);
    assert.doesNotMatch(text, /user-data|local-customization|source-related|source-sync|release\/migration|KiloBrain|kilo-brain/iu);
  }
});

test('Built manifest hashes every source release byte and excludes predecessor archives', () => {
  for (const entry of manifest.files) {
    const built = path.join(release, ...entry.path.split('/'));
    assert.equal(sha256(built), entry.sha256, `Built manifest hash mismatch for ${entry.path}`);
    assert.equal(fs.statSync(built).size, entry.size, `Built manifest size mismatch for ${entry.path}`);
    if (entry.role !== 'plugin') {
      const source = path.join(SOURCE_ROOT, ...entry.path.split('/'));
      assert.ok(fs.statSync(source).isFile(), `Source release input is missing for ${entry.path}`);
      assert.equal(sha256(source), sha256(built), `Built byte differs from source for ${entry.path}`);
    }
  }
  assert.ok(!fs.existsSync(path.join(release, 'releases')), 'Built artifact contains immutable predecessor archives.');
  const managedPaths = manifest.files.filter((entry) => entry.managed === true).map((entry) => entry.installPath).sort();
  // The edge this release runs: replace + add is exactly the shipped managed set.
  const current = readJson(release, `migrations/${RELEASE_EDGE}/migration.json`);
  assert.deepEqual(managedPaths, [...current.replaceManagedPaths, ...current.addManagedPaths].map(String).sort(), 'Migration replace+add allow-lists do not exactly match target managed paths.');
  for (const removed of current.removeManagedPaths) assert.ok(!managedPaths.includes(removed), `Removed path is still shipped: ${removed}`);
  // Managed paths 1.1.0 ships that 1.0.0 did not are declared create-only; nothing is removed.
  assert.deepEqual(current.addManagedPaths.map(String).sort(), [
    '.brain/runtime/claude/keepwarm.mjs', '.brain/runtime/claude/token-report.mjs', '.brain/runtime/claude/usage.mjs', '.claude/skills/brain-keepwarm/SKILL.md',
  ], `The ${RELEASE_EDGE} edge must add exactly the reviewed managed paths.`);
  assert.equal(current.replaceManagedPaths.length, 49, `The ${RELEASE_EDGE} edge must replace exactly the 49 managed paths of 1.0.0.`);
  assert.deepEqual(current.removeManagedPaths, []);
  assert.equal(managedPaths.length, 53);

  // The frozen 0.4.2 -> 1.0.0 edge is shipped unchanged; its target set (replace + add) is exactly the
  // 1.0.0 managed set, the predecessor set of the edge this release runs.
  const migration = readJson(release, `migrations/${FROZEN_EDGE}/migration.json`);
  const reviewedPaths = migration.replaceManagedPaths.map(String).sort();
  const addedPaths = migration.addManagedPaths.map(String).sort();
  const removedPaths = migration.removeManagedPaths.map(String).sort();
  assert.deepEqual([...reviewedPaths, ...addedPaths].sort(), [...current.replaceManagedPaths, ...current.removeManagedPaths].map(String).sort(), 'The frozen edge target set is not the predecessor set of the release edge.');
  for (const removed of removedPaths) assert.ok(!managedPaths.includes(removed), `Removed path is still shipped: ${removed}`);
  // Managed paths 1.0.0 ships that 0.4.2 did not are declared create-only.
  assert.deepEqual(addedPaths, [
    '.brain/managed/scripts/brain-checkpoint.mjs', '.brain/managed/scripts/brain-doctor.mjs', '.brain/runtime/doctor/brain-common.mjs',
    '.brain/runtime/doctor/brain-doctor-core.mjs', '.brain/runtime/doctor/compat.mjs', '.brain/runtime/doctor/dev-overlay.mjs',
    '.brain/runtime/doctor/safety.mjs', '.brain/runtime/doctor/table.mjs', '.brain/runtime/knowledge-review.mjs', '.brain/runtime/lib/identity.mjs',
    '.brain/runtime/thread-review.mjs', '.kilo/plugin/firstbrain.js', '.kilo/plugin/firstbrain.mjs',
  ].sort(), `The ${FROZEN_EDGE} edge must add exactly the reviewed managed paths.`);
  assert.equal(reviewedPaths.length, 36, `The ${FROZEN_EDGE} edge must replace exactly the 36 kept predecessor managed paths.`);
  assert.equal(reviewedPaths.length + addedPaths.length, 49);
  assert.deepEqual(removedPaths, ['.brain/managed/scripts/brain-checkpoint.ps1', '.brain/managed/scripts/brain-doctor.ps1', '.brain/runtime/powershell/Brain.Common.ps1', '.brain/runtime/powershell/Brain.Doctor.ps1', '.kilo/plugin/kilo-brain.js', '.kilo/plugin/kilo-brain.mjs']);
});

test(`The ${FROZEN_EDGE} allow-lists match the managed paths of the immutable ${PREDECESSOR_VERSION} archive`, { skip: archiveSkip(PREDECESSOR_VERSION) }, () => {
  const migration = readJson(release, `migrations/${FROZEN_EDGE}/migration.json`);
  const predecessor = readJson(SOURCE_ROOT, `releases/${PREDECESSOR_VERSION}/release/manifest.json`);
  const predecessorPaths = predecessor.files.filter((entry) => entry.managed === true).map((entry) => entry.installPath).sort();
  const reviewedPaths = migration.replaceManagedPaths.map(String).sort();
  const addedPaths = migration.addManagedPaths.map(String).sort();
  const removedPaths = migration.removeManagedPaths.map(String).sort();
  assert.deepEqual(predecessorPaths, [...reviewedPaths, ...removedPaths].sort(), 'Migration replace+remove allow-lists do not exactly match immutable predecessor managed paths.');
  for (const added of addedPaths) assert.ok(!predecessorPaths.includes(added), `Added path already existed in the predecessor: ${added}`);
});

test('command-line arguments', () => {
  assert.deepEqual(parseBuildArguments(['--output-directory', 'out']), { outputDirectory: 'out', pluginPath: '', force: false });
  assert.deepEqual(parseBuildArguments(['--Output-Directory=out', '--plugin-path', 'p.mjs', '--FORCE']), { outputDirectory: 'out', pluginPath: 'p.mjs', force: true });
  assert.throws(() => parseBuildArguments([]), /^Error: Missing required argument --output-directory\./u);
  assert.throws(() => parseBuildArguments(['-OutputDirectory', 'out']), /^Error: Unknown argument: -OutputDirectory$/u);
  assert.throws(() => parseBuildArguments(['--output-directory']), /^Error: Missing a value for --output-directory\.$/u);
  assert.throws(() => parseBuildArguments(['--output-directory', 'out', '--force=yes']), /^Error: Unknown argument: --force=yes$/u);
  const result = build(['--output-dir', 'x']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, 'Unknown argument: --output-dir\n');
  if (process.platform === 'win32') {
    // A differently cased path to the script still runs it (it must never exit 0 without working).
    const spelled = spawnSync(process.execPath, [path.join(SOURCE_ROOT, 'SCRIPTS', 'build-release.mjs'), '--output-dir', 'x'], { cwd: SOURCE_ROOT, encoding: 'utf8', windowsHide: true, env: cleanEnv() });
    assert.equal(spelled.status, 1);
    assert.equal(spelled.stderr, 'Unknown argument: --output-dir\n');
  }
});

// Node resolves the main module to its real path; the build must still see a link on the way to the
// checkout and refuse it.
test('a source checkout reached through a junction or symbolic link is refused', () => {
  const source = sourceCopy('linked-source-real');
  const link = path.join(scratch, 'linked-source');
  fs.symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const out = path.join(scratch, 'linked-out');
    const result = build(['--output-directory', out], { source: link, cwd: scratch });
    assert.equal(result.exitCode, 1, `A linked source was accepted: ${result.output}`);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ${link}\n`);
    assert.ok(!fs.existsSync(out), 'The refused build created its output directory.');
    assert.equal(build(['--output-directory', out], { source, cwd: scratch }).exitCode, 0);
  } finally {
    fs.rmSync(link, { force: true, recursive: false });
  }
});

test('a Node.js older than 20.11 is refused with exit 1 before any work', () => {
  const preload = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.10.0' } });")}`;
  const out = path.join(scratch, 'old-node-out');
  for (const args of [['--output-directory', out], ['--bogus']]) {
    const result = spawnSync(process.execPath, ['--import', preload, path.join(SOURCE_ROOT, 'scripts', 'build-release.mjs'), ...args], { cwd: scratch, encoding: 'utf8', windowsHide: true, env: cleanEnv() });
    assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Node.js 20.11 or later is required.\n');
  }
  assert.ok(!fs.existsSync(out), 'The refused build created its output directory.');
  const oldNode = process.env.FIRSTBRAIN_TEST_OLD_NODE;
  if (oldNode) {
    const result = spawnSync(oldNode, [path.join(SOURCE_ROOT, 'scripts', 'build-release.mjs'), '--output-directory', out], { cwd: scratch, encoding: 'utf8', windowsHide: true, env: cleanEnv() });
    assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.equal(result.stderr, 'Node.js 20.11 or later is required.\n');
    assert.ok(!fs.existsSync(out));
  }
});

test('an existing output is replaced only with --force', () => {
  const parent = path.join(scratch, 'force');
  assert.equal(build(['--output-directory', parent]).exitCode, 0);
  const output = path.join(parent, `firstbrain-${PACKAGE_VERSION}`);
  fs.writeFileSync(path.join(output, 'stray.txt'), 'left over\n');
  const refused = build(['--output-directory', parent]);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.stderr, `Release output already exists: ${output}\n`);
  assert.ok(fs.existsSync(path.join(output, 'stray.txt')));
  const forced = build(['--output-directory', parent, '--force']);
  assert.equal(forced.exitCode, 0, forced.output);
  assert.ok(!fs.existsSync(path.join(output, 'stray.txt')), 'A forced build kept a stale output file.');
  // A relative output directory resolves against the current directory.
  const relative = build(['--output-directory', 'relative-out'], { cwd: scratch });
  assert.equal(relative.exitCode, 0, relative.output);
  assert.ok(fs.statSync(path.join(scratch, 'relative-out', `firstbrain-${PACKAGE_VERSION}`, 'release', 'manifest.json')).isFile());
});

test('the plugin must be an external, non-empty .mjs file', () => {
  const out = path.join(scratch, 'plugin-out');
  const missing = path.join(scratch, 'absent.mjs');
  assert.equal(build(['--output-directory', out, '--plugin-path', missing]).stderr, `Plugin file does not exist: ${missing}\n`);
  const javascript = path.join(scratch, 'plugin.js');
  fs.writeFileSync(javascript, 'export default {};\n');
  assert.equal(build(['--output-directory', out, '--plugin-path', javascript]).stderr, 'PluginPath must identify a .mjs file.\n');
  const empty = path.join(scratch, 'empty.mjs');
  fs.writeFileSync(empty, '');
  assert.equal(build(['--output-directory', out, '--plugin-path', empty]).stderr, 'Plugin file is empty.\n');
  assert.ok(!fs.existsSync(out), 'A refused plugin created the output directory.');
  // The extension comparison is case-insensitive.
  const custom = path.join(scratch, 'Reviewed.MJS');
  fs.writeFileSync(custom, 'export default async () => ({});\n');
  const accepted = build(['--output-directory', out, '--plugin-path', 'Reviewed.MJS'], { cwd: scratch });
  assert.equal(accepted.exitCode, 0, accepted.output);
  const built = readJson(path.join(out, `firstbrain-${PACKAGE_VERSION}`), 'release/manifest.json');
  assert.equal(built.files.find((entry) => entry.role === 'plugin').sha256, sha256(custom));
  assert.match(accepted.stdout, new RegExp(`\\nPlugin SHA-256: ${sha256(custom)}\\n`, 'u'));
});

test('the reserved plugin slot and stray payload files are refused', () => {
  const source = sourceCopy('source-reserved');
  const reserved = path.join(source, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs');
  fs.copyFileSync(path.join(source, 'src', 'firstbrain.mjs'), reserved);
  const slot = build(['--output-directory', path.join(scratch, 'reserved-out'), '--plugin-path', reserved], { source });
  assert.equal(slot.exitCode, 1);
  assert.equal(slot.stderr, 'Plugin must be supplied externally, not taken from the reserved source payload slot.\n');
  fs.rmSync(reserved);

  for (const name of ['.env', '.env.local', 'debug.LOG', 'id.pem', 'Thumbs.db', 'desktop.ini', '.DS_Store', 'notes.md.orig']) {
    const stray = path.join(source, 'release', 'payload', 'memory', name);
    fs.writeFileSync(stray, 'stray\n');
    const result = build(['--output-directory', path.join(scratch, 'stray-out'), '--force'], { source });
    assert.equal(result.exitCode, 1, `${name} was shipped.`);
    assert.equal(result.stderr, `Release payload contains a credential-like, log, or temporary file: ${path.join('release', 'payload', 'memory', name)}\n`);
    fs.rmSync(stray);
  }
  for (const name of ['.envrc', 'environment.md']) {
    const allowed = path.join(source, 'release', 'payload', 'memory', name);
    fs.writeFileSync(allowed, 'allowed\n');
  }
  const clean = build(['--output-directory', path.join(scratch, 'stray-out'), '--force'], { source });
  assert.equal(clean.exitCode, 0, clean.output);

  // A stale release/manifest.json in the source is replaced, never shipped as an input.
  fs.writeFileSync(path.join(source, 'release', 'manifest.json'), '{"stale":true}\n');
  const stale = build(['--output-directory', path.join(scratch, 'stale-out')], { source });
  assert.equal(stale.exitCode, 0, stale.output);
  assert.equal(readJson(path.join(scratch, 'stale-out', `firstbrain-${PACKAGE_VERSION}`), 'release/manifest.json').package, 'firstbrain');
  fs.rmSync(path.join(source, 'release', 'manifest.json'));

  fs.writeFileSync(path.join(source, 'release', 'finalize', '.firstbrain-version'), '0.4.1\n');
  const version = build(['--output-directory', path.join(scratch, 'version-out')], { source });
  assert.equal(version.stderr, 'Finalize version input does not match package version.\n');
  fs.writeFileSync(path.join(source, 'release', 'finalize', '.firstbrain-version'), `${PACKAGE_VERSION}\n`);

  fs.writeFileSync(path.join(source, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.js'), '');
  const entry = build(['--output-directory', path.join(scratch, 'entry-out')], { source });
  assert.equal(entry.stderr, 'Kilo 7.8.1 plugin entry module is missing or empty.\n');

  fs.rmSync(path.join(source, 'LICENSE'));
  const missing = build(['--output-directory', path.join(scratch, 'license-out')], { source });
  assert.equal(missing.stderr, `Cannot find path '${path.join(source, 'LICENSE')}' because it does not exist.\n`);
});
