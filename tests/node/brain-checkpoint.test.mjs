// The vault checkpoint (release/payload/.brain/managed/scripts/brain-checkpoint.mjs) on installed
// fixture vaults: manual and automatic modes, path policy, refusals, index restore, backup pushes, and
// the workspace ownership block.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  copyVault,
  createDanglingLink,
  createInstalledVault,
  git,
  PACKAGE_VERSION,
  readJson,
  removeDirectory,
  runCheckpoint,
  tempDirectory,
  writeJson,
  writeText,
} from './helpers/vault-fixture.mjs';

const START = '<!-- firstbrain:generated-person:start -->';
const END = '<!-- firstbrain:generated-person:end -->';
const INDEX_START = '<!-- firstbrain:generated-people-index:start -->';
const INDEX_END = '<!-- firstbrain:generated-people-index:end -->';
const TURKISH = 'Çağrı Sample';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

let scratch;
let base;
let count = 0;

before(() => {
  scratch = tempDirectory('firstbrain-checkpoint-tests-');
  base = createInstalledVault(path.join(scratch, 'base'));
});

after(() => {
  removeDirectory(scratch);
});

function vault() {
  count += 1;
  return copyVault(base, path.join(scratch, `v${count}`));
}

const manual = (root, extra = [], env = {}) => runCheckpoint(root, ['--mode', 'manual', ...extra], env);
const automatic = (root, paths, env = {}) => runCheckpoint(root, ['--mode', 'automatic', ...paths.flatMap((item) => ['--generated-path', item])], env);
const head = (root) => git(root, ['rev-parse', 'HEAD']).stdout.trim();
const tracked = (root, ...args) => git(root, ['ls-files', ...args]).stdout;

function indexDigest(root) {
  const reported = git(root, ['rev-parse', '--git-path', 'index']).stdout.trim();
  return createHash('sha256').update(readFileSync(path.isAbsolute(reported) ? reported : path.join(root, reported))).digest('hex');
}

function summaryEntry(eventId, digest) {
  return [
    `<!-- firstbrain:summary-entry:begin eventId=${eventId} sourceDigest=${digest} -->`, '## Event', '',
    `- Event ID: \`${eventId}\``, `- Source digest: \`${digest}\``, '- Tags: `checkpoint`', '', 'Generated fixture.', '',
    '### Explicit facts', '', '- None.', '', '### Decisions', '', '- None.', '', '### Projects', '', '- None.', '',
    '### People', '', '- None.', '', '### Thread updates', '', '- None.',
    `<!-- firstbrain:summary-entry:end eventId=${eventId} sourceDigest=${digest} -->`, '',
  ].join('\n');
}

function ledger(root, eventId, digest) {
  writeJson(root, 'memory/processed-daily.json', { $schema: 'firstbrain://processed-daily/v1', schemaVersion: 1, processed: [{ eventId, sourceDigest: digest }] });
}

test('manual checkpoint restores the exact index on commit failure, then commits unvalidated paths, then NO-OPs', () => {
  const root = vault();
  writeText(root, 'projects/prior.md', 'Prior staged file.\n');
  writeText(root, 'projects/transcript.md', '- User: synthetic first 1. Assistant: synthetic second\n');
  writeText(root, 'projects/placeholder.key', 'synthetic dummy data\n');
  writeFileSync(path.join(root, 'projects', 'unknown.bin'), Buffer.from([0xc3, 0x28, 0xff]));
  writeText(root, 'projects/forged.png', 'not PNG bytes\n');
  writeFileSync(path.join(root, 'projects', 'oversized.pdf'), Buffer.alloc(25 * 1024 * 1024 + 1));
  git(root, ['add', '--', 'projects/prior.md']);
  git(root, ['add', '-f', '--', 'projects/placeholder.key']);
  const indexBefore = indexDigest(root);
  const headBefore = head(root);
  const failed = manual(root, [], { GIT_AUTHOR_DATE: 'invalid-fixture-date' });
  assert.notEqual(failed.exitCode, 0, 'an invalid Git author date did not fail the commit');
  assert.match(failed.stderr, /^git -c user\.name=FirstBrain -c user\.email=firstbrain@localhost commit -m brain: requested checkpoint \d{4}-\d{2}-\d{2} failed with exit code 128: /u);
  assert.equal(indexDigest(root), indexBefore, 'commit failure did not restore the index byte-for-byte');
  assert.equal(head(root), headBefore);
  const staged = git(root, ['diff', '--cached', '--name-only']).stdout;
  assert.match(staged, /projects\/prior\.md/u);
  assert.doesNotMatch(staged, /forged\.png|unknown\.bin/u);
  const created = manual(root);
  assert.equal(created.exitCode, 0, created.output);
  assert.match(created.stdout, /^CHECKPOINT CREATED: [0-9a-f]{40} \(Manual\)\n$/u);
  assert.equal(git(root, ['log', '-1', '--format=%s %an <%ae>']).stdout.trim(), `brain: requested checkpoint ${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')} FirstBrain <firstbrain@localhost>`);
  for (const relative of ['projects/prior.md', 'projects/transcript.md', 'projects/placeholder.key', 'projects/unknown.bin', 'projects/forged.png', 'projects/oversized.pdf']) {
    assert.match(tracked(root), new RegExp(relative.replaceAll('.', '\\.'), 'u'), `manual checkpoint omitted ${relative}`);
  }
  assert.equal(git(root, ['hash-object', '--', 'projects/unknown.bin']).stdout, git(root, ['rev-parse', 'HEAD:projects/unknown.bin']).stdout);
  const noOp = manual(root);
  assert.equal(noOp.exitCode, 0);
  assert.equal(noOp.stdout, 'CHECKPOINT NO-OP: selected paths are clean.\n');
});

test('automatic checkpoint path policy, people paths, and secrets modes', () => {
  const root = vault();
  writeText(root, 'memory/daily/automatic-transcript.md', '- User: synthetic first 1. Assistant: synthetic second\n');
  const transcript = automatic(root, ['memory/daily/automatic-transcript.md']);
  assert.notEqual(transcript.exitCode, 0);
  assert.equal(transcript.stderr, 'checkpoint path memory/daily/automatic-transcript.md contains transcript-shaped speaker turns.\n');
  rmSync(path.join(root, 'memory', 'daily', 'automatic-transcript.md'));
  writeText(root, `people/${TURKISH}.md`, `# ${TURKISH}\n\n## Notes\n\n${START}\n## Brain profile\n\n- Relation: not stated\n${END}\n`);
  writeText(root, 'people/_index.md', `# People\n\n${INDEX_START}\n- [[${TURKISH}]]\n${INDEX_END}\n`);
  const person = automatic(root, [`people/${TURKISH}.md`]);
  assert.equal(person.exitCode, 0, person.output);
  assert.match(person.stdout, /^CHECKPOINT CREATED: [0-9a-f]{40} \(Automatic\)\n$/u);
  assert.match(git(root, ['-c', 'core.quotePath=false', 'show', '--name-only', '--format=', 'HEAD']).stdout, new RegExp(`people/${TURKISH}\\.md`, 'u'));
  const state = readJson(root, '.brain/runtime/state/checkpoint-state.json');
  assert.deepEqual(Object.keys(state), ['schemaVersion', 'lastAutomaticCommitLocalDate', 'lastAutomaticCommit', 'recordedAt']);
  assert.equal(state.lastAutomaticCommit, head(root));
  assert.match(state.recordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
  writeText(root, 'people/nested/Other.md', '# Other\n');
  const nested = automatic(root, ['people/nested/Other.md']);
  assert.equal(nested.stderr, 'Unsafe automatic generated path: people/nested/Other.md\n');
  writeText(root, 'people/Vault Person.md', `# Vault Person\n\nWifi password = "${'q'.repeat(16)}"\n\n${START}\n## Brain profile\n${END}\n`);
  const blocked = automatic(root, ['people/Vault Person.md']);
  assert.notEqual(blocked.exitCode, 0);
  assert.match(blocked.stderr, /credential/u);
  const config = readJson(root, '.brain/config.json');
  writeJson(root, '.brain/config.json', { ...config, secrets: { mode: 'vault' } });
  const vaultRun = automatic(root, ['people/Vault Person.md']);
  assert.equal(vaultRun.exitCode, 0, vaultRun.output);
  assert.equal(vaultRun.stdout, `CHECKPOINT NO-OP: automatic daily limit already used for ${state.lastAutomaticCommitLocalDate}.\n`);
  writeText(root, 'people/Vault Person.md', '# Vault Person\n\nUser: first turn\nAssistant: second turn\n');
  assert.match(automatic(root, ['people/Vault Person.md']).stderr, /transcript/u);
  rmSync(path.join(root, 'people', 'Vault Person.md'));
  writeText(root, 'secrets/github.md', `---\nsensitivity: secret\ntags: [secret]\n---\n\n- value: github_pat_${'F'.repeat(30)}\n`);
  writeText(root, 'secrets/deploy.key', 'synthetic placeholder key\n');
  git(root, ['add', '-f', '--', 'secrets/deploy.key']);
  const secrets = manual(root);
  assert.equal(secrets.exitCode, 0, secrets.output);
  assert.match(tracked(root, '--', 'secrets'), /secrets\/github\.md[\s\S]*secrets\/deploy\.key|secrets\/deploy\.key[\s\S]*secrets\/github\.md/u);
});

test('automatic checkpoint stages only explicit generated paths and enforces the daily limit', () => {
  const root = vault();
  const digest = 'a'.repeat(64);
  writeText(root, 'memory/daily/checkpoint-event.md', `# Daily Memory - checkpoint\n\n${summaryEntry('checkpoint-event', digest)}`);
  ledger(root, 'checkpoint-event', digest);
  writeText(root, 'projects/unrelated-user-file.md', '# Unrelated user work\n');
  const leftOut = automatic(root, ['memory/processed-daily.json']);
  assert.equal(leftOut.stderr, 'Automatic checkpoint must include every dirty daily file referenced by the processed ledger.\n');
  const result = automatic(root, ['memory/processed-daily.json', 'memory/daily/checkpoint-event.md']);
  assert.equal(result.exitCode, 0, result.output);
  const files = git(root, ['show', '--name-only', '--format=', 'HEAD']).stdout;
  assert.match(files, /memory\/processed-daily\.json/u);
  assert.doesNotMatch(files, /unrelated-user-file/u);
  assert.match(git(root, ['status', '--porcelain']).stdout, /unrelated-user-file/u);
  writeText(root, 'memory/daily/automatic-checkpoint-later.md', '# Later generated summary\n');
  const second = automatic(root, ['memory/daily/automatic-checkpoint-later.md']);
  assert.equal(second.exitCode, 0);
  assert.match(second.stdout, /daily limit|already exists/u);
  rmSync(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json'));
  assert.match(automatic(root, ['memory/daily/automatic-checkpoint-later.md']).stdout, /^CHECKPOINT NO-OP: automatic commit already exists for \d{4}-\d{2}-\d{2}\.\n$/u);
  writeText(root, 'memory/daily/automatic-secret.md', 'api_key=abcdefghijklmnopqrstuvwxyz123456\n');
  assert.notEqual(automatic(root, ['memory/daily/automatic-secret.md']).exitCode, 0);
  for (const [index, sample] of ['User: first Assistant: second', '> USER: first > assistant: second', '- Human: first 1. AI: second', 'System: first; Model: second'].entries()) {
    writeText(root, `memory/daily/transcript-bypass-${index}.md`, `${sample}\n`);
    assert.notEqual(automatic(root, [`memory/daily/transcript-bypass-${index}.md`]).exitCode, 0, `transcript bypass ${index}`);
  }
  writeFileSync(path.join(root, 'memory', 'daily', 'automatic-binary.md'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]));
  assert.match(automatic(root, ['memory/daily/automatic-binary.md']).stderr, /binary|non-text/u);
  assert.match(automatic(root, ['workspace/RootOwned/source.txt']).stderr, /Unsafe automatic generated path/u);
  assert.match(automatic(root, ['memory/Processed-Daily.json']).stderr, /^Unsafe automatic generated path: memory\/Processed-Daily\.json\n$/u);
  assert.equal(automatic(root, ['memory/missing.md']).stderr, 'Automatic generated path is missing and untracked: memory/missing.md\n');
  assert.equal(runCheckpoint(root, ['--mode', 'automatic', '--message', 'custom', '--generated-path', 'memory/processed-daily.json']).stderr, 'Automatic checkpoint message is fixed and cannot be overridden.\n');
  assert.equal(runCheckpoint(root, ['--mode', 'automatic']).stderr, 'Automatic checkpoint requires one or more explicit --generated-path values.\n');
  assert.equal(runCheckpoint(root, ['--mode', 'manual', '--generated-path', 'memory/processed-daily.json']).stderr, '--generated-path is valid only for automatic mode.\n');
  assert.equal(runCheckpoint(root, ['-Mode', 'Manual']).stderr, 'Unknown argument: -Mode\n');
  assert.equal(runCheckpoint(root, ['--mode', 'Sometimes']).stderr, "Invalid --mode value 'Sometimes'; expected manual or automatic.\n");
  assert.equal(runCheckpoint(root, []).stderr, 'Missing required argument --mode (manual or automatic).\n');
  assert.equal(runCheckpoint(root, ['--what']).stderr, 'Unknown argument: --what\n');
});

test('processed ledger states refuse the automatic checkpoint', () => {
  const root = vault();
  const ledgerPath = path.join(root, 'memory', 'processed-daily.json');
  const original = readFileSync(ledgerPath);
  for (const content of [null, '{"schemaVersion":1}', `{"$schema":"firstbrain://processed-daily/v1","schemaVersion":1,"processed":[{"eventId":"duplicate-event","sourceDigest":"${'a'.repeat(64)}"},{"eventId":"duplicate-event","sourceDigest":"${'a'.repeat(64)}"}]}`,
    `{"$schema":"firstbrain://processed-daily/v1","schemaVersion":1,"processed":[{"eventId":"Mixed-Event","sourceDigest":"${'A'.repeat(64)}"}]}`,
    '{"$schema":"firstbrain://processed-daily/v1","schemaVersion":"1","processed":[]}',
    `{"$schema":"firstbrain://processed-daily/v1","schemaVersion":1,"processed":[{"eventId":"orphan-event","sourceDigest":"${'a'.repeat(64)}"}]}`]) {
    if (content === null) rmSync(ledgerPath); else writeFileSync(ledgerPath, `${content}\n`);
    const result = automatic(root, ['memory/processed-daily.json']);
    assert.notEqual(result.exitCode, 0, String(content));
    writeFileSync(ledgerPath, original);
  }
});

test('checkpoint refuses staged, merge, rebase, and detached states and gitlinks', () => {
  const root = vault();
  writeText(root, 'memory/daily/operation-state.md', '# Operation state\n');
  writeText(root, 'projects/pre-staged.md', '# Pre-staged\n');
  git(root, ['add', '--', 'projects/pre-staged.md']);
  assert.equal(automatic(root, ['memory/daily/operation-state.md']).stderr, 'Automatic checkpoint refuses pre-existing staged paths.\n');
  git(root, ['reset', '-q', '--', 'projects/pre-staged.md']);
  rmSync(path.join(root, 'projects', 'pre-staged.md'));
  writeFileSync(path.join(root, '.git', 'MERGE_HEAD'), `${head(root)}\n`, 'ascii');
  assert.equal(automatic(root, ['memory/daily/operation-state.md']).stderr, 'Checkpoint refuses an in-progress merge.\n');
  rmSync(path.join(root, '.git', 'MERGE_HEAD'));
  mkdirSync(path.join(root, '.git', 'rebase-merge'));
  assert.equal(manual(root).stderr, 'Checkpoint refuses an in-progress rebase.\n');
  rmSync(path.join(root, '.git', 'rebase-merge'), { recursive: true });
  const headFile = path.join(root, '.git', 'HEAD');
  const headContent = readFileSync(headFile);
  writeFileSync(headFile, `${head(root)}\n`, 'ascii');
  assert.equal(manual(root).stderr, 'Checkpoint refuses a detached HEAD.\n');
  writeFileSync(headFile, headContent);
  git(root, ['update-index', '--add', '--cacheinfo', `160000,${head(root)},workspace/InjectedGitlink`]);
  assert.match(manual(root).stderr, /mode-160000 gitlinks/u);
  git(root, ['rm', '-q', '--cached', 'workspace/InjectedGitlink']);
  writeText(root, '.firstbrain-version', '0.4.1\n');
  assert.equal(manual(root).stderr, `Checkpoint requires a finalized FirstBrain ${PACKAGE_VERSION} vault in the current directory.\n`);
});

test('automatic checkpoint ignores same-date commits on divergent branches and records tracked deletions', () => {
  const root = vault();
  const baseline = head(root);
  const fixture = (eventId, letter, name) => {
    writeText(root, `memory/daily/${name}.md`, `# Daily Memory - branch\n\n${summaryEntry(eventId, letter.repeat(64))}`);
    ledger(root, eventId, letter.repeat(64));
    return `memory/daily/${name}.md`;
  };
  const first = automatic(root, ['memory/processed-daily.json', fixture('branch-a-event', 'a', 'branch-a')]);
  assert.equal(first.exitCode, 0, first.output);
  const branchA = head(root);
  rmSync(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json'));
  git(root, ['checkout', '-q', '-b', 'divergent', baseline]);
  const second = automatic(root, ['memory/processed-daily.json', fixture('branch-b-event', 'b', 'branch-b')]);
  assert.equal(second.exitCode, 0, second.output);
  assert.match(second.stdout, /CHECKPOINT CREATED/u);
  assert.notEqual(head(root), branchA);

  const retirement = vault();
  writeText(retirement, 'knowledge/concepts/retired-checkpoint.md', `---\ntype: compiled-knowledge\ntitle: Retired Checkpoint\n---\n# Retired Checkpoint\n\nGenerated body.\n`);
  git(retirement, ['add', '--', 'knowledge/concepts/retired-checkpoint.md']);
  git(retirement, ['-c', 'user.name=FirstBrain Tests', '-c', 'user.email=firstbrain-tests@localhost', 'commit', '-q', '-m', 'Add compiled retirement fixture']);
  rmSync(path.join(retirement, 'knowledge', 'concepts', 'retired-checkpoint.md'));
  const deletion = automatic(retirement, ['knowledge/concepts/retired-checkpoint.md']);
  assert.equal(deletion.exitCode, 0, deletion.output);
  assert.match(git(retirement, ['show', '--name-status', '--format=', 'HEAD']).stdout, /^D\s+knowledge\/concepts\/retired-checkpoint\.md$/mu);
  assert.equal(git(retirement, ['status', '--porcelain']).stdout, '');
});

test('manual checkpoint commits valid documents anywhere and treats line-ending warnings as diagnostics', () => {
  const root = vault();
  // A user-created output folder (the template creates none for images).
  mkdirSync(path.join(root, 'generated-images'), { recursive: true });
  writeFileSync(path.join(root, 'generated-images', 'manual-valid.png'), PNG);
  const image = manual(root, ['--message', 'Fixture generated image checkpoint']);
  assert.equal(image.exitCode, 0, image.output);
  assert.equal(git(root, ['log', '-1', '--format=%s']).stdout.trim(), 'Fixture generated image checkpoint');
  assert.equal(git(root, ['hash-object', '--', 'generated-images/manual-valid.png']).stdout, git(root, ['rev-parse', 'HEAD:generated-images/manual-valid.png']).stdout);
  mkdirSync(path.join(root, 'workspace', 'RootOwned', 'documents'), { recursive: true });
  const documents = {
    'resources/manual-outside.png': PNG,
    'resources/manual.pdf': Buffer.from('%PDF-1.7\nfixture\n%%EOF\n'),
    'workspace/RootOwned/documents/manual.jpg': Buffer.from([0xff, 0xd8, 0xff, 0x00]),
    'workspace/RootOwned/documents/manual.jpeg': Buffer.from([0xff, 0xd8, 0xff, 0x01]),
    'workspace/RootOwned/documents/manual.gif': Buffer.from('GIF89a'),
    'workspace/RootOwned/documents/manual.webp': Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
  };
  for (const [relative, bytes] of Object.entries(documents)) writeFileSync(path.join(root, ...relative.split('/')), bytes);
  assert.equal(manual(root).exitCode, 0);
  for (const relative of Object.keys(documents)) assert.match(tracked(root), new RegExp(relative.replaceAll('.', '\\.'), 'u'));
  git(root, ['config', '--local', 'core.autocrlf', 'true']);
  git(root, ['config', '--local', 'core.safecrlf', 'warn']);
  writeText(root, 'projects/manual-line-ending-warning.md', '# LF source\n\nSafe checkpoint content.\n');
  const warning = manual(root, ['--message', 'Fixture line-ending warning checkpoint']);
  assert.equal(warning.exitCode, 0, warning.output);
  assert.equal(git(root, ['status', '--porcelain']).stdout, '');
});

test('backup remote: add, push, up to date, retry when ahead, never force, and policy failures', () => {
  const root = vault();
  const bare = path.join(scratch, `backup-${count}.git`);
  git(scratch, ['init', '-q', '--bare', bare]);
  const branch = git(root, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
  const config = readJson(root, '.brain/config.json');
  const writeBackup = (url, enabled = true) => writeJson(root, '.brain/config.json', { ...config, git: { ...config.git, backup: { enabled, remote: 'backup', url, pushAfterCheckpoint: true } } });
  writeBackup(bare);
  writeText(root, 'projects/backup-note.md', 'backup note\n');
  const pushed = manual(root);
  assert.equal(pushed.exitCode, 0, pushed.output);
  assert.match(pushed.stdout, new RegExp(`^CHECKPOINT CREATED: ([0-9a-f]{40}) \\(Manual\\)\\nBACKUP PUSHED: \\1 to backup\\n$`, 'u'));
  assert.equal(git(bare, ['rev-parse', `refs/heads/${branch}`]).stdout.trim(), head(root));
  assert.equal(git(root, ['remote']).stdout.trim(), 'backup');
  const state = readJson(root, '.brain/runtime/state/backup-state.json');
  assert.deepEqual({ ...state.lastBackupPush, at: 'x', date: 'x' }, { at: 'x', date: 'x', ok: true, remote: 'backup', branch, commit: head(root) });
  assert.equal(manual(root).stdout, 'CHECKPOINT NO-OP: selected paths are clean.\nBACKUP PUSH SKIPPED: up-to-date\n');
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '--allow-empty', '-m', 'outside commit']);
  assert.match(manual(root).stdout, /BACKUP PUSHED/u);
  assert.equal(git(bare, ['rev-parse', `refs/heads/${branch}`]).stdout.trim(), head(root));
  const other = path.join(scratch, `other-${count}`);
  git(scratch, ['clone', '-q', bare, other]);
  git(other, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '--allow-empty', '-m', 'foreign history']);
  git(other, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
  const foreign = git(bare, ['rev-parse', `refs/heads/${branch}`]).stdout.trim();
  writeText(root, 'projects/backup-note.md', 'changed note\n');
  const rejected = manual(root);
  assert.equal(rejected.exitCode, 0, rejected.output);
  assert.match(rejected.stdout, /CHECKPOINT CREATED[\s\S]*BACKUP PUSH FAILED: push rejected by the remote \(not a fast-forward, or refused\)\. The checkpoint commit is kept; the next checkpoint retries the push\.\n$/u);
  assert.equal(git(bare, ['rev-parse', `refs/heads/${branch}`]).stdout.trim(), foreign);
  const failedState = readJson(root, '.brain/runtime/state/backup-state.json');
  assert.equal(failedState.lastBackupPush.ok, false);
  assert.match(failedState.lastBackupPush.reason, /rejected/u);
  writeBackup('https://example.invalid/other-secret-token.git');
  const wrongUrl = manual(root);
  assert.notEqual(wrongUrl.exitCode, 0);
  assert.match(wrongUrl.stderr, /differs from git\.backup\.url/u);
  assert.doesNotMatch(wrongUrl.output, /other-secret-token/u);
  writeBackup(bare, false);
  assert.equal(manual(root).stderr, 'Git remotes are forbidden: backup\n');
  writeBackup(bare);
  git(root, ['remote', 'add', 'origin', 'https://example.invalid/extra.git']);
  assert.match(manual(root).stderr, /other than the configured backup remote/u);
  assert.equal(git(root, ['remote']).stdout.trim().split(/\r?\n/u).join(','), 'backup,origin');
});

test('the workspace ownership block is synchronized before the boundary check', () => {
  const root = vault();
  const repository = path.join(root, 'workspace', 'NewRepo');
  mkdirSync(repository, { recursive: true });
  git(repository, ['init', '-q']);
  writeText(root, 'workspace/NewRepo/inside.txt', 'independent\n');
  const ignore = path.join(root, '.gitignore');
  writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('# firstbrain:workspace-independent:end', '/workspace/Gone/\n# firstbrain:workspace-independent:end'));
  const synced = manual(root);
  assert.equal(synced.exitCode, 0, synced.output);
  assert.match(readFileSync(ignore, 'utf8'), /# firstbrain:workspace-independent:start\r?\n\/workspace\/NewRepo\/\r?\n# firstbrain:workspace-independent:end/u);
  assert.equal(tracked(root, '--', 'workspace/NewRepo'), '');
  writeText(root, 'workspace/LostMarker/file.txt', 'no marker\n');
  writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('# firstbrain:workspace-independent:end', '/workspace/LostMarker/\n# firstbrain:workspace-independent:end'));
  const lost = manual(root);
  assert.notEqual(lost.exitCode, 0);
  assert.equal(lost.stderr, 'Workspace independent-child ignore entries are stale; expected: /workspace/NewRepo/\n');
});

test('the entry needs the installed runtime helper', () => {
  const root = vault();
  rmSync(path.join(root, '.brain', 'runtime', 'doctor', 'brain-common.mjs'));
  const result = manual(root);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /^Runtime helper is missing: .+brain-common\.mjs\n$/u);
  assert.equal(existsSync(path.join(root, '.brain', 'runtime', 'state', 'checkpoint-state.json')), false);
});

test('a dangling junction in workspace/ refuses the checkpoint', () => {
  const root = vault();
  const before = head(root);
  const junction = path.join(root, 'workspace', 'DeadJunction');
  assert.equal(createDanglingLink(junction, 'junction'), true);
  writeText(root, 'projects/note.md', 'note\n');
  const result = manual(root);
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `Reparse point in managed path: ${junction}\n`);
  assert.equal(head(root), before);
});

test('the checkpoint and its backup push never load runtime modules', () => {
  for (const damage of ['delete', 'corrupt']) {
    const root = vault();
    const validate = path.join(root, '.brain', 'runtime', 'lib', 'validate.mjs');
    const checkpoint = path.join(root, '.brain', 'runtime', 'git-checkpoint.mjs');
    if (damage === 'delete') { rmSync(validate); rmSync(checkpoint); }
    else { writeFileSync(validate, 'export const = ;\n'); writeFileSync(checkpoint, 'throw new Error("corrupt runtime module");\n'); }
    const bare = path.join(scratch, `runtime-backup-${count}.git`);
    git(scratch, ['init', '-q', '--bare', bare]);
    const config = readJson(root, '.brain/config.json');
    writeJson(root, '.brain/config.json', { ...config, git: { ...config.git, backup: { enabled: true, remote: 'backup', url: bare, pushAfterCheckpoint: true } } });
    const result = manual(root);
    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.stdout, /^CHECKPOINT CREATED: ([0-9a-f]{40}) \(Manual\)\nBACKUP PUSHED: \1 to backup\n$/u);
    const branch = git(root, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
    assert.equal(git(bare, ['rev-parse', `refs/heads/${branch}`]).stdout.trim(), head(root));
  }
});

test('a failed push is reported on the BACKUP line and never fails the checkpoint', () => {
  const root = vault();
  const config = readJson(root, '.brain/config.json');
  const missing = path.join(scratch, `missing-backup-${count}.git`);
  writeJson(root, '.brain/config.json', { ...config, git: { ...config.git, backup: { enabled: true, remote: 'backup', url: missing, pushAfterCheckpoint: true } } });
  writeText(root, 'projects/push-note.md', 'note\n');
  const result = manual(root);
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.stdout, /^CHECKPOINT CREATED: [0-9a-f]{40} \(Manual\)\nBACKUP PUSH FAILED: remote repository not found\. The checkpoint commit is kept; the next checkpoint retries the push\.\n$/u);
  assert.equal(readJson(root, '.brain/runtime/state/backup-state.json').lastBackupPush.ok, false);
});

test('the automatic allow-list ports the .NET "." (U+2028 in a generated path is a path, not unsafe)', () => {
  const root = vault();
  const odd = 'memory/odd\u2028name.md';
  const result = automatic(root, [odd]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, `Automatic generated path is missing and untracked: ${odd}\n`);
  const nested = automatic(root, ['people/a\u2028b/c.md']);
  assert.equal(nested.stderr, 'Unsafe automatic generated path: people/a\u2028b/c.md\n');
});
