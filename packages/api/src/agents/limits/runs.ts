import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { Store } from 'express-rate-limit';
import type { RunSlots } from './slots';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { createErrorResponse } from '../openai/service';
import { createAgentRateLimiter } from './rate';
import { QUEUED_HOLDER } from './slots';

/** Defaults when neither librechat.yaml nor the environment sets a value. */
export const AGENT_RUN_LIMIT_DEFAULTS = {
  /** Runs started per user, and per key, in one window. */
  rate: 40,
  /** Runs one user may have in flight at once. */
  concurrent: 10,
  /** Seconds a slot outlives its last renewal, which bounds how long a dead replica holds one. */
  leaseSeconds: 300,
} as const;

/**
 * A slot frees when any of the caller's runs ends, which cannot be predicted, so the hint is a
 * short fixed wait; the rate limit still bounds how often a client may try again.
 */
export const CONCURRENCY_RETRY_AFTER_SECONDS = 5;

/** Error code of the 429 a caller gets while it already has the most runs in flight. */
export const CONCURRENT_RUNS_EXCEEDED = 'concurrent_runs_exceeded';

interface Bucket {
  /** Runs per window, as the env value carries it. */
  max?: string;
  /** Window length in minutes, as the env value carries it. */
  window?: string;
  store?: Store;
}

/** The admitted background response a worker request executes, if the request is one. */
export type AgentRunWorker = (req: Request) => { userId: string; responseId: string } | undefined;

export interface AgentRunRateLimiterOptions {
  /** `AGENT_RUN_USER_MAX` / `AGENT_RUN_USER_WINDOW`: every caller, keyed by user. */
  user: Bucket;
  /** `AGENT_RUN_KEY_MAX` / `AGENT_RUN_KEY_WINDOW`: callers with an API key, keyed by that key. */
  key: Bucket;
  /** Defaults to the background Responses worker admission on the request. */
  worker?: AgentRunWorker;
}

function userId(req: Request): string | undefined {
  if (!('user' in req) || req.user == null || typeof req.user !== 'object') return undefined;
  if (!('id' in req.user) || req.user.id == null) return undefined;
  return String(req.user.id);
}

function apiKeyId(req: Request): string | undefined {
  return 'apiKeyId' in req && req.apiKeyId != null ? String(req.apiKeyId) : undefined;
}

const rateLimited = createErrorResponse(
  'Agent run rate limit exceeded.',
  'rate_limit_error',
  'rate_limit_exceeded',
);

/**
 * Per-user and per-key limits on how many runs a caller may start. Build them at startup, after
 * `rateLimits` from librechat.yaml has reached the environment.
 */
export function createAgentRunRateLimiters({
  user,
  key,
  worker = getBackgroundResponseWorkerRecord,
}: AgentRunRateLimiterOptions): RequestHandler[] {
  // A background worker re-entering the route runs work that was already admitted and counted.
  const isWorker = (req: Request) => worker(req) != null;
  return [
    createAgentRateLimiter({
      ...user,
      defaultMax: AGENT_RUN_LIMIT_DEFAULTS.rate,
      key: (req) => (isWorker(req) ? undefined : userId(req)),
      body: rateLimited,
    }),
    createAgentRateLimiter({
      ...key,
      defaultMax: AGENT_RUN_LIMIT_DEFAULTS.rate,
      key: (req) => (isWorker(req) ? undefined : apiKeyId(req)),
      body: rateLimited,
    }),
  ];
}

export interface AgentRunConcurrencyOptions {
  slots: RunSlots;
  /** `AGENT_RUN_CONCURRENT_MAX`: runs one user may have in flight. */
  max?: string;
  /** `AGENT_RUN_CONCURRENT_LEASE`: seconds a slot outlives its last renewal. */
  lease?: string;
  onError: (error: unknown) => void;
  /** Defaults to the background Responses worker admission on the request. */
  worker?: AgentRunWorker;
}

export interface AgentRunConcurrency {
  /** Holds one slot for this request's run, or answers 429 before anything starts. */
  admit: RequestHandler;
  /** Wraps the route's final handler; a slot its answer has not freed is freed once it settles. */
  run: (handler: RequestHandler) => RequestHandler;
  /** Hands this request's slot to a background response that outlives the request. */
  transfer: (req: Request, responseId: string) => Promise<void>;
  /** Frees the queue's hold on a background response, e.g. when it is cancelled before a worker takes it. */
  release: (owner: string, responseId: string) => Promise<void>;
}

interface Hold {
  owner: string;
  id: string;
  /** This request's own lease of the slot, apart from any other request holding the same run. */
  holder: string;
  /** A worker's run id is durable, so freeing it marks it released against a late transfer. */
  worker: boolean;
  timer?: NodeJS.Timeout;
  renewal: Promise<void>;
  /** The final handler started; from then on a client that leaves does not free the slot. */
  entered: boolean;
  done: boolean;
}

function parse(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value != null && value.trim() !== '' && Number.isInteger(parsed) && parsed > 0
    ? parsed
    : fallback;
}

/**
 * Bounds how many runs one user has in flight, across replicas when `slots` is shared. A slot is
 * renewed while its run executes and freed once its answer is sent in full, so file writes that
 * outlast the answer do not count. A run whose client leaves before that holds its slot until it
 * settles. A replica that dies stops renewing, so its slots lapse after one lease.
 *
 * A queued background response keeps the slot of the request that admitted it; the worker that
 * executes it re-enters the route with the same response id and holds that same slot without
 * counting it again; a duplicate worker for the same response leases it alongside and frees only
 * its own lease. A worker that finishes before the admitting request has handed its slot over
 * marks the response released, so the late hand-over frees the request's slot instead of holding
 * the response again. A run paused for a person's decision is not in flight, so it frees its slot.
 * A worker whose slot is gone (a paused run resuming, or a queue wait longer than one lease) takes
 * a new one under the limit, and is refused like any caller when none is free; its queue retries
 * it later without spending an attempt.
 */
export function createAgentRunConcurrency({
  slots,
  max,
  lease,
  onError,
  worker: getWorker = getBackgroundResponseWorkerRecord,
}: AgentRunConcurrencyOptions): AgentRunConcurrency {
  const limit = parse(max, AGENT_RUN_LIMIT_DEFAULTS.concurrent);
  const leaseMs = parse(lease, AGENT_RUN_LIMIT_DEFAULTS.leaseSeconds) * 1000;
  const holds = new WeakMap<Request, Hold>();

  const hold = (owner: string, id: string, holder: string, worker: boolean): Hold => {
    const held: Hold = {
      owner,
      id,
      holder,
      worker,
      renewal: Promise.resolve(),
      entered: false,
      done: false,
    };
    held.timer = setInterval(
      () => {
        held.renewal = slots.adopt(owner, id, holder, leaseMs).catch(onError);
      },
      Math.max(1000, Math.floor(leaseMs / 3)),
    );
    held.timer.unref();
    return held;
  };

  /** Stops renewing first, so a late renewal cannot re-add a slot after it is freed. */
  const stop = async (held: Hold): Promise<boolean> => {
    if (held.done) return false;
    held.done = true;
    clearInterval(held.timer);
    await held.renewal;
    return true;
  };

  const finish = async (held: Hold): Promise<void> => {
    if (!(await stop(held))) return;
    await slots
      .release(held.owner, held.id, held.holder, held.worker ? leaseMs : undefined)
      .catch(onError);
  };

  const watch = (req: Request, res: Response, held: Hold) => {
    holds.set(req, held);
    // A worker's response only acknowledges a run that goes on after it.
    if (!held.worker) res.once('finish', () => void finish(held));
    res.once('close', () => {
      if (!held.entered) void finish(held);
    });
  };

  const admit: RequestHandler = async (req, res, next) => {
    const worker = getWorker(req);
    const owner = worker?.userId ?? userId(req);
    if (owner == null) return next();
    // A worker keeps the slot its response already holds; a new request takes a fresh one. Each
    // request leases under its own holder, so a duplicate worker frees only its own lease.
    const id = worker?.responseId ?? randomUUID();
    const holder = randomUUID();
    let result;
    try {
      result = await slots.acquire(owner, id, holder, limit, leaseMs);
    } catch (error) {
      // An outage of the shared store must not stop every run; the rate limits still apply.
      onError(error);
      return next();
    }
    if (!result.ok) {
      res.set('Retry-After', String(CONCURRENCY_RETRY_AFTER_SECONDS));
      res
        .status(429)
        .json(
          createErrorResponse(
            `Too many agent runs in progress (limit ${limit}). Retry after one finishes.`,
            'rate_limit_error',
            CONCURRENT_RUNS_EXCEEDED,
          ),
        );
      return;
    }
    const held = hold(owner, id, holder, worker != null);
    watch(req, res, held);
    if (res.destroyed) {
      await finish(held);
      return;
    }
    next();
  };

  return {
    admit,
    run: (handler) => async (req, res, next) => {
      const held = holds.get(req);
      if (held) held.entered = true;
      try {
        await handler(req, res, next);
      } finally {
        if (held) await finish(held);
      }
    },
    async transfer(req, responseId) {
      const held = holds.get(req);
      if (held == null || !(await stop(held))) return;
      await slots.transfer(held.owner, held.id, held.holder, responseId, leaseMs).catch(onError);
    },
    async release(owner, responseId) {
      await slots.release(owner, responseId, QUEUED_HOLDER, leaseMs).catch(onError);
    },
  };
}
