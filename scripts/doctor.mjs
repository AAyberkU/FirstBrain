#!/usr/bin/env node
// Package doctor. Run it from a built release, inside an installed vault:
//
//   node <release>/scripts/doctor.mjs [--mode plan|verify] [--harness auto|kilo|claude-code]
//
// Plan prints the check list (read-only). Verify checks the installed payload against this release
// (allowing a valid DEV overlay), then runs the vault's installed doctor in Verify mode and prints
// `PACKAGE DOCTOR: PASS` when it is healthy. Auto selects ClaudeCode when CLAUDECODE=1 (set by Claude
// Code), otherwise Kilo. Exits 0 on success and 1 when unhealthy or on any failure.
//
// Flag names and values are case-insensitive; `claudecode` works as well as `claude-code`. The overlay
// ledger check comes from this release's doctor source (release/payload/.brain/runtime/doctor); the
// doctor itself is the one installed in the vault. A vault without the doctor core fails with
// `Doctor core is missing: <path>`.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isFile } from './lib/compat.mjs';
import {
  INSTALLED_MANIFEST_RELATIVE_PATH,
  assertPackageInstalledPayload,
  assertPackageNodeVersion,
  assertPackageTarget,
  getPackageCanonicalPath,
  getPackageEntryScriptPath,
  getPackageReleaseManifest,
  getPackageScriptRoot,
  getPackageSha256,
  readPackageJson,
  rejectRepeatedArgument,
} from './lib/package-common.mjs';

const CHOICES = {
  mode: { plan: 'Plan', verify: 'Verify' },
  harness: { auto: 'Auto', kilo: 'Kilo', 'claude-code': 'ClaudeCode', claudecode: 'ClaudeCode' },
};
const EXPECTED = { mode: 'plan or verify', harness: 'auto, kilo, or claude-code' };
const DOCTOR_SOURCE_RELATIVE = 'release/payload/.brain/runtime/doctor/dev-overlay.mjs';
const DOCTOR_CORE_RELATIVE = '.brain/runtime/doctor/brain-doctor-core.mjs';

/** `--mode plan|verify` (default verify) and `--harness auto|kilo|claude-code` (default auto). */
export function parseDoctorArguments(argv) {
  const options = { mode: 'Verify', harness: 'Auto' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    if (!Object.hasOwn(CHOICES, name)) throw new Error(`Unknown argument: ${argument}`);
    rejectRepeatedArgument(seen, name, argument);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing a value for --${name}.`);
      value = argv[index];
    }
    const normalized = CHOICES[name][String(value).toLowerCase()];
    if (!normalized) throw new Error(`Invalid --${name} value '${value}'; expected ${EXPECTED[name]}.`);
    options[name] = normalized;
  }
  return options;
}

/** Runs the package doctor for the vault in `cwd`; returns the exit code (0 healthy, 1 unhealthy). */
export async function runPackageDoctor({ mode = 'Verify', harness = 'Auto' } = {}, {
  cwd = process.cwd(),
  packageRoot = getPackageScriptRoot(import.meta.url),
  write = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  assertPackageNodeVersion();
  const targetRoot = getPackageCanonicalPath(cwd);
  assertPackageTarget(packageRoot, targetRoot);
  const manifest = getPackageReleaseManifest(packageRoot);

  if (mode === 'Plan') {
    write('PACKAGE DOCTOR PLAN: PASS (read-only)');
    write(`Target (current directory only): ${targetRoot}`);
    write(`Harness selection: ${harness} (Auto uses ClaudeCode when CLAUDECODE=1, otherwise Kilo)`);
    write('Checks: release hashes, installed hashes, version, accepted config and harnesses, Kilo plugin (when enabled), Claude Code adapter (when enabled), portable folders, Git baseline, zero remotes, status, runtime hygiene.');
    return 0;
  }

  const overlaySource = path.join(packageRoot, ...DOCTOR_SOURCE_RELATIVE.split('/'));
  if (!isFile(overlaySource)) throw new Error(`Doctor core is missing: ${overlaySource}`);
  const { assertBrainDevOverlay } = await import(pathToFileURL(overlaySource).href);
  const installedManifestPath = path.join(targetRoot, ...INSTALLED_MANIFEST_RELATIVE_PATH.split('/'));
  const installedManifest = readPackageJson(installedManifestPath);
  const overlay = assertBrainDevOverlay(targetRoot, installedManifest, getPackageSha256(installedManifestPath));
  await assertPackageInstalledPayload(targetRoot, manifest, { requireVersion: true, devOverlay: overlay });
  const doctorCore = path.join(targetRoot, ...DOCTOR_CORE_RELATIVE.split('/'));
  if (!isFile(doctorCore)) throw new Error(`Doctor core is missing: ${doctorCore}`);
  const { invokeBrainDoctor } = await import(pathToFileURL(doctorCore).href);
  const result = await invokeBrainDoctor({ targetRoot, mode: 'Verify', harness, write });
  if (!result.healthy) return 1;
  write('PACKAGE DOCTOR: PASS');
  return 0;
}

// The package root comes from the path as invoked (getPackageScriptRoot), so a junction or symbolic
// link on the way to the release is refused. The Node version gate runs first.
if (getPackageEntryScriptPath(import.meta.url) !== null) {
  (async () => {
    assertPackageNodeVersion();
    return runPackageDoctor(parseDoctorArguments(process.argv.slice(2)));
  })().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
