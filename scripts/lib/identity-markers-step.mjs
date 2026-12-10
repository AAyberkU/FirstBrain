// Renderer for the `identity-markers` data-step operation (data-steps/2026-12-10-firstbrain-identity).
// Usage: node identity-markers-step.mjs <vault-root>
// Renames the pre-1.0 `kilo-brain` identity of the step's targets to `firstbrain` with the rules of
// this package's runtime module .brain/runtime/lib/identity.mjs (rewriteIdentityText): exact
// whole-line generated markers, the seeded .gitignore comment, and the processed-daily ledger
// `$schema`. Prints a fixed header line and then, for every target file that changes, one line
//   <vault-relative path> TAB <SHA-256 of the current bytes> TAB <base64 of the rewritten bytes>
// in ordinal path order. Only 10-byte tokens change, so every other byte (line endings, a byte order
// mark, user text) is preserved. Before printing, each candidate is checked again: the token-window
// check (checkIdentityCandidate), the same ordered summary entries under this package's runtime
// parser for daily files, and the people-block and ledger checks inside rewriteIdentityText.
// When any target refuses (a legacy marker line that is not exact, a pair that mixes families, a
// file that is not strict UTF-8, an equivalence failure), it prints every offending file to stderr,
// prints nothing to stdout, and exits 1. It only reads the vault; the data-step engine backs up,
// journals, and writes. Symbolic links and non-files are skipped like the engine's glob matches.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const HEADER = 'firstbrain identity-markers v1';
const runtimeRoot = new URL('../../release/payload/.brain/runtime/', import.meta.url);
const identityUrl = new URL('lib/identity.mjs', runtimeRoot).href;
const memoryStoreUrl = new URL('memory-store.mjs', runtimeRoot).href;

const MARKDOWN_FILE = /^[^/]+\.md$/iu;

// The names the data-step engine admits (package-fast.mjs identityNameSafe): no control or reserved
// Windows character, no glob wildcard, no leading or trailing space, no leading dot.
function safeName(name) {
  return name.length <= 255 && !/[\u0000-\u001f\\:*?"<>|]/u.test(name) && name === name.trim() && !name.startsWith('.');
}

async function secretsMode(root) {
  try {
    const text = await readFile(path.join(root, '.brain', 'config.json'), 'utf8');
    const config = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return config?.secrets?.mode === 'vault' ? 'vault' : 'block';
  } catch {
    return 'block';
  }
}

async function isRegularFile(filePath) {
  try {
    return (await lstat(filePath)).isFile();
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function markdownChildren(root, directory) {
  let entries = [];
  try {
    entries = await readdir(path.join(root, ...directory.split('/')), { withFileTypes: true });
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  return entries.filter((entry) => entry.isFile() && !entry.isSymbolicLink() && MARKDOWN_FILE.test(entry.name) && safeName(entry.name))
    .map((entry) => `${directory}/${entry.name}`);
}

// The concrete targets of the step's writes, in ordinal order.
export async function identityTargets(root) {
  const relatives = [
    ...await markdownChildren(root, 'memory/daily'),
    ...await markdownChildren(root, 'people'),
  ];
  for (const relative of ['memory/threads.md', 'memory/recent-sessions.md', 'memory/processed-daily.json', '.gitignore']) {
    if (await isRegularFile(path.join(root, ...relative.split('/')))) relatives.push(relative);
  }
  return relatives.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function sameEntries(left, right) {
  return left.length === right.length && left.every((entry, index) => entry.eventId === right[index].eventId
    && entry.sourceDigest === right[index].sourceDigest && entry.body === right[index].body);
}

// Renders every changed target: { entries: [{ path, priorSha256, bytes }], refusals: [text] }.
export async function renderIdentityMarkers(root, options = {}) {
  const identity = await import(identityUrl);
  const { parseValidatedSummaryDocument } = await import(memoryStoreUrl);
  const safety = { secretsMode: options.secretsMode ?? await secretsMode(root) };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const legacyTokens = [identity.LEGACY_PREFIX, identity.LEGACY_DISPLAY_NAME].map((token) => Buffer.from(token, 'utf8'));
  const entries = [];
  const refusals = [];
  for (const relative of await identityTargets(root)) {
    const bytes = await readFile(path.join(root, ...relative.split('/')));
    // A file without either legacy token can match no rule.
    if (!legacyTokens.some((token) => bytes.includes(token))) continue;
    let prior;
    try {
      prior = decoder.decode(bytes);
    } catch {
      refusals.push(`${relative}: is not strict UTF-8`);
      continue;
    }
    const result = identity.rewriteIdentityText(relative, prior);
    if (result.errors.length) {
      refusals.push(`${relative}: ${result.errors.join('; ')}`);
      continue;
    }
    if (!result.changed) continue;
    const problems = identity.checkIdentityCandidate(relative, prior, result.content);
    if (identity.identityRuleOf(relative) === 'daily' && problems.length === 0) {
      let before;
      let after;
      try {
        before = parseValidatedSummaryDocument(prior, safety);
      } catch (error) {
        problems.push(`the current file is not a valid summary document (${error.message})`);
      }
      if (before) {
        try {
          after = parseValidatedSummaryDocument(result.content, safety);
        } catch (error) {
          problems.push(`the rewritten file does not parse (${error.message})`);
        }
        if (after && !sameEntries(before, after)) problems.push('the rewritten file does not keep the same ordered summary entries');
      }
    }
    if (problems.length) {
      refusals.push(`${relative}: ${problems.join('; ')}`);
      continue;
    }
    const next = Buffer.from(result.content, 'utf8');
    if (next.length !== bytes.length) {
      refusals.push(`${relative}: the rewritten bytes change the file size`);
      continue;
    }
    entries.push({ path: relative, priorSha256: createHash('sha256').update(bytes).digest('hex'), bytes: next });
  }
  return { entries, refusals };
}

const invokedDirectly = Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  try {
    const target = process.argv[2];
    if (typeof target !== 'string' || !path.isAbsolute(target)) throw new Error('An absolute vault root is required.');
    const { entries, refusals } = await renderIdentityMarkers(path.resolve(target));
    if (refusals.length) {
      process.stderr.write(`identity-markers refused: ${refusals.join(' | ')}\n`);
      process.exitCode = 1;
    } else {
      const lines = [HEADER, ...entries.map((entry) => `${entry.path}\t${entry.priorSha256}\t${entry.bytes.toString('base64')}`)];
      process.stdout.write(`${lines.join('\n')}\n`);
    }
  } catch (error) {
    process.stderr.write(`identity-markers render failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
