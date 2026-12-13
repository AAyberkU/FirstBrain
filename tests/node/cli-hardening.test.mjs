// Regression tests for the entry-point and command-line hardening: repeated options, link-safe entry detection, the POSIX package-root rule, the
// Linux process-list fallback, and the source-tree guard order.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseBuildArguments } from '../../scripts/build-release.mjs';
import { parseDoctorArguments } from '../../scripts/doctor.mjs';
import { parseInstallArguments } from '../../scripts/install.mjs';
import { getPackageRootFromScript, rejectRepeatedArgument } from '../../scripts/lib/package-common.mjs';
import { readLinuxProcessNames, testKiloRunning } from '../../scripts/local-update.mjs';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const isWindows = process.platform === 'win32';

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('repeated options are refused instead of the last one winning', () => {
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--mode', 'apply']), /--mode is given more than once/u);
  assert.throws(() => parseInstallArguments(['--mode=plan', '--recover-previous', '--recover-previous']), /--recover-previous is given more than once/u);
  assert.throws(() => parseDoctorArguments(['--mode', 'verify', '--mode=verify']), /--mode is given more than once/u);
  assert.throws(() => parseBuildArguments(['--force', '--force', '--output-directory', 'x']), /--force is given more than once/u);
  assert.deepEqual(parseInstallArguments(['--mode', 'plan', '--recover-previous']), { mode: 'Plan', recoverPrevious: true, language: null, harness: null, backup: null, secrets: null, scheduledDoctor: null, autoHint: null, review: null });
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--backup', 'off', '--backup=create']), /--backup is given more than once/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--harness', 'kilo', '--harness=both']), /--harness is given more than once/u);
  assert.throws(() => parseInstallArguments(['--mode', 'plan', '--language', 'English', '--language=Turkish']), /--language is given more than once/u);
  const seen = new Set();
  rejectRepeatedArgument(seen, '', 'positional');
  rejectRepeatedArgument(seen, '', 'positional');
  assert.equal(seen.size, 0);
});

test('the package root keeps the invoked path on Windows and resolves only its parent elsewhere', () => {
  const root = tempDir('kb-root-');
  try {
    const scripts = path.join(root, 'pkg', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    const resolved = getPackageRootFromScript(path.join(scripts, 'install.mjs'));
    assert.equal(resolved.toLowerCase(), path.join(root, 'pkg').toLowerCase());
    if (!isWindows) {
      const link = path.join(root, 'link');
      fs.symlinkSync(path.join(root, 'pkg'), link);
      // A link at the root itself stays visible to the reparse guards.
      assert.equal(getPackageRootFromScript(path.join(link, 'scripts', 'install.mjs')), link);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Kilo guard falls back to /proc on Linux and still fails closed without it', () => {
  const missingPs = () => ({ exitCode: 1, error: new Error('spawn ps ENOENT') });
  assert.equal(testKiloRunning(missingPs, 'linux', () => ['bash', 'kilo']), true);
  assert.equal(testKiloRunning(missingPs, 'linux', () => ['bash']), false);
  assert.throws(() => testKiloRunning(missingPs, 'linux', () => null), /Cannot list running processes/u);
  assert.throws(() => testKiloRunning(missingPs, 'darwin'), /Cannot list running processes/u);
  const proc = tempDir('kb-proc-');
  try {
    fs.mkdirSync(path.join(proc, '42'));
    fs.writeFileSync(path.join(proc, '42', 'comm'), 'kilo\n');
    fs.mkdirSync(path.join(proc, 'self'));
    assert.deepEqual(readLinuxProcessNames(proc), ['kilo']);
    assert.equal(readLinuxProcessNames(path.join(proc, 'missing')), null);
  } finally {
    fs.rmSync(proc, { recursive: true, force: true });
  }
});

test('vault entry scripts still run when started through a junction or link', { skip: false }, () => {
  const root = tempDir('kb-entry-');
  try {
    const link = path.join(root, 'scripts-link');
    const target = path.join(sourceRoot, 'release', 'payload', '.brain', 'managed', 'scripts');
    try {
      fs.symlinkSync(target, link, isWindows ? 'junction' : 'dir');
    } catch (error) {
      test.skip(`cannot create a directory link here: ${error.code}`);
      return;
    }
    for (const script of ['brain-doctor.mjs', 'brain-checkpoint.mjs']) {
      const result = spawnSync(process.execPath, [path.join(link, script), '--no-such-option'], { cwd: root, encoding: 'utf8' });
      // Before the fix the entry check compared the unresolved path, skipped main and exited 0 silently.
      assert.notEqual(result.status, 0, `${script} must not exit 0 silently`);
      assert.match(`${result.stderr}${result.stdout}`, /\S/u, `${script} must report something`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
