// Renderer for the `knowledge-duplicate-sections` data-step operation (scripts/lib/package-fast.mjs).
// Usage: node knowledge-duplicates-step.mjs <vault-root>
// For every compiled knowledge note in knowledge/concepts/ that passes inspectCompiledKnowledge and
// repeats the runtime title heading at the start of its body or a `## Source digests` section of only
// digest items directly before the runtime provenance footer, prints one line
//   <vault-relative path> TAB <SHA-256 of the current bytes> TAB <base64 UTF-8 bytes without the duplicates>
// after a fixed header line. The bytes come from this package's runtime (withoutDuplicatedRuntimeSections
// in knowledge-store.mjs), so every other byte is unchanged; notes that cannot be parsed (including any
// with a byte order mark) are never listed. Titles and slugs do not change, so knowledge/index.md links
// stay canonical. It only reads the vault; the data-step engine backs up, journals, and writes.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const HEADER = 'firstbrain knowledge-duplicate-sections v1';
const CONCEPT_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
// import.meta.url, not import.meta.dirname (Node.js 20.11+), so the package's Node version gate decides.
const runtimeUrl = new URL('../../release/payload/.brain/runtime/knowledge-store.mjs', import.meta.url).href;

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
  const { withoutDuplicatedRuntimeSections } = await import(runtimeUrl);
  const options = { secretsMode: await secretsMode(root) };
  const conceptsRoot = path.join(root, 'knowledge', 'concepts');
  let names = [];
  try {
    names = (await readdir(conceptsRoot, { withFileTypes: true })).filter((entry) => entry.isFile() && CONCEPT_FILE.test(entry.name)).map((entry) => entry.name).sort();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  // ignoreBOM keeps a byte order mark in the text, so inspectCompiledKnowledge rejects that note.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lines = [HEADER];
  for (const name of names) {
    const bytes = await readFile(path.join(conceptsRoot, name));
    let result;
    try {
      result = withoutDuplicatedRuntimeSections(decoder.decode(bytes), options);
    } catch {
      continue;
    }
    if (!result.changed) continue;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    lines.push(`knowledge/concepts/${name}\t${sha256}\t${Buffer.from(result.content, 'utf8').toString('base64')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
} catch (error) {
  process.stderr.write(`knowledge duplicate-section render failed: ${error?.message ?? error}\n`);
  process.exitCode = 1;
}
