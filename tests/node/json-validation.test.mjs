import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { archiveSkip } from './helpers/release-archives.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');

async function jsonFiles(root) {
  const files = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile() && entry.name.endsWith('.json')) files.push(target);
    }
  }
  await visit(root);
  return files;
}

async function managedSourcePaths() {
  const root = path.join(packageRoot, 'release', 'payload');
  const files = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) {
        const relative = path.relative(root, target).replaceAll(path.sep, '/');
        // Mirrors testPackageManagedInstallPath in scripts/lib/package-common.mjs.
        if (relative === 'AGENTS.md' || relative === 'CLAUDE.md' || relative.startsWith('.kilo/') ||
            relative.startsWith('.claude/') || relative.startsWith('.brain/runtime/') ||
            relative.startsWith('.brain/managed/')) {
          files.push(relative);
        }
      }
    }
  }
  await visit(root);
  // build-release.mjs adds the reviewed source plugin to the reserved managed slot.
  files.push('.kilo/plugin/firstbrain.mjs');
  return files.sort();
}

test('all package JSON files parse', async () => {
  const files = await jsonFiles(packageRoot);
  assert.ok(files.length > 0);
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    assert.doesNotThrow(() => JSON.parse(content), path.relative(packageRoot, file));
  }
});

test('knowledge schema documents strict upsert, slug-only retirement, and person operations', async () => {
  const schema = JSON.parse(await readFile(path.join(
    packageRoot, 'release', 'payload', '.brain', 'runtime', 'schemas', 'knowledge.schema.json',
  ), 'utf8'));
  const operations = schema.$defs.compilerOperation.oneOf;
  assert.equal(operations.length, 3);
  assert.deepEqual(operations.map((item) => item.properties.type.const), ['upsert-knowledge', 'retire-knowledge', 'upsert-person']);
  assert.deepEqual(operations[2].required, ['type', 'person']);
  assert.equal(operations[2].additionalProperties, false);
  assert.deepEqual(schema.$defs.person.required, ['name', 'relation', 'involvement', 'facts', 'sourceDigests']);
  assert.equal(schema.$defs.person.additionalProperties, false);
  const retirement = operations[1];
  assert.deepEqual(retirement.required, ['type', 'slug']);
  assert.equal(retirement.additionalProperties, false);
  assert.equal(retirement.properties.slug.pattern, '^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9]+(?:-[a-z0-9]+)*$');
  const results = schema.$defs.compilerResult.oneOf;
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((item) => item.required[0]), ['operations', 'requestContext']);
  assert.equal(results.every((item) => item.additionalProperties === false), true);
  assert.equal(results[1].properties.requestContext.uniqueItems, true);
});

test('processed-daily seed identifies the strict exact-pair ledger contract', async () => {
  const seed = JSON.parse(await readFile(path.join(packageRoot, 'release', 'payload', 'memory', 'processed-daily.json'), 'utf8'));
  assert.deepEqual(seed, {
    $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [],
  });
});

test('the frozen 0.4.2-to-1.0.0 migration JSON contract is intact and chains into the 1.0.0-to-1.1.0 edge', async () => {
  const readJson = async (...parts) => JSON.parse(await readFile(path.join(packageRoot, ...parts), 'utf8'));
  const migrationIndex = await readJson('migrations', 'index.json');
  const migration = await readJson('migrations', '0.4.2-to-1.0.0', 'migration.json');
  const dataSteps = await readJson('data-steps', 'index.json');
  const migrationSchema = await readJson('migrations', 'migration.schema.json');
  const nextEdge = await readJson('migrations', '1.0.0-to-1.1.0', 'migration.json');
  // The frozen 1.0.0 edge stays registered next to the edge this release runs.
  assert.deepEqual(migrationIndex.migrations[0], {
    from: '0.4.2', to: '1.0.0', spec: 'migrations/0.4.2-to-1.0.0/migration.json', reviewed: true,
  });
  assert.equal(migration.$schema, '../migration.schema.json');
  assert.equal(migration.schemaVersion, 1);
  assert.equal(migration.package, 'firstbrain');
  assert.equal(migrationIndex.package, 'firstbrain');
  // The edge crosses the FirstBrain rename: the predecessor is the kilo-brain package with .beyin-version.
  assert.deepEqual(migration.identity, { fromPackage: 'kilo-brain', fromVersionMarker: '.beyin-version', toVersionMarker: '.firstbrain-version' });
  assert.equal(migration.from, '0.4.2');
  assert.equal(migration.to, '1.0.0');
  // 1.0.0 absorbs an intact Fast overlay, blocks a pending one, and declares both reviewed data steps,
  // so an overlay that applied them can be absorbed and a vault without them gets them; the identity
  // step runs last.
  const steps = ['2026-10-25-recent-sessions', '2026-10-25-knowledge-duplicate-sections', '2026-12-10-firstbrain-identity'];
  assert.deepEqual(migration.dataSteps, steps);
  assert.deepEqual(dataSteps, { $schema: './data-step-index.schema.json', schemaVersion: 1, package: 'firstbrain', steps });
  const identityStep = await readJson('data-steps', '2026-12-10-firstbrain-identity', 'step.json');
  assert.deepEqual(identityStep, {
    $schema: '../data-step.schema.json',
    schemaVersion: 1,
    package: 'firstbrain',
    id: '2026-12-10-firstbrain-identity',
    description: identityStep.description,
    writes: ['memory/daily/*.md', 'memory/threads.md', 'memory/recent-sessions.md', 'memory/processed-daily.json', 'people/*.md', '.gitignore'],
    operations: [{ op: 'identity-markers' }],
  });
  const recentStep = await readJson('data-steps', '2026-10-25-recent-sessions', 'step.json');
  // The two pre-rename steps keep their recorded kilo-brain identity (frozen spec bytes).
  assert.equal(recentStep.package, 'kilo-brain');
  assert.deepEqual(Object.keys(recentStep).sort(), ['$schema', 'description', 'id', 'operations', 'package', 'schemaVersion', 'writes']);
  assert.equal(recentStep.id, '2026-10-25-recent-sessions');
  assert.deepEqual(recentStep.writes, ['memory/recent-sessions.md', 'memory/last-session.md']);
  assert.deepEqual(recentStep.operations, [{ op: 'memory-recent-sessions' }]);
  const stepSchema = await readJson('data-steps', 'data-step.schema.json');
  assert.deepEqual(stepSchema.$defs.memoryRecentSessions.properties, { op: { const: 'memory-recent-sessions' } });
  const knowledgeStep = await readJson('data-steps', '2026-10-25-knowledge-duplicate-sections', 'step.json');
  assert.equal(knowledgeStep.id, '2026-10-25-knowledge-duplicate-sections');
  assert.equal(knowledgeStep.package, 'kilo-brain');
  assert.deepEqual(stepSchema.$defs.identityMarkers.properties, { op: { const: 'identity-markers' } });
  assert.deepEqual(knowledgeStep.writes, ['knowledge/concepts/*.md']);
  assert.deepEqual(knowledgeStep.operations, [{ op: 'knowledge-duplicate-sections' }]);
  assert.deepEqual(stepSchema.$defs.knowledgeDuplicateSections.properties, { op: { const: 'knowledge-duplicate-sections' } });
  assert.deepEqual(migration.devOverlay, { activeOverlay: 'absorb', pendingOverlay: 'block', acceptedLedgerSchemas: [1, 2] });
  assert.ok(migration.gates.some((item) => /pending or interrupted DEV overlay/u.test(item)));
  // The managed files 1.0.0 ships that the 0.4.2 release did not: the review tools and the Node
  // doctor and checkpoint (all delivered to 0.4.2 vaults through the Fast route before this release),
  // the runtime identity module, and the renamed Kilo plugin files.
  assert.deepEqual([...migration.addManagedPaths].sort(), [
    '.brain/managed/scripts/brain-checkpoint.mjs', '.brain/managed/scripts/brain-doctor.mjs',
    '.brain/runtime/doctor/brain-common.mjs', '.brain/runtime/doctor/brain-doctor-core.mjs', '.brain/runtime/doctor/compat.mjs',
    '.brain/runtime/doctor/dev-overlay.mjs', '.brain/runtime/doctor/safety.mjs', '.brain/runtime/doctor/table.mjs',
    '.brain/runtime/knowledge-review.mjs', '.brain/runtime/lib/identity.mjs', '.brain/runtime/thread-review.mjs',
    '.kilo/plugin/firstbrain.js', '.kilo/plugin/firstbrain.mjs',
  ]);
  // The PowerShell doctor and checkpoint of 0.4.2 and the pre-rename Kilo plugin files are removed.
  assert.deepEqual(migration.removeManagedPaths, [
    '.brain/managed/scripts/brain-checkpoint.ps1', '.brain/managed/scripts/brain-doctor.ps1',
    '.brain/runtime/powershell/Brain.Common.ps1', '.brain/runtime/powershell/Brain.Doctor.ps1',
    '.kilo/plugin/kilo-brain.js', '.kilo/plugin/kilo-brain.mjs',
  ]);
  assert.equal(new Set(migration.replaceManagedPaths).size, migration.replaceManagedPaths.length);
  // The counts the documentation states (README, SETUP, brain.md, docs, migrations/README.md).
  assert.deepEqual([migration.replaceManagedPaths.length, migration.addManagedPaths.length, migration.removeManagedPaths.length], [36, 13, 6]);

  // replace + add == the 1.0.0 managed set, which is exactly the predecessor set of the 1.0.0-to-1.1.0
  // edge (replace + remove == the 0.4.2 managed set is checked against the archive in a later test).
  assert.deepEqual([...migration.replaceManagedPaths, ...migration.addManagedPaths].sort(),
    [...nextEdge.replaceManagedPaths, ...nextEdge.removeManagedPaths].sort());
  assert.equal(new Set([...migration.replaceManagedPaths, ...migration.removeManagedPaths, ...migration.addManagedPaths]).size,
    migration.replaceManagedPaths.length + migration.removeManagedPaths.length + migration.addManagedPaths.length);

  assert.deepEqual(migration.processedDailyLedger, {
    path: 'memory/processed-daily.json',
    sourcePattern: 'memory/daily/*.md',
    preserve: 'exact-existing-ledger',
    requirePresent: true,
  });
  assert.deepEqual(migration.mutableConfig, {
    path: '.brain/config.json',
    fromSchemaVersion: 1,
    toSchemaVersion: 1,
    changedProperties: ['brainVersion'],
    addedWhenAbsent: { language: 'Turkish' },
    preserveOtherProperties: true,
  });
  assert.equal(Object.hasOwn(migration, 'mutableGitIgnore'), false);
  for (const key of ['preservedPaths', 'rollback', 'gates']) {
    assert.ok(Array.isArray(migration[key]) && migration[key].length > 0, key);
  }
  assert.ok(migration.preservedPaths.some((item) => item.includes('harnesses') && item.includes('git.backup') && item.includes('secrets')));
  assert.ok(migration.gates.some((item) => /Claude Code CLI .*warning/u.test(item)));
  assert.ok(migration.gates.some((item) => /harnesses\.kilo\.enabled, .*other than the tested 7\.8\.1 is reported as a warning/u.test(item)));
  assert.ok(migration.gates.some((item) => /data step recorded by an absorbed overlay ledger must be declared/u.test(item)));

  // The migration schema accepts every variant; the version-and-defaults variant is the 1.0.0 contract.
  assert.deepEqual(Object.keys(migration).filter((key) => !Object.hasOwn(migrationSchema.properties, key)), []);
  for (const key of migrationSchema.required) assert.ok(Object.hasOwn(migration, key), key);
  assert.deepEqual(migrationSchema.properties.addManagedPaths, {
    description: migrationSchema.properties.addManagedPaths.description,
    type: 'array',
    items: { type: 'string', minLength: 1 },
    uniqueItems: true,
  });
  assert.equal(migrationSchema.required.includes('addManagedPaths'), false);
  const variants = migrationSchema.properties.mutableConfig.oneOf;
  assert.equal(variants.length, 4);
  assert.deepEqual([...variants[3].required].sort(), Object.keys(migration.mutableConfig).sort());
  assert.deepEqual(variants[3].properties.changedProperties.const, migration.mutableConfig.changedProperties);
  assert.deepEqual(variants[3].properties.addedWhenAbsent.required, ['language']);
  // The other variants stay in the contract for future edges (the updater still implements them).
  assert.equal(variants[0].properties.onlyChangedProperty.const, 'brainVersion');
  assert.ok(variants[1].required.includes('exactModelReplacements'));
  assert.deepEqual([...variants[2].required].sort(), ['addedProperties', 'addedValuesSource', 'changedProperties', 'fromSchemaVersion', 'path', 'preserveOtherProperties', 'toSchemaVersion']);
  for (const variant of variants.slice(0, 2)) {
    assert.deepEqual(Object.keys(variant.properties).sort(), [...variant.required].sort());
  }
  assert.deepEqual(migrationSchema.properties.processedDailyLedger.oneOf[1].required, Object.keys(migration.processedDailyLedger));
});

test('1.1.0 version, registry, and the 1.0.0-to-1.1.0 migration JSON contracts agree', async () => {
  const readJson = async (...parts) => JSON.parse(await readFile(path.join(packageRoot, ...parts), 'utf8'));
  const migrationIndex = await readJson('migrations', 'index.json');
  const migration = await readJson('migrations', '1.0.0-to-1.1.0', 'migration.json');
  const migrationSchema = await readJson('migrations', 'migration.schema.json');
  const config = await readJson('release', 'payload', '.brain', 'config.json');
  const schema = await readJson('release', 'payload', '.brain', 'runtime', 'schemas', 'config.schema.json');
  const template = await readJson('release', 'manifest.template.json');
  assert.equal(migrationIndex.targetVersion, '1.1.0');
  assert.equal(migrationIndex.package, 'firstbrain');
  // The frozen 1.0.0 edge and the one edge this release runs (the updater uses only the edge to its version).
  assert.deepEqual(migrationIndex.migrations, [
    { from: '0.4.2', to: '1.0.0', spec: 'migrations/0.4.2-to-1.0.0/migration.json', reviewed: true },
    { from: '1.0.0', to: '1.1.0', spec: 'migrations/1.0.0-to-1.1.0/migration.json', reviewed: true },
  ]);
  const edgeFolders = (await readdir(path.join(packageRoot, 'migrations'), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.deepEqual(edgeFolders, ['0.4.2-to-1.0.0', '1.0.0-to-1.1.0', 'template']);
  assert.equal(migration.$schema, '../migration.schema.json');
  assert.equal(migration.schemaVersion, 1);
  assert.equal(migration.package, 'firstbrain');
  assert.equal(migration.from, '1.0.0');
  assert.equal(migration.to, '1.1.0');
  // A 1.x edge keeps the firstbrain identity and marker, and runs no data step.
  assert.equal(Object.hasOwn(migration, 'identity'), false);
  assert.equal(Object.hasOwn(migration, 'dataSteps'), false);
  assert.deepEqual(migration.devOverlay, { activeOverlay: 'absorb', pendingOverlay: 'block', acceptedLedgerSchemas: [1, 2] });
  // The managed files 1.1.0 ships that 1.0.0 did not: the plan usage reader, the token report, the
  // keep-warm module, and the keep-warm skill. Nothing is removed.
  assert.deepEqual([...migration.addManagedPaths].sort(), [
    '.brain/runtime/claude/keepwarm.mjs', '.brain/runtime/claude/token-report.mjs', '.brain/runtime/claude/usage.mjs',
    '.claude/skills/brain-keepwarm/SKILL.md',
  ]);
  assert.deepEqual(migration.removeManagedPaths, []);
  assert.deepEqual([migration.replaceManagedPaths.length, migration.addManagedPaths.length, migration.removeManagedPaths.length], [49, 4, 0]);
  assert.deepEqual([...migration.replaceManagedPaths].sort(), migration.replaceManagedPaths, 'replaceManagedPaths is sorted.');
  // replace + add == the target managed set this source ships.
  assert.deepEqual([...migration.replaceManagedPaths, ...migration.addManagedPaths].sort(), await managedSourcePaths());
  assert.equal(new Set([...migration.replaceManagedPaths, ...migration.removeManagedPaths, ...migration.addManagedPaths]).size,
    migration.replaceManagedPaths.length + migration.removeManagedPaths.length + migration.addManagedPaths.length);
  assert.deepEqual(migration.processedDailyLedger, {
    path: 'memory/processed-daily.json',
    sourcePattern: 'memory/daily/*.md',
    preserve: 'exact-existing-ledger',
    requirePresent: true,
  });
  // Version-only: an upgrade turns no feature on (the one-time feature offer handles that).
  assert.deepEqual(migration.mutableConfig, {
    path: '.brain/config.json',
    fromSchemaVersion: 1,
    toSchemaVersion: 1,
    onlyChangedProperty: 'brainVersion',
    preserveOtherProperties: true,
  });
  const variants = migrationSchema.properties.mutableConfig.oneOf;
  assert.deepEqual([...variants[0].required].sort(), Object.keys(migration.mutableConfig).sort());
  for (const key of ['preservedPaths', 'rollback', 'gates']) {
    assert.ok(Array.isArray(migration[key]) && migration[key].length > 0, key);
  }
  assert.ok(migration.preservedPaths.some((item) => ['harnesses', 'git.backup', 'secrets', 'maintenance', 'search', 'review', 'keepWarm'].every((name) => item.includes(name))));
  assert.ok(migration.gates.some((item) => /Claude Code CLI .*warning/u.test(item)));
  assert.ok(migration.gates.some((item) => /pending or interrupted DEV overlay/u.test(item)));
  assert.deepEqual(Object.keys(migration).filter((key) => !Object.hasOwn(migrationSchema.properties, key)), []);
  for (const key of migrationSchema.required) assert.ok(Object.hasOwn(migration, key), key);

  // The installer adds language and applies --harness; an upgraded vault keeps its own harnesses block
  // (the comparison with the 0.4.2 payload config is in the next test).
  assert.equal(Object.hasOwn(config, 'language'), false);
  assert.equal(config.brainVersion, '1.1.0');
  assert.deepEqual(config.harnesses, {
    kilo: { enabled: false },
    claudeCode: {
      enabled: true, summaryModel: 'sonnet', compileModel: 'opus', useExistingClaudeAuthentication: true, summaryMinCharacters: 6000,
    },
  });
  assert.equal(config.models.summary, 'openai/gpt-6-luna');
  assert.equal(config.models.compile, 'openai/gpt-6-sol');
  assert.equal(schema.properties.brainVersion.const, '1.1.0');
  assert.deepEqual(schema.properties.secrets.properties.mode.enum, ['block', 'vault']);
  assert.ok(schema.required.includes('harnesses'));
  assert.equal(schema.properties.language.type, 'string');
  assert.equal(schema.required.includes('language'), false);
  assert.equal(template.version, '1.1.0');
  assert.equal(template.supportedKiloVersion, '7.8.1');
  assert.equal(template.minimumClaudeCodeVersion, '2.1.277');
  assert.equal((await readFile(path.join(packageRoot, 'release', 'payload', '.brain', 'runtime', 'VERSION'), 'utf8')).trim(), '1.1.0');
  assert.equal((await readFile(path.join(packageRoot, 'release', 'finalize', '.firstbrain-version'), 'utf8')).trim(), '1.1.0');
});

test('the migration registry and the current payload config agree with the released 0.4.2 archive', { skip: archiveSkip('0.4.2') }, async () => {
  const readJson = async (...parts) => JSON.parse(await readFile(path.join(packageRoot, ...parts), 'utf8'));
  const migration = await readJson('migrations', '0.4.2-to-1.0.0', 'migration.json');
  const config = await readJson('release', 'payload', '.brain', 'config.json');

  // Predecessor managed set == replace + remove (exactly the released 0.4.2 archive).
  const predecessor = await readJson('releases', '0.4.2', 'release', 'manifest.json');
  const predecessorPaths = predecessor.files.filter((file) => file.managed).map((file) => file.installPath).sort();
  assert.deepEqual([...migration.replaceManagedPaths, ...migration.removeManagedPaths].sort(), predecessorPaths);
  assert.ok(migration.addManagedPaths.every((item) => !predecessorPaths.includes(item)));

  // Payload config 1.0.0 = the 0.4.2 payload config with brainVersion changed and the Kilo adapter off
  // by default (same keys in the same order).
  const predecessorConfig = await readJson('releases', '0.4.2', 'release', 'payload', '.brain', 'config.json');
  assert.deepEqual(Object.keys(config), Object.keys(predecessorConfig));
  for (const key of Object.keys(predecessorConfig)) {
    if (key !== 'brainVersion' && key !== 'harnesses') assert.deepEqual(config[key], predecessorConfig[key], key);
  }
  assert.deepEqual({ ...config.harnesses, kilo: { enabled: true } }, predecessorConfig.harnesses);
  assert.equal(predecessorConfig.brainVersion, '0.4.2');
});
