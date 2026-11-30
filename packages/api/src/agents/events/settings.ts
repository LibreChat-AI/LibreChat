import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { AppConfig } from './github/app';
import type { Limits } from './catalog';
import { resolvePullRequestHost, resolveTokenReference } from '~/pulls/settings';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '~/pulls/shared';
import { LIMITS } from './catalog';

export type EventConfig = NonNullable<TAgentsEndpoint['events']>;

/** The part of the deployment's configuration events are read from. */
export interface EventsConfigSource {
  endpoints?: { agents?: { events?: Partial<EventConfig> | null } | null } | null;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Largest webhook body accepted when none is set: 1 MiB. The largest catalog delivery is a
 * comment or review whose text GitHub caps at 65,536 characters (at most 256 KiB as UTF-8),
 * plus the pull request and repository objects around it, so this is about four times the
 * biggest one. GitHub itself sends nothing over 25 MB.
 */
export const MAX_BODY_BYTES = 1_048_576;

/** How long an answer about an account's write access is reused when none is set: 5 minutes. */
export const ACCESS_TTL_MS = 300_000;

/** The GitHub App's resolved credentials. Never log or return `app.key` or `secret`. */
export interface GitHubSettings {
  app: AppConfig;
  /** The app's webhook secret, which `github.verify` checks deliveries against. */
  secret: string;
  /** How long an answer about an account's write access is reused; 0 asks every time. */
  accessTtlMs: number;
}

export interface EventSettings {
  limits: Limits;
  /** The largest webhook body read; a longer one is refused before it is parsed. */
  maxBodyBytes: number;
  /** `null` when no app is configured, a reference does not resolve, or the host is not one. */
  github: GitHubSettings | null;
  /** How long events about one pull request are gathered into a single turn. */
  window: WindowSettings;
}

/** A PEM kept on one line in an environment variable writes its line breaks as `\n`. */
function pem(value: string): string {
  return value.replace(/\\n/g, '\n').trim();
}

function resolveGitHub(config: EventConfig['github'], env: Env): GitHubSettings | null {
  if (config == null) {
    return null;
  }
  const id = resolveTokenReference(config.appId, env);
  const key = resolveTokenReference(config.privateKey, env);
  const secret = resolveTokenReference(config.webhookSecret, env);
  const host = resolvePullRequestHost(config.host, 'github');
  if (id == null || key == null || secret == null || host == null) {
    return null;
  }
  const timeoutMs =
    config.requestTimeoutSeconds == null
      ? DEFAULT_REQUEST_TIMEOUT_MS
      : config.requestTimeoutSeconds * 1000;
  // Only binding needs the OAuth client, so deliveries are verified without it.
  const clientId = config.clientId == null ? null : resolveTokenReference(config.clientId, env);
  const clientSecret =
    config.clientSecret == null ? null : resolveTokenReference(config.clientSecret, env);
  const client = clientId && clientSecret ? { id: clientId, secret: clientSecret } : undefined;
  const accessTtlMs =
    config.accessTtlSeconds == null ? ACCESS_TTL_MS : config.accessTtlSeconds * 1000;
  return {
    app: { id, key: pem(key), host, timeoutMs, ...(client && { client }) },
    secret,
    accessTtlMs,
  };
}

/**
 * What `endpoints.agents.events` resolves to against the environment, or `null` while events
 * are off, which they are unless `enabled` is true. The config holds only the names of the
 * variables; the values are read here and go no further than the returned object.
 */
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
      fanout: config.limits?.fanout ?? LIMITS.fanout,
    },
    maxBodyBytes: config.maxBodyBytes ?? MAX_BODY_BYTES,
    github: resolveGitHub(config.github, env),
    window: windowSettings(config),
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
  /** The most of a subscription's runs one request for its history may ask for. */
  listed: number;
}

export const RUN_DEFAULTS: RunSettings = {
  perHour: 20,
  maxPerHour: 100,
  failures: 5,
  staleMs: 30 * 60_000,
  listed: 20,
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
    listed: runs?.listed ?? RUN_DEFAULTS.listed,
  };
}
