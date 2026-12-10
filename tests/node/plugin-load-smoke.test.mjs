import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');
const payload = path.join(packageRoot, 'release', 'payload');
const sourcePlugin = path.join(packageRoot, 'src', 'firstbrain.mjs');
const declaration = JSON.parse(await readFile(path.join(packageRoot, 'release', 'manifest.template.json'), 'utf8'));
// The supported Kilo CLI and package version come from the source declarations, never from literals.
const supportedKilo = declaration.supportedKiloVersion;
const packageVersion = declaration.version;
// Release validation sets FIRSTBRAIN_REQUIRE_KILO_SMOKE=1 so a missing or different Kilo CLI fails.
const requireSmoke = process.env.FIRSTBRAIN_REQUIRE_KILO_SMOKE === '1';

async function smokeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'firstbrain-kilo-smoke-'));
  await cp(path.join(payload, '.brain', 'runtime'), path.join(root, '.brain', 'runtime'), { recursive: true });
  await mkdir(path.join(root, '.brain', 'managed'), { recursive: true });
  await mkdir(path.join(root, '.kilo', 'plugin'), { recursive: true });
  await mkdir(path.join(root, 'memory', 'daily'), { recursive: true });
  await mkdir(path.join(root, 'knowledge', 'concepts'), { recursive: true });
  await mkdir(path.join(root, 'home'), { recursive: true });
  await mkdir(path.join(root, 'appdata'), { recursive: true });
  await mkdir(path.join(root, 'localappdata'), { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Temporary Kilo plugin smoke fixture\n');
  await writeFile(path.join(root, '.firstbrain-version'), `${packageVersion}\n`);
  await writeFile(path.join(root, '.brain', 'config.json'), await readFile(path.join(payload, '.brain', 'config.json')));
  const kiloConfig = await readFile(path.join(payload, '.kilo', 'kilo.json'));
  await writeFile(path.join(root, '.kilo', 'kilo.json'), kiloConfig);
  await writeFile(path.join(root, 'knowledge', 'index.md'), '# Knowledge Index\n\n## Concepts\n\n## Connections\n');
  for (const name of ['profile.md', 'rules.md', 'recent-sessions.md', 'threads.md']) {
    await writeFile(path.join(root, 'memory', name), `# ${name}\n`);
  }
  const plugin = await readFile(sourcePlugin);
  await writeFile(path.join(root, '.kilo', 'plugin', 'firstbrain.mjs'), plugin);
  const entry = Buffer.from("export { default } from './firstbrain.mjs';\n");
  await writeFile(path.join(root, '.kilo', 'plugin', 'firstbrain.js'), entry);
  await writeFile(path.join(root, '.brain', 'managed', 'installed-manifest.json'), `${JSON.stringify({
    schemaVersion: 1,
    package: 'firstbrain',
    version: packageVersion,
    files: [
      {
        path: '.kilo/kilo.json',
        sha256: createHash('sha256').update(kiloConfig).digest('hex'),
        size: kiloConfig.length,
      },
      {
        path: '.kilo/plugin/firstbrain.js',
        sha256: createHash('sha256').update(entry).digest('hex'),
        size: entry.length,
      },
      {
        path: '.kilo/plugin/firstbrain.mjs',
        sha256: createHash('sha256').update(plugin).digest('hex'),
        size: plugin.length,
      },
    ],
  }, null, 2)}\n`);
  const initialized = spawnSync('git.exe', ['init', '-q'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (initialized.status !== 0) throw new Error(initialized.stderr || 'git init failed');
  return root;
}

test(`installed Kilo ${supportedKilo} loads the production plugin without a model request`, { timeout: 60_000 }, async (t) => {
  const command = process.env.ComSpec ?? 'cmd.exe';
  const version = spawnSync(command, ['/d', '/s', '/c', 'kilo --version'], { encoding: 'utf8', windowsHide: true });
  const installed = version.status === 0 ? version.stdout.trim().split(/\r?\n/u).at(-1) : '';
  if (installed !== supportedKilo && !requireSmoke) {
    // The smoke test proves that the supported CLI loads the plugin. Another CLI version cannot prove
    // that, so the deterministic suite reports it as skipped (run-all.mjs records a warning).
    t.skip(`installed Kilo CLI is '${installed || 'missing'}', not the supported ${supportedKilo}; set FIRSTBRAIN_REQUIRE_KILO_SMOKE=1 to require it`);
    return;
  }
  assert.equal(version.status, 0, version.stderr);
  assert.equal(installed, supportedKilo);

  const root = await smokeFixture();
  try {
    const env = {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      APPDATA: path.join(root, 'appdata'),
      LOCALAPPDATA: path.join(root, 'localappdata'),
      XDG_CONFIG_HOME: path.join(root, 'home', '.config'),
    };
    delete env.KILO_PURE;
    delete env.KILO_CONFIG_CONTENT;
    delete env.KILO_DISABLE_PROJECT_CONFIG;
    delete env.KILO_CONFIG_DIR;
    const result = spawnSync(command, [
      '/d', '/s', '/c', 'kilo config check --print-logs --log-level DEBUG',
    ], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 45_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const health = JSON.parse(await readFile(
      path.join(root, '.brain', 'runtime', 'state', 'plugin-health.json'),
      'utf8',
    ));
    assert.equal(health.plugin, 'firstbrain');
    assert.equal(health.version, packageVersion);
    assert.equal(health.code, 'READY');
  } finally {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await rm(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (error?.code !== 'EBUSY' || attempt === 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});
