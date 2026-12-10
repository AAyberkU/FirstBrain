#!/usr/bin/env node
// Regenerates the README demo (docs/assets/demo.svg) from real FirstBrain output:
//
//   node tools/demo/record-demo.mjs [--out <file.svg>] [--cast <file.cast>] [--keep] [--no-render]
//
// 1. Builds a release from this checkout into a new temporary folder (scripts/build-release.mjs).
// 2. Installs it with --harness claude into a fresh vault there (install.mjs plan, apply, verify,
//    finalize); the installer's transaction and backup roots are inside the temporary folder too.
// 3. Seeds the vault with a fictional three-day history through the vault's own runtime (seed.mjs),
//    runs the real /brain-compile entry point once (its model call answered by model-stub.mjs), and
//    commits the result with the vault's real manual checkpoint.
// 4. Runs the demo commands in the vault, captures their real output, and writes an asciicast v2
//    recording with typed commands and short pauses (--cast keeps a copy).
// 5. Renders the recording to an animated SVG with svg-term-cli through npx inside the temporary
//    folder (own npm cache, nothing installed globally) and writes it to --out.
// 6. Deletes the temporary folder (unless --keep).
//
// No model is ever called. Every Claude Code CLI call of the adapter goes to model-stub.mjs through
// FIRSTBRAIN_TEST_CLAUDE_EXE (the adapter's test override); the stub answers only the demo compile and
// refuses everything else. The SessionStart hook only reads the vault, and the background worker it
// starts finds no Claude Code session log to summarize. The doctor step runs the real Claude Code CLI,
// which must be on PATH, for its read-only `claude --version` self-check.
//
// Presentation helpers: `tree`, `cat`, `cut`, and `jq` in the recording are rendered by this script
// with the output those tools print (tree's layout, the file bytes, the first N characters of each
// line, and the raw string value), so the demo needs none of them installed. The FirstBrain commands
// (the hook and the doctor) are executed for real. Machine paths are shown as `~` (the fictional home
// that holds the vault) and `/tmp`; the script fails if the recording still contains the home
// directory or the user name. The rendered SVG only gets a different font list and an accessible
// name (finishSvg).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { localDateOffset, seedVault } from './seed.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SVG_TERM = 'svg-term-cli@2.1.1';
const COLUMNS = 104;
const ROWS = 36;
const SESSION_ID = '0f6c2d4e-93b1-4a57-8e2d-5b7a1c9e3f60';

// --- Arguments -------------------------------------------------------------------------------------

function parseArguments(argv) {
  const options = { out: path.join(REPO, 'docs', 'assets', 'demo.svg'), cast: '', keep: false, render: true };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--keep') options.keep = true;
    else if (argument === '--no-render') options.render = false;
    else if (argument === '--out' || argument === '--cast') {
      const value = argv[index + 1];
      if (!value) throw new Error(`Missing a value for ${argument}.`);
      options[argument.slice(2)] = path.resolve(value);
      index += 1;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

// --- Processes -------------------------------------------------------------------------------------

// Children never inherit a Claude Code session this script may run in, use a fictional Git identity
// for the temporary vault's commits, and print no colors.
function childEnvironment(extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PROJECT_DIR$|FIRSTBRAIN_|KILO_)/u.test(name)) delete env[name];
  }
  return {
    ...env,
    GIT_AUTHOR_NAME: 'Sam Example',
    GIT_AUTHOR_EMAIL: 'sam@example.com',
    GIT_COMMITTER_NAME: 'Sam Example',
    GIT_COMMITTER_EMAIL: 'sam@example.com',
    NO_COLOR: '1',
    ...extra,
  };
}

// With `shell`, the arguments must be plain words (no quoting is applied): Windows starts npx through
// its .cmd shim, which needs a shell.
function run(file, args, { cwd, env, input, shell = false } = {}) {
  const spawnOptions = { cwd, env, input, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 };
  if (shell && args.some((value) => !/^[\w@.:/=-]+$/u.test(value))) throw new Error(`Unsafe shell argument in: ${args.join(' ')}`);
  const result = shell
    ? spawnSync([file, ...args].join(' '), { ...spawnOptions, shell: true })
    : spawnSync(file, args, spawnOptions);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${path.basename(file)} ${args.join(' ')} exited ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout ?? '';
}

function node(args, options) {
  return run(process.execPath, args, options);
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// --- Presentation helpers (see the header) ---------------------------------------------------------

// `tree -a -L 1 --dirsfirst -I .git`: directories first, names in byte order.
function tree(root) {
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.name !== '.git');
  const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const directories = entries.filter((entry) => entry.isDirectory()).sort(byName);
  const files = entries.filter((entry) => !entry.isDirectory()).sort(byName);
  const ordered = [...directories, ...files];
  const lines = ['.', ...ordered.map((entry, index) => `${index === ordered.length - 1 ? '└──' : '├──'} ${entry.name}`)];
  lines.push('', `${directories.length} directories, ${files.length} files`);
  return `${lines.join('\n')}\n`;
}

// `cut -c -N`: the first N characters of every line.
function cut(text, characters) {
  return text.split('\n').map((line) => [...line].slice(0, characters).join('')).join('\n');
}

// --- Recording -------------------------------------------------------------------------------------

const RESET = '\u001b[0m';
const PROMPT = `\u001b[1;32msam\u001b[0m:\u001b[1;34m~/brain\u001b[0m$ `;
const CONTINUATION = '> ';
const COMMENT = (text) => `\u001b[38;5;244m# ${text}${RESET}`;

class Cast {
  constructor() {
    this.events = [];
    this.time = 0.4;
    // Deterministic jitter for the typing rhythm, so a regeneration only changes when output changes.
    this.seed = 7;
  }

  random() {
    this.seed = (this.seed * 1103515245 + 12345) % 2147483648;
    return this.seed / 2147483648;
  }

  emit(data) {
    this.events.push([Number(this.time.toFixed(3)), 'o', data]);
  }

  wait(seconds) {
    this.time += seconds;
  }

  // Types `text` two characters per frame (fewer frames keep the SVG small).
  type(text) {
    for (let index = 0; index < text.length; index += 2) {
      this.emit(text.slice(index, index + 2));
      this.wait(0.04 + this.random() * 0.04);
    }
  }

  comment(text) {
    this.emit(`${COMMENT(text)}\r\n`);
    this.wait(0.7);
  }

  // A typed command: each element of `lines` after the first is a continuation line.
  command(lines) {
    this.emit(PROMPT);
    this.wait(0.35);
    lines.forEach((line, index) => {
      if (index > 0) this.emit(CONTINUATION);
      this.type(line);
      this.wait(0.15);
      this.emit('\r\n');
    });
    this.wait(0.35);
  }

  // Output: `chunk` lines per frame, `interval` seconds apart (0 prints it at once).
  output(text, { chunk = Infinity, interval = 0 } = {}) {
    const lines = text.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n');
    for (let index = 0; index < lines.length; index += chunk) {
      this.emit(`${lines.slice(index, index + chunk).join('\r\n')}\r\n`);
      if (interval) this.wait(interval);
    }
  }

  clear() {
    this.emit('\u001b[2J\u001b[3J\u001b[H');
  }

  toString(width, height) {
    const header = { version: 2, width, height, title: 'FirstBrain demo', env: { SHELL: '/bin/bash', TERM: 'xterm-256color' } };
    return `${[header, ...this.events].map((item) => JSON.stringify(item)).join('\n')}\n`;
  }
}

// --- Main ------------------------------------------------------------------------------------------

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const claudeVersion = spawnSync('claude', ['--version'], { encoding: 'utf8', windowsHide: true, shell: false });
  if (claudeVersion.status !== 0) throw new Error('The doctor step needs the Claude Code CLI (`claude`) on PATH.');

  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'firstbrain-demo-')));
  const home = path.join(temp, 'home');
  const build = path.join(temp, 'build');
  const vault = path.join(home, 'brain');
  const stub = path.join(HERE, 'model-stub.mjs');
  const installEnv = childEnvironment({
    FIRSTBRAIN_TRANSACTION_ROOT: path.join(temp, 'transactions'),
    FIRSTBRAIN_BACKUP_ROOT: path.join(temp, 'backups'),
  });
  const stubEnv = childEnvironment({ FIRSTBRAIN_TEST_CLAUDE_EXE: stub });
  const plainEnv = childEnvironment();
  try {
    console.log(`Working in ${temp}`);

    // 1-2. Build and install.
    node([path.join(REPO, 'scripts', 'build-release.mjs'), '--output-directory', build], { cwd: REPO, env: installEnv });
    const release = fs.readdirSync(build).find((name) => name.startsWith('firstbrain-'));
    if (!release) throw new Error('The release build produced no firstbrain-<version> folder.');
    console.log(`Built ${release}`);
    const installer = path.join(build, release, 'scripts', 'install.mjs');
    fs.mkdirSync(vault, { recursive: true });
    for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
      node([installer, '--mode', mode, ...(mode === 'plan' || mode === 'apply' ? ['--harness', 'claude'] : [])], { cwd: vault, env: installEnv });
      console.log(`install.mjs --mode ${mode}: ok`);
    }

    // 3. Fictional history, one real compile, one real checkpoint.
    const now = new Date();
    const dates = await seedVault(vault, now);
    console.log(`Seeded daily notes ${dates.join(', ')}`);
    const compiled = node([path.join('.brain', 'runtime', 'claude', 'brain-claude.mjs'), 'compile'], { cwd: vault, env: stubEnv }).trim();
    if (!/: executed \(/u.test(compiled)) throw new Error(`The demo compile did not run: ${compiled}`);
    console.log(compiled);
    const checkpoint = node([path.join('.brain', 'managed', 'scripts', 'brain-checkpoint.mjs'), '--mode', 'manual', '--message', 'Record weather-cli sessions'], { cwd: vault, env: plainEnv }).trim();
    console.log(checkpoint);

    // 4. Run the demo commands and capture their real output.
    const transcript = path.join(home, '.claude', 'projects', '-home-sam-brain', `${SESSION_ID}.jsonl`);
    const hookInputPath = path.join(temp, 'session-start.json');
    const hookInput = `${JSON.stringify({
      session_id: SESSION_ID,
      transcript_path: transcript.split(path.sep).join('/'),
      cwd: vault.split(path.sep).join('/'),
      hook_event_name: 'SessionStart',
      source: 'startup',
    }, null, 2)}\n`;
    fs.writeFileSync(hookInputPath, hookInput);
    const vaultTree = tree(vault);
    const hookStdout = node([path.join('.brain', 'runtime', 'claude', 'brain-claude.mjs'), 'hook'], { cwd: vault, env: stubEnv, input: fs.readFileSync(hookInputPath) });
    const injected = `${JSON.parse(hookStdout).hookSpecificOutput.additionalContext}\n`;
    await waitForWorker(vault);
    const dailyName = `${localDateOffset(now, -1)}.md`;
    const daily = cut(fs.readFileSync(path.join(vault, 'memory', 'daily', dailyName), 'utf8'), COLUMNS - 1);
    const doctorArgs = ['--mode', 'verify', '--harness', 'claude-code'];
    // Paths are redacted before `cut`, which could otherwise cut a machine path short of its full form.
    const doctorFull = redact(node([path.join('.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ...doctorArgs], { cwd: vault, env: plainEnv }), { temp, home, vault });
    if (!/^VERDICT: HEALTHY$/mu.test(doctorFull)) throw new Error(`The doctor did not report HEALTHY:\n${doctorFull}`);
    // The table's Detail column is up to 240 characters wide; the recording keeps Check and Status.
    const detailColumn = /^Check +Status +Detail/mu.exec(doctorFull)?.[0].indexOf('Detail');
    if (!detailColumn) throw new Error('The doctor table header was not found.');
    const doctorColumns = detailColumn - 1;
    const doctor = cut(doctorFull, doctorColumns);

    // Compose the recording.
    const cast = new Cast();
    cast.comment('FirstBrain: local, Markdown-first memory for coding agents. Vault of a fictional developer, Sam.');
    cast.wait(0.3);
    cast.comment('1. The vault: plain Markdown folders, plus the managed runtime in .brain/ and .claude/');
    cast.command(['tree -a -L 1 --dirsfirst -I .git']);
    cast.output(vaultTree);
    cast.wait(2.6);

    cast.clear();
    cast.comment('2. A new Claude Code session starts. This is the hook input Claude Code sends:');
    cast.command(['cat /tmp/session-start.json']);
    cast.output(hookInput);
    cast.wait(1.3);
    cast.comment('The SessionStart hook answers with bounded continuity context for the model:');
    cast.command([
      'node .brain/runtime/claude/brain-claude.mjs hook < /tmp/session-start.json \\',
      '  | jq -r .hookSpecificOutput.additionalContext',
    ]);
    cast.output(injected, { chunk: 4, interval: 0.06 });
    cast.wait(5.5);

    cast.clear();
    cast.comment(`3. Background workers summarize each session into validated daily notes (yesterday's entry):`);
    cast.command([`cut -c -${COLUMNS - 1} memory/daily/${dailyName}`]);
    cast.output(daily, { chunk: 6, interval: 0.05 });
    cast.wait(4.8);

    cast.clear();
    cast.comment('4. Read-only health check: managed hashes, config policy, ledgers, Git, adapter self-check.');
    cast.command([`node .brain/managed/scripts/brain-doctor.mjs ${doctorArgs.join(' ')} \\`, `  | cut -c -${doctorColumns}`]);
    cast.wait(0.8);
    cast.output(doctor, { chunk: 2, interval: 0.07 });
    cast.wait(3.5);
    cast.emit(PROMPT);
    cast.wait(1.5);
    cast.emit('');

    const recording = redact(cast.toString(COLUMNS, ROWS), { temp, home, vault });
    checkWidths(recording);
    const castPath = path.join(temp, 'demo.cast');
    fs.writeFileSync(castPath, recording);
    if (options.cast) fs.copyFileSync(castPath, options.cast);
    console.log(`Recording: ${cast.time.toFixed(1)} s, ${cast.events.length} events`);

    // 5. Render.
    if (options.render) {
      const render = path.join(temp, 'render');
      fs.mkdirSync(render);
      fs.copyFileSync(castPath, path.join(render, 'demo.cast'));
      const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      run(npx, ['--yes', SVG_TERM, '--in', 'demo.cast', '--out', 'demo.svg', '--window', '--no-cursor', '--padding', '18'], {
        cwd: render,
        env: { ...plainEnv, npm_config_cache: path.join(temp, 'npm-cache'), npm_config_update_notifier: 'false' },
        shell: process.platform === 'win32',
      });
      const svg = Buffer.from(finishSvg(fs.readFileSync(path.join(render, 'demo.svg'), 'utf8')), 'utf8');
      if (svg.length >= 1024 * 1024) throw new Error(`The SVG is ${svg.length} bytes; the limit is 1 MiB.`);
      fs.mkdirSync(path.dirname(options.out), { recursive: true });
      fs.writeFileSync(options.out, svg);
      console.log(`Wrote ${options.out} (${svg.length} bytes)`);
    }
    if (options.keep) console.log(`Kept ${temp}`);
  } finally {
    if (!options.keep) removeTemp(temp);
  }
}

// svg-term lays text out on a grid of 0.6 em per character, so its default font list (which puts the
// narrower Consolas before monospace fallbacks) shows gaps between words on Windows. The SVG gets a
// list of 0.6 em fonts instead, plus an accessible name.
const FONT_FAMILY = `Menlo,Monaco,'DejaVu Sans Mono','Liberation Mono','Lucida Console','Courier New',monospace`;
const SVG_LABEL = 'FirstBrain terminal demo: vault layout, SessionStart continuity context, a daily summary note, and a healthy doctor run';

function finishSvg(svg) {
  const fonts = svg.match(/font-family="[^"]*"/gu) ?? [];
  if (fonts.length !== 1 || !svg.startsWith('<svg ')) throw new Error('Unexpected svg-term output; update finishSvg.');
  return svg
    .replace(fonts[0], `font-family="${FONT_FAMILY}"`)
    .replace('<svg ', `<svg role="img" aria-label="${SVG_LABEL}" `);
}

// The hook starts a detached catch-up worker; wait until it has recorded its outcome so the doctor
// reads a settled health record and the temporary folder can be deleted.
async function waitForWorker(vault) {
  const health = path.join(vault, '.brain', 'runtime', 'state', 'claude-health.json');
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if (JSON.parse(fs.readFileSync(health, 'utf8')).stage === 'catch-up') return;
    } catch {
      // Not written yet.
    }
    sleep(250);
  }
  throw new Error('The SessionStart worker did not record its outcome within 15 seconds.');
}

// Machine paths become the fictional home (`~`) and `/tmp`, in plain, Windows, and JSON-escaped form.
function redact(text, { temp, home, vault }) {
  let result = text;
  for (const [from, to] of [[vault, '~/brain'], [home, '~'], [temp, '/tmp']]) {
    const forms = new Set([from, from.split(path.sep).join('/'), from.replaceAll('\\', '\\\\')]);
    for (const form of forms) result = result.split(form).join(to);
  }
  const leaks = [os.homedir(), os.userInfo().username].filter((value) => value && value.length > 2);
  for (const leak of leaks) {
    if (result.toLowerCase().includes(leak.toLowerCase())) throw new Error(`The recording still contains a machine-specific value (${leak.length} characters).`);
  }
  return result;
}

// Warns about recorded lines wider than the terminal (they would wrap in the SVG).
function checkWidths(recording) {
  const text = recording.split('\n').slice(1).filter(Boolean).map((line) => JSON.parse(line)[2]).join('');
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '');
  for (const line of plain.split(/\r?\n/u)) {
    if ([...line].length > COLUMNS) console.warn(`Wider than ${COLUMNS} columns: ${line.slice(0, 60)}…`);
  }
}

function removeTemp(temp) {
  if (!path.basename(temp).startsWith('firstbrain-demo-')) throw new Error(`Refusing to delete ${temp}`);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(temp, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 19) throw error;
      sleep(500);
    }
  }
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
