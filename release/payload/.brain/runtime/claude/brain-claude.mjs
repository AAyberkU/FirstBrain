#!/usr/bin/env node
// Claude Code entry point for FirstBrain.
//   hook     Claude Code hook handler (SessionStart, UserPromptSubmit, Stop, PreCompact, SessionEnd);
//            reads hook JSON from stdin, never blocks the session, and always exits 0.
//   worker   Detached background summary/compile job (or search index rebuild) started by `hook`.
//   compile  `/brain-compile`: forced compilation without a checkpoint; prints one result line.
//   verify   Read-only doctor self-check; prints one CLAUDE ADAPTER line.
//   backfill [--list] [--limit N] [--session <id>]...
//            Summarizes, in the foreground, earlier sessions of this vault's Claude Code project folder
//            that no catch-up has finished (doctor's `Unsummarized sessions` row); --list only lists them.
//   keywords plan --out <plan.json> [--limit N] [--batch N] [--slug <slug>]... [--all] [--model <m>]
//   keywords apply <plan.json> [--undo <undo.json>]
//   keywords status
//            Search keywords for compiled notes written before the compile added them: plan asks the
//            model (tool-less claude -p) and writes only the plan file; apply adds them through the
//            knowledge-review transaction; status counts notes with and without keywords.
//   search-report [--days N] [--json]
//            Monthly review of the per-prompt search context and command-line searches.
//   review run [--dry-run] [--force] [--fresh] [--work-dir <dir>] [--gate '<json array>'] [--propose-model <m>]
//              [--verify-model <m>] [--effort <e>] [--concurrency N]
//   review estimate | status | check | undo [--run <id>] | register-schedule | unregister-schedule [--dry-run]
//            The monthly brain-review (see the brain-review section of adapter.mjs): run starts or resumes a
//            review now (it checks usage through review.gateCommand and needs --force when there is no
//            room or no reading); --dry-run does everything except apply and writes the report and plan
//            to the run directory only; estimate collects the inputs and prints the token estimate (no
//            model call); check is the hourly scheduled check; undo reverses the last applied run.
// Every command but `hook` and `worker` accepts --vault <path> (default: the vault this file is in).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STDIN_LIMIT = 1024 * 1024;
// The UserPromptSubmit hook gives up after this long and injects nothing.
const PROMPT_HOOK_DEADLINE_MS = 900;

function vaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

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

function adapter() {
  return import('./adapter.mjs');
}

// The per-prompt hook runs before every prompt, so while `search.autoContext` is not true it returns
// after reading only the configuration, without loading the runtime.
async function promptContextEnabled(root) {
  if (process.env.FIRSTBRAIN_INTERNAL === '1') return false;
  try {
    const config = JSON.parse((await readFile(path.join(root, '.brain', 'config.json'), 'utf8')).replace(/^﻿/u, ''));
    return config?.search?.autoContext === true && config?.harnesses?.claudeCode?.enabled === true;
  } catch {
    return false;
  }
}

async function promptHook(root, input) {
  if ((typeof input?.agent_id === 'string' && input.agent_id) || !(await promptContextEnabled(root))) return '';
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(''), PROMPT_HOOK_DEADLINE_MS);
  });
  try {
    const { handlePromptHook } = await adapter();
    return await Promise.race([handlePromptHook(root, input, { deadlineMs: PROMPT_HOOK_DEADLINE_MS - 50 }), deadline]);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

const BACKFILL_USAGE = 'Usage: brain-claude.mjs backfill [--list] [--limit N] [--session <id>]...';
const KEYWORDS_USAGE = 'Usage: brain-claude.mjs keywords plan --out <plan.json> [--limit N] [--batch N] [--slug <slug>]... [--all] [--model <model>]\n'
  + '       brain-claude.mjs keywords apply <plan.json> [--undo <undo.json>]\n'
  + '       brain-claude.mjs keywords status';

// Separates --vault <path> from the other arguments.
function vaultOption(argv) {
  const rest = [];
  let root = vaultRoot();
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--vault' && argv[index + 1] !== undefined) root = path.resolve(argv[(index += 1)]);
    else rest.push(argv[index]);
  }
  return { root, rest };
}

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

function parseKeywordArguments(argv) {
  const [mode, ...rest] = argv;
  const options = { slugs: [] };
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const argument = String(rest[index]);
    const value = rest[index + 1];
    if (argument === '--all' && mode === 'plan') options.all = true;
    else if (['--out', '--model', '--slug', '--undo', '--limit', '--batch'].includes(argument)) {
      index += 1;
      if (value === undefined) return { error: `Missing a value for ${argument}.` };
      if (argument === '--out' && mode === 'plan') options.out = path.resolve(String(value));
      else if (argument === '--model' && mode === 'plan' && /^[a-z0-9[\]-]{1,64}$/u.test(String(value))) options.model = String(value);
      else if (argument === '--slug' && mode === 'plan') options.slugs.push(String(value));
      else if (argument === '--undo' && mode === 'apply') options.undoPath = path.resolve(String(value));
      else if ((argument === '--limit' || argument === '--batch') && mode === 'plan' && /^[1-9][0-9]{0,3}$/u.test(String(value))) options[argument.slice(2)] = Number(value);
      else return { error: `Invalid ${argument} for keywords ${mode}.` };
    } else if (!argument.startsWith('--')) positional.push(argument);
    else return { error: `Unknown argument: ${argument}` };
  }
  if (mode === 'plan' && !options.out) return { error: 'keywords plan needs --out <plan.json>.' };
  if (mode === 'apply' && positional.length !== 1) return { error: 'keywords apply needs one plan file.' };
  if (!['plan', 'apply', 'status'].includes(mode) || (mode !== 'apply' && positional.length)) return { error: 'Unknown keywords mode.' };
  return { mode, file: positional[0] ? path.resolve(positional[0]) : undefined, options };
}

async function keywordsCommand(root, argv) {
  const parsed = parseKeywordArguments(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n${KEYWORDS_USAGE}\n`);
    return 2;
  }
  const module = await adapter();
  try {
    if (parsed.mode === 'status') {
      const runtime = await import(new URL('../index.mjs', import.meta.url).href);
      const catalog = await runtime.readCompiledKnowledgeCatalog(root);
      const withKeywords = [...catalog.notes.values()].filter((note) => note.metadata.keywords.length).length;
      process.stdout.write(`KEYWORDS: notes=${catalog.notes.size} with-keywords=${withKeywords} without=${catalog.notes.size - withKeywords}\n`);
      return 0;
    }
    if (parsed.mode === 'plan') {
      const result = await module.keywordPlanCommand(root, { ...parsed.options, progress: (step) => process.stderr.write(`keywords plan: ${step}\n`) });
      const { usage } = result.plan;
      process.stdout.write(`KEYWORDS PLAN: asked=${result.asked} planned=${result.plan.notes.length} failed=${result.failures.length} calls=${usage.calls} input-tokens=${usage.inputTokens} cache-write-tokens=${usage.cacheCreationInputTokens} cache-read-tokens=${usage.cacheReadInputTokens} output-tokens=${usage.outputTokens} cost-usd=${usage.costUsd} file=${parsed.options.out}\n`);
      return result.failures.length ? 1 : 0;
    }
    const result = await module.keywordApplyCommand(root, parsed.file, parsed.options);
    const { skipped } = result;
    process.stdout.write(`KEYWORDS APPLY: updated=${result.applied} skipped-changed=${skipped.changed.length} skipped-missing=${skipped.missing.length} skipped-unchanged=${skipped.unchanged.length}${result.report?.undoPath ? ` undo=${result.report.undoPath}` : ''}\n`);
    if (skipped.changed.length) process.stdout.write(`Changed since the plan (plan them again): ${skipped.changed.join(', ')}\n`);
    return 0;
  } catch (error) {
    const detail = Array.isArray(error?.problems) ? error.problems.join('; ') : `${error?.code ?? 'FAILED'}${error?.stage ? ` at ${error.stage}` : ''}`;
    process.stdout.write(`KEYWORDS: FAILED ${detail}\n`);
    return 1;
  }
}

const REVIEW_USAGE = 'Usage: brain-claude.mjs review run [--dry-run] [--force] [--fresh] [--work-dir <dir>] [--gate <json array>] [--propose-model <model>] [--verify-model <model>] [--effort <effort>] [--concurrency N]\n'
  + '       brain-claude.mjs review estimate|status|check [--work-dir <dir>]\n'
  + '       brain-claude.mjs review undo [--run <run id>] [--work-dir <dir>]\n'
  + '       brain-claude.mjs review register-schedule|unregister-schedule [--dry-run]';

function parseReviewArguments(argv) {
  const [mode, ...rest] = argv;
  const modes = ['run', 'estimate', 'status', 'check', 'undo', 'register-schedule', 'unregister-schedule'];
  if (!modes.includes(mode)) return { error: 'Unknown review mode.' };
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const argument = String(rest[index]);
    const flag = (name, modesAllowed) => argument === name && modesAllowed.includes(mode);
    if (flag('--dry-run', ['run', 'register-schedule', 'unregister-schedule'])) options.dryRun = true;
    else if (flag('--force', ['run'])) options.force = true;
    else if (flag('--fresh', ['run'])) options.fresh = true;
    else if (['--work-dir', '--gate', '--propose-model', '--verify-model', '--effort', '--concurrency', '--run'].includes(argument)) {
      const value = rest[(index += 1)];
      if (value === undefined) return { error: `Missing a value for ${argument}.` };
      if (argument === '--work-dir' && ['run', 'estimate', 'status', 'undo'].includes(mode)) options.workDir = path.resolve(String(value));
      else if (argument === '--gate' && mode === 'run') {
        try {
          const command = JSON.parse(String(value));
          if (!Array.isArray(command) || !command.length || command.some((item) => typeof item !== 'string' || !item)) throw new Error('not an array');
          options.gateCommand = command;
        } catch {
          return { error: '--gate needs a JSON array of strings, for example ["python","usage.py","--json"].' };
        }
      } else if ((argument === '--propose-model' || argument === '--verify-model') && mode === 'run' && /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9-]+)(?:\[1m\])?$/u.test(String(value))) {
        options[argument === '--propose-model' ? 'proposeModel' : 'verifyModel'] = String(value);
      } else if (argument === '--effort' && mode === 'run' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(String(value))) options.effort = String(value);
      else if (argument === '--concurrency' && mode === 'run' && /^[1-8]$/u.test(String(value))) options.concurrency = Number(value);
      else if (argument === '--run' && mode === 'undo' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-f0-9]{6}$/u.test(String(value))) options.runId = String(value);
      else return { error: `Invalid ${argument} for review ${mode}.` };
    } else return { error: `Unknown argument: ${argument}` };
  }
  return { mode, options };
}

async function reviewCommand(root, argv) {
  const parsed = parseReviewArguments(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n${REVIEW_USAGE}\n`);
    return 2;
  }
  const module = await adapter();
  const progress = (step) => process.stderr.write(`review: ${step}\n`);
  try {
    const handlers = {
      run: () => module.reviewRunCommand(root, { ...parsed.options, progress }),
      estimate: () => module.reviewEstimateCommand(root, parsed.options),
      status: () => module.reviewStatusCommand(root, parsed.options),
      check: () => module.reviewCheckCommand(root, { ...parsed.options, progress }),
      undo: () => module.reviewUndoCommand(root, parsed.options),
      'register-schedule': () => module.reviewScheduleCommand(root, { dryRun: parsed.options.dryRun }),
      'unregister-schedule': () => module.reviewScheduleCommand(root, { dryRun: parsed.options.dryRun, unregister: true }),
    };
    const result = await handlers[parsed.mode]();
    process.stdout.write(`${result.lines.join('\n')}\n`);
    return result.exitCode;
  } catch (error) {
    const detail = Array.isArray(error?.problems) ? error.problems.join('; ') : `${error?.code ?? 'FAILED'}${error?.stage ? ` at ${error.stage}` : ''}${error?.message && !error?.code ? `: ${error.message}` : ''}`;
    process.stdout.write(`REVIEW: FAILED ${detail}\n`);
    return 1;
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'hook': {
      const root = vaultRoot();
      let input;
      try {
        input = JSON.parse(await readStdin());
      } catch {
        return 0;
      }
      if (input?.hook_event_name === 'UserPromptSubmit') {
        const output = await promptHook(root, input);
        // Pending timers or a detached child must never keep the prompt waiting, so the process exits
        // as soon as the output is flushed.
        await new Promise((resolve) => (output ? process.stdout.write(`${output}\n`, resolve) : resolve()));
        process.exit(0);
      }
      const { handleHook } = await adapter();
      const output = await handleHook(root, input);
      if (output) process.stdout.write(`${output}\n`);
      return 0;
    }
    case 'worker': {
      const { decodeWorkerJob, runWorker } = await adapter();
      await runWorker(vaultRoot(), decodeWorkerJob(args[0]));
      return 0;
    }
    case 'compile': {
      const { root } = vaultOption(args);
      const { compileCommand } = await adapter();
      process.stdout.write(`${await compileCommand(root)}\n`);
      return 0;
    }
    case 'verify': {
      const { root } = vaultOption(args);
      const { failureLine, verify } = await adapter();
      try {
        process.stdout.write(`${await verify(root)}\n`);
        return 0;
      } catch (error) {
        process.stdout.write(`${failureLine(error)}\n`);
        return 1;
      }
    }
    case 'backfill': {
      const { root, rest } = vaultOption(args);
      const parsed = parseBackfillArguments(rest);
      if (parsed.error) {
        process.stderr.write(`${parsed.error}\n${BACKFILL_USAGE}\n`);
        return 2;
      }
      const { backfillCommand } = await adapter();
      try {
        const result = await backfillCommand(root, parsed.options);
        process.stdout.write(`${result.lines.join('\n')}\n`);
        return result.exitCode;
      } catch (error) {
        process.stdout.write(`BACKFILL: FAILED code=${error?.code ?? 'PLUGIN_COMPATIBILITY_FAILURE'} stage=${error?.stage ?? 'backfill'}\n`);
        return 1;
      }
    }
    case 'keywords': {
      const { root, rest } = vaultOption(args);
      return keywordsCommand(root, rest);
    }
    case 'search-report': {
      const { root, rest } = vaultOption(args);
      const json = rest.includes('--json');
      const daysAt = rest.indexOf('--days');
      const days = daysAt >= 0 ? Number(rest[daysAt + 1]) : 30;
      if (!Number.isInteger(days) || days < 1 || days > 3650 || rest.some((item, at) => item !== '--json' && item !== '--days' && at !== daysAt + 1)) {
        process.stderr.write('Usage: brain-claude.mjs search-report [--days N] [--json]\n');
        return 2;
      }
      const { searchReport } = await adapter();
      const { report, lines } = await searchReport(root, { days });
      process.stdout.write(`${json ? JSON.stringify(report, null, 2) : lines.join('\n')}\n`);
      return 0;
    }
    case 'review': {
      const { root, rest } = vaultOption(args);
      return reviewCommand(root, rest);
    }
    default:
      process.stderr.write('Usage: brain-claude.mjs hook|worker|compile|verify|backfill|keywords|search-report|review\n');
      return 2;
  }
}

main().then(
  (code) => { process.exitCode = code; },
  () => { process.exitCode = process.argv[2] === 'verify' ? 1 : 0; },
);
