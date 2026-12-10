import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// FirstBrain's Kilo adapter for the harness-neutral Brain automation in `.brain/runtime/automation.mjs`.
// Everything Kilo-specific lives here: the plugin hooks, Kilo client message reads, isolated child
// sessions with every tool disabled, child cleanup, and Kilo command filtering.
//
// Since 1.0.0, child sessions are created only with the FirstBrain title prefix,
// but sessions titled with the pre-1.0 prefix (created before the upgrade) are still recognized as
// internal, and operational message bodies of either name are filtered, because Kilo sessions that
// span the upgrade contain both.
const PLUGIN_ID = 'firstbrain';
const VERSION = '1.0.0';
const INTERNAL_PREFIX = '__FIRSTBRAIN_INTERNAL__:';
const LEGACY_INTERNAL_PREFIX = '__KILO_BRAIN_INTERNAL__:';
const STATE_ROOT = path.join('.brain', 'runtime', 'state');
const HEALTH_FILE = path.join(STATE_ROOT, 'plugin-health.json');
const INSTALLATION_FILE = path.join(STATE_ROOT, 'installation.json');
const CLEANUP_FILE = path.join(STATE_ROOT, 'pending-cleanup.json');
const KILO_MANAGED_FILES = Object.freeze(['.kilo/kilo.json', '.kilo/plugin/firstbrain.js', '.kilo/plugin/firstbrain.mjs']);

// existingThreadIdCharacters bounds the summary model's list of every active thread ID;
// existingThreadCharacters bounds the full threads chosen as relevant to each chunk.
export const PLUGIN_LIMITS = Object.freeze({
  sourceCharacters: 24_000,
  injectedMemoryCharacters: 9_000,
  compactionCharacters: 6_000,
  compileSummaryCharacters: 48_000,
  compileBatchCharacters: 96_000,
  compileBatchesPerRun: 2,
  compileContextCharacters: 48_000,
  compileCatalogWarnCharacters: 900_000,
  compileCatalogCharacters: 1_350_000,
  existingThreadCharacters: 12_000,
  existingThreadIdCharacters: 48_000,
  internalSessionHistory: 512,
  compileOperations: 16,
  compileContextRequests: 16,
});

// Per-file caps inside the injected budgets; a file without a cap shares what remains. The rules cap
// fits a ~4 KB memory/rules.md, and the recency-ordered threads take the rest of the budget.
const INJECTED_FILE_CHARACTERS = Object.freeze({ 'profile.md': 1_500, 'rules.md': 4_500, 'recent-sessions.md': 2_500 });
const COMPACTION_FILE_CHARACTERS = Object.freeze({ 'recent-sessions.md': 2_500, 'threads.md': 2_500 });

const FIXED_TOOLS = Object.freeze([
  'apply_patch', 'background_process', 'batch', 'bash', 'codesearch', 'doom_loop', 'edit',
  'external_directory', 'fetch', 'glob', 'grep', 'kilo_local_recall', 'kilo_memory_recall',
  'kilo_memory_save', 'list', 'lsp', 'multiedit', 'patch', 'plan_enter', 'plan_exit',
  'question', 'read', 'semantic_search', 'skill', 'task', 'todoread', 'todowrite',
  'webfetch', 'websearch', 'write',
]);

class BrainError extends Error {
  constructor(code, stage, cause) {
    super(code);
    this.name = 'BrainError';
    this.code = code;
    this.stage = stage;
    this.cause = cause;
  }
}

// Runtime errors come from a different module, so classify by shape instead of class identity.
function isBrainError(error) {
  return error instanceof Error && error.name === 'BrainError' && typeof error.code === 'string';
}

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function modelReference(value, stage) {
  if (typeof value !== 'string') throw new BrainError('CONFIG_FAILURE', stage);
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) throw new BrainError('CONFIG_FAILURE', stage);
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

function clientFailure(error, stage) {
  if (isBrainError(error)) return error;
  const status = Number(error?.status ?? error?.response?.status ?? error?.error?.status);
  const description = String(error?.message ?? error?.error?.message ?? '').toLowerCase();
  if (status === 401 || status === 403 || /auth|credential|unauthori[sz]ed/.test(description)) return new BrainError('AUTH_FAILURE', stage, error);
  if (/model|provider/.test(description)) return new BrainError('MODEL_FAILURE', stage, error);
  return new BrainError('API_FAILURE', stage, error);
}

function responseData(response, stage) {
  if (response?.data !== undefined && response?.data !== null) return response.data;
  throw clientFailure(response?.error ?? new Error('Missing API response data.'), stage);
}

function safeUuid() {
  return typeof randomUUID === 'function' ? randomUUID() : randomBytes(16).toString('hex');
}

async function nativeNoReparse(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error('Managed path escapes root.');
  const parsed = path.parse(resolvedTarget);
  let current = parsed.root;
  for (const segment of resolvedTarget.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('Managed path contains a reparse point.');
    } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
  }
}

function eligibleText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string' && part.synthetic !== true && part.ignored !== true)
    .map((part) => part.text)
    .join('\n')
    .trim();
}

const OPERATIONAL_COMMANDS = new Set(['brain-compile', 'brain-checkpoint', 'brain-doctor']);
const COMPILE_RESULT_BODY = /^(?:FirstBrain|Kilo Brain) handled this compile request through its validated runtime: (?:executed \((?:persisted|no-content); \d+ generated paths?\)|no-op \([a-z0-9-]+\)|failed \(failed-[a-z0-9_]+\))\. Do not edit memory or knowledge files directly\.$/u;
function packageCommandName(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/^\//u, '').trim();
  return OPERATIONAL_COMMANDS.has(normalized) ? normalized : undefined;
}

function structuralOperationalEvidence(message) {
  const infoCommand = packageCommandName(message?.info?.command ?? message?.info?.commandName);
  if (infoCommand) return { command: infoCommand, result: message?.info?.type === 'command-result' || message?.info?.commandResult === true };
  for (const part of Array.isArray(message?.parts) ? message.parts : []) {
    if (!['command', 'command-result'].includes(part?.type) && part?.synthetic !== true) continue;
    const command = packageCommandName(part?.command ?? part?.name);
    if (command) return { command, result: part.type === 'command-result' || part.result === true };
  }
  return undefined;
}

function controlledOperationalBody(role, text) {
  const trimmed = text.trim();
  if (role === 'user') {
    if (/^\/brain-(?:compile|checkpoint|doctor)$/u.test(trimmed)) return true;
    if (COMPILE_RESULT_BODY.test(trimmed)) return true;
    if (/^The (?:FirstBrain|Kilo Brain) plugin intercepts this command through `command\.execute\.before`[\s\S]+recoverable knowledge-plus-ledger transactions\.$/u.test(trimmed)) return true;
    // The shipped /brain-compile body (.kilo/command/brain-compile.md), before and after the rename.
    if (/^The (?:FirstBrain|Kilo Brain) plugin intercepts this command and compiles through its validated runtime\.[\s\S]+suggest `\/brain-doctor`\.$/u.test(trimmed)) return true;
    if (/^The user explicitly requested a checkpoint\. From the vault root run:[\s\S]+mode-160000 gitlinks\.$/u.test(trimmed)) return true;
    if (/^Run this only because the user explicitly asked for a Brain-root checkpoint\.[\s\S]+do not repair it with other Git commands\.$/u.test(trimmed)) return true;
    if (/^Use the `brain-doctor` skill\. Run the installed (?:PowerShell doctor|doctor \(`node [^`\r\n]+`\)) in Verify mode\s+from the vault root[,\s(][\s\S]+specific\s+repair\.$/u.test(trimmed)) return true;
    return false;
  }
  if (role !== 'assistant') return false;
  if (COMPILE_RESULT_BODY.test(trimmed)) return true;
  if (/^CHECKPOINT (?:CREATED: [a-f0-9]{40,64} \((?:Manual|Automatic)\)|NO-OP: (?:selected paths are clean\.|automatic daily limit already used for \d{4}-\d{2}-\d{2}\.|automatic commit already exists for \d{4}-\d{2}-\d{2}\.))$/u.test(trimmed)) return true;
  return /^(?:FirstBrain|Kilo Brain) doctor verification\r?\nTarget: [^\r\n]+[\s\S]*\r?\nVERDICT: (?:HEALTHY|FAILED)$/u.test(trimmed);
}

function filteredMessages(messages) {
  let skipImmediateAssistant = false;
  return (Array.isArray(messages) ? messages : []).map((message, index) => {
    const role = ['user', 'assistant'].includes(message?.info?.role) ? message.info.role : undefined;
    const text = role ? eligibleText(message.parts) : '';
    const identity = typeof message?.info?.id === 'string' && message.info.id ? message.info.id : `index:${index}`;
    const structural = structuralOperationalEvidence(message);
    const operational = Boolean(structural) || controlledOperationalBody(role, text);
    const acknowledgement = role === 'assistant' && skipImmediateAssistant;
    if (role === 'user') skipImmediateAssistant = operational && !structural?.result;
    else if (role === 'assistant') skipImmediateAssistant = false;
    return {
      role: operational || acknowledgement ? undefined : role,
      text: operational || acknowledgement ? '' : text,
      messageDigest: digest(`${identity}:${role ?? 'other'}:${digest(text)}`),
    };
  });
}

function assertClient(context) {
  const session = context?.client?.session;
  if (typeof context?.directory !== 'string' || !context.directory || !session || typeof context?.client?.tool?.ids !== 'function') {
    throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'plugin-context');
  }
  for (const name of ['messages', 'create', 'prompt', 'delete']) {
    if (typeof session[name] !== 'function') throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', `session-${name}`);
  }
}

async function loadRuntime(root, override) {
  let runtime;
  try {
    runtime = override ? await override(root) : await import(pathToFileURL(path.join(root, '.brain', 'runtime', 'index.mjs')).href);
  } catch (error) {
    throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'runtime-load', error);
  }
  if (typeof runtime?.summarizeSession !== 'function' || runtime.PACKAGE_VERSION !== VERSION) {
    throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'runtime-load');
  }
  return runtime;
}

async function verifyStartup(root, context, runtime) {
  assertClient(context);
  const config = await runtime.verifyInstallation(root, runtime, { version: VERSION, requiredFiles: ['.kilo/kilo.json'] });
  let kiloConfig;
  try {
    kiloConfig = await runtime.readJson(path.join(root, '.kilo', 'kilo.json'));
  } catch (error) {
    throw new BrainError('CONFIG_FAILURE', 'startup-read', error);
  }
  if (kiloConfig?.share !== 'disabled' || kiloConfig?.snapshot !== false
    || kiloConfig?.lsp !== true || kiloConfig?.permission?.lsp !== 'allow') {
    throw new BrainError('CONFIG_FAILURE', 'kilo-project-configuration');
  }
  modelReference(config.models.summary, 'summary-model');
  modelReference(config.models.compile, 'compile-model');
  await runtime.verifyManagedFileHashes(root, runtime, KILO_MANAGED_FILES);
  return config;
}

async function installationId(state) {
  const target = path.join(state.root, INSTALLATION_FILE);
  return state.runtime.withFileLock(state.root, 'plugin-installation', async () => {
    const existing = await state.runtime.readJson(target, null);
    if (existing !== null) {
      if (existing?.schemaVersion !== 1 || typeof existing.installationId !== 'string' || !/^[a-zA-Z0-9-]{16,64}$/u.test(existing.installationId)) {
        throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'installation-identity');
      }
      return existing.installationId;
    }
    const id = safeUuid();
    await state.runtime.atomicWriteJson(target, { schemaVersion: 1, installationId: id });
    return id;
  });
}

/** True for a child-session title of this installation, under the FirstBrain or the pre-1.0 prefix. */
function isInternalTitle(state, title) {
  return typeof title === 'string' && state.internalPrefixes.some((prefix) => title.startsWith(prefix));
}

function rememberInternal(state, sessionID) {
  state.knownInternal.add(sessionID);
  if (state.knownInternal.size > state.limits.internalSessionHistory) state.knownInternal.delete(state.knownInternal.values().next().value);
}

async function sessionIsInternal(sessionID, state) {
  if (!sessionID) return false;
  if (state.activeInternal.has(sessionID) || state.knownInternal.has(sessionID)) return true;
  if (typeof state.context.client.session.get !== 'function') return false;
  try {
    const data = responseData(await state.context.client.session.get({ path: { id: sessionID }, query: { directory: state.root } }), 'session-get');
    const internal = isInternalTitle(state, data?.title);
    if (internal) rememberInternal(state, sessionID);
    return internal;
  } catch {
    return false;
  }
}

async function disabledTools(state) {
  let ids;
  try {
    ids = responseData(await state.context.client.tool.ids({ query: { directory: state.root } }), 'tool-ids');
  } catch (error) {
    throw new BrainError('TOOL_ENUMERATION_FAILURE', 'tool-ids', error);
  }
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new BrainError('TOOL_ENUMERATION_FAILURE', 'tool-ids');
  }
  return Object.fromEntries([...new Set([...FIXED_TOOLS, ...ids])].map((id) => [id, false]));
}

async function pendingCleanupState(state) {
  return state.runtime.readJson(path.join(state.root, CLEANUP_FILE), { schemaVersion: 1, sessions: {} });
}

async function recordPendingCleanup(state, sessionID) {
  await state.runtime.withFileLock(state.root, 'pending-cleanup', async () => {
    const current = await pendingCleanupState(state);
    await state.runtime.atomicWriteJson(path.join(state.root, CLEANUP_FILE), {
      schemaVersion: 1,
      sessions: {
        ...(current.sessions ?? {}),
        [sessionID]: { firstRecordedAt: current.sessions?.[sessionID]?.firstRecordedAt ?? state.clock().toISOString(), lastAttemptAt: state.clock().toISOString(), attempts: (current.sessions?.[sessionID]?.attempts ?? 0) + 1 },
      },
    });
  });
}

async function deleteChild(state, sessionID) {
  const deleted = responseData(await state.context.client.session.delete({ path: { id: sessionID }, query: { directory: state.root } }), 'session-delete');
  if (deleted !== true) throw new BrainError('CLEANUP_FAILURE', 'session-delete-result');
}

async function retryPendingCleanup(state) {
  await state.runtime.withFileLock(state.root, 'pending-cleanup', async () => {
    const current = await pendingCleanupState(state);
    const sessions = { ...(current.sessions ?? {}) };
    let failed = false;
    for (const sessionID of Object.keys(sessions)) {
      rememberInternal(state, sessionID);
      try {
        await deleteChild(state, sessionID);
        delete sessions[sessionID];
      } catch {
        failed = true;
        sessions[sessionID] = { ...sessions[sessionID], lastAttemptAt: state.clock().toISOString(), attempts: (sessions[sessionID].attempts ?? 0) + 1 };
      }
    }
    await state.runtime.atomicWriteJson(path.join(state.root, CLEANUP_FILE), { schemaVersion: 1, sessions });
    if (failed) throw new BrainError('CLEANUP_FAILURE', 'pending-cleanup');
  });
}

async function internalPrompt(state, kind, modelName, system, input) {
  const model = modelReference(modelName, `${kind}-model`);
  const tools = await disabledTools(state);
  let childID;
  let response;
  let primaryError;
  try {
    const created = responseData(await state.context.client.session.create({
      query: { directory: state.root },
      body: { title: `${state.internalPrefix}${kind}:${state.clock().getTime()}:${randomBytes(4).toString('hex')}` },
    }), 'session-create');
    if (typeof created?.id !== 'string' || !created.id) throw new BrainError('API_FAILURE', 'session-create');
    childID = created.id;
    state.activeInternal.add(childID);
    rememberInternal(state, childID);
    response = responseData(await state.context.client.session.prompt({
      path: { id: childID }, query: { directory: state.root },
      body: { model, system, tools, parts: [{ type: 'text', text: JSON.stringify(input) }] },
    }), 'session-prompt');
  } catch (error) {
    primaryError = clientFailure(error, error?.stage ?? 'session-prompt');
  }
  let cleanupError;
  if (childID) {
    try {
      await deleteChild(state, childID);
    } catch (error) {
      cleanupError = error;
      await recordPendingCleanup(state, childID);
    } finally {
      state.activeInternal.delete(childID);
    }
  }
  if (cleanupError) throw new BrainError('CLEANUP_FAILURE', primaryError ? `session-delete-after-${primaryError.code}` : 'session-delete', primaryError ?? cleanupError);
  if (primaryError) throw primaryError;
  return response;
}

// Model invoker supplied to the shared automation: one isolated, tool-less Kilo child session per call.
async function invokeModel(state, kind, system, input) {
  const modelName = kind === 'summary' ? state.config.models.summary : state.config.models.compile;
  const response = await internalPrompt(state, kind, modelName, system, input);
  return eligibleText(response?.parts);
}

async function processSession(sessionID, state) {
  if (!state.ready || !sessionID || await sessionIsInternal(sessionID, state)) return {};
  const sessionKey = digest(`session:${sessionID}`);
  try {
    return await state.runtime.summarizeSession(state, {
      sessionKey,
      eventPrefix: 'kilo',
      async loadMessages() {
        let response;
        try {
          response = await state.context.client.session.messages({ path: { id: sessionID }, query: { directory: state.root } });
        } catch (error) {
          throw clientFailure(error, 'session-messages');
        }
        return filteredMessages(responseData(response, 'session-messages'));
      },
    });
  } catch (error) {
    throw isBrainError(error) ? error : new BrainError('WRITE_FAILURE', 'session-processing', error);
  }
}

async function scavenge(state) {
  try {
    await retryPendingCleanup(state);
  } catch (error) {
    await state.recordFailure(error);
  }
  const list = state.context.client.session.list;
  if (typeof list !== 'function') return;
  try {
    const sessions = responseData(await list.call(state.context.client.session, { query: { directory: state.root } }), 'session-list');
    if (!Array.isArray(sessions)) return;
    const staleBefore = state.clock().getTime() - 60 * 60 * 1000;
    for (const session of sessions) {
      if (typeof session?.id !== 'string' || !isInternalTitle(state, session?.title) || state.activeInternal.has(session.id)) continue;
      const timestamp = Number(session.title.split(':').at(-2));
      if (!Number.isFinite(timestamp) || timestamp > staleBefore) continue;
      rememberInternal(state, session.id);
      try {
        await deleteChild(state, session.id);
      } catch {
        await recordPendingCleanup(state, session.id);
      }
    }
  } catch (error) {
    await state.recordFailure(clientFailure(error, 'session-scavenge'));
  }
}

const controllers = new WeakMap();

export function createFirstBrainServer(options = {}) {
  return async function server(context) {
    const root = path.resolve(context?.directory ?? '.');
    const state = {
      context, root, runtime: undefined, config: undefined, installationId: undefined, internalPrefix: undefined, internalPrefixes: [],
      ready: false, activeInternal: new Set(), knownInternal: new Set(),
      limits: Object.freeze({ ...PLUGIN_LIMITS, ...(options.limits ?? {}) }),
      clock: options.clock ?? (() => new Date()), checkpointOverride: options.checkpoint,
      checkpointOptions: options.checkpointOptions,
      queue: Promise.resolve(), lastFailure: undefined,
    };
    state.invoke = (kind, system, input) => invokeModel(state, kind, system, input);

    async function writeHealth(code, status, stage) {
      const value = { schemaVersion: 1, plugin: PLUGIN_ID, version: VERSION, status, code, stage, updatedAt: state.clock().toISOString(), lastFailure: state.lastFailure };
      try {
        const target = path.join(root, HEALTH_FILE);
        if (state.runtime) {
          await state.runtime.assertNoReparsePath(root, target);
          await state.runtime.atomicWriteJson(target, value);
        }
        else {
          await nativeNoReparse(root, target);
          await mkdir(path.dirname(target), { recursive: true });
          const temporary = `${target}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
          await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
          await rename(temporary, target);
        }
      } catch {
        console.error('[firstbrain] WRITE_FAILURE health-state');
      }
    }

    state.recordFailure = async (error) => {
      const safe = isBrainError(error) ? error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'unknown');
      state.lastFailure = { code: safe.code, stage: safe.stage, at: state.clock().toISOString() };
      await writeHealth(safe.code, state.ready ? 'degraded' : 'failed', safe.stage);
    };

    try {
      state.runtime = await loadRuntime(root, options.runtimeLoader);
      state.config = await verifyStartup(root, context, state.runtime);
      if (state.config.harnesses.kilo.enabled === true) {
        state.installationId = await installationId(state);
        state.internalPrefix = `${INTERNAL_PREFIX}${state.installationId}:`;
        state.internalPrefixes = [state.internalPrefix, `${LEGACY_INTERNAL_PREFIX}${state.installationId}:`];
        state.ready = true;
        await writeHealth('READY', 'healthy', 'startup');
      } else {
        await writeHealth('HARNESS_DISABLED', 'disabled', 'startup');
      }
    } catch (error) {
      await state.recordFailure(error);
    }

    function enqueue(operation, successStage) {
      state.queue = state.queue
        .then(async () => {
          let cleanupPending = false;
          try { await retryPendingCleanup(state); } catch (error) { cleanupPending = true; await state.recordFailure(error); }
          const result = await operation();
          return cleanupPending && !result?.pendingCode ? { ...result, pendingCode: 'CLEANUP_PENDING' } : result;
        })
        .then(async (result = {}) => {
          if (result.pendingCode) await writeHealth(result.pendingCode, 'pending', successStage);
          else await writeHealth('READY', 'healthy', successStage);
          return result;
        })
        .catch(async (error) => {
          const safe = isBrainError(error) ? error : new BrainError('PLUGIN_COMPATIBILITY_FAILURE', successStage);
          await state.recordFailure(safe);
          return { executed: false, reason: `failed-${safe.code.toLowerCase()}`, failed: true };
        });
      return state.queue;
    }

    const hooks = {
      event({ event } = {}) {
        if (event?.type !== 'session.idle' || !state.ready) return Promise.resolve();
        enqueue(() => processSession(event?.properties?.sessionID, state), 'idle');
        return Promise.resolve();
      },

      async 'experimental.chat.system.transform'(input = {}, output = {}) {
        if (!state.ready || await sessionIsInternal(input.sessionID, state)) return;
        try {
          const notice = await state.runtime.compileNotice(state);
          const memory = await state.runtime.boundedMemory(state, ['profile.md', 'rules.md', 'recent-sessions.md', 'threads.md'], state.limits.injectedMemoryCharacters, INJECTED_FILE_CHARACTERS);
          const context = [state.runtime.replyLanguageLine(state.config), notice.context, memory].filter(Boolean).join('\n\n');
          if (context) {
            if (!Array.isArray(output.system)) output.system = [];
            output.system.push(`FirstBrain curated Memory context (bounded; never a raw transcript):\n\n${context}`);
          }
        } catch (error) { await state.recordFailure(error); }
      },

      async 'experimental.session.compacting'(input = {}, output = {}) {
        if (!state.ready || await sessionIsInternal(input.sessionID, state)) return;
        try {
          const memory = await state.runtime.boundedMemory(state, ['recent-sessions.md', 'threads.md', 'rules.md'], state.limits.compactionCharacters, COMPACTION_FILE_CHARACTERS);
          if (memory) {
            if (!Array.isArray(output.context)) output.context = [];
            output.context.push(`FirstBrain generated continuity context (bounded):\n\n${memory}`);
          }
        } catch (error) { await state.recordFailure(error); }
      },

      async 'command.execute.before'(input = {}, output = {}) {
        if (input.command !== 'brain-compile') return;
        if (!Array.isArray(output?.parts)) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'brain-compile-command');
        if (!state.ready) throw new BrainError('PLUGIN_COMPATIBILITY_FAILURE', 'brain-compile-command');
        const result = await enqueue(() => state.runtime.forceCompile(state), 'forced-compile');
        output.parts.splice(0, output.parts.length, { type: 'text', text: state.runtime.compileResultLine(result) });
      },
    };

    controllers.set(hooks, state);
    if (state.ready) state.queue = state.queue.then(() => scavenge(state)).catch((error) => state.recordFailure(error));
    return hooks;
  };
}

export async function waitForFirstBrainQueue(hooks) {
  const state = controllers.get(hooks);
  if (!state) throw new TypeError('Hooks were not created by FirstBrain.');
  await state.queue;
}

export const server = createFirstBrainServer();
export default Object.freeze({ id: PLUGIN_ID, server });
