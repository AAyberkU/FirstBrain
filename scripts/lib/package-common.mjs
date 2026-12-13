// Package identity, path safety, Kilo and Claude Code probes, release-manifest verification, the
// install transaction, and the finalize Git baseline.
//
// Function names, the order of checks, and messages are kept from the 0.4.x tools, because installers,
// updaters, tests, and users match on them. The comparison and conversion semantics that matter for the
// results (strict property access, loose equality, integer casts, case-insensitive keys) come from
// ./compat.mjs. This module imports nothing from an installed vault except
// assertPackageHybridWorkspaceBoundary, which loads the vault's own runtime helper.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  JsonNumber,
  NET_WHITESPACE_CLASS,
  assertNetPathCharacters,
  assertNoReparseAncestors,
  assertNodeVersion,
  canonicalPath,
  compactUtcStamp,
  dotnetUtcNow,
  exists,
  getPathRoot,
  isDirectory,
  isFile,
  isNullOrWhiteSpace,
  isPathInside,
  isPsObject,
  isReparsePoint,
  joinRelative,
  netTrim,
  newGuidN,
  ordinalIgnoreCaseEquals,
  parentPath,
  psArray,
  psCeq,
  psCne,
  psContains,
  psDouble,
  psEq,
  psGet,
  psInt,
  psKeys,
  psLong,
  psMandatoryString,
  psNe,
  psParseJson,
  psProperty,
  psSet,
  psString,
  psTruthy,
  readTextLenient,
  renameNoReplace,
  resolveExecutable,
  runCommandLines,
  runGit,
  sha256Bytes,
  sha256Descriptor,
  sha256Text,
  toLowerInvariant,
} from './compat.mjs';

const isWindows = process.platform === 'win32';

export const PACKAGE_NAME = 'firstbrain';
export const PACKAGE_DISPLAY_NAME = 'FirstBrain';
export const PACKAGE_VERSION = '1.1.0';
// Predecessor identities the Full updater accepts, and only on the predecessor side of a reviewed
// edge that declares them in its `identity` block (the pre-1.0 identity, up to 0.4.2).
export const LEGACY_PACKAGE_NAMES = Object.freeze(['kilo-brain']);
export const LEGACY_PACKAGE_DISPLAY_NAME = 'Kilo Brain';
export const SUPPORTED_KILO_VERSION = '7.8.1';
export const MINIMUM_CLAUDE_CODE_VERSION = '2.1.277';
export const REQUIRED_KILO_MODELS = Object.freeze(['openai/gpt-6-luna', 'openai/gpt-6-sol']);
// Case-sensitive; the whole value must match.
export const CLAUDE_MODEL_PATTERN = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9-]+)(?:\[1m\])?$/u;
export const REQUIRED_PLUGIN_RELATIVE_PATH = 'release/payload/.kilo/plugin/firstbrain.mjs';
export const REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH = 'release/payload/.kilo/plugin/firstbrain.js';
// The root version marker. Releases up to 0.4.2 wrote `.beyin-version` (the pre-1.0 marker name);
// 1.0.0 and later write `.firstbrain-version`, and the 0.4.2 to
// 1.0.0 Finalize moves the marker. Only the Full updater ever reads the legacy name.
export const VERSION_MARKER_NAME = '.firstbrain-version';
export const LEGACY_VERSION_MARKER_NAME = '.beyin-version';
export const VERSION_MARKER_NAMES = Object.freeze([VERSION_MARKER_NAME, LEGACY_VERSION_MARKER_NAME]);
export const FINALIZE_VERSION_RELATIVE_PATH = `release/finalize/${VERSION_MARKER_NAME}`;
export const WORKSPACE_IGNORE_BEGIN = '# firstbrain:workspace-independent:start';
export const WORKSPACE_IGNORE_END = '# firstbrain:workspace-independent:end';
export const LEGACY_WORKSPACE_IGNORE_BEGIN = '# kilo-brain:workspace-independent:start';
export const LEGACY_WORKSPACE_IGNORE_END = '# kilo-brain:workspace-independent:end';
export const INSTALLED_MANIFEST_RELATIVE_PATH = '.brain/managed/installed-manifest.json';
export const HYBRID_BOUNDARY_HELPER_RELATIVE_PATH = '.brain/runtime/doctor/brain-common.mjs';
// The external state root under LocalApplicationData, and the pre-1.0 root that is never written
// (read only by the legacy-root safety check, see assertPackageLegacyTransactionRootIdle).
export const EXTERNAL_STATE_FOLDER = 'FirstBrain';
export const LEGACY_EXTERNAL_STATE_FOLDER = 'KiloBrain';
// Environment overrides of the external roots: a legacy KILO_BRAIN_* spelling is refused, never honored.
export const ROOT_OVERRIDE_VARIABLES = Object.freeze({
  FIRSTBRAIN_TRANSACTION_ROOT: 'KILO_BRAIN_TRANSACTION_ROOT',
  FIRSTBRAIN_BACKUP_ROOT: 'KILO_BRAIN_BACKUP_ROOT',
  FIRSTBRAIN_TEST_PASS_ROOT: 'KILO_BRAIN_TEST_PASS_ROOT',
});
// The optional reply language of .brain/config.json: a language name such as "English" or "Turkish"
// (absent means English). Letters, combining marks, spaces, apostrophes, hyphens, and parentheses;
// 1 to 64 characters, starting with a letter, ending with a letter, mark, or closing parenthesis, and
// without repeated spaces (testPackageLanguageName).
export const DEFAULT_REPLY_LANGUAGE = 'English';
export const LANGUAGE_NAME_PATTERN = /^\p{L}(?:[\p{L}\p{M} '()-]{0,62}[\p{L}\p{M})])?$/u;
// The harnesses a fresh installation enables (install.mjs --harness): Claude Code is the primary
// harness and the default; the Kilo adapter is experimental and enabled only on request. The release
// payload configuration enables exactly the default (`claude`).
export const INSTALL_HARNESSES = Object.freeze({
  claude: Object.freeze({ kilo: false, claudeCode: true }),
  kilo: Object.freeze({ kilo: true, claudeCode: false }),
  both: Object.freeze({ kilo: true, claudeCode: true }),
});
export const DEFAULT_INSTALL_HARNESS = 'claude';

const REPARSE_MESSAGE = 'Reparse points, junctions, and symbolic links are forbidden in managed path ancestors: ';
const NOT_WHITESPACE = `[^${NET_WHITESPACE_CLASS}]`;

// .NET-equivalent regular expressions. A .NET `$` without RegexOptions.Multiline also matches before a
// final newline, which `(?=\n?$)` reproduces; `\s` is the .NET whitespace class and `\d` is \p{Nd}.
const UNSAFE_RELATIVE_SEGMENT = /(?:^|\\)\.\.(?:\\|(?=\n?$))/u;
const KILO_VERSION_LINE = /^\p{Nd}+\.\p{Nd}+\.\p{Nd}+(?=\n?$)/u;
const CLAUDE_VERSION_LINE = /^\p{Nd}{1,6}\.\p{Nd}{1,6}\.\p{Nd}{1,6}(?: \(Claude Code\))?$/u;
const MODEL_REFERENCE = new RegExp(`^[A-Za-z0-9._~-]+/${NOT_WHITESPACE}+(?=\\n?$)`, 'iu');
const CONTAINS_WHITESPACE = new RegExp(`[${NET_WHITESPACE_CLASS}]`, 'u');
const SHA256_TEXT = /^[a-f0-9]{64}(?=\n?$)/iu;
const GIT_OBJECT_ID = /^[a-f0-9]{40,64}(?=\n?$)/iu;
const LEGACY_WORKSPACE_BLOCK = /(?<![^\n])# Real source repositories are self-contained and keep their own Git history\.\r?\n\/workspace\/\*\r?\n!\/workspace\/README\.md(?![^\n])/gu;
const WORKSPACE_ESCAPE = /([\\[\]?!*# ])/gu;
const UNSAFE_WORKSPACE_NAME = /[/\\\u0000-\u001f]/u;
const SENSITIVE_STAGED_PATH = /(?:^|\/)\.env(?:(?=\n?$)|\.)|\.(?:key|pem|pfx|p12)(?=\n?$)|settings\.local\.json(?=\n?$)/iu;
const CRLF_SPLIT = /\r?\n/u;
const BACKUP_REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?=\n?$)/u;
const BACKUP_URL_CONTROL = /[\u0000-\u001f\u007f]/u;
const BACKUP_URL_PATTERNS = [
  new RegExp(`^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[^${NET_WHITESPACE_CLASS}@?#]+(?=\\n?$)`, 'u'),
  new RegExp(`^ssh://([A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(:[0-9]{1,5})?/[^${NET_WHITESPACE_CLASS}?#]+(?=\\n?$)`, 'u'),
  new RegExp(`^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^${NET_WHITESPACE_CLASS}\\\\]+(?=\\n?$)`, 'u'),
  new RegExp(`^file:///[^${NET_WHITESPACE_CLASS}?#]+(?=\\n?$)`, 'u'),
  /^[A-Za-z]:[\\/][^\u0000-\u001f\u007f]*(?=\n?$)/u,
  /^\/[^\u0000-\u001f\u007f]+(?=\n?$)/u,
];

function fail(message) {
  return new Error(message);
}

/**
 * The file-stream error message of the 0.4.x installer (the system text wrapped as a constructor call
 * with four arguments), kept because tests and users match on it.
 */
function fileSystemError(error, filePath) {
  let detail;
  switch (error?.code) {
    case 'ENOENT':
      detail = isDirectory(path.dirname(filePath)) ? `Could not find file '${filePath}'.` : `Could not find a part of the path '${filePath}'.`;
      break;
    case 'EEXIST':
      detail = `The file '${filePath}' already exists.`;
      break;
    case 'EACCES':
    case 'EPERM':
    case 'EISDIR':
      detail = `Access to the path '${filePath}' is denied.`;
      break;
    case 'EBUSY':
      // ERROR_SHARING_VIOLATION (libuv maps it to EBUSY).
      detail = `The process cannot access the file '${filePath}' because it is being used by another process.`;
      break;
    default:
      return error;
  }
  return fail(`Exception calling ".ctor" with "4" argument(s): "${detail}"`);
}

function openFile(filePath, flags) {
  try { return fs.openSync(filePath, flags); } catch (error) { throw fileSystemError(error, filePath); }
}

function fileLength(filePath) {
  return fs.statSync(filePath).size;
}

/** `(Get-Content -LiteralPath $path -Raw).Trim()` for ASCII marker files. */
function readMarkerTrimmed(filePath) {
  const bytes = fs.readFileSync(filePath);
  if (bytes.length === 0) throw fail('You cannot call a method on a null-valued expression.');
  return netTrim(readTextLenient(bytes));
}

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------

export function getPackageCanonicalPath(filePath) {
  return canonicalPath(psMandatoryString(filePath, 'Path'));
}

export function assertPackageNoReparseAncestors(filePath) {
  assertNoReparseAncestors(psMandatoryString(filePath, 'Path'), REPARSE_MESSAGE);
}

/**
 * The script path Node was asked to run (process.argv[1], which Node makes absolute but does not
 * resolve) when the module at `moduleUrl` is that entry script; null when the module was imported.
 * Real paths are compared (case-insensitively on Windows), so a differently spelled path to the same
 * file (letter case, 8.3 short names, links) still counts as the entry. Only import.meta.url is used:
 * the import.meta filename and dirname properties need Node.js 20.11, and an entry check that fails on an
 * older Node would skip main and exit 0 before the Node version gate could refuse.
 */
export function getPackageEntryScriptPath(moduleUrl, argv = process.argv) {
  if (!argv[1]) return null;
  try {
    const invoked = path.resolve(argv[1]);
    const real = fs.realpathSync.native(invoked);
    const self = fs.realpathSync.native(fileURLToPath(moduleUrl));
    const same = isWindows ? real.toLowerCase() === self.toLowerCase() : real === self;
    return same ? invoked : null;
  } catch {
    return null;
  }
}

/**
 * The package root of a script in <root>/scripts, like `$PSScriptRoot\..`. Node resolves the main
 * module (and so import.meta.url) to its real path, while $PSScriptRoot keeps the path as invoked; the
 * root therefore comes from the unresolved entry path, so a junction or symbolic link on the way to the
 * package stays visible to the reparse-point guards. An imported module falls back to its own path.
 */
export function getPackageScriptRoot(moduleUrl, argv = process.argv) {
  const script = getPackageEntryScriptPath(moduleUrl, argv) ?? fileURLToPath(moduleUrl);
  return getPackageRootFromScript(script);
}

/**
 * The package root (`<script dir>/..`) of an entry script path as invoked. On Windows the path is kept
 * as invoked, so the reparse-point guards see every junction or link on the way. On macOS and Linux,
 * system directories such as /tmp and /var are symbolic links, so the parent of the root is resolved to
 * its real path while the root itself stays as invoked: a link at the root or below it is still refused
 * (the same rule as the vault doctor's vaultRoot).
 */
export function getPackageRootFromScript(scriptFile) {
  const root = getPackageCanonicalPath(path.join(path.dirname(path.resolve(scriptFile)), '..'));
  if (isWindows) return root;
  const parent = path.dirname(root);
  if (parent === root) return root;
  try { return path.join(fs.realpathSync(parent), path.basename(root)); }
  catch { return root; }
}

export function testPackagePathInside(parent, candidate) {
  return isPathInside(psMandatoryString(parent, 'Parent'), psMandatoryString(candidate, 'Candidate'));
}

export function resolvePackageRelativePath(root, relativePath) {
  const rootText = psMandatoryString(root, 'Root');
  const relative = psMandatoryString(relativePath, 'RelativePath');
  const normalized = relative.replaceAll('/', '\\');
  const blank = isNullOrWhiteSpace(normalized);
  if (!blank) assertNetPathCharacters(normalized, 'IsPathRooted');
  const rooted = normalized.startsWith('\\') || /^[A-Za-z]:/u.test(normalized);
  if (blank || rooted || UNSAFE_RELATIVE_SEGMENT.test(normalized) || normalized.includes(':')) {
    throw fail(`Unsafe relative path: ${relative}`);
  }
  const candidate = canonicalPath(joinRelative(rootText, normalized));
  if (!isPathInside(rootText, candidate)) throw fail(`Path escapes root: ${relative}`);
  assertNoReparseAncestors(rootText, REPARSE_MESSAGE);
  assertNoReparseAncestors(candidate, REPARSE_MESSAGE);
  return candidate;
}

// ---------------------------------------------------------------------------------------------
// Hybrid workspace ownership (legacy .gitignore migration used by the updater)
// ---------------------------------------------------------------------------------------------

export function convertToPackageWorkspaceIgnoreEntry(name) {
  const text = psMandatoryString(name, 'Name');
  if (isNullOrWhiteSpace(text) || UNSAFE_WORKSPACE_NAME.test(text)) throw fail(`Unsafe workspace child name: ${text}`);
  return `/workspace/${text.replace(WORKSPACE_ESCAPE, '\\$1')}/`;
}

/** Get-ChildItem -Force -Directory: directories, directory links, and junctions, in file-system order. */
function childDirectories(directory) {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(full))) result.push({ name: entry.name, fullName: full });
  }
  return result;
}

export function getPackageIndependentWorkspaceChildren(targetRoot) {
  const workspace = resolvePackageRelativePath(targetRoot, 'workspace');
  if (!isFile(path.join(workspace, 'README.md'))) throw fail('workspace/README.md is required.');
  const names = [];
  for (const child of childDirectories(workspace)) {
    assertNoReparseAncestors(child.fullName, REPARSE_MESSAGE);
    const marker = path.join(child.fullName, '.git');
    if (exists(marker)) {
      assertNoReparseAncestors(marker, REPARSE_MESSAGE);
      if (!(isFile(marker) || isDirectory(marker))) throw fail(`Workspace .git marker must be a file or directory: workspace/${child.name}/.git`);
      names.push(child.name);
    }
  }
  return names.sort();
}

export function getPackageHybridWorkspaceGitIgnoreMigration(targetRoot, expectedSha256 = '') {
  const gitignorePath = resolvePackageRelativePath(targetRoot, '.gitignore');
  if (!isFile(gitignorePath)) throw fail('The user-owned root .gitignore is missing.');
  const priorBytes = fs.readFileSync(gitignorePath);
  const actualSha256 = getPackageSha256(gitignorePath);
  if (!isNullOrWhiteSpace(expectedSha256) && psNe(actualSha256, toLowerInvariant(expectedSha256))) {
    throw fail('The user-owned .gitignore changed after migration planning.');
  }
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(priorBytes);
  } catch {
    throw fail('The user-owned .gitignore is not strict UTF-8.');
  }
  if ([WORKSPACE_IGNORE_BEGIN, WORKSPACE_IGNORE_END, LEGACY_WORKSPACE_IGNORE_BEGIN, LEGACY_WORKSPACE_IGNORE_END].some((marker) => content.includes(marker))) {
    throw fail('The user-owned .gitignore already contains a hybrid workspace ownership marker.');
  }
  const matches = [...content.matchAll(LEGACY_WORKSPACE_BLOCK)];
  if (matches.length !== 1) throw fail('The exact legacy workspace-ignore block must occur once before migration.');
  const legacy = matches[0][0];
  const newline = legacy.includes('\r\n') ? '\r\n' : '\n';
  const entries = getPackageIndependentWorkspaceChildren(targetRoot).map((name) => convertToPackageWorkspaceIgnoreEntry(name));
  const workspace = resolvePackageRelativePath(targetRoot, 'workspace');
  const hiddenRootOwned = childDirectories(workspace)
    .filter((child) => !exists(path.join(child.fullName, '.git')))
    .map((child) => `workspace/${child.name}`);
  if (hiddenRootOwned.length > 0) {
    throw fail(`Legacy workspace migration cannot silently absorb previously ignored non-Git children; move them outside the vault until the upgrade completes: ${hiddenRootOwned.join(', ')}`);
  }
  const replacement = [
    '# Workspace children without .git are owned by Brain root Git.',
    '# Direct children with a .git file or directory are independent and explicitly ignored.',
    WORKSPACE_IGNORE_BEGIN,
    ...entries,
    WORKSPACE_IGNORE_END,
  ].join(newline);
  const start = matches[0].index;
  const targetContent = content.slice(0, start) + replacement + content.slice(start + legacy.length);
  const targetBytes = Buffer.from(targetContent, 'utf8');
  return {
    path: '.gitignore',
    priorSha256: actualSha256,
    targetSha256: sha256Bytes(targetBytes),
    priorBytes,
    targetBytes,
    independentChildren: entries,
  };
}

// ---------------------------------------------------------------------------------------------
// Platform, Kilo, and Claude Code
// ---------------------------------------------------------------------------------------------

/** The entry points require Node.js 20.11 or later. */
export function assertPackageNodeVersion() {
  assertNodeVersion();
}

export function getPackageKiloExecutable() {
  const override = process.env.FIRSTBRAIN_TEST_KILO_EXE;
  if (!isNullOrWhiteSpace(override)) {
    const resolved = canonicalPath(override);
    if (!isFile(resolved)) throw fail('The test Kilo executable override is missing.');
    return resolved;
  }
  const found = isWindows ? (resolveExecutable('kilo.cmd') ?? resolveExecutable('kilo.exe')) : resolveExecutable('kilo');
  if (found === null) throw fail(`Kilo CLI ${SUPPORTED_KILO_VERSION} is required on PATH.`);
  return found;
}

/**
 * The directory Kilo loads managed (enterprise) configuration from, as the Kilo CLI resolves it.
 * Windows: `%ProgramData%\kilo`, and no check (null) when ProgramData
 * is unset. macOS uses `/Library/Application Support/kilo` and other systems `/etc/kilo`, each replaced
 * by KILO_TEST_MANAGED_CONFIG_DIR when set, because Kilo itself reads that override (checked in the
 * Kilo 7.8.8 CLI bundle).
 */
// Known gap (Kilo support is experimental): Kilo on macOS also reads a separate managed-preferences
// source (configuration profiles); only the managed config directory is checked here.
export function getPackageKiloManagedConfigDirectory(platform = process.platform, env = process.env) {
  if (platform === 'win32') return isNullOrWhiteSpace(env.ProgramData) ? null : path.win32.join(env.ProgramData, 'kilo');
  if (!isNullOrWhiteSpace(env.KILO_TEST_MANAGED_CONFIG_DIR)) return env.KILO_TEST_MANAGED_CONFIG_DIR;
  return platform === 'darwin' ? '/Library/Application Support/kilo' : '/etc/kilo';
}

export function assertPackageKiloEnvironment() {
  const env = process.env;
  if (psEq(env.KILO_PURE ?? null, '1')) throw fail(`KILO_PURE=1 disables the required ${PACKAGE_DISPLAY_NAME} plugin.`);
  if (!isNullOrWhiteSpace(env.KILO_DISABLE_PROJECT_CONFIG)) throw fail('KILO_DISABLE_PROJECT_CONFIG prevents effective project policy enforcement.');
  if (!isNullOrWhiteSpace(env.KILO_CONFIG_CONTENT)) throw fail('KILO_CONFIG_CONTENT is unsupported because it can override required project policy.');
  if (!isNullOrWhiteSpace(env.KILO_CONFIG_DIR)) throw fail('KILO_CONFIG_DIR is unsupported because it can add overriding project configuration.');
  const managedRoot = getPackageKiloManagedConfigDirectory();
  if (managedRoot !== null) {
    for (const name of ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc']) {
      if (isFile(path.join(managedRoot, name))) {
        throw fail(`Managed enterprise Kilo configuration is unsupported in v${PACKAGE_VERSION} because effective share/snapshot policy cannot be guaranteed safely.`);
      }
    }
  }
}

export function assertPackageKiloProjectConfig(configPath) {
  const config = readPackageJson(configPath);
  if (psNe(psGet(config, 'share'), 'disabled') || psNe(psGet(config, 'snapshot'), false) || psNe(psGet(config, 'lsp'), true)
    || psNe(psGet(psGet(config, 'permission'), 'lsp'), 'allow')) {
    throw fail('Kilo project config must enforce share="disabled", snapshot=false, lsp=true, and permission.lsp="allow".');
  }
  const allowed = ['$schema', 'share', 'snapshot', 'lsp', 'permission'];
  const unexpected = psKeys(config).filter((name) => !psContains(allowed, name));
  if (unexpected.length > 0) throw fail('Kilo project config contains unsupported fields.');
  const permissionKeys = psKeys(psGet(config, 'permission'));
  if (permissionKeys.length !== 1 || psNe(permissionKeys[0], 'lsp')) throw fail('Kilo project config contains unsupported permission fields.');
}

/** `& kilo @Arguments 2>&1` in `workingDirectory`, with KILO_CONFIG set when a path is given. */
export function invokePackageKilo(workingDirectory, args, configurationPath = '') {
  const executable = getPackageKiloExecutable();
  const env = { ...process.env };
  if (!isNullOrWhiteSpace(configurationPath)) env.KILO_CONFIG = configurationPath;
  return runCommandLines(executable, args, { cwd: workingDirectory, env });
}

/** Returns `{ version, tested, matches }`; a version other than the tested one is only a warning. */
export function assertPackageKiloRuntime(workingDirectory, projectConfigPath, brainConfigPath = '', brainConfigOverride = null) {
  assertPackageKiloEnvironment();
  assertPackageKiloProjectConfig(projectConfigPath);
  const version = invokePackageKilo(workingDirectory, ['--version']);
  const reported = version.lines.map((line) => netTrim(line)).filter((line) => KILO_VERSION_LINE.test(line)).slice(-1);
  if (version.exitCode !== 0 || reported.length !== 1) throw fail('The Kilo CLI did not report a version; install Kilo or disable harnesses.kilo.enabled.');
  const kiloStatus = { version: reported[0], tested: SUPPORTED_KILO_VERSION, matches: reported[0] === SUPPORTED_KILO_VERSION };
  if ((brainConfigOverride === null || brainConfigOverride === undefined) && isNullOrWhiteSpace(brainConfigPath)) {
    throw fail('A Brain configuration path or override is required.');
  }
  const brainConfig = brainConfigOverride ?? readPackageJson(brainConfigPath);
  const models = psGet(brainConfig, 'models');
  const references = [];
  for (const value of [psString(psGet(models, 'summary')), psString(psGet(models, 'compile'))]) {
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1 || CONTAINS_WHITESPACE.test(value)) throw fail(`Invalid configured model reference: ${value}`);
    references.push({ full: value, provider: value.slice(0, slash), model: value.slice(slash + 1) });
  }
  // Select-Object -Unique is case-sensitive; the -eq filter below is not.
  const providers = [...new Set(references.map((reference) => reference.provider))];
  for (const provider of providers) {
    const catalog = invokePackageKilo(workingDirectory, ['models', provider]);
    if (catalog.exitCode !== 0) throw fail(`Kilo model catalog validation failed for provider: ${provider}`);
    for (const required of references.filter((reference) => psEq(reference.provider, provider))) {
      if (catalog.lines.filter((line) => psEq(netTrim(line), required.full)).length !== 1) throw fail(`Configured model is unavailable: ${required.full}`);
    }
  }
  const check = invokePackageKilo(workingDirectory, ['config', 'check'], projectConfigPath);
  if (check.exitCode !== 0) throw fail('Kilo rejected the required project configuration.');
  return kiloStatus;
}

/** Empty when the installed Kilo CLI is the tested version; otherwise a non-blocking warning line. */
export function formatPackageKiloVersionWarning(status) {
  if (status === null || status === undefined || psTruthy(psGet(status, 'matches'))) return '';
  return `WARNING: installed Kilo ${psString(psGet(status, 'version'))} differs from the tested ${psString(psGet(status, 'tested'))}; continuing (the Kilo version is not a hard gate).`;
}

/**
 * Package-managed install paths: shared root contract, both harness control planes, and the managed
 * runtime/operational scripts. Everything else in the payload is a user-owned seed.
 */
export function testPackageManagedInstallPath(installPath) {
  const value = psString(installPath);
  if (value === 'AGENTS.md' || value === 'CLAUDE.md') return true;
  return ['.kilo/', '.claude/', '.brain/runtime/', '.brain/managed/'].some((prefix) => value.startsWith(prefix));
}

export function getPackageClaudeExecutable() {
  const override = process.env.FIRSTBRAIN_TEST_CLAUDE_EXE;
  if (!isNullOrWhiteSpace(override)) {
    const resolved = canonicalPath(override);
    if (!isFile(resolved)) throw fail('The test Claude Code executable override is missing.');
    return resolved;
  }
  const found = resolveExecutable('claude');
  if (found === null) throw fail(`Claude Code CLI ${MINIMUM_CLAUDE_CODE_VERSION} or later is required on PATH.`);
  return found;
}

/** `& claude @Arguments 2>&1`; a .mjs/.js test override is a Node script. */
export function invokePackageClaude(workingDirectory, args) {
  const executable = getPackageClaudeExecutable();
  if (/\.(?:mjs|js)$/iu.test(executable)) {
    return runCommandLines(process.execPath, [executable, ...args], { cwd: workingDirectory, env: process.env });
  }
  return runCommandLines(executable, args, { cwd: workingDirectory, env: process.env });
}

/** System.Version-like `{ major, minor, build }` from exactly one version line, else null. */
export function convertFromPackageClaudeVersionOutput(lines) {
  const candidates = psArray(lines).map((line) => netTrim(psString(line))).filter((line) => CLAUDE_VERSION_LINE.test(line));
  if (candidates.length !== 1) return null;
  const parts = candidates[0].split(' ')[0].split('.');
  return makeVersion(psInt(parts[0]), psInt(parts[1]), psInt(parts[2]));
}

function makeVersion(major, minor, build) {
  return Object.freeze({ major, minor, build, toString: () => `${major}.${minor}.${build}` });
}

function compareVersions(left, right) {
  return (left.major - right.major) || (left.minor - right.minor) || (left.build - right.build);
}

/**
 * Non-throwing probe `{ supported, version, detail }`. Installer and updater only warn about Claude
 * Code; the installed doctor's adapter self-check is the hard check once the harness is enabled.
 */
export function getPackageClaudeCodeStatus(workingDirectory) {
  try {
    const result = invokePackageClaude(workingDirectory, ['--version']);
    const version = convertFromPackageClaudeVersionOutput(result.lines);
    if (result.exitCode !== 0 || version === null) {
      return { supported: false, version: '', detail: 'Claude Code CLI version output could not be parsed.' };
    }
    const [major, minor, build] = MINIMUM_CLAUDE_CODE_VERSION.split('.').map(Number);
    if (compareVersions(version, makeVersion(major, minor, build)) < 0) {
      return { supported: false, version: version.toString(), detail: `Claude Code CLI ${version} is older than the required ${MINIMUM_CLAUDE_CODE_VERSION}.` };
    }
    return { supported: true, version: version.toString(), detail: `Claude Code CLI ${version} meets the minimum ${MINIMUM_CLAUDE_CODE_VERSION}.` };
  } catch (error) {
    return { supported: false, version: '', detail: error?.message ?? String(error) };
  }
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export function testPackageIntegralNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return false;
  if (typeof value === 'bigint') return true;
  const number = value instanceof JsonNumber ? Number(value.raw) : value;
  return typeof number === 'number' && number === Math.floor(number);
}

export function testPackageExactProperties(value, names) {
  if (!isPsObject(value)) return false;
  const actual = psKeys(value);
  if (actual.length !== names.length) return false;
  return names.every((name) => actual.includes(name));
}

/** Mirrors the Node assertAcceptedConfig harness rules and config.schema.json for the 0.4.x contracts. */
export function getPackageHarnessConfigFailures(config) {
  const failures = [];
  const property = config === null || config === undefined ? null : psProperty(config, 'harnesses');
  if (property === null) { failures.push('harnesses must contain exactly kilo and claudeCode'); return failures; }
  const harnesses = property.value;
  if (!testPackageExactProperties(harnesses, ['kilo', 'claudeCode'])) { failures.push('harnesses must contain exactly kilo and claudeCode'); return failures; }
  const kilo = psGet(harnesses, 'kilo');
  const claude = psGet(harnesses, 'claudeCode');
  const kiloValid = testPackageExactProperties(kilo, ['enabled']) && typeof psGet(kilo, 'enabled') === 'boolean';
  if (!kiloValid) failures.push('harnesses.kilo must contain only a boolean enabled flag');
  const claudeValid = testPackageExactProperties(claude, ['enabled', 'summaryModel', 'compileModel', 'useExistingClaudeAuthentication', 'summaryMinCharacters']);
  if (!claudeValid || typeof psGet(claude, 'enabled') !== 'boolean') { failures.push('harnesses.claudeCode must contain exactly the accepted properties'); return failures; }
  const summaryModel = psGet(claude, 'summaryModel');
  const compileModel = psGet(claude, 'compileModel');
  if (typeof summaryModel !== 'string' || !CLAUDE_MODEL_PATTERN.test(summaryModel) || typeof compileModel !== 'string' || !CLAUDE_MODEL_PATTERN.test(compileModel)) {
    failures.push('Claude Code models must be Claude aliases or claude- model IDs');
  }
  const authentication = psGet(claude, 'useExistingClaudeAuthentication');
  if (typeof authentication !== 'boolean' || psNe(authentication, true)) failures.push('Claude Code must use the existing Claude login');
  const minimum = psGet(claude, 'summaryMinCharacters');
  if (!testPackageIntegralNumber(minimum) || psDouble(minimum) < 0 || psDouble(minimum) > 24000) {
    failures.push('summaryMinCharacters must be an integer from 0 through 24000');
  }
  if (kiloValid && psNe(psGet(kilo, 'enabled'), true) && psNe(psGet(claude, 'enabled'), true)) failures.push('at least one harness must be enabled');
  return failures;
}

export function getPackageEnabledHarnesses(config) {
  const harnesses = psGet(config, 'harnesses');
  return {
    kilo: psEq(psGet(psGet(harnesses, 'kilo'), 'enabled'), true),
    claudeCode: psEq(psGet(psGet(harnesses, 'claudeCode'), 'enabled'), true),
  };
}

/**
 * A reply-language name the configuration accepts: LANGUAGE_NAME_PATTERN, at most 64 UTF-16 code
 * units, and no repeated spaces. The vault runtime (isValidLanguage in lib/validate.mjs) and the
 * doctor (testBrainLanguage) apply the same rule, so every name the installer writes is accepted.
 */
export function testPackageLanguageName(value) {
  return typeof value === 'string' && value.length <= 64 && LANGUAGE_NAME_PATTERN.test(value) && !/ {2}/u.test(value);
}

/** Optional top-level `language`: absent, or a language name (see LANGUAGE_NAME_PATTERN). */
export function getPackageLanguageConfigFailures(config) {
  const property = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'language');
  if (property === null || (property.name === 'language' && testPackageLanguageName(property.value))) return [];
  return ['reply language'];
}

/** The configured reply language, English when `language` is absent. */
export function getPackageReplyLanguage(config) {
  const property = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'language');
  return property !== null && testPackageLanguageName(property.value) ? property.value : DEFAULT_REPLY_LANGUAGE;
}

const CONFIG_VERSION_LINE = /^([ \t]*)"brainVersion"[ \t]*:[ \t]*"[^"\r\n]*"[ \t]*,[ \t]*(\r?\n)/gmu;

/**
 * The configuration bytes with `"language": <name>` inserted on its own line directly after the
 * brainVersion line, keeping every other byte (layout, BOM, newline style) unchanged. The installer
 * writes the payload configuration this way, and its verification recomputes the same bytes. Throws
 * when the language is invalid, the configuration already has a language, or the brainVersion line
 * is not exactly one `"brainVersion": "<value>",` line.
 */
export function insertPackageConfigLanguage(bytes, language, name = '.brain/config.json') {
  if (!testPackageLanguageName(language)) throw fail(`Invalid reply language '${psString(language)}': use a language name such as English or Turkish (letters, spaces, apostrophes, hyphens, and parentheses; at most 64 characters).`);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? buffer.subarray(3) : buffer); } catch { throw fail(`${name} is not strict UTF-8.`); }
  const source = psParseJson(text);
  if (!isPsObject(source)) throw fail(`${name} root must be a JSON object.`);
  if (psProperty(source, 'language') !== null) throw fail(`${name} already contains a reply language.`);
  const matches = [...text.matchAll(CONFIG_VERSION_LINE)];
  if (matches.length !== 1) throw fail(`${name} must contain exactly one "brainVersion" line followed by another property.`);
  const [line, indent, newline] = matches[0];
  const at = matches[0].index + line.length;
  const result = `${text.slice(0, at)}${indent}"language": ${JSON.stringify(language)},${newline}${text.slice(at)}`;
  const parsed = psParseJson(result);
  const before = psKeys(source).map(String);
  const after = psKeys(parsed).map(String);
  const expectedKeys = [...before];
  expectedKeys.splice(before.indexOf(psProperty(source, 'brainVersion').name) + 1, 0, 'language');
  if (after.join('\n') !== expectedKeys.join('\n') || psGet(parsed, 'language') !== language) throw fail(`${name} could not take the reply language without changing another property.`);
  const out = Buffer.from(result, 'utf8');
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), out]) : out;
}

/** The install harness name (claude, kilo, both) of a pair of enabled flags, or null. */
export function getPackageInstallHarnessName(enabled) {
  const found = Object.entries(INSTALL_HARNESSES).find(([, value]) => value.kilo === psGet(enabled, 'kilo') && value.claudeCode === psGet(enabled, 'claudeCode'));
  return found === undefined ? null : found[0];
}

const CONFIG_HARNESS_ENABLED = Object.freeze({
  kilo: /("kilo"[ \t]*:[ \t]*\{[ \t]*\r?\n[ \t]*"enabled"[ \t]*:[ \t]*)(true|false)/gu,
  claudeCode: /("claudeCode"[ \t]*:[ \t]*\{[ \t]*\r?\n[ \t]*"enabled"[ \t]*:[ \t]*)(true|false)/gu,
});

/**
 * The configuration bytes with `harnesses.kilo.enabled` and `harnesses.claudeCode.enabled` set for
 * the install harness `harness` (claude, kilo, or both; INSTALL_HARNESSES), keeping every other byte
 * unchanged. Each flag must be the first property of its block on its own line, as in the release
 * payload. Throws on an unknown harness or a configuration of another layout.
 */
export function setPackageConfigHarnesses(bytes, harness, name = '.brain/config.json') {
  const wanted = Object.hasOwn(INSTALL_HARNESSES, psString(harness)) ? INSTALL_HARNESSES[harness] : null;
  if (wanted === null) throw fail(`Invalid harness '${psString(harness)}': use claude, kilo, or both.`);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? buffer.subarray(3) : buffer); } catch { throw fail(`${name} is not strict UTF-8.`); }
  const source = psParseJson(text);
  let result = text;
  for (const key of ['kilo', 'claudeCode']) {
    const matches = [...result.matchAll(CONFIG_HARNESS_ENABLED[key])];
    if (matches.length !== 1) throw fail(`${name} must contain exactly one "${key}" harness block that starts with its "enabled" flag.`);
    const [whole, prefix] = matches[0];
    result = `${result.slice(0, matches[0].index)}${prefix}${wanted[key]}${result.slice(matches[0].index + whole.length)}`;
  }
  const parsed = JSON.parse(result);
  const expected = JSON.parse(text);
  if (!isPsObject(source) || expected?.harnesses?.kilo === undefined || expected?.harnesses?.claudeCode === undefined) throw fail(`${name} has no harnesses block.`);
  expected.harnesses.kilo.enabled = wanted.kilo;
  expected.harnesses.claudeCode.enabled = wanted.claudeCode;
  if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
    throw fail(`${name} could not take the harness selection without changing another property.`);
  }
  const out = Buffer.from(result, 'utf8');
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), out]) : out;
}

// The installer's feature choices (install.mjs --backup, --secrets, --auto-hint, --review; the
// scheduled doctor has no configuration key). A fresh installation writes each choice explicitly, so
// the installed configuration records it; the payload configuration omits all four, which keeps
// existing vaults (and the runtime defaults for absent blocks) unchanged.
export const DEFAULT_BACKUP_REMOTE = 'backup';
const CONFIG_GIT_LAST_LINE = /("maxAutomaticCheckpointsPerLocalDay"[ \t]*:[ \t]*[0-9]+)(\r?\n)([ \t]*)\}/gu;
const CONFIG_ROOT_END = /(\r?\n)\}\s*$/u;

/**
 * The configuration bytes with the installer's feature choices written: `git.backup` (only when
 * `backupUrl` is a non-empty string: enabled, remote `backup`, that URL, pushAfterCheckpoint) as the
 * last property of `git`, and the top-level `secrets` (`{ "mode": secrets }`), `search`
 * (`{ "autoContext": autoHint }`), and `review` (`{ "enabled": review }`) blocks appended after the
 * last top-level property. A choice that is null or undefined writes nothing. Every other byte stays
 * unchanged; throws when the configuration already holds one of these properties or has another layout.
 */
export function setPackageConfigInstallFeatures(bytes, { backupUrl = null, secrets = null, autoHint = null, review = null } = {}, name = '.brain/config.json') {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? buffer.subarray(3) : buffer); } catch { throw fail(`${name} is not strict UTF-8.`); }
  const source = psParseJson(text);
  if (!isPsObject(source)) throw fail(`${name} root must be a JSON object.`);
  const expected = JSON.parse(text);
  let result = text;
  if (backupUrl !== null && backupUrl !== undefined) {
    const backup = { enabled: true, remote: DEFAULT_BACKUP_REMOTE, url: String(backupUrl), pushAfterCheckpoint: true };
    if (!testPackageBackupConfiguration(backup)) throw fail('The backup repository URL is not an accepted git.backup URL.');
    if (!isPsObject(expected.git) || Object.hasOwn(expected.git, 'backup')) throw fail(`${name} must have a git block without a backup.`);
    const matches = [...result.matchAll(CONFIG_GIT_LAST_LINE)];
    if (matches.length !== 1) throw fail(`${name} must end its git block with the maxAutomaticCheckpointsPerLocalDay line.`);
    const [whole, last, newline, indent] = matches[0];
    const inner = `${indent}  `;
    const block = [
      `${inner}"backup": {`,
      `${inner}  "enabled": true,`,
      `${inner}  "remote": ${JSON.stringify(DEFAULT_BACKUP_REMOTE)},`,
      `${inner}  "url": ${JSON.stringify(backup.url)},`,
      `${inner}  "pushAfterCheckpoint": true`,
      `${inner}}`,
    ].join(newline);
    result = `${result.slice(0, matches[0].index)}${last},${newline}${block}${newline}${indent}}${result.slice(matches[0].index + whole.length)}`;
    expected.git.backup = backup;
  }
  const blocks = [];
  if (secrets !== null && secrets !== undefined) {
    if (secrets !== 'vault' && secrets !== 'block') throw fail(`Invalid secrets mode '${psString(secrets)}': use vault or block.`);
    blocks.push(['secrets', 'mode', secrets]);
  }
  if (autoHint !== null && autoHint !== undefined) blocks.push(['search', 'autoContext', autoHint === true]);
  if (review !== null && review !== undefined) blocks.push(['review', 'enabled', review === true]);
  if (blocks.length > 0) {
    const end = CONFIG_ROOT_END.exec(result);
    if (end === null) throw fail(`${name} must end with its closing brace.`);
    const newline = end[1];
    const added = blocks.map(([key, property, value]) => {
      if (Object.hasOwn(expected, key)) throw fail(`${name} already contains ${key}.`);
      expected[key] = { [property]: value };
      return [`  ${JSON.stringify(key)}: {`, `    ${JSON.stringify(property)}: ${JSON.stringify(value)}`, '  }'].join(newline);
    });
    const tail = result.slice(end.index + end[1].length);
    result = `${result.slice(0, end.index)},${newline}${added.join(`,${newline}`)}${newline}${tail}`;
  }
  if (JSON.stringify(JSON.parse(result)) !== JSON.stringify(expected)) throw fail(`${name} could not take the installation choices without changing another property.`);
  const out = Buffer.from(result, 'utf8');
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), out]) : out;
}

/**
 * The installation choices recorded in an installed configuration (the inverse of
 * setPackageConfigInstallFeatures): each is null when its property is absent.
 */
export function getPackageConfigInstallFeatures(config) {
  const get = (...names) => names.reduce((value, key) => (value !== null && value !== undefined && isPsObject(value) && psProperty(value, key) !== null ? psProperty(value, key).value : null), config);
  const backup = get('git', 'backup');
  const backupUrl = backup !== null && psGet(backup, 'enabled') === true && typeof psGet(backup, 'url') === 'string' ? psGet(backup, 'url') : null;
  const secrets = get('secrets', 'mode');
  const autoHint = get('search', 'autoContext');
  const review = get('review', 'enabled');
  return {
    backupUrl,
    secrets: typeof secrets === 'string' ? secrets : null,
    autoHint: typeof autoHint === 'boolean' ? autoHint : null,
    review: typeof review === 'boolean' ? review : null,
  };
}

/**
 * The configuration a fresh installation writes: the release payload configuration with
 * `"language": <language>` inserted after brainVersion, the harness flags of `harness`, and the
 * installation feature choices (setPackageConfigInstallFeatures; none when `features` is omitted).
 */
export function getPackageInstallConfigBytes(bytes, { language = DEFAULT_REPLY_LANGUAGE, harness = DEFAULT_INSTALL_HARNESS, features = null } = {}) {
  const configured = setPackageConfigHarnesses(insertPackageConfigLanguage(bytes, language), harness);
  return features === null || features === undefined ? configured : setPackageConfigInstallFeatures(configured, features);
}

export function assertPackageTarget(packageRoot, targetRoot) {
  const packagePath = getPackageCanonicalPath(packageRoot);
  const target = getPackageCanonicalPath(targetRoot);
  assertNoReparseAncestors(packagePath, REPARSE_MESSAGE);
  assertNoReparseAncestors(target, REPARSE_MESSAGE);
  if (psEq(target, getPathRoot(target))) {
    throw fail(`A drive root cannot be the installation target: ${target}`);
  }
  if (ordinalIgnoreCaseEquals(packagePath, target)) throw fail('Package and target paths must be different.');
  if (isPathInside(target, packagePath)) throw fail(`The package is inside the target. Move the built release outside the target: ${packagePath}`);
  if (isPathInside(packagePath, target)) throw fail(`The target is inside the package. Use an external empty target: ${target}`);
}

// ---------------------------------------------------------------------------------------------
// JSON files and hashes
// ---------------------------------------------------------------------------------------------

/** Reads a JSON file (lenient UTF-8, BOM stripped) with the error wording of the 0.4.x tools. */
export function readPackageJson(filePath) {
  const target = psMandatoryString(filePath, 'Path');
  if (!isFile(target)) throw fail(`Required JSON file is missing: ${target}`);
  try {
    return psParseJson(readTextLenient(fs.readFileSync(target)));
  } catch (error) {
    throw fail(`Invalid JSON in ${target}: ${error?.message ?? String(error)}`);
  }
}

function jsonReplacer(_key, value) {
  return value instanceof Map ? Object.fromEntries(value) : value;
}

/**
 * Atomic JSON write (temporary `.<name>.<guid>.tmp` beside the file, then replace). The format is
 * JSON.stringify with two-space indentation; ConvertTo-Json's layout is not a contract.
 */
export function writePackageJsonAtomic(filePath, value) {
  const target = psMandatoryString(filePath, 'Path');
  const directory = path.dirname(target);
  if (!isDirectory(directory)) fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(target)}.${newGuidN()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, jsonReplacer, 2)}\n`, 'utf8');
    fs.renameSync(temporary, target);
  } finally {
    if (exists(temporary)) fs.rmSync(temporary, { force: true });
  }
}

// The .NET text for ERROR_LOCK_VIOLATION while ComputeHash reads (Win32 message text keeps its CRLF).
const LOCKED_PORTION_MESSAGE = 'Exception calling "ComputeHash" with "1" argument(s): "The process cannot access the file because another process has locked a portion of the file.\r\n"';

export function getPackageSha256(filePath) {
  const target = psMandatoryString(filePath, 'Path');
  const descriptor = openFile(target, 'r');
  try {
    return sha256Descriptor(descriptor);
  } catch (error) {
    if (error?.code === 'EBUSY') throw fail(LOCKED_PORTION_MESSAGE);
    throw fileSystemError(error, target);
  } finally {
    fs.closeSync(descriptor);
  }
}

// ---------------------------------------------------------------------------------------------
// Release manifest and target state
// ---------------------------------------------------------------------------------------------

export function getPackageReleaseManifest(packageRoot) {
  const root = psMandatoryString(packageRoot, 'PackageRoot');
  const manifestPath = joinRelative(root, 'release/manifest.json');
  if (!isFile(manifestPath)) {
    throw fail('Release manifest is missing. This is a source package or incomplete build; run build-release.mjs with the reviewed plugin.');
  }
  const manifest = readPackageJson(manifestPath);
  if (psNe(psGet(manifest, 'package'), PACKAGE_NAME) || psNe(psGet(manifest, 'version'), PACKAGE_VERSION) || psNe(psGet(manifest, 'schemaVersion'), 1)) {
    throw fail('Release manifest identity, schema, or version is invalid.');
  }
  if (psNe(psGet(manifest, 'supportedKiloVersion'), SUPPORTED_KILO_VERSION)) throw fail('Release manifest supported Kilo version is invalid.');
  const minimum = psProperty(manifest, 'minimumClaudeCodeVersion');
  if (minimum === null || typeof minimum.value !== 'string' || psCne(minimum.value, MINIMUM_CLAUDE_CODE_VERSION)) {
    throw fail('Release manifest minimum Claude Code version is invalid.');
  }
  if (psArray(psGet(manifest, 'requiredModels')).length !== REQUIRED_KILO_MODELS.length) throw fail('Release manifest required model IDs are invalid.');
  for (const required of REQUIRED_KILO_MODELS) {
    if (psArray(psGet(manifest, 'requiredModels')).filter((model) => psEq(model, required)).length !== 1) throw fail('Release manifest required model IDs are invalid.');
  }
  if (psNe(psGet(manifest, 'requiredPlugin'), REQUIRED_PLUGIN_RELATIVE_PATH)) throw fail('Release manifest required-plugin path is invalid.');
  const files = psArray(psGet(manifest, 'files'));
  if (files.length === 0) throw fail('Release manifest contains no files.');
  const seen = new Set();
  for (const entry of files) {
    const relative = psString(psGet(entry, 'path'));
    const key = toLowerInvariant(relative);
    if (seen.has(key)) throw fail(`Duplicate release manifest path: ${relative}`);
    seen.add(key);
    const source = resolvePackageRelativePath(root, relative);
    if (!isFile(source)) throw fail(`Release file is missing: ${relative}`);
    const expectedHash = toLowerInvariant(psString(psGet(entry, 'sha256')));
    if (!SHA256_TEXT.test(expectedHash)) throw fail(`Invalid SHA-256 in manifest: ${relative}`);
    const actualHash = getPackageSha256(source);
    if (psNe(actualHash, expectedHash)) throw fail(`Release SHA-256 mismatch: ${relative}`);
    if (psLong(fileLength(source)) !== psLong(psGet(entry, 'size'))) throw fail(`Release size mismatch: ${relative}`);
  }
  if (!seen.has(toLowerInvariant(REQUIRED_PLUGIN_RELATIVE_PATH))) throw fail('Required plugin is not recorded in the release manifest.');
  if (!seen.has(toLowerInvariant(REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH))) throw fail('Required Kilo 7.8.1 plugin entry is not recorded in the release manifest.');
  if (!seen.has(toLowerInvariant(FINALIZE_VERSION_RELATIVE_PATH))) throw fail('Finalize version input is not recorded in the release manifest.');
  const pluginPath = resolvePackageRelativePath(root, REQUIRED_PLUGIN_RELATIVE_PATH);
  if (fileLength(pluginPath) <= 0) throw fail('Required production plugin is empty.');
  const pluginEntryPath = resolvePackageRelativePath(root, REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH);
  if (fileLength(pluginEntryPath) <= 0) throw fail('Required Kilo 7.8.1 plugin entry is empty.');
  const versionPath = resolvePackageRelativePath(root, FINALIZE_VERSION_RELATIVE_PATH);
  if (psNe(readMarkerTrimmed(versionPath), PACKAGE_VERSION)) throw fail(`Finalize version input is not exactly ${PACKAGE_VERSION}.`);
  return manifest;
}

export function getPackageInstallEntries(manifest) {
  return psArray(psGet(manifest, 'files')).filter((entry) => {
    const installPath = psGet(entry, 'installPath');
    return installPath !== null && installPath !== undefined && !isNullOrWhiteSpace(psString(installPath));
  });
}

export function getPackageManagedEntries(manifest) {
  return getPackageInstallEntries(manifest).filter((entry) => psEq(psGet(entry, 'managed'), true));
}

/** The trimmed content of the root version marker (`.firstbrain-version`), '' when it is absent. */
export function getPackageTargetVersion(targetRoot) {
  return readPackageVersionMarker(targetRoot, VERSION_MARKER_NAME);
}

/** The trimmed content of one root version marker by name, '' when that file is absent. */
export function readPackageVersionMarker(targetRoot, name) {
  if (!psContains(VERSION_MARKER_NAMES, name)) throw fail(`Unknown version marker name: ${name}`);
  const versionPath = joinRelative(psMandatoryString(targetRoot, 'TargetRoot'), name);
  if (!isFile(versionPath)) return '';
  return readMarkerTrimmed(versionPath);
}

/**
 * Both root version markers: `{ current, legacy }` hold the trimmed `.firstbrain-version` and
 * `.beyin-version` contents ('' when absent), and `name`/`version` report the marker in effect
 * (the current one when present, else the legacy one, else ''). Only the Full updater accepts a
 * legacy marker, and only on the predecessor side of an edge that declares the identity move.
 */
export function getPackageTargetVersionMarkers(targetRoot) {
  const current = readPackageVersionMarker(targetRoot, VERSION_MARKER_NAME);
  const legacy = readPackageVersionMarker(targetRoot, LEGACY_VERSION_MARKER_NAME);
  const currentPresent = isFile(joinRelative(targetRoot, VERSION_MARKER_NAME));
  const legacyPresent = isFile(joinRelative(targetRoot, LEGACY_VERSION_MARKER_NAME));
  let name = '';
  if (currentPresent) name = VERSION_MARKER_NAME;
  else if (legacyPresent) name = LEGACY_VERSION_MARKER_NAME;
  return { current, legacy, currentPresent, legacyPresent, name, version: name === VERSION_MARKER_NAME ? current : legacy };
}

/** The marker name a release of `version` writes: `.beyin-version` before 1.0.0, `.firstbrain-version` from 1.0.0. */
export function getPackageVersionMarkerName(version) {
  const major = Number.parseInt(String(version).split('.')[0], 10);
  return Number.isFinite(major) && major < 1 ? LEGACY_VERSION_MARKER_NAME : VERSION_MARKER_NAME;
}

/**
 * `@(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop).Count -eq 0` (probed): a file lists
 * itself (false), a missing path and a dangling junction throw the provider messages.
 */
export function testPackageDirectoryEmpty(directory) {
  const target = psMandatoryString(directory, 'Path');
  if (!exists(target)) throw fail(`Cannot find path '${target}' because it does not exist.`);
  if (isFile(target)) return false;
  try {
    return fs.readdirSync(target).length === 0;
  } catch (error) {
    if (error?.code === 'ENOTDIR') return false;
    if (error?.code === 'ENOENT') throw fail(`Could not find a part of the path '${target}'.`);
    throw error;
  }
}

export function assertPackageConfig(targetRoot) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  const config = readPackageJson(joinRelative(root, '.brain/config.json'));
  const get = (...names) => names.reduce((value, name) => psGet(value, name), config);
  const failures = [];
  if (psNe(get('schemaVersion'), 1) || psNe(get('brainVersion'), PACKAGE_VERSION)) failures.push('configuration version');
  if (psNe(get('scope', 'work'), true) || psNe(get('scope', 'personal'), true)) failures.push('full work and personal scope');
  if (psNe(get('models', 'useExistingKiloAuthentication'), true) || psNe(get('models', 'separateApiKeyAllowed'), false)) failures.push('existing Kilo authentication only');
  if (!MODEL_REFERENCE.test(psString(get('models', 'summary'))) || !MODEL_REFERENCE.test(psString(get('models', 'compile')))) failures.push('provider/model references');
  for (const harnessFailure of getPackageHarnessConfigFailures(config)) failures.push(harnessFailure);
  if (psNe(get('automation', 'enabled'), true)) failures.push('automatic core');
  if (psNe(get('automation', 'persistOnSessionBoundary'), true) || psNe(get('automation', 'compileValidatedMemory'), true)) failures.push('session summary and compilation automation');
  if (psInt(get('automation', 'compileLocalHour')) < 0 || psInt(get('automation', 'compileLocalHour')) > 23) failures.push('compile local hour');
  if (psInt(get('automation', 'maxChunksPerIdle')) < 1 || psInt(get('automation', 'maxChunksPerIdle')) > 32) failures.push('bounded idle chunk count');
  if (psInt(get('automation', 'compileRetryMaxAttempts')) < 1 || psInt(get('automation', 'compileRetryMaxAttempts')) > 10) failures.push('bounded compile retry attempts');
  if (psInt(get('automation', 'compileRetryBackoffMinutes')) < 1 || psInt(get('automation', 'compileRetryBackoffMinutes')) > 1440) failures.push('bounded compile retry backoff');
  if (psNe(get('memory', 'candidateQueue'), false) || psNe(get('memory', 'rawTranscripts'), false)) failures.push('no candidate queue and no raw transcripts');
  if (psNe(get('memory', 'persistValidatedSummaries'), true) || psNe(get('memory', 'persistCompiledKnowledge'), true)) failures.push('direct validated persistence');
  if (psNe(get('git', 'localOnly'), true) || psNe(get('git', 'allowRemote'), false) || psNe(get('git', 'baselineCommitOnInstall'), true)
    || psNe(get('git', 'manualCommitsRequireExplicitRequest'), true) || psNe(get('git', 'automaticCheckpoint'), true)
    || psInt(get('git', 'maxAutomaticCheckpointsPerLocalDay')) !== 1) {
    failures.push('all fixed local Git checkpoint invariants');
  }
  for (const backupFailure of getPackageBackupConfigFailures(config)) failures.push(backupFailure);
  if (psNe(get('cloudSync', 'enabled'), false) || psNe(get('mem0', 'enabled'), false) || psNe(get('persona', 'enabled'), false)) failures.push('v1 exclusions');
  for (const secretsFailure of getPackageSecretsConfigFailures(config)) failures.push(secretsFailure);
  for (const languageFailure of getPackageLanguageConfigFailures(config)) failures.push(languageFailure);
  for (const maintenanceFailure of getPackageMaintenanceConfigFailures(config)) failures.push(maintenanceFailure);
  for (const searchFailure of getPackageSearchConfigFailures(config)) failures.push(searchFailure);
  for (const reviewFailure of getPackageReviewConfigFailures(config)) failures.push(reviewFailure);
  for (const keepWarmFailure of getPackageKeepWarmConfigFailures(config)) failures.push(keepWarmFailure);
  const fixedPaths = ['inbox','projects', 'areas', 'resources', 'people', 'goals', 'decisions', 'journal', 'knowledge', 'archive', 'memory', 'templates'];
  for (const name of fixedPaths) {
    if (psNe(psString(get('paths', name)), name)) { failures.push('fixed v1 path mappings'); break; }
  }
  if (failures.length > 0) throw fail(`Installed configuration violates accepted requirements: ${failures.join(', ')}`);
  assertPackageKiloProjectConfig(joinRelative(root, '.kilo/kilo.json'));
}

/**
 * Verifies the installed managed payload against the release manifest (and an applied DEV overlay
 * ledger shaped like Read-PackageFastLedger: `{ files: [{ path, baseSha256, targetSha256, targetSize }] }`),
 * the accepted configuration, the version marker, and for finalized targets the baseline commit, the
 * remote policy, and the hybrid workspace boundary.
 */
export const CONFIG_RELATIVE_PATH = '.brain/config.json';
// The one-time feature offer state (see sessionStartNotices in the payload automation.mjs): a fresh
// installation records that the user already chose, so the offer is never shown there.
export const FEATURE_OFFER_RELATIVE_PATH = '.brain/runtime/state/feature-offer.json';

/**
 * True when the installed configuration is exactly what a fresh installation writes from the release
 * payload configuration (hash-verified through `entry`): getPackageInstallConfigBytes with the
 * installed `language`, the installed harness selection (claude, kilo, or both), and the installation
 * choices the configuration records (getPackageConfigInstallFeatures).
 */
export function testPackageInstalledConfig(packageRoot, entry, target) {
  try {
    const source = resolvePackageRelativePath(packageRoot, psString(psGet(entry, 'path')));
    if (psNe(getPackageSha256(source), toLowerInvariant(psString(psGet(entry, 'sha256'))))) return false;
    const installed = readPackageJson(target);
    const language = psProperty(installed, 'language');
    if (language === null || language.name !== 'language' || !testPackageLanguageName(language.value)) return false;
    const harness = getPackageInstallHarnessName(getPackageEnabledHarnesses(installed));
    if (harness === null) return false;
    const expected = getPackageInstallConfigBytes(fs.readFileSync(source), { language: language.value, harness, features: getPackageConfigInstallFeatures(installed) });
    return sha256Bytes(expected) === getPackageSha256(target);
  } catch {
    return false;
  }
}

export async function assertPackageInstalledPayload(targetRoot, manifest, { verifyAllPayload = false, requireVersion = false, devOverlay = null, packageRoot = null } = {}) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  const entries = getPackageInstallEntries(manifest);
  const managedEntries = getPackageManagedEntries(manifest);
  const installed = readPackageJson(joinRelative(root, INSTALLED_MANIFEST_RELATIVE_PATH));
  if (psNe(psGet(installed, 'schemaVersion'), 1) || psCne(psGet(installed, 'package'), PACKAGE_NAME) || psCne(psGet(installed, 'version'), PACKAGE_VERSION)) {
    throw fail('Installed managed manifest identity or version is invalid.');
  }
  const recorded = new Map();
  for (const item of psArray(psGet(installed, 'files'))) {
    const itemPath = psGet(item, 'path');
    const key = toLowerInvariant(psString(itemPath));
    if (recorded.has(key)) throw fail(`Duplicate installed managed manifest path: ${psString(itemPath)}`);
    recorded.set(key, item);
  }
  if (recorded.size !== managedEntries.length) throw fail('Installed managed manifest file count does not match the release managed payload.');
  const overlayFiles = devOverlay === null || devOverlay === undefined ? null : psArray(psGet(devOverlay, 'files'));
  for (const entry of managedEntries) {
    const relative = psString(psGet(entry, 'installPath'));
    const key = toLowerInvariant(relative);
    const record = recorded.get(key);
    if (record === undefined || psCne(psString(psGet(record, 'path')), relative)
      || psCne(psString(psGet(record, 'sha256')), toLowerInvariant(psString(psGet(entry, 'sha256'))))
      || psLong(psGet(record, 'size')) !== psLong(psGet(entry, 'size'))) {
      throw fail(`Installed managed manifest does not match release: ${relative}`);
    }
    const target = resolvePackageRelativePath(root, relative);
    let expectedHash = toLowerInvariant(psString(psGet(entry, 'sha256')));
    let expectedSize = psLong(psGet(entry, 'size'));
    if (overlayFiles !== null) {
      const replacement = overlayFiles.filter((file) => psCeq(psGet(file, 'path'), relative));
      if (replacement.length === 1 && (psGet(replacement[0], 'targetSha256') === null || psGet(replacement[0], 'targetSha256') === undefined)) {
        if (exists(target)) throw fail(`DEV overlay removed path is present: ${relative}`);
        continue;
      }
      if (replacement.length === 1) {
        expectedHash = psString(psGet(replacement[0], 'targetSha256'));
        expectedSize = psLong(psGet(replacement[0], 'targetSize'));
      }
    }
    if (!isFile(target)) throw fail(`Installed payload file is missing: ${relative}`);
    if (psCne(getPackageSha256(target), expectedHash) || fileLength(target) !== expectedSize) throw fail(`Installed payload SHA-256 mismatch: ${relative}`);
    if (isReparsePoint(target)) throw fail(`Installed payload path is a reparse point: ${relative}`);
  }
  if (overlayFiles !== null) {
    // Paths a DEV overlay added beside the release managed set must hold exactly their ledger bytes.
    for (const added of overlayFiles.filter((file) => psGet(file, 'baseSha256') === null || psGet(file, 'baseSha256') === undefined)) {
      const relative = psString(psGet(added, 'path'));
      const target = resolvePackageRelativePath(root, relative);
      if (!isFile(target) || psCne(getPackageSha256(target), psString(psGet(added, 'targetSha256'))) || fileLength(target) !== psLong(psGet(added, 'targetSize'))) {
        throw fail(`DEV overlay added path does not match its ledger record: ${relative}`);
      }
    }
  }
  if (verifyAllPayload) {
    for (const entry of entries) {
      const relative = psString(psGet(entry, 'installPath'));
      const target = resolvePackageRelativePath(root, relative);
      if (!isFile(target)) throw fail(`Initial payload file is missing: ${relative}`);
      if (psEq(getPackageSha256(target), toLowerInvariant(psString(psGet(entry, 'sha256'))))) continue;
      // The installer writes the payload configuration with the chosen reply language inserted
      // and harness selection (getPackageInstallConfigBytes); those exact bytes are the only other accepted content.
      if (relative === CONFIG_RELATIVE_PATH && packageRoot !== null && testPackageInstalledConfig(packageRoot, entry, target)) continue;
      throw fail(`Initial payload SHA-256 mismatch: ${relative}`);
    }
  }
  assertPackageConfig(root);
  const version = getPackageTargetVersion(root);
  if (requireVersion && psNe(version, PACKAGE_VERSION)) throw fail(`Final version marker is missing or invalid: '${version}'`);
  if (!isNullOrWhiteSpace(version) && psNe(version, PACKAGE_VERSION)) throw fail(`Unexpected target version: ${version}`);
  if (!isNullOrWhiteSpace(version)) {
    assertPackageBaselineVersion(root);
    assertPackageNoRemote(root);
    await assertPackageHybridWorkspaceBoundary(root);
  } else {
    assertPackageNoRemote(root, { allowMissingRepository: true });
  }
}

/** `Installed`, `Applied`, `Fresh`, or `Collision`. */
export async function getPackageTargetState(targetRoot, manifest) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  if (isFile(joinRelative(root, LEGACY_VERSION_MARKER_NAME))) {
    throw fail(`The current directory holds a ${LEGACY_PACKAGE_DISPLAY_NAME} installation (${LEGACY_VERSION_MARKER_NAME}). Fresh installation will not overwrite it; upgrade it with update.mjs instead.`);
  }
  const version = getPackageTargetVersion(root);
  if (!isNullOrWhiteSpace(version)) {
    if (psNe(version, PACKAGE_VERSION)) throw fail(`Incompatible brain version '${version}' in the current directory. Fresh installation will not overwrite it.`);
    await assertPackageInstalledPayload(root, manifest, { requireVersion: true });
    return 'Installed';
  }
  if (isFile(joinRelative(root, INSTALLED_MANIFEST_RELATIVE_PATH))) {
    await assertPackageInstalledPayload(root, manifest);
    return 'Applied';
  }
  if (testPackageDirectoryEmpty(root)) return 'Fresh';
  return 'Collision';
}

// ---------------------------------------------------------------------------------------------
// External transaction state
// ---------------------------------------------------------------------------------------------

/** Lowercase hex SHA-256 of UTF-8 ToLowerInvariant(canonical path): the external state folder name. */
export function getPackagePathKey(filePath) {
  return sha256Text(toLowerInvariant(getPackageCanonicalPath(filePath)));
}

/** LocalApplicationData: %LOCALAPPDATA% on Windows, $XDG_DATA_HOME or ~/.local/share elsewhere. */
export function getLocalApplicationData() {
  if (isWindows) {
    if (!isNullOrWhiteSpace(process.env.LOCALAPPDATA)) return process.env.LOCALAPPDATA;
    const home = os.homedir();
    return isNullOrWhiteSpace(home) ? '' : path.join(home, 'AppData', 'Local');
  }
  if (!isNullOrWhiteSpace(process.env.XDG_DATA_HOME)) return process.env.XDG_DATA_HOME;
  const home = os.homedir();
  return isNullOrWhiteSpace(home) ? '' : path.join(home, '.local', 'share');
}

/**
 * Refuses a legacy KILO_BRAIN_* root override that is set while its FIRSTBRAIN_* replacement is not
 * (it would otherwise silently select a different root). `names` are FIRSTBRAIN_* keys of
 * ROOT_OVERRIDE_VARIABLES; the default checks all of them.
 */
export function assertPackageNoLegacyRootOverrides(names = Object.keys(ROOT_OVERRIDE_VARIABLES), env = process.env) {
  for (const name of names) {
    const legacy = ROOT_OVERRIDE_VARIABLES[name];
    if (legacy === undefined) throw fail(`Unknown root override variable: ${name}`);
    if (!isNullOrWhiteSpace(env[legacy] ?? '') && isNullOrWhiteSpace(env[name] ?? '')) {
      throw fail(`The environment variable ${legacy} is no longer read; rename ${legacy} to ${name}.`);
    }
  }
}

export function getPackageTransactionRoots() {
  assertPackageNoLegacyRootOverrides(['FIRSTBRAIN_TRANSACTION_ROOT', 'FIRSTBRAIN_BACKUP_ROOT']);
  const local = getLocalApplicationData();
  if (isNullOrWhiteSpace(local)) throw fail('LOCALAPPDATA is required for external transaction state.');
  const transactions = process.env.FIRSTBRAIN_TRANSACTION_ROOT ? process.env.FIRSTBRAIN_TRANSACTION_ROOT : path.join(local, EXTERNAL_STATE_FOLDER, 'transactions');
  const backups = process.env.FIRSTBRAIN_BACKUP_ROOT ? process.env.FIRSTBRAIN_BACKUP_ROOT : path.join(local, EXTERNAL_STATE_FOLDER, 'backups');
  return { transactions: canonicalPath(transactions), backups: canonicalPath(backups) };
}

/**
 * The pre-1.0 transaction root (`<LocalApplicationData>/KiloBrain/transactions`, or
 * FIRSTBRAIN_TEST_LEGACY_TRANSACTION_ROOT in tests). It is never written or migrated.
 */
export function getPackageLegacyTransactionRoot() {
  const override = process.env.FIRSTBRAIN_TEST_LEGACY_TRANSACTION_ROOT;
  if (!isNullOrWhiteSpace(override ?? '')) return canonicalPath(override);
  const local = getLocalApplicationData();
  if (isNullOrWhiteSpace(local)) return '';
  return canonicalPath(path.join(local, LEGACY_EXTERNAL_STATE_FOLDER, 'transactions'));
}

const TERMINAL_JOURNAL_STATUSES = Object.freeze(['Complete', 'RolledBack']);

/**
 * Read-only safety check of the pre-1.0 transaction root for this target's path key: the target lock
 * moved to the new root, so a 0.4.x tool still running against the vault would not be excluded by it.
 * Refuses when the legacy root holds an `update.lock` directory, or an install, update, or DEV
 * overlay journal (`install-*.json`, `update-*.json`, `dev-overlay.json`, `dev-overlay/NNNNNN.json`)
 * whose status is not Complete or RolledBack, or that cannot be read. Nothing there is ever written,
 * moved, or deleted.
 */
export function assertPackageLegacyTransactionRootIdle(targetRoot) {
  const legacyRoot = getPackageLegacyTransactionRoot();
  if (isNullOrWhiteSpace(legacyRoot) || !isDirectory(legacyRoot)) return;
  const folder = path.join(legacyRoot, getPackagePathKey(targetRoot));
  if (!isDirectory(folder)) return;
  const refuse = (detail) => fail(`The ${LEGACY_PACKAGE_DISPLAY_NAME} transaction root still records unfinished work for this vault (${detail}). Finish or roll it back with the ${LEGACY_PACKAGE_DISPLAY_NAME} tools that started it, or remove the stale entry by hand once no such tool is running.`);
  if (exists(path.join(folder, 'update.lock'))) throw refuse(`lock ${path.join(folder, 'update.lock')}`);
  const journals = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (/^(?:(?:install|update)-.+|dev-overlay)\.json$/iu.test(entry.name)) journals.push({ full: path.join(folder, entry.name), file: entry.isFile() });
  }
  const overlayFolder = path.join(folder, 'dev-overlay');
  if (isDirectory(overlayFolder)) {
    for (const entry of fs.readdirSync(overlayFolder, { withFileTypes: true })) {
      if (/^[0-9]{6}\.json$/u.test(entry.name)) journals.push({ full: path.join(overlayFolder, entry.name), file: entry.isFile() });
    }
  }
  for (const { full, file } of journals) {
    if (!file) throw refuse(`journal ${full} is not a regular file`);
    let status = '';
    try { status = psString(psGet(readPackageJson(full), 'status')); } catch { throw refuse(`journal ${full} is unreadable`); }
    if (!TERMINAL_JOURNAL_STATUSES.includes(status)) throw refuse(`journal ${full} has status '${status}'`);
  }
}

export function getPackageTransactionPath(targetRoot) {
  const roots = getPackageTransactionRoots();
  return path.join(roots.transactions, getPackagePathKey(targetRoot), `install-${PACKAGE_VERSION}.json`);
}

/** Creates the install journal and its backup folder; returns `{ path, data }`. */
export function newPackageTransaction(targetRoot) {
  const roots = getPackageTransactionRoots();
  const key = getPackagePathKey(targetRoot);
  const journalPath = path.join(roots.transactions, key, `install-${PACKAGE_VERSION}.json`);
  const backupPath = path.join(roots.backups, key, `${compactUtcStamp()}-${newGuidN()}`);
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  fs.mkdirSync(backupPath, { recursive: true });
  const transaction = {
    schemaVersion: 1,
    package: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    operation: 'install',
    target: getPackageCanonicalPath(targetRoot),
    status: 'Applying',
    startedUtc: dotnetUtcNow(),
    updatedUtc: dotnetUtcNow(),
    backupRoot: backupPath,
    createdFiles: [],
    createdDirectories: [],
  };
  writePackageJsonAtomic(journalPath, transaction);
  return { path: journalPath, data: transaction };
}

export function savePackageTransaction(transaction) {
  transaction.data.updatedUtc = dotnetUtcNow();
  writePackageJsonAtomic(transaction.path, transaction.data);
}

export function removePackageCreatedPaths(targetRoot, journal) {
  const createdFiles = [...psArray(psGet(journal, 'createdFiles'))].reverse();
  for (const relative of createdFiles) {
    const target = resolvePackageRelativePath(targetRoot, psString(relative));
    if (isFile(target)) fs.rmSync(target, { force: true });
  }
  const createdDirectories = [...psArray(psGet(journal, 'createdDirectories'))].reverse();
  for (const relative of createdDirectories) {
    const target = resolvePackageRelativePath(targetRoot, psString(relative));
    if (isDirectory(target) && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
  }
}

export function addPackageDirectoryTracked(targetRoot, directory, transaction) {
  const missing = [];
  let cursor = directory;
  while (!isDirectory(cursor)) {
    if (cursor === '') throw fail("Cannot bind argument to parameter 'LiteralPath' because it is an empty string.");
    if (!testPackagePathInside(targetRoot, cursor)) throw fail(`Directory escapes target: ${cursor}`);
    missing.push(cursor);
    cursor = parentPath(cursor);
  }
  const rootLength = getPackageCanonicalPath(targetRoot).length;
  for (let index = missing.length - 1; index >= 0; index -= 1) {
    fs.mkdirSync(missing[index]);
    const relative = missing[index].slice(rootLength + 1).replaceAll('\\', '/');
    transaction.data.createdDirectories.push(relative);
    savePackageTransaction(transaction);
  }
}

/**
 * Create-new copy, flushed to disk. `FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES` (tests only) writes that
 * many bytes and then fails, leaving a partial destination for rollback to remove.
 */
export function copyPackageFileCreateNew(source, destination) {
  let input = null;
  let output = null;
  try {
    input = openFile(source, 'r');
    output = openFile(destination, 'wx');
    if (!isNullOrWhiteSpace(process.env.FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES)) {
      const limit = psInt(process.env.FIRSTBRAIN_TEST_FAIL_COPY_AFTER_BYTES);
      if (limit < 1) throw fail('Test copy fault byte count must be positive.');
      const buffer = Buffer.alloc(limit);
      const read = fs.readSync(input, buffer, 0, limit, null);
      if (read > 0) { fs.writeSync(output, buffer, 0, read); fs.fsyncSync(output); }
      throw fail('Injected partial-copy failure.');
    }
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const read = fs.readSync(input, buffer, 0, buffer.length, null);
      if (read === 0) break;
      fs.writeSync(output, buffer, 0, read);
    }
    fs.fsyncSync(output);
  } finally {
    if (output !== null) fs.closeSync(output);
    if (input !== null) fs.closeSync(input);
  }
}

/** `.brain/managed/installed-manifest.json` content (JSON.stringify layout; only the schema is a contract). */
export function newPackageInstalledManifestContent(manifest) {
  const records = getPackageManagedEntries(manifest).map((entry) => ({
    path: psString(psGet(entry, 'installPath')),
    sha256: toLowerInvariant(psString(psGet(entry, 'sha256'))),
    size: psLong(psGet(entry, 'size')),
  }));
  const value = {
    schemaVersion: 1,
    package: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    installedAtUtc: dotnetUtcNow(),
    files: records,
  };
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Copies the install payload into an empty target under a journal; rolls back on any failure. The
 * configuration (.brain/config.json) is written as the payload bytes with `"language": <language>`
 * inserted after brainVersion, the harness flags of `harness`, and the installation choices of
 * `features` (getPackageInstallConfigBytes); the journal records all three (`choices`, when given,
 * is the journal's record of the feature choices, read again by Finalize). With `featureOffer` (an
 * object), Apply also creates .brain/runtime/state/feature-offer.json with that content before the
 * installed manifest, so the session-start feature offer for upgraded vaults never appears in a
 * fresh installation; the file is journaled like every created file and ignored by Git.
 */
export function invokePackageApplyFresh(packageRoot, targetRoot, manifest, { language = DEFAULT_REPLY_LANGUAGE, harness = DEFAULT_INSTALL_HARNESS, features = null, choices = null, featureOffer = null } = {}) {
  if (!testPackageLanguageName(language)) throw fail(`Invalid reply language '${psString(language)}': use a language name such as English or Turkish.`);
  if (!Object.hasOwn(INSTALL_HARNESSES, psString(harness))) throw fail(`Invalid harness '${psString(harness)}': use claude, kilo, or both.`);
  const transaction = newPackageTransaction(targetRoot);
  transaction.data.language = language;
  transaction.data.harness = harness;
  if (choices !== null && choices !== undefined) transaction.data.choices = choices;
  savePackageTransaction(transaction);
  try {
    for (const entry of getPackageInstallEntries(manifest)) {
      const relative = psString(psGet(entry, 'installPath'));
      if (psContains(VERSION_MARKER_NAMES, relative)) throw fail('Version marker must never be part of the copy payload.');
      const source = resolvePackageRelativePath(packageRoot, psString(psGet(entry, 'path')));
      const destination = resolvePackageRelativePath(targetRoot, relative);
      if (exists(destination)) throw fail(`No-overwrite collision: ${relative}`);
      addPackageDirectoryTracked(targetRoot, parentPath(destination), transaction);
      transaction.data.createdFiles.push(relative);
      savePackageTransaction(transaction);
      if (relative === CONFIG_RELATIVE_PATH) {
        const sourceBytes = fs.readFileSync(source);
        if (psNe(sha256Bytes(sourceBytes), toLowerInvariant(psString(psGet(entry, 'sha256'))))) throw fail(`Release configuration failed SHA-256 verification: ${relative}`);
        const configured = getPackageInstallConfigBytes(sourceBytes, { language, harness, features });
        const descriptor = openFile(destination, 'wx');
        try {
          fs.writeSync(descriptor, configured);
          fs.fsyncSync(descriptor);
        } finally {
          fs.closeSync(descriptor);
        }
        if (psNe(getPackageSha256(destination), sha256Bytes(configured))) throw fail(`Written configuration failed SHA-256 verification: ${relative}`);
        continue;
      }
      copyPackageFileCreateNew(source, destination);
      if (psNe(getPackageSha256(destination), toLowerInvariant(psString(psGet(entry, 'sha256'))))) throw fail(`Copied file failed SHA-256 verification: ${relative}`);
    }

    if (featureOffer !== null && featureOffer !== undefined) {
      const offerPath = resolvePackageRelativePath(targetRoot, FEATURE_OFFER_RELATIVE_PATH);
      if (exists(offerPath)) throw fail(`No-overwrite collision: ${FEATURE_OFFER_RELATIVE_PATH}`);
      addPackageDirectoryTracked(targetRoot, parentPath(offerPath), transaction);
      transaction.data.createdFiles.push(FEATURE_OFFER_RELATIVE_PATH);
      savePackageTransaction(transaction);
      const descriptor = openFile(offerPath, 'wx');
      try {
        fs.writeSync(descriptor, Buffer.from(`${JSON.stringify(featureOffer, null, 2)}\n`, 'utf8'));
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    }

    const installedRelative = INSTALLED_MANIFEST_RELATIVE_PATH;
    const installedPath = resolvePackageRelativePath(targetRoot, installedRelative);
    if (exists(installedPath)) throw fail(`No-overwrite collision: ${installedRelative}`);
    transaction.data.createdFiles.push(installedRelative);
    savePackageTransaction(transaction);
    const bytes = Buffer.from(newPackageInstalledManifestContent(manifest), 'utf8');
    const descriptor = openFile(installedPath, 'wx');
    try {
      fs.writeSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    transaction.data.status = 'Applied';
    savePackageTransaction(transaction);
    return transaction;
  } catch (error) {
    const failure = error?.message ?? String(error);
    try {
      removePackageCreatedPaths(targetRoot, transaction.data);
      transaction.data.status = 'RolledBack';
      transaction.data.error = failure;
      savePackageTransaction(transaction);
    } catch (rollbackError) {
      transaction.data.status = 'RollbackFailed';
      transaction.data.error = failure;
      transaction.data.rollbackError = rollbackError?.message ?? String(rollbackError);
      savePackageTransaction(transaction);
    }
    throw fail(failure);
  }
}

/** Removes only the created paths a prior Applying/RollbackFailed install journal recorded. */
export function invokePackageRecoverInstall(targetRoot, { write = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const journalPath = getPackageTransactionPath(targetRoot);
  if (!isFile(journalPath)) throw fail('No prior install transaction journal exists for this current directory.');
  const journal = readPackageJson(journalPath);
  if (psNe(psGet(journal, 'target'), getPackageCanonicalPath(targetRoot))) throw fail('Transaction journal target does not match the current directory.');
  const status = psGet(journal, 'status');
  if (!psContains(['Applying', 'RollbackFailed'], psString(status))) throw fail(`Transaction status '${psString(status)}' is not recoverable by rollback.`);
  removePackageCreatedPaths(targetRoot, journal);
  psSet(journal, 'status', 'RolledBack');
  psSet(journal, 'updatedUtc', dotnetUtcNow());
  writePackageJsonAtomic(journalPath, journal);
  write(`Recovered prior transaction by removing only its recorded created paths: ${journalPath}`);
}

export function setPackageTransactionStatus(targetRoot, status) {
  const journalPath = getPackageTransactionPath(targetRoot);
  if (!isFile(journalPath)) return;
  const journal = readPackageJson(journalPath);
  psSet(journal, 'status', status);
  psSet(journal, 'updatedUtc', dotnetUtcNow());
  writePackageJsonAtomic(journalPath, journal);
}

// ---------------------------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------------------------

/** `{ exitCode, output }`; see runGit in compat.mjs for the error contract. */
export function invokePackageGit(root, args, allowedExitCodes = [0]) {
  return runGit(root, args, allowedExitCodes);
}

/**
 * Optional git.backup in .brain/config.json. Mirrors isValidBackupConfig in the payload
 * lib/validate.mjs and testBrainBackupConfiguration in the payload doctor's brain-common.mjs.
 */
export function testPackageBackupConfiguration(backup) {
  if (!isPsObject(backup)) return false;
  const names = psKeys(backup);
  if (names.length !== 4) return false;
  for (const name of ['enabled', 'remote', 'url', 'pushAfterCheckpoint']) { if (!names.includes(name)) return false; }
  const enabled = psGet(backup, 'enabled');
  const remote = psGet(backup, 'remote');
  const url = psGet(backup, 'url');
  if (typeof enabled !== 'boolean' || typeof psGet(backup, 'pushAfterCheckpoint') !== 'boolean' || typeof remote !== 'string' || typeof url !== 'string') return false;
  if (!BACKUP_REMOTE_NAME.test(remote) || remote.includes('..') || remote.endsWith('.') || remote.endsWith('.lock')) return false;
  if (url.length === 0) return enabled === false;
  if (url.length > 2048 || BACKUP_URL_CONTROL.test(url)) return false;
  return BACKUP_URL_PATTERNS.some((pattern) => pattern.test(url));
}

export function getPackageBackupConfigFailures(config) {
  const git = config === null || config === undefined ? null : psProperty(config, 'git');
  if (git === null || !isPsObject(git.value)) return [];
  const backup = psProperty(git.value, 'backup');
  if (backup === null || testPackageBackupConfiguration(backup.value)) return [];
  return ['git backup policy'];
}

/**
 * Optional top-level secrets block in .brain/config.json: absent, or exactly `{ mode }` with mode
 * `block` or `vault` (case-sensitive), like assertAcceptedConfig in the payload lib/validate.mjs and
 * the doctor's accepted-configuration check.
 */
export function testPackageSecretsConfiguration(secrets) {
  if (!isPsObject(secrets)) return false;
  const names = psKeys(secrets);
  if (names.length !== 1 || names[0] !== 'mode') return false;
  const mode = psGet(secrets, 'mode');
  return typeof mode === 'string' && (mode === 'block' || mode === 'vault');
}

const MAINTENANCE_RANGES = Object.freeze({ rulesWarnBytes: [1024, 10485760], inboxMaxAgeDays: [1, 3650], catchUpSessionsPerRun: [1, 50] });

/**
 * Optional top-level `maintenance`: absent, or an object whose every property is one of
 * rulesWarnBytes, inboxMaxAgeDays, and catchUpSessionsPerRun with an integer in its range (the rule
 * of isValidMaintenanceConfig in lib/validate.mjs and testBrainMaintenanceConfiguration in the doctor).
 */
export function getPackageMaintenanceConfigFailures(config) {
  const property = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'maintenance');
  if (property === null) return [];
  const value = property.value;
  const valid = property.name === 'maintenance' && isPsObject(value) && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => Object.hasOwn(MAINTENANCE_RANGES, key)
      && Number.isInteger(item) && item >= MAINTENANCE_RANGES[key][0] && item <= MAINTENANCE_RANGES[key][1]);
  return valid ? [] : ['maintenance thresholds'];
}

/**
 * Optional top-level `search`: absent, or an object whose only property is the boolean autoContext
 * (the rule of isValidSearchConfig in lib/validate.mjs and testBrainSearchConfiguration in the doctor).
 */
export function getPackageSearchConfigFailures(config) {
  const property = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'search');
  if (property === null) return [];
  const value = property.value;
  const valid = property.name === 'search' && isPsObject(value) && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => key === 'autoContext' && typeof item === 'boolean');
  return valid ? [] : ['search settings'];
}

const REVIEW_INTEGERS = Object.freeze({ intervalDays: [7, 365], windowHours: [1, 168], firstRunDays: [1, 365] });
const REVIEW_MODEL = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9-]+)(?:\[1m\])?$/u;

/**
 * Optional top-level `review` (the monthly brain-review): absent, or an object holding only the
 * accepted properties with valid values (the rule of isValidReviewConfig in lib/validate.mjs and
 * testBrainReviewConfiguration in the doctor).
 */
export function getPackageReviewConfigFailures(config) {
  const property = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'review');
  if (property === null) return [];
  const value = property.value;
  const valid = property.name === 'review' && isPsObject(value) && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => {
      if (key === 'enabled' || key === 'checkpointBeforeApply') return typeof item === 'boolean';
      if (Object.hasOwn(REVIEW_INTEGERS, key)) return Number.isInteger(item) && item >= REVIEW_INTEGERS[key][0] && item <= REVIEW_INTEGERS[key][1];
      if (key === 'proposeModel' || key === 'verifyModel') return typeof item === 'string' && REVIEW_MODEL.test(item);
      if (key === 'effort') return ['low', 'medium', 'high', 'xhigh', 'max'].includes(item);
      if (key === 'fiveHourLimit' || key === 'weeklyLimit') return typeof item === 'number' && Number.isFinite(item) && item > 0 && item <= 100;
      if (key === 'estimatedWeeklyPercent') return typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 100;
      if (key === 'gateCommand') {
        return Array.isArray(item) && item.length >= 1 && item.length <= 32
          && item.every((part) => typeof part === 'string' && part.length >= 1 && part.length <= 2048 && !/[\u0000-\u001f\u007f]/u.test(part));
      }
      return false;
    });
  return valid ? [] : ['review settings'];
}

/**
 * Optional top-level `keepWarm` (the brain-keepwarm skill's limits): absent, or an object holding only
 * the accepted properties with valid values (the rule of isValidKeepWarmConfig in lib/validate.mjs and
 * testBrainKeepWarmConfiguration in the doctor).
 */
export function getPackageKeepWarmConfigFailures(config) {
  const property = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'keepWarm');
  if (property === null) return [];
  const value = property.value;
  const limit = (item, max) => item === null || (typeof item === 'number' && Number.isFinite(item) && item > 0 && item <= max);
  const valid = property.name === 'keepWarm' && isPsObject(value) && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => {
      if (key === 'maxHours') return limit(item, 720);
      if (key === 'weeklyLimitPercent') return limit(item, 100);
      if (key === 'wakeBeforeExpiryMinutes') return typeof item === 'number' && Number.isFinite(item) && item >= 1 && item <= 30;
      if (key === 'pollSeconds') return Number.isInteger(item) && item >= 5 && item <= 300;
      return false;
    });
  return valid ? [] : ['keep-warm settings'];
}

export function getPackageSecretsConfigFailures(config) {
  const secrets = config === null || config === undefined || !isPsObject(config) ? null : psProperty(config, 'secrets');
  if (secrets === null || testPackageSecretsConfiguration(secrets.value)) return [];
  return ['secrets policy'];
}

/**
 * The Brain-root remote policy: no remote, unless the target's .brain/config.json enables git.backup;
 * then only that remote, with exactly the configured URL and no separate push URL. A missing backup
 * remote is accepted (the next checkpoint adds it). Messages never print a URL.
 */
export function assertPackageNoRemote(targetRoot, { allowMissingRepository = false } = {}) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  if (!isDirectory(joinRelative(root, '.git'))) {
    if (allowMissingRepository) return;
    throw fail('Local Git repository is missing.');
  }
  const remotes = invokePackageGit(root, ['remote']).output.split(CRLF_SPLIT).map((line) => netTrim(line)).filter((line) => line.length > 0);
  if (remotes.length === 0) return;
  let backup = null;
  const configPath = joinRelative(root, '.brain/config.json');
  if (isFile(configPath)) {
    let config = null;
    try { config = readPackageJson(configPath); } catch { config = null; }
    const git = config === null ? null : psProperty(config, 'git');
    if (git !== null && isPsObject(git.value)) {
      const property = psProperty(git.value, 'backup');
      if (property !== null && testPackageBackupConfiguration(property.value) && psGet(property.value, 'enabled') === true) backup = property.value;
    }
  }
  if (backup === null) throw fail(`Git remotes are forbidden: ${remotes.join(', ')}`);
  const remoteName = psString(psGet(backup, 'remote'));
  const others = remotes.filter((remote) => psCne(remote, remoteName));
  if (others.length > 0) throw fail(`Git remotes other than the configured backup remote are forbidden: ${others.join(', ')}`);
  const urls = invokePackageGit(root, ['config', '--get-all', `remote.${remoteName}.url`], [0, 1]).output.split(CRLF_SPLIT).filter((line) => line.length > 0);
  if (urls.length !== 1 || psCne(urls[0], psString(psGet(backup, 'url')))) throw fail(`The URL of the backup remote ${remoteName} differs from git.backup.url.`);
  const pushUrls = invokePackageGit(root, ['config', '--get-all', `remote.${remoteName}.pushurl`], [0, 1]).output;
  if (!isNullOrWhiteSpace(pushUrls)) throw fail(`The backup remote ${remoteName} must not set a separate push URL.`);
}

const boundaryModules = new Map();

/**
 * Runs assertBrainHybridWorkspaceBoundary(root) from the target's installed runtime helper
 * (.brain/runtime/doctor/brain-common.mjs). A changed helper file is imported again.
 */
export async function assertPackageHybridWorkspaceBoundary(targetRoot) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  const helper = resolvePackageRelativePath(root, HYBRID_BOUNDARY_HELPER_RELATIVE_PATH);
  if (!isFile(helper)) throw fail('Hybrid workspace validation requires the installed runtime helper.');
  const url = `${pathToFileURL(helper).href}?sha256=${getPackageSha256(helper)}`;
  if (!boundaryModules.has(url)) boundaryModules.set(url, import(url));
  const module = await boundaryModules.get(url);
  if (typeof module.assertBrainHybridWorkspaceBoundary !== 'function') throw fail('Hybrid workspace validation requires the installed runtime helper.');
  await module.assertBrainHybridWorkspaceBoundary(root);
}

export function assertPackageBaselineVersion(targetRoot) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  if (!exists(joinRelative(root, '.git'))) throw fail('Finalized version marker requires a local Git repository.');
  const committedVersion = netTrim(invokePackageGit(root, ['show', `HEAD:${VERSION_MARKER_NAME}`]).output);
  if (psNe(committedVersion, PACKAGE_VERSION)) throw fail(`HEAD:${VERSION_MARKER_NAME} does not match the finalized marker.`);
}

export function assertPackageNoSensitiveStaged(targetRoot) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  const staged = invokePackageGit(root, ['diff', '--cached', '--name-only']).output;
  const unsafe = staged.split(CRLF_SPLIT).filter((line) => SENSITIVE_STAGED_PATH.test(line));
  if (unsafe.length > 0) {
    invokePackageGit(root, ['reset']);
    throw fail(`Sensitive paths would be committed: ${unsafe.join(', ')}`);
  }
}

// Sort-Object -Unique: culture-aware, case-insensitive order; equal strings collapse.
const CULTURE_SORT = new Intl.Collator('en-US', { sensitivity: 'accent' });

function sortUniqueCultureInsensitive(values) {
  const sorted = [...values].sort((left, right) => CULTURE_SORT.compare(left, right));
  return sorted.filter((value, index) => index === 0 || CULTURE_SORT.compare(sorted[index - 1], value) !== 0);
}

/**
 * Creates the fresh-install baseline commit of exactly the applied payload plus the version-marker
 * blob, then writes `.firstbrain-version` last (temporary file + create-only move). Returns the commit.
 */
export async function invokePackageFinalizeGit(packageRoot, targetRoot) {
  const root = psMandatoryString(targetRoot, 'TargetRoot');
  const packagePath = psMandatoryString(packageRoot, 'PackageRoot');
  if (!isDirectory(joinRelative(root, '.git'))) invokePackageGit(root, ['init', '-q']);
  assertPackageNoRemote(root);
  const headProbe = invokePackageGit(root, ['rev-parse', '--verify', 'HEAD'], [0, 128]);
  if (headProbe.exitCode === 0) throw fail('Fresh-install Finalize refuses a pre-existing Git commit.');
  const existingRefs = netTrim(invokePackageGit(root, ['for-each-ref', '--format=%(refname)']).output);
  if (!isNullOrWhiteSpace(existingRefs)) throw fail('Fresh-install Finalize refuses pre-existing Git refs.');
  const stagedBefore = netTrim(invokePackageGit(root, ['diff', '--cached', '--name-only']).output);
  if (!isNullOrWhiteSpace(stagedBefore)) throw fail('Fresh-install Finalize refuses a pre-existing staged index.');
  await assertPackageHybridWorkspaceBoundary(root);
  const manifest = getPackageReleaseManifest(packagePath);
  const expectedPaths = sortUniqueCultureInsensitive([
    ...getPackageInstallEntries(manifest).map((entry) => psString(psGet(entry, 'installPath'))),
    INSTALLED_MANIFEST_RELATIVE_PATH,
  ]);
  // Keys compare case-insensitively.
  const expected = new Set(expectedPaths.map((value) => toLowerInvariant(value)));
  const untracked = invokePackageGit(root, ['-c', 'core.safecrlf=false', '-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard']).output
    .split(CRLF_SPLIT).filter((line) => !isNullOrWhiteSpace(line) && !/^warning: in the working copy of /iu.test(line));
  const unexpected = untracked.filter((line) => !expected.has(toLowerInvariant(line)));
  const missing = expectedPaths.filter((value) => !psContains(untracked, value));
  if (unexpected.length > 0 || missing.length > 0) {
    throw fail(`Fresh-install Finalize found files outside the exact applied payload or a missing payload path. Unexpected: ${unexpected.join(', ')}; missing: ${missing.join(', ')}`);
  }
  invokePackageGit(root, ['-c', 'core.safecrlf=false', 'add', '--', ...expectedPaths]);
  const stagedPayload = invokePackageGit(root, ['diff', '--cached', '--name-only']).output.split(CRLF_SPLIT).filter((line) => !isNullOrWhiteSpace(line));
  const unexpectedStaged = stagedPayload.filter((line) => !expected.has(toLowerInvariant(line)));
  const missingStaged = expectedPaths.filter((value) => !psContains(stagedPayload, value));
  if (unexpectedStaged.length > 0 || missingStaged.length > 0) {
    throw fail(`Fresh-install payload staging differs from the exact manifest. Unexpected: ${unexpectedStaged.join(', ')}; missing: ${missingStaged.join(', ')}`);
  }
  await assertPackageHybridWorkspaceBoundary(root);
  assertPackageNoSensitiveStaged(root);

  const versionSource = resolvePackageRelativePath(packagePath, FINALIZE_VERSION_RELATIVE_PATH);
  const blobOutput = invokePackageGit(root, ['hash-object', '-w', versionSource]).output;
  const blob = blobOutput.split(CRLF_SPLIT).filter((line) => GIT_OBJECT_ID.test(line)).slice(-1)[0] ?? '';
  if (!GIT_OBJECT_ID.test(blob)) throw fail('Git did not return a valid version blob hash.');
  invokePackageGit(root, ['update-index', '--add', '--cacheinfo', `100644,${blob},${VERSION_MARKER_NAME}`]);

  const diff = invokePackageGit(root, ['diff', '--cached', '--quiet'], [0, 1]);
  if (diff.exitCode === 1) {
    invokePackageGit(root, ['-c', `user.name=${PACKAGE_DISPLAY_NAME} Installer`, '-c', `user.email=${PACKAGE_NAME}@localhost`, 'commit', '-q', '-m', `Install ${PACKAGE_DISPLAY_NAME} ${PACKAGE_VERSION} baseline`]);
  }
  const commit = netTrim(invokePackageGit(root, ['rev-parse', 'HEAD']).output);
  const committedVersion = netTrim(invokePackageGit(root, ['show', `HEAD:${VERSION_MARKER_NAME}`]).output);
  if (psNe(committedVersion, PACKAGE_VERSION)) throw fail('Baseline commit does not contain the expected version marker.');

  const preMarkerStatus = invokePackageGit(root, ['status', '--porcelain']).output.split(CRLF_SPLIT).filter((line) => line.length > 0);
  const unexpectedStatus = preMarkerStatus.filter((line) => psNe(line, `D ${VERSION_MARKER_NAME}`));
  if (unexpectedStatus.length > 0 || preMarkerStatus.filter((line) => psEq(line, `D ${VERSION_MARKER_NAME}`)).length !== 1) {
    throw fail(`Working tree has unexpected changes before the final version-marker write: ${preMarkerStatus.join('; ')}`);
  }

  const versionDestination = joinRelative(root, VERSION_MARKER_NAME);
  if (exists(versionDestination)) throw fail('Version marker appeared before finalization completed.');
  const temporary = joinRelative(root, `${VERSION_MARKER_NAME}.${newGuidN()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${PACKAGE_VERSION}\n`, 'utf8');
    renameNoReplace(temporary, versionDestination);
  } finally {
    if (exists(temporary)) fs.rmSync(temporary, { force: true });
  }
  return commit;
}


/**
 * Refuses a command-line option given more than once (the last one would otherwise silently win). `name` is the normalized option name, '' when the
 * argument is not an option (the caller reports that as an unknown argument).
 */
export function rejectRepeatedArgument(seen, name, argument) {
  if (!name) return;
  if (seen.has(name)) throw new Error(`The option --${name} is given more than once: ${argument}`);
  seen.add(name);
}
