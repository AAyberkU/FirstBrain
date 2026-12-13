// Unit tests for scripts/lib/package-common.mjs. They run on every operating system against a small
// release built here from release/ and src/firstbrain.mjs the way build-release.mjs lays it out. The
// hybrid workspace boundary helper of the installed vault is a stub module, so these tests do not
// depend on the vault-side code.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { isValidBackupConfig } from '../../release/payload/.brain/runtime/lib/validate.mjs';
import { psParseJson, sha256File, sha256Text, toLowerInvariant } from '../../scripts/lib/compat.mjs';
import * as common from '../../scripts/lib/package-common.mjs';

const sourceRoot = path.resolve(import.meta.dirname, '..', '..');
const temporaryRoots = [];
const isWindows = process.platform === 'win32';

const BOUNDARY_STUB = [
  'export async function assertBrainHybridWorkspaceBoundary(root) {',
  '  globalThis.__firstBrainBoundaryCalls = [...(globalThis.__firstBrainBoundaryCalls ?? []), root];',
  '  if (globalThis.__firstBrainBoundaryFailure) throw new Error(globalThis.__firstBrainBoundaryFailure);',
  '}',
  '',
].join('\n');

function temporaryDirectory(prefix = 'kb-common-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporaryRoots.push(root);
  return root;
}

/** Recursive copy built on readdir/copyFile (fs.cpSync garbles non-ASCII names on Windows in Node 24). */
function copyTree(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to); else fs.copyFileSync(from, to);
  }
}

/** The 8.3 form of an existing path, or null when the volume does not generate short names. */
function shortPathOf(target) {
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"for %I in ("${target}") do @echo %~sI"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
  const text = result.status === 0 ? result.stdout.trim() : '';
  return text.includes('~') && fs.existsSync(text) ? text : null;
}

function errorMessage(callback) {
  try { callback(); } catch (error) { return error.message; }
  return null;
}

async function rejectionMessage(callback) {
  try { await callback(); } catch (error) { return error.message; }
  return null;
}

function withEnvironment(values, callback) {
  const prior = {};
  for (const [name, value] of Object.entries(values)) {
    prior[name] = process.env[name];
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
  const restore = () => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  };
  let result;
  try { result = callback(); } catch (error) { restore(); throw error; }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

function listFiles(root) {
  const result = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full); else result.push(path.relative(root, full).replaceAll('\\', '/'));
    }
  };
  walk(root);
  return result.sort();
}

/** A release laid out like build-release.mjs output (only the files the installer reads). */
function buildRelease(parent) {
  const output = path.join(parent, `firstbrain-${common.PACKAGE_VERSION}`);
  fs.mkdirSync(output, { recursive: true });
  fs.copyFileSync(path.join(sourceRoot, 'README.md'), path.join(output, 'README.md'));
  copyTree(path.join(sourceRoot, 'release'), path.join(output, 'release'));
  fs.rmSync(path.join(output, 'release', 'manifest.json'), { force: true });
  fs.copyFileSync(path.join(sourceRoot, 'src', 'firstbrain.mjs'), path.join(output, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs'));
  const helper = path.join(output, 'release', 'payload', ...common.HYBRID_BOUNDARY_HELPER_RELATIVE_PATH.split('/'));
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, BOUNDARY_STUB);
  writeManifest(output);
  return output;
}

function writeManifest(output) {
  const records = listFiles(output).filter((relative) => relative !== 'release/manifest.json').map((relative) => {
    const installPath = relative.startsWith('release/payload/') ? relative.slice('release/payload/'.length) : null;
    let role = installPath === null ? 'package' : 'payload';
    if (relative === common.REQUIRED_PLUGIN_RELATIVE_PATH) role = 'plugin';
    if (relative === common.REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH) role = 'plugin-entry';
    if (relative === common.FINALIZE_VERSION_RELATIVE_PATH) role = 'finalize-version';
    const full = path.join(output, ...relative.split('/'));
    return {
      path: relative,
      installPath,
      managed: installPath === null ? false : common.testPackageManagedInstallPath(installPath),
      role,
      size: fs.statSync(full).size,
      sha256: sha256File(full),
    };
  });
  const manifest = {
    schemaVersion: 1,
    package: common.PACKAGE_NAME,
    version: common.PACKAGE_VERSION,
    supportedKiloVersion: common.SUPPORTED_KILO_VERSION,
    minimumClaudeCodeVersion: common.MINIMUM_CLAUDE_CODE_VERSION,
    requiredModels: [...common.REQUIRED_KILO_MODELS],
    generatedUtc: new Date().toISOString(),
    hashAlgorithm: 'SHA-256',
    requiredPlugin: common.REQUIRED_PLUGIN_RELATIVE_PATH,
    finalizeVersion: common.FINALIZE_VERSION_RELATIVE_PATH,
    files: records,
  };
  fs.writeFileSync(path.join(output, 'release', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function copyRelease(release) {
  const copy = path.join(temporaryDirectory('kb-release-copy-'), path.basename(release));
  copyTree(release, copy);
  return copy;
}

function editManifest(release, edit) {
  const manifestPath = path.join(release, 'release', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  edit(manifest);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeKiloMock(directory, { version = '7.8.1', models = ['openai/gpt-6-luna', 'openai/gpt-6-sol'], configExit = 0, name = 'kilo-mock.mjs' } = {}) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, [
    'const args = process.argv.slice(2);',
    `if (args[0] === '--version') { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0); }`,
    `if (args[0] === 'models') { process.stdout.write(${JSON.stringify(`${models.join('\n')}\n`)}); process.exit(0); }`,
    `if (args[0] === 'config' && args[1] === 'check') { if (!process.env.KILO_CONFIG) process.exit(9); process.exit(${configExit}); }`,
    'process.exit(1);',
    '',
  ].join('\n'));
  return file;
}

function writeClaudeMock(directory, versionLine = '2.1.285 (Claude Code)', exitCode = 0) {
  const file = path.join(directory, `claude-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(`${versionLine}\n`)}); process.exit(${exitCode});\n`);
  return file;
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let release;
let externalRoot;

test.before(() => {
  release = buildRelease(temporaryDirectory('kb-release-'));
  externalRoot = temporaryDirectory('kb-external-');
  process.env.FIRSTBRAIN_TRANSACTION_ROOT = path.join(externalRoot, 'transactions');
  process.env.FIRSTBRAIN_BACKUP_ROOT = path.join(externalRoot, 'backups');
  delete process.env.FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES;
});

test.after(() => {
  delete process.env.FIRSTBRAIN_TRANSACTION_ROOT;
  delete process.env.FIRSTBRAIN_BACKUP_ROOT;
  for (const root of temporaryRoots) fs.rmSync(root, { recursive: true, force: true });
});

test('package constants', () => {
  assert.equal(common.PACKAGE_NAME, 'firstbrain');
  assert.equal(common.PACKAGE_VERSION, fs.readFileSync(path.join(sourceRoot, 'release', 'finalize', '.firstbrain-version'), 'utf8').trim());
  assert.equal(common.SUPPORTED_KILO_VERSION, '7.8.1');
  assert.equal(common.MINIMUM_CLAUDE_CODE_VERSION, '2.1.277');
  assert.deepEqual([...common.REQUIRED_KILO_MODELS], ['openai/gpt-6-luna', 'openai/gpt-6-sol']);
  const template = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'release', 'manifest.template.json'), 'utf8'));
  assert.equal(template.version, common.PACKAGE_VERSION);
  assert.equal(template.requiredPlugin, common.REQUIRED_PLUGIN_RELATIVE_PATH);
  assert.equal(template.finalizeVersion, common.FINALIZE_VERSION_RELATIVE_PATH);
  assert.equal(common.REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH, 'release/payload/.kilo/plugin/firstbrain.js');
  assert.equal(common.WORKSPACE_IGNORE_BEGIN, '# firstbrain:workspace-independent:start');
  assert.equal(common.WORKSPACE_IGNORE_END, '# firstbrain:workspace-independent:end');
  for (const model of ['opus', 'sonnet[1m]', 'claude-opus-4-1', 'fable']) assert.ok(common.CLAUDE_MODEL_PATTERN.test(model), model);
  for (const model of ['Opus', 'gpt-5', 'claude-', 'opus\n', 'sonnet[1M]']) assert.ok(!common.CLAUDE_MODEL_PATTERN.test(model), model);
  assert.doesNotThrow(() => common.assertPackageNodeVersion());
});

test('relative paths are resolved inside the root only', () => {
  const root = temporaryDirectory();
  assert.equal(common.resolvePackageRelativePath(root, 'a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.equal(common.resolvePackageRelativePath(root, 'a\\.\\b'), path.join(root, 'a', 'b'));
  for (const unsafe of ['..', 'a/../b', 'a\\..', '/abs', '\\abs', 'C:x', 'a:b', ' ']) {
    assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, unsafe)), `Unsafe relative path: ${unsafe}`, JSON.stringify(unsafe));
  }
  assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, '')), "Cannot bind argument to parameter 'RelativePath' because it is an empty string.");
  assert.equal(common.resolvePackageRelativePath(root, '...x'), path.join(root, '...x'));
  if (isWindows) {
    // .NET Framework path APIs as Windows PowerShell 5.1 calls them (probed).
    assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, '..\n')), 'Exception calling "IsPathRooted" with "1" argument(s): "Illegal characters in path."');
    assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, 'a|b')), 'Exception calling "IsPathRooted" with "1" argument(s): "Illegal characters in path."');
    assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, 'a*b')), 'Exception calling "GetFullPath" with "1" argument(s): "Illegal characters in path."');
    assert.equal(common.resolvePackageRelativePath(root, 'a./b. .'), path.join(root, 'a', 'b'));
    assert.equal(common.resolvePackageRelativePath(root, '...'), root);
    assert.match(errorMessage(() => common.getPackageCanonicalPath(`C:\\${'a'.repeat(256)}`)), /^Exception calling "GetFullPath" with "1" argument\(s\): "The specified path, file name, or both are too long\./u);
    assert.equal(common.getPackageCanonicalPath(`C:\\${'a'.repeat(255)}`).length, 258);
    assert.equal(errorMessage(() => common.getPackageCanonicalPath('C:\\a:b')), 'Exception calling "GetFullPath" with "1" argument(s): "The given path\'s format is not supported."');
    assert.equal(errorMessage(() => common.getPackageCanonicalPath(' ')), 'Exception calling "GetFullPath" with "1" argument(s): "The path is not of a legal form."');
  } else {
    assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, '..\n')), 'Unsafe relative path: ..\n');
  }
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(root, 'link'), isWindows ? 'junction' : 'dir');
  assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, 'link/x')), `Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ${path.join(root, 'link')}`);
  assert.equal(common.testPackagePathInside(root, path.join(root, 'a')), true);
  assert.equal(common.testPackagePathInside(path.join(root, 'a'), root), false);
  assert.equal(common.getPackageCanonicalPath(`${root}${path.sep}`), root);
});

test('installation targets must be separate, non-root, and outside the package', () => {
  const root = temporaryDirectory();
  const packageRoot = path.join(root, 'package');
  const target = path.join(root, 'target');
  assert.doesNotThrow(() => common.assertPackageTarget(packageRoot, target));
  assert.equal(errorMessage(() => common.assertPackageTarget(packageRoot, packageRoot)), 'Package and target paths must be different.');
  assert.equal(errorMessage(() => common.assertPackageTarget(path.join(target, 'p'), target)), `The package is inside the target. Move the built release outside the target: ${path.join(target, 'p')}`);
  assert.equal(errorMessage(() => common.assertPackageTarget(packageRoot, path.join(packageRoot, 't'))), `The target is inside the package. Use an external empty target: ${path.join(packageRoot, 't')}`);
  const driveRoot = path.parse(root).root;
  assert.equal(errorMessage(() => common.assertPackageTarget(packageRoot, driveRoot)), `A drive root cannot be the installation target: ${driveRoot}`);
});

test('workspace ignore entries and the legacy .gitignore migration', () => {
  assert.equal(common.convertToPackageWorkspaceIgnoreEntry('a b[c]?!*#x'), '/workspace/a\\ b\\[c\\]\\?\\!\\*\\#x/');
  assert.equal(common.convertToPackageWorkspaceIgnoreEntry('\u00e7\u0131\u0130'), '/workspace/\u00e7\u0131\u0130/');
  for (const unsafe of [' ', 'a/b', 'a\\b', 'a\tb']) assert.equal(errorMessage(() => common.convertToPackageWorkspaceIgnoreEntry(unsafe)), `Unsafe workspace child name: ${unsafe}`);
  assert.equal(errorMessage(() => common.convertToPackageWorkspaceIgnoreEntry('')), "Cannot bind argument to parameter 'Name' because it is an empty string.");

  const root = temporaryDirectory();
  fs.mkdirSync(path.join(root, 'workspace', 'repo b', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'workspace', 'Repo-A'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workspace', 'Repo-A', '.git'), 'gitdir: elsewhere\n');
  fs.writeFileSync(path.join(root, 'workspace', 'README.md'), '# Workspace\n');
  const legacy = '# Real source repositories are self-contained and keep their own Git history.\n/workspace/*\n!/workspace/README.md';
  fs.writeFileSync(path.join(root, '.gitignore'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`node_modules/\n${legacy}\n*.tmp\n`)]));
  assert.deepEqual(common.getPackageIndependentWorkspaceChildren(root), ['Repo-A', 'repo b']);
  const migration = common.getPackageHybridWorkspaceGitIgnoreMigration(root);
  const expected = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([
    'node_modules/',
    '# Workspace children without .git are owned by Brain root Git.',
    '# Direct children with a .git file or directory are independent and explicitly ignored.',
    common.WORKSPACE_IGNORE_BEGIN,
    '/workspace/Repo-A/',
    '/workspace/repo\\ b/',
    common.WORKSPACE_IGNORE_END,
    '*.tmp',
    '',
  ].join('\n'))]);
  assert.deepEqual(migration.targetBytes, expected);
  assert.equal(migration.targetSha256, sha256File(path.join(root, '.gitignore')) === migration.priorSha256 ? migration.targetSha256 : null);
  assert.equal(migration.priorSha256, sha256File(path.join(root, '.gitignore')));
  assert.deepEqual(migration.independentChildren, ['/workspace/Repo-A/', '/workspace/repo\\ b/']);
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root, '0'.repeat(64))), 'The user-owned .gitignore changed after migration planning.');
  assert.doesNotThrow(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root, migration.priorSha256.toUpperCase()));

  fs.mkdirSync(path.join(root, 'workspace', 'loose'));
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), 'Legacy workspace migration cannot silently absorb previously ignored non-Git children; move them outside the vault until the upgrade completes: workspace/loose');
  fs.rmdirSync(path.join(root, 'workspace', 'loose'));
  // A CRLF legacy block never matches: the .NET pattern ends with `$`, which needs `\n` after README.md.
  fs.writeFileSync(path.join(root, '.gitignore'), legacy.replaceAll('\n', '\r\n') + '\r\n');
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), 'The exact legacy workspace-ignore block must occur once before migration.');
  fs.writeFileSync(path.join(root, '.gitignore'), `${legacy}\n${legacy}\n`);
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), 'The exact legacy workspace-ignore block must occur once before migration.');
  fs.writeFileSync(path.join(root, '.gitignore'), `${common.WORKSPACE_IGNORE_BEGIN}\n`);
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), 'The user-owned .gitignore already contains a hybrid workspace ownership marker.');
  fs.writeFileSync(path.join(root, '.gitignore'), Buffer.from([0x61, 0xff]));
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), 'The user-owned .gitignore is not strict UTF-8.');
  fs.rmSync(path.join(root, '.gitignore'));
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), 'The user-owned root .gitignore is missing.');
  fs.rmSync(path.join(root, 'workspace', 'README.md'));
  assert.equal(errorMessage(() => common.getPackageIndependentWorkspaceChildren(root)), 'workspace/README.md is required.');
});

test('dangling junctions are seen by the workspace scan and the path guards', () => {
  const root = temporaryDirectory();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'repo', '.git'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Workspace\n');
  fs.mkdirSync(path.join(workspace, 'gone'));
  const dead = path.join(workspace, 'dead');
  fs.symlinkSync(path.join(workspace, 'gone'), dead, isWindows ? 'junction' : 'dir');
  fs.rmdirSync(path.join(workspace, 'gone'));
  const legacy = '# Real source repositories are self-contained and keep their own Git history.\n/workspace/*\n!/workspace/README.md';
  fs.writeFileSync(path.join(root, '.gitignore'), `${legacy}\n`);
  const reparse = `Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ${dead}`;
  // Get-ChildItem -Directory lists the dangling junction, so both scans refuse it (probed).
  assert.equal(errorMessage(() => common.getPackageIndependentWorkspaceChildren(root)), reparse);
  assert.equal(errorMessage(() => common.getPackageHybridWorkspaceGitIgnoreMigration(root)), reparse);
  assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, 'workspace/dead/x')), reparse);
  assert.equal(errorMessage(() => common.resolvePackageRelativePath(root, 'workspace/dead')), reparse);
  assert.equal(errorMessage(() => common.assertPackageNoReparseAncestors(path.join(dead, 'x', 'y'))), reparse);
  assert.equal(errorMessage(() => common.assertPackageTarget(path.join(root, 'package'), path.join(dead, 'x'))), reparse);
  // Test-PackageDirectoryEmpty: Get-ChildItem of a dangling junction fails, a file lists itself.
  assert.equal(errorMessage(() => common.testPackageDirectoryEmpty(dead)), `Could not find a part of the path '${dead}'.`);
  assert.equal(common.testPackageDirectoryEmpty(path.join(workspace, 'README.md')), false);
  assert.equal(errorMessage(() => common.testPackageDirectoryEmpty(path.join(dead, 'x'))), `Cannot find path '${path.join(dead, 'x')}' because it does not exist.`);
});

test('8.3 short names give the same canonical path and transaction key (Windows)', { skip: !isWindows }, (t) => {
  const root = temporaryDirectory();
  const vault = path.join(root, 'Long Vault Directory Name');
  fs.mkdirSync(path.join(vault, 'Long Inner Folder'), { recursive: true });
  const shortVault = shortPathOf(vault);
  if (shortVault === null) { t.skip('8.3 short names are disabled on this volume'); return; }
  assert.equal(common.getPackageCanonicalPath(shortVault), vault);
  assert.equal(common.getPackagePathKey(shortVault), common.getPackagePathKey(vault));
  assert.equal(common.getPackagePathKey(`${shortVault}\\`), sha256Text(toLowerInvariant(vault)));
  assert.equal(common.getPackageTransactionPath(shortVault), common.getPackageTransactionPath(vault));
  // The tail must make the whole path longer than its expanded existing prefix (see the quirk below),
  // whatever the runner's temp path looks like (CI temp paths contain short names of their own).
  const longTail = 'x'.repeat(Math.max(40, vault.length - shortVault.length + 10));
  assert.equal(common.testPackagePathInside(vault, path.join(shortVault, longTail)), true, `inside check: vault=${vault} short=${shortVault} canonical=${common.getPackageCanonicalPath(path.join(shortVault, longTail))}`);
  assert.equal(common.testPackagePathInside(shortVault, path.join(vault, 'x')), true);
  // .NET 4.8 quirk (probed): when the expanded existing prefix is longer than the whole path, that
  // prefix keeps its last short component, exactly as Windows PowerShell 5.1 reports it.
  assert.equal(common.getPackageCanonicalPath(path.join(shortVault, 'x')), path.join(root, path.basename(shortVault), 'x'));
  assert.equal(common.testPackagePathInside(vault, path.join(shortVault, 'x')), false);
  assert.equal(errorMessage(() => common.assertPackageTarget(path.join(shortVault, longTail), vault)), `The package is inside the target. Move the built release outside the target: ${path.join(vault, longTail)}`);
  assert.equal(common.resolvePackageRelativePath(shortVault, 'Long Inner Folder/x'), path.join(vault, 'Long Inner Folder', 'x'));
});

test('hashing a file another process holds without sharing reports the .NET sharing violation (Windows)', { skip: !isWindows }, () => {
  const root = temporaryDirectory();
  const file = path.join(root, 'locked.txt');
  fs.writeFileSync(file, 'locked');
  // UV_FS_O_EXLOCK: libuv opens with share mode 0, like FileShare.None.
  const lock = fs.openSync(file, fs.constants.O_RDWR | 0x10000000);
  try {
    assert.equal(errorMessage(() => common.getPackageSha256(file)), `Exception calling ".ctor" with "4" argument(s): "The process cannot access the file '${file}' because it is being used by another process."`);
  } finally {
    fs.closeSync(lock);
  }
  assert.equal(common.getPackageSha256(file), sha256File(file));
  assert.equal(errorMessage(() => common.getPackageSha256(root)), `Exception calling ".ctor" with "4" argument(s): "Access to the path '${root}' is denied."`);
  assert.equal(errorMessage(() => common.getPackageSha256(path.join(root, 'none.txt'))), `Exception calling ".ctor" with "4" argument(s): "Could not find file '${path.join(root, 'none.txt')}'."`);
});

test('harness configuration failures', () => {
  const config = () => psParseJson(fs.readFileSync(path.join(sourceRoot, 'release', 'payload', '.brain', 'config.json'), 'utf8'));
  assert.deepEqual(common.getPackageHarnessConfigFailures(config()), []);
  // The release payload enables only Claude Code (install.mjs --harness claude, the default).
  assert.deepEqual(common.getPackageEnabledHarnesses(config()), { kilo: false, claudeCode: true });
  const cases = [
    [(value) => { delete value.harnesses; }, ['harnesses must contain exactly kilo and claudeCode']],
    [(value) => { value.harnesses.extra = {}; }, ['harnesses must contain exactly kilo and claudeCode']],
    [(value) => { value.harnesses.kilo.enabled = 'true'; }, ['harnesses.kilo must contain only a boolean enabled flag']],
    [(value) => { value.harnesses.claudeCode.extra = 1; }, ['harnesses.claudeCode must contain exactly the accepted properties']],
    [(value) => { value.harnesses.claudeCode.enabled = 1; }, ['harnesses.claudeCode must contain exactly the accepted properties']],
    [(value) => { value.harnesses.claudeCode.summaryModel = 'gpt'; }, ['Claude Code models must be Claude aliases or claude- model IDs']],
    [(value) => { value.harnesses.claudeCode.useExistingClaudeAuthentication = false; }, ['Claude Code must use the existing Claude login']],
    [(value) => { value.harnesses.claudeCode.summaryMinCharacters = 5.5; }, ['summaryMinCharacters must be an integer from 0 through 24000']],
    [(value) => { value.harnesses.claudeCode.summaryMinCharacters = '5'; }, ['summaryMinCharacters must be an integer from 0 through 24000']],
    [(value) => { value.harnesses.claudeCode.summaryMinCharacters = 24001; }, ['summaryMinCharacters must be an integer from 0 through 24000']],
    [(value) => { value.harnesses.claudeCode.summaryMinCharacters = 5.0; }, []],
    [(value) => { value.harnesses.kilo.enabled = false; value.harnesses.claudeCode.enabled = false; }, ['at least one harness must be enabled']],
    [(value) => { value.harnesses.kilo = { enabled: 'x' }; value.harnesses.claudeCode.enabled = false; }, ['harnesses.kilo must contain only a boolean enabled flag']],
  ];
  for (const [edit, expected] of cases) {
    const value = config();
    edit(value);
    assert.deepEqual(common.getPackageHarnessConfigFailures(value), expected, edit.toString());
  }
  assert.deepEqual(common.getPackageHarnessConfigFailures(null), ['harnesses must contain exactly kilo and claudeCode']);
  assert.deepEqual(common.getPackageHarnessConfigFailures('text'), ['harnesses must contain exactly kilo and claudeCode']);
  assert.equal(common.testPackageIntegralNumber(true), false);
  assert.equal(common.testPackageIntegralNumber(3), true);
  assert.equal(common.testPackageIntegralNumber(3.5), false);
  assert.equal(common.testPackageIntegralNumber('3'), false);
});

test('backup configuration agrees with the runtime validator', () => {
  const base = { enabled: true, remote: 'backup', url: 'https://example.com/owner/brain.git', pushAfterCheckpoint: true };
  const cases = [
    base,
    { ...base, url: 'ssh://git@example.com:22/owner/brain.git' },
    { ...base, url: 'git@example.com:owner/brain.git' },
    { ...base, url: 'file:///C:/backups/brain.git' },
    { ...base, url: 'C:\\backups\\brain.git' },
    { ...base, url: '/srv/backups/brain.git' },
    { ...base, url: '' },
    { ...base, enabled: false, url: '' },
    { ...base, url: 'https://user@example.com/x' },
    { ...base, url: 'https://example.com/a b' },
    { ...base, url: 'http://example.com/x' },
    { ...base, url: `https://example.com/${'a'.repeat(2048)}` },
    { ...base, url: 'https://example.com/a\u0001' },
    { ...base, remote: 'origin..x' },
    { ...base, remote: 'x.lock' },
    { ...base, remote: 'x.' },
    { ...base, remote: '-x' },
    { ...base, remote: 'a'.repeat(65) },
    { ...base, enabled: 'true' },
    { ...base, extra: 1 },
    { enabled: true, remote: 'backup', url: 'x' },
    null,
    'text',
    [],
  ];
  for (const value of cases) {
    const expected = value !== null && typeof value === 'object' && !Array.isArray(value) && isValidBackupConfig(value);
    assert.equal(common.testPackageBackupConfiguration(value), expected, JSON.stringify(value));
  }
  // .NET `$` also matches before a final newline, so PowerShell accepts this remote name (the Node
  // runtime validator does not); the port keeps the PowerShell behaviour.
  assert.equal(common.testPackageBackupConfiguration({ ...base, remote: 'backup\n' }), true);
  // .NET \s includes U+0085, so PowerShell refuses this URL while the Node runtime validator accepts it.
  assert.equal(common.testPackageBackupConfiguration({ ...base, url: 'https://example.com/a\u0085b' }), false);
  assert.equal(isValidBackupConfig({ ...base, url: 'https://example.com/a\u0085b' }), true);
  assert.deepEqual(common.getPackageBackupConfigFailures({ git: { backup: base } }), []);
  assert.deepEqual(common.getPackageBackupConfigFailures({ git: { backup: { ...base, remote: '' } } }), ['git backup policy']);
  assert.deepEqual(common.getPackageBackupConfigFailures({ git: 'x' }), []);
  assert.deepEqual(common.getPackageBackupConfigFailures({}), []);
});

test('secrets configuration agrees with the runtime contract', async () => {
  const { assertAcceptedConfig } = await import('../../release/payload/.brain/runtime/lib/validate.mjs');
  const payload = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'release', 'payload', '.brain', 'config.json'), 'utf8'));
  for (const [secrets, accepted] of [
    [undefined, true], [{ mode: 'block' }, true], [{ mode: 'vault' }, true], [{ mode: 'Vault' }, false], [{ mode: 'cloud' }, false],
    [{}, false], [{ mode: 'vault', path: 'x' }, false], ['vault', false], [null, false], [[{ mode: 'vault' }], false],
  ]) {
    const config = secrets === undefined ? payload : { ...payload, secrets };
    const runtime = (() => { try { assertAcceptedConfig(config); return true; } catch { return false; } })();
    assert.equal(runtime, accepted, `runtime: ${JSON.stringify(secrets)}`);
    assert.deepEqual(common.getPackageSecretsConfigFailures(config), accepted ? [] : ['secrets policy'], `package: ${JSON.stringify(secrets)}`);
  }
});

test('Claude Code version probe', () => {
  assert.equal(String(common.convertFromPackageClaudeVersionOutput(['2.1.285 (Claude Code)'])), '2.1.285');
  assert.equal(String(common.convertFromPackageClaudeVersionOutput(['noise', ' 02.001.300 '])), '2.1.300');
  assert.equal(common.convertFromPackageClaudeVersionOutput(['2.1.285', '2.1.286']), null);
  assert.equal(common.convertFromPackageClaudeVersionOutput(['2.1.285 (claude code)']), null);
  assert.equal(common.convertFromPackageClaudeVersionOutput([]), null);
  const directory = temporaryDirectory();
  const status = (line, exitCode = 0) => withEnvironment({ FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(directory, line, exitCode) }, () => common.getPackageClaudeCodeStatus(directory));
  assert.deepEqual(status('2.1.285 (Claude Code)'), { supported: true, version: '2.1.285', detail: 'Claude Code CLI 2.1.285 meets the minimum 2.1.277.' });
  assert.deepEqual(status('2.1.276 (Claude Code)'), { supported: false, version: '2.1.276', detail: 'Claude Code CLI 2.1.276 is older than the required 2.1.277.' });
  assert.deepEqual(status('2.1.285', 2), { supported: false, version: '', detail: 'Claude Code CLI version output could not be parsed.' });
  assert.deepEqual(withEnvironment({ FIRSTBRAIN_TEST_CLAUDE_EXE: path.join(directory, 'missing.mjs') }, () => common.getPackageClaudeCodeStatus(directory)),
    { supported: false, version: '', detail: 'The test Claude Code executable override is missing.' });
});

test('Kilo runtime probe with a Node test double', () => {
  const directory = temporaryDirectory();
  const projectConfig = path.join(sourceRoot, 'release', 'payload', '.kilo', 'kilo.json');
  const brainConfig = path.join(sourceRoot, 'release', 'payload', '.brain', 'config.json');
  const clean = { KILO_PURE: null, KILO_DISABLE_PROJECT_CONFIG: null, KILO_CONFIG_CONTENT: null, KILO_CONFIG_DIR: null, KILO_CONFIG: null, ProgramData: null, KILO_TEST_MANAGED_CONFIG_DIR: null };
  const run = (mockOptions, extra = {}, override = null) => withEnvironment({ ...clean, FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(directory, mockOptions), ...extra }, () => common.assertPackageKiloRuntime(directory, projectConfig, brainConfig, override));
  assert.deepEqual(run({}), { version: '7.8.1', tested: '7.8.1', matches: true });
  const newer = run({ version: '7.9.0' });
  assert.deepEqual(newer, { version: '7.9.0', tested: '7.8.1', matches: false });
  assert.equal(common.formatPackageKiloVersionWarning(newer), 'WARNING: installed Kilo 7.9.0 differs from the tested 7.8.1; continuing (the Kilo version is not a hard gate).');
  assert.equal(common.formatPackageKiloVersionWarning({ version: '7.8.1', tested: '7.8.1', matches: true }), '');
  assert.equal(common.formatPackageKiloVersionWarning(null), '');
  assert.equal(errorMessage(() => run({ models: ['openai/gpt-6-luna'] })), 'Configured model is unavailable: openai/gpt-6-sol');
  assert.equal(errorMessage(() => run({ configExit: 3 })), 'Kilo rejected the required project configuration.');
  assert.equal(errorMessage(() => run({ version: 'unknown' })), 'The Kilo CLI did not report a version; install Kilo or disable harnesses.kilo.enabled.');
  assert.equal(errorMessage(() => run({}, { KILO_PURE: '1' })), 'KILO_PURE=1 disables the required FirstBrain plugin.');
  assert.equal(errorMessage(() => run({}, { KILO_CONFIG_CONTENT: '{}' })), 'KILO_CONFIG_CONTENT is unsupported because it can override required project policy.');
  assert.equal(errorMessage(() => run({}, { KILO_CONFIG_DIR: directory })), 'KILO_CONFIG_DIR is unsupported because it can add overriding project configuration.');
  assert.equal(errorMessage(() => run({}, { KILO_DISABLE_PROJECT_CONFIG: '1' })), 'KILO_DISABLE_PROJECT_CONFIG prevents effective project policy enforcement.');
  const programData = temporaryDirectory();
  fs.mkdirSync(path.join(programData, 'kilo'));
  fs.writeFileSync(path.join(programData, 'kilo', 'opencode.jsonc'), '{}');
  // The host's managed-config location: %ProgramData%\kilo on Windows, Kilo's own override elsewhere.
  const managedEnvironment = isWindows ? { ProgramData: programData } : { KILO_TEST_MANAGED_CONFIG_DIR: path.join(programData, 'kilo') };
  assert.equal(errorMessage(() => run({}, managedEnvironment)), `Managed enterprise Kilo configuration is unsupported in v${common.PACKAGE_VERSION} because effective share/snapshot policy cannot be guaranteed safely.`);
  const custom = { models: { summary: 'custom-provider/summary-model', compile: 'CUSTOM-provider/compile-model' } };
  assert.deepEqual(run({ models: ['custom-provider/summary-model', 'CUSTOM-provider/compile-model'] }, {}, custom), { version: '7.8.1', tested: '7.8.1', matches: true });
  assert.equal(errorMessage(() => run({}, {}, { models: { summary: 'openai/a b', compile: 'openai/x' } })), 'Invalid configured model reference: openai/a b');
  assert.equal(errorMessage(() => run({}, {}, { models: { summary: '/x', compile: 'openai/x' } })), 'Invalid configured model reference: /x');
  assert.equal(errorMessage(() => withEnvironment({ ...clean, FIRSTBRAIN_TEST_KILO_EXE: path.join(directory, 'none.cmd') }, () => common.assertPackageKiloRuntime(directory, projectConfig, brainConfig))), 'The test Kilo executable override is missing.');
  const badProject = path.join(directory, 'kilo.json');
  fs.writeFileSync(badProject, JSON.stringify({ share: 'disabled', snapshot: false, lsp: true, permission: { lsp: 'allow', bash: 'ask' } }));
  assert.equal(errorMessage(() => common.assertPackageKiloProjectConfig(badProject)), 'Kilo project config contains unsupported permission fields.');
  fs.writeFileSync(badProject, JSON.stringify({ Share: 'DISABLED', snapshot: 'false', LSP: 'True', permission: { LSP: 'Allow' } }));
  assert.doesNotThrow(() => common.assertPackageKiloProjectConfig(badProject));
  fs.writeFileSync(badProject, JSON.stringify({ share: 'disabled', snapshot: false, lsp: true, permission: { lsp: 'allow' }, extra: 1 }));
  assert.equal(errorMessage(() => common.assertPackageKiloProjectConfig(badProject)), 'Kilo project config contains unsupported fields.');
  fs.writeFileSync(badProject, JSON.stringify({ share: 'disabled', snapshot: false, lsp: true }));
  assert.equal(errorMessage(() => common.assertPackageKiloProjectConfig(badProject)), "The property 'permission' cannot be found on this object. Verify that the property exists.");
  assert.equal(errorMessage(() => common.readPackageJson(path.join(directory, 'none.json'))), `Required JSON file is missing: ${path.join(directory, 'none.json')}`);
  fs.writeFileSync(badProject, '{');
  assert.match(errorMessage(() => common.readPackageJson(badProject)), new RegExp(`^Invalid JSON in ${badProject.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')}: `, 'u'));
});

test('managed install paths', () => {
  for (const managed of ['AGENTS.md', 'CLAUDE.md', '.kilo/kilo.json', '.claude/settings.json', '.brain/runtime/VERSION', '.brain/managed/README.md']) assert.equal(common.testPackageManagedInstallPath(managed), true, managed);
  for (const seed of ['agents.md', '.brain/config.json', 'memory/profile.md', '', '.Kilo/x', '.brain/runtime']) assert.equal(common.testPackageManagedInstallPath(seed), false, seed);
});

test('release manifest verification', () => {
  const manifest = common.getPackageReleaseManifest(release);
  assert.ok(common.getPackageInstallEntries(manifest).length > 0);
  assert.ok(common.getPackageManagedEntries(manifest).every((entry) => entry.managed === true));
  const cases = [
    [(m) => { m.version = '0.4.1'; }, 'Release manifest identity, schema, or version is invalid.'],
    [(m) => { m.schemaVersion = '1'; }, null],
    [(m) => { m.package = 'FIRSTBRAIN'; }, null],
    [(m) => { m.supportedKiloVersion = '7.9.0'; }, 'Release manifest supported Kilo version is invalid.'],
    [(m) => { delete m.minimumClaudeCodeVersion; }, 'Release manifest minimum Claude Code version is invalid.'],
    [(m) => { m.minimumClaudeCodeVersion = 2; }, 'Release manifest minimum Claude Code version is invalid.'],
    [(m) => { m.requiredModels = ['openai/gpt-6-luna']; }, 'Release manifest required model IDs are invalid.'],
    [(m) => { m.requiredModels = ['openai/gpt-6-luna', 'OPENAI/gpt-6-luna']; }, 'Release manifest required model IDs are invalid.'],
    [(m) => { m.requiredPlugin = 'x'; }, 'Release manifest required-plugin path is invalid.'],
    [(m) => { m.files = []; }, 'Release manifest contains no files.'],
    [(m) => { m.files.push({ ...m.files[0], path: m.files[0].path.toUpperCase() }); }, `Duplicate release manifest path: ${'README.md'.toUpperCase()}`],
    [(m) => { m.files[0].sha256 = 'x'; }, 'Invalid SHA-256 in manifest: README.md'],
    [(m) => { m.files[0].sha256 = '0'.repeat(64); }, 'Release SHA-256 mismatch: README.md'],
    [(m) => { m.files[0].sha256 = m.files[0].sha256.toUpperCase(); }, null],
    [(m) => { m.files[0].size += 1; }, 'Release size mismatch: README.md'],
    [(m) => { m.files[0].size = 'abc'; }, 'Cannot convert value "abc" to type "System.Int64". Error: "Input string was not in a correct format."'],
    [(m) => { m.files[0].path = '../x'; }, 'Unsafe relative path: ../x'],
    [(m) => { m.files.push({ ...m.files[0], path: 'missing.txt' }); }, 'Release file is missing: missing.txt'],
    [(m) => { m.files = m.files.filter((file) => file.path !== common.REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH); }, 'Required Kilo 7.8.1 plugin entry is not recorded in the release manifest.'],
    [(m) => { m.files = m.files.filter((file) => file.path !== common.FINALIZE_VERSION_RELATIVE_PATH); }, 'Finalize version input is not recorded in the release manifest.'],
    [(m) => { delete m.files[0].path; }, "The property 'path' cannot be found on this object. Verify that the property exists."],
  ];
  for (const [edit, expected] of cases) {
    const copy = copyRelease(release);
    editManifest(copy, edit);
    assert.equal(errorMessage(() => common.getPackageReleaseManifest(copy)), expected, edit.toString());
  }
  const empty = copyRelease(release);
  fs.writeFileSync(path.join(empty, ...common.REQUIRED_PLUGIN_RELATIVE_PATH.split('/')), '');
  writeManifest(empty);
  assert.equal(errorMessage(() => common.getPackageReleaseManifest(empty)), 'Required production plugin is empty.');
  const version = copyRelease(release);
  fs.writeFileSync(path.join(version, ...common.FINALIZE_VERSION_RELATIVE_PATH.split('/')), '0.4.1\n');
  writeManifest(version);
  assert.equal(errorMessage(() => common.getPackageReleaseManifest(version)), `Finalize version input is not exactly ${common.PACKAGE_VERSION}.`);
  fs.writeFileSync(path.join(version, ...common.FINALIZE_VERSION_RELATIVE_PATH.split('/')), '');
  writeManifest(version);
  assert.equal(errorMessage(() => common.getPackageReleaseManifest(version)), 'You cannot call a method on a null-valued expression.');
  const source = temporaryDirectory();
  assert.equal(errorMessage(() => common.getPackageReleaseManifest(source)), 'Release manifest is missing. This is a source package or incomplete build; run build-release.mjs with the reviewed plugin.');
});

test('transaction roots and path keys', () => {
  const roots = common.getPackageTransactionRoots();
  assert.equal(roots.transactions, path.join(externalRoot, 'transactions'));
  assert.equal(roots.backups, path.join(externalRoot, 'backups'));
  const target = path.join(externalRoot, 'Vault\u0130');
  assert.equal(common.getPackagePathKey(target), sha256Text(toLowerInvariant(target)));
  assert.equal(common.getPackagePathKey(`${target}${path.sep}`), common.getPackagePathKey(target));
  assert.equal(common.getPackagePathKey(target.toUpperCase()) === common.getPackagePathKey(target), toLowerInvariant(target.toUpperCase()) === toLowerInvariant(target));
  if (isWindows) {
    // Probed with Windows PowerShell 5.1: Get-PackagePathKey 'C:\Brain'.
    assert.equal(common.getPackagePathKey('C:\\Brain\\'), sha256Text('c:\\brain'));
    assert.equal(common.getPackageTransactionPath('C:\\Brain'), path.join(externalRoot, 'transactions', sha256Text('c:\\brain'), `install-${common.PACKAGE_VERSION}.json`));
  }
  withEnvironment({ FIRSTBRAIN_TRANSACTION_ROOT: null, FIRSTBRAIN_BACKUP_ROOT: null }, () => {
    const defaults = common.getPackageTransactionRoots();
    assert.equal(defaults.transactions, path.join(common.getLocalApplicationData(), 'FirstBrain', 'transactions'));
    assert.equal(defaults.backups, path.join(common.getLocalApplicationData(), 'FirstBrain', 'backups'));
  });
});

function journalFor(target) {
  return JSON.parse(fs.readFileSync(common.getPackageTransactionPath(target), 'utf8'));
}

test('fresh apply, target states, payload verification, and finalize', async () => {
  const manifest = common.getPackageReleaseManifest(release);
  const target = path.join(temporaryDirectory('kb-target-'), 'vault');
  fs.mkdirSync(target);
  assert.equal(await common.getPackageTargetState(target, manifest), 'Fresh');
  const transaction = common.invokePackageApplyFresh(release, target, manifest);
  assert.equal(transaction.data.status, 'Applied');
  const journal = journalFor(target);
  assert.deepEqual(Object.keys(journal), ['schemaVersion', 'package', 'version', 'operation', 'target', 'status', 'startedUtc', 'updatedUtc', 'backupRoot', 'createdFiles', 'createdDirectories', 'language', 'harness']);
  assert.equal(journal.package, 'firstbrain');
  assert.deepEqual([journal.language, journal.harness], ['English', 'claude']);
  assert.equal(journal.status, 'Applied');
  assert.equal(journal.target, target);
  assert.match(journal.startedUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/u);
  assert.match(path.basename(journal.backupRoot), /^\d{8}T\d{9}Z-[a-f0-9]{32}$/u);
  assert.ok(fs.statSync(journal.backupRoot).isDirectory());
  const installEntries = common.getPackageInstallEntries(manifest);
  assert.deepEqual(journal.createdFiles, [...installEntries.map((entry) => entry.installPath), common.INSTALLED_MANIFEST_RELATIVE_PATH]);
  assert.ok(journal.createdDirectories.includes('.brain') && journal.createdDirectories.includes('.brain/runtime'));
  // Every payload file is copied byte for byte, except the configuration: the installer inserts the
  // reply language after brainVersion and writes the harness selection (here the defaults).
  const payloadConfigBytes = fs.readFileSync(path.join(release, 'release', 'payload', '.brain', 'config.json'));
  const installedConfigBytes = fs.readFileSync(path.join(target, '.brain', 'config.json'));
  assert.deepEqual(installedConfigBytes, common.getPackageInstallConfigBytes(payloadConfigBytes, { language: 'English', harness: 'claude' }));
  assert.equal(installedConfigBytes.toString('utf8'), payloadConfigBytes.toString('utf8').replace(`"brainVersion": "${common.PACKAGE_VERSION}",\n`, `"brainVersion": "${common.PACKAGE_VERSION}",\n  "language": "English",\n`));
  for (const entry of installEntries) {
    if (entry.installPath === '.brain/config.json') continue;
    assert.equal(sha256File(path.join(target, ...entry.installPath.split('/'))), entry.sha256);
  }
  const installed = JSON.parse(fs.readFileSync(path.join(target, '.brain', 'managed', 'installed-manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(installed), ['schemaVersion', 'package', 'version', 'installedAtUtc', 'files']);
  assert.deepEqual(installed.files, common.getPackageManagedEntries(manifest).map((entry) => ({ path: entry.installPath, sha256: entry.sha256, size: entry.size })));

  assert.equal(await common.getPackageTargetState(target, manifest), 'Applied');
  // The written configuration is recognized only against the release it came from (packageRoot).
  await common.assertPackageInstalledPayload(target, manifest, { verifyAllPayload: true, packageRoot: release });
  assert.equal(await rejectionMessage(() => common.assertPackageInstalledPayload(target, manifest, { verifyAllPayload: true })), 'Initial payload SHA-256 mismatch: .brain/config.json');
  for (const [language, harness] of [['Turkish', 'both'], ['Brazilian Portuguese', 'kilo']]) {
    const configured = common.getPackageInstallConfigBytes(payloadConfigBytes, { language, harness });
    fs.writeFileSync(path.join(target, '.brain', 'config.json'), configured);
    await common.assertPackageInstalledPayload(target, manifest, { verifyAllPayload: true, packageRoot: release });
    const parsed = JSON.parse(configured.toString('utf8'));
    assert.deepEqual([parsed.language, parsed.harnesses.kilo.enabled, parsed.harnesses.claudeCode.enabled], [language, harness !== 'claude', harness !== 'kilo']);
  }
  // Any other edit of the written configuration fails the exact-payload check.
  fs.writeFileSync(path.join(target, '.brain', 'config.json'), installedConfigBytes.toString('utf8').replace('"compileLocalHour": 18', '"compileLocalHour": 19'));
  assert.equal(await rejectionMessage(() => common.assertPackageInstalledPayload(target, manifest, { verifyAllPayload: true, packageRoot: release })), 'Initial payload SHA-256 mismatch: .brain/config.json');
  fs.writeFileSync(path.join(target, '.brain', 'config.json'), installedConfigBytes);

  globalThis.__firstBrainBoundaryCalls = [];
  const commit = await common.invokePackageFinalizeGit(release, target);
  assert.match(commit, /^[a-f0-9]{40,64}$/u);
  assert.equal(globalThis.__firstBrainBoundaryCalls.length, 2);
  assert.equal(fs.readFileSync(path.join(target, '.firstbrain-version'), 'utf8'), `${common.PACKAGE_VERSION}\n`);
  assert.equal(git(target, 'log', '--format=%s'), `Install FirstBrain ${common.PACKAGE_VERSION} baseline`);
  assert.equal(git(target, 'log', '--format=%an <%ae>'), 'FirstBrain Installer <firstbrain@localhost>');
  assert.equal(git(target, 'status', '--porcelain'), '');
  assert.equal(git(target, 'show', 'HEAD:.firstbrain-version'), common.PACKAGE_VERSION);
  assert.deepEqual(fs.readdirSync(target).filter((name) => name.endsWith('.tmp')), []);

  assert.equal(await common.getPackageTargetState(target, manifest), 'Installed');
  globalThis.__firstBrainBoundaryFailure = 'stub boundary failure';
  try {
    assert.equal(await rejectionMessage(() => common.assertPackageInstalledPayload(target, manifest, { requireVersion: true })), 'stub boundary failure');
  } finally {
    delete globalThis.__firstBrainBoundaryFailure;
  }

  // DEV overlay ledger shapes: replaced, removed, and added paths.
  const runtimeFile = installEntries.find((entry) => entry.installPath === '.brain/runtime/VERSION');
  const replaced = path.join(target, '.brain', 'runtime', 'VERSION');
  fs.writeFileSync(replaced, '0.4.2-dev\n');
  assert.equal(await rejectionMessage(() => common.assertPackageInstalledPayload(target, manifest)), 'Installed payload SHA-256 mismatch: .brain/runtime/VERSION');
  const overlay = {
    files: [
      { path: '.brain/runtime/VERSION', baseSha256: runtimeFile.sha256, targetSha256: sha256File(replaced), targetSize: fs.statSync(replaced).size },
      { path: '.claude/skills/extra/SKILL.md', baseSha256: null, targetSha256: sha256Text('extra'), targetSize: 5 },
    ],
  };
  assert.equal(await rejectionMessage(() => common.assertPackageInstalledPayload(target, manifest, { devOverlay: overlay })), 'DEV overlay added path does not match its ledger record: .claude/skills/extra/SKILL.md');
  fs.mkdirSync(path.join(target, '.claude', 'skills', 'extra'), { recursive: true });
  fs.writeFileSync(path.join(target, '.claude', 'skills', 'extra', 'SKILL.md'), 'extra');
  await common.assertPackageInstalledPayload(target, manifest, { devOverlay: overlay });
  const removed = common.getPackageManagedEntries(manifest).find((entry) => entry.installPath.startsWith('.claude/skills/'));
  overlay.files.push({ path: removed.installPath, baseSha256: removed.sha256, targetSha256: null, targetSize: null });
  assert.equal(await rejectionMessage(() => common.assertPackageInstalledPayload(target, manifest, { devOverlay: overlay })), `DEV overlay removed path is present: ${removed.installPath}`);
  fs.rmSync(path.join(target, ...removed.installPath.split('/')));
  await common.assertPackageInstalledPayload(target, manifest, { devOverlay: overlay });

  // Version marker and configuration checks.
  fs.writeFileSync(path.join(target, '.firstbrain-version'), '0.4.1\n');
  assert.equal(await rejectionMessage(() => common.getPackageTargetState(target, manifest)), "Incompatible brain version '0.4.1' in the current directory. Fresh installation will not overwrite it.");
  fs.writeFileSync(path.join(target, '.firstbrain-version'), `${common.PACKAGE_VERSION}\n`);
  const configPath = path.join(target, '.brain', 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, cloudSync: { enabled: true }, automation: { ...config.automation, compileLocalHour: 24 } }));
  assert.equal(errorMessage(() => common.assertPackageConfig(target)), 'Installed configuration violates accepted requirements: compile local hour, v1 exclusions');
  fs.writeFileSync(configPath, JSON.stringify({ ...config, automation: { ...config.automation, compileLocalHour: 'x' } }));
  assert.equal(errorMessage(() => common.assertPackageConfig(target)), 'Cannot convert value "x" to type "System.Int32". Error: "Input string was not in a correct format."');
  fs.writeFileSync(configPath, JSON.stringify({ ...config, automation: { ...config.automation, compileLocalHour: '18' }, git: { ...config.git, maxAutomaticCheckpointsPerLocalDay: 1.4 } }));
  assert.doesNotThrow(() => common.assertPackageConfig(target));
  const { memory, ...withoutMemory } = config;
  assert.ok(memory);
  fs.writeFileSync(configPath, JSON.stringify(withoutMemory));
  assert.equal(errorMessage(() => common.assertPackageConfig(target)), "The property 'memory' cannot be found on this object. Verify that the property exists.");
  fs.writeFileSync(configPath, JSON.stringify({ ...config, paths: { ...config.paths, inbox: 'INBOX' }, git: { ...config.git, backup: { enabled: true } } }));
  assert.equal(errorMessage(() => common.assertPackageConfig(target)), 'Installed configuration violates accepted requirements: git backup policy');
});

test('finalize refuses unexpected Git state and files', async () => {
  const manifest = common.getPackageReleaseManifest(release);
  const prepare = () => {
    const target = path.join(temporaryDirectory('kb-finalize-'), 'vault');
    fs.mkdirSync(target);
    common.invokePackageApplyFresh(release, target, manifest);
    return target;
  };
  const extra = prepare();
  fs.writeFileSync(path.join(extra, 'notes.md'), 'x');
  assert.equal(await rejectionMessage(() => common.invokePackageFinalizeGit(release, extra)), 'Fresh-install Finalize found files outside the exact applied payload or a missing payload path. Unexpected: notes.md; missing: ');
  const staged = prepare();
  git(staged, 'init', '-q');
  git(staged, 'add', 'AGENTS.md');
  assert.equal(await rejectionMessage(() => common.invokePackageFinalizeGit(release, staged)), 'Fresh-install Finalize refuses a pre-existing staged index.');
  const committed = prepare();
  git(committed, 'init', '-q');
  git(committed, 'add', 'AGENTS.md');
  git(committed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '-m', 'fixture');
  assert.equal(await rejectionMessage(() => common.invokePackageFinalizeGit(release, committed)), 'Fresh-install Finalize refuses a pre-existing Git commit.');
  const remote = prepare();
  git(remote, 'init', '-q');
  git(remote, 'remote', 'add', 'origin', 'https://example.com/x.git');
  assert.equal(await rejectionMessage(() => common.invokePackageFinalizeGit(release, remote)), 'Git remotes are forbidden: origin');
  const missing = prepare();
  fs.rmSync(path.join(missing, 'AGENTS.md'));
  assert.equal(await rejectionMessage(() => common.invokePackageFinalizeGit(release, missing)), 'Fresh-install Finalize found files outside the exact applied payload or a missing payload path. Unexpected: ; missing: AGENTS.md');
});

test('apply rolls back on a copy fault and recovery removes only recorded paths', async () => {
  const manifest = common.getPackageReleaseManifest(release);
  const target = path.join(temporaryDirectory('kb-fault-'), 'vault');
  fs.mkdirSync(target);
  const message = withEnvironment({ FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES: '7' }, () => errorMessage(() => common.invokePackageApplyFresh(release, target, manifest)));
  assert.equal(message, 'Injected partial-copy failure.');
  assert.deepEqual(fs.readdirSync(target), []);
  const journal = journalFor(target);
  assert.equal(journal.status, 'RolledBack');
  assert.equal(journal.error, 'Injected partial-copy failure.');
  // The configuration is written (language and harness inserted), not copied, so the copy fault hits
  // the first copied payload file after it.
  const entries = common.getPackageInstallEntries(manifest).map((entry) => entry.installPath);
  const configAt = entries.indexOf('.brain/config.json');
  assert.ok(configAt >= 0 && configAt <= 1, `.brain/config.json is install entry ${configAt}`);
  assert.deepEqual(journal.createdFiles, entries.slice(0, configAt === 0 ? 2 : 1));
  assert.equal(withEnvironment({ FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES: '0' }, () => errorMessage(() => common.invokePackageApplyFresh(release, target, manifest))), 'Test copy fault byte count must be positive.');
  assert.equal(errorMessage(() => common.invokePackageRecoverInstall(target, { write: () => {} })), "Transaction status 'RolledBack' is not recoverable by rollback.");

  // Simulate an interrupted Applying transaction, then recover it.
  common.invokePackageApplyFresh(release, target, manifest);
  common.setPackageTransactionStatus(target, 'applying');
  fs.writeFileSync(path.join(target, 'user-note.md'), 'keep');
  const lines = [];
  common.invokePackageRecoverInstall(target, { write: (line) => lines.push(line) });
  assert.deepEqual(lines, [`Recovered prior transaction by removing only its recorded created paths: ${common.getPackageTransactionPath(target)}`]);
  assert.deepEqual(fs.readdirSync(target), ['user-note.md']);
  assert.equal(journalFor(target).status, 'RolledBack');
  const other = path.join(temporaryDirectory('kb-recover-'), 'vault');
  fs.mkdirSync(other);
  assert.equal(errorMessage(() => common.invokePackageRecoverInstall(other)), 'No prior install transaction journal exists for this current directory.');

  const collision = path.join(temporaryDirectory('kb-collision-'), 'vault');
  fs.mkdirSync(path.join(collision, '.brain'), { recursive: true });
  fs.writeFileSync(path.join(collision, 'AGENTS.md'), 'mine');
  assert.equal(await common.getPackageTargetState(collision, manifest), 'Collision');
  assert.equal(errorMessage(() => common.invokePackageApplyFresh(release, collision, manifest)), 'No-overwrite collision: AGENTS.md');
  assert.deepEqual(fs.readdirSync(collision).sort(), ['.brain', 'AGENTS.md']);
  assert.equal(fs.readFileSync(path.join(collision, 'AGENTS.md'), 'utf8'), 'mine');
  assert.equal(errorMessage(() => common.testPackageDirectoryEmpty(path.join(collision, 'none'))), `Cannot find path '${path.join(collision, 'none')}' because it does not exist.`);
  assert.equal(common.getPackageTargetVersion(collision), '');
});

test('copy helper refuses an existing destination', () => {
  const directory = temporaryDirectory();
  const source = path.join(directory, 'source.txt');
  const destination = path.join(directory, 'destination.txt');
  fs.writeFileSync(source, 'data');
  common.copyPackageFileCreateNew(source, destination);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'data');
  assert.equal(errorMessage(() => common.copyPackageFileCreateNew(source, destination)), `Exception calling ".ctor" with "4" argument(s): "The file '${destination}' already exists."`);
  assert.equal(errorMessage(() => common.copyPackageFileCreateNew(path.join(directory, 'none.txt'), path.join(directory, 'x.txt'))), `Exception calling ".ctor" with "4" argument(s): "Could not find file '${path.join(directory, 'none.txt')}'."`);
});

test('remote policy, baseline marker, and sensitive staged paths', () => {
  const root = temporaryDirectory();
  assert.doesNotThrow(() => common.assertPackageNoRemote(root, { allowMissingRepository: true }));
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'Local Git repository is missing.');
  git(root, 'init', '-q');
  assert.doesNotThrow(() => common.assertPackageNoRemote(root));
  git(root, 'remote', 'add', 'backup', 'https://example.com/owner/brain.git');
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'Git remotes are forbidden: backup');
  fs.mkdirSync(path.join(root, '.brain'));
  const writeBackup = (backup) => fs.writeFileSync(path.join(root, '.brain', 'config.json'), JSON.stringify({ git: { backup } }));
  const backup = { enabled: true, remote: 'backup', url: 'https://example.com/owner/brain.git', pushAfterCheckpoint: true };
  writeBackup(backup);
  assert.doesNotThrow(() => common.assertPackageNoRemote(root));
  writeBackup({ ...backup, enabled: false });
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'Git remotes are forbidden: backup');
  writeBackup({ ...backup, url: 'https://example.com/other.git' });
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'The URL of the backup remote backup differs from git.backup.url.');
  writeBackup(backup);
  git(root, 'config', 'remote.backup.pushurl', 'https://example.com/push.git');
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'The backup remote backup must not set a separate push URL.');
  git(root, 'config', '--unset', 'remote.backup.pushurl');
  git(root, 'remote', 'add', 'origin', 'https://example.com/x.git');
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'Git remotes other than the configured backup remote are forbidden: origin');
  fs.writeFileSync(path.join(root, '.brain', 'config.json'), '{');
  assert.equal(errorMessage(() => common.assertPackageNoRemote(root)), 'Git remotes are forbidden: backup, origin');

  const vault = temporaryDirectory();
  assert.equal(errorMessage(() => common.assertPackageBaselineVersion(vault)), 'Finalized version marker requires a local Git repository.');
  git(vault, 'init', '-q');
  fs.writeFileSync(path.join(vault, '.firstbrain-version'), '0.4.1\n');
  fs.writeFileSync(path.join(vault, '.env'), 'X=1\n');
  fs.mkdirSync(path.join(vault, '.claude'));
  fs.writeFileSync(path.join(vault, '.claude', 'Settings.Local.json'), '{}');
  fs.writeFileSync(path.join(vault, 'notes.md'), 'x');
  git(vault, 'add', '-f', '.');
  assert.equal(errorMessage(() => common.assertPackageNoSensitiveStaged(vault)), 'Sensitive paths would be committed: .claude/Settings.Local.json, .env');
  assert.equal(git(vault, 'diff', '--cached', '--name-only'), '');
  git(vault, 'add', '.firstbrain-version');
  git(vault, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '-m', 'fixture');
  assert.equal(errorMessage(() => common.assertPackageBaselineVersion(vault)), 'HEAD:.firstbrain-version does not match the finalized marker.');
});

test('hybrid boundary requires the installed runtime helper', async () => {
  const root = temporaryDirectory();
  assert.equal(await rejectionMessage(() => common.assertPackageHybridWorkspaceBoundary(root)), 'Hybrid workspace validation requires the installed runtime helper.');
  const helper = path.join(root, ...common.HYBRID_BOUNDARY_HELPER_RELATIVE_PATH.split('/'));
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, 'export function assertBrainHybridWorkspaceBoundary(root) { throw new Error(`first ${root}`); }\n');
  assert.equal(await rejectionMessage(() => common.assertPackageHybridWorkspaceBoundary(root)), `first ${root}`);
  fs.writeFileSync(helper, 'export function assertBrainHybridWorkspaceBoundary() { throw new Error("second"); }\n');
  assert.equal(await rejectionMessage(() => common.assertPackageHybridWorkspaceBoundary(root)), 'second');
});

test('Kilo managed-config location follows Kilo on every platform (Windows unchanged)', () => {
  const where = common.getPackageKiloManagedConfigDirectory;
  assert.equal(where('win32', { ProgramData: 'C:\\ProgramData' }), 'C:\\ProgramData\\kilo');
  assert.equal(where('win32', {}), null);
  assert.equal(where('win32', { ProgramData: ' ' }), null);
  assert.equal(where('win32', { KILO_TEST_MANAGED_CONFIG_DIR: 'C:\\elsewhere' }), null);
  assert.equal(where('darwin', {}), '/Library/Application Support/kilo');
  assert.equal(where('linux', {}), '/etc/kilo');
  assert.equal(where('freebsd', { ProgramData: '/ignored' }), '/etc/kilo');
  assert.equal(where('linux', { KILO_TEST_MANAGED_CONFIG_DIR: '/opt/kilo-managed' }), '/opt/kilo-managed');
  assert.equal(where('darwin', { KILO_TEST_MANAGED_CONFIG_DIR: '/opt/kilo-managed' }), '/opt/kilo-managed');
  const expected = isWindows ? (process.env.ProgramData ? path.join(process.env.ProgramData, 'kilo') : null) : (process.env.KILO_TEST_MANAGED_CONFIG_DIR || (process.platform === 'darwin' ? '/Library/Application Support/kilo' : '/etc/kilo'));
  assert.equal(where(), expected);
});

test('entry-script detection keeps the invoked path and never needs import.meta.filename', () => {
  const directory = temporaryDirectory();
  const scripts = path.join(directory, 'pkg', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, 'entry.mjs');
  fs.writeFileSync(script, '');
  const url = pathToFileURL(script).href;
  assert.equal(common.getPackageEntryScriptPath(url, ['node', script]), script);
  assert.equal(common.getPackageEntryScriptPath(url, ['node', path.relative(process.cwd(), script)]), script);
  assert.equal(common.getPackageEntryScriptPath(url, ['node']), null);
  assert.equal(common.getPackageEntryScriptPath(url, ['node', path.join(scripts, 'other.mjs')]), null);
  assert.equal(common.getPackageScriptRoot(url, ['node', script]), path.join(directory, 'pkg'));
  assert.equal(common.getPackageScriptRoot(url, ['node']), path.join(directory, 'pkg'));
  if (isWindows) {
    assert.equal(common.getPackageEntryScriptPath(url, ['node', script.toUpperCase()]), path.resolve(script.toUpperCase()));
  }
  // A directory link on the way to the script stays in the package root, so the reparse guards see it.
  const link = path.join(directory, 'link');
  fs.symlinkSync(path.join(directory, 'pkg'), link, isWindows ? 'junction' : 'dir');
  const linked = path.join(link, 'scripts', 'entry.mjs');
  assert.equal(common.getPackageEntryScriptPath(url, ['node', linked]), linked);
  assert.equal(common.getPackageScriptRoot(url, ['node', linked]), link);
  assert.equal(errorMessage(() => common.assertPackageNoReparseAncestors(common.getPackageScriptRoot(url, ['node', linked]))), `Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ${link}`);
  const source = fs.readFileSync(path.join(sourceRoot, 'scripts', 'lib', 'package-common.mjs'), 'utf8');
  assert.doesNotMatch(source, /import\.meta\.(?:filename|dirname)/u);
});

// The FirstBrain 1.0.0 rename: root overrides, the pre-1.0 transaction root, version markers, the
// reply language, and the installer's harness selection.
test('pre-1.0 root override variables are refused, never honored', () => {
  for (const [name, legacy] of Object.entries(common.ROOT_OVERRIDE_VARIABLES)) {
    assert.equal(legacy, name.replace(/^FIRSTBRAIN_/u, 'KILO_BRAIN_'));
    assert.equal(errorMessage(() => common.assertPackageNoLegacyRootOverrides([name], { [legacy]: 'C:\\old' })), `The environment variable ${legacy} is no longer read; rename ${legacy} to ${name}.`);
    assert.doesNotThrow(() => common.assertPackageNoLegacyRootOverrides([name], { [legacy]: 'C:\\old', [name]: 'C:\\new' }));
    assert.doesNotThrow(() => common.assertPackageNoLegacyRootOverrides([name], {}));
  }
  withEnvironment({ FIRSTBRAIN_TRANSACTION_ROOT: null, FIRSTBRAIN_BACKUP_ROOT: null, KILO_BRAIN_TRANSACTION_ROOT: 'C:\\old-transactions' }, () => {
    assert.equal(errorMessage(() => common.getPackageTransactionRoots()), 'The environment variable KILO_BRAIN_TRANSACTION_ROOT is no longer read; rename KILO_BRAIN_TRANSACTION_ROOT to FIRSTBRAIN_TRANSACTION_ROOT.');
  });
  assert.equal(common.EXTERNAL_STATE_FOLDER, 'FirstBrain');
  assert.equal(common.LEGACY_EXTERNAL_STATE_FOLDER, 'KiloBrain');
});

test('the pre-1.0 transaction root is only read: unfinished work for this vault refuses', () => {
  const legacyRoot = temporaryDirectory('kb-legacy-root-');
  const target = temporaryDirectory('kb-legacy-target-');
  const folder = path.join(legacyRoot, common.getPackagePathKey(target));
  withEnvironment({ FIRSTBRAIN_TEST_LEGACY_TRANSACTION_ROOT: legacyRoot }, () => {
    assert.doesNotThrow(() => common.assertPackageLegacyTransactionRootIdle(target));
    fs.mkdirSync(path.join(folder, 'dev-overlay'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'update-0.4.1-to-0.4.2.json'), JSON.stringify({ status: 'Complete' }));
    fs.writeFileSync(path.join(folder, 'dev-overlay', '000001.json'), JSON.stringify({ status: 'RolledBack' }));
    assert.doesNotThrow(() => common.assertPackageLegacyTransactionRootIdle(target));
    const before = fs.readdirSync(folder).sort();
    fs.writeFileSync(path.join(folder, 'dev-overlay', '000002.json'), JSON.stringify({ status: 'Applying' }));
    assert.match(errorMessage(() => common.assertPackageLegacyTransactionRootIdle(target)), /^The Kilo Brain transaction root still records unfinished work for this vault \(/u);
    fs.writeFileSync(path.join(folder, 'dev-overlay', '000002.json'), JSON.stringify({ status: 'Complete' }));
    fs.mkdirSync(path.join(folder, 'update.lock'));
    assert.match(errorMessage(() => common.assertPackageLegacyTransactionRootIdle(target)), /\(lock .+update\.lock\)/u);
    fs.rmdirSync(path.join(folder, 'update.lock'));
    assert.doesNotThrow(() => common.assertPackageLegacyTransactionRootIdle(target));
    assert.deepEqual(fs.readdirSync(folder).sort(), before);
  });
});

test('version markers: .firstbrain-version from 1.0.0, .beyin-version before it', () => {
  assert.equal(common.VERSION_MARKER_NAME, '.firstbrain-version');
  assert.equal(common.LEGACY_VERSION_MARKER_NAME, '.beyin-version');
  assert.equal(common.getPackageVersionMarkerName('0.4.2'), '.beyin-version');
  assert.equal(common.getPackageVersionMarkerName('1.0.0'), '.firstbrain-version');
  const target = temporaryDirectory('kb-markers-');
  assert.deepEqual(common.getPackageTargetVersionMarkers(target), { current: '', legacy: '', currentPresent: false, legacyPresent: false, name: '', version: '' });
  fs.writeFileSync(path.join(target, '.beyin-version'), '0.4.2\n');
  assert.deepEqual(common.getPackageTargetVersionMarkers(target), { current: '', legacy: '0.4.2', currentPresent: false, legacyPresent: true, name: '.beyin-version', version: '0.4.2' });
  // The fresh-install route never reads the legacy name as this package's marker.
  assert.equal(common.getPackageTargetVersion(target), '');
  fs.writeFileSync(path.join(target, '.firstbrain-version'), '1.0.0\n');
  assert.deepEqual(common.getPackageTargetVersionMarkers(target), { current: '1.0.0', legacy: '0.4.2', currentPresent: true, legacyPresent: true, name: '.firstbrain-version', version: '1.0.0' });
  assert.equal(errorMessage(() => common.readPackageVersionMarker(target, '.other-version')), 'Unknown version marker name: .other-version');
});

test('the reply-language rule is the same in the installer, the runtime, and the doctor', async () => {
  const validate = await import('../../release/payload/.brain/runtime/lib/validate.mjs');
  const doctor = await import('../../release/payload/.brain/runtime/doctor/brain-common.mjs');
  const cases = [
    ['English', true], ['Turkish', true], ['Brazilian Portuguese', true], ['Chinese (Simplified)', true], ['Türkçe', true],
    ["Gaelic O'Neill", true], ['Serbo-Croatian', true], ['A', true], ['x'.repeat(64), true],
    ['', false], [' English', false], ['English ', false], ['Two  spaces', false], ['English-', false], ["English'", false],
    ['English (', false], ['1English', false], ['English;rm', false], ['English\n', false], ['x'.repeat(65), false], [7, false], [null, false],
  ];
  for (const [value, accepted] of cases) {
    assert.equal(common.testPackageLanguageName(value), accepted, `installer ${JSON.stringify(value)}`);
    assert.equal(validate.isValidLanguage(value), accepted, `runtime ${JSON.stringify(value)}`);
    assert.equal(doctor.testBrainLanguage(value), accepted, `doctor ${JSON.stringify(value)}`);
  }
  assert.equal(validate.replyLanguageLine({}), 'Reply language: English. The main agent replies to the user in English unless the user asks for another language.');
  assert.equal(validate.replyLanguageLine({ language: 'Turkish' }), 'Reply language: Turkish. The main agent replies to the user in Turkish unless the user asks for another language.');
  assert.equal(validate.LANGUAGE_REQUIREMENT, doctor.BRAIN_LANGUAGE_REQUIREMENT);
});

test('the installer harness selection changes only the two enabled flags', () => {
  const payload = fs.readFileSync(path.join(sourceRoot, 'release', 'payload', '.brain', 'config.json'));
  assert.equal(common.DEFAULT_INSTALL_HARNESS, 'claude');
  assert.deepEqual(common.INSTALL_HARNESSES, { claude: { kilo: false, claudeCode: true }, kilo: { kilo: true, claudeCode: false }, both: { kilo: true, claudeCode: true } });
  assert.deepEqual(common.setPackageConfigHarnesses(payload, 'claude'), payload);
  for (const [harness, flags] of Object.entries(common.INSTALL_HARNESSES)) {
    const bytes = common.setPackageConfigHarnesses(payload, harness);
    assert.equal(bytes.length, payload.length + (flags.kilo ? -1 : 0) + (flags.claudeCode ? 0 : 1));
    const parsed = JSON.parse(bytes.toString('utf8'));
    const expected = JSON.parse(payload.toString('utf8'));
    expected.harnesses.kilo.enabled = flags.kilo;
    expected.harnesses.claudeCode.enabled = flags.claudeCode;
    assert.deepEqual(parsed, expected);
    assert.equal(common.getPackageInstallHarnessName(common.getPackageEnabledHarnesses(parsed)), harness);
  }
  assert.equal(common.getPackageInstallHarnessName({ kilo: false, claudeCode: false }), null);
  assert.equal(errorMessage(() => common.setPackageConfigHarnesses(payload, 'claude-code')), "Invalid harness 'claude-code': use claude, kilo, or both.");
  assert.match(errorMessage(() => common.setPackageConfigHarnesses(Buffer.from('{"harnesses":{"kilo":{"enabled":true},"claudeCode":{"enabled":true}}}'), 'both')), /must contain exactly one "kilo" harness block that starts with its "enabled" flag/u);
  // A byte order mark and CRLF line endings are kept.
  const crlf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(payload.toString('utf8').replace(/\n/gu, '\r\n'))]);
  const both = common.getPackageInstallConfigBytes(crlf, { language: 'Turkish', harness: 'both' });
  assert.deepEqual([...both.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(both.toString('utf8').includes('"language": "Turkish",\r\n'), true);
  assert.equal(JSON.parse(both.subarray(3).toString('utf8')).harnesses.kilo.enabled, true);
});
