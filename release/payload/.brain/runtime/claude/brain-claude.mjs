#!/usr/bin/env node
// Claude Code entry point for FirstBrain.
//   hook     Claude Code hook handler (SessionStart, Stop, PreCompact, SessionEnd); reads hook JSON
//            from stdin, never blocks the session, and always exits 0.
//   worker   Detached background summary/compile job started by `hook`.
//   compile  `/brain-compile`: forced compilation without a checkpoint; prints one result line.
//   verify   Read-only doctor self-check; prints one CLAUDE ADAPTER line.
//   backfill [--list] [--limit N] [--session <id>]...
//            Summarizes, in the foreground, earlier sessions of this vault's Claude Code project folder
//            that no catch-up has finished (doctor's `Unsummarized sessions` row); --list only lists them.
import {
  backfillCommand,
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

const BACKFILL_USAGE = 'Usage: brain-claude.mjs backfill [--list] [--limit N] [--session <id>]...';

function parseBackfillArguments(argv) {
  const options = { list: false, sessions: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    if (argument === '--list') options.list = true;
    else if (argument === '--limit' || argument === '--session') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined) return { error: `Missing a value for ${argument}.` };
      if (argument === '--limit') {
        if (!/^[1-9][0-9]{0,2}$/u.test(String(value))) return { error: `Invalid --limit value '${value}'; expected 1 to 100.` };
        options.limit = Math.min(100, Number(value));
      } else {
        options.sessions.push(String(value));
      }
    } else {
      return { error: `Unknown argument: ${argument}` };
    }
  }
  return { options };
}

async function main() {
  const root = vaultRootFromModule();
  const [command, argument, ...rest] = process.argv.slice(2);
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
    case 'backfill': {
      const parsed = parseBackfillArguments([argument, ...rest].filter((item) => item !== undefined));
      if (parsed.error) {
        process.stderr.write(`${parsed.error}\n${BACKFILL_USAGE}\n`);
        return 2;
      }
      try {
        const result = await backfillCommand(root, parsed.options);
        process.stdout.write(`${result.lines.join('\n')}\n`);
        return result.exitCode;
      } catch (error) {
        process.stdout.write(`BACKFILL: FAILED code=${error?.code ?? 'PLUGIN_COMPATIBILITY_FAILURE'} stage=${error?.stage ?? 'backfill'}\n`);
        return 1;
      }
    }
    default:
      process.stderr.write('Usage: brain-claude.mjs hook|worker|compile|verify|backfill\n');
      return 2;
  }
}

main().then(
  (code) => { process.exitCode = code; },
  () => { process.exitCode = process.argv[2] === 'verify' ? 1 : 0; },
);
