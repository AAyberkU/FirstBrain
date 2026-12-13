#!/usr/bin/env node
// Upgrade check from real, previously released FirstBrain builds (the "published upgrade" CI job):
//
//   node tests/published-upgrade.mjs (--published <owner/repo> | --release <dir> | --tag <tag>)... [--keep]
//
// `--published <owner/repo>` (what .github/workflows/published-upgrade.yml runs) lists the repository's
// published, non-draft GitHub releases with the `gh` CLI and downloads each one's firstbrain-*.zip
// asset (the workflow's read-only token is enough; a public repository needs none). An asset is
// unpacked by its real format (zip or tar), and when this checkout holds the release's tag, the tag is
// built too and every manifest hash must equal the asset's, so the asset is proven to be that tag's
// build. A release without an asset is built from its tag instead; so is every `v*` tag when the
// repository has no published release at all (both are printed as NOTE lines).
// `--release <dir>` names an already extracted release (a directory holding release/manifest.json, or
// a directory with exactly one firstbrain-<version> child that does). `--tag <tag>` builds that tag of
// this checkout's Git history with the tag's own scripts/build-release.mjs. Every release is checked in
// its own temporary area:
//
// 1. The release's manifest hashes are verified, then it is installed into a new empty vault with its
//    own scripts/install.mjs (Plan, Apply, Verify, Finalize; the default `--harness claude`), and its
//    own doctor must report the vault healthy. A validated daily summary, its processed-daily ledger, a
//    project note, and a user note are committed on top, like a vault in use.
// 2. Fast route (only when the release declares the version this source declares, the precondition of
//    scripts/local-update.mjs): this checkout's local-update.mjs plans, applies, and verifies a DEV
//    overlay on the released bytes, the installed doctor must pass, and the overlay is checkpointed.
// 3. Full route: when this source holds a reviewed migration edge from the release's version to its
//    own, this source is built and its scripts/update.mjs runs Plan, Apply, Verify, and Finalize on the
//    vault. When the release declares this source's own version (no newer release has been cut yet),
//    a synthetic next release is built from a copy of this source instead
//    (tests/node/helpers/next-release.mjs), with its edge rebased onto the released managed-path set,
//    and it upgrades both the plain vault and the Fast-overlaid one (absorbing the overlay). After each
//    Full run the marker, the managed bytes, the user data, a clean Git status, the installed doctor, and
//    a no-op repeated Apply are checked.
// 4. The Fast overlay is rolled back with `--mode rollback --all`; the released managed bytes must
//    return exactly and the doctor must pass again.
//
// A release with neither a reviewed edge nor this source's version is reported as SKIP (each release
// upgrades from exactly one predecessor; older vaults upgrade release by release). The run fails when
// any step fails or when no release could be checked at all. With GITHUB_STEP_SUMMARY set, a summary is
// appended to it, and warnings are also printed as workflow annotations.
//
// No model is called and no secret is needed: the Claude Code CLI is the Node test double of the
// updater tests, the transaction, backup, and test-pass roots live in the temporary area, and the Fast
// test gate is granted for this exact source tree the way the lifecycle tests grant it (the regular CI
// workflow runs the real gate). Nothing here touches a real vault.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readVerifiedArchiveManifest } from './node/helpers/archived-install.mjs';
import { grantGate, sameSnapshot, snapshot } from './node/helpers/fast-fixture.mjs';
import { createNextSource, CURRENT_VERSION, NEXT_ADDED, NEXT_REMOVED, NEXT_VERSION, PROJECT_NOTE } from './node/helpers/next-release.mjs';
import {
  addValidatedDailyBaseline,
  buildRelease,
  commitAll,
  createUpdaterContext,
  disposeUpdaterContext,
  git,
  readJson,
  readText,
  runNode,
  writeText,
} from './node/helpers/updater-fixture.mjs';
import { copyTree, doctorRows, removeDirectory, sha256, SOURCE_ROOT, tempDirectory } from './node/helpers/vault-fixture.mjs';

const USAGE = 'Usage: node tests/published-upgrade.mjs (--published <owner/repo> | --release <dir> | --tag <tag>)... [--keep]';
const SOURCE_KINDS = ['--published', '--release', '--tag'];
const USER_NOTE = 'resources/published-upgrade-note.md';
const USER_NOTE_TEXT = '# Published upgrade note\n\nUser-owned note that every upgrade must keep byte for byte.\n';
const OVERLAY_LEDGER = '.brain/runtime/state/dev-overlay.json';
// Paths the synthetic next release's data steps may change (projects/*.md, memory/recent-sessions.md).
const USER_DATA = ['memory/daily/2026-09-16.md', 'memory/processed-daily.json', USER_NOTE, 'memory/profile.md', 'memory/rules.md'];

export function parseArguments(argv) {
  const options = { sources: [], keep: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    if (argument === '--keep') { options.keep = true; continue; }
    if (!SOURCE_KINDS.includes(argument)) throw new Error(`Unknown argument: ${argument}. ${USAGE}`);
    index += 1;
    if (index >= argv.length || String(argv[index]).trim() === '') throw new Error(`Missing a value for ${argument}. ${USAGE}`);
    const value = String(argv[index]);
    if (argument === '--published' && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value)) throw new Error(`--published needs <owner/repo>, not ${value}.`);
    options.sources.push({ kind: argument.slice(2), value });
  }
  if (options.sources.length === 0) throw new Error(`Name at least one --published, --release, or --tag. ${USAGE}`);
  return options;
}

function warn(message) {
  process.stdout.write(`WARNING: ${message}\n`);
  if (process.env.GITHUB_ACTIONS === 'true') process.stdout.write(`::warning::${message.replace(/\r?\n/gu, ' ')}\n`);
}

function note(message) {
  process.stdout.write(`NOTE: ${message}\n`);
  if (process.env.GITHUB_ACTIONS === 'true') process.stdout.write(`::notice::${message.replace(/\r?\n/gu, ' ')}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`, stdout: result.stdout ?? '' };
}

/** 'zip', 'tar', or 'unknown' from the archive's magic bytes (the extension is not trusted). */
export function archiveFormat(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(262);
    const read = fs.readSync(handle, head, 0, head.length, 0);
    if (read >= 4 && head.readUInt32LE(0) === 0x04034b50) return 'zip';
    if (read >= 262 && head.toString('latin1', 257, 262) === 'ustar') return 'tar';
    return 'unknown';
  } finally {
    fs.closeSync(handle);
  }
}

/** A tar that reads zip archives: Windows' own bsdtar (System32\tar.exe) when present, else `tar` on PATH. */
function zipCapableTar() {
  if (process.platform !== 'win32') return 'tar';
  const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(systemTar) ? systemTar : 'tar';
}

/** Unpacks `file` into the new directory `destination` (relative names only, so no tar reads a drive letter as a host). */
function extractArchive(file, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const local = path.join(destination, path.basename(file));
  fs.copyFileSync(file, local);
  const format = archiveFormat(local);
  const name = path.basename(local);
  let result;
  if (format === 'tar') result = run('tar', ['-xf', name], { cwd: destination });
  else if (format === 'zip') {
    result = run('unzip', ['-q', name], { cwd: destination });
    // bsdtar reads zip. On Windows a bare `tar` can resolve to Git Bash's GNU tar, which cannot,
    // so the system bsdtar is named explicitly there.
    if (result.status !== 0) result = run(zipCapableTar(), ['-xf', name], { cwd: destination });
  } else throw new Error(`${name} is neither a zip nor a tar archive.`);
  fs.rmSync(local);
  if (result.status !== 0) throw new Error(`Unpacking ${name} failed: ${result.output}`);
  return format;
}

/** The manifest file hashes of a release, keyed by release path. */
function manifestHashes(release) {
  return new Map(readVerifiedArchiveManifest(release).files.map((record) => [String(record.path), String(record.sha256).toLowerCase()]));
}

function localTags() {
  const result = run('git', ['-C', SOURCE_ROOT, 'tag', '--list', 'v*']);
  return result.status === 0 ? result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean) : [];
}

/**
 * The sources of `--published <repo>`: [{ kind: 'release', value, label, tag } | { kind: 'tag', value, label }].
 * Downloads go to `downloads` (a new directory of their own).
 */
function publishedSources(repo, downloads) {
  const list = run('gh', ['release', 'list', '-R', repo, '--exclude-drafts', '--limit', '100', '--json', 'tagName']);
  if (list.status !== 0) throw new Error(`gh release list -R ${repo} failed: ${list.output}`);
  const tags = JSON.parse(list.stdout).map((release) => String(release.tagName));
  const known = new Set(localTags());
  const sources = [];
  if (tags.length === 0) {
    note(`${repo} has no published release; building every v* tag of this checkout instead (${[...known].join(', ') || 'none'}).`);
    for (const tag of known) sources.push({ kind: 'tag', value: tag, label: `tag ${tag} (built from Git; no published release)` });
    return sources;
  }
  for (const tag of tags) {
    const directory = path.join(downloads, tag.replace(/[^A-Za-z0-9.-]/gu, '_'));
    fs.mkdirSync(path.join(directory, 'asset'), { recursive: true });
    const download = run('gh', ['release', 'download', tag, '-R', repo, '--pattern', 'firstbrain-*.zip', '--dir', path.join(directory, 'asset')]);
    const assets = fs.readdirSync(path.join(directory, 'asset'));
    if (download.status !== 0 || assets.length !== 1) {
      if (!known.has(tag)) throw new Error(`Release ${tag} has no single firstbrain-*.zip asset and this checkout has no tag ${tag} to build (fetch the tags).`);
      note(`Release ${tag} has no single firstbrain-*.zip asset; building it from its tag instead.`);
      sources.push({ kind: 'tag', value: tag, label: `tag ${tag} (built from Git; release without asset)` });
      continue;
    }
    const format = extractArchive(path.join(directory, 'asset', assets[0]), path.join(directory, 'extracted'));
    if (format !== 'zip') warn(`The ${tag} release asset ${assets[0]} is a ${format} archive, not a zip; standard zip tools cannot open it.`);
    sources.push({ kind: 'release', value: path.join(directory, 'extracted'), label: `release ${tag} (asset ${assets[0]})`, tag: known.has(tag) ? tag : null });
  }
  return sources;
}

/** Fails unless the release built from `tag` has exactly the published release's manifest hashes. */
function compareWithTag(context, release, tag) {
  const built = manifestHashes(buildTag(context, tag));
  const published = manifestHashes(release);
  const differences = [...new Set([...built.keys(), ...published.keys()])].filter((relative) => built.get(relative) !== published.get(relative)).sort();
  check(differences.length === 0, `The published asset is not the build of tag ${tag}; ${differences.length} file(s) differ: ${differences.slice(0, 10).join(', ')}`);
  return built.size;
}

/** The release root under `directory`: itself, or its single firstbrain-<version> child. */
export function resolveReleaseRoot(directory) {
  const root = path.resolve(directory);
  if (fs.existsSync(path.join(root, 'release', 'manifest.json'))) return root;
  const children = fs.existsSync(root)
    ? fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^firstbrain-\d+\.\d+\.\d+$/u.test(entry.name))
    : [];
  if (children.length !== 1) throw new Error(`No release (release/manifest.json) found in ${root}.`);
  const child = path.join(root, children[0].name);
  if (!fs.existsSync(path.join(child, 'release', 'manifest.json'))) throw new Error(`No release manifest in ${child}.`);
  return child;
}

/** Builds `tag` of this checkout with the tag's own release builder; returns the release root. */
function buildTag(context, tag) {
  const source = path.join(context.scratch, `tag-${tag.replace(/[^A-Za-z0-9.-]/gu, '_')}`);
  const clone = spawnSync('git', ['clone', '-q', '--no-hardlinks', '--branch', tag, '--', SOURCE_ROOT, source], { encoding: 'utf8', windowsHide: true });
  assert.equal(clone.status, 0, `git clone of tag ${tag} failed: ${clone.stdout}${clone.stderr}`);
  return buildRelease(path.join(context.scratch, `tag-${tag.replace(/[^A-Za-z0-9.-]/gu, '_')}-built`), source);
}

/** The managed install paths of a verified release manifest. */
function managedRecords(manifest) {
  return manifest.files.filter((record) => record.managed === true && record.installPath).map((record) => ({
    path: String(record.installPath), sha256: String(record.sha256).toLowerCase(),
  }));
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function runOk(context, cwd, script, args, label) {
  const result = runNode(context, cwd, script, args);
  check(result.exitCode === 0, `${label} failed (exit ${result.exitCode}):\n${result.output}`);
  return result;
}

/** The installed doctor with the Claude Code harness; it must end with VERDICT: HEALTHY. */
function doctor(context, vault, label) {
  const result = runNode(context, vault, path.join(vault, '.brain', 'managed', 'scripts', 'brain-doctor.mjs'), ['--mode', 'verify', '--harness', 'claude-code'], { CLAUDECODE: null });
  const failed = doctorRows(result.stdout).filter((row) => row.status === 'FAIL').map((row) => `${row.check}: ${row.detail}`);
  check(result.exitCode === 0 && /^VERDICT: HEALTHY$/mu.test(result.stdout), `${label}: doctor is not healthy (exit ${result.exitCode}; ${failed.join('; ') || 'no FAIL row'}):\n${result.output}`);
  return result;
}

function installRelease(context, release, vault) {
  fs.mkdirSync(vault, { recursive: true });
  const installer = path.join(release, 'scripts', 'install.mjs');
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) runOk(context, vault, installer, ['--mode', mode], `install ${mode}`);
}

/** Like a vault in use: a validated summary and its ledger, a project note, and a user note, committed. */
function seedUserData(vault) {
  addValidatedDailyBaseline(vault, { family: 'firstbrain' });
  writeText(vault, PROJECT_NOTE, '# Alpha\n\nFixture project note.\n');
  writeText(vault, USER_NOTE, USER_NOTE_TEXT);
  commitAll(vault, 'Notes written while the vault was in use');
  check(git(vault, ['status', '--porcelain']) === '', 'The seeded vault is not clean.');
}

function assertManagedBytes(vault, records, label) {
  for (const record of records) {
    const file = path.join(vault, ...record.path.split('/'));
    check(fs.existsSync(file), `${label}: managed path is missing: ${record.path}`);
    check(sha256(file) === record.sha256, `${label}: managed path does not hold the release bytes: ${record.path}`);
  }
}

/** Plan, Apply, Verify, Finalize of `updater` on `vault`, then the post-upgrade checks. */
function fullUpgrade(context, vault, updater, release, { userData, toVersion, label }) {
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) runOk(context, vault, updater, ['--mode', mode], `${label}: update ${mode}`);
  check(readText(vault, '.firstbrain-version').trim() === toVersion, `${label}: the version marker is not ${toVersion}.`);
  check(!fs.existsSync(path.join(vault, ...OVERLAY_LEDGER.split('/'))), `${label}: Finalize left a DEV overlay ledger.`);
  const manifest = readVerifiedArchiveManifest(release);
  assertManagedBytes(vault, managedRecords(manifest), label);
  check(readJson(vault, '.brain/managed/installed-manifest.json').version === toVersion, `${label}: the installed manifest is not ${toVersion}.`);
  check(sameSnapshot(userData, snapshot(vault, USER_DATA)) === '', `${label}: user data changed: ${sameSnapshot(userData, snapshot(vault, USER_DATA))}`);
  check(git(vault, ['status', '--porcelain']) === '', `${label}: the upgraded vault has uncommitted changes:\n${git(vault, ['status', '--porcelain'])}`);
  doctor(context, vault, label);
  const again = runOk(context, vault, updater, ['--mode', 'apply'], `${label}: repeated update apply`);
  check(/NO-OP/u.test(again.stdout), `${label}: a repeated Full Apply was not a no-op:\n${again.output}`);
}

/** The synthetic next release built from this source, its edge rebased onto `published` managed paths. */
function buildSyntheticNext(context, publishedPaths) {
  const source = createNextSource(path.join(context.scratch, 'next-source'), {
    mutateSpec(spec) {
      const next = new Set([...spec.replaceManagedPaths, ...spec.addManagedPaths]);
      const before = new Set(publishedPaths);
      spec.replaceManagedPaths = [...next].filter((relative) => before.has(relative)).sort();
      spec.addManagedPaths = [...next].filter((relative) => !before.has(relative)).sort();
      spec.removeManagedPaths = [...before].filter((relative) => !next.has(relative)).sort();
    },
  });
  return buildRelease(path.join(context.scratch, 'next-built'), source);
}

/** Checks one release; returns { version, status: 'PASS' | 'SKIP', steps, reason }. */
export function checkRelease(context, release, origin) {
  const steps = [];
  const step = (text) => { steps.push(text); process.stdout.write(`  ok ${text}\n`); };
  const manifest = readVerifiedArchiveManifest(release);
  const version = String(manifest.version);
  check(manifest.package === 'firstbrain', `${origin} is not a FirstBrain release (package ${manifest.package}).`);
  step(`${origin}: manifest of ${version} verified (${manifest.files.length} files)`);
  const published = managedRecords(manifest);
  const edges = readJson(SOURCE_ROOT, 'migrations/index.json').migrations.filter((edge) => edge.reviewed === true && edge.from === version && edge.to === CURRENT_VERSION);
  const sameVersion = version === CURRENT_VERSION;
  if (!sameVersion && edges.length === 0) {
    return { version, status: 'SKIP', steps, reason: `no reviewed migration edge ${version} -> ${CURRENT_VERSION} in this source` };
  }

  const base = path.join(context.scratch, `vault-${version}`);
  installRelease(context, release, base);
  check(readText(base, '.firstbrain-version').trim() === version, `The ${version} install did not write marker ${version}.`);
  doctor(context, base, `${version} fresh install`);
  seedUserData(base);
  const userData = snapshot(base, USER_DATA);
  step(`installed ${version} with its own installer; its doctor is healthy`);

  let overlaid = null;
  if (sameVersion) {
    overlaid = path.join(context.scratch, `vault-${version}-fast`);
    copyTree(base, overlaid);
    const fast = path.join(SOURCE_ROOT, 'scripts', 'local-update.mjs');
    const plan = runOk(context, overlaid, fast, ['--mode', 'plan'], 'Fast plan');
    if (/NO-OP/u.test(plan.stdout)) {
      step(`Fast route: this source matches the ${version} release bytes (plan is a no-op)`);
      overlaid = null;
    } else {
      grantGate(SOURCE_ROOT, context.env);
      runOk(context, overlaid, fast, ['--mode', 'apply'], 'Fast apply');
      runOk(context, overlaid, fast, ['--mode', 'verify'], 'Fast verify');
      const verdict = doctor(context, overlaid, 'after the Fast overlay');
      check(new RegExp(`^Installed version: ${version.replaceAll('.', '\\.')} \\+ DEV overlay`, 'mu').test(verdict.stdout), `The doctor does not report the DEV overlay:\n${verdict.stdout}`);
      check(sameSnapshot(userData, snapshot(overlaid, USER_DATA)) === '', 'The Fast overlay changed user data.');
      commitAll(overlaid, 'brain: checkpoint after a Fast overlay');
      const summary = (/^Changes: .*$/mu.exec(plan.stdout) ?? /\d+ added, \d+ changed, \d+ removed/u.exec(plan.stdout) ?? ['changes applied'])[0];
      step(`Fast route: this source applied over ${version} (${summary}); doctor healthy`);
    }
  }

  if (!sameVersion) {
    const built = buildRelease(path.join(context.scratch, 'current-built'));
    const vault = path.join(context.scratch, `vault-${version}-full`);
    copyTree(base, vault);
    fullUpgrade(context, vault, path.join(built, 'scripts', 'update.mjs'), built, { userData, toVersion: CURRENT_VERSION, label: `Full ${version} -> ${CURRENT_VERSION}` });
    step(`Full route: this source's updater upgraded ${version} -> ${CURRENT_VERSION}; doctor healthy`);
  } else {
    const next = buildSyntheticNext(context, published.map((record) => record.path));
    const updater = path.join(next, 'scripts', 'update.mjs');
    const plain = path.join(context.scratch, `vault-${version}-next`);
    copyTree(base, plain);
    fullUpgrade(context, plain, updater, next, { userData, toVersion: NEXT_VERSION, label: `Full ${version} -> synthetic ${NEXT_VERSION}` });
    for (const removed of NEXT_REMOVED) check(!fs.existsSync(path.join(plain, ...removed.split('/'))), `The synthetic upgrade left ${removed}.`);
    for (const added of NEXT_ADDED) check(fs.existsSync(path.join(plain, ...added.split('/'))), `The synthetic upgrade did not add ${added}.`);
    step(`Full route: synthetic ${NEXT_VERSION} built from this source upgraded the ${version} vault; doctor healthy`);
    if (overlaid) {
      const absorb = path.join(context.scratch, `vault-${version}-fast-next`);
      copyTree(overlaid, absorb);
      fullUpgrade(context, absorb, updater, next, { userData, toVersion: NEXT_VERSION, label: `Full ${version} + DEV overlay -> synthetic ${NEXT_VERSION}` });
      step(`Full route: synthetic ${NEXT_VERSION} absorbed the Fast overlay on ${version}; doctor healthy`);
    }
  }

  if (overlaid) {
    const fast = path.join(SOURCE_ROOT, 'scripts', 'local-update.mjs');
    runOk(context, overlaid, fast, ['--mode', 'rollback', '--all'], 'Fast rollback --all');
    assertManagedBytes(overlaid, published, 'after Fast rollback --all');
    check(!fs.existsSync(path.join(overlaid, ...OVERLAY_LEDGER.split('/'))), 'Fast rollback --all left the overlay ledger.');
    const verdict = doctor(context, overlaid, 'after Fast rollback --all');
    check(new RegExp(`^Installed version: ${version.replaceAll('.', '\\.')} \\(official release bytes\\)$`, 'mu').test(verdict.stdout), `The doctor does not report official ${version} bytes:\n${verdict.stdout}`);
    step(`Fast route: rollback --all restored the exact ${version} release bytes; doctor healthy`);
  }
  return { version, status: 'PASS', steps, reason: '' };
}

function appendStepSummary(lines) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${lines.join('\n')}\n`);
}

function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  const downloads = tempDirectory('firstbrain-published-downloads-');
  const results = [];
  let failures = 0;
  const sources = [];
  for (const source of options.sources) {
    if (source.kind !== 'published') {
      sources.push({ ...source, label: source.kind === 'tag' ? `tag ${source.value} (built from Git)` : `release ${source.value}` });
      continue;
    }
    try {
      sources.push(...publishedSources(source.value, downloads));
    } catch (error) {
      failures += 1;
      results.push({ label: `published releases of ${source.value}`, version: '?', status: 'FAIL', steps: [], reason: error.message });
      process.stdout.write(`FAIL published releases of ${source.value}: ${error.message}\n`);
    }
  }
  for (const source of sources) {
    const { label } = source;
    process.stdout.write(`== ${label}\n`);
    const context = createUpdaterContext('firstbrain-published-', { build: false });
    try {
      const release = source.kind === 'tag' ? buildTag(context, source.value) : resolveReleaseRoot(source.value);
      if (source.tag) {
        const count = compareWithTag(context, release, source.tag);
        process.stdout.write(`  ok the asset equals the build of tag ${source.tag} (${count} manifest hashes)\n`);
      }
      const result = checkRelease(context, release, label);
      if (source.tag) result.steps.unshift(`the asset equals the build of tag ${source.tag}`);
      results.push({ label, ...result });
      process.stdout.write(result.status === 'SKIP' ? `SKIP ${label}: ${result.reason}\n` : `PASS ${label}: ${result.version}\n`);
    } catch (error) {
      failures += 1;
      results.push({ label, version: '?', status: 'FAIL', steps: [], reason: error.message });
      process.stdout.write(`FAIL ${label}: ${error.message}\n`);
    } finally {
      if (options.keep) process.stdout.write(`   kept ${context.scratch}\n`);
      else disposeUpdaterContext(context);
    }
  }
  if (options.keep) process.stdout.write(`kept downloads in ${downloads}\n`);
  else removeDirectory(downloads);
  const tested = results.filter((result) => result.status === 'PASS').length;
  const summary = [`## Published upgrade (${process.platform}, Node.js ${process.versions.node})`, '', `Source version: ${CURRENT_VERSION}`, ''];
  for (const result of results) {
    summary.push(`- ${result.status} ${result.label}${result.reason ? `: ${result.reason.split('\n')[0]}` : ''}`);
    for (const line of result.steps) summary.push(`  - ${line}`);
  }
  appendStepSummary(summary);
  if (failures === 0 && tested === 0) {
    process.stdout.write('FAIL no release could be checked (every one was skipped).\n');
    process.exit(1);
  }
  process.stdout.write(`${failures === 0 ? 'PUBLISHED UPGRADE: PASS' : 'PUBLISHED UPGRADE: FAILED'} (${tested} checked, ${results.filter((result) => result.status === 'SKIP').length} skipped, ${failures} failed)\n`);
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) main();
