import path from 'node:path';
import { lstat } from 'node:fs/promises';

export const PORTABLE_ROOTS = Object.freeze(new Set([
  'inbox',
  'projects',
  'areas',
  'resources',
  'people',
  'goals',
  'decisions',
  'journal',
  'knowledge',
  'archive',
  'memory',
  'templates',
]));

function comparable(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isInside(parent, candidate) {
  const root = comparable(parent);
  const child = comparable(candidate);
  return child === root || child.startsWith(`${root}${path.sep}`);
}

export function assertRelativePath(relativePath, options = {}) {
  const { allowedRoots = PORTABLE_ROOTS, allowControlPlane = false } = options;
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new TypeError('A non-empty relative path is required.');
  }
  if (relativePath.includes('\0')) {
    throw new Error('NUL bytes are not allowed in paths.');
  }

  const normalizedInput = relativePath.replaceAll('\\', '/');
  if (normalizedInput.startsWith('/') || path.win32.isAbsolute(relativePath) || path.posix.isAbsolute(normalizedInput)) {
    throw new Error(`Absolute paths are not allowed: ${relativePath}`);
  }

  const segments = normalizedInput.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Path traversal or empty path segments are not allowed: ${relativePath}`);
  }
  if (segments.some((segment) => /[<>:"|?*\u0000-\u001f]/u.test(segment))) {
    throw new Error(`The path contains Windows-invalid characters: ${relativePath}`);
  }

  const root = segments[0].toLowerCase();
  if (!allowControlPlane && !allowedRoots.has(root)) {
    throw new Error(`Path root is not a portable data folder: ${segments[0]}`);
  }
  if (allowControlPlane && !allowedRoots.has(root) && root !== '.brain' && root !== '.kilo') {
    throw new Error(`Path root is not allowed: ${segments[0]}`);
  }

  return segments.join(path.sep);
}

export function resolveVaultPath(vaultRoot, relativePath, options = {}) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') {
    throw new TypeError('A vault root is required.');
  }
  const root = path.resolve(vaultRoot);
  const safeRelative = assertRelativePath(relativePath, options);
  const resolved = path.resolve(root, safeRelative);
  if (!isInside(root, resolved) || resolved === root) {
    throw new Error(`Resolved path escapes the vault: ${relativePath}`);
  }
  return resolved;
}

export async function assertNoReparsePath(vaultRoot, candidate = vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  const target = path.resolve(candidate);
  if ((!options.allowEqual && target === root) || !isInside(root, target)) {
    throw new Error(`Managed path escapes the vault: ${candidate}`);
  }

  const paths = [];
  const parsed = path.parse(root);
  let current = parsed.root;
  for (const segment of root.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    paths.push(current);
  }
  if (target !== root) {
    current = root;
    for (const segment of path.relative(root, target).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      paths.push(current);
    }
  }

  let missingAncestor = false;
  for (const item of paths) {
    if (missingAncestor) break;
    try {
      const details = await lstat(item);
      if (details.isSymbolicLink()) throw new Error(`Reparse points and symbolic links are forbidden: ${item}`);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        missingAncestor = true;
        continue;
      }
      throw error;
    }
  }
  return target;
}
