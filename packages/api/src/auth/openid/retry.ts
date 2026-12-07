import { logger } from '@librechat/data-schemas';
import { openIdDiscoverySchema } from 'librechat-data-provider';
import type { TOpenIdDiscoveryConfig } from 'librechat-data-provider';

type DiscoveryField = 'startupAttempts' | 'retryDelayMs';

export type OpenIdDiscoveryEnv = {
  startupAttempts?: string;
  retryDelayMs?: string;
};

export type OpenIdRegistrationOptions<TConfig> = {
  /** Runs discovery and registers the `openid` strategy; resolves `null` when discovery fails. */
  setupOpenId: () => Promise<TConfig | null>;
  /** Registers the `openidJwt` strategy for a discovered configuration. */
  registerJwtStrategy: (config: TConfig) => void;
  reuseTokens: boolean;
  /** Settings from `registration.openidDiscovery` in `librechat.yaml`. */
  discovery?: Partial<TOpenIdDiscoveryConfig>;
  /** Raw `OPENID_DISCOVERY_RETRY_*` values, used for fields the YAML leaves unset. */
  env?: OpenIdDiscoveryEnv;
  /** Shares discovery attempts with callers that cannot wait for the next scheduled retry. */
  trigger?: OpenIdDiscoveryTrigger;
};

/** Runs one OpenID discovery attempt at a time for the startup attempts, the background retries,
 *  and requests that need OpenID before the next scheduled retry. */
export interface OpenIdDiscoveryTrigger {
  /** Runs an attempt now, or joins the attempt in progress. With `minIntervalMs`, a call within
   *  that time of the last failed attempt first waits for the rest of it, and all calls that wait
   *  share one attempt. Resolves `true` once OpenID is registered, and `false` when the attempt
   *  fails or registration has not started. */
  retry: (minIntervalMs?: number) => Promise<boolean>;
  /** Sets the attempt that `retry` runs; `registerOpenIdWithRetry` calls it. */
  setAttempt: (attempt: () => Promise<boolean>) => void;
}

export interface OpenIdDiscoveryTriggerDeps {
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

export function createOpenIdDiscoveryTrigger({
  now = Date.now,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: OpenIdDiscoveryTriggerDeps = {}): OpenIdDiscoveryTrigger {
  let attempt: (() => Promise<boolean>) | null = null;
  let pending: Promise<boolean> | null = null;
  let deferred: Promise<boolean> | null = null;
  let failedAt: number | null = null;
  let registered = false;

  function start(): Promise<boolean> {
    if (registered) {
      return Promise.resolve(true);
    }
    if (!attempt) {
      return Promise.resolve(false);
    }
    if (!pending) {
      pending = attempt()
        .then((ok) => {
          registered = ok;
          return ok;
        })
        .finally(() => {
          pending = null;
          if (!registered) {
            failedAt = now();
          }
        });
    }
    return pending;
  }

  return {
    retry(minIntervalMs = 0) {
      if (registered || !attempt || pending) {
        return start();
      }
      const remainingMs = failedAt == null ? 0 : failedAt + minIntervalMs - now();
      if (remainingMs <= 0) {
        return start();
      }
      if (!deferred) {
        deferred = wait(remainingMs)
          .then(start)
          .finally(() => {
            deferred = null;
          });
      }
      return deferred;
    },
    setAttempt(next) {
      attempt = next;
    },
  };
}

function resolveField(
  field: DiscoveryField,
  configured: number | undefined,
  raw: string | undefined,
): number {
  const fieldSchema = openIdDiscoverySchema.shape[field];
  if (configured != null) {
    return configured;
  }
  if (raw == null || raw.trim() === '') {
    return fieldSchema.parse(undefined);
  }
  const parsed = fieldSchema.safeParse(Number(raw));
  if (parsed.success) {
    return parsed.data;
  }
  const fallback = fieldSchema.parse(undefined);
  logger.warn(`[OpenID] Ignoring invalid discovery ${field} "${raw}"; using ${fallback}.`);
  return fallback;
}

/** Resolves discovery retry settings: YAML first, then environment, then the schema defaults. */
export function resolveOpenIdDiscovery(
  discovery?: Partial<TOpenIdDiscoveryConfig>,
  env: OpenIdDiscoveryEnv = {},
): TOpenIdDiscoveryConfig {
  return {
    startupAttempts: resolveField(
      'startupAttempts',
      discovery?.startupAttempts,
      env.startupAttempts,
    ),
    retryDelayMs: resolveField('retryDelayMs', discovery?.retryDelayMs, env.retryDelayMs),
  };
}

const wait = (delay: number) => new Promise<void>((resolve) => setTimeout(resolve, delay));

/**
 * Registers the OpenID strategies, retrying discovery during startup and then in the
 * background until the provider becomes reachable.
 */
export async function registerOpenIdWithRetry<TConfig>({
  setupOpenId,
  registerJwtStrategy,
  reuseTokens,
  discovery,
  env,
  trigger = createOpenIdDiscoveryTrigger(),
}: OpenIdRegistrationOptions<TConfig>): Promise<void> {
  const { startupAttempts, retryDelayMs } = resolveOpenIdDiscovery(discovery, env);

  const tryRegistration = async (): Promise<boolean> => {
    try {
      const config = await setupOpenId();
      if (!config) {
        return false;
      }
      if (reuseTokens) {
        logger.info('OpenID token reuse is enabled.');
        registerJwtStrategy(config);
      }
      logger.info('OpenID Connect configured successfully.');
      return true;
    } catch (error) {
      logger.error('OpenID Connect strategy registration failed.', error);
      return false;
    }
  };
  trigger.setAttempt(tryRegistration);

  for (let attempt = 1; attempt <= startupAttempts; attempt++) {
    if (await trigger.retry()) {
      return;
    }
    if (attempt < startupAttempts) {
      logger.warn(
        `OpenID Connect setup attempt ${attempt}/${startupAttempts} failed. Retrying in ${retryDelayMs}ms.`,
      );
      await wait(retryDelayMs);
    }
  }

  logger.error('OpenID Connect configuration failed - strategy not registered.');

  const scheduleRetry = () => {
    logger.warn(`OpenID Connect configuration is unavailable. Retrying in ${retryDelayMs}ms.`);
    const timer = setTimeout(async () => {
      if (!(await trigger.retry())) {
        scheduleRetry();
      }
    }, retryDelayMs);
    timer.unref?.();
  };

  scheduleRetry();
}
