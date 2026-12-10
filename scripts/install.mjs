#!/usr/bin/env node
// Fresh FirstBrain installation into the current directory. Run it from a built release, inside the
// empty target directory:
//
//   node <release>/scripts/install.mjs --mode plan|apply|verify|finalize [--recover-previous]
//                                      [--language <name>] [--harness claude|kilo|both]
//
// Plan is read-only. Apply copies the payload under an external transaction journal and rolls back on
// failure; --recover-previous (Apply only) first removes the created paths an interrupted Apply
// recorded. Verify checks the applied payload and, when the Kilo harness is enabled, the Kilo runtime.
// Finalize creates the local Git baseline commit and writes .firstbrain-version last. Exits 0 on
// success and 1 on any failure.
//
// --harness claude|kilo|both (Plan and Apply only; default claude) selects the enabled harnesses that
// Apply writes into .brain/config.json (harnesses.kilo.enabled and harnesses.claudeCode.enabled):
// claude enables only Claude Code (the primary harness), kilo only the experimental Kilo adapter, and
// both enables both. The Kilo CLI, its model catalog, and its project configuration are checked only
// when Kilo is enabled; Claude Code is reported (a missing or old CLI is a warning, the installed
// doctor's adapter self-check is the hard check). Change the selection later by editing
// .brain/config.json.
//
// --language <name> (Plan and Apply only; default English) sets the reply language: Apply writes it
// as "language" into .brain/config.json, directly after brainVersion, and the main agent of every
// harness replies to the user in that language. A language name such as English, Turkish, or
// "Brazilian Portuguese" (letters, spaces, apostrophes, hyphens, and parentheses; at most 64
// characters). Change it later by editing .brain/config.json.
//
// Flag names and mode values are case-insensitive.
import path from 'node:path';

import { isFile, isNullOrWhiteSpace, psContains, psGet, psNe, psString, resolveExecutable } from './lib/compat.mjs';
import {
  DEFAULT_INSTALL_HARNESS,
  DEFAULT_REPLY_LANGUAGE,
  INSTALL_HARNESSES,
  MINIMUM_CLAUDE_CODE_VERSION,
  PACKAGE_DISPLAY_NAME,
  PACKAGE_VERSION,
  REQUIRED_PLUGIN_RELATIVE_PATH,
  assertPackageInstalledPayload,
  assertPackageKiloRuntime,
  assertPackageNoRemote,
  assertPackageNodeVersion,
  assertPackageTarget,
  formatPackageKiloVersionWarning,
  getPackageCanonicalPath,
  getPackageClaudeCodeStatus,
  getPackageEnabledHarnesses,
  getPackageEntryScriptPath,
  getPackageInstallEntries,
  getPackageReleaseManifest,
  getPackageScriptRoot,
  getPackageTargetState,
  getPackageTransactionPath,
  invokePackageApplyFresh,
  invokePackageFinalizeGit,
  invokePackageGit,
  invokePackageRecoverInstall,
  readPackageJson,
  setPackageTransactionStatus,
  rejectRepeatedArgument,
  testPackageLanguageName,
} from './lib/package-common.mjs';

const MODES = { plan: 'Plan', apply: 'Apply', verify: 'Verify', finalize: 'Finalize' };
const USAGE = 'Usage: node <release>/scripts/install.mjs --mode plan|apply|verify|finalize [--recover-previous] [--language <name>] [--harness claude|kilo|both]';

/**
 * `--mode <plan|apply|verify|finalize>` (required), `--recover-previous`, `--language <name>`, and
 * `--harness claude|kilo|both`; `--name=<value>` works too. `language` and `harness` are null when
 * the option is absent.
 */
export function parseInstallArguments(argv) {
  const options = { mode: null, recoverPrevious: false, language: null, harness: null };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    rejectRepeatedArgument(seen, name, argument);
    if (name === 'recover-previous' && match[2] === undefined) { options.recoverPrevious = true; continue; }
    if (name !== 'mode' && name !== 'language' && name !== 'harness') throw new Error(`Unknown argument: ${argument}`);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing a value for --${name}. ${USAGE}`);
      value = argv[index];
    }
    if (name === 'language') {
      if (!testPackageLanguageName(String(value))) throw new Error(`Invalid --language value '${value}'; use a language name such as English or Turkish (letters, spaces, apostrophes, hyphens, and parentheses; at most 64 characters).`);
      options.language = String(value);
      continue;
    }
    if (name === 'harness') {
      const harness = String(value).toLowerCase();
      if (!Object.hasOwn(INSTALL_HARNESSES, harness)) throw new Error(`Invalid --harness value '${value}'; expected claude, kilo, or both.`);
      options.harness = harness;
      continue;
    }
    const mode = MODES[String(value).toLowerCase()];
    if (!mode) throw new Error(`Invalid --mode value '${value}'; expected plan, apply, verify, or finalize.`);
    options.mode = mode;
  }
  if (options.mode === null) throw new Error(`Missing required argument --mode. ${USAGE}`);
  if (options.language !== null && options.mode !== 'Plan' && options.mode !== 'Apply') throw new Error('--language is valid only with --mode plan or apply.');
  if (options.harness !== null && options.mode !== 'Plan' && options.mode !== 'Apply') throw new Error('--harness is valid only with --mode plan or apply.');
  return options;
}

// The enabled harnesses as text, e.g. "claude (Claude Code)".
function harnessText(name) {
  const enabled = INSTALL_HARNESSES[name];
  return `${name} (${[enabled.claudeCode ? 'Claude Code' : '', enabled.kilo ? 'Kilo' : ''].filter(Boolean).join(' and ')})`;
}

// Claude Code is reported, never required here: a missing or old CLI is a warning, and the installed
// doctor's adapter self-check is the hard check once a session runs. Shown only while it is enabled.
function claudeCodeStatusLine(workingDirectory, kiloEnabled) {
  const claude = getPackageClaudeCodeStatus(workingDirectory);
  if (claude.supported) return `Claude Code harness: ${claude.detail}`;
  return `WARNING: Claude Code harness unavailable: ${claude.detail} Install Claude Code ${MINIMUM_CLAUDE_CODE_VERSION} or later before using it${kiloEnabled ? '; Kilo is unaffected' : ''}.`;
}

/** Runs one installer mode for the target in `cwd`; output lines go to `write`. */
export async function runInstall({ mode, recoverPrevious = false, language = null, harness = null }, {
  cwd = process.cwd(),
  packageRoot = getPackageScriptRoot(import.meta.url),
  write = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  assertPackageNodeVersion();
  const replyLanguage = language === null || language === undefined ? DEFAULT_REPLY_LANGUAGE : String(language);
  if (!testPackageLanguageName(replyLanguage)) throw new Error(`Invalid reply language '${replyLanguage}'; use a language name such as English or Turkish.`);
  const harnessName = harness === null || harness === undefined ? DEFAULT_INSTALL_HARNESS : String(harness);
  if (!Object.hasOwn(INSTALL_HARNESSES, harnessName)) throw new Error(`Invalid harness '${harnessName}'; expected claude, kilo, or both.`);
  const selected = INSTALL_HARNESSES[harnessName];
  const targetRoot = getPackageCanonicalPath(cwd);
  assertPackageTarget(packageRoot, targetRoot);
  const manifest = getPackageReleaseManifest(packageRoot);

  if (recoverPrevious) {
    if (mode !== 'Apply') throw new Error('--recover-previous is valid only with --mode apply.');
    invokePackageRecoverInstall(targetRoot, { write });
  }

  const state = await getPackageTargetState(targetRoot, manifest);
  switch (mode) {
    case 'Plan': {
      if (state === 'Collision') throw new Error('Fresh installation target is not empty. No existing file will be overwritten.');
      if (resolveExecutable(process.platform === 'win32' ? 'git.exe' : 'git') === null) throw new Error('Git is required for the requested installation baseline commit.');
      const kiloStatus = selected.kilo
        ? assertPackageKiloRuntime(targetRoot, path.join(packageRoot, 'release', 'payload', '.kilo', 'kilo.json'), path.join(packageRoot, 'release', 'payload', '.brain', 'config.json'))
        : null;
      const kiloWarning = formatPackageKiloVersionWarning(kiloStatus);
      write('INSTALL PLAN: PASS (read-only)');
      if (kiloWarning) write(kiloWarning);
      write(`Target (current directory only): ${targetRoot}`);
      write(`Package: ${packageRoot}`);
      write(`Version: ${PACKAGE_VERSION}`);
      write(`Target state: ${state}`);
      write(`Payload files: ${getPackageInstallEntries(manifest).length}`);
      write(`Required plugin: ${REQUIRED_PLUGIN_RELATIVE_PATH} (SHA-256 verified)`);
      write(`Reply language: ${replyLanguage} (written to .brain/config.json by Apply)`);
      write(`Harnesses: ${harnessText(harnessName)} (written to .brain/config.json by Apply)`);
      write(selected.kilo ? 'Kilo harness: CLI, model catalog, and project configuration checked' : 'Kilo harness: disabled (not checked; install with --harness kilo or both to enable it)');
      write('Version marker action: Finalize only, after baseline commit');
      if (selected.claudeCode) write(claudeCodeStatusLine(targetRoot, selected.kilo));
      break;
    }
    case 'Apply': {
      if (state === 'Collision') throw new Error('Fresh installation target is not empty. Apply refuses every overwrite.');
      if (state === 'Installed') { write('INSTALL APPLY: NO-OP (exact healthy version already installed)'); break; }
      if (state === 'Applied') { write('INSTALL APPLY: NO-OP (payload already applied and verified)'); break; }
      const journalPath = getPackageTransactionPath(targetRoot);
      if (isFile(journalPath)) {
        const prior = readPackageJson(journalPath);
        if (psContains(['Applying', 'RollbackFailed'], psString(psGet(prior, 'status')))) {
          throw new Error(`An incomplete external transaction exists at ${journalPath}. Inspect it and rerun Apply with --recover-previous.`);
        }
      }
      const transaction = invokePackageApplyFresh(packageRoot, targetRoot, manifest, { language: replyLanguage, harness: harnessName });
      await assertPackageInstalledPayload(targetRoot, manifest, { verifyAllPayload: true, packageRoot });
      write('INSTALL APPLY: PASS');
      write(`External journal: ${transaction.path}`);
      write(`External backup root: ${transaction.data.backupRoot}`);
      write(`Reply language: ${replyLanguage}`);
      write(`Harnesses: ${harnessText(harnessName)}`);
      write('Version marker: intentionally absent');
      break;
    }
    case 'Verify': {
      if (state === 'Fresh' || state === 'Collision') throw new Error(`No applied ${PACKAGE_DISPLAY_NAME} payload exists in the current directory.`);
      await assertPackageInstalledPayload(targetRoot, manifest, { verifyAllPayload: state === 'Applied', requireVersion: state === 'Installed', packageRoot });
      const enabled = getPackageEnabledHarnesses(readPackageJson(path.join(targetRoot, '.brain', 'config.json')));
      const kiloStatus = enabled.kilo
        ? assertPackageKiloRuntime(targetRoot, path.join(targetRoot, '.kilo', 'kilo.json'), path.join(targetRoot, '.brain', 'config.json'))
        : null;
      const kiloWarning = formatPackageKiloVersionWarning(kiloStatus);
      setPackageTransactionStatus(targetRoot, 'Verified');
      write('INSTALL VERIFY: PASS (target read-only)');
      if (kiloWarning) write(kiloWarning);
      write(`Target state: ${state}`);
      write('Release hashes, installed hashes, plugin, config, version state, and no-remote policy passed.');
      write(enabled.kilo ? 'Kilo harness: enabled; CLI, model catalog, and project configuration passed' : 'Kilo harness: disabled (not checked)');
      if (enabled.claudeCode) write(claudeCodeStatusLine(targetRoot, enabled.kilo));
      break;
    }
    case 'Finalize': {
      if (state === 'Installed') {
        assertPackageNoRemote(targetRoot);
        const status = invokePackageGit(targetRoot, ['status', '--porcelain']).output;
        if (!isNullOrWhiteSpace(status)) throw new Error('Existing installation is not clean; idempotent finalization will not commit unrelated changes.');
        const commit = invokePackageGit(targetRoot, ['rev-parse', 'HEAD']).output;
        write(`INSTALL FINALIZE: NO-OP (already finalized at ${commit})`);
        break;
      }
      if (state !== 'Applied') throw new Error('Finalize requires an applied and verified payload.');
      const journalPath = getPackageTransactionPath(targetRoot);
      if (!isFile(journalPath)) throw new Error('External install transaction journal is missing.');
      const journal = readPackageJson(journalPath);
      if (psNe(psGet(journal, 'status'), 'Verified')) throw new Error(`Verify must complete before Finalize. Current transaction status: ${psString(psGet(journal, 'status'))}`);
      await assertPackageInstalledPayload(targetRoot, manifest, { verifyAllPayload: true, packageRoot });
      const commit = await invokePackageFinalizeGit(packageRoot, targetRoot);
      setPackageTransactionStatus(targetRoot, 'Complete');
      write('INSTALL FINALIZE: PASS');
      write(`Baseline commit: ${commit}`);
      write('Git remotes: 0');
      write(`Version marker: ${PACKAGE_VERSION} (final target write)`);
      break;
    }
    default:
      throw new Error(`Unsupported mode: ${mode}`);
  }
}

// The package root comes from the path as invoked (getPackageScriptRoot), so a junction or symbolic
// link on the way to the release is refused. The Node version gate runs first.
if (getPackageEntryScriptPath(import.meta.url) !== null) {
  (async () => {
    assertPackageNodeVersion();
    return runInstall(parseInstallArguments(process.argv.slice(2)));
  })().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
