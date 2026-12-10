import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertNoReparsePath } from './path-policy.mjs';

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function lockName(key) {
  return createHash('sha256').update(String(key)).digest('hex');
}

function processStartedAt() {
  return new Date(Date.now() - Math.floor(process.uptime() * 1_000)).toISOString();
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    if (error?.code === 'ESRCH') return false;
    return true;
  }
}

async function readOwner(lockPath) {
  try {
    return JSON.parse(await readFile(path.join(lockPath, 'owner.json'), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    // Invalid ownership is distinct from an owner that has not been published yet.
    // Reclamation must fail closed because a live owner may be temporarily unreadable.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function validOwner(value) {
  return value?.schemaVersion === 1
    && Number.isInteger(value.pid)
    && typeof value.nonce === 'string'
    && /^[a-f0-9]{32}$/u.test(value.nonce)
    && typeof value.acquiredAt === 'string';
}

async function lockAge(lockPath) {
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs;
  } catch (error) {
    if (error?.code === 'ENOENT') return Number.POSITIVE_INFINITY;
    throw error;
  }
}

async function tryReclaim(lockPath, staleMs) {
  const observed = await readOwner(lockPath);
  if (observed === null) return false;
  if (validOwner(observed)) {
    if (processIsAlive(observed.pid)) return false;
  } else if (await lockAge(lockPath) < Math.max(staleMs, 1_000)) return false;

  const quarantine = `${lockPath}.reclaim-${process.pid}-${randomBytes(8).toString('hex')}`;
  try {
    await rename(lockPath, quarantine);
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    if (error?.code === 'EEXIST' || error?.code === 'EPERM') return false;
    throw error;
  }

  const moved = await readOwner(quarantine);
  if (moved === null) {
    try { await rename(quarantine, lockPath); } catch { /* A current owner already won the lock path. */ }
    return false;
  }
  const identityChanged = validOwner(observed) && (!validOwner(moved) || moved.nonce !== observed.nonce);
  const becameLive = validOwner(moved) && processIsAlive(moved.pid);
  if (identityChanged || becameLive) {
    try { await rename(quarantine, lockPath); } catch { /* A current owner already won the lock path. */ }
    return false;
  }
  await rm(quarantine, { recursive: true, force: true });
  return true;
}

export async function acquireFileLock(vaultRoot, key, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const retryMs = options.retryMs ?? 50;
  const staleMs = options.staleMs ?? 30_000;
  const leaseMs = options.leaseMs ?? Math.max(5_000, staleMs);
  const heartbeatMs = options.heartbeatMs ?? Math.max(1_000, Math.floor(leaseMs / 3));
  for (const [name, value] of Object.entries({ timeoutMs, retryMs, staleMs, leaseMs, heartbeatMs })) {
    if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer.`);
  }
  const lockRoot = path.join(path.resolve(vaultRoot), '.brain', 'runtime', 'state', 'locks');
  await assertNoReparsePath(vaultRoot, lockRoot);
  await mkdir(lockRoot, { recursive: true });
  const lockPath = path.join(lockRoot, `${lockName(key)}.lock`);
  const nonce = randomBytes(16).toString('hex');
  const owner = {
    schemaVersion: 1,
    key: String(key),
    pid: process.pid,
    nonce,
    processStartedAt: processStartedAt(),
    acquiredAt: new Date().toISOString(),
    leaseMs,
  };
  const started = Date.now();

  while (true) {
    try {
      await mkdir(lockPath);
      try {
        const pendingOwnerPath = path.join(lockPath, `owner-${nonce}.tmp`);
        await writeFile(pendingOwnerPath, `${JSON.stringify(owner, null, 2)}\n`, { flag: 'wx' });
        await rename(pendingOwnerPath, path.join(lockPath, 'owner.json'));
      } catch (error) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      let released = false;
      let heartbeatFailure;
      let heartbeatRunning = false;
      const heartbeat = setInterval(async () => {
        if (released || heartbeatRunning) return;
        heartbeatRunning = true;
        try {
          const current = await readOwner(lockPath);
          if (!validOwner(current) || current.nonce !== nonce) throw new Error('Lock ownership changed during lease renewal.');
          const now = new Date();
          await utimes(lockPath, now, now);
        } catch (error) {
          heartbeatFailure = error;
        } finally {
          heartbeatRunning = false;
        }
      }, heartbeatMs);
      heartbeat.unref?.();
      return {
        lockPath,
        owner: nonce,
        metadata: Object.freeze({ ...owner }),
        async release() {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          while (heartbeatRunning) await sleep(1);
          if (heartbeatFailure) throw heartbeatFailure;
          const current = await readOwner(lockPath);
          if (current === undefined) return;
          if (!validOwner(current) || current.nonce !== nonce) throw new Error('Lock ownership changed; refusing to release another owner.');
          await rm(lockPath, { recursive: true, force: true });
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (await tryReclaim(lockPath, staleMs)) continue;
      if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for lock: ${key}`);
      await sleep(retryMs);
    }
  }
}

export async function withFileLock(vaultRoot, key, operation, options = {}) {
  const lock = await acquireFileLock(vaultRoot, key, options);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}
