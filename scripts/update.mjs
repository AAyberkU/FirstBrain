#!/usr/bin/env node
// Full versioned upgrade of the FirstBrain vault in the current directory. Run it from a built
// release, inside the vault:
//
//   node <release>/scripts/update.mjs --mode plan|apply|verify|finalize|rollback [--recover-previous]
//
// Plan is read-only. Apply verifies the predecessor (the `from` version of the single reviewed
// migration edge to this release), journals external byte-for-byte backups, replaces, creates, and
// removes managed paths, migrates the configuration, runs the reviewed data steps, absorbs an intact
// DEV overlay, and rolls back on any failure; --recover-previous (Apply only) first rolls back an
// abandoned Apply whose owner process is gone. Verify proves the applied state while the marker and
// installed manifest keep the predecessor version. Finalize commits the exact journaled tree through
// an alternate index, promotes the installed manifest, and writes .firstbrain-version last; an
// interrupted Finalize resumes on the next run. Rollback undoes an Applied or Verified update (before
// Finalize creates the upgrade commit), or completes an interrupted rollback. Exits 0 on success and 1
// on any failure.
//
// The 0.4.2 -> 1.0.0 edge also moves the package from the pre-1.0 identity to FirstBrain: the identity data step
// renames the generated markers, Apply replaces the Kilo plugin files by their new names, and Finalize
// moves .beyin-version to .firstbrain-version. Apply and Rollback hold the runtime write locks while
// they change vault data, so Brain automation cannot write a daily file in between. Plan and Apply
// refuse while the pre-1.0 transaction root (%LOCALAPPDATA%\KiloBrain) records unfinished work for
// this vault; that root is never written.
//
// Flag names and mode values are case-insensitive. Each release upgrades only from the predecessor of
// its single reviewed migration edge; older vaults upgrade release by release. The internals are
// documented in scripts/lib/package-update.mjs.
import { exists, isDirectory, isFile, isNullOrWhiteSpace, joinRelative } from './lib/compat.mjs';
import {
  LEGACY_VERSION_MARKER_NAME,
  PACKAGE_VERSION,
  VERSION_MARKER_NAME,
  assertPackageLegacyTransactionRootIdle,
  assertPackageNodeVersion,
  assertPackageTarget,
  getPackageCanonicalPath,
  getPackageEntryScriptPath,
  getPackageReleaseManifest,
  getPackageScriptRoot,
  invokePackageGit,
  rejectRepeatedArgument,
} from './lib/package-common.mjs';
import {
  IDENTITY_STEP_ID,
  enterPackageRuntimeLocks,
  enterPackageTargetLock,
  exitPackageRuntimeLocks,
  exitPackageTargetLock,
  formatPackageInstalledVersion,
  getPackageRuntimeLockTimeout,
} from './lib/package-fast.mjs';
import {
  assertUpdateAppliedState,
  assertUpdateExternalRoots,
  assertUpdateHarnessRuntime,
  assertUpdateNoActiveKilo,
  assertUpdatePredecessorMarker,
  formatUpdateHarnessGates,
  getUpdateAddManagedPaths,
  getUpdateJournalPath,
  getUpdateLockParent,
  getUpdateMigration,
  getUpdatePredecessorMarker,
  getUpdatePredecessorPackage,
  getUpdateRemoveManagedPaths,
  getUpdateReplaceManagedPaths,
  getUpdateState,
  getUpdateTransaction,
  invokeUpdateApply,
  invokeUpdateFinalize,
  invokeUpdateOperatorRollback,
  invokeUpdateRecoverPrevious,
  resetUpdateState,
  saveUpdateJournal,
  testUpdateAbandonedTransaction,
  updateState,
} from './lib/package-update.mjs';

const MODES = { plan: 'Plan', apply: 'Apply', verify: 'Verify', finalize: 'Finalize', rollback: 'Rollback' };
const USAGE = 'Usage: node <release>/scripts/update.mjs --mode plan|apply|verify|finalize|rollback [--recover-previous]';

/** `--mode <plan|apply|verify|finalize|rollback>` (required) and `--recover-previous`; `--mode=<value>` works too. */
export function parseUpdateArguments(argv) {
  const options = { mode: null, recoverPrevious: false };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    rejectRepeatedArgument(seen, name, argument);
    if (name === 'recover-previous' && match[2] === undefined) { options.recoverPrevious = true; continue; }
    if (name !== 'mode') throw new Error(`Unknown argument: ${argument}`);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing a value for --mode. ${USAGE}`);
      value = argv[index];
    }
    const mode = MODES[String(value).toLowerCase()];
    if (!mode) throw new Error(`Invalid --mode value '${value}'; expected plan, apply, verify, finalize, or rollback.`);
    options.mode = mode;
  }
  if (options.mode === null) throw new Error(`Missing required argument --mode. ${USAGE}`);
  return options;
}

/** Runs one updater mode for the vault in `cwd`; output lines go to `write`. */
export async function runUpdate({ mode, recoverPrevious = false }, {
  cwd = process.cwd(),
  packageRoot = getPackageScriptRoot(import.meta.url),
  write = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  assertPackageNodeVersion();
  resetUpdateState();
  const targetRoot = getPackageCanonicalPath(cwd);
  assertPackageTarget(packageRoot, targetRoot);
  assertUpdateExternalRoots(targetRoot);
  // The target lock moved with the 1.0.0 rename, so a pre-1.0 tool still working on this vault would
  // not be excluded by it: its old root must record no unfinished work (read only).
  if (mode === 'Plan' || mode === 'Apply') assertPackageLegacyTransactionRootIdle(targetRoot);
  // The target lock directory is shared with the Fast route; it is taken after the external roots are
  // known to lie outside the target. Apply and Rollback also hold the runtime write locks from the
  // data-step evaluation through the last data promotion (or restoration).
  let lock = null;
  let runtimeLocks = [];
  if (mode === 'Apply' || mode === 'Finalize' || mode === 'Rollback') lock = enterPackageTargetLock(getUpdateLockParent(), targetRoot, 'Another Fast or Full update owns this target.');
  try {
    // Only inside a vault (a directory without runtime state fails below without being written to).
    if ((mode === 'Apply' || mode === 'Rollback') && isDirectory(joinRelative(targetRoot, '.brain/runtime/state'))) runtimeLocks = enterPackageRuntimeLocks(targetRoot, getPackageRuntimeLockTimeout());
    const manifest = getPackageReleaseManifest(packageRoot);
    // A pending or interrupted DEV overlay transaction always blocks every mode until it is recovered.
    // An intact active overlay is absorbed: the predecessor check accepts exactly its hash-bound bytes,
    // backups capture them, Apply retires the ledger, and Finalize completes the official upgrade.
    if (exists(joinRelative(targetRoot, '.brain/runtime/state/dev-overlay-pending.json'))) {
      throw new Error('A pending or interrupted DEV overlay transaction blocks the Full update; recover it first with the Rollback of the Fast route that applied it (local-update.ps1 -Mode Rollback from the 0.4.2 source for a 0.4.2 vault, local-update.mjs --mode rollback from 1.0.0).');
    }
    const migration = getUpdateMigration(packageRoot, manifest);

    if (recoverPrevious) {
      if (mode !== 'Apply') throw new Error('--recover-previous is valid only with --mode apply.');
      invokeUpdateRecoverPrevious(targetRoot, write);
    }
    // Rollback also completes an abandoned Apply or an interrupted rollback (inactive owner only).
    let recovered = false;
    if (mode === 'Rollback' && testUpdateAbandonedTransaction(targetRoot)) {
      await assertUpdateNoActiveKilo();
      invokeUpdateRecoverPrevious(targetRoot, write);
      recovered = true;
    }
    // An Applied or Verified update rolls back without first proving the applied state: a file
    // edited after Apply (which Verify refuses) must not block the way back.
    if (mode === 'Rollback' && !recovered && isFile(getUpdateJournalPath(targetRoot))) {
      const transaction = getUpdateTransaction(targetRoot);
      if (['Applied', 'Verified'].includes(String(transaction.data.status))) {
        assertUpdatePredecessorMarker(targetRoot, `Rollback requires the ${updateState.fromVersion} version marker (${getUpdatePredecessorMarker()}) the update retained.`);
        await invokeUpdateOperatorRollback(targetRoot, transaction, write);
        write('UPDATE ROLLBACK: PASS');
        write(`Version marker and installed manifest remain ${updateState.fromVersion}; the predecessor installation is restored.`);
        return;
      }
    }

    const state = await getUpdateState(packageRoot, targetRoot, manifest, migration);
    const from = updateState.fromVersion;
    const writeGates = (gates) => { for (const line of formatUpdateHarnessGates(gates)) write(line); };
    switch (mode) {
      case 'Plan': {
        const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
        write('UPDATE PLAN: PASS (read-only target)');
        write(`Target (current directory only): ${targetRoot}`);
        write(`Release: ${packageRoot}`);
        write(`State: ${state.name}`);
        write(`Reviewed edge: ${from} -> ${PACKAGE_VERSION}`);
        write(`Managed replacements: ${getUpdateReplaceManagedPaths(migration).length}`);
        write(`Managed additions (create-only, never overwritten): ${getUpdateAddManagedPaths(migration).length}`);
        // Printed only for an edge that removes managed paths (none up to 0.4.2).
        if (getUpdateRemoveManagedPaths().length > 0) write(`Managed removals (backed up, restored by rollback): ${getUpdateRemoveManagedPaths().length}`);
        if (updateState.identity !== null) {
          const removed = getUpdateRemoveManagedPaths().filter((item) => item.startsWith('.kilo/plugin/'));
          const added = getUpdateAddManagedPaths(migration).filter((item) => item.startsWith('.kilo/plugin/'));
          write(`Package identity: ${getUpdatePredecessorPackage()} -> firstbrain (pre-1.0 identity moves to FirstBrain).`);
          if (removed.length > 0 || added.length > 0) write(`Kilo plugin files: ${removed.join(', ')} -> ${added.join(', ')} (replaced in one journaled transaction).`);
          write(`Version marker: ${getUpdatePredecessorMarker()} stays ${from} through Verify; Finalize commits ${VERSION_MARKER_NAME} = ${PACKAGE_VERSION} with the deletion of ${LEGACY_VERSION_MARKER_NAME}, writes ${VERSION_MARKER_NAME} last, then deletes ${LEGACY_VERSION_MARKER_NAME}.`);
        }
        if (updateState.configMode === 'Additive') write(`Configuration: brainVersion -> ${PACKAGE_VERSION}; harnesses added from the release defaults after models; every other property, including Kilo model references, is preserved.`);
        else if (updateState.configMode === 'VersionAndDefaults') write(`Configuration: brainVersion -> ${PACKAGE_VERSION}; ${[...updateState.addedConfigValues.entries()].map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join(', ')} added after brainVersion when absent (keeps the reply language the vault used); every other property, including secrets, git.backup, the harnesses block, and all model values, is preserved.`);
        else write(`Configuration: brainVersion -> ${PACKAGE_VERSION} only; every other property, including the harnesses block and all Kilo and Claude Code model values, is preserved.`);
        write('Workspace policy: existing hybrid boundary is preserved; workspace content will not be staged.');
        if (state.name === 'Source') write(`Processed-daily ledger: ${state.source.ledger.count} processed pairs will be preserved against ${state.source.dailyBaseline.count} validated identities.`);
        else write('Processed-daily baseline: already applied or current.');
        if (state.name === 'Source' && state.source.overlay !== null) {
          const absorbed = state.source.overlayExpected;
          write(`DEV overlay: absorbing revision ${state.source.overlay.revisionSha256} (ledger schema ${state.source.overlay.schemaVersion}): ${absorbed.replaced.length} replaced, ${absorbed.added.length} added, ${absorbed.removed.length} removed path(s). Backups capture the overlaid bytes, Apply retires the ledger, a Full rollback restores the overlay, and Finalize leaves official ${PACKAGE_VERSION} bytes.`);
        } else if (state.name === 'Source') write('DEV overlay: none active.');
        else if (state.name === 'Current' && state.overlay !== null && state.overlay !== undefined) write(`DEV overlay: ${formatPackageInstalledVersion(PACKAGE_VERSION, state.overlay)} is intact.`);
        if (state.name === 'Source') {
          write(`Migration data steps: ${updateState.dataSteps.length} declared, ${state.source.dataChanges.length} file(s) still to change (already-applied steps are no-ops).`);
          for (const step of updateState.dataSteps) {
            const changes = state.source.dataChanges.filter((change) => change.steps.includes(step.id));
            write(`  * ${step.id}: ${changes.length} file(s)`);
            for (const change of changes) write(`      ~ ${change.path}`);
          }
          if (updateState.dataSteps.some((step) => step.id === IDENTITY_STEP_ID)) write('Identity markers: only the 10-byte kilo-brain tokens of exact generated marker lines (and the seeded .gitignore comment and processed-daily $schema) change; file sizes and every other byte are kept, and Verify refuses any legacy marker left behind.');
        }
        writeGates(gates);
        write('Configured model aliases and CLI versions were checked without a model request; the Claude Code check is advisory and never blocks the upgrade.');
        break;
      }
      case 'Apply': {
        if (state.name === 'Current') {
          const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
          write(`UPDATE APPLY: NO-OP (exact healthy ${PACKAGE_VERSION} is already current)`);
          writeGates(gates);
          break;
        }
        if (state.name === 'Applied' || state.name === 'CommitCreated') { write(`UPDATE APPLY: NO-OP (${state.name} state is already journaled and verified)`); break; }
        const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
        await assertUpdateNoActiveKilo();
        const transaction = await invokeUpdateApply(packageRoot, targetRoot, manifest, migration, state.source);
        write('UPDATE APPLY: PASS');
        writeGates(gates);
        write(`External journal: ${transaction.path}`);
        write(`External backup root: ${transaction.data.backupRoot}`);
        write(`Version marker: retained at ${from}`);
        write(`Installed manifest: retained at ${from} until Finalize`);
        break;
      }
      case 'Verify': {
        if (state.name === 'Current') {
          const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
          write(`UPDATE VERIFY: PASS (exact healthy ${PACKAGE_VERSION} no-op)`);
          writeGates(gates);
          break;
        }
        if (state.name !== 'Applied') throw new Error('Verify requires an applied update before the upgrade commit.');
        await assertUpdateAppliedState(packageRoot, targetRoot, manifest, migration, state.transaction);
        const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
        state.transaction.data.status = 'Verified';
        saveUpdateJournal(state.transaction);
        write('UPDATE VERIFY: PASS');
        write('Target managed hashes (replaced and created), migrated config, Kilo runtime (when enabled), and Git policy passed.');
        writeGates(gates);
        write(`Version marker and installed manifest remain ${from} pending Finalize.`);
        break;
      }
      case 'Finalize': {
        if (state.name === 'Current') {
          const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
          const status = invokePackageGit(targetRoot, ['status', '--porcelain']).output;
          if (!isNullOrWhiteSpace(status)) throw new Error('Exact-version Finalize refuses unrelated working-tree changes.');
          write(`UPDATE FINALIZE: NO-OP (version marker remains ${PACKAGE_VERSION})`);
          writeGates(gates);
          break;
        }
        if (state.name !== 'Applied' && state.name !== 'CommitCreated') throw new Error('Finalize requires an applied and verified update.');
        const gates = assertUpdateHarnessRuntime(packageRoot, targetRoot, state, migration);
        const commit = await invokeUpdateFinalize(packageRoot, targetRoot, manifest, migration, state.transaction);
        write('UPDATE FINALIZE: PASS');
        writeGates(gates);
        write(`Upgrade commit: ${commit}`);
        // Zero, or one when git.backup configures the backup remote (the only remote the policy allows).
        write(`Git remotes: ${invokePackageGit(targetRoot, ['remote']).output.split(/\r?\n/u).filter((line) => line.trim().length > 0).length}`);
        write(`Version marker: ${PACKAGE_VERSION} (final target operation)`);
        break;
      }
      case 'Rollback': {
        if (state.name === 'Applied') {
          await invokeUpdateOperatorRollback(targetRoot, state.transaction, write);
          write('UPDATE ROLLBACK: PASS');
          write(`Version marker and installed manifest remain ${from}; the predecessor installation is restored.`);
          break;
        }
        if (state.name === 'CommitCreated') throw new Error('The upgrade commit already exists, so the update can no longer be rolled back; run --mode finalize to complete it.');
        if (state.name === 'Current') throw new Error(`The ${PACKAGE_VERSION} upgrade is finalized; Rollback is valid only before Finalize.`);
        write(recovered ? 'UPDATE ROLLBACK: PASS (the interrupted update was rolled back)' : 'UPDATE ROLLBACK: NO-OP (no applied update to roll back)');
        write(`Version marker and installed manifest remain ${from}.`);
        break;
      }
      default:
        throw new Error(`Unsupported mode: ${mode}`);
    }
  } finally {
    exitPackageRuntimeLocks(runtimeLocks);
    exitPackageTargetLock(lock);
  }
}

// The package root comes from the path as invoked (getPackageScriptRoot), so a junction or symbolic
// link on the way to the release is refused. The Node version gate runs first.
if (getPackageEntryScriptPath(import.meta.url) !== null) {
  (async () => {
    assertPackageNodeVersion();
    return runUpdate(parseUpdateArguments(process.argv.slice(2)));
  })().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
