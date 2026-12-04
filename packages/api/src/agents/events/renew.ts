import { logger } from '@librechat/data-schemas';
import type { EventsConfigSource } from './settings';
import type { Providers } from './providers';
import type { Renewal } from './provider';
import { eventSettings, renewSettings, RENEW_DEFAULTS } from './settings';
import { isTopologySafeToArm } from '~/schedules/topology';

/** How soon after start the first pass runs, so a restart renews what lapsed meanwhile. */
const FIRST_MS = 60_000;
/**
 * How far ahead of a token lapsing it is renewed, in passes: a token is renewed on one of the
 * last four passes before it lapses, so one failed pass, or two, still leaves time.
 */
const AHEAD = 4;
/**
 * The least wait before a pass a stored deadline asks for, and how long after a deadline a
 * replica that does not lead wakes to see whether the leader kept it.
 */
const SOONEST_MS = 30_000;

export interface RenewPass {
  /** Per provider that renews tokens, by its title. */
  renewed: number;
  failed: number;
  end: 'done' | 'follower' | 'off';
}

export interface Renewer {
  pass: () => Promise<RenewPass>;
  /** Starts the timer, while events are on and a provider that renews tokens is configured. */
  initialize: () => Promise<void>;
  /** Ends the timer and waits for a pass under way. */
  stop: () => Promise<void>;
  /**
   * How long until the next pass, from what is stored: the interval, or sooner when a provider
   * holds an install due again before then. The leader waits for the deadline (never under
   * `SOONEST_MS`); a replica that does not lead wakes `SOONEST_MS` after a deadline still to
   * come, to take the lead if no leader kept it, and otherwise waits the interval.
   */
  wake: () => Promise<number>;
}

export interface RenewerDeps {
  getAppConfig: (options: { baseOnly: true }) => Promise<EventsConfigSource | null | undefined>;
  env: Readonly<Record<string, string | undefined>>;
  /** The providers, opened with where installs keep their tokens. */
  providers: Pick<Providers, 'list'>;
  /** Whether this replica leads; only the leader renews, so a refresh token is spent once. */
  leads: () => Promise<boolean>;
  /** Whether the replicas can coordinate who leads; the topology check when omitted. */
  canArm?: () => boolean;
  now?: () => number;
}

/**
 * The job that keeps the tokens of installs that act as an app current, such as a Linear
 * workspace's, whose access token lapses after a day. Each pass asks every configured provider
 * that renews tokens to renew those lapsing within the next few passes. It runs on the leader
 * only and arms only where the replicas can agree on one, since two replicas spending the same
 * refresh token would leave the install without credentials. A provider's failure is counted
 * and logged by count; nothing else is.
 */
export function createRenewer(deps: RenewerDeps): Renewer {
  const now = deps.now ?? Date.now;
  const canArm = deps.canArm ?? isTopologySafeToArm;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let started = false;
  let stopped = false;

  async function read() {
    const config = (await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events;
    const settings = eventSettings(config, deps.env);
    if (settings == null) return null;
    const sources = deps.providers
      .list(settings)
      .flatMap(({ provider, source }) =>
        source.renew == null
          ? []
          : [{ title: provider.title, renew: source.renew, due: source.due }],
      );
    return sources.length === 0 ? null : { sources, rule: renewSettings(config) };
  }

  /** The interval set now, read again each time so a reload that changes it takes effect. */
  let intervalMs = RENEW_DEFAULTS.intervalMs;

  async function wake(): Promise<number> {
    const set = await read();
    if (set == null) return intervalMs;
    intervalMs = set.rule.intervalMs;
    const dues = await Promise.all(set.sources.map(({ due }) => due?.() ?? null));
    const soonest = Math.min(...dues.map((due) => due?.getTime() ?? Infinity));
    if (soonest === Infinity) return intervalMs;
    const until = soonest - now();
    if (await deps.leads()) {
      return Math.min(intervalMs, Math.max(SOONEST_MS, until));
    }
    return until > 0 ? Math.min(intervalMs, until + SOONEST_MS) : intervalMs;
  }

  async function pass(): Promise<RenewPass> {
    if (!(await deps.leads())) {
      return { renewed: 0, failed: 0, end: 'follower' };
    }
    const set = await read();
    if (set == null) {
      return { renewed: 0, failed: 0, end: 'off' };
    }
    const before = new Date(now() + AHEAD * set.rule.intervalMs);
    const total: RenewPass = { renewed: 0, failed: 0, end: 'done' };
    for (const { title, renew } of set.sources) {
      const done: Renewal = await renew({
        before,
        intervalMs: set.rule.intervalMs,
        limit: set.rule.perPass,
        leads: deps.leads,
      });
      total.renewed += done.renewed;
      total.failed += done.failed;
      if (done.failed > 0) {
        logger.warn(`[events] ${title} tokens: ${done.renewed} renewed, ${done.failed} failed`);
      }
    }
    return total;
  }

  /** The wait `wake` answers, or the last interval known when the store cannot be read. */
  async function upcoming(): Promise<number> {
    try {
      return await wake();
    } catch (error) {
      logger.error('[events] token renewal could not read when to run next', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return intervalMs;
    }
  }

  /**
   * Runs a pass after `wait`, then works out the next wait from what is stored, whatever the
   * pass did: done, not leading, off, or thrown.
   */
  function arm(wait: number): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = pass()
        .catch((error: unknown) => {
          logger.error('[events] token renewal pass failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        })
        .then(upcoming)
        .then((next) => {
          running = undefined;
          arm(next);
        });
    }, wait);
    timer.unref?.();
  }

  async function start(): Promise<void> {
    const set = await read();
    if (stopped || set == null) return;
    if (!canArm()) {
      logger.warn(
        '[events] token renewal NOT started: the replicas of this deployment cannot coordinate. ' +
          'Enable a shared stream store (USE_REDIS_STREAMS), or set SCHEDULES_SINGLE_PROCESS=true ' +
          'to assert this deployment runs exactly one replica.',
      );
      return;
    }
    arm(Math.min(FIRST_MS, await upcoming()));
  }

  return {
    pass,
    wake,
    async initialize(): Promise<void> {
      if (stopped || started) return;
      started = true;
      await start().catch((error: unknown) =>
        logger.error('[events] token renewal could not start', {
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await running;
    },
  };
}
