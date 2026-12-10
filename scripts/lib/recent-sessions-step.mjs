// Renderer for the `memory-recent-sessions` data-step operation (scripts/lib/package-fast.mjs).
// Usage: node recent-sessions-step.mjs <vault-root>
// Prints the base64 UTF-8 bytes of the memory/recent-sessions.md content that this package's runtime
// would write for the vault's current daily files. It only reads the vault; the data-step engine
// decides whether the file is created, backs up and journals the change, and writes it.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// import.meta.url, not import.meta.dirname (Node.js 20.11+), so the package's Node version gate decides.
const runtimeUrl = new URL('../../release/payload/.brain/runtime/memory-store.mjs', import.meta.url).href;

async function secretsMode(root) {
  try {
    const text = await readFile(path.join(root, '.brain', 'config.json'), 'utf8');
    const config = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return config?.secrets?.mode === 'vault' ? 'vault' : 'block';
  } catch {
    return 'block';
  }
}

try {
  const target = process.argv[2];
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new Error('An absolute vault root is required.');
  const root = path.resolve(target);
  const { renderRecentSessions } = await import(runtimeUrl);
  const content = await renderRecentSessions(root, { secretsMode: await secretsMode(root) });
  process.stdout.write(`${Buffer.from(content, 'utf8').toString('base64')}\n`);
} catch (error) {
  process.stderr.write(`recent-sessions render failed: ${error?.message ?? error}\n`);
  process.exitCode = 1;
}
