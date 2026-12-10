#!/usr/bin/env node
// FirstBrain doctor (Node). Run from the vault root:
//   node .brain/managed/scripts/brain-doctor.mjs [--mode plan|verify|integrity] [--harness auto|kilo|claude-code]
// Flag names and values are case-insensitive (`claudecode` is accepted for `claude-code`). Read-only.
// Exits 0 when healthy (Plan always), 1 when unhealthy or on error. Loads the doctor core installed in
// the vault in the current directory.
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CHOICES = {
  mode: { values: { plan: 'Plan', verify: 'Verify', integrity: 'Integrity' }, display: 'plan, verify, or integrity' },
  harness: { values: { auto: 'Auto', kilo: 'Kilo', claudecode: 'ClaudeCode', 'claude-code': 'ClaudeCode' }, display: 'auto, kilo, or claude-code' },
};

export function parseDoctorArguments(argv) {
  const options = { mode: 'Verify', harness: 'Auto' };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const match = /^--([A-Za-z-]+)(?:=(.*))?$/su.exec(argument);
    const name = match ? match[1].toLowerCase() : '';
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

async function main() {
  assertNodeVersion();
  const options = parseDoctorArguments(process.argv.slice(2));
  const root = path.resolve(process.cwd());
  const doctorCore = path.join(root, '.brain', 'runtime', 'doctor', 'brain-doctor-core.mjs');
  let present = false;
  try { present = statSync(doctorCore).isFile(); } catch { present = false; }
  if (!present) throw new Error(`Doctor core is missing: ${doctorCore}`);
  const { invokeBrainDoctor } = await import(pathToFileURL(doctorCore).href);
  const result = await invokeBrainDoctor({ targetRoot: root, mode: options.mode, harness: options.harness });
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
