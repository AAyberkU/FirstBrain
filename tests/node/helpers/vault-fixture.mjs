// Builds installed FirstBrain fixture vaults for the doctor and checkpoint tests: the release payload
// plus src/firstbrain.mjs copied to their install paths, an installed manifest for the
// package-managed paths, the finalized version marker, and a baseline commit with
// fixed dates. Also provides Kilo and Claude Code CLI mocks and helpers to run the vault scripts.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SOURCE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
export const PAYLOAD = path.join(SOURCE_ROOT, 'release', 'payload');
export const PACKAGE_VERSION = readFileSync(path.join(SOURCE_ROOT, 'release', 'finalize', '.firstbrain-version'), 'utf8').trim();
const FIXED_DATE = '2026-01-02T03:04:05Z';

export const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@localhost',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@localhost',
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
};

// Environment variables the source test runner clears; tests never inherit the developer's harness.
export const CLEARED_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PROJECT_DIR', 'KILO_PURE', 'KILO_CONFIG', 'KILO_CONFIG_CONTENT',
  'KILO_CONFIG_DIR', 'KILO_DISABLE_PROJECT_CONFIG', 'FIRSTBRAIN_INTERNAL', 'FIRSTBRAIN_TEST_KILO_EXE',
  'FIRSTBRAIN_TEST_CLAUDE_EXE', 'FIRSTBRAIN_TEST_USAGE_FILE', 'FIRSTBRAIN_TEST_GH_EXE', 'FIRSTBRAIN_TEST_SCHEDULER_LOG', 'KILO_BRAIN_INTERNAL', 'KILO_BRAIN_TEST_KILO_EXE', 'KILO_BRAIN_TEST_CLAUDE_EXE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE',
];

// Safe defaults every test process gets unless a test passes its own value: the GitHub CLI is
// "not installed" (a missing FIRSTBRAIN_TEST_GH_EXE file), and OS schedule registration only appends
// to a log file (the null device unless a test names its own) instead of touching Task Scheduler,
// launchd, or crontab. So no test, and no installer
// run with the default (all features on) choices, ever reaches the real gh or the real scheduler.
export const TEST_SAFE_ENV = Object.freeze({
  FIRSTBRAIN_TEST_GH_EXE: path.join(os.tmpdir(), 'firstbrain-test-gh-not-installed.mjs'),
  FIRSTBRAIN_TEST_SCHEDULER_LOG: os.devNull,
});

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of CLEARED_ENV) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === name) delete env[key];
  }
  return { ...env, ...TEST_SAFE_ENV, ...extra };
}

export function managedInstallPath(installPath) {
  if (installPath === 'AGENTS.md' || installPath === 'CLAUDE.md') return true;
  return ['.kilo/', '.claude/', '.brain/runtime/', '.brain/managed/'].some((prefix) => installPath.startsWith(prefix));
}

function walk(directory, base = directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return files;
}

export function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function git(root, args, options = {}) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: cleanEnv({ ...GIT_ENV, ...(options.env ?? {}) }),
  });
  if (!options.allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stdout}${result.stderr}`);
  return result;
}

// A new directory under the OS temp directory, in its physical form (macOS /var is a link to
// /private/var, and the reparse checks refuse links above a vault path they were not given as root).
export function tempDirectory(prefix = 'firstbrain-node-') {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// Recursive copy of regular files and directories built on readdir/mkdir/copyFile. fs.cpSync garbles
// non-ASCII destination paths on Node 24 for Windows (for example a Turkish user name in %TEMP%).
// A single file source copies to the target file path.
export function copyTree(source, target) {
  if (statSync(source).isFile()) {
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
    return target;
  }
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
    else throw new Error(`copyTree copies only files and directories: ${from}`);
  }
  return target;
}

export function writeText(root, relative, text) {
  const target = path.join(root, ...relative.split('/'));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
  return target;
}

export function writeJson(root, relative, value) {
  return writeText(root, relative, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(root, relative) {
  return JSON.parse(readFileSync(path.join(root, ...relative.split('/')), 'utf8'));
}

// An installed, finalized fixture vault (the state install.mjs Plan/Apply/Verify/Finalize leaves).
// `harness` is the install.mjs --harness selection written into .brain/config.json: 'both' (the
// default here, so the doctor and plugin tests cover both harnesses), 'claude' (the installer's
// default and the release payload's own setting), or 'kilo'.
export const FIXTURE_HARNESSES = Object.freeze({
  claude: Object.freeze({ kilo: false, claudeCode: true }),
  kilo: Object.freeze({ kilo: true, claudeCode: false }),
  both: Object.freeze({ kilo: true, claudeCode: true }),
});

export function createInstalledVault(target = tempDirectory('firstbrain-vault-'), { harness = 'both' } = {}) {
  mkdirSync(target, { recursive: true });
  copyTree(PAYLOAD, target);
  const enabled = FIXTURE_HARNESSES[harness];
  if (!enabled) throw new Error(`Unknown fixture harness: ${harness}`);
  updateConfig(target, (config) => {
    config.harnesses.kilo.enabled = enabled.kilo;
    config.harnesses.claudeCode.enabled = enabled.claudeCode;
  });
  copyTree(path.join(SOURCE_ROOT, 'src', 'firstbrain.mjs'), path.join(target, '.kilo', 'plugin', 'firstbrain.mjs'));
  const files = walk(target)
    .filter(managedInstallPath)
    .sort()
    .map((relative) => {
      const full = path.join(target, ...relative.split('/'));
      return { path: relative, sha256: sha256(full), size: statSync(full).size };
    });
  writeJson(target, '.brain/managed/installed-manifest.json', {
    schemaVersion: 1,
    package: 'firstbrain',
    version: PACKAGE_VERSION,
    installedAtUtc: '2026-01-02T03:04:05.0000000Z',
    files,
  });
  writeText(target, '.firstbrain-version', `${PACKAGE_VERSION}\n`);
  git(target, ['init', '-q']);
  git(target, ['-c', 'core.autocrlf=false', 'add', '-A']);
  git(target, ['-c', 'user.name=FirstBrain Installer', '-c', 'user.email=firstbrain@localhost', 'commit', '-q', '-m', `Install FirstBrain ${PACKAGE_VERSION} baseline`]);
  return target;
}

export function copyVault(source, target = tempDirectory('firstbrain-vault-copy-')) {
  return copyTree(source, target);
}

// A link at `link` whose target directory is created and then removed. `type` 'junction' makes a
// Windows mount point (like `mklink /J`, no privilege needed) and a plain symbolic link elsewhere;
// 'dir' makes a directory symbolic link (Windows needs Developer Mode or elevation). Returns false
// when the link cannot be created on this machine.
export function createDanglingLink(link, type = 'junction') {
  const target = `${link}.target`;
  mkdirSync(target, { recursive: true });
  try { symlinkSync(target, link, type); }
  catch (error) {
    rmSync(target, { recursive: true, force: true });
    if (error.code === 'EPERM' || error.code === 'EACCES') return false;
    throw error;
  }
  rmSync(target, { recursive: true, force: true });
  return true;
}

export function removeDirectory(directory) {
  if (directory) rmSync(directory, { recursive: true, force: true });
}

// Kilo CLI mock (cross-platform .mjs, run with node through the FIRSTBRAIN_TEST_KILO_EXE rule).
export function writeKiloMock(directory, { version = '7.8.1', models, failConfig = false, name = 'kilo-mock.mjs' } = {}) {
  const catalog = models ?? ['openai/gpt-6-luna', 'openai/gpt-6-sol', 'openai/gpt-5.6-luna', 'openai/gpt-5.6-sol', 'kilo/~openai/gpt-mini-latest', 'kilo/~openai/gpt-latest'];
  const file = path.join(directory, name);
  writeFileSync(file, [
    'const args = process.argv.slice(2);',
    `if (args[0] === '--version') { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0); }`,
    `if (args[0] === 'models') { process.stdout.write(${JSON.stringify(`${catalog.join('\n')}\n`)}); process.exit(0); }`,
    `if (args[0] === 'config') process.exit(${failConfig ? 1 : 0});`,
    'process.exit(1);',
    '',
  ].join('\n'), 'utf8');
  return file;
}

// Kilo CLI mock as a Windows batch file (exercises the cmd.exe spawning rule for .cmd shims).
export function writeKiloCmdMock(directory, { version = '7.8.1', models, failConfig = false, name = 'kilo-mock.cmd' } = {}) {
  const catalog = models ?? ['openai/gpt-6-luna', 'openai/gpt-6-sol', 'openai/gpt-5.6-luna', 'openai/gpt-5.6-sol', 'kilo/~openai/gpt-mini-latest', 'kilo/~openai/gpt-latest'];
  const echo = catalog.map((model) => `echo ${model}`).join('\r\n');
  const content = `@echo off\r\nif "%1"=="--version" (\r\n  echo ${version}\r\n  exit /b 0\r\n)\r\nif "%1"=="models" (\r\n  ${echo}\r\n  exit /b 0\r\n)\r\nif "%1"=="config" exit /b ${failConfig ? 1 : 0}\r\nexit /b 1\r\n`;
  const file = path.join(directory, name);
  writeFileSync(file, content, 'ascii');
  return file;
}

// Claude Code CLI mock (FIRSTBRAIN_TEST_CLAUDE_EXE .mjs overrides run with node).
export function writeClaudeMock(directory, { versionLine = '2.1.285 (Claude Code)', exitCode = 0, name = 'claude-mock.mjs' } = {}) {
  const file = path.join(directory, name);
  writeFileSync(file, [
    'const args = process.argv.slice(2);',
    "if (args.length === 1 && args[0] === '--version') {",
    `  process.stdout.write(${JSON.stringify(`${versionLine}\n`)});`,
    `  process.exit(${exitCode});`,
    '}',
    "process.stderr.write('mock claude: unsupported invocation\\n');",
    'process.exit(1);',
    '',
  ].join('\n'), 'utf8');
  return file;
}

// GitHub CLI mock (FIRSTBRAIN_TEST_GH_EXE .mjs overrides run with node). Its state is a JSON file:
// { authenticated, login, protocol, repos: { "<owner>/<name>": { visibility } }, failCreate, failView };
// `repo create` adds a PRIVATE repository to it. Every call is appended to `<state>.log` as JSON.
export function writeGhMock(directory, state = {}, { name = 'gh-mock.mjs' } = {}) {
  const file = path.join(directory, name);
  const statePath = path.join(directory, `${name}.state.json`);
  writeFileSync(statePath, `${JSON.stringify({ authenticated: true, login: 'octo-user', protocol: 'https', repos: {}, ...state }, null, 2)}\n`, 'utf8');
  writeFileSync(file, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    `const statePath = ${JSON.stringify(statePath)};`,
    'const args = process.argv.slice(2);',
    "appendFileSync(`${statePath}.log`, `${JSON.stringify(args)}\\n`);",
    "const state = JSON.parse(readFileSync(statePath, 'utf8'));",
    "const out = (text, code = 0) => { process.stdout.write(text); process.exit(code); };",
    "const err = (text, code = 1) => { process.stderr.write(text); process.exit(code); };",
    "const [a, b] = args;",
    "if (a === '--version') out('gh version 2.99.0 (mock)\\n');",
    "if (a === 'auth' && b === 'status') state.authenticated ? out('Logged in to github.com\\n') : err('You are not logged into any GitHub hosts.\\n');",
    "if (a === 'api' && b === 'user') state.authenticated ? out(`${state.login}\\n`) : err('HTTP 401\\n');",
    "if (a === 'config' && b === 'get') out(`${state.protocol}\\n`);",
    "if (a === 'repo' && b === 'view') {",
    "  if (state.failView) err('error connecting to api.github.com\\n');",
    "  const repo = state.repos[args[2]];",
    "  if (!repo) err(`GraphQL: Could not resolve to a Repository with the name '${args[2]}'. (repository)\\n`);",
    "  const [owner, nameOnly] = args[2].split('/');",
    "  out(JSON.stringify({ visibility: repo.visibility, url: `https://github.com/${owner}/${nameOnly}`, sshUrl: `git@github.com:${owner}/${nameOnly}.git` }) + '\\n');",
    "}",
    "if (a === 'repo' && b === 'create') {",
    "  if (state.failCreate) err('HTTP 422: name already exists on this account\\n');",
    "  if (!args.includes('--private')) err('mock gh: only private repositories are expected\\n');",
    "  state.repos[args[2]] = { visibility: 'PRIVATE' };",
    "  writeFileSync(statePath, JSON.stringify(state));",
    "  out(`https://github.com/${args[2]}\\n`);",
    "}",
    "err(`mock gh: unsupported invocation ${JSON.stringify(args)}\\n`);",
    '',
  ].join('\n'), 'utf8');
  return { file, statePath, log: `${statePath}.log` };
}

export function writePluginHealth(root, overrides = {}) {
  return writeJson(root, '.brain/runtime/state/plugin-health.json', {
    schemaVersion: 1, plugin: 'firstbrain', version: PACKAGE_VERSION, status: 'healthy', code: 'READY', stage: 'startup',
    updatedAt: new Date().toISOString(), lastFailure: null, ...overrides,
  });
}

export function writeClaudeHealth(root, overrides = {}) {
  return writeJson(root, '.brain/runtime/state/claude-health.json', {
    schemaVersion: 1, adapter: 'firstbrain-claude', version: PACKAGE_VERSION, status: 'healthy', code: 'READY', stage: 'session-start',
    updatedAt: new Date().toISOString(), lastFailure: null, ...overrides,
  });
}

export function updateConfig(root, mutate) {
  const config = readJson(root, '.brain/config.json');
  mutate(config);
  writeJson(root, '.brain/config.json', config);
  return config;
}

export function runNodeScript(root, relativeScript, args = [], env = {}) {
  const result = spawnSync(process.execPath, [path.join(root, ...relativeScript.split('/')), ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    env: cleanEnv(env),
  });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}` };
}

export function runDoctor(root, args = ['--mode', 'verify'], env = {}) {
  return runNodeScript(root, '.brain/managed/scripts/brain-doctor.mjs', args, env);
}

export function runCheckpoint(root, args, env = {}) {
  return runNodeScript(root, '.brain/managed/scripts/brain-checkpoint.mjs', args, env);
}

// The doctor row for a check: "<Check> <STATUS> <detail...>" with continuation lines joined.
export function doctorRow(output, check) {
  const found = doctorRows(output).find((item) => item.check === check);
  if (!found) throw new Error(`Doctor output has no row for '${check}':\n${output}`);
  return found;
}

// All rows (check, status, detail) of a doctor table, continuation lines joined with '\n'.
export function doctorRows(output) {
  const lines = String(output).replace(/\r\n/gu, '\n').split('\n');
  const underline = lines.findIndex((line) => /^-----\s+------\s+------/u.test(line));
  if (underline < 0) return [];
  const header = lines[underline - 1];
  const statusStart = header.indexOf('Status');
  const detailStart = header.indexOf('Detail');
  const rows = [];
  for (let index = underline + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '') break;
    const name = line.slice(0, statusStart).trimEnd();
    if (name) rows.push({ check: name, status: line.slice(statusStart, detailStart).trim(), detail: line.slice(detailStart).trimEnd() });
    else if (rows.length) rows.at(-1).detail += `\n${line.slice(detailStart).trimEnd()}`;
  }
  return rows;
}
