// Dependency-free stand-in for the Claude Code CLI used by the adapter tests.
//   --version            prints MOCK_CLAUDE_VERSION (default 2.1.285).
//   -p ... (stdin input)  appends { args, input, internal, legacyInternal, claudecode } to MOCK_CLAUDE_LOG and prints the
//                         next queued response from MOCK_CLAUDE_QUEUE as a `claude -p --output-format json`
//                         result. A queued { "error": "text" } becomes an error result; a queued
//                         { "compileFromInput": true } upserts one concept citing the first allowed digest;
//                         { "personFromInput": "Name" } upserts that person note citing the first allowed digest.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write(`${process.env.MOCK_CLAUDE_VERSION ?? '2.1.285'} (Claude Code)\n`);
  process.exit(0);
}

const input = readFileSync(0, 'utf8');
const log = process.env.MOCK_CLAUDE_LOG;
if (log) {
  appendFileSync(log, `${JSON.stringify({
    args,
    input: JSON.parse(input),
    internal: process.env.FIRSTBRAIN_INTERNAL ?? null,
    legacyInternal: process.env.KILO_BRAIN_INTERNAL ?? null,
    claudecode: process.env.CLAUDECODE ?? null,
  })}\n`);
}
const queuePath = process.env.MOCK_CLAUDE_QUEUE;
const queue = queuePath && existsSync(queuePath) ? JSON.parse(readFileSync(queuePath, 'utf8')) : [];
const next = queue.shift() ?? { kind: 'no-content' };
if (queuePath) writeFileSync(queuePath, JSON.stringify(queue));

if (next.error) {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: next.error }));
  process.exit(1);
}
let value = next;
if (next.compileFromInput) {
  const request = JSON.parse(input);
  value = {
    operations: [{
      type: 'upsert-knowledge',
      article: {
        slug: 'claude-adapter-compiled-concept',
        title: 'Claude Adapter Compiled Concept',
        body: 'A durable concept compiled from a Claude Code session summary.',
        sourceDigests: [request.allowedSourceDigests[0]],
        tags: ['claude-code'],
      },
    }],
  };
}
if (next.personFromInput) {
  const request = JSON.parse(input);
  value = {
    operations: [{
      type: 'upsert-person',
      person: {
        name: next.personFromInput,
        relation: '',
        involvement: 'Discussed in a Claude Code session summary.',
        facts: [{ date: '2026-08-27', text: 'Was named in the session.' }],
        sourceDigests: [request.allowedSourceDigests[0]],
      },
    }],
  };
}
process.stdout.write(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(value), structured_output: value,
}));
