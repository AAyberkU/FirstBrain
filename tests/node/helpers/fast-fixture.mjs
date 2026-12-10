// Fixtures for the Fast route (local-update) tests: a source checkout shaped like a built release of
// this package (the files build-release copies plus src/, without Git), an official installation
// built from it with tests/node/helpers/vault-fixture.mjs, an archived-release installation replayed
// from its release/manifest.json, and helpers to run local-update.mjs and to stand in for a green test
// run. Nothing here touches the live vault.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { cleanEnv, copyTree, createInstalledVault, git, SOURCE_ROOT } from './vault-fixture.mjs';

export const RELEASE_FILES = ['README.md', 'brain.md', 'SETUP.md', 'LICENSE'];
export const RELEASE_DIRECTORIES = ['docs', 'migrations', 'data-steps', 'scripts', 'release'];

/** A copy of this source shaped like a built release (plugin in its slot) plus src/, without Git. */
export function createFastSource(target) {
  mkdirSync(target, { recursive: true });
  for (const file of RELEASE_FILES) copyFileSync(path.join(SOURCE_ROOT, file), path.join(target, file));
  for (const directory of RELEASE_DIRECTORIES) copyTree(path.join(SOURCE_ROOT, directory), path.join(target, directory));
  copyTree(path.join(SOURCE_ROOT, 'src'), path.join(target, 'src'));
  copyFileSync(path.join(SOURCE_ROOT, 'src', 'firstbrain.mjs'), path.join(target, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs'));
  return target;
}

/** An official installation of the current version (manifest-verified bytes, baseline commit). */
export function createFastVault(target) {
  return createInstalledVault(target);
}

/**
 * An installation of an archived release (releases/<version>) replayed from its release/manifest.json:
 * every install path copied, the installed manifest for the managed entries, the finalized marker, and
 * a baseline commit. Used to prove that Fast refuses another official version. Every archived release
 * predates the 1.0.0 rename, so the replay keeps the pre-1.0 identity: package kilo-brain, the
 * .beyin-version marker, and the Kilo Brain Installer commit.
 */
export function createArchivedVault(version, target) {
  const release = path.join(SOURCE_ROOT, 'releases', version);
  const manifest = JSON.parse(readFileSync(path.join(release, 'release', 'manifest.json'), 'utf8').replace(/^﻿/u, ''));
  mkdirSync(target, { recursive: true });
  const files = [];
  for (const record of manifest.files) {
    if (!record.installPath) continue;
    const destination = path.join(target, ...record.installPath.split('/'));
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(release, ...record.path.split('/')), destination);
    if (record.managed) files.push({ path: record.installPath, sha256: String(record.sha256).toLowerCase(), size: record.size });
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  if (!/^0\./u.test(version)) throw new Error(`createArchivedVault replays only pre-1.0 releases: ${version}`);
  const installed = { schemaVersion: 1, package: 'kilo-brain', version, installedAtUtc: '2026-01-02T03:04:05.0000000Z', files };
  mkdirSync(path.join(target, '.brain', 'managed'), { recursive: true });
  writeFileSync(path.join(target, '.brain', 'managed', 'installed-manifest.json'), `${JSON.stringify(installed, null, 2)}\n`);
  writeFileSync(path.join(target, '.beyin-version'), `${version}\n`);
  git(target, ['init', '-q']);
  git(target, ['-c', 'core.autocrlf=false', 'add', '-A']);
  git(target, ['-c', 'user.name=Kilo Brain Installer', '-c', 'user.email=kilo-brain@localhost', 'commit', '-q', '-m', `Install Kilo Brain ${version} baseline`]);
  return target;
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Hash (or 'absent') of each vault-relative path, for exact before/after comparisons. */
export function snapshot(root, relatives) {
  const map = new Map();
  for (const relative of relatives) {
    const file = path.join(root, ...relative.split('/'));
    let hash = 'absent';
    try { if (statSync(file).isFile()) hash = sha256File(file); } catch { hash = 'absent'; }
    map.set(relative, hash);
  }
  return map;
}

/** '' when every key of `left` has the same value in `right`, else a description of the first difference. */
export function sameSnapshot(left, right) {
  for (const [key, value] of left.entries()) {
    if (String(value) !== String(right.get(key))) return `${key} differs: ${value} vs ${right.get(key)}`;
  }
  return '';
}

/** Runs `node <script> <args>` with the vault as the current directory. */
export function runLocalUpdate(vault, script, args, env = {}) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: vault, encoding: 'utf8', windowsHide: true, env: cleanEnv(env), maxBuffer: 64 * 1024 * 1024 });
  return { code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, text: `${result.stdout}${result.stderr}` };
}

/**
 * Stands in for a green test run of the fixture source (recursion is not possible): writes a test-pass
 * record for its current tree with the fixture source's own package-fast.mjs, in a child process that
 * sees `env` (FIRSTBRAIN_TEST_PASS_ROOT).
 */
export function grantGate(source, env, gate = 'full', suite = 'tests/run-all.mjs') {
  const library = pathToFileURL(path.join(source, 'scripts', 'lib', 'package-fast.mjs')).href;
  const code = [
    `const fast = await import(${JSON.stringify(library)});`,
    `const root = ${JSON.stringify(source)};`,
    `fast.writePackageTestPassRecord(root, fast.getPackageSourceTreeDigest(root), { durationSeconds: 1, gate: ${JSON.stringify(gate)}, suite: ${JSON.stringify(suite)} });`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', windowsHide: true, env: cleanEnv(env) });
  if (result.status !== 0) throw new Error(`grantGate failed: ${result.stdout}${result.stderr}`);
}

export function appendText(file, text) {
  appendFileSync(file, text);
}

export function fileExists(file) {
  return existsSync(file);
}
