import { SUBSCRIPTION_RULES_DEFAULT, DEFAULT_CONNECTION_KINDS } from 'librechat-data-provider';
import type { ConnectionKind } from 'librechat-data-provider';
import type { SubscribeLimits } from '~/agents/automations/settings';
import type { EventConfig, Env } from './provider';
import type { Resolved } from './providers';
import type { Limits } from './occurrence';
import { resolveProviders } from './providers';
import { LIMITS } from './occurrence';
import { retentionMs } from './log';

export type { EventConfig } from './provider';

/** The part of the deployment's configuration events are read from. */
export interface EventsConfigSource {
  endpoints?: { agents?: { events?: Partial<EventConfig> | null } | null } | null;
}

/**
 * Largest webhook body accepted when none is set: 1 MiB. The largest catalog delivery is a
 * comment or review whose text GitHub caps at 65,536 characters (at most 256 KiB as UTF-8),
 * plus the pull request and repository objects around it, so this is about four times the
 * biggest one. GitHub itself sends nothing over 25 MB.
 */
export const MAX_BODY_BYTES = 1_048_576;

/**
 * The events config, resolved. Beside the bounds every provider shares, it holds each
 * provider's own block under the provider's name, as that provider resolved it: `null` where
 * the block is absent or does not resolve. A provider's settings hold credentials.
 */
export interface EventSettings extends Resolved {
  limits: Limits;
  /** The largest webhook body read; a longer one is refused before it is parsed. */
  maxBodyBytes: number;
  /** How long events about one pull request are gathered into a single turn. */
  window: WindowSettings;
  /**
   * How long a conversation follows an item. A subscription whose runs go to one conversation
   * per item holds its claim on the item this long, as a watch the agent makes does.
   */
  watch: WatchSettings;
  /**
   * How long the log keeps what each event did for each subscription, in milliseconds. The
   * default when absent.
   */
  keepMs?: number;
}

/**
 * What `endpoints.agents.events` resolves to against the environment, or `null` while events
 * are off, which they are unless `enabled` is true. The config holds only the names of the
 * variables; the values are read here and go no further than the returned object.
 */
/**
 * Whether the deployment lets a connection of this kind be made now. A connection of a kind
 * taken off the list keeps working; only new ones are refused.
 */
export function allowsKind(
  config: Partial<EventConfig> | null | undefined,
  kind: ConnectionKind,
): boolean {
  return (config?.connections?.kinds ?? DEFAULT_CONNECTION_KINDS).includes(kind);
}

/**
 * The token connection reconcile job's defaults: a pass a minute, at most 50 connections a pass,
 * and every connection checked again against GitHub every six hours whatever changed.
 */
export const CONNECTION_DEFAULTS: Readonly<{
  reconcileMs: number;
  batch: number;
  refreshMs: number;
}> = {
  reconcileMs: 60_000,
  batch: 50,
  refreshMs: 6 * 60 * 60 * 1000,
};

/** `endpoints.agents.events.connections` as the reconcile job reads it, defaults applied. */
export function connectionSettings(config: Partial<EventConfig> | null | undefined): {
  reconcileMs: number;
  batch: number;
  refreshMs: number;
} {
  const set = config?.connections;
  return {
    reconcileMs:
      set?.reconcileSeconds == null ? CONNECTION_DEFAULTS.reconcileMs : set.reconcileSeconds * 1000,
    batch: set?.reconcileBatch ?? CONNECTION_DEFAULTS.batch,
    refreshMs:
      set?.refreshMinutes == null ? CONNECTION_DEFAULTS.refreshMs : set.refreshMinutes * 60_000,
  };
}

export function eventSettings(
  config: Partial<EventConfig> | null | undefined,
  env: Env,
): EventSettings | null {
  if (config?.enabled !== true) {
    return null;
  }
  return {
    limits: {
      excerpt: config.limits?.excerpt ?? LIMITS.excerpt,
      linearSessionPrompt:
        config.limits?.linearSessionPrompt ?? config.limits?.excerpt ?? LIMITS.linearSessionPrompt,
      fanout: config.limits?.fanout ?? LIMITS.fanout,
    },
    maxBodyBytes: config.maxBodyBytes ?? MAX_BODY_BYTES,
    ...resolveProviders(config, env),
    window: windowSettings(config),
    watch: watchSettings(config),
    keepMs: retentionMs(config.log?.retentionDays),
  };
}

/** How long events about one pull request are gathered into a single turn. */
export interface WindowSettings {
  /** The window of a subscription whose owner set none; 0 gathers nothing. */
  defaultMs: number;
  /** The longest window any subscription may use; 0 turns gathering off. */
  maxMs: number;
}

export const WINDOW_DEFAULTS: WindowSettings = { defaultMs: 0, maxMs: 300_000 };

/** The window bounds `endpoints.agents.events.window` sets, each default where it sets none. */
export function windowSettings(config: Partial<EventConfig> | null | undefined): WindowSettings {
  const maxMs = config?.window?.maxMs ?? WINDOW_DEFAULTS.maxMs;
  return {
    defaultMs: Math.min(config?.window?.defaultMs ?? WINDOW_DEFAULTS.defaultMs, maxMs),
    maxMs,
  };
}

/**
 * How long one subscription's events are gathered for, in milliseconds: its owner's window, or
 * the deployment's where the owner set none, held to the deployment's longest. 0 gathers
 * nothing, and every event then starts its own turn.
 */
export function windowOf(
  subscription: { window?: { ms: number } },
  settings: WindowSettings,
): number {
  return Math.min(subscription.window?.ms ?? settings.defaultMs, settings.maxMs);
}

/** How a conversation may follow pull requests. */
export interface WatchSettings {
  /** Most items one conversation may follow at once. */
  max: number;
  /** How long a new or renewed watch lasts. */
  ttlMs: number;
}

export const WATCH_DEFAULTS: WatchSettings = { max: 5, ttlMs: 14 * 24 * 60 * 60 * 1000 };

/** The watch bounds `endpoints.agents.events.watch` sets, each default where it sets none. */
export function watchSettings(config: Partial<EventConfig> | null | undefined): WatchSettings {
  const watch = config?.watch;
  return {
    max: watch?.maxPerConversation ?? WATCH_DEFAULTS.max,
    ttlMs: watch?.ttlDays != null ? watch.ttlDays * 24 * 60 * 60 * 1000 : WATCH_DEFAULTS.ttlMs,
  };
}

/** How long a yes about a person's own access is reused when none is set: a minute. */
const SIGHT_TTL_SECONDS = 60;

/**
 * How long the provider's answer that a person may see an item they follow is reused before it
 * is asked again, from `endpoints.agents.events.watch`; 0 asks before every turn.
 */
export function sightTtlMs(config: Partial<EventConfig> | null | undefined): number {
  return (config?.watch?.accessTtlSeconds ?? SIGHT_TTL_SECONDS) * 1000;
}

/** How deliveries the webhook failed to take are asked for again. */
export interface RedeliverSettings {
  enabled: boolean;
  /** How long passes are apart. */
  intervalMs: number;
  /** How old an event may be and still be asked for again. */
  lookbackMs: number;
  /** Most deliveries asked for again in one pass. */
  perPass: number;
  /** Most times one event is asked for again. */
  attempts: number;
}

/**
 * On by default: GitHub never retries a failed delivery itself, so without the job an event
 * missed during a restart is lost. The lookback is GitHub's own retention of three days.
 */
export const REDELIVER_DEFAULTS: RedeliverSettings = {
  enabled: true,
  intervalMs: 15 * 60_000,
  lookbackMs: 72 * 3_600_000,
  perPass: 100,
  attempts: 3,
};

/** What `endpoints.agents.events.redeliver` sets, each default where it sets none. */
export function redeliverSettings(
  config: Partial<EventConfig> | null | undefined,
): RedeliverSettings {
  const set = config?.redeliver;
  return {
    enabled: set?.enabled ?? REDELIVER_DEFAULTS.enabled,
    intervalMs:
      set?.intervalMinutes != null ? set.intervalMinutes * 60_000 : REDELIVER_DEFAULTS.intervalMs,
    lookbackMs:
      set?.lookbackHours != null ? set.lookbackHours * 3_600_000 : REDELIVER_DEFAULTS.lookbackMs,
    perPass: set?.maxPerPass ?? REDELIVER_DEFAULTS.perPass,
    attempts: set?.maxAttempts ?? REDELIVER_DEFAULTS.attempts,
  };
}

/** How often the tokens of installs that act as an app are renewed. */
export interface RenewSettings {
  /** How long passes are apart; a token is renewed within the last four before it lapses. */
  intervalMs: number;
  /** Most installs of one provider a pass renews, soonest to lapse first. */
  perPass: number;
}

export const RENEW_DEFAULTS: RenewSettings = { intervalMs: 15 * 60_000, perPass: 50 };

/** What `endpoints.agents.events.renew` sets, the default where it sets none. */
export function renewSettings(config: Partial<EventConfig> | null | undefined): RenewSettings {
  const set = config?.renew;
  return {
    intervalMs:
      set?.intervalMinutes != null ? set.intervalMinutes * 60_000 : RENEW_DEFAULTS.intervalMs,
    perPass: set?.maxPerPass ?? RENEW_DEFAULTS.perPass,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How much may be followed from one chat, for how many days, and at how many runs an hour:
 * what the `subscribe` limits say, within what this config allows any subscription.
 */
export function followLimits(
  config: Partial<EventConfig> | null | undefined,
  limits: SubscribeLimits | undefined,
): Required<SubscribeLimits> {
  const watch = watchSettings(config);
  const runs = runSettings(config);
  return {
    maxPerChat: Math.min(limits?.maxPerChat ?? watch.max, watch.max),
    maxDays: Math.min(limits?.maxDays ?? Infinity, watch.ttlMs / DAY_MS),
    maxPerHour: Math.min(limits?.maxPerHour ?? runs.perHour, runs.maxPerHour),
  };
}

/** Subscriptions one person may hold when `endpoints.agents.events.maxPerUser` is not set. */
export const DEFAULT_MAX_PER_USER = 50;

/** How a subscription's runs are bounded and kept. */
export interface RunSettings {
  /** Runs per clock hour for a subscription whose owner set no cap. */
  perHour: number;
  /** The most runs per hour any subscription may start. */
  maxPerHour: number;
  /** Runs in a row that may fail before the subscription is turned off; 0 never. */
  failures: number;
  /** How long a run may stay active with no live generation before it is ended. */
  staleMs: number;
  /** Event runs one pass of their sweep reads, at most. */
  sweepBatch: number;
  /** The most of a subscription's runs one request for its history may ask for. */
  listed: number;
  /** The most conditions one subscription may hold. */
  rules: number;
  /** Entries one read of a subscription's activity returns. */
  activity: number;
}

export const RUN_DEFAULTS: RunSettings = {
  perHour: 20,
  maxPerHour: 100,
  failures: 5,
  staleMs: 30 * 60_000,
  sweepBatch: 50,
  listed: 20,
  rules: SUBSCRIPTION_RULES_DEFAULT,
  activity: 20,
};

/** The run bounds `endpoints.agents.events.runs` sets, each default where it sets none. */
export function runSettings(config: Partial<EventConfig> | null | undefined): RunSettings {
  const runs = config?.runs;
  const maxPerHour = runs?.maxPerHour ?? RUN_DEFAULTS.maxPerHour;
  return {
    perHour: Math.min(runs?.perHour ?? RUN_DEFAULTS.perHour, maxPerHour),
    maxPerHour,
    failures: runs?.failures ?? RUN_DEFAULTS.failures,
    staleMs: runs?.staleMinutes != null ? runs.staleMinutes * 60_000 : RUN_DEFAULTS.staleMs,
    sweepBatch: runs?.sweepBatch ?? RUN_DEFAULTS.sweepBatch,
    listed: runs?.listed ?? RUN_DEFAULTS.listed,
    rules: config?.conditions?.maxRules ?? RUN_DEFAULTS.rules,
    activity: config?.log?.pageSize ?? RUN_DEFAULTS.activity,
  };
}
