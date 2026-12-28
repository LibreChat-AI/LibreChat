import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { logger, tenantStorage } from '@librechat/data-schemas';
import { ConnectionError, PermissionBits, connectionTokenSchema } from 'librechat-data-provider';
import type {
  ConnectionErrorCode,
  ConnectionRemoved,
  AdminConnection,
  Connection,
} from 'librechat-data-provider';
import type { Connections, Subscriptions, Watches } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { TokenHooks, TokenStore } from './provider';
import type { EventsConfigSource } from './settings';
import type { ConnectionSharing } from './sharing';
import type { ServerRequest } from '~/types/http';
import type { TokenUpkeep } from './handlers';
import type { Providers } from './providers';
import { CONNECTION_DEFAULTS, connectionSettings, eventSettings } from './settings';
import { ProviderError, ReconcileStopped } from './provider';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '~/pulls/shared';
import { isTopologySafeToArm } from '~/schedules/topology';
import { getSafeErrorMetadata } from '~/utils/errors';

/** A connection id as the store issues it: anything else names nothing and is not looked up. */
const ID = /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The token of one of a user's GitHub integration accounts that serves events: `unusable` when
 * the account is not theirs, does not serve events, or must be reconnected first.
 */
export type IntegrationEventToken = (
  user: NonNullable<ServerRequest['user']>,
  accountId: string,
  host: string,
) => Promise<{ ok: true; token: string } | { ok: false; error: { code: 'unusable' } }>;

const removalGrace = (timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) => 3 * timeoutMs;

export interface TokenHandlersDeps {
  /** The caller's tenant's connections; the store never reads or writes another tenant's. */
  connections: Pick<
    Connections,
    'token' | 'get' | 'held' | 'withdraw' | 'withdrawIntegration' | 'acceptsEvents'
  >;
  /** Reads an integration account's token, where users sign in to GitHub. */
  integrationToken?: IntegrationEventToken;
  /** The deployment's configuration, read per request so a reload applies. */
  getAppConfig: () => Promise<EventsConfigSource | null | undefined>;
  env: Readonly<Record<string, string | undefined>>;
  /** The listed providers, opened with where token connections are kept. */
  providers: Pick<Providers, 'get'>;
  /**
   * Connections as shared credentials: a token connection is owned by whoever added it and
   * shared with nobody else, and only a holder of its delete bit may remove it.
   */
  sharing: Pick<ConnectionSharing, 'describe' | 'welcome'>;
  /** Wakes the reconcile job, which removes a withdrawn connection and its webhooks. */
  nudge: () => void;
}

function refuse(res: Response, status: number, code: ConnectionErrorCode, error: string) {
  return res.status(status).json({ error, code });
}

function view(connection: Connection): AdminConnection {
  return {
    id: connection.id,
    provider: connection.provider,
    installation: connection.installation,
    account: { id: connection.account.id, name: connection.account.name },
    status: connection.status,
    createdBy: connection.createdBy,
    ...(connection.kind != null && { kind: connection.kind }),
    ...(connection.name != null && { name: connection.name }),
    ...(connection.integration != null && { integration: connection.integration }),
    hooks: [],
  };
}

/**
 * GitHub token connections, for anyone the agent events permission lets set events up: adding
 * one with their own token, and removing one they may delete. The routes check the permission;
 * every read and write here is the caller's own tenant's.
 *
 * The token is checked with GitHub, stored encrypted and never returned, logged or audited.
 * The connection's webhooks are made by the reconcile its subscriptions start, signed with a
 * secret made here that only the store and GitHub ever hold.
 */
export function createTokenHandlers(deps: TokenHandlersDeps): {
  create: (req: ServerRequest, res: Response) => Promise<Response>;
  remove: (req: ServerRequest, res: Response) => Promise<Response>;
  /**
   * Withdraws a token connection for a removal made another way, such as by an operator: `true`
   * when it was one, and the reconcile job now removes it and its webhooks.
   */
  withdraw: (connection: Pick<Connection, 'id' | 'kind'>) => Promise<boolean>;
  /**
   * Withdraws the connections a user backed with an integration account they disconnected, so
   * the reconcile job removes them: how many.
   */
  release: (userId: string, accountId: string) => Promise<number>;
  sweep: (ids: string[], erasing: boolean) => Promise<number>;
} {
  /**
   * GitHub's token connections as the deployment has them now, and whether a new one may be
   * added: the deployment lists the `github_token` kind. `null` while events are off or GitHub
   * cannot be opened.
   */
  async function opened(
    cleanup = false,
  ): Promise<{ hooks: TokenHooks; offered: boolean; host: string; timeoutMs: number } | null> {
    const config = await deps.getAppConfig();
    const events = config?.endpoints?.agents?.events;
    // Turning off deliveries must not prevent removing existing webhooks.
    const settings = eventSettings(cleanup ? { ...events, enabled: true } : events, deps.env);
    const hooks = settings == null ? null : deps.providers.get('github', settings)?.tokens;
    return hooks == null || settings?.github == null
      ? null
      : {
          hooks,
          offered: settings.github.tokens,
          host: settings.github.host,
          timeoutMs: settings.github.timeoutMs,
        };
  }

  async function create(req: ServerRequest, res: Response): Promise<Response> {
    const user = req.user;
    if (!user?.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const parsed = connectionTokenSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid token connection');
    }
    try {
      const available = await opened();
      if (available == null) {
        return refuse(res, 503, ConnectionError.unconfigured, 'Events are not set up');
      }
      if (!available.offered) {
        return refuse(res, 403, ConnectionError.kind, 'Token connections are not offered');
      }
      const body = parsed.data;
      let token: string;
      if ('integration' in body) {
        const read =
          deps.integrationToken == null
            ? null
            : await deps.integrationToken(user, body.integration, available.host);
        if (read == null || !read.ok) {
          return refuse(res, 400, ConnectionError.integration, 'The account cannot be used');
        }
        token = read.token;
      } else {
        token = body.token;
      }
      const account = await available.hooks.account(token);
      if (!account.ok) {
        return account.error.code === 'limited'
          ? refuse(res, 429, ConnectionError.unavailable, 'GitHub is limiting requests')
          : refuse(res, 400, ConnectionError.token, 'GitHub does not accept the token');
      }
      const { reused, ...connection } = await deps.connections.token({
        account: account.value,
        ...('integration' in body ? { integration: body.integration } : { token }),
        secret: randomBytes(32).toString('hex'),
        ...(body.name != null && { name: body.name }),
        createdBy: user.id,
      });
      // GitHub may have answered after the disconnect sweep. Never grant access to an orphan.
      if ('integration' in body) {
        let linked = false;
        try {
          linked = await deps.connections.acceptsEvents(
            user.id,
            body.integration,
            account.value.id,
          );
        } finally {
          // A disconnect can still roll back. Only undo our own insertion.
          if (!linked && !reused) await withdraw(connection);
        }
        if (!linked)
          return refuse(res, 400, ConnectionError.integration, 'The account cannot be used');
      }
      await deps.sharing.welcome(connection);
      logger.info(`[events] token connection ${connection.id} added`);
      return res.status(201).json(view(connection));
    } catch (error) {
      if (error instanceof ProviderError) {
        logger.warn('[events] GitHub could not be asked about a token', {
          code: error.code,
          ...(error.status != null && { status: error.status }),
        });
        return refuse(res, 503, ConnectionError.unavailable, 'GitHub is not reachable');
      }
      logger.error('[events] a token connection could not be added', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to add the token connection' });
    }
  }

  async function remove(req: ServerRequest, res: Response): Promise<Response> {
    const user = req.user;
    if (!user?.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { id = '' } = req.params as { id?: string };
    if (!ID.test(id)) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid connection id');
    }
    try {
      const connection = await deps.connections.get(id);
      const [access] =
        connection?.kind === 'github_token'
          ? await deps.sharing.describe([connection], {
              id: user.id,
              ...(user.role != null && { role: user.role }),
              ...(user.tenantId != null && { tenantId: user.tenantId }),
            })
          : [null];
      // One the caller may not see answers as one that does not exist.
      if (connection == null || access == null) {
        return refuse(res, 404, ConnectionError.missing, 'Connection not found');
      }
      if ((access.permissions & PermissionBits.DELETE) === 0) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      // Withdrawn now, so it takes no more deliveries; the reconcile job deletes its webhooks
      // and then the connection, retrying while GitHub cannot be asked.
      if ((await deps.connections.withdraw(connection.id)) == null) {
        return refuse(res, 404, ConnectionError.missing, 'Connection not found');
      }
      deps.nudge();
      const body: ConnectionRemoved = { id: connection.id, removed: true };
      return res.status(200).json(body);
    } catch (error) {
      logger.error('[events] a token connection could not be removed', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to remove the connection' });
    }
  }

  async function withdraw(connection: Pick<Connection, 'id' | 'kind'>): Promise<boolean> {
    if (connection.kind !== 'github_token') return false;
    if ((await deps.connections.withdraw(connection.id)) == null) return false;
    deps.nudge();
    return true;
  }

  async function sweep(ids: string[], erasing: boolean): Promise<number> {
    if (ids.length === 0) return 0;
    // Keep the grant available until the account job finishes its bounded attempts.
    const available = await opened(true);
    if (available != null) {
      const grace = erasing ? available.timeoutMs : removalGrace(available.timeoutMs);
      // Bound the entire removal as well as each HTTP call. Do not start another target
      // when the budget is spent, even on an account with many repositories.
      const deadline = Date.now() + (erasing ? 3 : 6) * available.timeoutMs;
      const guard = async () => Date.now() < deadline;
      const reconcile = async (id: string) => {
        if (!(await available.hooks.reconcile(id, guard, grace, true))) {
          throw new Error('GitHub webhook removal is pending');
        }
      };
      let incomplete = false;
      const pending: string[] = [];
      for (const id of ids) {
        // Once withdrawal commits, no new create can start. Only an outstanding
        // or unconfirmed POST requires waiting during user erasure.
        const late =
          erasing &&
          (await deps.connections.held(id))?.hooks.some(
            (hook) => hook.status === 'pending' || hook.error === 'unavailable',
          );
        try {
          await reconcile(id);
        } catch (error) {
          if (error instanceof ReconcileStopped) throw error;
          incomplete = true;
          continue;
        }
        if (late || (!erasing && (await deps.connections.held(id))?.hooks.length)) pending.push(id);
      }
      if (incomplete) throw new Error('GitHub webhook removal is pending');
      // A create already sent to GitHub can land after the first sweep. Keep the grant
      // through one grace period for the whole account, then check every recorded target.
      if (pending.length) await delay(grace);
      for (const id of pending) {
        await reconcile(id);
        if ((await deps.connections.held(id))?.hooks.length) {
          throw new Error('GitHub webhook removal could not be confirmed');
        }
      }
    }
    deps.nudge();
    if (available == null) throw new Error('GitHub webhook cleanup unavailable');
    return ids.length;
  }

  return {
    create,
    remove,
    withdraw,
    sweep,
    release: async (user, account) =>
      sweep(await deps.connections.withdrawIntegration(user, account), false),
  };
}

export interface TokenUpkeepDeps {
  getAppConfig: () => Promise<EventsConfigSource | null | undefined>;
  env: Readonly<Record<string, string | undefined>>;
  /** The listed providers, opened with where token connections are kept. */
  providers: Pick<Providers, 'get'>;
  /** Asks for a connection's webhooks to be brought in line: its wanted revision + 1. */
  bump: (id: string) => Promise<boolean>;
  /** Wakes the reconcile job. */
  nudge: () => void;
}

/**
 * What saving a subscription on a token connection asks of GitHub: whether its token may make
 * the webhooks the subscription's repository filter needs, and a change of what its webhooks
 * must be. The change is only recorded; the leader's reconcile job applies it.
 */
export function createTokenUpkeep(deps: TokenUpkeepDeps): TokenUpkeep {
  async function hooks(): Promise<TokenHooks | null> {
    const config = await deps.getAppConfig();
    const settings = eventSettings(config?.endpoints?.agents?.events, deps.env);
    return settings == null ? null : (deps.providers.get('github', settings)?.tokens ?? null);
  }

  return {
    async check(connection, filters, writers = true) {
      const found = await hooks();
      if (found == null) return 'unavailable';
      const targets = found.targets(filters ?? undefined);
      if (targets.length === 0) return 'repositories';
      const answer = writers
        ? await found.check(connection.id, targets)
        : await found.check(connection.id, targets, false);
      if (answer === 'ok' || answer === 'unavailable' || answer === 'private_access') return answer;
      if (answer === 'gone') return 'connection';
      const { target, need } = answer;
      return { code: 'forbidden', detail: { target, ...(need != null && { need }) } };
    },
    async changed(connection) {
      // A failure reaches the request: the revision is what the job works from.
      if (await deps.bump(connection)) deps.nudge();
    },
  };
}

/**
 * Where token connections are kept, from the connection, subscription and watch stores: what
 * the GitHub source asks with a token, and what a token connection's webhooks must deliver. A
 * webhook posts to the connection's own address at the receiver, on `DOMAIN_SERVER`.
 */
export function createTokenStore(deps: {
  connections: Pick<
    Connections,
    'held' | 'deferHooks' | 'canChangeHooks' | 'settle' | 'pending' | 'remove' | 'tombstone'
  >;
  /**
   * The token of the integration account a connection is backed by: `null` once the account can
   * no longer give one (disconnected, expired, needing reconnect). Throws while it cannot be
   * read for now, so the pass that asked retries later.
   */
  integration?: (connection: Connection, host: string, preview?: boolean) => Promise<string | null>;
  subscriptions: Pick<Subscriptions, 'listening'>;
  watches: Pick<Watches, 'labels'>;
  /** Removes a removed connection's access entries. */
  forget?: (connection: Connection) => Promise<void>;
  env: Readonly<Record<string, string | undefined>>;
}): TokenStore {
  const origin = (deps.env.DOMAIN_SERVER || 'http://localhost:3080').replace(/\/+$/, '');
  return {
    canChangeHooks: deps.connections.canChangeHooks,
    async held(id, host, preview) {
      const stored = await deps.connections.held(id);
      if (stored == null) return null;
      if (preview && (stored.connection.removing || !preview(stored.hooks))) return null;
      // A legacy link may retain its original token. The account now owns access.
      if (stored.connection.integration == null && stored.token != null)
        return { ...stored, token: stored.token };
      let token: string | null = null;
      try {
        if (stored.connection.integration != null && deps.integration != null && host != null) {
          token = await deps.integration(stored.connection, host, preview != null);
        }
      } finally {
        if (!preview && token == null) await deps.connections.deferHooks(id);
      }
      if (token != null) return { ...stored, token };
      // A withdrawn connection without a grant can only be removed locally.
      return stored.connection.removing === true ? { ...stored, token: '' } : null;
    },
    settle: (id, hooks, revision) => deps.connections.settle(id, hooks, revision),
    pending: (limit, refreshMs, graceMs) => deps.connections.pending(limit, refreshMs, graceMs),
    tombstone: (id) => deps.connections.tombstone(id),
    wanted: (connection) => deps.subscriptions.listening(connection),
    watched: (connection) => deps.watches.labels(connection),
    ingress: (id) => `${origin}/api/agents/events/in/github/${id}`,
    async finish(connection, left = 0) {
      // A connection's record and its access entries are in its own tenant, whichever request
      // or timer woke the job. The entries go first, so the record is still there to retry from
      // if removing them throws.
      const removal = async () => {
        await deps.forget?.(connection);
        await deps.connections.remove(connection.id);
      };
      await (connection.tenantId == null
        ? removal()
        : tenantStorage.run({ tenantId: connection.tenantId }, removal));
      if (left > 0) {
        logger.warn(
          `[events] token connection ${connection.id} removed; up to ${left} of its webhooks ` +
            'remain at GitHub, whose deliveries are refused',
        );
        return;
      }
      logger.info(`[events] token connection ${connection.id} removed from LibreChat`);
    },
  };
}

export interface TokenReconcilerDeps {
  getAppConfig: (options: { baseOnly: true }) => Promise<EventsConfigSource | null | undefined>;
  env: Readonly<Record<string, string | undefined>>;
  /** The listed providers, opened with where token connections are kept. */
  providers: Pick<Providers, 'get'>;
  /**
   * Token connections behind what is wanted, being removed (a tombstone once `graceMs` passed), or
   * not reconciled for `refreshMs`.
   */
  pending: (limit: number, refreshMs: number, graceMs: number) => Promise<string[]>;
  /** Token connections being removed, for a pass that cannot ask GitHub. */
  withdrawn: Connections['withdrawn'];
  /** Removes a connection's record, its token with it, and its access entries. */
  finish: TokenStore['finish'];
  /** Account removals claim their own work, including on deployments without an event leader. */
  recover?: (limit: number) => Promise<void>;
  /** Whether this replica leads; only the leader reconciles. */
  leads: () => Promise<boolean>;
  /** Whether the replicas can coordinate who leads; the topology check when omitted. */
  canArm?: () => boolean;
}

/**
 * The one job that keeps token connections' webhooks in line with what is wanted: on the leader
 * only, one connection at a time, in order. Requests only record a change (a revision) and wake
 * it; a pass takes every connection behind, and a change that arrives during a pass leaves its
 * connection behind for the next one. There is nothing to coordinate between passes or replicas:
 * every step is idempotent and a revision is applied by compare-and-set.
 *
 * While events are off, or GitHub is not set up, a pass asks GitHub nothing. It only removes the
 * connections being removed, so that nobody's token is kept until events are turned on again.
 */
export function createTokenReconciler(deps: TokenReconcilerDeps): {
  pass: () => Promise<{ reconciled: number; failed: number; end: 'done' | 'follower' | 'off' }>;
  nudge: () => void;
  initialize: () => Promise<void>;
  stop: () => Promise<void>;
} {
  const canArm = deps.canArm ?? isTopologySafeToArm;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let recovery: Promise<unknown> | undefined;
  let again = false;
  let stopped = false;
  let started = false;
  let intervalMs: number = CONNECTION_DEFAULTS.reconcileMs;
  let batch: number = CONNECTION_DEFAULTS.batch;
  let refreshMs: number = CONNECTION_DEFAULTS.refreshMs;
  let graceMs: number = removalGrace();

  async function hooks(): Promise<TokenHooks | null> {
    const config = (await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events;
    const rule = connectionSettings(config);
    intervalMs = rule.reconcileMs;
    batch = rule.batch;
    refreshMs = rule.refreshMs;
    const settings = eventSettings(config, deps.env);
    // Longer than two of the longest requests: a pass in flight when a removal began has made, or
    // given up on, any webhook by the time the tombstone is swept.
    graceMs = removalGrace(settings?.github?.timeoutMs);
    return settings == null ? null : (deps.providers.get('github', settings)?.tokens ?? null);
  }

  /** Asked before each change: a pass ends where it may no longer make one. */
  const guard = async () => !stopped && (await deps.leads());

  /** Removes the connections being removed without asking GitHub, whose webhooks may stay there. */
  async function discard() {
    const done = { reconciled: 0, failed: 0, end: 'off' as const };
    for (const { connection, hooks: left } of await deps.withdrawn(batch)) {
      if (!(await guard())) break;
      try {
        await deps.finish(connection, left);
        done.reconciled += 1;
      } catch (error) {
        done.failed += 1;
        logger.error(
          '[events] a withdrawn token connection could not be removed',
          getSafeErrorMetadata(error),
        );
      }
    }
    return done;
  }

  async function pass() {
    if (!(await deps.leads())) return { reconciled: 0, failed: 0, end: 'follower' as const };
    const found = await hooks();
    if (found == null) return discard();
    const done = { reconciled: 0, failed: 0, end: 'done' as const };
    for (const id of await deps.pending(batch, refreshMs, graceMs)) {
      if (!(await guard())) break;
      try {
        if (await found.reconcile(id, guard, graceMs)) done.reconciled += 1;
        else done.failed += 1;
      } catch (error) {
        if (error instanceof ReconcileStopped) break;
        done.failed += 1;
        logger.error('[events] a token connection could not be reconciled', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return done;
  }

  /** One run at a time in this process: a wake during a run runs once more after it. */
  function run(): void {
    if (stopped) return;
    if (!recovery && deps.recover) {
      recovery = deps
        .recover(batch)
        .catch((error: unknown) =>
          logger.error('[events] Account recovery failed', getSafeErrorMetadata(error)),
        )
        .finally(() => {
          recovery = undefined;
        });
    }
    if (!armed) return;
    if (running) {
      again = true;
      return;
    }
    running = pass()
      .catch((error: unknown) =>
        logger.error('[events] token connection reconcile pass failed', {
          error: error instanceof Error ? error.name : 'unknown',
        }),
      )
      .finally(() => {
        running = undefined;
        if (again) {
          again = false;
          run();
        }
      });
  }

  function arm(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      run();
      arm();
    }, intervalMs);
    timer.unref?.();
  }

  /** Whether the job may run here: started, and on a deployment whose replicas can coordinate. */
  let armed = false;

  return {
    pass,
    // A wake from a request runs only where the job itself was allowed to start.
    nudge: () => {
      if (armed) run();
    },
    async initialize() {
      if (started || stopped) return;
      started = true;
      if (!canArm()) {
        logger.warn(
          '[events] token connection reconcile NOT started: the replicas of this deployment ' +
            'cannot coordinate. Enable a shared stream store (USE_REDIS_STREAMS), or set ' +
            'SCHEDULES_SINGLE_PROCESS=true to assert this deployment runs exactly one replica.',
        );
        if (deps.recover) {
          run();
          arm();
        }
        return;
      }
      armed = true;
      await hooks().catch(() => null);
      run();
      arm();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await Promise.all([running, recovery]);
    },
  };
}
