import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  access,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from './file-lock.mjs';
import { assertNoReparsePath, isInside } from './path-policy.mjs';
import { assertSafePersistentContent, assertSafePersistentText } from './validate.mjs';

function token() {
  return `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`;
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

async function exists(filePath) {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

export async function atomicWriteFile(filePath, content, options = {}) {
  const { encoding = 'utf8', mode = 0o600 } = options;
  const destination = path.resolve(filePath);
  const directory = path.dirname(destination);
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(destination)}.${token()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', mode);
    await handle.writeFile(content, { encoding });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, destination);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function atomicWriteJson(filePath, value) {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson(filePath, fallback = undefined) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

function assertTransactionPath(root, candidate) {
  const resolved = path.resolve(candidate);
  if (!isInside(root, resolved) || resolved === root) throw new Error(`Transaction path escapes the vault: ${candidate}`);
  return resolved;
}

function assertJournalStorage(stateRoot, candidate) {
  const resolved = path.resolve(candidate);
  if (!isInside(stateRoot, resolved) || resolved === stateRoot) throw new Error('Transaction journal storage escapes runtime state.');
  return resolved;
}

function validJournalOwner(owner) {
  return owner?.pid && Number.isInteger(owner.pid)
    && typeof owner.nonce === 'string' && /^[a-f0-9]{32}$/u.test(owner.nonce)
    && typeof owner.startedAt === 'string' && typeof owner.processStartedAt === 'string';
}

function journalAbandoned(journal) {
  if (!validJournalOwner(journal?.owner)) return false;
  return typeof journal.owner.abandonedAt === 'string' || !processIsAlive(journal.owner.pid);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function restoreJournal(root, stateRoot, journalPath, journal) {
  const files = Array.isArray(journal.files) ? journal.files : [];
  for (const item of [...files].reverse()) {
    if (!item || typeof item.relative !== 'string') throw new Error('Transaction journal file entry is invalid.');
    if (item.promoted !== true) continue;
    const destination = assertTransactionPath(root, path.join(root, item.relative));
    await assertNoReparsePath(root, destination);
    if (item.hadOriginal) {
      const backup = assertJournalStorage(stateRoot, item.backup);
      if (!(await exists(backup))) throw new Error('Required transaction backup is missing.');
      await atomicWriteFile(destination, await readFile(backup), { encoding: undefined });
    } else {
      await rm(destination, { force: true });
    }
  }
  const recovered = {
    ...journal,
    status: 'rolled-back',
    recoveredAt: new Date().toISOString(),
    errorCode: journal.errorCode ?? 'INTERRUPTED_TRANSACTION',
  };
  delete recovered.error;
  await atomicWriteJson(journalPath, recovered);
  return recovered;
}

async function recoverTransactionsUnlocked(root, stateRoot, options = {}) {
  const transactionsRoot = path.join(stateRoot, 'transactions');
  let entries;
  try {
    entries = await readdir(transactionsRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { recovered: 0, removed: 0, active: 0, transactions: [] };
    throw error;
  }
  const retentionMs = options.retentionMs ?? 0;
  const recovered = [];
  let removed = 0;
  let active = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const transactionRoot = assertJournalStorage(stateRoot, path.join(transactionsRoot, entry.name));
    await assertNoReparsePath(root, transactionRoot);
    const journalPath = path.join(transactionRoot, 'journal.json');
    let journal;
    try {
      journal = await readJson(journalPath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    if (journal?.schemaVersion !== 2 || journal?.id !== entry.name || !validJournalOwner(journal.owner)) {
      throw new Error('Transaction journal identity or owner is invalid.');
    }
    if (journal.status === 'complete' || journal.status === 'rolled-back') {
      const terminalAt = Date.parse(journal.completedAt ?? journal.recoveredAt ?? journal.updatedAt ?? journal.owner.startedAt);
      if (retentionMs === 0 || (Number.isFinite(terminalAt) && Date.now() - terminalAt >= retentionMs)) {
        await rm(transactionRoot, { recursive: true, force: true });
        removed += 1;
      }
      continue;
    }
    if (!['staging', 'prepared', 'committing', 'rolling-back'].includes(journal.status)) throw new Error('Transaction journal status is invalid.');
    if (!journalAbandoned(journal)) {
      active += 1;
      continue;
    }
    if (journal.status === 'staging' && !(journal.files ?? []).some((item) => item.promoted)) {
      await atomicWriteJson(journalPath, {
        ...journal,
        status: 'rolled-back',
        recoveredAt: new Date().toISOString(),
        errorCode: 'INTERRUPTED_STAGING',
      });
    } else {
      await restoreJournal(root, stateRoot, journalPath, journal);
    }
    recovered.push(journal.id);
    await rm(transactionRoot, { recursive: true, force: true });
    removed += 1;
  }
  return { recovered: recovered.length, removed, active, transactions: recovered };
}

export async function recoverTransactions(vaultRoot, options = {}) {
  const root = path.resolve(vaultRoot);
  const stateRoot = path.resolve(options.stateRoot ?? path.join(root, '.brain', 'runtime', 'state'));
  if (!isInside(root, stateRoot)) throw new Error('Transaction state must remain inside the vault.');
  await assertNoReparsePath(root, stateRoot);
  return withFileLock(root, 'runtime-transaction-coordinator', () => recoverTransactionsUnlocked(root, stateRoot, options), options.lock);
}

export async function transactionalWriteFiles(vaultRoot, changes, options = {}) {
  if (!Array.isArray(changes) || changes.length === 0) throw new TypeError('At least one file change is required.');
  const root = path.resolve(vaultRoot);
  const stateRoot = path.resolve(options.stateRoot ?? path.join(root, '.brain', 'runtime', 'state'));
  if (!isInside(root, stateRoot)) throw new Error('Transaction state must remain inside the vault.');
  await assertNoReparsePath(root, stateRoot);

  return withFileLock(root, 'runtime-transaction-coordinator', async () => {
    await recoverTransactionsUnlocked(root, stateRoot, options);
    const id = token();
    const transactionRoot = path.join(stateRoot, 'transactions', id);
    const stagedRoot = path.join(transactionRoot, 'staged');
    const backupRoot = path.join(transactionRoot, 'backup');
    const journalPath = path.join(transactionRoot, 'journal.json');
    const seen = new Set();
    const journal = {
      schemaVersion: 2,
      id,
      status: 'staging',
      owner: {
        pid: process.pid,
        nonce: randomBytes(16).toString('hex'),
        processStartedAt: processStartedAt(),
        startedAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
      files: [],
    };

    await mkdir(stagedRoot, { recursive: true });
    await mkdir(backupRoot, { recursive: true });
    await atomicWriteJson(journalPath, journal);

    try {
      for (let index = 0; index < changes.length; index += 1) {
        const change = changes[index];
        if (!change || typeof change.path !== 'string') throw new TypeError('Each change requires a path.');
        const destination = assertTransactionPath(root, path.resolve(root, change.path));
        await assertNoReparsePath(root, destination);
        const relative = path.relative(root, destination);
        const key = process.platform === 'win32' ? destination.toLowerCase() : destination;
        if (seen.has(key)) throw new Error(`Duplicate transaction destination: ${relative}`);
        seen.add(key);

        const staged = path.join(stagedRoot, `${index}.new`);
        const backup = path.join(backupRoot, `${index}.old`);
        const action = change.delete === true ? 'delete' : 'write';
        if (change.delete !== undefined && change.delete !== true) throw new TypeError(`Transaction delete flag must be true: ${relative}`);
        if (action === 'delete') {
          const actualKeys = Object.keys(change).sort();
          const expectedKeys = ['delete', 'expectedSha256', 'path'];
          if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, itemIndex) => key !== expectedKeys[itemIndex])) {
            throw new TypeError(`Delete transaction change has unexpected fields: ${relative}`);
          }
          if (typeof change.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(change.expectedSha256)) {
            throw new TypeError(`Delete transaction change requires a lowercase SHA-256 precondition: ${relative}`);
          }
        } else if (!Object.prototype.hasOwnProperty.call(change, 'content')) {
          throw new TypeError(`Write transaction change requires content: ${relative}`);
        } else if (change.expectedSha256 !== undefined
          && (typeof change.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(change.expectedSha256))) {
          throw new TypeError(`Write transaction change requires a lowercase SHA-256 precondition: ${relative}`);
        } else if (change.expectedAbsent !== undefined && change.expectedAbsent !== true) {
          throw new TypeError(`Write transaction expected-absence flag must be true: ${relative}`);
        } else if (change.expectedAbsent === true && change.expectedSha256 !== undefined) {
          throw new TypeError(`Write transaction cannot combine expected absence and SHA-256: ${relative}`);
        }
        const hadOriginal = await exists(destination);
        let original;
        if (hadOriginal) {
          original = await readFile(destination);
          if (action === 'write' && change.expectedAbsent === true) {
            throw new Error(`Write transaction expected-absence precondition failed: ${relative}`);
          }
          if (change.expectedSha256 !== undefined && sha256(original) !== change.expectedSha256) {
            throw new Error(`${action === 'delete' ? 'Delete' : 'Write'} transaction SHA-256 precondition failed: ${relative}`);
          }
          await writeFile(backup, original, { flag: 'wx' });
        } else if (action === 'delete') {
          throw new Error(`Delete transaction destination does not exist: ${relative}`);
        }
        if (action === 'write') {
          const persistentText = Buffer.isBuffer(change.content) ? change.content.toString(change.encoding ?? 'utf8') : String(change.content);
          // `options.secretsMode` ('block' by default) is the vault's `secrets.mode`; vault mode still
          // applies every non-credential content check.
          const safety = { secretsMode: options.secretsMode ?? 'block' };
          assertSafePersistentText(persistentText, `transaction content ${relative}`, safety);
          if (relative.toLowerCase().endsWith('.json')) {
            try { assertSafePersistentContent(JSON.parse(persistentText), `transaction JSON ${relative}`, safety); }
            catch (error) { throw new Error(`Unsafe or invalid transaction JSON: ${relative}`, { cause: error }); }
          }
          await writeFile(staged, change.content, { encoding: change.encoding ?? 'utf8', flag: 'wx' });
        }
        journal.files.push({
          relative,
          staged: action === 'write' ? staged : null,
          backup,
          hadOriginal,
          promoted: false,
          action,
          ...(change.expectedSha256 !== undefined ? { expectedSha256: change.expectedSha256 } : {}),
          ...(change.expectedAbsent === true ? { expectedAbsent: true } : {}),
        });
        journal.updatedAt = new Date().toISOString();
        await atomicWriteJson(journalPath, journal);
      }

      journal.status = 'prepared';
      journal.updatedAt = new Date().toISOString();
      await atomicWriteJson(journalPath, journal);
      journal.status = 'committing';
      journal.updatedAt = new Date().toISOString();
      await atomicWriteJson(journalPath, journal);
      for (let index = 0; index < journal.files.length; index += 1) {
        const item = journal.files[index];
        const destination = assertTransactionPath(root, path.join(root, item.relative));
        await assertNoReparsePath(root, destination);
        const action = item.action ?? 'write';
        if (typeof options.beforePromotion === 'function') await options.beforePromotion(index + 1, { ...item });
        if (action === 'delete') {
          const current = await readFile(destination);
          if (sha256(current) !== item.expectedSha256) throw new Error(`Delete transaction SHA-256 precondition changed: ${item.relative}`);
          await unlink(destination);
        } else if (action === 'write') {
          if (item.expectedAbsent === true && await exists(destination)) {
            throw new Error(`Write transaction expected-absence precondition changed: ${item.relative}`);
          }
          if (item.expectedSha256 !== undefined) {
            const current = await readFile(destination);
            if (sha256(current) !== item.expectedSha256) throw new Error(`Write transaction SHA-256 precondition changed: ${item.relative}`);
          }
          await mkdir(path.dirname(destination), { recursive: true });
          await atomicWriteFile(destination, await readFile(item.staged), { encoding: undefined });
        } else {
          throw new Error('Transaction journal action is invalid.');
        }
        item.promoted = true;
        journal.updatedAt = new Date().toISOString();
        if (options.faultAfterPromotion === index + 1) {
          journal.owner.abandonedAt = new Date().toISOString();
          await atomicWriteJson(journalPath, journal);
          const fault = new Error('SIMULATED_PROCESS_TERMINATION');
          fault.simulatedProcessTermination = true;
          throw fault;
        }
        await atomicWriteJson(journalPath, journal);
      }

      journal.status = 'complete';
      journal.completedAt = new Date().toISOString();
      journal.updatedAt = journal.completedAt;
      await atomicWriteJson(journalPath, journal);
      const result = { id, journalPath, files: journal.files.map((item) => item.relative) };
      if (options.retainCompleted !== true) await rm(transactionRoot, { recursive: true, force: true });
      return result;
    } catch (error) {
      if (error?.simulatedProcessTermination) throw error;
      journal.status = 'rolling-back';
      journal.errorCode = 'TRANSACTION_FAILURE';
      journal.updatedAt = new Date().toISOString();
      await atomicWriteJson(journalPath, journal).catch(() => {});
      let restored = false;
      try {
        await restoreJournal(root, stateRoot, journalPath, journal);
        restored = true;
      } finally {
        if (restored) await rm(transactionRoot, { recursive: true, force: true });
      }
      throw error;
    }
  }, options.coordinatorLock);
}

export async function inspectTransaction(journalPath) {
  const journal = await readJson(journalPath);
  const details = await Promise.all((journal.files ?? []).map(async (item) => ({
    ...item,
    stagedExists: typeof item.staged === 'string' ? await exists(item.staged) : false,
    backupExists: await exists(item.backup),
  })));
  return { ...journal, files: details };
}
