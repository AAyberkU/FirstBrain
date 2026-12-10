#!/usr/bin/env node
// Claude Code entry point for FirstBrain.
//   hook     Claude Code hook handler (SessionStart, Stop, PreCompact, SessionEnd); reads hook JSON
//            from stdin, never blocks the session, and always exits 0.
//   worker   Detached background summary/compile job started by `hook`.
//   compile  `/brain-compile`: forced compilation without a checkpoint; prints one result line.
//   verify   Read-only doctor self-check; prints one CLAUDE ADAPTER line.
import {
  compileCommand,
  decodeWorkerJob,
  failureLine,
  handleHook,
  runWorker,
  vaultRootFromModule,
  verify,
} from './adapter.mjs';

const STDIN_LIMIT = 1024 * 1024;

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > STDIN_LIMIT) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const root = vaultRootFromModule();
  const [command, argument] = process.argv.slice(2);
  switch (command) {
    case 'hook': {
      let input;
      try {
        input = JSON.parse(await readStdin());
      } catch {
        return 0;
      }
      const output = await handleHook(root, input);
      if (output) process.stdout.write(`${output}\n`);
      return 0;
    }
    case 'worker':
      await runWorker(root, decodeWorkerJob(argument));
      return 0;
    case 'compile':
      process.stdout.write(`${await compileCommand(root)}\n`);
      return 0;
    case 'verify':
      try {
        process.stdout.write(`${await verify(root)}\n`);
        return 0;
      } catch (error) {
        process.stdout.write(`${failureLine(error)}\n`);
        return 1;
      }
    default:
      process.stderr.write('Usage: brain-claude.mjs hook|worker|compile|verify\n');
      return 2;
  }
}

main().then(
  (code) => { process.exitCode = code; },
  () => { process.exitCode = process.argv[2] === 'verify' ? 1 : 0; },
);
