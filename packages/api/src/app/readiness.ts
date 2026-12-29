import { logger } from '@librechat/data-schemas';
import { serverReadinessSchema } from 'librechat-data-provider';
import type { TCustomConfig, TServerReadinessChecks } from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type { Probe } from './probe';
import { isShutdownInProgress } from './shutdown';
import { createProbe } from './probe';

/** One connection to one Redis server. */
type Pingable = { ping(): Promise<unknown> };

type NodeRedisReadiness = Pingable & { isReady: boolean };

/** A cluster's own `ping` reaches any one node, so each master is asked through `nodes`. */
type IoRedisReadiness = Pingable & { status: string; nodes?(role: 'master'): Pingable[] };

/** The subset of a Node Redis cluster that reports per-master connectivity. */
type NodeRedisClusterReadiness = {
  isOpen: boolean;
  masters: ReadonlyArray<{ client?: NodeRedisReadiness }>;
};

export type RedisReadinessClients = {
  useRedis: boolean;
  ioredis: IoRedisReadiness | null;
  keyv: NodeRedisReadiness | NodeRedisClusterReadiness | null;
};

export type ReadinessOptions = {
  checks?: Partial<TServerReadinessChecks>;
  isOpenIdReady?: () => boolean;
  isDraining?: () => boolean;
  /** Resolves when the database answers in time. Called only with `checks.database`. */
  pingDatabase?: (limitMs: number) => Promise<unknown>;
  /** How long Redis or the database may stay silent before the server is not ready. */
  silentMs?: number;
};

export type OpenIdReadinessState = {
  markReady: () => void;
  isReady: () => boolean;
};

export type OpenIdReadinessSettings = {
  socialLoginEnabled: boolean;
  clientId?: string;
  clientSecret?: string;
  issuer?: string;
  scope?: string;
  sessionSecret?: string;
  usePkce: boolean;
};

export type ServerReadinessSettings = {
  checks: TServerReadinessChecks;
  silentMs: number;
  openIdReadiness: OpenIdReadinessState;
};

/** Resolves YAML checks and OpenID applicability for the server entrypoint. */
export function createServerReadinessSettings(
  config: TCustomConfig | undefined,
  openId: OpenIdReadinessSettings,
): ServerReadinessSettings {
  const { checks, silentMs } = serverReadinessSchema.parse(config?.server?.readiness ?? {});
  const openIdConfigured = Boolean(
    openId.socialLoginEnabled &&
      openId.clientId &&
      (openId.usePkce || openId.clientSecret?.trim()) &&
      openId.issuer &&
      openId.scope &&
      openId.sessionSecret,
  );
  const shouldGateOnOpenId = checks.oidc && openIdConfigured;
  if (checks.oidc && !shouldGateOnOpenId) {
    logger.warn(
      '[readiness] The OIDC readiness check is enabled, but OpenID login is disabled or not configured; skipping the check.',
    );
  }

  return { checks, silentMs, openIdReadiness: createOpenIdReadiness(shouldGateOnOpenId) };
}

/** Tracks this process's OpenID registration without relying on Passport's internal strategy map. */
export function createOpenIdReadiness(enabled: boolean): OpenIdReadinessState {
  let ready = !enabled;

  return {
    markReady: () => {
      ready = true;
    },
    isReady: () => ready,
  };
}

/**
 * A Node Redis cluster stays `isOpen` while an individual master reconnects, and every
 * key in that master's slots fails meanwhile. Masters connect eagerly (the client does
 * not set `minimizeConnections`), so each one must have a ready client.
 */
function isKeyvReady(keyv: NodeRedisReadiness | NodeRedisClusterReadiness): boolean {
  if ('isReady' in keyv) {
    return keyv.isReady;
  }
  return (
    keyv.isOpen &&
    keyv.masters.length > 0 &&
    keyv.masters.every((master) => master.client?.isReady === true)
  );
}

/**
 * Whether the shared Redis clients can serve commands. Always true when Redis is disabled.
 * A configured client that is missing, reconnecting, closed or ended counts as not ready,
 * because requests that touch the cache (sessions, OAuth state, rate limits) fail until it
 * recovers.
 */
export function isRedisReady({ useRedis, ioredis, keyv }: RedisReadinessClients): boolean {
  if (!useRedis) {
    return true;
  }
  if (ioredis?.status !== 'ready' || keyv == null) {
    return false;
  }
  return isKeyvReady(keyv);
}

/**
 * Asks each server that the shared clients use now, so one that a cluster has replaced no longer
 * counts. An error is an answer too: the server sent it, or the client noticed a lost connection,
 * which `isRedisReady` reports. There is no time limit, because these connections carry the real
 * requests as well: while one is silent, so is Redis for this server.
 */
function createRedisProbe({ ioredis, keyv }: RedisReadinessClients, silentMs?: number): Probe {
  const probes = new WeakMap<Pingable, Probe>();
  const getProbe = (connection: Pingable): Probe => {
    const known = probes.get(connection);
    if (known) return known;
    const probe = createProbe('Redis', () => connection.ping().catch(() => undefined), silentMs);
    probes.set(connection, probe);
    return probe;
  };
  return async () => {
    const connections = [
      ...(ioredis?.nodes?.('master') ?? [ioredis]),
      ...(keyv && 'masters' in keyv ? keyv.masters.map(({ client }) => client) : [keyv]),
    ].filter((connection) => connection != null);
    const answers = await Promise.all(connections.map((connection) => getProbe(connection)()));
    return answers.every(Boolean);
  };
}

/** The services whose connections can look fine while they answer nothing. */
function createProbes(
  redis: RedisReadinessClients,
  { checks, pingDatabase, silentMs }: ReadinessOptions,
): Probe[] {
  const probes: Probe[] = [];
  if (checks?.redis !== false && redis.useRedis) {
    probes.push(createRedisProbe(redis, silentMs));
  }
  if (checks?.database === true && pingDatabase) {
    probes.push(createProbe('The database', pingDatabase, silentMs));
  }
  return probes;
}

function areReadinessChecksPassing(
  redis: RedisReadinessClients,
  { checks, isOpenIdReady }: ReadinessOptions,
): boolean {
  if (checks?.redis !== false && !isRedisReady(redis)) {
    return false;
  }
  if (checks?.oidc === true && !isOpenIdReady?.()) {
    return false;
  }
  return true;
}

/**
 * `/readyz` handler: 503 until startup completes, and again whenever Redis is configured
 * but disconnected or silent, or the database is silent and `checks.database` is on, so
 * readiness-gated orchestration stops routing to a pod that cannot serve authenticated
 * traffic. `/livez` stays unconditional so a Redis blip does not trigger a liveness
 * restart loop.
 */
export const createReadinessHandler = (
  isServerReady: () => boolean,
  redis: RedisReadinessClients,
  options: ReadinessOptions = {},
): ((_req: Request, res: Response) => Promise<void>) => {
  const probes = createProbes(redis, options);
  const isReady = (): boolean =>
    !options.isDraining?.() && isServerReady() && areReadinessChecksPassing(redis, options);
  const areAnswering = async (): Promise<boolean> =>
    (await Promise.all(probes.map((probe) => probe()))).every(Boolean);

  return async (_req, res) => {
    /* Checked again afterwards: a shutdown may have begun while the services were asked. */
    if (isReady() && (await areAnswering()) && isReady()) {
      res.status(200).send('OK');
      return;
    }
    res.status(503).send('NOT_READY');
  };
};

/** Keep stop requests available and refuse new chat turns before they are accepted. */
export const createChatReadinessGate =
  (isServerReady: () => boolean, isDraining: () => boolean): RequestHandler =>
  (req, res, next) => {
    if (req.method !== 'POST' || req.path === '/abort' || (!isDraining() && isServerReady())) {
      next();
      return;
    }
    res.set('Retry-After', '1');
    res.status(503).json({
      code: 'SERVER_NOT_READY',
      error: 'Server is not ready. Please retry shortly.',
    });
  };

/** Per-worker readiness: a healthy sibling must not admit work to an initializing worker. */
export function createStartupReadiness(
  redis: RedisReadinessClients,
  options: ReadinessOptions = {},
): {
  handler: RequestHandler;
  gate: RequestHandler;
  markReady: () => void;
} {
  let initialized = false;
  const isDraining = (): boolean => options.isDraining?.() ?? isShutdownInProgress();
  /* Reads known state only, because every API request passes here. */
  const gate: RequestHandler = (_req, res, next) => {
    if (!isDraining() && initialized && areReadinessChecksPassing(redis, options)) {
      next();
      return;
    }
    res.set('Retry-After', '1');
    res.status(503).json({
      code: 'SERVER_NOT_READY',
      error: 'Server is not ready. Please retry shortly.',
    });
  };
  return {
    handler: createReadinessHandler(() => initialized, redis, { ...options, isDraining }),
    gate,
    markReady: () => {
      if (isDraining()) {
        return;
      }
      initialized = true;
    },
  };
}
