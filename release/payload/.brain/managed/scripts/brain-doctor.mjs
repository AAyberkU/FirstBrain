#!/usr/bin/env node
// FirstBrain doctor (Node). Run from the vault root:
//   node .brain/managed/scripts/brain-doctor.mjs [--mode plan|verify|integrity] [--harness auto|kilo|claude-code]
//   node .brain/managed/scripts/brain-doctor.mjs --mode scheduled
//   node .brain/managed/scripts/brain-doctor.mjs --mode register-schedule|unregister-schedule [--time HH:MM] [--dry-run]
// Flag names and values are case-insensitive (`claudecode` is accepted for `claude-code`). Plan, Verify,
// and Integrity are read-only and exit 0 when healthy (Plan always), 1 when unhealthy or on error.
// Scheduled runs Verify for the OS scheduler, writes only its own runtime state files (the last result
// and a one-shot session-start notice), prints one line, and exits 0 unless it could not run.
// Register-schedule creates (Windows) or prints (macOS, Linux) a daily scheduled task for it;
// unregister-schedule removes the Windows task; --dry-run prints what would be registered. Loads the
// doctor core installed in the vault in the current directory.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CHOICES = {
  mode: {
    values: {
      plan: 'Plan', verify: 'Verify', integrity: 'Integrity', scheduled: 'Scheduled',
      'register-schedule': 'RegisterSchedule', 'unregister-schedule': 'UnregisterSchedule',
    },
    display: 'plan, verify, integrity, scheduled, register-schedule, or unregister-schedule',
  },
  harness: { values: { auto: 'Auto', kilo: 'Kilo', claudecode: 'ClaudeCode', 'claude-code': 'ClaudeCode' }, display: 'auto, kilo, or claude-code' },
};
const DEFAULT_SCHEDULE_TIME = '09:00';

export function parseDoctorArguments(argv) {
  const options = { mode: 'Verify', harness: 'Auto' };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
    if (match && name === 'dry-run' && match[2] === undefined) { options.dryRun = true; continue; }
    if (match && name === 'time') {
      let time = match[2];
      if (time === undefined) {
        index += 1;
        if (index >= argv.length) throw new Error('Missing a value for --time.');
        time = argv[index];
      }
      if (!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(String(time))) throw new Error(`Invalid --time value '${time}'; expected HH:MM (24-hour).`);
      options.time = String(time);
      continue;
    }
    if (!match || !Object.hasOwn(CHOICES, name)) throw new Error(`Unknown argument: ${argument}`);
    let value = match[2];
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing a value for --${name}.`);
      value = argv[index];
    }
    const normalized = CHOICES[name].values[String(value).toLowerCase()];
    if (!normalized) {
      throw new Error(`Invalid --${name} value '${value}'; expected ${CHOICES[name].display}.`);
    }
    options[name] = normalized;
  }
  return options;
}

function assertNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 20 || (major === 20 && minor < 11)) throw new Error('Node.js 20.11 or later is required.');
}

function powerShellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function windowsArgument(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

// The daily task that runs `--mode scheduled` for the vault at `root`. Windows: a per-user Task
// Scheduler task (runs while the user is signed in, no password stored, no elevation) whose action
// starts node through `conhost.exe --headless`, so no console window opens; a missed run starts when
// the computer is next available. macOS and Linux: a launchd agent or a cron line to install by hand.
export function scheduleDefinition({ root, time = DEFAULT_SCHEDULE_TIME, platform = process.platform, nodePath = process.execPath, scriptPath }) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const script = scriptPath ?? paths.join(root, '.brain', 'managed', 'scripts', 'brain-doctor.mjs');
  const id = createHash('sha256').update(paths.resolve(root).toLowerCase(), 'utf8').digest('hex').slice(0, 8);
  const taskName = `FirstBrain doctor ${id}`;
  const [hour, minute] = time.split(':').map(Number);
  if (platform === 'win32') {
    const argument = `--headless ${windowsArgument(nodePath)} ${windowsArgument(script)} --mode scheduled`;
    const register = [
      "$ErrorActionPreference = 'Stop'",
      `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${powerShellQuote(argument)} -WorkingDirectory ${powerShellQuote(root)}`,
      `$trigger = New-ScheduledTaskTrigger -Daily -At ${powerShellQuote(time)}`,
      '$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew',
      `Register-ScheduledTask -TaskName ${powerShellQuote(taskName)} -TaskPath '\\FirstBrain\\' -Action $action -Trigger $trigger -Settings $settings -Description ${powerShellQuote(`FirstBrain scheduled doctor (read-only) for ${root}`)} -Force | Out-Null`,
    ].join('\n');
    const unregister = [
      "$ErrorActionPreference = 'Stop'",
      `Unregister-ScheduledTask -TaskName ${powerShellQuote(taskName)} -TaskPath '\\FirstBrain\\' -Confirm:$false`,
    ].join('\n');
    return { platform, taskName: `\\FirstBrain\\${taskName}`, time, register, unregister };
  }
  const command = `cd ${shellQuote(root)} && ${shellQuote(nodePath)} ${shellQuote(script)} --mode scheduled >/dev/null 2>&1`;
  if (platform === 'darwin') {
    const label = `dev.firstbrain.doctor.${id}`;
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `  <key>Label</key><string>${label}</string>`,
      `  <key>ProgramArguments</key><array><string>${nodePath}</string><string>${script}</string><string>--mode</string><string>scheduled</string></array>`,
      `  <key>WorkingDirectory</key><string>${root}</string>`,
      `  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>`,
      '</dict></plist>',
    ].join('\n');
    return {
      platform, taskName: label, time,
      instructions: [`Save this as ~/Library/LaunchAgents/${label}.plist, then run: launchctl load ~/Library/LaunchAgents/${label}.plist`, plist,
        `Remove it with: launchctl unload ~/Library/LaunchAgents/${label}.plist && rm ~/Library/LaunchAgents/${label}.plist`],
    };
  }
  return {
    platform, taskName: `firstbrain-doctor-${id}`, time,
    instructions: ['Add this line with crontab -e (cron runs it daily; a missed run is skipped):', `${minute} ${hour} * * * ${command}`,
      'Or use a systemd user timer with OnCalendar=*-*-* ' + `${time}:00 and Persistent=true that runs the same command.`],
  };
}

async function loadCore(root) {
  const doctorCore = path.join(root, '.brain', 'runtime', 'doctor', 'brain-doctor-core.mjs');
  let present = false;
  try { present = statSync(doctorCore).isFile(); } catch { present = false; }
  if (!present) throw new Error(`Doctor core is missing: ${doctorCore}`);
  return import(pathToFileURL(doctorCore).href);
}

function runPowerShell(script) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    const reason = String(result.stderr || result.error?.message || '').split(/\r?\n/u).find((line) => line.trim()) ?? `exit ${result.status}`;
    throw new Error(`PowerShell failed: ${reason.trim()}`);
  }
}

async function scheduleCommand(root, options, write) {
  const definition = scheduleDefinition({ root, time: options.time ?? DEFAULT_SCHEDULE_TIME });
  const unregister = options.mode === 'UnregisterSchedule';
  if (definition.platform !== 'win32') {
    if (unregister) write(`Remove the ${definition.taskName} job you installed (see --mode register-schedule).`);
    else for (const line of definition.instructions) write(line);
    write('SCHEDULE: NOT INSTALLED (install it by hand as shown)');
    return 0;
  }
  if (options.dryRun) {
    write(unregister ? definition.unregister : definition.register);
    write(`SCHEDULE: DRY RUN task=${definition.taskName}${unregister ? '' : ` daily=${definition.time}`}`);
    return 0;
  }
  runPowerShell(unregister ? definition.unregister : definition.register);
  write(unregister ? `SCHEDULE: REMOVED task=${definition.taskName}` : `SCHEDULE: REGISTERED task=${definition.taskName} daily=${definition.time}`);
  return 0;
}

async function main() {
  assertNodeVersion();
  const options = parseDoctorArguments(process.argv.slice(2));
  const root = path.resolve(process.cwd());
  const write = (line) => process.stdout.write(`${line}\n`);
  if (options.mode === 'RegisterSchedule' || options.mode === 'UnregisterSchedule') {
    await loadCore(root);
    return scheduleCommand(root, options, write);
  }
  const core = await loadCore(root);
  if (options.mode === 'Scheduled') {
    const result = await core.runScheduledDoctor({ targetRoot: root });
    write(`SCHEDULED DOCTOR: ${result.problems.length === 0 ? 'NO PROBLEMS' : `${result.problems.length} PROBLEM ROW(S)`} verdict=${result.healthy ? 'HEALTHY' : 'FAILED'} notice=${result.notice}`);
    return 0;
  }
  const result = await core.invokeBrainDoctor({ targetRoot: root, mode: options.mode, harness: options.harness });
  return result.healthy ? 0 : 1;
}

// True when Node was asked to run this file. Real paths are compared because Node loads the main module
// from its real path (a junction or link on the way would otherwise skip main and exit 0), and only
// import.meta.url is used: import.meta.filename needs Node.js 20.11, and the version gate must be reachable.
function isEntryScript() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync.native(path.resolve(process.argv[1]));
    const self = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
