// Maintenance features: the optional `maintenance` configuration block, the warning-only doctor rows
// (rules size, instruction links, inbox age, unreadable notes, unsummarized sessions), the scheduled
// doctor with its one-shot session-start notice, and rule candidates in summaries.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import * as runtime from '../../release/payload/.brain/runtime/index.mjs';
import { sessionStartNotices } from '../../release/payload/.brain/runtime/automation.mjs';
import {
  getBrainInboxAgeReport,
  getBrainInstructionLinkReport,
  getBrainMaintenanceSettings,
  getBrainRulesSizeReport,
  getBrainUnreadableNotesReport,
  getBrainUnsummarizedSessionsReport,
  testBrainAcceptedConfiguration,
} from '../../release/payload/.brain/runtime/doctor/brain-common.mjs';
import { maintenanceRows } from '../../release/payload/.brain/runtime/doctor/brain-doctor-core.mjs';
import { scheduleDefinition } from '../../release/payload/.brain/managed/scripts/brain-doctor.mjs';
import { getPackageMaintenanceConfigFailures } from '../../scripts/lib/package-common.mjs';
import {
  copyVault,
  createInstalledVault,
  doctorRow,
  PAYLOAD,
  readJson,
  removeDirectory,
  runDoctor,
  tempDirectory,
  updateConfig,
  writeClaudeHealth,
  writeClaudeMock,
  writeJson,
  writeKiloMock,
  writePluginHealth,
  writeText,
} from './helpers/vault-fixture.mjs';

let scratch;
let base;
let env;
let counter = 0;

before(() => {
  scratch = tempDirectory('firstbrain-maintenance-tests-');
  base = createInstalledVault(path.join(scratch, 'base'));
  env = {
    FIRSTBRAIN_TEST_KILO_EXE: writeKiloMock(scratch),
    FIRSTBRAIN_TEST_CLAUDE_EXE: writeClaudeMock(scratch),
    CLAUDE_CONFIG_DIR: path.join(scratch, 'claude-config'),
  };
});

after(() => removeDirectory(scratch));

function vault() {
  counter += 1;
  return copyVault(base, path.join(scratch, `v${counter}`));
}

function plainDirectory(name) {
  counter += 1;
  const root = path.join(scratch, `${name}-${counter}`);
  mkdirSync(root, { recursive: true });
  return root;
}

const DAY = 86_400_000;

test('the optional maintenance block is accepted by runtime, doctor, and package validators alike', () => {
  const config = JSON.parse(readFileSync(path.join(PAYLOAD, '.brain', 'config.json'), 'utf8'));
  assert.deepEqual(runtime.maintenanceSettings(config), { rulesWarnBytes: 20_480, inboxMaxAgeDays: 30, catchUpSessionsPerRun: 3 });
  assert.deepEqual(getBrainMaintenanceSettings(config), { rulesWarnBytes: 20_480, inboxMaxAgeDays: 30, catchUpSessionsPerRun: 3 });
  for (const maintenance of [{}, { rulesWarnBytes: 30_000 }, { inboxMaxAgeDays: 7, catchUpSessionsPerRun: 10 }]) {
    const candidate = { ...config, maintenance };
    assert.doesNotThrow(() => runtime.assertAcceptedConfig(candidate));
    assert.deepEqual(testBrainAcceptedConfiguration(candidate), []);
    assert.deepEqual(getPackageMaintenanceConfigFailures(candidate), []);
  }
  assert.equal(runtime.maintenanceSettings({ ...config, maintenance: { catchUpSessionsPerRun: 10 } }).catchUpSessionsPerRun, 10);
  for (const maintenance of [{ rulesWarnBytes: 10 }, { inboxMaxAgeDays: 1.5 }, { catchUpSessionsPerRun: 51 }, { other: 1 }, [], 'x', null]) {
    const candidate = { ...config, maintenance };
    assert.throws(() => runtime.assertAcceptedConfig(candidate), /maintenance must be absent/u);
    assert.ok(testBrainAcceptedConfiguration(candidate).some((failure) => /^maintenance must be absent/u.test(failure)), JSON.stringify(maintenance));
    assert.deepEqual(getPackageMaintenanceConfigFailures(candidate), ['maintenance thresholds']);
    assert.deepEqual(getBrainMaintenanceSettings(candidate), { rulesWarnBytes: 20_480, inboxMaxAgeDays: 30, catchUpSessionsPerRun: 3 });
  }
  assert.deepEqual(getPackageMaintenanceConfigFailures(config), []);
});

test('rules size warns above the configured limit', () => {
  const root = plainDirectory('rules');
  assert.equal(getBrainRulesSizeReport(root, 1024).exists, false);
  writeText(root, 'memory/rules.md', 'x'.repeat(2000));
  assert.deepEqual(getBrainRulesSizeReport(root, 1024), { exists: true, bytes: 2000, limitBytes: 1024, over: true });
  assert.equal(getBrainRulesSizeReport(root, 4096).over, false);
});

test('instruction links: imports, wikilinks, Markdown links, and backticked vault paths; fences, comments, and examples are skipped', () => {
  const root = plainDirectory('links');
  writeText(root, 'AGENTS.md', '# Agents\nSee `memory/rules.md` and `knowledge/index.md`.\n');
  writeText(root, 'CLAUDE.md', '@AGENTS.md\n@memory/missing.md\n');
  writeText(root, 'projects/Real.md', '# Real\n');
  writeText(root, 'resources/pic.png', 'png');
  writeText(root, 'memory/daily/.gitkeep', '');
  writeText(root, 'memory/rules.md', [
    '# Rules',
    '- Paths `projects/Real.md`, `projects/Gone.md`, `secrets/<service>.md`, `~/.claude/x`, `memory/daily/`, `memory/missing-dir/`.',
    '- Prose span `GitHub token → secrets/github.md` is an example; a command `node .brain/runtime/gone.mjs plan|apply` is checked.',
    '- Links [[Real]] [[Missing note|alias]] [[Real#Heading]] ![[pic.png]] [x](../projects/Real.md) [y](https://example.com) [z](projects/Nope.md) [w](#anchor) [v](<projects/Real.md>)',
    `- Absolute \`${path.join(root, 'projects', 'Real.md')}\` and \`${path.join(root, 'projects', 'Absent.md')}\`; outside \`${path.join(scratch, 'elsewhere.md')}\`.`,
    '- State `.brain/runtime/state/x.json` is transient.',
    '```',
    '`projects/InFence.md` [[InFence]]',
    '```',
    '<!-- [[InComment]]',
    '`projects/InComment.md` -->',
    '',
  ].join('\n'));
  writeText(root, '.claude/skills/demo/SKILL.md', '---\nname: demo\n---\nUse [ref](ref.md), [ok](SKILL.md), and `resources/pic.png`.\n');
  const report = getBrainInstructionLinkReport(root);
  assert.equal(report.files, 4);
  assert.deepEqual(report.broken.map((item) => `${item.file} -> ${item.target}`).sort(), [
    '.claude/skills/demo/SKILL.md -> ref.md',
    'AGENTS.md -> knowledge/index.md',
    'CLAUDE.md -> @memory/missing.md',
    'memory/rules.md -> .brain/runtime/gone.mjs',
    'memory/rules.md -> [[Missing note]]',
    'memory/rules.md -> memory/missing-dir/',
    'memory/rules.md -> projects/Absent.md',
    'memory/rules.md -> projects/Gone.md',
    'memory/rules.md -> projects/Nope.md',
  ]);
});

test('the packaged instruction files have no broken in-vault links on a fresh vault', () => {
  const report = getBrainInstructionLinkReport(base);
  assert.deepEqual(report.broken, []);
  assert.ok(report.checked > 5);
});

test('inbox age comes from frontmatter or the file name, never the modification time', () => {
  const root = plainDirectory('inbox');
  const now = new Date(2026, 11, 12, 10, 0, 0).getTime();
  writeText(root, 'inbox/_index.md', '# Inbox\n');
  writeText(root, 'inbox/2026-10-01-old-capture.md', '# Old\n');
  writeText(root, 'inbox/fresh.md', '---\ncreated: 2026-12-01\n---\n# Fresh\n');
  writeText(root, 'inbox/dated-by-frontmatter.md', '---\ntitle: x\ndate: "2026-11-01"\n---\n# Old by date\n');
  writeText(root, 'inbox/nested/2026-11-11-edge.md', '# Exactly 31 days\n');
  writeText(root, 'inbox/undated.md', '# Undated\n');
  // A recent modification time does not make an old capture new.
  const touched = path.join(root, 'inbox', '2026-10-01-old-capture.md');
  utimesSync(touched, new Date(now), new Date(now));
  const report = getBrainInboxAgeReport(root, 30, now);
  assert.equal(report.notes, 5);
  assert.equal(report.undated, 1);
  assert.deepEqual(report.old.map((item) => [item.path, item.ageDays]), [
    ['inbox/2026-10-01-old-capture.md', 72],
    ['inbox/dated-by-frontmatter.md', 41],
    ['inbox/nested/2026-11-11-edge.md', 31],
  ]);
});

test('unreadable notes: invalid UTF-8, NUL, conflict markers, broken frontmatter, and sync-conflict copies', () => {
  const root = plainDirectory('notes');
  writeText(root, 'projects/Good.md', '---\ntitle: Good\ntags: [a, b]\nlist:\n  - one\n# comment\n---\n# Good\n=======\n');
  writeFileSync(path.join(root, 'projects', 'Binary.md'), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
  writeText(root, 'projects/Nul.md', '# Nul\u0000\n');
  writeText(root, 'areas/Conflict.md', '# A\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> branch\n');
  writeText(root, 'resources/Unclosed.md', '---\ntitle: open\n# Body\n');
  writeText(root, 'resources/Malformed.md', '---\ntitle: ok\nthis is not yaml\n---\n# Body\n');
  writeText(root, 'journal/Note.sync-conflict-20261201-101010-ABCDEF1.md', '# Copy\n');
  writeText(root, 'journal/Plan (conflicted copy 2026-12-01).md', '# Copy\n');
  writeText(root, 'README.md', '# Root note\n');
  writeText(root, 'workspace/repo/Broken.md', '<<<<<<< x\n>>>>>>> y\n');
  const report = getBrainUnreadableNotesReport(root);
  assert.deepEqual(report.problems.map((item) => `${item.path}: ${item.reason}`).sort(), [
    'areas/Conflict.md: merge conflict markers',
    'journal/Note.sync-conflict-20261201-101010-ABCDEF1.md: sync-conflict copy',
    'journal/Plan (conflicted copy 2026-12-01).md: sync-conflict copy',
    'projects/Binary.md: invalid UTF-8',
    'projects/Nul.md: NUL byte',
    'resources/Malformed.md: malformed frontmatter line 3',
    'resources/Unclosed.md: unclosed frontmatter',
  ]);
  assert.equal(report.notes, 7);
});

test('unsummarized sessions: logs without a cursor or catch-up record, with days left before cleanup', () => {
  const root = plainDirectory('sessions');
  const home = plainDirectory('home');
  const now = Date.now();
  const folder = path.join(home, '.claude', 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/gu, '-'));
  const log = (id, ageDays, body = '{"type":"user"}\n') => {
    const file = path.join(folder, `${id}.jsonl`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, body);
    const time = new Date(now - ageDays * DAY);
    utimesSync(file, time, time);
    return file;
  };
  assert.equal(getBrainUnsummarizedSessionsReport(root, { env: {}, home, now }).exists, false);
  const done = log('session-done-0001', 3);
  log('session-cursor-0002', 4);
  log('session-orphan-0003', 27.5);
  log('session-orphan-0004', 10);
  log('session-expired-0005', 31);
  log('session-active-0006', 0.01);
  mkdirSync(path.join(folder, 'session-done-0001', 'subagents'), { recursive: true });
  writeFileSync(path.join(folder, 'session-done-0001', 'subagents', 'agent-x.jsonl'), '{}\n');
  const { mtimeMs, size } = statSync(done);
  writeJson(root, '.brain/runtime/state/claude-sessions.json', { schemaVersion: 1, sessions: { 'session-done-0001': { size, mtimeMs, complete: true } } });
  const key = createHash('sha256').update('claude-session:session-cursor-0002', 'utf8').digest('hex');
  writeJson(root, '.brain/runtime/state/plugin-cursors.json', { schemaVersion: 2, sessions: { [key]: { characterOffset: 1 } } });
  const report = getBrainUnsummarizedSessionsReport(root, { env: {}, home, now });
  assert.equal(report.total, 5);
  assert.equal(report.active, 1);
  assert.equal(report.partial, 1);
  assert.deepEqual(report.uncovered.map((item) => [item.sessionId, item.daysLeft]), [['session-orphan-0003', 3], ['session-orphan-0004', 20]]);
  // cleanupPeriodDays from the Claude Code user settings moves the window.
  writeJson(home, '.claude/settings.json', { cleanupPeriodDays: 60 });
  const longer = getBrainUnsummarizedSessionsReport(root, { env: {}, home, now });
  assert.deepEqual(longer.uncovered.map((item) => [item.sessionId, item.daysLeft]), [['session-expired-0005', 29], ['session-orphan-0003', 33], ['session-orphan-0004', 50]]);
  // CLAUDE_CONFIG_DIR replaces ~/.claude.
  assert.equal(getBrainUnsummarizedSessionsReport(root, { env: { CLAUDE_CONFIG_DIR: path.join(home, 'none') }, home, now }).exists, false);
});

test('maintenance rows are warnings only and name the next action', () => {
  const root = plainDirectory('rows');
  writeText(root, 'memory/rules.md', 'r'.repeat(30_000));
  writeText(root, 'inbox/2020-01-01-ancient.md', '# Old\n');
  writeText(root, 'projects/Conflict.md', '<<<<<<< a\n>>>>>>> b\n');
  writeText(root, 'AGENTS.md', 'See `projects/Missing.md`.\n');
  const rows = maintenanceRows(root, { maintenance: { rulesWarnBytes: 20_480 } }, { claudeCodeEnabled: false }, { now: Date.now() });
  const byCheck = Object.fromEntries(rows.map((item) => [item.check, item]));
  assert.deepEqual(Object.keys(byCheck), ['Rules file size', 'Instruction links', 'Inbox note age', 'Unreadable notes', 'Unsummarized sessions', 'Scheduled doctor']);
  assert.equal(byCheck['Rules file size'].status, 'WARN');
  assert.match(byCheck['Rules file size'].detail, /30,000 bytes \(29\.3 KB\), above the 20 KB limit .*one-line pointer/u);
  assert.equal(byCheck['Instruction links'].status, 'WARN');
  assert.match(byCheck['Instruction links'].detail, /AGENTS\.md -> projects\/Missing\.md/u);
  assert.equal(byCheck['Inbox note age'].status, 'WARN');
  assert.equal(byCheck['Unreadable notes'].status, 'WARN');
  assert.match(byCheck['Unreadable notes'].detail, /projects\/Conflict\.md \(merge conflict markers\)/u);
  assert.equal(byCheck['Unsummarized sessions'].status, 'PASS');
  assert.equal(byCheck['Scheduled doctor'].status, 'PASS');
  assert.ok(rows.every((item) => item.status !== 'FAIL'));
});

test('the doctor shows maintenance warnings without failing the verdict', () => {
  const root = vault();
  writePluginHealth(root);
  writeText(root, 'memory/rules.md', `# Rules\n${'- rule\n'.repeat(4000)}`);
  writeText(root, 'inbox/2020-01-01-ancient.md', '# Old\n');
  const result = runDoctor(root, ['--mode', 'verify'], env);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(doctorRow(result.stdout, 'Rules file size').status, 'WARN');
  assert.equal(doctorRow(result.stdout, 'Inbox note age').status, 'WARN');
  assert.match(result.stdout, /VERDICT: HEALTHY\n$/u);
});

function noticeContext(root, clock = () => new Date()) {
  return { root, runtime, config: readJson(root, '.brain/config.json'), clock };
}

test('the scheduled doctor records its result and a one-shot notice that one session start claims', async () => {
  const root = vault();
  const statePath = (name) => path.join(root, '.brain', 'runtime', 'state', name);
  // No Claude adapter health record yet: `Claude adapter health` warns, so there is a problem.
  const first = runDoctor(root, ['--mode', 'scheduled'], env);
  assert.equal(first.exitCode, 0, first.output);
  assert.match(first.stdout, /^SCHEDULED DOCTOR: \d+ PROBLEM ROW\(S\) verdict=HEALTHY notice=problem\n$/u);
  const state = JSON.parse(readFileSync(statePath('doctor-scheduled.json'), 'utf8'));
  assert.equal(state.schemaVersion, 1);
  assert.ok(state.lastRun.problems.some((item) => item.check === 'Claude adapter health' && item.status === 'WARN'));
  assert.ok(!state.lastRun.problems.some((item) => item.check === 'Working tree status'));
  assert.ok(!JSON.stringify(state).includes('Detail'));
  const notice = JSON.parse(readFileSync(statePath('doctor-notice.json'), 'utf8'));
  assert.equal(notice.kind, 'problem');
  assert.match(notice.text, /Claude adapter health WARN.*Run \/brain-doctor for details\.$/u);

  // Read without claiming, then claim: only the first claim gets it.
  const peek = await sessionStartNotices(noticeContext(root), { claim: false });
  assert.match(peek.context, /^## Brain notices\nScheduled doctor: /u);
  assert.ok(existsSync(statePath('doctor-notice.json')));
  const [one, two] = await Promise.all([sessionStartNotices(noticeContext(root)), sessionStartNotices(noticeContext(root))]);
  const shownCount = [one, two].filter((item) => item.message.startsWith('FirstBrain scheduled doctor: ')).length;
  assert.equal(shownCount, 1);
  assert.ok(!existsSync(statePath('doctor-notice.json')));
  const shown = JSON.parse(readFileSync(statePath('doctor-notice-shown.json'), 'utf8'));
  assert.equal(shown.kind, 'problem');
  assert.equal(shown.fingerprint, notice.fingerprint);

  // The same problems within a week: no new notice.
  const second = runDoctor(root, ['--mode', 'scheduled'], env);
  assert.match(second.stdout, /notice=none\n$/u);
  assert.ok(!existsSync(statePath('doctor-notice.json')));
  // A week later the lasting problem is repeated.
  writeJson(root, '.brain/runtime/state/doctor-notice-shown.json', { ...shown, at: new Date(Date.now() - 8 * DAY).toISOString() });
  assert.match(runDoctor(root, ['--mode', 'scheduled'], env).stdout, /notice=problem\n$/u);
  await sessionStartNotices(noticeContext(root));

  // Fixed: a recovery notice, shown once, then nothing.
  writeClaudeHealth(root);
  writePluginHealth(root);
  const fixed = runDoctor(root, ['--mode', 'scheduled'], env);
  assert.match(fixed.stdout, /^SCHEDULED DOCTOR: NO PROBLEMS verdict=HEALTHY notice=recovery\n$/u, readFileSync(statePath('doctor-scheduled.json'), 'utf8'));
  const recovery = await sessionStartNotices(noticeContext(root));
  assert.match(recovery.message, /problems reported earlier are fixed/u);
  assert.match(runDoctor(root, ['--mode', 'scheduled'], env).stdout, /notice=none\n$/u);
  assert.equal((await sessionStartNotices(noticeContext(root))).context, '');

  // The doctor reports the recorded run.
  const verify = runDoctor(root, ['--mode', 'verify', '--harness', 'claude-code'], env);
  assert.match(doctorRow(verify.stdout, 'Scheduled doctor').detail, /^The last scheduled doctor run was at \d{4}-\d{2}-\d{2} \d{2}:\d{2} with 0 problem row\(s\)\.$/u);
});

test('a pending problem notice is withdrawn when the problem is fixed before anyone saw it', () => {
  const root = vault();
  assert.match(runDoctor(root, ['--mode', 'scheduled'], env).stdout, /notice=problem\n$/u);
  writeClaudeHealth(root);
  writePluginHealth(root);
  assert.match(runDoctor(root, ['--mode', 'scheduled'], env).stdout, /notice=none\n$/u);
  assert.ok(!existsSync(path.join(root, '.brain', 'runtime', 'state', 'doctor-notice.json')));
});

test('stale or malformed doctor notices are consumed without being shown', async () => {
  const root = vault();
  const file = path.join(root, '.brain', 'runtime', 'state', 'doctor-notice.json');
  writeJson(root, '.brain/runtime/state/doctor-notice.json', { schemaVersion: 1, kind: 'problem', text: 'old', fingerprint: 'a'.repeat(64), createdAt: new Date(Date.now() - 20 * DAY).toISOString() });
  assert.equal((await sessionStartNotices(noticeContext(root))).context, '');
  assert.ok(!existsSync(file));
  writeText(root, '.brain/runtime/state/doctor-notice.json', '{not json');
  assert.equal((await sessionStartNotices(noticeContext(root))).context, '');
  assert.ok(!existsSync(file));
});

test('schedule registration: a hidden per-user Windows task, launchd and cron instructions, and argument checks', () => {
  const root = path.join(scratch, 'Vault With Space');
  const windows = scheduleDefinition({ root, time: '07:30', platform: 'win32', nodePath: 'C:\\Program Files\\nodejs\\node.exe', scriptPath: `${root}\\.brain\\managed\\scripts\\brain-doctor.mjs` });
  assert.match(windows.taskName, /^\\FirstBrain\\FirstBrain doctor [a-f0-9]{8}$/u);
  assert.match(windows.register, /New-ScheduledTaskAction -Execute 'conhost\.exe' -Argument '--headless "C:\\Program Files\\nodejs\\node\.exe" ".+brain-doctor\.mjs" --mode scheduled' -WorkingDirectory '.+Vault With Space'/u);
  assert.match(windows.register, /New-ScheduledTaskTrigger -Daily -At '07:30'/u);
  assert.match(windows.register, /-StartWhenAvailable/u);
  assert.doesNotMatch(windows.register, /-RunLevel|Highest|-Password|S4U/u);
  assert.match(windows.unregister, /Unregister-ScheduledTask -TaskName 'FirstBrain doctor [a-f0-9]{8}' -TaskPath '\\FirstBrain\\' -Confirm:\$false/u);
  const quoted = scheduleDefinition({ root: "C:\\User's Vault", platform: 'win32', nodePath: 'node.exe' });
  assert.match(quoted.register, /-WorkingDirectory 'C:\\User''s Vault'/u);
  const mac = scheduleDefinition({ root: '/Users/x/Brain', platform: 'darwin', nodePath: '/usr/local/bin/node', time: '09:05' });
  assert.match(mac.instructions.join('\n'), /<key>Hour<\/key><integer>9<\/integer><key>Minute<\/key><integer>5<\/integer>/u);
  const linux = scheduleDefinition({ root: '/home/x/Brain', platform: 'linux', nodePath: '/usr/bin/node' });
  assert.match(linux.instructions[1], /^0 9 \* \* \* cd '\/home\/x\/Brain' && '\/usr\/bin\/node' '\/home\/x\/Brain\/\.brain\/managed\/scripts\/brain-doctor\.mjs' --mode scheduled/u);
  assert.equal(linux.cronLine, linux.instructions[1]);
  assert.match(mac.plist, /<key>Label<\/key><string>dev\.firstbrain\.doctor\.[a-f0-9]{8}<\/string>/u);

  const target = vault();
  const dry = runDoctor(target, ['--mode', 'register-schedule', '--time', '06:15', '--dry-run'], env);
  assert.equal(dry.exitCode, 0, dry.output);
  // A dry run prints what would be registered on every platform (Task Scheduler, launchd, crontab).
  assert.match(dry.stdout, /\nSCHEDULE: DRY RUN task=(?:\\FirstBrain\\FirstBrain doctor |dev\.firstbrain\.doctor\.|firstbrain-doctor-)[a-f0-9]{8} daily=06:15\n$/u);
  const badTime = runDoctor(target, ['--mode', 'register-schedule', '--time', '25:00'], env);
  assert.equal(badTime.exitCode, 1);
  assert.equal(badTime.stderr, "Invalid --time value '25:00'; expected HH:MM (24-hour).\n");
});

// --- Rule candidates ---

function summary(overrides = {}) {
  return {
    eventId: 'claude:aaaa:bbbb',
    sourceDigest: 'c'.repeat(64),
    date: '2026-12-12',
    title: 'Rule candidate fixture',
    summary: 'The user corrected how answers are written.',
    facts: [],
    decisions: [],
    projects: [],
    people: [],
    threadUpdates: [],
    tags: [],
    ...overrides,
  };
}

test('rule candidates are optional, bounded, one line, and written to the daily entry only when present', () => {
  const without = runtime.validateSummary(summary());
  assert.equal(Object.hasOwn(without, 'ruleCandidates'), false);
  const withCandidates = runtime.validateSummary(summary({ ruleCandidates: ['  Answer in short bullets.  ', '', 'Never use tables.'] }));
  assert.deepEqual(withCandidates.ruleCandidates, ['Answer in short bullets.', 'Never use tables.']);
  assert.throws(() => runtime.validateSummary(summary({ ruleCandidates: ['a', 'b', 'c', 'd', 'e', 'f'] })), /ruleCandidates must be an array with at most 5 entries/u);
  assert.throws(() => runtime.validateSummary(summary({ ruleCandidates: ['x'.repeat(301)] })), /ruleCandidates\[0\]/u);
  assert.throws(() => runtime.validateSummary(summary({ ruleCandidates: ['two\nlines'] })), /must be one line/u);
  assert.throws(() => runtime.validateSummary(summary({ ruleCandidates: 'text' })), /ruleCandidates must be an array/u);
  const fitted = runtime.fitSummaryToLimits(summary({ ruleCandidates: ['y'.repeat(400), 'two\nlines', 'c', 'd', 'e', 'f'] }));
  assert.equal(fitted.ruleCandidates.length, 5);
  assert.ok(fitted.ruleCandidates[0].length <= 300);
  assert.equal(fitted.ruleCandidates[1], 'two lines');
  assert.doesNotThrow(() => runtime.validateSummary(fitted));

  const plain = runtime.serializedValidatedSummaryEntryCharacters(summary());
  const empty = runtime.serializedValidatedSummaryEntryCharacters(summary({ ruleCandidates: [] }));
  assert.equal(empty, plain, 'an empty list writes the exact earlier entry bytes');
});

async function minimalVault(name) {
  const root = plainDirectory(name);
  writeText(root, 'memory/rules.md', '# Durable Rules\n');
  writeText(root, 'memory/threads.md', '# Active Threads\n');
  writeText(root, 'memory/recent-sessions.md', '# Recent Sessions\n');
  mkdirSync(path.join(root, 'memory', 'daily'), { recursive: true });
  mkdirSync(path.join(root, '.brain', 'runtime', 'state'), { recursive: true });
  writeText(root, '.brain/config.json', readFileSync(path.join(PAYLOAD, '.brain', 'config.json'), 'utf8'));
  return root;
}

test('rule candidates: persisted in the daily entry, indexed, shown once at session start, and suppressed once rules.md changes', async () => {
  const root = await minimalVault('candidates');
  const now = new Date();
  const date = runtime.localDate(now);
  const first = runtime.validateSummary(summary({ eventId: 'claude:s1:e1', date, ruleCandidates: ['Answer in short bullets.', 'Never use tables in chat.'] }));
  const second = runtime.validateSummary(summary({ eventId: 'claude:s2:e2', sourceDigest: 'd'.repeat(64), date, title: 'Second', ruleCandidates: ['Report progress as done/total.'] }));
  const plainEntry = runtime.validateSummary(summary({ eventId: 'claude:s3:e3', sourceDigest: 'e'.repeat(64), date, title: 'No candidates' }));
  await runtime.persistValidatedSummaryBatch(root, [first, second, plainEntry], { recordedAt: now.toISOString() });
  const daily = readFileSync(path.join(root, 'memory', 'daily', `${date}.md`), 'utf8');
  assert.match(daily, /### People\n\n- None recorded\n\n### Rule candidates\n\n- Answer in short bullets\.\n- Never use tables in chat\.\n\n### Thread updates/u);
  assert.equal((daily.match(/### Rule candidates/gu) ?? []).length, 2);
  const entries = runtime.parseValidatedSummaryDocument(daily);
  assert.deepEqual(entries.map((entry) => runtime.summaryEntryRuleCandidates(entry.body)), [['Answer in short bullets.', 'Never use tables in chat.'], ['Report progress as done/total.'], []]);
  // The outline still finds the thread updates and counts after the new section.
  assert.equal(runtime.summaryEntryOutline(entries[0].body).title, 'Rule candidate fixture');

  const ctx = noticeContext(root, () => now);
  assert.equal(await runtime.recordRuleCandidates(ctx, [first, second, plainEntry]), 2);
  assert.equal(await runtime.recordRuleCandidates(ctx, [first]), 0, 'recording is idempotent per event');
  const index = JSON.parse(readFileSync(path.join(root, '.brain', 'runtime', 'state', 'rule-candidates.json'), 'utf8'));
  assert.deepEqual(index.candidates.map((item) => item.eventId), ['claude:s1:e1', 'claude:s2:e2']);
  assert.ok(!JSON.stringify(index).includes('bullets'), 'the state index holds no candidate text');

  const peek = await sessionStartNotices(ctx, { claim: false });
  assert.match(peek.context, /^## Brain notices\nPossible unsaved correction\(s\) from recent sessions: /u);
  for (const text of ['Answer in short bullets.', 'Never use tables in chat.', 'Report progress as done/total.']) assert.ok(peek.context.includes(`"${text}" (${date})`), text);
  assert.match(peek.context, /ask the user whether to save it, and never save one without approval\.$/u);
  const claimed = await sessionStartNotices(ctx);
  assert.equal(claimed.context, peek.context);
  assert.equal(claimed.message, '', 'rule candidates are for the agent, not a user system message');
  assert.equal((await sessionStartNotices(ctx)).context, '', 'shown once');

  // A newer candidate recorded while rules.md has one content disappears once rules.md changes.
  const third = runtime.validateSummary(summary({ eventId: 'claude:s4:e4', sourceDigest: 'f'.repeat(64), date, title: 'Third', ruleCandidates: ['Use metric units.'] }));
  await runtime.persistValidatedSummaryBatch(root, [third], { recordedAt: now.toISOString() });
  await runtime.recordRuleCandidates(ctx, [third]);
  assert.match((await sessionStartNotices(ctx, { claim: false })).context, /Use metric units/u);
  writeText(root, 'memory/rules.md', '# Durable Rules\n\n- Use metric units.\n');
  assert.equal((await sessionStartNotices(ctx)).context, '');
});

test('the rule candidate line stays bounded and leaves the rest for a later session start', async () => {
  const root = await minimalVault('bounded');
  const now = new Date();
  const date = runtime.localDate(now);
  const summaries = [];
  for (let index = 0; index < 6; index += 1) {
    summaries.push(runtime.validateSummary(summary({
      eventId: `claude:s${index}:e${index}`, sourceDigest: String(index).repeat(64).slice(0, 64), date, title: `Entry ${index}`,
      ruleCandidates: [`Rule ${index} ${'z'.repeat(250)}`],
    })));
  }
  await runtime.persistValidatedSummaryBatch(root, summaries, { recordedAt: now.toISOString() });
  const ctx = noticeContext(root, () => now);
  await runtime.recordRuleCandidates(ctx, summaries);
  const first = await sessionStartNotices(ctx);
  const line = first.context.split('\n')[1];
  assert.ok(line.length <= 720, `line length ${line.length}`);
  assert.ok(line.includes('…'));
  const second = await sessionStartNotices(ctx);
  assert.ok(second.context.includes('Possible unsaved correction'), 'the rest is shown at the next start');
});

test('the packaged summarizer prompt and Claude output schema ask for rule candidates', async () => {
  assert.match(runtime.SUMMARY_SYSTEM, /ruleCandidates lists at most 5 lasting working rules/u);
  assert.match(runtime.SUMMARY_SYSTEM, /"ruleCandidates":\["\.\.\."\]/u);
  const { SUMMARY_OUTPUT_SCHEMA } = await import('../../release/payload/.brain/runtime/claude/adapter.mjs');
  assert.ok(SUMMARY_OUTPUT_SCHEMA.required.includes('ruleCandidates'));
  const modelOutput = { kind: 'summary', title: 't', summary: 's', facts: [], decisions: [], projects: [], people: [], threadUpdates: [], tags: [] };
  const result = runtime.summaryResult({ ...modelOutput, ruleCandidates: ['Keep answers short.'] },
    { eventId: 'claude:x:y', sourceDigest: 'a'.repeat(64), date: '2026-12-12' }, runtime, 48_000);
  assert.deepEqual(result.summary.ruleCandidates, ['Keep answers short.']);
  const older = runtime.summaryResult(modelOutput, { eventId: 'claude:x:z', sourceDigest: 'b'.repeat(64), date: '2026-12-12' }, runtime, 48_000);
  assert.equal(Object.hasOwn(older.summary, 'ruleCandidates'), false);
  assert.throws(() => runtime.summaryResult({ ...modelOutput, extra: [] }, { eventId: 'claude:x:w', sourceDigest: 'c'.repeat(64), date: '2026-12-12' }, runtime, 48_000), /SCHEMA_FAILURE/u);
});
