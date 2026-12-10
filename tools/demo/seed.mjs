// Seeds an installed FirstBrain vault with a small, entirely fictional history: an invented developer,
// Sam, building an invented side project, weather-cli, over the three days before the recording.
//
// Nothing here writes vault files directly. The three session summaries go through the vault's own
// `.brain/runtime/memory-store.mjs` (`persistValidatedSummaryBatch`), the function a Claude Code worker
// calls after the summary model returns. It validates every field, renders the daily notes,
// `memory/threads.md`, and `memory/recent-sessions.md`, and promotes them through the runtime's locked,
// journaled transaction. Only the model is replaced: the summary results are written by hand below.
// (Summaries are persisted directly rather than through the worker because the worker dates an entry
// with the current clock, and the demo needs earlier days.)
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/** YYYY-MM-DD of `date` shifted by `days`, in local time (like the runtime's localDate). */
export function localDateOffset(date, days) {
  const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
  return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, '0')}-${String(shifted.getDate()).padStart(2, '0')}`;
}

// Claude Code event IDs have the shape `claude:<sha256("claude-session:" + session id)>:<sha256(cursor)>`
// (automation.mjs summarizeSession); the source digest is a SHA-256 of the summarized chunk.
function claudeIdentity(sessionId) {
  return {
    eventId: `claude:${sha256(`claude-session:${sessionId}`)}:${sha256(JSON.stringify({ sessionId, message: 0 }))}`,
    sourceDigest: sha256(`fictional demo chunk ${sessionId}`),
  };
}

/** The three fictional session summaries, dated three, two, and one day before `now`. */
export function demoSummaries(now) {
  const day = (offset) => localDateOffset(now, offset);
  return [
    {
      ...claudeIdentity('5d0c3a1e-7f42-4b8e-9a61-0c2f9e3b7d10'),
      date: day(-3),
      title: 'Scaffold weather-cli',
      summary: 'Sam started weather-cli, a tiny Node.js CLI that prints a three-day forecast. The session set up the project layout and compared free forecast APIs.',
      facts: [
        'weather-cli is a Node.js 22 command-line tool with no runtime dependencies.',
        'Forecasts come from the Open-Meteo API, which needs no API key.',
      ],
      decisions: ['Use the built-in fetch and node:test instead of adding packages.'],
      projects: ['weather-cli'],
      people: [],
      threadUpdates: [
        { id: 'weather-cli-cache', operation: 'open', text: 'Add an on-disk cache for forecast responses; cache location and TTL are still open.' },
      ],
      tags: ['weather-cli', 'node'],
    },
    {
      ...claudeIdentity('8b51e9d4-2c67-4f0a-b3d8-6e1a4c9f2b55'),
      date: day(-2),
      title: 'Add unit flags, plan v0.1.0',
      summary: 'Sam added a --units flag and colored output, then scoped the v0.1.0 release. Publishing waits for the cache.',
      facts: [
        'weather-cli defaults to metric units; --units imperial switches to Fahrenheit and mph.',
        'Colored output is disabled when NO_COLOR is set or stdout is not a TTY.',
      ],
      decisions: ['Publish v0.1.0 only after the forecast cache lands.'],
      projects: ['weather-cli'],
      people: [],
      threadUpdates: [
        { id: 'weather-cli-cache', operation: 'update', text: 'Design drafted: one JSON file per rounded coordinate pair in the OS cache directory.' },
        { id: 'weather-cli-release', operation: 'open', text: 'Publish weather-cli v0.1.0 to npm once the cache lands; README and --help text missing.' },
      ],
      tags: ['weather-cli', 'cli-design'],
    },
    {
      ...claudeIdentity('c3f7a2b9-41de-4e85-8d0f-97b6e2a1c4f8'),
      date: day(-1),
      title: 'Ship the forecast cache',
      summary: 'Sam shipped the forecast cache; only the README now blocks v0.1.0. Cache expiry is covered by tests with a fake clock.',
      facts: [
        'Cached forecasts expire after 30 minutes; --no-cache bypasses the cache.',
        'All 18 node:test tests pass, including cache expiry with a fake clock.',
      ],
      decisions: ['Key cache entries by latitude and longitude rounded to two decimals.'],
      projects: ['weather-cli'],
      people: [],
      threadUpdates: [
        { id: 'weather-cli-cache', operation: 'resolve', text: '' },
        { id: 'weather-cli-release', operation: 'update', text: 'Cache done; only the README and --help text block v0.1.0.' },
      ],
      tags: ['weather-cli', 'caching'],
    },
  ];
}

/**
 * Persists the fictional summaries into the installed vault at `vaultRoot` through its own runtime,
 * one session per batch as three separate workers would, and returns the three daily-note dates.
 */
export async function seedVault(vaultRoot, now = new Date()) {
  const memory = await import(pathToFileURL(path.join(vaultRoot, '.brain', 'runtime', 'memory-store.mjs')).href);
  const summaries = demoSummaries(now);
  for (const [index, summary] of summaries.entries()) {
    const recordedAt = new Date(now.getTime() - (summaries.length - index) * 86_400_000).toISOString();
    const result = await memory.persistValidatedSummaryBatch(vaultRoot, [summary], { recordedAt });
    if (!result.persisted || result.accepted !== 1) throw new Error(`Summary ${summary.date} was not persisted.`);
  }
  return summaries.map((item) => item.date);
}
