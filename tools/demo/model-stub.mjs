#!/usr/bin/env node
// Stand-in for the Claude Code CLI while the demo vault is prepared and recorded, set through
// FIRSTBRAIN_TEST_CLAUDE_EXE (the adapter's documented test override). It never contacts a model.
//
//   --version   prints the adapter's minimum supported version, so the adapter accepts the stub.
//   -p ...      reads the adapter's request from stdin. A compile request (it carries
//               allowedSourceDigests) gets the fictional compile result below, as a
//               `claude -p --output-format json` result. Any other request, such as a session summary,
//               is refused with an error result, so a stray summary attempt can never reach a model.
//
// The demo's doctor step does not use this stub: it runs the real Claude Code CLI (`claude --version`).
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('2.1.277 (Claude Code)\n');
  process.exit(0);
}

function reply(value, isError = false) {
  process.stdout.write(JSON.stringify(isError
    ? { type: 'result', subtype: 'success', is_error: true, result: value }
    : { type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(value), structured_output: value }));
  process.exit(isError ? 1 : 0);
}

let request;
try {
  request = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  reply('demo model stub: unreadable request', true);
}
if (!Array.isArray(request?.allowedSourceDigests) || request.allowedSourceDigests.length === 0) {
  reply('demo model stub: only the demo compile is answered; no model is called', true);
}

// The fictional compile result: one durable knowledge note about weather-cli's forecast cache, citing
// every pending summary (all three sessions worked on the cache).
reply({
  operations: [{
    type: 'upsert-knowledge',
    article: {
      slug: 'weather-cli-forecast-cache',
      title: 'weather-cli forecast cache',
      body: [
        'weather-cli caches Open-Meteo forecast responses on disk, so repeated runs are fast and work offline for a while.',
        '',
        '- One JSON file per location in the OS cache directory, keyed by latitude and longitude rounded to two decimals.',
        '- Entries expire after 30 minutes; `--no-cache` bypasses the cache.',
        '- Expiry is tested with a fake clock in `node:test`.',
      ].join('\n'),
      sourceDigests: request.allowedSourceDigests,
      tags: ['weather-cli', 'caching'],
    },
  }],
});
