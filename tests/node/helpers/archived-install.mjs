// Cross-platform installer for archived releases (releases/<version>) used by the updater and
// lifecycle tests, so they never run the archive's own installer (a PowerShell script up to 0.4.2).
// It replays the archive's release/manifest.json the way that installer's Apply and Finalize leave a
// vault:
//
// - every release file is checked against its recorded SHA-256 and size first;
// - every install path is copied create-only (no file may exist yet);
// - .brain/managed/installed-manifest.json records the managed entries in manifest order;
// - Git: `git init`, `git add` of exactly the payload plus the installed manifest, the finalize marker
//   as a blob (`hash-object -w` + `update-index --cacheinfo`), the baseline commit
//   `Install Kilo Brain <version> baseline` as Kilo Brain Installer, and .beyin-version written last.
//
// Only the installed manifest's JSON layout differs from the archive's installer (its format is not a
// contract; consumers parse it, and a ledger binds the bytes actually written). Nothing here touches
// the live vault.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { cleanEnv, SOURCE_ROOT } from './vault-fixture.mjs';

// Fixed dates make the baseline commit reproducible; tests that need real dates pass their own env.
const FIXED_DATE = '2026-01-02T03:04:05Z';

function readJsonFile(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/u, ''));
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function git(root, args, env) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, env });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stdout}${result.stderr}`);
  return result.stdout;
}

/** The archived release directory of a version (releases/<version>). */
export function archivedRelease(version) {
  return path.join(SOURCE_ROOT, 'releases', version);
}

/** The archived release's manifest, after verifying every recorded file hash and size. */
export function readVerifiedArchiveManifest(releaseRoot) {
  const manifest = readJsonFile(path.join(releaseRoot, 'release', 'manifest.json'));
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error(`Archived manifest has no files: ${releaseRoot}`);
  for (const record of manifest.files) {
    const file = path.join(releaseRoot, ...String(record.path).split('/'));
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Archived release file is missing: ${record.path}`);
    if (sha256(file) !== String(record.sha256).toLowerCase() || statSync(file).size !== Number(record.size)) {
      throw new Error(`Archived release file does not match its manifest: ${record.path}`);
    }
  }
  return manifest;
}

/**
 * Installs and finalizes the archived release `releaseRoot` into the empty directory `target` and
 * returns `{ target, version, commit }`. `env` adds variables for the Git child processes (fixed
 * author and committer dates by default).
 */
export function installArchivedRelease(releaseRoot, target, { env = {} } = {}) {
  const manifest = readVerifiedArchiveManifest(releaseRoot);
  const version = String(manifest.version);
  const finalizeVersion = path.join(releaseRoot, ...String(manifest.finalizeVersion ?? 'release/finalize/.beyin-version').split('/'));
  if (readFileSync(finalizeVersion, 'utf8').trim() !== version) throw new Error(`Archived finalize marker is not ${version}.`);
  mkdirSync(target, { recursive: true });
  if (readdirSync(target).length !== 0) throw new Error(`Archived install target is not empty: ${target}`);

  const installPaths = [];
  const managed = [];
  for (const record of manifest.files) {
    if (record.installPath === null || record.installPath === undefined || String(record.installPath).trim() === '') continue;
    const installPath = String(record.installPath);
    if (installPath === '.beyin-version') throw new Error('Version marker must never be part of the copy payload.');
    const destination = path.join(target, ...installPath.split('/'));
    if (existsSync(destination)) throw new Error(`No-overwrite collision: ${installPath}`);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(releaseRoot, ...String(record.path).split('/')), destination);
    installPaths.push(installPath);
    if (record.managed === true) managed.push({ path: installPath, sha256: String(record.sha256).toLowerCase(), size: Number(record.size) });
  }
  const installedManifest = '.brain/managed/installed-manifest.json';
  const installed = { schemaVersion: 1, package: String(manifest.package), version, installedAtUtc: `${FIXED_DATE.slice(0, -1)}.0000000Z`, files: managed };
  writeFileSync(path.join(target, ...installedManifest.split('/')), `${JSON.stringify(installed, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });

  const gitEnv = cleanEnv({ GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE, ...env });
  git(target, ['init', '-q'], gitEnv);
  const expected = [...new Set([...installPaths, installedManifest])].sort();
  git(target, ['-c', 'core.safecrlf=false', 'add', '--', ...expected], gitEnv);
  const blob = git(target, ['hash-object', '-w', finalizeVersion], gitEnv).trim();
  if (!/^[a-f0-9]{40,64}$/u.test(blob)) throw new Error('Git did not return a valid version blob hash.');
  git(target, ['update-index', '--add', '--cacheinfo', `100644,${blob},.beyin-version`], gitEnv);
  git(target, ['-c', 'user.name=Kilo Brain Installer', '-c', 'user.email=kilo-brain@localhost', 'commit', '-q', '-m', `Install Kilo Brain ${version} baseline`], gitEnv);
  const commit = git(target, ['rev-parse', 'HEAD'], gitEnv).trim();
  const status = git(target, ['status', '--porcelain'], gitEnv).split(/\r?\n/u).filter(Boolean);
  if (status.length !== 1 || status[0] !== ' D .beyin-version') throw new Error(`Archived install has unexpected changes before the marker write: ${status.join('; ')}`);
  // The marker is the last write: a temporary file moved into place.
  const temporary = path.join(target, `.beyin-version.${process.pid}.tmp`);
  writeFileSync(temporary, `${version}\n`, 'utf8');
  renameSync(temporary, path.join(target, '.beyin-version'));
  return { target, version, commit };
}
