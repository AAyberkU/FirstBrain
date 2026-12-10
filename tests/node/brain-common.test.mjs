// Library tests for the doctor and checkpoint modules (release/payload/.brain/runtime/doctor/): the
// value-semantics helpers kept from the 0.4.x PowerShell doctor, the persistent-text safety rules and
// their agreement with lib/validate.mjs, configuration checks, the workspace ownership plan and its
// agreement with git-checkpoint.mjs, generated person blocks, and the DEV overlay policy.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as compat from '../../release/payload/.brain/runtime/doctor/compat.mjs';
import * as common from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import * as overlay from '../../release/payload/.brain/runtime/doctor/dev-overlay.mjs';
import * as validate from '../../release/payload/.brain/runtime/lib/validate.mjs';
import { backupPushFailureReason, planWorkspaceIgnoreBlock } from '../../release/payload/.brain/runtime/git-checkpoint.mjs';
import { validateProcessedDailyLedger } from '../../release/payload/.brain/runtime/knowledge-store.mjs';
import { copyTree, createDanglingLink, git, PAYLOAD, removeDirectory, sha256, tempDirectory, writeText } from './helpers/vault-fixture.mjs';

const payloadConfig = () => JSON.parse(readFileSync(path.join(PAYLOAD, '.brain', 'config.json'), 'utf8'));
const START = '<!-- firstbrain:generated-person:start -->';
const END = '<!-- firstbrain:generated-person:end -->';
const INDEX_START = '<!-- firstbrain:generated-people-index:start -->';
const INDEX_END = '<!-- firstbrain:generated-people-index:end -->';

function summaryEntry(eventId = 'event-one', digest = 'a'.repeat(64)) {
  return [
    `<!-- firstbrain:summary-entry:begin eventId=${eventId} sourceDigest=${digest} -->`, '## Event', '',
    `- Event ID: \`${eventId}\``, `- Source digest: \`${digest}\``, '', 'Body.', '',
    '### Explicit facts', '', '### Decisions', '', '### Projects', '', '### People', '', '### Thread updates', '',
    `<!-- firstbrain:summary-entry:end eventId=${eventId} sourceDigest=${digest} -->`, '',
  ].join('\n');
}

test('StrictMode property access, comparisons, and casts follow Windows PowerShell 5.1', () => {
  const value = { Mixed: 1, nothing: null, list: [{ k: 1 }, { k: 2 }] };
  assert.equal(compat.psGet(value, 'mixed'), 1);
  assert.equal(compat.psGet(value, 'nothing'), null);
  assert.deepEqual(compat.psGet(value.list, 'k'), [1, 2]);
  assert.throws(() => compat.psGet(value, 'missing'), /^Error: The property 'missing' cannot be found on this object\. Verify that the property exists\.$/u);
  assert.throws(() => compat.psGet(null, 'x'), /The property 'x' cannot be found/u);
  assert.throws(() => compat.psGet([{ k: 1 }, { j: 2 }], 'k'), /The property 'k' cannot be found/u);
  assert.equal(compat.psEq('true', true), true);
  assert.equal(compat.psEq('Healthy', 'healthy'), true);
  assert.equal(compat.psEq('Healthy', 'healthy', { caseSensitive: true }), false);
  assert.equal(compat.psEq(true, 'false'), true);
  assert.equal(compat.psEq(1, ' 1 '), true);
  assert.equal(compat.psEq('1.0', 1), false);
  assert.equal(compat.psEq(1, '1.0'), true);
  assert.equal(compat.psEq('', null), false);
  assert.equal(compat.psNe([1], 1), false);
  assert.equal(compat.psNe([0, 1], 1), false);
  assert.equal(compat.psNe([0, 2], 1), true);
  assert.equal(compat.psInt(2.5), 2);
  assert.equal(compat.psInt(3.5), 4);
  assert.equal(compat.psInt('5.5'), 6);
  assert.equal(compat.psInt(''), 0);
  assert.equal(compat.psInt('0x10'), 16);
  assert.throws(() => compat.psInt('x'), /^Error: Cannot convert value "x" to type "System\.Int32"\. Error: "Input string was not in a correct format\."$/u);
  assert.throws(() => compat.psInt([5]), /Cannot convert the "System\.Object\[\]" value of type "System\.Object\[\]" to type "System\.Int32"\./u);
  assert.throws(() => compat.psInt({ k: 1 }), /Cannot convert the "@\{k=1\}" value of type "System\.Management\.Automation\.PSCustomObject"/u);
  assert.equal(compat.psString([1, 'x']), '1 x');
  assert.equal(compat.psString(true), 'True');
  assert.equal(compat.psString({ a: { b: 1 }, c: [1], d: null, e: true }), '@{a=; c=System.Object[]; d=; e=True}');
  assert.equal(compat.psString(1e21), '1E+21');
});

test('ConvertFrom-Json and file decoding quirks', () => {
  assert.throws(() => compat.psParseJsonText('{"a":1,"A":2}'), /contains the duplicated keys 'a' and 'A'\./u);
  assert.throws(() => compat.psParseJsonText('{"a":1,"a":2}'), /contains the duplicated keys 'a' and 'a'\./u);
  assert.equal(compat.psParseJsonText('   '), null);
  assert.deepEqual(compat.psParseJsonText('\ufeff{"a":[1]}'), { a: [1] });
  assert.equal(compat.psUnroll([]), null);
  assert.deepEqual(compat.psUnroll([{ a: 1 }]), { a: 1 });
  assert.equal(compat.readTextLenient(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi', 'utf16le')])), 'hi');
  assert.equal(compat.utf8DecodeError(Buffer.from([0x41, 0xc3, 0x28])), 'Unable to translate bytes [C3] at index 1 from specified code page to Unicode.');
  assert.equal(compat.toLowerInvariant('\u0130ABC'), '\u0130abc');
  assert.match(compat.dotnetUtcNow(new Date('2026-12-09T18:27:31.446Z')), /^2026-12-09T18:27:31\.4460000Z$/u);
  assert.equal(compat.netExtension('.gitignore'), '.gitignore');
  assert.equal(compat.netExtension('dir/file.'), '');
  assert.equal(compat.netExtension('dir.d/file'), '');
  assert.throws(() => compat.psParseDateTimeOffset(''), /^Error: Exception calling "Parse" with "1" argument\(s\): "String was not recognized as a valid DateTime\."$/u);
  assert.equal(compat.psParseDateTimeOffset('2026-12-09T10:00:00Z'), Date.UTC(2026, 11, 9, 10));
  assert.equal(compat.psParseDateTimeOffset('2026-12-09T10:00:00+03:00'), Date.UTC(2026, 11, 9, 7));
  assert.equal(compat.psParseDateTimeOffset('2026-12-09'), new Date(2026, 11, 9).getTime());
});

test('credential detection is the PowerShell subset of lib/validate.mjs and case-insensitive', () => {
  const samples = [
    `sk-test-${'x'.repeat(24)}`, `github_pat_${'F'.repeat(30)}`, `Bearer ${'b'.repeat(32)}`, '-----BEGIN RSA PRIVATE KEY-----',
    `password = "${'q'.repeat(16)}"`, `api-key: ${'k'.repeat(20)}`, `access_token=${'t'.repeat(20)}`,
    'GitHub token \u2192 secrets/github.md', '[secret \u2192 secrets/]', 'sk-short', 'password: short', 'plain text',
  ];
  for (const sample of samples) {
    let flagged = false;
    try { common.assertBrainSafePersistentText(sample, 'parity sample'); } catch (error) { flagged = /credential/u.test(error.message); }
    assert.equal(flagged, validate.containsCredential(sample), `credential sample ${sample}`);
    common.assertBrainSafePersistentText(sample, 'parity sample', 'vault');
  }
  // PowerShell matches case-insensitively and does not know AWS key IDs or JWTs.
  assert.throws(() => common.assertBrainSafePersistentText(`SK-TEST-${'x'.repeat(24)}`, 'x'), /credential/u);
  assert.throws(() => common.assertBrainSafePersistentText('-----BEGIN rsa PRIVATE KEY-----', 'x'), /credential/u);
  common.assertBrainSafePersistentText('AKIAABCDEFGHIJKLMNOP', 'x');
  common.assertBrainSafePersistentText('eyJabcdefghijk.eyJabcdefghijk.abcdefghijkl', 'x');
  assert.throws(() => common.assertBrainSafePersistentText('User: first turn\nAssistant: second turn', 'vault sample', 'vault'), /^Error: vault sample contains transcript-shaped speaker turns\.$/u);
  assert.throws(() => common.assertBrainSafePersistentText('note\n  Analysis: x', 'n'), /^Error: n contains hidden-reasoning markers\.$/u);
});

test('speaker turns match lib/validate.mjs on the shared sample table', () => {
  const cases = [
    ['User: first turn Assistant: second turn', true], ['> USER: first turn > assistant: second turn', true],
    ['- Human: first turn 1. AI: second turn', true], ['SYSTEM: first turn; Model: second turn', true],
    ['Human: first\nAI: second', true], ['Q: what is it? A: a thing', true], ['**User:** hi\n**Assistant:** hello', true],
    ['- user: first\n- assistant: second', true], ['## user: hi\n## assistant: hello', true],
    ['1) user: first\n2) assistant: second', true], ['+ user: first\n+ assistant: second', true],
    ['[10:02] User: hi\n[10:03] Assistant: hello', true], ['10:02 User: hi\n10:03 Assistant: hello', true],
    ['Fallback for AI: Sonnet.\nPick the Design System: Tailwind.', false],
    ['Preference from the user: say chapter. Another preference from the user: quality first.', false],
    ['Deferred fixes (user: fix later). Open for the user: answer engine.', false],
    ['Plan A: two posts. Plan B: three posts. Option A: keep.', false],
    ['The summary model: haiku; the compile model: opus.', false],
  ];
  for (const [sample, transcript] of cases) {
    assert.equal(common.getBrainSpeakerTurnCount(sample) >= 2, transcript, `Node doctor speaker rule: ${sample}`);
    let runtime = false;
    try { validate.assertSafePersistentText(sample, 'sample', { secretsMode: 'vault' }); } catch (error) { runtime = /transcript-shaped/u.test(error.message); }
    assert.equal(runtime, transcript, `runtime speaker rule: ${sample}`);
  }
  assert.equal(common.getBrainSpeakerTurnCount('- Human: first turn 1. AI: second turn'), 2);
  assert.equal(common.getBrainSpeakerTurnCount('ASSISTANT: x\nUSER: y'), 2);
});

test('validated summary documents', () => {
  common.assertBrainValidatedSummaryDocument(`# Daily\n\n${summaryEntry()}`);
  assert.throws(() => common.assertBrainValidatedSummaryDocument(`# Daily\n\n${summaryEntry().replace('### People', '### Persons')}`), /^Error: Validated summary entry structure is invalid\.$/u);
  assert.throws(() => common.assertBrainValidatedSummaryDocument(`# Daily\n\n${summaryEntry().split('\n').slice(0, -2).join('\n')}`), /delimiters are malformed or incomplete/u);
  assert.throws(() => common.assertBrainValidatedSummaryDocument(`# Daily\n\n${summaryEntry().replace('- Event ID: `event-one`', '- Event ID: `other`')}`), /provenance is invalid/u);
});

test('secrets mode and accepted configuration', () => {
  assert.equal(common.getBrainSecretsMode(null), 'block');
  for (const [config, mode] of [[{}, 'block'], [{ secrets: { mode: 'block' } }, 'block'], [{ secrets: { mode: 'vault' } }, 'vault'], [{ secrets: { mode: 'VAULT' } }, 'block'], [{ secrets: 'vault' }, 'block']]) {
    assert.equal(common.getBrainSecretsMode(config), mode, JSON.stringify(config));
  }
  assert.deepEqual(common.testBrainAcceptedConfiguration(payloadConfig()), []);
  for (const [secrets, accepted] of [[{ mode: 'block' }, true], [{ mode: 'vault' }, true], [{ mode: 'open' }, false], [{}, false], [{ mode: 'vault', extra: true }, false], ['vault', false], [{ mode: 1 }, false]]) {
    const failures = common.testBrainAcceptedConfiguration({ ...payloadConfig(), secrets });
    if (accepted) assert.deepEqual(failures, [], JSON.stringify(secrets));
    else assert.ok(failures.includes('secrets must be absent or contain only mode "block" or "vault"'), JSON.stringify(secrets));
  }
  const missingScope = payloadConfig();
  delete missingScope.scope;
  assert.throws(() => common.testBrainAcceptedConfiguration(missingScope), /^Error: The property 'scope' cannot be found on this object\. Verify that the property exists\.$/u);
  const strings = payloadConfig();
  strings.automation.compileLocalHour = '5';
  strings.cloudSync.enabled = 'false';
  assert.deepEqual(common.testBrainAcceptedConfiguration(strings), []);
  const both = payloadConfig();
  both.harnesses.kilo.enabled = false;
  both.harnesses.claudeCode.enabled = false;
  assert.deepEqual(common.testBrainAcceptedConfiguration(both), ['at least one harness must be enabled']);
  assert.equal(common.getBrainHarnessState(both, 'Auto').enabledText, 'unknown (configuration is invalid; checking both)');
  assert.equal(common.getBrainHarnessState(null, 'Kilo').enabledText, 'unknown (configuration is invalid; checking both)');
  // The release payload enables only Claude Code (install.mjs --harness claude, the default).
  const payload = common.getBrainHarnessState(payloadConfig(), 'Auto');
  assert.deepEqual([payload.enabledText, payload.kiloActive], ['claudeCode', false]);
  const kiloOnly = payloadConfig();
  kiloOnly.harnesses.kilo.enabled = true;
  kiloOnly.harnesses.claudeCode.enabled = false;
  const state = common.getBrainHarnessState(kiloOnly, 'ClaudeCode');
  assert.deepEqual([state.active, state.source, state.enabledText, state.claudeCodeActive], ['ClaudeCode', 'selected with --harness', 'kilo', false]);
});

test('backup configuration agrees with lib/validate.mjs and the accepted configuration', async () => {
  const cases = [
    [{ enabled: false, remote: 'backup', url: '', pushAfterCheckpoint: true }, true],
    [{ enabled: true, remote: 'backup', url: 'https://github.com/example-user/example-repo.git', pushAfterCheckpoint: true }, true],
    [{ enabled: true, remote: 'my_backup-1.2', url: 'git@github.com:example-user/example-repo.git', pushAfterCheckpoint: false }, true],
    [{ enabled: true, remote: 'backup', url: 'ssh://git@github.com/example-user/example-repo.git', pushAfterCheckpoint: true }, true],
    [{ enabled: true, remote: 'backup', url: 'file:///C:/backups/vault.git', pushAfterCheckpoint: true }, true],
    [{ enabled: true, remote: 'backup', url: 'C:\\backups\\vault.git', pushAfterCheckpoint: true }, true],
    [{ enabled: true, remote: 'backup', url: '/srv/backups/vault.git', pushAfterCheckpoint: true }, true],
    [{ enabled: true, remote: 'backup', url: '', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'backup', url: 'https://user:secret-token@github.com/example-user/example-repo.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'backup', url: 'https://token@github.com/example-user/example-repo.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'backup', url: 'http://github.com/example-user/example-repo.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'backup', url: '-upload-pack=evil', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'backup', url: 'relative/path.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: '-backup', url: '/srv/vault.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'a..b', url: '/srv/vault.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'name.lock', url: '/srv/vault.git', pushAfterCheckpoint: true }, false],
    [{ enabled: 'true', remote: 'backup', url: '/srv/vault.git', pushAfterCheckpoint: true }, false],
    [{ enabled: true, remote: 'backup', url: '/srv/vault.git' }, false],
    [{ enabled: true, remote: 'backup', url: '/srv/vault.git', pushAfterCheckpoint: true, extra: 1 }, false],
  ];
  for (const [backup, expected] of cases) {
    assert.equal(common.testBrainBackupConfiguration(backup), expected, JSON.stringify(backup));
    assert.equal(validate.isValidBackupConfig(backup), expected, JSON.stringify(backup));
    const config = payloadConfig();
    config.git.backup = backup;
    assert.equal(common.testBrainAcceptedConfiguration(config).length === 0, expected, JSON.stringify(backup));
  }
  assert.equal(await common.getBrainBackupPushFailureReason(' ! [rejected] x -> main (non-fast-forward)', false, 1), 'push rejected by the remote (not a fast-forward, or refused)');
  assert.equal(await common.getBrainBackupPushFailureReason('odd https://token@host', false, 3), 'git push exited with code 3');
  assert.equal(await common.getBrainBackupPushFailureReason('', true, null), 'push timed out after 15 minute(s)');
  assert.equal(common.getBrainBackupPolicy({ git: { backup: cases[0][0] } }), null);
  assert.throws(() => common.getBrainBackupPolicy({ git: { backup: cases[8][0] } }), /^Error: The git\.backup configuration is invalid\.$/u);
});

test('processed-daily ledger validation agrees with knowledge-store.mjs', () => {
  const root = tempDirectory('firstbrain-ledger-');
  try {
    writeText(root, 'memory/daily/2026-01-01.md', `# Daily\n\n${summaryEntry()}`);
    const pair = { eventId: 'event-one', sourceDigest: 'a'.repeat(64) };
    const cases = [
      { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [] },
      { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [pair] },
      { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [pair, pair] },
      { $schema: 'firstbrain://processed-daily/v1', schemaVersion: '1', processed: [] },
      { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [{ ...pair, eventId: 'Mixed' }] },
      { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [{ ...pair, extra: 1 }] },
      { schemaVersion: 1, processed: [] },
    ];
    for (const value of cases) {
      writeText(root, 'memory/processed-daily.json', JSON.stringify(value));
      let nodeDoctor = true;
      try { common.assertBrainProcessedDailyLedger(root); } catch { nodeDoctor = false; }
      let runtime = true;
      try { validateProcessedDailyLedger(value); } catch { runtime = false; }
      assert.equal(nodeDoctor, runtime, JSON.stringify(value));
    }
    writeText(root, 'memory/processed-daily.json', JSON.stringify({ $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [pair] }));
    assert.equal(common.assertBrainProcessedDailyLedgerMatchesDaily(root).count, 1);
    writeText(root, 'memory/processed-daily.json', JSON.stringify({ $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [{ ...pair, eventId: 'orphan' }] }));
    assert.throws(() => common.assertBrainProcessedDailyLedgerMatchesDaily(root), /^Error: Processed-daily ledger references a missing validated daily identity\.$/u);
    writeText(root, 'memory/processed-daily.json', '[]');
    assert.throws(() => common.assertBrainProcessedDailyLedger(root), /The property 'Name' cannot be found/u);
  } finally {
    removeDirectory(root);
  }
});

test('generated person blocks', () => {
  const root = tempDirectory('firstbrain-people-');
  try {
    const turkish = '\u00c7a\u011fr\u0131 Sample';
    writeText(root, `people/${turkish}.md`, `# ${turkish}\n\n## Notes\n\n${START}\n## Brain profile\n\n- Relation: not stated\n${END}\n`);
    writeText(root, 'people/Human Only.md', '# Human Only\n\nNo generated block.\n');
    writeText(root, 'people/_index.md', `# People\n\n${INDEX_START}\n- [[${turkish}]]\n${INDEX_END}\n`);
    const report = common.getBrainGeneratedPeopleReport(root);
    assert.deepEqual(report, { blocks: 1, problems: [] });
    const cases = [
      ['Duplicate Block.md', `# Duplicate\n${START}\n${END}\n${START}\n${END}\n`, 'duplicated'],
      ['Incomplete Block.md', `# Incomplete\n${START}\nno end\n`, 'incomplete'],
      ['Reordered Block.md', `# Reordered\n${END}\n${START}\n`, 'reordered'],
      ['Inline Block.md', `# Inline\ntext ${START}\n${END}\n`, 'reordered, inline'],
      ['Foreign Block.md', `# Foreign\n${INDEX_START}\n${INDEX_END}\n`, 'another generated block'],
      ['Unsafe Block.md', `# Unsafe\n${START}\nUser: first turn\nAssistant: second turn\n${END}\n`, 'transcript'],
    ];
    for (const [name, content, expected] of cases) {
      const file = writeText(root, `people/${name}`, content);
      const caseReport = common.getBrainGeneratedPeopleReport(root);
      assert.equal(caseReport.problems.length, 1, name);
      assert.ok(caseReport.problems[0].startsWith(`people/${name}: `) && caseReport.problems[0].includes(expected), caseReport.problems[0]);
      writeFileSync(file, '# cleared\n');
    }
    writeText(root, 'people/_index.md', `# People\n\n${INDEX_START}\n${INDEX_START}\n${INDEX_END}\n`);
    assert.match(common.getBrainGeneratedPeopleReport(root).problems[0], /^people\/_index\.md: duplicated/u);
  } finally {
    removeDirectory(root);
  }
});

test('workspace ownership plan agrees with git-checkpoint.mjs', () => {
  const root = tempDirectory('firstbrain-workspace-');
  try {
    writeText(root, 'workspace/README.md', '# Workspace\n');
    writeFileSync(path.join(root, '.gitignore'), readFileSync(path.join(PAYLOAD, '.gitignore')));
    git(root, ['init', '-q']);
    mkdirSync(path.join(root, 'workspace', 'NewRepo', '.git'), { recursive: true });
    const ignore = path.join(root, '.gitignore');
    writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('# firstbrain:workspace-independent:end', '/workspace/Gone/\n# firstbrain:workspace-independent:end'));
    const plan = common.getBrainWorkspaceIgnorePlan(root);
    assert.equal(plan.changed, true);
    assert.deepEqual([plan.added, plan.removed, plan.blocked], [['/workspace/NewRepo/'], ['/workspace/Gone/'], []]);
    const runtime = planWorkspaceIgnoreBlock(root);
    assert.deepEqual([runtime.changed, runtime.added, runtime.removed, runtime.blocked, runtime.content], [plan.changed, plan.added, plan.removed, plan.blocked, plan.content]);
    common.syncBrainWorkspaceIgnoreBlock(root);
    assert.match(readFileSync(ignore, 'utf8'), /# firstbrain:workspace-independent:start\r?\n\/workspace\/NewRepo\/\r?\n# firstbrain:workspace-independent:end/u);
    common.assertBrainHybridWorkspaceBoundary(root);
    writeText(root, 'workspace/LostMarker/file.txt', 'no marker\n');
    writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('# firstbrain:workspace-independent:end', '/workspace/LostMarker/\n# firstbrain:workspace-independent:end'));
    const blocked = common.getBrainWorkspaceIgnorePlan(root);
    assert.deepEqual([blocked.changed, blocked.blocked], [false, ['/workspace/LostMarker/']]);
    assert.deepEqual([planWorkspaceIgnoreBlock(root).changed, planWorkspaceIgnoreBlock(root).blocked], [false, ['/workspace/LostMarker/']]);
    assert.throws(() => common.assertBrainHybridWorkspaceBoundary(root), /^Error: Workspace independent-child ignore entries are stale; expected: \/workspace\/NewRepo\/$/u);
    assert.equal(common.convertToBrainWorkspaceIgnoreEntry('Name [x]#!'), '/workspace/Name\\ \\[x\\]\\#\\!/');
    assert.throws(() => common.convertToBrainWorkspaceIgnoreEntry(' '), /^Error: Unsafe workspace child name:  $/u);
  } finally {
    removeDirectory(root);
  }
});

test('checkpoint content checks', () => {
  const root = tempDirectory('firstbrain-content-');
  try {
    writeFileSync(writeText(root, 'projects/c1.md', ''), Buffer.from('bad \u0085 control\n', 'utf8'));
    writeFileSync(writeText(root, 'projects/image.png', ''), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeText(root, 'projects/forged.png', 'not png');
    writeText(root, 'projects/doc.pdf', '%PDF-1.7\nx\n%%EOF\n');
    writeText(root, 'projects/ok.md', '# Fine\n');
    common.assertBrainCheckpointPaths(root, ['projects/ok.md', 'projects/image.png', 'projects/doc.pdf', 'missing.md'], 'Manual');
    assert.throws(() => common.assertBrainCheckpointPaths(root, ['projects/c1.md'], 'Manual'), /^Error: Binary or non-text checkpoint path is forbidden unless it is an approved document format: projects\/c1\.md$/u);
    assert.throws(() => common.assertBrainCheckpointPaths(root, ['projects/image.png'], 'Automatic'), /^Error: Automatic checkpoint rejects binary paths: projects\/image\.png$/u);
    assert.throws(() => common.assertBrainCheckpointPaths(root, ['projects/forged.png'], 'Manual'), /invalid magic bytes or bounded PDF terminator for \.png: projects\/forged\.png$/u);
    assert.throws(() => common.assertBrainCheckpointPaths(root, ['../x.md'], 'Manual'), /^Error: Unsafe checkpoint path: \.\.\/x\.md$/u);
    assert.throws(() => common.assertBrainCheckpointPaths(root, ['a|b.md'], 'Manual'), /Illegal characters in path\./u);
  } finally {
    removeDirectory(root);
  }
});

test('DEV overlay path policy, activation lines, and digest', () => {
  assert.equal(overlay.testBrainFastManagedPath('.kilo/plugin/firstbrain.mjs'), true);
  assert.equal(overlay.testBrainFastManagedPath('.claude/settings.local.json'), false);
  assert.equal(overlay.testBrainFastManagedPath('.brain/runtime/state/.gitkeep'), true);
  assert.equal(overlay.testBrainFastManagedPath('.brain/runtime/state/x.json'), false);
  assert.equal(overlay.testBrainFastManagedPath('memory/profile.md'), false);
  // The PowerShell doctor and checkpoint of 0.4.x are not package paths any more.
  assert.deepEqual(overlay.getBrainDevOverlayActivation(['.brain/managed/scripts/brain-checkpoint.ps1']), []);
  assert.deepEqual(overlay.getBrainDevOverlayActivation(['.brain/runtime/automation.mjs']), [
    'Kilo: restart Kilo without --pure to load the changed files (a plugin change also needs a fresh healthy plugin record).',
    'Claude Code: changed adapter and runtime code and configuration take effect on the next hook invocation.',
  ]);
  // The doctor modules and entries are doctor or checkpoint code, not runtime modules.
  assert.deepEqual(overlay.getBrainDevOverlayActivation(['.brain/runtime/doctor/brain-common.mjs']), ['Doctor: changed doctor code runs on the next doctor invocation.']);
  assert.deepEqual(overlay.getBrainDevOverlayActivation(['.brain/managed/scripts/brain-doctor.mjs']), ['Doctor: changed doctor code runs on the next doctor invocation.']);
  assert.deepEqual(overlay.getBrainDevOverlayActivation(['.brain/managed/scripts/brain-checkpoint.mjs']), ['Checkpoint script: takes effect on its next invocation.']);
  const files = [{ path: '.kilo/x.md', baseSha256: null, targetSha256: 'a'.repeat(64), targetSize: 3 }, { path: 'AGENTS.md', baseSha256: 'b'.repeat(64), targetSha256: null, targetSize: null }];
  assert.equal(overlay.getBrainDevOverlayDigest(files, [{ id: 'step-one', specSha256: 'c'.repeat(64) }]),
    compat.sha256Text(`file\t.kilo/x.md\t-\t${'a'.repeat(64)}\t3\nfile\tAGENTS.md\t${'b'.repeat(64)}\t-\t-\nstep\tstep-one\t${'c'.repeat(64)}\n`));
  assert.equal(overlay.getBrainInstalledVersionText(''), 'unknown (installed manifest invalid)');
  assert.equal(overlay.getBrainInstalledVersionText('0.4.2'), '0.4.2 (official release bytes)');
  assert.equal(overlay.getBrainInstalledVersionText('0.4.2', { revisionSha256: 'f'.repeat(64), layer: 2, source: { commit: '0123456789abcdef'.repeat(3).slice(0, 40), dirty: true } }),
    '0.4.2 + DEV overlay ffffffff (layer 2, source commit 0123456 with uncommitted changes)');
});

function workspaceVault(prefix) {
  const root = tempDirectory(prefix);
  writeText(root, 'workspace/README.md', '# Workspace\n');
  writeFileSync(path.join(root, '.gitignore'), readFileSync(path.join(PAYLOAD, '.gitignore')));
  git(root, ['init', '-q']);
  return root;
}

test('dangling junctions and links in managed paths are reparse points', (t) => {
  const root = workspaceVault('firstbrain-dangling-');
  try {
    const junction = path.join(root, 'workspace', 'DeadJunction');
    assert.equal(createDanglingLink(junction, 'junction'), true);
    // Get-ChildItem -Directory lists the dangling junction and the reparse check refuses it.
    const expected = `Reparse point in managed path: ${junction}`;
    assert.throws(() => common.getBrainWorkspaceChildren(root), (error) => error.message === expected);
    assert.throws(() => common.assertBrainHybridWorkspaceBoundary(root), (error) => error.message === expected);
    assert.throws(() => common.getBrainWorkspaceSearchCoverage(root), (error) => error.message === expected);
    assert.throws(() => common.assertBrainNoReparseAncestors(path.join(junction, '.git', 'HEAD')), (error) => error.message === expected);
    assert.throws(() => compat.assertNoReparseAncestors(junction), (error) => error.message === expected);
    assert.equal(compat.entryExists(junction), true);
    // Test-Path semantics (the shared compat block): the dangling entry itself exists and counts as a directory.
    assert.equal(compat.exists(junction), true);
    assert.equal(compat.isDirectory(junction), true);
    assert.equal(compat.isFile(junction), false);
    // The plan refuses before it would treat the dead entry as droppable.
    const ignore = path.join(root, '.gitignore');
    writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('# firstbrain:workspace-independent:end', '/workspace/DeadJunction/\n# firstbrain:workspace-independent:end'));
    assert.throws(() => common.getBrainWorkspaceIgnorePlan(root), (error) => error.message === expected);
    const symbolic = path.join(root, 'memory');
    mkdirSync(symbolic, { recursive: true });
    const link = path.join(symbolic, 'daily');
    if (!createDanglingLink(link, 'dir')) {
      t.diagnostic('directory symbolic links cannot be created here (no Developer Mode or elevation); skipped that part');
      return;
    }
    assert.throws(() => common.assertBrainNoReparseAncestors(path.join(link, '2026-01-01.md')), (error) => error.message === `Reparse point in managed path: ${link}`);
  } finally {
    removeDirectory(root);
  }
});

test('a link to a file in workspace/ is not a child directory, like Get-ChildItem -Directory', (t) => {
  const root = workspaceVault('firstbrain-filelink-');
  try {
    writeText(root, 'notes.txt', 'x\n');
    try { symlinkSync(path.join(root, 'notes.txt'), path.join(root, 'workspace', 'file-link'), 'file'); }
    catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      t.skip('file symbolic links cannot be created here');
      return;
    }
    assert.deepEqual(common.getBrainWorkspaceChildren(root).map((child) => child.name), []);
  } finally {
    removeDirectory(root);
  }
});

test('ported .NET "." matches \\r, U+2028, and U+2029 (only \\n is excluded)', () => {
  const root = workspaceVault('firstbrain-dot-');
  try {
    const ignore = path.join(root, '.gitignore');
    const entries = ['/workspace/Gone\u2028Line/', '/workspace/Gone\u2029Para/', '/workspace/Esc\\\u2028aped/'];
    writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('# firstbrain:workspace-independent:end', `${entries.join('\n')}\n# firstbrain:workspace-independent:end`));
    const plan = common.getBrainWorkspaceIgnorePlan(root);
    // The first two are plain entries for missing directories (dropped); the escaped separator does
    // not round-trip through ConvertTo-BrainWorkspaceIgnoreEntry, so it stays blocked.
    assert.deepEqual([plan.changed, plan.removed, plan.blocked], [true, entries.slice(0, 2), [entries[2]]]);
  } finally {
    removeDirectory(root);
  }
});

test('directory listings are in ordinal name order at each level', () => {
  const root = tempDirectory('firstbrain-order-');
  try {
    for (const name of ['b.md', '_x.md', 'B2.md', 'a.md']) writeText(root, `people/${name}`, '# note\n');
    assert.deepEqual(common.listMarkdownFiles(path.join(root, 'people')).map((file) => path.basename(file)), ['B2.md', '_x.md', 'a.md', 'b.md']);
    assert.deepEqual(compat.readDirectorySorted(path.join(root, 'people')).map((entry) => entry.name), ['B2.md', '_x.md', 'a.md', 'b.md']);
    assert.deepEqual(compat.readDirectorySorted(path.join(root, 'missing')), []);
  } finally {
    removeDirectory(root);
  }
});

test('the vault root is physical above the vault on macOS and Linux and unchanged on Windows', () => {
  const scratch = tempDirectory('firstbrain-root-');
  try {
    const real = path.join(scratch, 'real');
    mkdirSync(path.join(real, 'vault'), { recursive: true });
    if (process.platform === 'win32') {
      assert.equal(compat.vaultRoot(path.join(real, 'vault')), path.join(real, 'vault'));
      return;
    }
    const alias = path.join(scratch, 'alias');
    symlinkSync(real, alias, 'dir');
    const root = path.join(alias, 'vault');
    assert.throws(() => common.assertBrainNoReparseAncestors(path.join(root, 'memory')), /Reparse point in managed path: /u);
    assert.equal(compat.vaultRoot(root), path.join(realpathSync(real), 'vault'));
    common.assertBrainNoReparseAncestors(path.join(compat.vaultRoot(root), 'memory'));
    // A vault root that is itself a link is still refused.
    const linkedRoot = path.join(scratch, 'linked-vault');
    symlinkSync(path.join(real, 'vault'), linkedRoot, 'dir');
    assert.throws(() => common.assertBrainNoReparseAncestors(path.join(compat.vaultRoot(linkedRoot), 'memory')), /Reparse point in managed path: /u);
    // Library entry points normalize the root they are given.
    writeText(path.join(real, 'vault'), 'workspace/README.md', '# Workspace\n');
    assert.deepEqual(common.getBrainWorkspaceChildren(root), []);
  } finally {
    removeDirectory(scratch);
  }
});

test('backup push failure reasons are self-contained and agree with git-checkpoint.mjs', () => {
  const samples = [
    ['fatal: Authentication failed for x', false, 128], ['remote: Repository not found.', false, 128], [' ! [rejected] main -> main (fetch first)', false, 1],
    ['fatal: unable to access x: Could not resolve host', false, 128], ['error: RPC failed; HTTP 413', false, 1], ['odd https://token@host', false, 3],
    ['PERMISSION DENIED (publickey)', false, 128], ['', true, null], ['', false, null], ['', false, 0],
  ];
  for (const [text, timedOut, exitCode] of samples) {
    assert.equal(common.getBrainBackupPushFailureReasonSync(text, timedOut, exitCode), backupPushFailureReason({ status: exitCode ?? undefined, stderr: text, timedOut }), text);
  }
  assert.equal(common.getBrainBackupPushFailureReasonSync('', true, null, 2.5), 'push timed out after 2 minute(s)');
});

test('test fixtures copy into non-ASCII directories without fs.cpSync', () => {
  const scratch = tempDirectory('firstbrain-copy-');
  try {
    const source = path.join(PAYLOAD, '.brain', 'runtime', 'doctor');
    const target = path.join(scratch, 'Ay\u015fe-\u0130\u0131', '\u00c7a\u011fr\u0131 doctor');
    copyTree(source, target);
    assert.deepEqual(readdirSync(path.join(scratch)), ['Ay\u015fe-\u0130\u0131']);
    assert.deepEqual(readdirSync(path.dirname(target)), ['\u00c7a\u011fr\u0131 doctor']);
    const names = readdirSync(source).sort();
    assert.deepEqual(readdirSync(target).sort(), names);
    for (const name of names) assert.equal(sha256(path.join(target, name)), sha256(path.join(source, name)));
    copyTree(path.join(source, 'compat.mjs'), path.join(scratch, 'Ay\u015fe-\u0130\u0131', 'single', 'compat.mjs'));
    assert.equal(sha256(path.join(scratch, 'Ay\u015fe-\u0130\u0131', 'single', 'compat.mjs')), sha256(path.join(source, 'compat.mjs')));
  } finally {
    removeDirectory(scratch);
  }
});

test('Kilo managed-config location follows Kilo on every platform (Windows unchanged)', () => {
  const where = common.getBrainKiloManagedConfigDirectory;
  assert.equal(where('win32', { ProgramData: 'C:\\ProgramData' }), 'C:\\ProgramData\\kilo');
  assert.equal(where('win32', {}), null);
  assert.equal(where('win32', { KILO_TEST_MANAGED_CONFIG_DIR: 'C:\\elsewhere' }), null);
  assert.equal(where('darwin', {}), '/Library/Application Support/kilo');
  assert.equal(where('linux', { ProgramData: '/ignored' }), '/etc/kilo');
  assert.equal(where('linux', { KILO_TEST_MANAGED_CONFIG_DIR: '/opt/kilo-managed' }), '/opt/kilo-managed');
  // The runtime check refuses a managed config in the host's location before it starts Kilo.
  const scratch = tempDirectory('firstbrain-managed-');
  const names = ['KILO_PURE', 'KILO_DISABLE_PROJECT_CONFIG', 'KILO_CONFIG_CONTENT', 'KILO_CONFIG_DIR', 'ProgramData', 'KILO_TEST_MANAGED_CONFIG_DIR'];
  const prior = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    mkdirSync(path.join(scratch, 'kilo'));
    writeFileSync(path.join(scratch, 'kilo', 'kilo.jsonc'), '{}');
    if (process.platform === 'win32') process.env.ProgramData = scratch; else process.env.KILO_TEST_MANAGED_CONFIG_DIR = path.join(scratch, 'kilo');
    assert.throws(() => common.assertBrainKiloRuntime(scratch, payloadConfig()), /^Error: Managed enterprise Kilo configuration is unsupported by FirstBrain\.$/u);
  } finally {
    for (const [name, value] of Object.entries(prior)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    removeDirectory(scratch);
  }
});
