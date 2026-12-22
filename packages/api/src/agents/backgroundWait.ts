/**
 * @fileoverview Bounded server-side wait for `check_background_task`.
 *
 * `wait_s` holds a poll until its task settles (or, without an id, until any task
 * that was running when the wait began settles), the deadline passes, or the run
 * is aborted. The wait itself only reads: the ordinary poll that follows still
 * performs every result claim and delivery arbitration, so the payload is the one
 * an instant poll returns, plus `timed_out`.
 *
 * A task in this process's registry wakes the wait through its settle event. A
 * task this process does not hold (a subagent or ordinary tool on another
 * replica) is re-read with bounded backoff through non-claiming reads only.
 *
 * @module packages/api/src/agents/backgroundWait
 */

import { logger } from '@librechat/data-schemas';
import { AGENT_BACKGROUND_MAX_WAIT_MS_DEFAULT } from 'librechat-data-provider';
import type { SubagentTaskConfig, SubagentTaskSnapshot } from '@librechat/agents';
import type { PendingBackgroundCompletionControls } from './backgroundCompletion';
import type { BackgroundTaskRegistryClass } from './background';
import { coerceArgsObject, routedSubagentStore, runCheckBackgroundTask } from './background';

/** Re-read interval bounds for tasks whose settlement this process cannot observe. */
const PROBE_INITIAL_MS = 500;
const PROBE_MAX_MS = 5_000;
/** Retry bounds for a settled result whose receipt is still being made durable. */
const PERSISTING_INITIAL_MS = 250;
const PERSISTING_MAX_MS = 2_000;

/** Reads the live flag; a direct `signal?.aborted` check stays narrowed across an `await`. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export type CheckBackgroundTaskParams = Parameters<typeof runCheckBackgroundTask>[0];

export type BackgroundWaitOutcome = 'ready' | 'timed_out' | 'aborted';

/** The process-local task registry the wait reads and subscribes to; supplied by the host. */
export type BackgroundWaitRegistry = Pick<
  BackgroundTaskRegistryClass,
  'get' | 'list' | 'onSettled'
>;

/** Reads `wait_s`. Absent or non-positive means no wait; the cap clamps the rest. */
export function parseBackgroundWait(
  args: Record<string, unknown>,
  maxWaitMs: number,
): { waitMs: number } | { error: string } {
  const raw = args.wait_s;
  if (raw == null || raw === '') {
    return { waitMs: 0 };
  }
  const seconds = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    return { error: 'wait_s must be a number of seconds.' };
  }
  const action = typeof args.action === 'string' && args.action !== '' ? args.action : 'poll';
  if (action !== 'poll' && seconds > 0) {
    return { error: 'wait_s applies only to poll; omit it for control actions.' };
  }
  return { waitMs: Math.max(0, Math.min(Math.round(seconds * 1000), Math.max(0, maxWaitMs))) };
}

interface WaitProbe {
  /** True while the awaited task (or every awaited task) is still running. */
  pending: () => Promise<boolean>;
  /** Whether some awaited task can only be observed by re-reading. */
  polled: boolean;
}

interface WaitSources {
  registry: BackgroundWaitRegistry;
  userId: string;
  conversationId: string;
  subagentTasks?: SubagentTaskConfig;
  pendingCompletions?: Pick<PendingBackgroundCompletionControls, 'list'>;
}

async function listSubagents(
  config: SubagentTaskConfig,
  routed: boolean,
): Promise<SubagentTaskSnapshot[]> {
  const store = routed ? routedSubagentStore(config.store) : undefined;
  return store == null ? config.store.list(config.scopeId) : store.listTasks(config.scopeId);
}

/** Durable completions this process does not hold, still running elsewhere. */
async function remoteRunningIds(
  sources: WaitSources,
  localIds: ReadonlySet<string>,
): Promise<Set<string>> {
  if (sources.pendingCompletions == null) {
    return new Set();
  }
  const durable = await sources.pendingCompletions.list({
    userId: sources.userId,
    conversationId: sources.conversationId,
  });
  return new Set(
    durable.completions
      .filter((completion) => completion.result == null && !localIds.has(completion.taskId))
      .map((completion) => completion.taskId),
  );
}

function localRunning(sources: WaitSources, taskId: string): boolean {
  return sources.registry.get(sources.userId, sources.conversationId, taskId)?.status === 'running';
}

async function probeTask(sources: WaitSources, taskId: string): Promise<WaitProbe | undefined> {
  const local = sources.registry.get(sources.userId, sources.conversationId, taskId);
  if (local != null) {
    return local.status === 'running'
      ? { pending: async () => localRunning(sources, taskId), polled: false }
      : undefined;
  }
  const subagents = sources.subagentTasks;
  if (subagents != null) {
    const owned = subagents.store.get(subagents.scopeId, taskId);
    if (owned != null) {
      return owned.status === 'running'
        ? {
            pending: async () =>
              subagents.store.get(subagents.scopeId, taskId)?.status === 'running',
            polled: true,
          }
        : undefined;
    }
    if (routedSubagentStore(subagents.store) != null) {
      const listed = (await listSubagents(subagents, true)).find((task) => task.taskId === taskId);
      if (listed != null) {
        return listed.status === 'running'
          ? {
              pending: async () =>
                (await listSubagents(subagents, true)).some(
                  (task) => task.taskId === taskId && task.status === 'running',
                ),
              polled: true,
            }
          : undefined;
      }
    }
  }
  const empty = new Set<string>();
  if ((await remoteRunningIds(sources, empty)).has(taskId)) {
    return {
      pending: async () => (await remoteRunningIds(sources, empty)).has(taskId),
      polled: true,
    };
  }
  return undefined;
}

/** Waits on the tasks running now: one settling ends the wait. */
async function probeAny(sources: WaitSources): Promise<WaitProbe | undefined> {
  const localTasks = sources.registry.list(sources.userId, sources.conversationId);
  const localIds = new Set(localTasks.map((task) => task.id));
  const ordinary = localTasks.filter((task) => task.status === 'running').map((task) => task.id);

  const subagents = sources.subagentTasks;
  let routed = subagents != null && routedSubagentStore(subagents.store) != null;
  let running: string[] = [];
  if (subagents != null) {
    let snapshots: SubagentTaskSnapshot[];
    try {
      snapshots = await listSubagents(subagents, routed);
    } catch (error) {
      logger.warn('[background] Waiting without cross-replica subagents:', error);
      routed = false;
      snapshots = await listSubagents(subagents, false);
    }
    running = snapshots.filter((task) => task.status === 'running').map((task) => task.taskId);
  }

  let remote = new Set<string>();
  try {
    remote = await remoteRunningIds(sources, localIds);
  } catch (error) {
    logger.warn('[background] Waiting without undelivered completions:', error);
  }

  if (ordinary.length === 0 && running.length === 0 && remote.size === 0) {
    return undefined;
  }
  const subagentIds = new Set(running);
  return {
    polled: subagentIds.size > 0 || remote.size > 0,
    pending: async () => {
      if (!ordinary.every((taskId) => localRunning(sources, taskId))) {
        return false;
      }
      if (subagents != null && subagentIds.size > 0) {
        const still = (await listSubagents(subagents, routed)).filter(
          (task) => task.status === 'running' && subagentIds.has(task.taskId),
        );
        if (still.length < subagentIds.size) {
          return false;
        }
      }
      if (remote.size > 0) {
        const still = await remoteRunningIds(sources, localIds);
        if ([...remote].some((taskId) => !still.has(taskId))) {
          return false;
        }
      }
      return true;
    },
  };
}

/** A bounded read that the deadline or an abort ended first. */
const INTERRUPTED: unique symbol = Symbol('interrupted');

/**
 * One wake-up channel for a whole wait: subscribed before the first state read, so a
 * settle or abort that lands while a read is in flight is latched and ends the next
 * sleep at once instead of being missed.
 */
class Wake {
  private latched = false;
  private release: (() => void) | undefined;
  private readonly unsubscribe: () => void;
  private readonly signals: AbortSignal[];

  constructor(sources: WaitSources, signals: Array<AbortSignal | undefined>) {
    this.signals = signals.filter((signal): signal is AbortSignal => signal != null);
    this.unsubscribe = sources.registry.onSettled(
      sources.userId,
      sources.conversationId,
      this.fire,
    );
    for (const signal of this.signals) {
      signal.addEventListener('abort', this.fire, { once: true });
    }
  }

  private readonly fire = (): void => {
    this.latched = true;
    this.release?.();
  };

  /** Resolves after `ms`, or at once when something fired since the last sleep. */
  sleep(ms: number): Promise<void> {
    if (this.latched || this.signals.some((signal) => signal.aborted)) {
      this.latched = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.release = undefined;
        this.latched = false;
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.release = done;
    });
  }

  /**
   * Settles with `read`, or with `INTERRUPTED` at `deadline` or when a signal aborts:
   * a slow listing cannot hold the wait past its deadline or delay a stop. An
   * abandoned read runs to completion unobserved; it only reads.
   */
  bound<T>(read: Promise<T>, deadline: number): Promise<T | typeof INTERRUPTED> {
    return new Promise((resolve, reject) => {
      const interrupt = (): void => {
        cleanup();
        resolve(INTERRUPTED);
      };
      const timer = setTimeout(interrupt, Math.max(0, deadline - Date.now()));
      const cleanup = (): void => {
        clearTimeout(timer);
        for (const signal of this.signals) {
          signal.removeEventListener('abort', interrupt);
        }
      };
      for (const signal of this.signals) {
        signal.addEventListener('abort', interrupt, { once: true });
      }
      if (this.signals.some((signal) => signal.aborted)) {
        interrupt();
      }
      read.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(error);
        },
      );
    });
  }

  close(): void {
    this.release?.();
    this.unsubscribe();
    for (const signal of this.signals) {
      signal.removeEventListener('abort', this.fire);
    }
  }
}

/**
 * Waits up to `waitMs` for `taskId` (or, without one, any task running now) to
 * leave `running`. `signal` is the run's abort and steer signal; `shutdownSignal`
 * ends the wait early without counting as an abort. An unknown id or a failed
 * read ends the wait as `ready`, leaving the ordinary poll to report the state.
 */
export async function waitForBackgroundTask(
  params: WaitSources & {
    taskId?: string;
    waitMs: number;
    signal?: AbortSignal;
    shutdownSignal?: AbortSignal;
  },
): Promise<BackgroundWaitOutcome> {
  const { signal, shutdownSignal } = params;
  const deadline = Date.now() + params.waitMs;
  if (isAborted(signal)) {
    return 'aborted';
  }
  const wake = new Wake(params, [signal, shutdownSignal]);
  const interrupted = (): BackgroundWaitOutcome => (isAborted(signal) ? 'aborted' : 'timed_out');
  try {
    let probe: WaitProbe | undefined;
    try {
      const initial = await wake.bound(
        params.taskId == null ? probeAny(params) : probeTask(params, params.taskId),
        deadline,
      );
      if (initial === INTERRUPTED) {
        return interrupted();
      }
      probe = initial;
    } catch (error) {
      logger.warn('[background] Could not read task state to wait on; polling instead:', error);
      probe = undefined;
    }
    let interval = PROBE_INITIAL_MS;
    while (probe != null) {
      if (isAborted(signal)) {
        return 'aborted';
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || isAborted(shutdownSignal)) {
        return 'timed_out';
      }
      await wake.sleep(probe.polled ? Math.min(interval, remaining) : remaining);
      if (isAborted(signal)) {
        return 'aborted';
      }
      /** A local check is free; a remote listing is not started once the deadline passed. */
      if (probe.polled && Date.now() >= deadline) {
        return 'timed_out';
      }
      try {
        const pending = await wake.bound(probe.pending(), deadline);
        if (pending === INTERRUPTED) {
          return interrupted();
        }
        if (!pending) {
          probe = undefined;
        }
      } catch (error) {
        logger.warn('[background] Task state read failed while waiting; polling instead:', error);
        probe = undefined;
      }
      interval = Math.min(interval * 2, PROBE_MAX_MS);
    }
    /** A stop or steer that landed during the last read still wins over readiness. */
    return isAborted(signal) ? 'aborted' : 'ready';
  } finally {
    wake.close();
  }
}

function statusOf(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed != null && typeof parsed === 'object' && 'status' in parsed
      ? String(parsed.status)
      : undefined;
  } catch {
    return undefined;
  }
}

function withTimedOut(content: string, timedOut: boolean): string {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return content;
    }
    return JSON.stringify({ ...parsed, timed_out: timedOut });
  } catch {
    return content;
  }
}

/**
 * Runs a `check_background_task` call, first waiting when it carries `wait_s`.
 * `admit` runs once the wait is over and before anything can claim a result:
 * until then a steer may interrupt the call. An aborted wait returns
 * `{ aborted: true }` without polling, and so does one that ends while a settled result is
 * still persisting, so nothing is claimed for a turn that ends.
 */
export async function checkBackgroundTask(
  params: CheckBackgroundTaskParams & {
    /** The process-local registry `runCheckBackgroundTask` reads. */
    registry: BackgroundWaitRegistry;
    maxWaitMs?: number;
    signal?: AbortSignal;
    shutdownSignal?: AbortSignal;
    admit?: () => void;
  },
): Promise<{ aborted: true } | { aborted: false; content: string }> {
  const {
    registry,
    maxWaitMs = AGENT_BACKGROUND_MAX_WAIT_MS_DEFAULT,
    signal,
    shutdownSignal,
    admit,
  } = params;
  const args = coerceArgsObject(params.args) ?? {};
  const wait = parseBackgroundWait(args, maxWaitMs);
  if ('error' in wait) {
    admit?.();
    return {
      aborted: false,
      content: JSON.stringify({ status: 'invalid', message: wait.error }),
    };
  }
  if (wait.waitMs <= 0) {
    admit?.();
    return { aborted: false, content: await runCheckBackgroundTask(params) };
  }

  const deadline = Date.now() + wait.waitMs;
  const rawId = args.background_task_id;
  const taskId = typeof rawId === 'string' && rawId.trim() !== '' ? rawId.trim() : undefined;
  const outcome = await waitForBackgroundTask({
    registry,
    userId: params.userId,
    conversationId: params.conversationId,
    subagentTasks: params.subagentTasks,
    pendingCompletions: params.pendingCompletions,
    taskId,
    waitMs: wait.waitMs,
    signal,
    shutdownSignal,
  });
  if (outcome === 'aborted' || isAborted(signal)) {
    return { aborted: true };
  }
  admit?.();
  let content = await runCheckBackgroundTask(params);
  /** A just-settled result can still be on its way to its durable receipt; the
   * same tool-call id makes the re-poll an idempotent replay of this one. */
  let delay = PERSISTING_INITIAL_MS;
  let persisting = taskId != null && statusOf(content) === 'result_persisting';
  const wake = new Wake({ ...params, registry }, [signal, shutdownSignal]);
  try {
    while (persisting && Date.now() + delay < deadline && !isAborted(shutdownSignal)) {
      await wake.sleep(delay);
      if (isAborted(signal)) {
        break;
      }
      content = await runCheckBackgroundTask(params);
      persisting = statusOf(content) === 'result_persisting';
      delay = Math.min(delay * 2, PERSISTING_MAX_MS);
    }
  } finally {
    wake.close();
  }
  /** Nothing was claimed while the result was still persisting; a result that did arrive was. */
  if (persisting && isAborted(signal)) {
    return { aborted: true };
  }
  return { aborted: false, content: withTimedOut(content, outcome === 'timed_out' || persisting) };
}
