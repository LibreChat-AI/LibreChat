import { logger } from '@librechat/data-schemas';
import type { Server } from 'http';

/** Container stop grace must exceed this: see `terminationGracePeriodSeconds` in the Helm chart's
 *  values.yaml and `stop_grace_period` on the API service in the Compose files. */
const SHUTDOWN_TIMEOUT_MS = 60_000;
/** How often a draining server closes the connections that carry no request at that moment. */
const IDLE_SWEEP_MS = 500;
const SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP'];

export type ShutdownPhase = 'pre-drain' | 'post-drain';

export type ShutdownTaskOptions = {
  priority?: number;
  phase?: ShutdownPhase;
};

export type FailureShutdownOptions = {
  server?: Server | null;
  fallbackCleanup?: ReadonlyArray<() => void | Promise<void>>;
  timeoutMs?: number;
};

type ShutdownTask = {
  name: string;
  fn: () => void | Promise<void>;
  phase: ShutdownPhase;
  priority: number;
  registrationOrder: number;
};

const tasks: ShutdownTask[] = [];
const executedTasks = new Set<() => void | Promise<void>>();
const completedPhases = new Set<ShutdownPhase>();
const lateTaskPromises: Promise<void>[] = [];
const fallbackPromises = new Map<() => void | Promise<void>, Promise<void>>();
const activeTimers = new Set<NodeJS.Timeout>();
const signalListeners: Array<[NodeJS.Signals, NodeJS.SignalsListener]> = [];
let nextRegistrationOrder = 0;
let isShuttingDown = false;
let minimumExitCode = 0;
let shutdownController = new AbortController();

/** Cancels fail-closed dependency waits when process shutdown begins. */
export function getShutdownSignal(): AbortSignal {
  return shutdownController.signal;
}

/** Left of a shutdown when `createExitSignal` aborts. */
const EXIT_MARGIN_MS = 5_000;

/** Aborts shortly before a shutdown forces the exit, for work that must leave a trace by then. */
export function createExitSignal(): AbortSignal {
  const exiting = new AbortController();
  shutdownController.signal.addEventListener(
    'abort',
    () => {
      const timer = setTimeout(() => exiting.abort(), SHUTDOWN_TIMEOUT_MS - EXIT_MARGIN_MS);
      timer.unref();
      activeTimers.add(timer);
    },
    { once: true },
  );
  return exiting.signal;
}

let httpServer: Server | null = null;
let serverClosePromise: Promise<void> | null = null;
let forceExitTimer: NodeJS.Timeout | null = null;
let shutdownStartedAt: number | null = null;
let shutdownPromise: Promise<number> | null = null;

/**
 * Register a cleanup task for graceful shutdown. Post-drain is the default phase.
 * Higher-priority tasks run first; tasks at the same priority retain registration order.
 * If one throws, subsequent tasks and the final exit are not blocked. Use this instead of
 * attaching `process.on('SIGTERM', ...)` handlers directly — multiple competing signal
 * handlers race with the HTTP drain because Node dispatches listeners in registration order
 * and any one of them can call `process.exit` before the HTTP server has finished closing.
 */
export function registerShutdownTask(
  name: string,
  fn: () => void | Promise<void>,
  options: ShutdownTaskOptions = {},
): void {
  const phase: ShutdownPhase = options.phase === 'pre-drain' ? 'pre-drain' : 'post-drain';
  const priority = Number.isFinite(options.priority) ? (options.priority ?? 0) : 0;
  tasks.push({ name, fn, phase, priority, registrationOrder: nextRegistrationOrder++ });
  if (completedPhases.has(phase) && !executedTasks.has(fn)) {
    executedTasks.add(fn);
    const lateRun = Promise.resolve()
      .then(() => {
        logger.info(`Running late ${phase} shutdown task: ${name}`);
        return fn();
      })
      .catch((err) => {
        logger.error(`Shutdown task "${name}" failed:`, err);
      });
    lateTaskPromises.push(lateRun);
  }
}

/** Whether graceful shutdown has started, for admission paths that must fail closed. */
/**
 * Milliseconds left before graceful shutdown force-exits, or `null` when not shutting down.
 * Lets a shutdown task spend the budget it actually has instead of guessing at a fixed cutoff.
 */
/**
 * Milliseconds since graceful shutdown began, or `null` when not shutting down. For a task whose
 * real deadline is imposed from outside this process — a cluster primary that force-exits the
 * whole group on its own timer — this is what lets it measure against that deadline instead.
 */
export function getShutdownElapsedMs(): number | null {
  if (shutdownStartedAt == null) {
    return null;
  }
  return Math.max(0, Date.now() - shutdownStartedAt);
}

export function getRemainingShutdownMs(): number | null {
  if (shutdownStartedAt == null) {
    return null;
  }
  return Math.max(0, SHUTDOWN_TIMEOUT_MS - (Date.now() - shutdownStartedAt));
}

export function getClusterShutdownBudgetMs({
  deadlineAt,
  forceExitMs,
  remainingMs = getRemainingShutdownMs(),
  elapsedMs = getShutdownElapsedMs(),
  now = Date.now(),
}: {
  deadlineAt: number | null;
  forceExitMs: number;
  remainingMs?: number | null;
  elapsedMs?: number | null;
  now?: number;
}): number | null {
  if (remainingMs == null || elapsedMs == null) {
    return null;
  }
  return Math.min(remainingMs, deadlineAt == null ? forceExitMs - elapsedMs : deadlineAt - now);
}

export function isShutdownInProgress(): boolean {
  return isShuttingDown;
}

/**
 * Resolves immediately while startup is running. Once graceful shutdown has begun, closes `server`
 * if supplied and stays pending so startup steps do not advance while the shutdown coordinator
 * drains and exits the process.
 */
export function continueStartup(server?: Server | null): Promise<void> {
  if (!isShuttingDown) {
    return Promise.resolve();
  }
  if (server != null) {
    bindServer(server);
    void startServerClose();
  }
  return new Promise<void>(() => {});
}

/**
 * Wires SIGTERM, SIGINT, SIGQUIT, and SIGHUP to a graceful shutdown
 * sequence: initiate HTTP server close to stop accepting new connections,
 * run pre-drain tasks while in-flight requests settle, await the HTTP drain,
 * run post-drain tasks, then `process.exit(0)`. After
 * SHUTDOWN_TIMEOUT_MS the process is force-exited with code 1 — a
 * safety net for long-lived connections such as SSE streams that may
 * not finish in time.
 */
function bindServer(server?: Server | null): void {
  if (server == null) {
    return;
  }
  if (httpServer == null || !isShuttingDown) {
    httpServer = server;
    if (isShuttingDown) {
      void startServerClose();
    }
  }
}

export function setupGracefulShutdown(server: Server | null = null): void {
  bindServer(server);
  if (signalListeners.length > 0) {
    return;
  }
  for (const signal of SIGNALS) {
    const listener: NodeJS.SignalsListener = () => {
      void shutdown(signal);
    };
    signalListeners.push([signal, listener]);
    process.on(signal, listener);
  }
}

/**
 * @internal Reset module state for tests. Not part of the public API.
 */
export function __resetShutdownStateForTests(): void {
  for (const [signal, listener] of signalListeners) {
    process.off(signal, listener);
  }
  signalListeners.length = 0;
  tasks.length = 0;
  executedTasks.clear();
  completedPhases.clear();
  lateTaskPromises.length = 0;
  fallbackPromises.clear();
  nextRegistrationOrder = 0;
  isShuttingDown = false;
  minimumExitCode = 0;
  shutdownController = new AbortController();
  shutdownStartedAt = null;
  shutdownPromise = null;
  httpServer = null;
  serverClosePromise = null;
  /** A drain that never settles leaves this armed. It is `unref`'d, so it does
   *  not hold the process open — but it does fire if anything else keeps the
   *  process alive past the timeout, exiting a suite that had long since moved
   *  on with code 1 and no attributable failure. */
  clearForceExitTimer();
  for (const timer of activeTimers) {
    clearTimeout(timer);
  }
  activeTimers.clear();
}

async function runShutdownTasks(phase: ShutdownPhase): Promise<boolean> {
  const ran = new Set<ShutdownTask>();
  let failed = false;

  for (;;) {
    const orderedTasks = tasks
      .filter((task) => task.phase === phase && !ran.has(task))
      .sort(
        (left, right) =>
          right.priority - left.priority || left.registrationOrder - right.registrationOrder,
      );
    if (orderedTasks.length === 0) {
      break;
    }
    for (const task of orderedTasks) {
      ran.add(task);
      executedTasks.add(task.fn);
      try {
        logger.info(`Running ${phase} shutdown task: ${task.name}`);
        await task.fn();
      } catch (err) {
        failed = true;
        logger.error(`Shutdown task "${task.name}" failed:`, err);
      }
    }
  }
  completedPhases.add(phase);
  return failed;
}

function clearForceExitTimer(): void {
  if (forceExitTimer) {
    clearTimeout(forceExitTimer);
    forceExitTimer = null;
  }
}

/**
 * Runs startup-failure cleanup callbacks concurrently, normalizing synchronous throws and
 * rejections so every callback completes without masking the original boot error.
 */
export async function runStartupCleanup(
  callbacks: ReadonlyArray<() => void | Promise<void>>,
): Promise<void> {
  await Promise.allSettled(callbacks.map((callback) => Promise.resolve().then(callback)));
}

/**
 * Runs the graceful shutdown sequence (abort shutdown signal, initiate HTTP
 * server close, execute pre-drain tasks, await HTTP drain, execute post-drain
 * tasks) without calling `process.exit`. Idempotent: concurrent or repeated
 * calls await the same drain.
 */
export function runGracefulShutdown(server?: Server | null): Promise<number> {
  bindServer(server);
  if (shutdownPromise != null) {
    return shutdownPromise;
  }
  isShuttingDown = true;
  shutdownController.abort();
  shutdownStartedAt = Date.now();

  shutdownPromise = (async () => {
    let exitCode = 0;

    void startServerClose();

    if (await runShutdownTasks('pre-drain')) exitCode = 1;
    await startServerClose();
    if (await runShutdownTasks('post-drain')) exitCode = 1;
    await startServerClose();
    if (lateTaskPromises.length > 0) {
      await Promise.all(lateTaskPromises);
    }
    if (fallbackPromises.size > 0) {
      await Promise.all(fallbackPromises.values());
    }

    return Math.max(exitCode, minimumExitCode);
  })();

  return shutdownPromise;
}

/**
 * Runs the centralized graceful shutdown sequence plus any unregistered fallback
 * cleanup callbacks before a startup or post-listen failure exits non-zero.
 * Bounded by `timeoutMs` so a hung cleanup task cannot keep a failed boot alive.
 */
export async function runFailureShutdown(options: FailureShutdownOptions = {}): Promise<void> {
  minimumExitCode = Math.max(minimumExitCode, 1);
  const timeoutMs =
    options.timeoutMs != null && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
      ? options.timeoutMs
      : SHUTDOWN_TIMEOUT_MS;

  const unregisteredFallbacks = (options.fallbackCleanup ?? []).filter(
    (fn) => !executedTasks.has(fn) && !tasks.some((task) => task.fn === fn),
  );
  const fallbackRuns: Promise<void>[] = [];
  for (const fn of unregisteredFallbacks) {
    let running = fallbackPromises.get(fn);
    if (!running) {
      running = runStartupCleanup([fn]);
      fallbackPromises.set(fn, running);
    }
    fallbackRuns.push(running);
  }

  const cleanup = Promise.all([runGracefulShutdown(options.server), ...fallbackRuns]).then(
    () => undefined,
  );

  await new Promise<void>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      activeTimers.delete(timer);
      logger.warn(`Graceful shutdown exceeded ${timeoutMs}ms, forcing exit`);
      resolve();
    }, timeoutMs);
    activeTimers.add(timer);

    cleanup.finally(() => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      activeTimers.delete(timer);
      resolve();
    });
  });
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  logger.info(`Received ${signal}, draining HTTP server...`);

  /** Owned locally so a late `finally` from a superseded drain cannot clear the
   *  safety net belonging to a shutdown that started after it. */
  const forceExit = setTimeout(() => {
    logger.warn(`Graceful shutdown exceeded ${SHUTDOWN_TIMEOUT_MS}ms, forcing exit`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();
  forceExitTimer = forceExit;

  let exitCode = 0;

  try {
    exitCode = await runGracefulShutdown();
    if (fallbackPromises.size > 0) {
      await Promise.all(fallbackPromises.values());
    }
  } finally {
    clearTimeout(forceExit);
    if (forceExitTimer === forceExit) {
      forceExitTimer = null;
    }
  }

  logger.info('Graceful shutdown complete, exiting');
  process.exit(Math.max(exitCode, minimumExitCode));
}

function startServerClose(): Promise<void> {
  if (serverClosePromise != null) {
    return serverClosePromise;
  }
  if (!httpServer || !httpServer.listening) {
    return Promise.resolve();
  }
  serverClosePromise = closeHttpServer().catch((err) => {
    logger.error('Error closing HTTP server during graceful shutdown:', err);
    minimumExitCode = Math.max(minimumExitCode, 1);
  });
  return serverClosePromise;
}

function closeHttpServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!httpServer || !httpServer.listening) {
      // SIGTERM can arrive during startup before the listen socket is open,
      // in which case there is nothing to drain. Node also surfaces this as
      // an ERR_SERVER_NOT_RUNNING error in the close callback — treated
      // below as a successful close so a routine shutdown doesn't trip
      // orchestrator restart/backoff with exit code 1.
      resolve();
      return;
    }
    const closing = httpServer;
    /** `close` drops idle connections only once. One that was in use then is kept open for its
     *  next request, and an open page always has a next one, so the drain would never end. */
    const sweep = setInterval(() => closing.closeIdleConnections(), IDLE_SWEEP_MS).unref();
    activeTimers.add(sweep);
    closing.close((err) => {
      clearInterval(sweep);
      activeTimers.delete(sweep);
      if (!err || (err as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING') {
        resolve();
        return;
      }
      reject(err);
    });
  });
}
