#!/usr/bin/env node
// Fresh FirstBrain installation into the current directory. Run it from a built release, inside the
// empty target directory:
//
//   node <release>/scripts/install.mjs --mode plan|apply|verify|finalize [--recover-previous]
//                                      [--language <name>] [--harness claude|kilo|both]
//                                      [--backup create|create:<name>|url:<url>|off]
//                                      [--secrets vault|block] [--scheduled-doctor on|off]
//                                      [--auto-hint on|off] [--review on|off]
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
// Feature choices (Plan and Apply only; brain.md asks the user before Apply). Every feature is on by
// default; Plan prints what each choice will do and Apply records them:
// --backup (default create): create (or reuse) a PRIVATE GitHub repository named <folder>-backup with
//   the GitHub CLI (create:<name> picks the name) when gh is installed and logged in, or use the
//   repository URL the user supplies (url:<url>); Apply writes it as git.backup (remote "backup",
//   pushAfterCheckpoint true) and the daily checkpoint adds the remote and pushes. Without gh (or for a
//   public repository) the backup is skipped with a warning and the installation still succeeds. off
//   writes no git.backup.
// --secrets vault|block (default vault): secrets.mode.
// --scheduled-doctor on|off (default on): Finalize registers the daily scheduled doctor (Windows Task
//   Scheduler, macOS launchd, or the user's crontab) through the installed brain-doctor.mjs.
// --auto-hint on|off (default on): search.autoContext.
// --review on|off (default on with Claude Code, off for --harness kilo): review.enabled, and Finalize
//   registers the hourly brain-review check through the installed brain-claude.mjs.
// Apply writes the secrets, search, and review blocks explicitly whatever the choice, records the
// choices in the external journal, and creates .brain/runtime/state/feature-offer.json, so the
// one-time feature offer of upgraded vaults never appears in a fresh installation. A failed schedule
// registration is a warning with the manual command; Finalize still passes.
//
// Flag names and mode values are case-insensitive.
import path from 'node:path';

import { isFile, isNullOrWhiteSpace, psContains, psGet, psNe, psString, resolveExecutable } from './lib/compat.mjs';
import {
  DEFAULT_INSTALL_CHOICES,
  defaultGhRunner,
  parseBackupChoice,
  parseOnOff,
  planBackup,
  registerVaultSchedule,
  resolveBackup,
} from './lib/install-features.mjs';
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
const USAGE = 'Usage: node <release>/scripts/install.mjs --mode plan|apply|verify|finalize [--recover-previous] [--language <name>] [--harness claude|kilo|both] [--backup create|create:<name>|url:<url>|off] [--secrets vault|block] [--scheduled-doctor on|off] [--auto-hint on|off] [--review on|off]';
// The Plan- and Apply-only options and their option keys.
const CHOICE_OPTIONS = Object.freeze({
  language: 'language', harness: 'harness', backup: 'backup', secrets: 'secrets',
  'scheduled-doctor': 'scheduledDoctor', 'auto-hint': 'autoHint', review: 'review',
});

/**
 * `--mode <plan|apply|verify|finalize>` (required), `--recover-previous`, `--language <name>`,
 * `--harness claude|kilo|both`, and the feature choices `--backup`, `--secrets`,
 * `--scheduled-doctor`, `--auto-hint`, and `--review`; `--name=<value>` works too. Every option
 * other than mode and recover-previous is null when absent (its default applies).
 */
export function parseInstallArguments(argv) {
  const options = { mode: null, recoverPrevious: false, language: null, harness: null, backup: null, secrets: null, scheduledDoctor: null, autoHint: null, review: null };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    rejectRepeatedArgument(seen, name, argument);
    if (name === 'recover-previous' && match[2] === undefined) { options.recoverPrevious = true; continue; }
    if (name !== 'mode' && !Object.hasOwn(CHOICE_OPTIONS, name)) throw new Error(`Unknown argument: ${argument}`);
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
    if (name === 'backup') { options.backup = parseBackupChoice(value); continue; }
    if (name === 'secrets') {
      const secrets = String(value).toLowerCase();
      if (secrets !== 'vault' && secrets !== 'block') throw new Error(`Invalid --secrets value '${value}'; expected vault or block.`);
      options.secrets = secrets;
      continue;
    }
    if (name === 'scheduled-doctor' || name === 'auto-hint' || name === 'review') { options[CHOICE_OPTIONS[name]] = parseOnOff(name, value); continue; }
    const mode = MODES[String(value).toLowerCase()];
    if (!mode) throw new Error(`Invalid --mode value '${value}'; expected plan, apply, verify, or finalize.`);
    options.mode = mode;
  }
  if (options.mode === null) throw new Error(`Missing required argument --mode. ${USAGE}`);
  for (const [flag, key] of Object.entries(CHOICE_OPTIONS)) {
    if (options[key] !== null && options.mode !== 'Plan' && options.mode !== 'Apply') throw new Error(`--${flag} is valid only with --mode plan or apply.`);
  }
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

/**
 * The effective feature choices: each absent option takes its default (DEFAULT_INSTALL_CHOICES); the
 * brain-review default is on only while Claude Code is enabled, and on is refused without it.
 */
export function resolveInstallChoices({ backup = null, secrets = null, scheduledDoctor = null, autoHint = null, review = null } = {}, selected = INSTALL_HARNESSES[DEFAULT_INSTALL_HARNESS]) {
  if (review === true && !selected.claudeCode) throw new Error('--review on needs the Claude Code harness (brain-review runs only in Claude Code); use --harness claude or both, or --review off.');
  return {
    backup: backup ?? DEFAULT_INSTALL_CHOICES.backup,
    secrets: secrets ?? DEFAULT_INSTALL_CHOICES.secrets,
    scheduledDoctor: scheduledDoctor ?? DEFAULT_INSTALL_CHOICES.scheduledDoctor,
    autoHint: autoHint ?? DEFAULT_INSTALL_CHOICES.autoHint,
    review: review ?? (selected.claudeCode ? DEFAULT_INSTALL_CHOICES.review : false),
  };
}

const onOff = (value) => (value ? 'on' : 'off');

// The Plan and Apply lines of the four choices other than the backup.
function choiceLines(choices, verb) {
  return [
    `Secrets: ${choices.secrets}${choices.secrets === 'vault' ? ' (credentials the user gives are kept as plain text in secrets/; --secrets block refuses them)' : ' (credential material is refused in every persisted text)'}`,
    `Scheduled doctor: ${onOff(choices.scheduledDoctor)}${choices.scheduledDoctor ? ` (daily, read-only; ${verb})` : ''}`,
    `Auto-hint: ${onOff(choices.autoHint)} (search.autoContext${choices.autoHint ? '; at most two matching passages, 2,000 characters, per prompt' : ''})`,
    `Brain-review: ${onOff(choices.review)}${choices.review ? ` (review.enabled; monthly, hourly check ${verb})` : ''}`,
  ];
}

/** Runs one installer mode for the target in `cwd`; output lines go to `write`. */
export async function runInstall({ mode, recoverPrevious = false, language = null, harness = null, backup = null, secrets = null, scheduledDoctor = null, autoHint = null, review = null }, {
  cwd = process.cwd(),
  packageRoot = getPackageScriptRoot(import.meta.url),
  write = (line) => process.stdout.write(`${line}\n`),
  env = process.env,
  runGh = defaultGhRunner(env),
  runNode,
} = {}) {
  assertPackageNodeVersion();
  const replyLanguage = language === null || language === undefined ? DEFAULT_REPLY_LANGUAGE : String(language);
  if (!testPackageLanguageName(replyLanguage)) throw new Error(`Invalid reply language '${replyLanguage}'; use a language name such as English or Turkish.`);
  const harnessName = harness === null || harness === undefined ? DEFAULT_INSTALL_HARNESS : String(harness);
  if (!Object.hasOwn(INSTALL_HARNESSES, harnessName)) throw new Error(`Invalid harness '${harnessName}'; expected claude, kilo, or both.`);
  const selected = INSTALL_HARNESSES[harnessName];
  const choices = resolveInstallChoices({ backup, secrets, scheduledDoctor, autoHint, review }, selected);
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
      if (state === 'Fresh') {
        write('Feature choices (written to .brain/config.json by Apply; change them with --backup, --secrets, --scheduled-doctor, --auto-hint, and --review):');
        for (const line of planBackup(choices.backup, targetRoot, runGh).lines) write(line);
        for (const line of choiceLines(choices, 'registered by Finalize')) write(line);
      }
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
      // The backup repository is resolved (and created with gh when needed) before any target write; a
      // skipped backup is a warning, never a failure.
      const backupResult = resolveBackup(choices.backup, targetRoot, runGh);
      const recorded = {
        backup: backupResult.outcome,
        backupRepository: backupResult.repository,
        secrets: choices.secrets,
        scheduledDoctor: choices.scheduledDoctor,
        autoHint: choices.autoHint,
        review: choices.review,
      };
      const transaction = invokePackageApplyFresh(packageRoot, targetRoot, manifest, {
        language: replyLanguage,
        harness: harnessName,
        features: { backupUrl: backupResult.url, secrets: choices.secrets, autoHint: choices.autoHint, review: choices.review },
        choices: recorded,
        featureOffer: { schemaVersion: 1, status: 'chosen-at-install', version: PACKAGE_VERSION, at: new Date().toISOString(), choices: { ...recorded, backup: backupResult.url !== null } },
      });
      await assertPackageInstalledPayload(targetRoot, manifest, { verifyAllPayload: true, packageRoot });
      write('INSTALL APPLY: PASS');
      write(`External journal: ${transaction.path}`);
      write(`External backup root: ${transaction.data.backupRoot}`);
      write(`Reply language: ${replyLanguage}`);
      write(`Harnesses: ${harnessText(harnessName)}`);
      for (const line of backupResult.lines) write(line);
      for (const line of choiceLines(choices, 'registered by Finalize')) write(line);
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
      // The schedules are registered after the final target write: they change only the OS scheduler.
      const recorded = psGet(journal, 'choices');
      if (recorded !== null && recorded !== undefined) {
        if (psGet(recorded, 'backup') === 'created' || psGet(recorded, 'backup') === 'reused' || psGet(recorded, 'backup') === 'url') {
          write('Backup remote: "backup" from git.backup; the first daily checkpoint adds it and pushes');
        }
        write(psGet(recorded, 'scheduledDoctor') === true ? registerVaultSchedule(targetRoot, 'scheduledDoctor', { env, runNode }) : 'Scheduled doctor: off');
        write(psGet(recorded, 'review') === true ? registerVaultSchedule(targetRoot, 'review', { env, runNode }) : 'Brain-review schedule: off');
      }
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
