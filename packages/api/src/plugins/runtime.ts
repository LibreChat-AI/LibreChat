import { logger } from '@librechat/data-schemas';
import { createHash, randomUUID } from 'node:crypto';
import { executeHooks, HookRegistry } from '@librechat/agents';
import type { HookEvent, HookOutput } from '@librechat/agents';
import type { PluginNote } from 'librechat-data-provider';
import type {
  PluginHookExecutionRequest,
  PluginHookRuntimeContext,
  PluginHookCapabilities,
  PluginHookExecutor,
  PluginHookHandler,
  ServerNames,
  SubmissionCheck,
  SubmissionChecker,
  SubmissionPlugins,
  PluginAnswer,
  GuardFailure,
  SessionStart,
  PluginHookSourceOptions,
  PortableHookEvent,
  PortableHookPlugin,
  PortableHookSettings,
} from '~/agents/hooks';
import type { ToolNames } from '~/agents/hitl/names';
import type { PluginHookOnceStore } from './once';
import type { LoadedPlugin } from './types';
import {
  commandExecutorCapabilities,
  createGuardFailureRule,
  AGENT_FOLDER,
  createCommandExecutor,
  getHookLimitMs,
  askPortableHooks,
  getPortableLimitMs,
  startPortableHooks,
  getCommandShellIssue,
  registerPluginHooks,
  registerPortableHooks,
  findFittingName,
  judgeSubmission,
} from '~/agents/hooks';
import { getDeploymentPluginRegistry } from './deployment';
import { DEPLOYMENT_PLUGIN_HOOKS_ENV } from './constants';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getPluginHookOnceStore } from './once';
import { isEnabled } from '~/utils/common';

const KEY_SEPARATOR = '\u0000';

/**
 * Compact stable digest of a handler declaration. The declaration indexes
 * already identify the handler positionally; this distinguishes an edited
 * handler at the same position without storing its full body — commands run
 * to 32 KB and may carry 256 similarly sized args, which would otherwise be
 * copied into every retained conversation scope.
 */
function handlerIdentity(handler: PluginHookHandler): string {
  const canonical = JSON.stringify(
    Object.entries(handler).sort(([left], [right]) => left.localeCompare(right)),
  );
  return createHash('sha256').update(canonical).digest('base64url').slice(0, 22);
}

/** Conversation scope: caller-supplied session ids cannot collide across principals. */
function onceScope(userId: string | undefined, sessionId: string): string {
  return [userId ?? '', sessionId].join(KEY_SEPARATOR);
}

function onceKey(pluginId: string, request: PluginHookExecutionRequest): string {
  return [
    pluginId,
    request.sourceEvent,
    /** SessionStart dedupes per lifecycle source: startup must not suppress resume. */
    request.payload.source ?? '',
    String(request.groupIndex),
    String(request.handlerIndex),
    handlerIdentity(request.handler),
  ].join(KEY_SEPARATOR);
}

/**
 * Hook registration is per-run, so the runtime's own SessionStart and `once`
 * dedup only spans one run. The once store extends both across runs of the
 * same conversation (see `once.ts` for the store's ownership and eviction
 * contract). Keys carry the declaration position and handler identity so one
 * handler firing never suppresses a sibling declared on the same event.
 * Suppression happens in `shouldExecute` — before the runtime's per-input
 * dedup slot is claimed — so a spent declaration never shadows an identical
 * handler declared under an overlapping matcher.
 */
function withOnceDedup(
  pluginId: string,
  userId: string | undefined,
  executor: PluginHookExecutor,
  /** Whether the hook has yet to run. By default that also records that it did. */
  isDue: PluginHookOnceStore['markOnce'] = (scope, key) =>
    getPluginHookOnceStore().markOnce(scope, key),
): PluginHookExecutor {
  return {
    capabilities: executor.capabilities,
    shouldExecute(request): boolean | Promise<boolean> {
      const oncePerSession =
        request.sourceEvent === 'SessionStart' || request.handler.once === true;
      if (!oncePerSession) {
        return true;
      }
      const first = isDue(
        onceScope(userId, request.payload.session_id),
        onceKey(pluginId, request),
      );
      if (first instanceof Promise) {
        return first.catch((error) => {
          /** A failed store lookup fails open — over-firing is the store's documented direction. */
          logger.warn(`[pluginHooks] Once-store lookup failed for plugin "${pluginId}"`, error);
          return true;
        });
      }
      return first;
    },
    execute(request, signal): HookOutput | Promise<HookOutput> {
      return executor.execute(request, signal);
    },
  };
}

/**
 * Capabilities handed to plugin loading when the operator has opted in to
 * hook execution via `DEPLOYMENT_PLUGIN_HOOKS`. Undefined (the default) keeps
 * hook documents parsed-but-inert, with the existing "not executed" warning.
 */
export function getDeploymentPluginHookCapabilities(
  env: NodeJS.ProcessEnv = process.env,
): PluginHookCapabilities | undefined {
  if (!isEnabled(env[DEPLOYMENT_PLUGIN_HOOKS_ENV])) {
    return undefined;
  }
  const shellIssue = getCommandShellIssue(env);
  if (shellIssue !== undefined) {
    logger.error(`[pluginHooks] ${DEPLOYMENT_PLUGIN_HOOKS_ENV} is enabled: ${shellIssue}`);
  }
  return commandExecutorCapabilities;
}

const isSubmission = (event: HookEvent | undefined): boolean => event === 'UserPromptSubmit';
/** Messages are checked where they come in, before a run exists. */
const isRunEvent = (event: HookEvent | undefined): boolean => !isSubmission(event);

function getExecutableHookPlugins(
  handles: (event: HookEvent | undefined) => boolean = isRunEvent,
): LoadedPlugin[] {
  return getDeploymentPluginRegistry()
    .list()
    .filter((plugin) =>
      plugin.hooks?.plan.entries.some(
        ({ status, targetEvent }) => status === 'ready' && handles(targetEvent),
      ),
    );
}

/** A plugin as its portable hooks need it, if it has one for one of these events. */
function readPortable(
  { manifest, root, dataDirectory, portableHooks: hooks }: LoadedPlugin,
  ...events: PortableHookEvent[]
): PortableHookPlugin | undefined {
  return hooks !== undefined && dataDirectory !== undefined && events.some((event) => hooks[event])
    ? { id: manifest.name, root, dataDirectory, hooks }
    : undefined;
}

const getPortablePlugins = (...events: PortableHookEvent[]): PortableHookPlugin[] =>
  getDeploymentPluginRegistry()
    .list()
    .flatMap((plugin) => readPortable(plugin, ...events) ?? []);

const PORTABLE_RUN_EVENTS = ['PreToolUse', 'PostToolUse', 'Stop'] as const;

const portableSettings = (sessionId: string): PortableHookSettings => ({
  context: { sessionId, cwd: AGENT_FOLDER },
  timeoutMs: getDeploymentPluginRegistry().hookTimeoutMs,
});

export const getDeploymentPluginFingerprint = (): string =>
  getDeploymentPluginRegistry().fingerprint();

export const requiresDeploymentPluginGuards = (): boolean =>
  getDeploymentPluginRegistry().requireGuards;

export function hasDeploymentPluginHooks(): boolean {
  return (
    getExecutableHookPlugins().length > 0 || getPortablePlugins(...PORTABLE_RUN_EVENTS).length > 0
  );
}

const serversFor =
  (plugin: LoadedPlugin): ServerNames =>
  (server) =>
    getDeploymentPluginRegistry().serverNames(plugin.manifest.name, server);

/** Whether any executable deployment-plugin hook can return a tool decision. */
export function hasDeploymentPluginToolApprovalHooks(toolNames?: readonly string[]): boolean {
  /** Portable guards are asked about every tool. */
  if (getPortablePlugins('PreToolUse').length > 0) {
    return true;
  }
  return getExecutableHookPlugins().some((plugin) =>
    plugin.hooks?.plan.entries.some((entry) => {
      if (entry.status !== 'ready' || entry.targetEvent !== 'PreToolUse') {
        return false;
      }
      return (
        toolNames == null ||
        findFittingName(entry.matcher, toolNames, serversFor(plugin)) !== undefined
      );
    }),
  );
}

export interface RegisterDeploymentPluginHooksOptions {
  registry: HookRegistry;
  context?: PluginHookRuntimeContext;
  /**
   * Whether the run has a HITL approval surface (checkpointer + resume route).
   * Off by default: without it a plugin's `ask` decision is tightened to
   * `deny`, since an un-resumable interrupt would strand the run.
   */
  askDecisionSupported?: boolean;
  names?: ToolNames;
  profiler?: PluginHookSourceOptions['profiler'];
  readEarlier?: PluginHookSourceOptions['readEarlier'];
  canContinue?: boolean;
}

/**
 * Registers every loaded deployment plugin's ready hooks onto a run's hook
 * registry. Called once per run from the run-construction seam; the registry
 * (and with it every registration) is garbage-collected with the run.
 * Returns the number of handlers registered.
 */
export function registerDeploymentPluginHooks(
  options: RegisterDeploymentPluginHooksOptions,
): number {
  const sessionId = options.context?.sessionId;
  if (sessionId !== undefined) {
    /**
     * Refreshes the conversation's once-state retention on every run, so even
     * rarely-matching `once` handlers keep their keys while the conversation
     * stays active. A failed refresh only risks earlier eviction, so an async
     * store's rejection is logged rather than failing run construction.
     */
    const touched = getPluginHookOnceStore().touch(onceScope(options.context?.userId, sessionId));
    if (touched instanceof Promise) {
      touched.catch((error) => logger.warn('[pluginHooks] Once-store touch failed', error));
    }
  }
  const judgeFailure = createGuardFailureRule({
    onGuardFailure: getDeploymentPluginRegistry().onGuardFailure,
    canAsk: options.askDecisionSupported === true,
  });
  /** The reason is read by people, so it has the name they know. */
  const onGuardFailure: typeof judgeFailure = (failure) => {
    const failed = getDeploymentPluginRegistry()
      .list()
      .find(({ manifest }) => manifest.name === failure.plugin);
    return judgeFailure(failed ? { ...failure, plugin: shownName(failed) } : failure);
  };
  let registered = registerPortableHooks({
    ...portableSettings(sessionId ?? randomUUID()),
    plugins: getPortablePlugins(...PORTABLE_RUN_EVENTS),
    readEarlier: options.readEarlier,
    canContinue: options.canContinue,
    clientToolNames: options.context?.clientToolNames,
    registry: options.registry,
    profiler: options.profiler,
    onGuardFailure,
  });
  for (const plugin of getExecutableHookPlugins()) {
    const document = plugin.hooks?.document;
    const plan = plugin.hooks?.plan;
    const pluginData = plugin.dataDirectory;
    if (document === undefined || plan === undefined || pluginData === undefined) {
      continue;
    }
    const pluginId = plugin.manifest.name;
    const executor = withOnceDedup(
      pluginId,
      options.context?.userId,
      createCommandExecutor({
        pluginRoot: plugin.root,
        pluginData,
        allowAskDecision: options.askDecisionSupported === true,
      }),
    );
    try {
      const registration = registerPluginHooks({
        pluginId,
        registry: options.registry,
        document,
        /** Load-time plan, computed with the same static executor capabilities. */
        plan,
        executor,
        /**
         * The caller's working directory passes through untouched: payload
         * `cwd` reports the run's session context, which a guard may use to
         * resolve relative tool paths. The plugin's own installation path
         * reaches commands as `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`, and the
         * executor separately runs each process from that directory.
         */
        context: options.context,
        names: options.names,
        servers: serversFor(plugin),
        onGuardFailure,
        handles: isRunEvent,
      });
      registered += registration.registered;
    } catch (error) {
      logger.error(`[pluginHooks] Failed to register hooks for plugin "${pluginId}"`, error);
    }
  }
  return registered;
}

/** What people read. */
const shownName = ({ manifest }: LoadedPlugin): string => manifest.displayName || manifest.name;

/** Beside the limits of the hooks themselves: for starting them and for the way there and back. */
const SUBMISSION_GRACE_MS = 10_000;

const getSubmissionReaders = (): LoadedPlugin[] => {
  const own = new Set(getExecutableHookPlugins(isSubmission));
  return getDeploymentPluginRegistry()
    .list()
    .filter((plugin) => own.has(plugin) || readPortable(plugin, 'UserPromptSubmit') !== undefined);
};

export function getSubmissionPlugins(): SubmissionPlugins | undefined {
  const plugins = getSubmissionReaders();
  if (plugins.length === 0) {
    return undefined;
  }
  const { hookTimeoutMs, onGuardFailure } = getDeploymentPluginRegistry();
  let limitMs = 0;
  const unanswered = plugins.map((plugin): PluginAnswer => {
    const failures: Array<PluginAnswer['failures'][number]> = (
      plugin.hooks?.plan.entries ?? []
    ).flatMap((entry) => {
      if (entry.status !== 'ready' || !isSubmission(entry.targetEvent)) {
        return [];
      }
      limitMs = Math.max(limitMs, getHookLimitMs(entry));
      return [{ demand: entry.handler.onFailure }];
    });
    for (const _handler of plugin.portableHooks?.UserPromptSubmit ?? []) {
      limitMs = Math.max(limitMs, getPortableLimitMs(hookTimeoutMs));
      failures.push({});
    }
    return { plugin: shownName(plugin), failures, notes: [] };
  });
  return { unanswered, limitMs: limitMs + SUBMISSION_GRACE_MS, onGuardFailure };
}

/** What the portable hooks of a plugin say about a message. */
async function askPortable(
  loaded: LoadedPlugin,
  { prompt, sessionId }: SubmissionCheck,
  signal: AbortSignal,
): Promise<Omit<PluginAnswer, 'plugin'>> {
  const plugin = readPortable(loaded, 'UserPromptSubmit');
  const failures: Array<PluginAnswer['failures'][number]> = [];
  const notes: string[] = [];
  let refusal: string | undefined;
  if (plugin !== undefined) {
    const settings = portableSettings(sessionId);
    for (const result of await askPortableHooks(plugin, prompt, settings, signal)) {
      if (!result.ok) {
        failures.push(result.error.code === 'timed_out' ? { slow: true } : {});
      } else if (result.answer && 'decision' in result.answer) {
        refusal ??= result.answer.reason;
      } else if (result.answer) {
        notes.push(result.answer.additional_context);
      }
    }
  }
  return { failures, notes, ...(refusal !== undefined && { refusal }) };
}

/** Asks every plugin that reads messages, all at once, and folds their answers. */
export const checkPluginSubmission: SubmissionChecker = async (check, signal) => {
  const { prompt, sessionId, userId, canAsk, sendUnchecked } = check;
  const once: Array<[scope: string, key: string]> = [];
  const askOwn = async (plugin: LoadedPlugin): Promise<Omit<PluginAnswer, 'plugin'>> => {
    const { hooks, dataDirectory, root } = plugin;
    const name = plugin.manifest.name;
    if (hooks === undefined || dataDirectory === undefined) {
      return { failures: [], notes: [] };
    }
    const failures: GuardFailure[] = [];
    const due: typeof once = [];
    const registry = new HookRegistry();
    registerPluginHooks({
      registry,
      pluginId: name,
      document: hooks.document,
      plan: hooks.plan,
      handles: isSubmission,
      context: { sessionId, userId },
      onGuardFailure: (failure) => {
        failures.push(failure);
        return {};
      },
      executor: withOnceDedup(
        name,
        userId,
        createCommandExecutor({ pluginRoot: root, pluginData: dataDirectory }),
        async (scope, key) => {
          due.push([scope, key]);
          return !(await getPluginHookOnceStore().has(scope, key));
        },
      ),
    });
    const { decision, reason, preventContinuation, stopReason, additionalContexts } =
      await executeHooks({
        signal,
        registry,
        sessionId,
        input: { hook_event_name: 'UserPromptSubmit', runId: sessionId, prompt },
      });
    if (failures.length === 0) {
      once.push(...due);
    }
    const refused = decision === 'deny' || preventContinuation === true;
    return {
      failures,
      notes: additionalContexts,
      ...(refused && { refusal: reason ?? stopReason ?? '' }),
    };
  };
  const answers = await Promise.all(
    getSubmissionReaders().map(async (plugin): Promise<PluginAnswer> => {
      const [own, portable] = await Promise.all([
        askOwn(plugin),
        askPortable(plugin, check, signal),
      ]);
      const refusal = own.refusal ?? portable.refusal;
      return {
        plugin: shownName(plugin),
        notes: [...own.notes, ...portable.notes],
        failures: [...own.failures, ...portable.failures],
        ...(refusal !== undefined && { refusal }),
      };
    }),
  );
  signal.throwIfAborted();
  const { onGuardFailure } = getDeploymentPluginRegistry();
  const verdict = judgeSubmission(answers, { canAsk, sendUnchecked, onGuardFailure });
  if (verdict.ok) {
    /**
     * Only now, and only for programs that answered: neither a message that is refused, nor one
     * that is still being read, nor one sent without its check may spare the next one.
     */
    const store = getPluginHookOnceStore();
    await Promise.all(once.map(async ([scope, key]) => store.markOnce(scope, key))).catch((error) =>
      logger.warn('[pluginHooks] Could not record that a hook ran', getSafeErrorMetadata(error)),
    );
  }
  return verdict;
};

export const startsDeploymentPluginSessions = (): boolean =>
  getPortablePlugins('SessionStart').length > 0;

/** Runs the portable `SessionStart` hooks. Those of LibreChat's own format run with each run. */
export async function startDeploymentPluginSession({
  sessionId,
  isDue,
}: SessionStart): Promise<PluginNote[]> {
  const plugins = getDeploymentPluginRegistry()
    .list()
    .flatMap((plugin) => {
      const portable = readPortable(plugin, 'SessionStart');
      return portable ? [{ portable, name: shownName(plugin) }] : [];
    });
  if (plugins.length === 0 || !(await isDue())) {
    return [];
  }
  const settings = portableSettings(sessionId);
  const notes = await Promise.all(
    plugins.map(async ({ portable, name }) => {
      const texts = await startPortableHooks(portable, settings);
      return texts.map((text) => ({ plugin: name, text }));
    }),
  );
  return notes.flat();
}
