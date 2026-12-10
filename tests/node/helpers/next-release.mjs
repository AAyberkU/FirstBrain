// The generic Full-updater fixture: no release archive is needed, so a public clone runs every case.
//
// - The predecessor is this source as it is: built with scripts/build-release.mjs and installed into a
//   temporary vault with that build's own scripts/install.mjs (Plan, Apply, Verify, Finalize, both
//   harnesses enabled against the CLI doubles), plus a validated daily summary, its processed-daily
//   ledger, and a project note, committed.
// - The successor is a synthetic next release (CURRENT_VERSION with the patch number raised) built from
//   a temporary copy of this source: every version site bumped, two managed files changed beyond the
//   version, two managed paths added (one in a new directory), two removed (one leaving a directory
//   empty), one reviewed Markdown data step that changes two project notes, and the reviewed edge
//   CURRENT_VERSION -> NEXT_VERSION (version-only configuration, overlay absorption) in
//   migrations/index.json next to the real edges.
//
// Apply mutation order of that edge (the fault numbering of FIRSTBRAIN_TEST_FAIL_UPDATE_AFTER_MUTATION):
// 1 the pending marker, then every replacement in replaceManagedPaths order, every addition, every
// removal, the data-step files (NEXT_DATA_FILES), an absorbed overlay ledger when one is active, and
// last the configuration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { grantGate } from './fast-fixture.mjs';
import {
  addValidatedDailyBaseline,
  buildRelease,
  commitAll,
  copySource,
  createUpdaterContext,
  git,
  readJson,
  runNode,
  writeJson,
  writeText,
} from './updater-fixture.mjs';
import { copyTree, PACKAGE_VERSION, sha256, SOURCE_ROOT } from './vault-fixture.mjs';

export const CURRENT_VERSION = PACKAGE_VERSION;
export const NEXT_VERSION = (() => {
  const [major, minor, patch] = CURRENT_VERSION.split('.').map((part) => Number.parseInt(part, 10));
  return `${major}.${minor}.${patch + 1}`;
})();

/** Managed paths the next release adds (create-only); the second one creates a new directory. */
export const NEXT_ADDED = ['.brain/runtime/lib/next-fixture.mjs', '.claude/skills/brain-next/SKILL.md'];
/** Managed paths the next release removes; the second one leaves `.kilo/skill/brain-doctor/` and `.kilo/skill/` empty. */
export const NEXT_REMOVED = ['.brain/runtime/README.md', '.kilo/skill/brain-doctor/SKILL.md'];
/** The directories Apply removes because the removals left them empty (deepest first). */
export const NEXT_REMOVED_DIRECTORIES = ['.kilo/skill/brain-doctor', '.kilo/skill'];
/** Managed files whose bytes the next release changes beyond the version bump. */
export const NEXT_CHANGED = ['AGENTS.md', '.claude/skills/brain-status/SKILL.md'];
export const NEXT_STEP_ID = '2099-01-01-next-release-fixture';
export const NEXT_STEP_OPERATION = Object.freeze({
  op: 'markdown-ensure-block',
  glob: 'projects/*.md',
  begin: '<!-- firstbrain:next-fixture:start -->',
  end: '<!-- firstbrain:next-fixture:end -->',
  content: 'Next-release fixture block.',
  placement: 'end',
});
/**
 * The data steps of the next edge: the frozen recent-sessions step (it creates memory/recent-sessions.md,
 * which the predecessor fixture deletes, so a created data file is covered) and the fixture step.
 */
export const NEXT_DATA_STEPS = ['2026-10-25-recent-sessions', NEXT_STEP_ID];
/** The files the data steps change on the predecessor fixture, in the engine's order (one created). */
export const NEXT_DATA_FILES = ['memory/recent-sessions.md', 'projects/Alpha.md', 'projects/_index.md'];
export const PROJECT_NOTE = 'projects/Alpha.md';

// The version sites of a release: every literal that must equal the package version. Each entry is
// [relative path, exact text containing CURRENT_VERSION]; every text must occur in its file.
const VERSION_SITES = [
  ['scripts/lib/package-common.mjs', `export const PACKAGE_VERSION = '${CURRENT_VERSION}';`],
  ['src/firstbrain.mjs', `const VERSION = '${CURRENT_VERSION}';`],
  ['release/finalize/.firstbrain-version', `${CURRENT_VERSION}\n`],
  ['release/manifest.template.json', `"version": "${CURRENT_VERSION}"`],
  ['release/payload/.brain/config.json', `"brainVersion": "${CURRENT_VERSION}"`],
  ['release/payload/.brain/runtime/VERSION', `${CURRENT_VERSION}\n`],
  ['release/payload/.brain/runtime/automation.mjs', `export const PACKAGE_VERSION = '${CURRENT_VERSION}';`],
  ['release/payload/.brain/runtime/claude/adapter.mjs', `export const ADAPTER_VERSION = '${CURRENT_VERSION}';`],
  ['release/payload/.brain/runtime/doctor/brain-common.mjs', `expectedVersion = '${CURRENT_VERSION}'`],
  ['release/payload/.brain/runtime/lib/validate.mjs', `[config.brainVersion === '${CURRENT_VERSION}', 'brainVersion must be ${CURRENT_VERSION}']`],
  ['release/payload/.brain/runtime/schemas/config.schema.json', `"brainVersion": { "const": "${CURRENT_VERSION}" }`],
  ['release/payload/.brain/managed/scripts/brain-checkpoint.mjs', `psEq(readRawTrimmed(versionPath), '${CURRENT_VERSION}')`],
  ['release/payload/.brain/managed/scripts/brain-checkpoint.mjs', `FirstBrain ${CURRENT_VERSION} vault`],
];

function editFile(root, relative, edit) {
  const file = path.join(root, ...relative.split('/'));
  const before = fs.readFileSync(file, 'utf8');
  const after = edit(before);
  assert.notEqual(after, before, `The next-release edit changed nothing in ${relative}.`);
  fs.writeFileSync(file, after, 'utf8');
}

/** The managed install paths of this source's payload (plus the plugin build-release adds). */
export function currentManagedPaths() {
  const built = [];
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(directory, entry.name), relative);
      else built.push(relative);
    }
  };
  walk(path.join(SOURCE_ROOT, 'release', 'payload'), '');
  const managed = built.filter((relative) => relative === 'AGENTS.md' || relative === 'CLAUDE.md'
    || ['.kilo/', '.claude/', '.brain/runtime/', '.brain/managed/'].some((prefix) => relative.startsWith(prefix)));
  managed.push('.kilo/plugin/firstbrain.mjs');
  return [...new Set(managed)].sort();
}

/** The reviewed CURRENT_VERSION -> NEXT_VERSION edge of the synthetic next release. */
export function nextMigrationSpec() {
  const replace = currentManagedPaths().filter((relative) => !NEXT_REMOVED.includes(relative));
  for (const removed of NEXT_REMOVED) assert.ok(currentManagedPaths().includes(removed), `${removed} is not a current managed path.`);
  return {
    $schema: '../migration.schema.json',
    schemaVersion: 1,
    package: 'firstbrain',
    from: CURRENT_VERSION,
    to: NEXT_VERSION,
    replaceManagedPaths: replace,
    addManagedPaths: [...NEXT_ADDED],
    removeManagedPaths: [...NEXT_REMOVED],
    dataSteps: [...NEXT_DATA_STEPS],
    devOverlay: { activeOverlay: 'absorb', pendingOverlay: 'block', acceptedLedgerSchemas: [1, 2] },
    mutableConfig: { path: '.brain/config.json', fromSchemaVersion: 1, toSchemaVersion: 1, onlyChangedProperty: 'brainVersion', preserveOtherProperties: true },
    processedDailyLedger: { path: 'memory/processed-daily.json', sourcePattern: 'memory/daily/*.md', preserve: 'exact-existing-ledger', requirePresent: true },
    preservedPaths: ['Synthetic test edge: every portable path outside the data step targets.'],
    rollback: ['Synthetic test edge: journaled byte-for-byte rollback.'],
    gates: ['Synthetic test edge: the reviewed gates of the updater.'],
  };
}

/** The reviewed data step of the next release (also usable by a Fast source of the current version). */
export function nextStepSpec() {
  return {
    $schema: '../data-step.schema.json',
    schemaVersion: 1,
    package: 'firstbrain',
    id: NEXT_STEP_ID,
    description: 'Next-release fixture: appends a generated block to every project note.',
    writes: ['projects/*.md'],
    operations: [{ ...NEXT_STEP_OPERATION }],
  };
}

/** Adds the next-release data step to the data-step catalog of `source`; returns its step.json path. */
export function addNextStep(source) {
  const stepPath = writeJson(source, `data-steps/${NEXT_STEP_ID}/step.json`, nextStepSpec());
  writeText(source, `data-steps/${NEXT_STEP_ID}/STEP.md`, `# Data step ${NEXT_STEP_ID}\n\nTest fixture.\n`);
  const index = readJson(source, 'data-steps/index.json');
  index.steps = [...index.steps, NEXT_STEP_ID];
  writeJson(source, 'data-steps/index.json', index);
  return stepPath;
}

/**
 * A copy of this source turned into the synthetic next release at `target` (see the header).
 * `mutateSpec(spec)` may change the edge before it is written.
 */
export function createNextSource(target, { mutateSpec = null } = {}) {
  copySource(target);
  for (const [relative, text] of VERSION_SITES) {
    editFile(target, relative, (content) => {
      assert.ok(content.includes(text), `Version site not found in ${relative}: ${text}`);
      return content.replace(text, text.replace(CURRENT_VERSION, NEXT_VERSION));
    });
  }
  editFile(target, 'release/payload/AGENTS.md', (content) => `${content}\n<!-- next-release fixture: changed instructions -->\n`);
  editFile(target, 'release/payload/.claude/skills/brain-status/SKILL.md', (content) => `${content}\nNext-release fixture line.\n`);
  writeText(target, `release/payload/${NEXT_ADDED[0]}`, '// Next-release fixture module.\nexport const NEXT_FIXTURE = true;\n');
  writeText(target, `release/payload/${NEXT_ADDED[1]}`, '---\nname: brain-next\ndescription: Next-release fixture skill.\n---\n\nFixture.\n');
  for (const removed of NEXT_REMOVED) fs.rmSync(path.join(target, 'release', 'payload', ...removed.split('/')));
  fs.rmSync(path.join(target, 'release', 'payload', '.kilo', 'skill'), { recursive: true });
  addNextStep(target);
  const spec = nextMigrationSpec();
  if (mutateSpec) mutateSpec(spec);
  writeJson(target, `migrations/${CURRENT_VERSION}-to-${NEXT_VERSION}/migration.json`, spec);
  const index = readJson(target, 'migrations/index.json');
  index.targetVersion = NEXT_VERSION;
  index.migrations = [...index.migrations, { from: CURRENT_VERSION, to: NEXT_VERSION, spec: `migrations/${CURRENT_VERSION}-to-${NEXT_VERSION}/migration.json`, reviewed: true }];
  writeJson(target, 'migrations/index.json', index);
  return target;
}

/** Builds a synthetic next release (optionally with an edited edge) and returns its updater. */
export function buildNextUpdater(context, name, options = {}) {
  const source = createNextSource(path.join(context.scratch, `${name}-source`), options);
  return path.join(buildRelease(path.join(context.scratch, `${name}-built`), source), 'scripts', 'update.mjs');
}

/**
 * The generic updater context: the current release (`context.current`, its installer
 * `context.installer`) and the synthetic next release (`context.release`, `context.updater`), with
 * the edge versions the journal helpers use.
 */
export function createNextContext(prefix) {
  const context = createUpdaterContext(prefix, { build: false });
  context.fromVersion = CURRENT_VERSION;
  context.toVersion = NEXT_VERSION;
  context.current = buildRelease(path.join(context.scratch, 'built-current'));
  context.installer = path.join(context.current, 'scripts', 'install.mjs');
  context.nextSource = createNextSource(path.join(context.scratch, 'next-source'));
  context.release = buildRelease(path.join(context.scratch, 'built-next'), context.nextSource);
  context.updater = path.join(context.release, 'scripts', 'update.mjs');
  return context;
}

/** Installs and finalizes the current release into the new directory `target` with its own installer. */
export function installCurrent(context, target, { harness = 'both' } = {}) {
  fs.mkdirSync(target, { recursive: true });
  for (const mode of ['plan', 'apply', 'verify', 'finalize']) {
    const args = ['--mode', mode, ...(mode === 'plan' || mode === 'apply' ? ['--harness', harness] : [])];
    const result = runNode(context, target, context.installer, args);
    assert.equal(result.exitCode, 0, `install ${mode} failed: ${result.output}`);
  }
  return target;
}

/**
 * The predecessor fixture: the current release installed and finalized, plus a validated daily
 * summary, its processed-daily ledger, a project note (a target of the fixture data step), and no
 * memory/recent-sessions.md (the recent-sessions step creates it), committed.
 */
export function createCurrentBase(context, name = 'upgrade-base-current') {
  const target = installCurrent(context, path.join(context.scratch, name));
  addValidatedDailyBaseline(target, { family: 'firstbrain' });
  writeText(target, PROJECT_NOTE, '# Alpha\n\nFixture project note.\n');
  fs.rmSync(path.join(target, 'memory', 'recent-sessions.md'));
  commitAll(target, 'Fixture project note');
  assert.equal(git(target, ['status', '--porcelain']), '', 'The predecessor fixture is not clean.');
  return target;
}

/** Paths a Fast overlay of the current version replaces, adds, and removes (see createOverlaidBase). */
export const OVERLAY_REPLACED = ['.brain/runtime/automation.mjs', 'CLAUDE.md'];
export const OVERLAY_ADDED = [NEXT_ADDED[0]];
export const OVERLAY_REMOVED = [NEXT_REMOVED[0]];
export const OVERLAY_LEDGER = '.brain/runtime/state/dev-overlay.json';

/**
 * A Fast source of the current version: this source shaped like a built release (the plugin in its
 * slot, src/ included) with two managed files changed, an earlier revision of a path the next release
 * adds, a path the next release removes deleted, and the next release's data step in its catalog.
 */
export function createOverlaySource(target) {
  copySource(target);
  fs.copyFileSync(path.join(SOURCE_ROOT, 'src', 'firstbrain.mjs'), path.join(target, 'release', 'payload', '.kilo', 'plugin', 'firstbrain.mjs'));
  fs.appendFileSync(path.join(target, 'release', 'payload', ...OVERLAY_REPLACED[0].split('/')), '\n// Fast overlay fixture\n');
  fs.appendFileSync(path.join(target, 'release', 'payload', ...OVERLAY_REPLACED[1].split('/')), '\nFast overlay fixture.\n');
  writeText(target, `release/payload/${OVERLAY_ADDED[0]}`, '// An earlier revision of the next-release module, added by a Fast overlay.\n');
  fs.rmSync(path.join(target, 'release', 'payload', ...OVERLAY_REMOVED[0].split('/')));
  addNextStep(target);
  return target;
}

/**
 * A copy of `base` with a real Fast overlay of the current version applied by the current source's
 * own scripts/local-update.mjs (OVERLAY_* paths, the fixture data step), then checkpointed (the ignored
 * ledger stays uncommitted, as in a live vault). Returns `{ vault, ledger }`.
 */
export function createOverlaidBase(context, base, name = 'upgrade-base-overlaid') {
  const source = createOverlaySource(path.join(context.scratch, `${name}-fast-source`));
  const vault = path.join(context.scratch, name);
  copyTree(base, vault);
  const fast = path.join(source, 'scripts', 'local-update.mjs');
  const plan = runNode(context, vault, fast, ['--mode', 'plan']);
  assert.equal(plan.exitCode, 0, `Fast Plan failed: ${plan.output}`);
  grantGate(source, context.env);
  const apply = runNode(context, vault, fast, ['--mode', 'apply']);
  assert.equal(apply.exitCode, 0, `Fast Apply failed: ${apply.output}`);
  commitAll(vault, 'brain: automatic checkpoint after a Fast overlay');
  assert.equal(git(vault, ['status', '--porcelain']), '', 'The overlaid fixture is not checkpointed.');
  return { vault, ledger: readJson(vault, OVERLAY_LEDGER) };
}

/** The managed records of a built release's manifest. */
export function releaseManaged(release) {
  return readJson(release, 'release/manifest.json').files.filter((record) => record.managed === true);
}

/** The number of Apply mutations of the next edge on a fixture without an active overlay. */
export function nextMutationCount() {
  const spec = nextMigrationSpec();
  return 1 + spec.replaceManagedPaths.length + spec.addManagedPaths.length + spec.removeManagedPaths.length + NEXT_DATA_FILES.length + 1;
}

export { sha256 };
