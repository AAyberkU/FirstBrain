#!/usr/bin/env node
// Builds a FirstBrain release from this source checkout:
//
//   node scripts/build-release.mjs --output-directory <dir> [--plugin-path <file.mjs>] [--force]
//
// Copies README.md, brain.md, SETUP.md, LICENSE, docs, migrations, data-steps, scripts, and
// release into <dir>/firstbrain-<version>, places the reviewed Kilo plugin (src/firstbrain.mjs by
// default) into the reserved payload slot, hashes every file into release/manifest.json, and verifies
// the result with the same manifest check the installer uses. Exits 0 on success and 1 on any failure.
//
// Notes:
// - Flag names and the enumerations are case-insensitive.
// - Files with the Windows Hidden or System attribute are hashed like every other file.
// - Manifest records are ordered by ordinal comparison of the relative path (0.4.x archives used a
//   culture-aware order). Consumers index records by path, so the order is not a contract.
import fs from 'node:fs';
import path from 'node:path';

import { dotnetUtcNow, exists, isDirectory, isFile, isNullOrWhiteSpace, netTrim, psEq, psNe, readTextLenient, toUpperInvariant } from './lib/compat.mjs';
import {
  FINALIZE_VERSION_RELATIVE_PATH,
  MINIMUM_CLAUDE_CODE_VERSION,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  REQUIRED_KILO_MODELS,
  REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH,
  REQUIRED_PLUGIN_RELATIVE_PATH,
  SUPPORTED_KILO_VERSION,
  assertPackageNodeVersion,
  assertPackageNoReparseAncestors,
  getPackageCanonicalPath,
  getPackageEntryScriptPath,
  getPackageReleaseManifest,
  getPackageScriptRoot,
  getPackageSha256,
  testPackageManagedInstallPath,
  testPackagePathInside,
  writePackageJsonAtomic,
  rejectRepeatedArgument,
} from './lib/package-common.mjs';

const USAGE = 'Usage: node scripts/build-release.mjs --output-directory <dir> [--plugin-path <file.mjs>] [--force]';
const ROOT_FILES = ['README.md', 'brain.md', 'SETUP.md', 'LICENSE'];
const ROOT_DIRECTORIES = ['docs', 'migrations', 'data-steps', 'scripts', 'release'];
// The Fast route refuses the same names (Test-PackageStrayPayloadName).
const STRAY_ENV = /^\.env(?:$|\.)/iu;
const STRAY_EXTENSION = /\.(?:key|pem|pfx|p12|log|tmp|bak|orig|swp)$/iu;
const STRAY_NAMES = ['Thumbs.db', 'Desktop.ini', '.DS_Store'];

/** `--output-directory`, `--plugin-path` (values) and `--force` (switch); `--name=value` works too. */
export function parseBuildArguments(argv) {
  const options = { outputDirectory: null, pluginPath: '', force: false };
  const valued = { 'output-directory': 'outputDirectory', 'plugin-path': 'pluginPath' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    rejectRepeatedArgument(seen, name, argument);
    if (name === 'force' && match[2] === undefined) { options.force = true; continue; }
    if (!Object.hasOwn(valued, name)) throw new Error(`Unknown argument: ${argument}`);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing a value for --${name}.`);
      value = argv[index];
    }
    options[valued[name]] = value;
  }
  if (isNullOrWhiteSpace(options.outputDirectory)) throw new Error(`Missing required argument --output-directory. ${USAGE}`);
  return options;
}

/** [System.IO.Path]::GetExtension: the text from the last dot of the file name, '' for a trailing dot. */
function netExtension(filePath) {
  const name = path.basename(filePath);
  const dot = name.lastIndexOf('.');
  return dot < 0 || dot === name.length - 1 ? '' : name.slice(dot);
}

function copyError(error, source) {
  if (error?.code === 'ENOENT' && !exists(source)) return new Error(`Cannot find path '${source}' because it does not exist.`);
  return error;
}

/** Copy-Item -LiteralPath <file> -Destination <file> (overwrites an existing destination file). */
function copyFile(source, destination) {
  try { fs.copyFileSync(source, destination); } catch (error) { throw copyError(error, source); }
}

/**
 * Copy-Item -Recurse of a directory into a new destination, built on readdir/copyFile (fs.cpSync
 * garbles non-ASCII destination paths on Node 24 for Windows). Links are followed like Copy-Item.
 */
function copyDirectory(source, destination) {
  if (!isDirectory(source)) throw new Error(`Cannot find path '${source}' because it does not exist.`);
  fs.mkdirSync(destination);
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    const to = path.join(destination, name);
    if (fs.statSync(from).isDirectory()) copyDirectory(from, to);
    else copyFile(from, to);
  }
}

/** Get-ChildItem -File -Recurse order: a directory's files before its subdirectories, names in order. */
function listFiles(directory) {
  const files = [];
  const directories = [];
  const names = fs.readdirSync(directory).sort((left, right) => {
    const a = toUpperInvariant(left);
    const b = toUpperInvariant(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  for (const name of names) {
    const full = path.join(directory, name);
    if (fs.statSync(full).isDirectory()) directories.push(full); else files.push(full);
  }
  for (const child of directories) files.push(...listFiles(child));
  return files;
}

/**
 * The trimmed text of a marker file: decoded as UTF-8 (a BOM is stripped) with Unicode whitespace
 * (e.g. U+00A0) trimmed.
 */
function readMarkerTrimmed(filePath) {
  if (!isFile(filePath)) throw new Error(`Cannot find path '${filePath}' because it does not exist.`);
  const bytes = fs.readFileSync(filePath);
  if (bytes.length === 0) throw new Error('You cannot call a method on a null-valued expression.');
  return netTrim(readTextLenient(bytes));
}

/** Builds the release; returns the output lines (the caller prints them). */
export function buildRelease({ outputDirectory, pluginPath = '', force = false }, packageRoot = getPackageScriptRoot(import.meta.url)) {
  assertPackageNodeVersion();
  assertPackageNoReparseAncestors(packageRoot);
  const requestedPlugin = isNullOrWhiteSpace(pluginPath) ? path.join(packageRoot, 'src', 'firstbrain.mjs') : pluginPath;
  const plugin = getPackageCanonicalPath(requestedPlugin);
  assertPackageNoReparseAncestors(plugin);
  if (!isFile(plugin)) throw new Error(`Plugin file does not exist: ${plugin}`);
  if (psNe(netExtension(plugin), '.mjs')) throw new Error('PluginPath must identify a .mjs file.');
  if (fs.statSync(plugin).size <= 0) throw new Error('Plugin file is empty.');
  const reservedSource = path.join(packageRoot, 'release', 'payload', '.kilo', 'plugin');
  if (testPackagePathInside(reservedSource, plugin)) throw new Error('Plugin must be supplied externally, not taken from the reserved source payload slot.');

  const outputParent = getPackageCanonicalPath(outputDirectory);
  assertPackageNoReparseAncestors(outputParent);
  if (!isDirectory(outputParent)) fs.mkdirSync(outputParent, { recursive: true });
  const output = path.join(outputParent, `${PACKAGE_NAME}-${PACKAGE_VERSION}`);
  if (exists(output)) {
    if (!force) throw new Error(`Release output already exists: ${output}`);
    fs.rmSync(output, { recursive: true, force: true });
  }
  fs.mkdirSync(output);

  for (const file of ROOT_FILES) copyFile(path.join(packageRoot, file), path.join(output, file));
  for (const directory of ROOT_DIRECTORIES) copyDirectory(path.join(packageRoot, directory), path.join(output, directory));
  // Never ship credential-like, log, temporary, or OS metadata files from the payload (the Fast route
  // refuses the same names, see Test-PackageStrayPayloadName).
  for (const file of listFiles(path.join(output, 'release', 'payload'))) {
    const name = path.basename(file);
    if (STRAY_ENV.test(name) || STRAY_EXTENSION.test(name) || STRAY_NAMES.some((stray) => psEq(stray, name))) {
      throw new Error(`Release payload contains a credential-like, log, or temporary file: ${file.slice(output.length + 1)}`);
    }
  }
  const oldManifest = path.join(output, 'release', 'manifest.json');
  if (exists(oldManifest)) fs.rmSync(oldManifest, { force: true });
  const pluginDestination = path.join(output, ...REQUIRED_PLUGIN_RELATIVE_PATH.split('/'));
  const pluginEntry = path.join(output, ...REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH.split('/'));
  if (!isFile(pluginEntry) || fs.statSync(pluginEntry).size <= 0) throw new Error('Kilo 7.8.1 plugin entry module is missing or empty.');
  copyFile(plugin, pluginDestination);

  const versionInput = path.join(output, ...FINALIZE_VERSION_RELATIVE_PATH.split('/'));
  if (psNe(readMarkerTrimmed(versionInput), PACKAGE_VERSION)) throw new Error('Finalize version input does not match package version.');

  const records = [];
  for (const file of listFiles(output)) {
    const relative = file.slice(output.length + 1).replaceAll('\\', '/');
    if (psEq(relative, 'release/manifest.json')) continue;
    const installPath = relative.startsWith('release/payload/') ? relative.slice('release/payload/'.length) : null;
    const managed = installPath === null ? false : testPackageManagedInstallPath(installPath);
    let role = installPath === null ? 'package' : 'payload';
    if (psEq(relative, REQUIRED_PLUGIN_RELATIVE_PATH)) role = 'plugin';
    if (psEq(relative, REQUIRED_PLUGIN_ENTRY_RELATIVE_PATH)) role = 'plugin-entry';
    if (psEq(relative, FINALIZE_VERSION_RELATIVE_PATH)) role = 'finalize-version';
    records.push({ path: relative, installPath, managed, role, size: fs.statSync(file).size, sha256: getPackageSha256(file) });
  }
  records.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  if (records.filter((record) => record.role === 'plugin').length !== 1) throw new Error('Built release does not contain exactly one required plugin record.');

  const manifest = {
    schemaVersion: 1,
    package: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    supportedKiloVersion: SUPPORTED_KILO_VERSION,
    minimumClaudeCodeVersion: MINIMUM_CLAUDE_CODE_VERSION,
    requiredModels: [...REQUIRED_KILO_MODELS],
    generatedUtc: dotnetUtcNow(),
    hashAlgorithm: 'SHA-256',
    requiredPlugin: REQUIRED_PLUGIN_RELATIVE_PATH,
    finalizeVersion: FINALIZE_VERSION_RELATIVE_PATH,
    files: records,
  };
  const manifestPath = path.join(output, 'release', 'manifest.json');
  writePackageJsonAtomic(manifestPath, manifest);
  const verified = getPackageReleaseManifest(output);
  return [
    'RELEASE BUILD: PASS',
    `Output: ${output}`,
    `Files hashed: ${verified.files.length}`,
    `Plugin SHA-256: ${getPackageSha256(pluginDestination)}`,
    manifestPath,
  ];
}

function main() {
  assertPackageNodeVersion();
  const options = parseBuildArguments(process.argv.slice(2));
  for (const line of buildRelease(options)) process.stdout.write(`${line}\n`);
}

// The source root comes from the path as invoked (getPackageScriptRoot), so a junction or symbolic
// link on the way to the checkout is refused.
if (getPackageEntryScriptPath(import.meta.url) !== null) {
  try {
    main();
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  }
}
