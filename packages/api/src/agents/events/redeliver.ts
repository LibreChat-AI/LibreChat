import { logger } from '@librechat/data-schemas';
import type { App, AppConfig, AppFailure, Attempt, GitHubErrorCode } from './github/app';
import type { EventsConfigSource, RedeliverSettings } from './settings';
import type { PullRequestFetch } from '~/pulls/shared';
import { eventSettings, redeliverSettings } from './settings';
import { isTopologySafeToArm } from '~/schedules/topology';
import { GitHubError, createApp } from './github/app';

/**
 * Pages of the app's deliveries one pass reads: 5,000 attempts, newest first. A busier app has
 * its newest 5,000 examined each pass, which is where a new failure appears.
 */
const PAGES = 50;
/** The first pass follows a start by this long, so a restart recovers what it missed soon. */
const FIRST_MS = 60_000;
/** Attempts this process remembers asking for; past it the oldest is forgotten. */
const MEMORY = 50_000;

/** What decides which failed events are asked for again. */
export interface Rule extends Pick<RedeliverSettings, 'intervalMs' | 'lookbackMs' | 'attempts'> {
  /** Unix time in milliseconds the pass started at. */
  now: number;
}

/** How one pass ended, and how many redeliveries GitHub accepted in it. */
export interface Pass {
  asked: number;
  /**
   * `done` when it ran to its end, `follower` on a replica that does not lead, `off` while
   * the job has nothing to work with; otherwise the code GitHub stopped it with.
   */
  end: 'done' | 'follower' | 'off' | AppFailure | GitHubErrorCode;
}

/** The job's controls: one pass on demand, and its start and stop. */
export interface Redeliverer {
  pass: () => Promise<Pass>;
  /** Starts the timer unless there is nothing to run. Resolves once that is decided. */
  initialize: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface RedeliverDeps {
  /** The deployment's config, read with `baseOnly` as the webhook reads it. */
  getAppConfig: (options: { baseOnly: true }) => Promise<EventsConfigSource | null | undefined>;
  /** Where the config's environment variable references are resolved. */
  env: Readonly<Record<string, string | undefined>>;
  /** The deployment's HTTP client. */
  fetch: PullRequestFetch;
  /** Whether this replica is the one that does the deployment's periodic work right now. */
  leads: () => Promise<boolean>;
  /** Whether the deployment's replicas coordinate at all, as the scheduler requires. */
  canArm?: () => boolean;
  /** Unix time in milliseconds; the system clock when omitted. */
  now?: () => number;
}

interface Event {
  first: Attempt;
  last: Attempt;
  count: number;
  taken: boolean;
}

function before(a: Attempt, b: Attempt): boolean {
  return a.at < b.at || (a.at === b.at && a.id < b.id);
}

/**
 * Whether a webhook's answer says the receiver failed: a server error, or no answer at all.
 * A 4xx is the receiver judging the delivery (a bad signature, a body it cannot read or will
 * not take), which a second copy of the same bytes would get again.
 */
function failed(status: number): boolean {
  return status < 200 || status >= 500;
}

/** How long an event rests after `tries` failed redeliveries: two intervals, then four. */
function rest(tries: number, intervalMs: number): number {
  return tries === 0 ? 0 : intervalMs * 2 ** tries;
}

/**
 * The attempts worth asking GitHub to make again, oldest event first, one per event. Every
 * rule reads the listing alone, so nothing is stored:
 * - attempts are grouped by the event's guid, which redeliveries share;
 * - an event any attempt delivered (2xx) is finished, whatever came after;
 * - its newest attempt must be a failure of the receiver, see `failed`;
 * - its first attempt must be GitHub's own and inside the lookback, so every later attempt
 *   is in the listing too and the count below is whole;
 * - it has been asked for fewer than `attempts` times, and has rested since the last.
 */
export function pick(items: Iterable<Attempt>, rule: Rule): number[] {
  const events = new Map<string, Event>();
  for (const item of items) {
    const taken = item.status >= 200 && item.status < 300;
    const event = events.get(item.guid);
    if (event == null) {
      events.set(item.guid, { first: item, last: item, count: 1, taken });
      continue;
    }
    event.count += 1;
    event.taken ||= taken;
    if (before(item, event.first)) {
      event.first = item;
    }
    if (before(event.last, item)) {
      event.last = item;
    }
  }
  const since = rule.now - rule.lookbackMs;
  const due: Event[] = [];
  for (const event of events.values()) {
    const tries = event.count - 1;
    if (event.taken || event.first.again || event.first.at < since) {
      continue;
    }
    if (!failed(event.last.status) || tries >= rule.attempts) {
      continue;
    }
    if (rule.now - event.last.at < rest(tries, rule.intervalMs)) {
      continue;
    }
    due.push(event);
  }
  due.sort((a, b) => a.first.at - b.first.at || a.first.id - b.first.id);
  return due.map((event) => event.last.id);
}

/**
 * The job that asks GitHub to send again what the webhook failed to take: GitHub never
 * retries a delivery on its own. Each pass lists the app's recent deliveries once and asks
 * for the failed ones; the copies come back through the signed webhook like any delivery, and
 * one whose event already ran is absorbed there as a duplicate of the same body.
 *
 * Built without timers. `initialize` starts it only while events are on, the app is
 * configured and the job is not turned off; `stop`, which the host registers for shutdown,
 * ends it and waits for a pass under way. GitHub refusing or failing ends a pass with a code
 * in the log and nothing else: no reply, address, guid or error text.
 */
export function createRedeliverer(deps: RedeliverDeps): Redeliverer {
  const now = deps.now ?? Date.now;
  const canArm = deps.canArm ?? isTopologySafeToArm;
  /** Attempts already asked for, by when, so the same one is never asked for twice. */
  const asked = new Map<number, number>();
  let held: { config: AppConfig; app: App } | null = null;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let started = false;
  let stopped = false;
  /** Until when GitHub asked not to be asked. */
  let resume = 0;

  /** One client per app configuration, so its key is loaded once. */
  function appFor(config: AppConfig): App {
    const same =
      held != null &&
      held.config.id === config.id &&
      held.config.key === config.key &&
      held.config.host === config.host &&
      held.config.timeoutMs === config.timeoutMs;
    if (held == null || !same) {
      held = { config, app: createApp(config, { fetch: deps.fetch, now }) };
    }
    return held.app;
  }

  /** What the job works with, or `null` while events, the app or the job itself is off. */
  async function read(): Promise<{ app: App; rule: RedeliverSettings } | null> {
    const config = (await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events;
    const github = eventSettings(config, deps.env)?.github;
    const rule = redeliverSettings(config);
    if (github == null || !rule.enabled) {
      return null;
    }
    return { app: appFor(github.app), rule };
  }

  function remember(id: number, at: number): void {
    asked.delete(id);
    if (asked.size >= MEMORY) {
      for (const oldest of asked.keys()) {
        asked.delete(oldest);
        break;
      }
    }
    asked.set(id, at);
  }

  /** Drops what was asked before `since`: an event that old is no longer asked for. */
  function forget(since: number): void {
    for (const [id, at] of asked) {
      if (at >= since) {
        break;
      }
      asked.delete(id);
    }
  }

  function halt(code: AppFailure | GitHubErrorCode, count: number, waitMs?: number): Pass {
    if (waitMs != null) {
      resume = now() + waitMs;
    }
    logger.warn('[events] redelivery pass stopped', { code });
    return { asked: count, end: code };
  }

  async function work(app: App, rule: RedeliverSettings): Promise<Pass> {
    const start = now();
    const since = start - rule.lookbackMs;
    const seen = new Map<number, Attempt>();
    let cursor: string | undefined;
    let whole = false;
    for (let page = 0; page < PAGES && !stopped && !whole; page++) {
      const reply = await app.deliveries(cursor);
      if (!reply.ok) {
        return halt(reply.error.code, 0, reply.error.retryAfterMs);
      }
      let oldest = Infinity;
      for (const item of reply.value.items) {
        seen.set(item.id, item);
        oldest = Math.min(oldest, item.at);
      }
      cursor = reply.value.next ?? undefined;
      whole = cursor == null || oldest < since;
    }
    if (!whole && !stopped) {
      logger.warn('[events] redelivery listing stopped at its page bound', { pages: PAGES });
    }
    forget(since);
    const due = pick(seen.values(), { ...rule, now: start }).filter((id) => !asked.has(id));
    let count = 0;
    for (const id of due.slice(0, rule.perPass)) {
      if (stopped) {
        break;
      }
      const reply = await app.redeliver(id);
      if (!reply.ok) {
        return halt(reply.error.code, count, reply.error.retryAfterMs);
      }
      remember(id, start);
      if (reply.value) {
        count += 1;
      }
    }
    if (due.length > 0) {
      logger.info('[events] asked GitHub to redeliver failed deliveries', {
        failed: due.length,
        asked: count,
      });
    }
    return { asked: count, end: 'done' };
  }

  async function pass(): Promise<Pass> {
    if (!(await deps.leads())) {
      return { asked: 0, end: 'follower' };
    }
    const set = await read();
    if (set == null) {
      return { asked: 0, end: 'off' };
    }
    if (now() < resume) {
      return { asked: 0, end: 'limited' };
    }
    try {
      return await work(set.app, set.rule);
    } catch (error) {
      if (error instanceof GitHubError) {
        return halt(error.code, 0);
      }
      throw error;
    }
  }

  function arm(wait: number, intervalMs: number): void {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      running = pass()
        .then(
          () => undefined,
          (error: unknown) =>
            logger.error('[events] redelivery pass failed', {
              error: error instanceof Error ? error.name : 'unknown',
            }),
        )
        .finally(() => {
          running = undefined;
          arm(intervalMs, intervalMs);
        });
    }, wait);
    timer.unref?.();
  }

  async function start(): Promise<void> {
    const set = await read();
    if (stopped || set == null) {
      return;
    }
    if (!canArm()) {
      // Without a shared store every replica believes it leads and would ask for the same
      // deliveries.
      logger.warn(
        '[events] redelivery NOT started: the replicas of this deployment cannot coordinate. ' +
          'Enable a shared stream store (USE_REDIS_STREAMS), or set SCHEDULES_SINGLE_PROCESS=true ' +
          'to assert this deployment runs exactly one replica.',
      );
      return;
    }
    arm(Math.min(FIRST_MS, set.rule.intervalMs), set.rule.intervalMs);
  }

  return {
    pass,
    async initialize(): Promise<void> {
      if (stopped || started) {
        return;
      }
      started = true;
      await start().catch((error: unknown) =>
        logger.error('[events] redelivery could not start', {
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
      timer = undefined;
      await running;
    },
  };
}
