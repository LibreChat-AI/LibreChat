import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { ConnectionError, connectionStatuses } from 'librechat-data-provider';
import type {
  ConnectionErrorCode,
  ConnectionStatus,
  AdminConnections,
  ConnectionRemoved,
  ConnectionInstall,
  ConnectionSetup,
  AdminConnection,
  InstallProvider,
  Connection,
} from 'librechat-data-provider';
import type { Connections, ConnectionView } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { EventSettings, EventsConfigSource } from '~/agents/events/settings';
import type { Described, Providers } from '~/agents/events/providers';
import type { AdminAuditEvent, RecordAuditEntry } from './audit';
import type { ConnectionSharing } from '~/agents/events/sharing';
import type { Install, Reply } from '~/agents/events/provider';
import type { PullRequestFetch } from '~/pulls/shared';
import type { ServerRequest } from '~/types/http';
import { allowsKind, eventSettings } from '~/agents/events/settings';
import { createProviders } from '~/agents/events/providers';
import { ProviderError } from '~/agents/events/provider';
import { getSafeErrorMetadata } from '~/utils/errors';
import { DEFAULT_GITHUB_HOST } from '~/pulls/github';
import { createAdminAuditEmitter } from './audit';

type Env = Readonly<Record<string, string | undefined>>;

export interface AdminConnectionDeps {
  /**
   * The caller's tenant's connections; the store never reads or writes another tenant's. An
   * install whose provider hands back tokens (Linear) is bound with them in one write.
   */
  connections: Pick<Connections, 'bind' | 'get' | 'list' | 'mark' | 'remove'> &
    Partial<Pick<Connections, 'hooks'>>;
  /** The deployment's configuration, read per request so a reload applies. */
  getAppConfig: () => Promise<EventsConfigSource | null | undefined>;
  /**
   * The process environment: each provider's app credentials by the names the config gives,
   * `JWT_SECRET` to sign install states, `DOMAIN_SERVER` for the webhook URLs, and
   * `DOMAIN_CLIENT` for the callback URL a provider is sent (Linear).
   */
  env: Env;
  /** The deployment's HTTP client, so proxying is the caller's choice. */
  fetch: PullRequestFetch;
  /**
   * The providers a connection can be made to, opened for these handlers. When omitted, the
   * listed providers are opened over `fetch`.
   */
  providers?: Pick<Providers, 'all' | 'get'>;
  /** Audit emission for every write; fail-open unless `auditFailClosed`. */
  recordAuditEntry?: RecordAuditEntry;
  auditFailClosed?: boolean;
  /** Unix time in milliseconds; the system clock when omitted. */
  now?: () => number;
  /**
   * Connections as shared credentials. `describe` says what the caller may do with each, and
   * a list leaves out what is not shared with them; `adopt` gives a newly bound connection its
   * owner. Absent, every connection is listed, as before sharing.
   */
  sharing?: Pick<ConnectionSharing, 'describe' | 'welcome' | 'forget'>;
  /**
   * Withdraws a token connection instead of deleting it: `true` when it was one, and the
   * reconcile job then deletes its webhooks and it. Absent, it is deleted at once and its
   * webhooks stay at GitHub until their owner deletes them.
   */
  withdraw?: (connection: Pick<Connection, 'id' | 'kind'>) => Promise<boolean>;
}

/** Where a provider posts its app's deliveries, below the deployment's public origin. */
export const ingressPath = (provider: string): string => `/api/agents/events/in/${provider}`;
/** Where GitHub posts the app's deliveries, below the deployment's public origin. */
export const INGRESS_PATH: string = ingressPath('github');
/** Binds a state to installs of the events app, so no other signed token is accepted as one. */
const AUDIENCE = 'agent-events-install';
/** How long an install link stays good: enough to pick an account and approve the app. */
const STATE_LIFETIME_S = 600;
const STATE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** A connection's id as the store issues it. */
export const CONNECTION: RegExp =
  /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What an install state carries: who started the install, in which tenant, at which provider.
 * A state signed before states named a provider is GitHub's, the only provider there was.
 */
interface InstallState {
  sub: string;
  tenant: string | null;
  provider: InstallProvider;
  nonce: string;
}

/** A provider whose connections are made by an install and its callback. */
type Flow = Described & { name: InstallProvider };

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

type Action =
  | 'event_connection.bound'
  | 'event_connection.suspended'
  | 'event_connection.resumed'
  | 'event_connection.removed';

function view(connection: ConnectionView): AdminConnection {
  return {
    id: connection.id,
    provider: connection.provider,
    installation: connection.installation,
    account: { id: connection.account.id, name: connection.account.name },
    status: connection.status,
    ...(connection.removing && { removing: true }),
    ...(connection.operatorSuspended !== undefined && {
      operatorSuspended: connection.operatorSuspended,
    }),
    createdBy: connection.createdBy,
    ...(connection.kind != null && { kind: connection.kind }),
    ...(connection.name != null && { name: connection.name }),
    ...(connection.integration != null && { integration: connection.integration }),
  };
}

/** github.com answers every account's picture by its id. Ids of another GitHub host are not its. */
function pictureOf({ provider, account }: ConnectionView, host?: string): string | undefined {
  return provider === 'github' && host === DEFAULT_GITHUB_HOST && /^\d+$/.test(account.id)
    ? `https://avatars.githubusercontent.com/u/${account.id}?s=64`
    : undefined;
}

function refuse(
  res: Response,
  status: number,
  code: ConnectionErrorCode,
  error: string,
  retryAfterMs?: number,
): Response {
  if (retryAfterMs != null) {
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  }
  return res.status(status).json({ error, code });
}

function isStatus(value: unknown): value is ConnectionStatus {
  return (connectionStatuses as readonly unknown[]).includes(value);
}

/** A refusal the provider gave, as the admin API words it; `title` is the provider's name. */
function refused(
  res: Response,
  reply: Extract<Reply<never>, { ok: false }>,
  title: string,
): Response {
  const { code, retryAfterMs } = reply.error;
  if (code === 'missing') {
    return refuse(res, 404, ConnectionError.installation, 'Installation not found for this app');
  }
  if (code === 'limited') {
    return refuse(
      res,
      503,
      ConnectionError.unavailable,
      `${title} is limiting requests`,
      retryAfterMs,
    );
  }
  if (code === 'code') {
    return refuse(res, 400, ConnectionError.code, 'Authorization code is not valid');
  }
  return refuse(res, 502, ConnectionError.refused, `${title} refused the app`);
}

/**
 * Admin routes for the installs of the operator's app at each provider (the GitHub App, the
 * Linear OAuth application): start an install, bind the install the provider reports back to
 * the caller's tenant, list, suspend or resume, and remove. A request that names no provider is
 * GitHub's, as every request was before there was a second one.
 *
 * Binding is a two-step flow. Starting an install signs a short-lived state for the calling
 * admin and tenant into the app's install and authorize links. GitHub returns the admin to the
 * app's Callback URL with an authorization `code`, and the page there (the app's own
 * `/events/connect/github`, or the Admin Panel) posts the installation's id, the code and the
 * state here with the caller's own bearer token. Three proofs must hold:
 * the state names this admin and tenant, so a link someone else crafted binds nothing; the
 * code, redeemed for the admin's GitHub token, shows the admin can access the installation,
 * since the id alone could be anyone's installation of the app; and the app's own token shows
 * the installation is this app's.
 *
 * The first proof is checked here. The links, how the callback reads and the other two proofs
 * are the provider's, through `Provider.callback` and its `Install` setup, so the handlers
 * name no provider: they serve the listed one whose connections are made by a callback.
 */
export function createAdminConnectionHandlers(deps: AdminConnectionDeps): {
  list: (req: ServerRequest, res: Response) => Promise<Response>;
  install: (req: ServerRequest, res: Response) => Promise<Response>;
  bind: (req: ServerRequest, res: Response) => Promise<Response>;
  mark: (req: ServerRequest, res: Response) => Promise<Response>;
  remove: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const { connections, env } = deps;
  const now = deps.now ?? Date.now;
  const emitIntent = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    failClosed: deps.auditFailClosed,
    logPrefix: '[adminConnections]',
  });
  /** An outcome entry records what already happened, so an audit outage does not undo it. */
  const emitOutcome = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    logPrefix: '[adminConnections]',
  });
  const secret = (): string | null => env.JWT_SECRET || null;
  const origin = (env.DOMAIN_SERVER || 'http://localhost:3080').replace(/\/+$/, '');
  const ingress = (provider: string): string => `${origin}${ingressPath(provider)}`;

  const registry = deps.providers ?? createProviders({ fetch: deps.fetch, now });
  /**
   * The providers whose connections are made by an install and its callback, in the order they
   * are listed. A webhook source is made another way, so it is never one of them.
   */
  const flows = registry.all.filter(
    (provider): provider is Flow => provider.callback != null && provider.name !== 'webhook',
  );
  /** The provider a request that names none is for: GitHub, the first listed. */
  const fallback: Flow | undefined = flows[0];

  /** The provider a request names, the default one when it names none, or `null`. */
  function pick(name: unknown): Flow | null {
    if (name == null) {
      return fallback ?? null;
    }
    return flows.find((flow) => flow.name === name) ?? null;
  }

  /** The events config as this request sees it, resolved against the environment. */
  /** Whether the deployment lets an install of this provider's app be made now. */
  async function allowed(provider: string): Promise<boolean> {
    const events = (await deps.getAppConfig())?.endpoints?.agents?.events;
    return allowsKind(events, provider === 'linear' ? 'linear_app' : 'github_app');
  }

  async function resolve(): Promise<EventSettings | null> {
    return eventSettings((await deps.getAppConfig())?.endpoints?.agents?.events, env);
  }

  /**
   * A provider's setup, when an install can be bound: events on, the provider's settings
   * resolving with what binding needs (the app's OAuth client), and a secret to sign states
   * with. `null` otherwise.
   */
  function settings(
    flow: Flow,
    events: EventSettings | null,
  ): { setup: Install; key: string } | null {
    const offered = events == null ? undefined : registry.get(flow.name, events)?.setup;
    const setup = offered?.kind === 'install' ? offered : undefined;
    const key = secret();
    return setup != null && key != null ? { setup, key } : null;
  }

  function verify(state: string, key: string, req: ServerRequest, flow: Flow): boolean {
    if (!STATE.test(state) || state.length > 2048) {
      return false;
    }
    try {
      const claims = jwt.verify(state, key, {
        audience: AUDIENCE,
        algorithms: ['HS256'],
        clockTimestamp: Math.floor(now() / 1000),
      }) as Partial<InstallState>;
      return (
        claims.sub === req.user?.id &&
        (claims.tenant ?? null) === (req.user?.tenantId ?? null) &&
        (claims.provider ?? fallback?.name) === flow.name &&
        typeof claims.nonce === 'string'
      );
    } catch {
      return false;
    }
  }

  /**
   * Records the intent, runs the write, records the outcome. With fail-closed auditing a write
   * never happens without its entry; `null` means the refusal for that was already sent.
   */
  async function audited<T>(
    req: ServerRequest,
    res: Response,
    entry: Omit<AdminAuditEvent, 'outcome'>,
    run: () => Promise<Result<T>>,
  ): Promise<Result<T> | null> {
    try {
      await emitIntent(req, { ...entry, outcome: 'pending' });
    } catch (error) {
      logger.error(
        `[adminConnections] ${entry.action} audit failed (fail-closed), nothing changed`,
        getSafeErrorMetadata(error),
      );
      refuse(res, 500, ConnectionError.audit, 'Failed to record audit entry');
      return null;
    }
    let result: Result<T>;
    try {
      result = await run();
    } catch (error) {
      await emitOutcome(req, { ...entry, outcome: 'failure' });
      throw error;
    }
    await emitOutcome(
      req,
      result.ok
        ? { ...entry, outcome: 'success' }
        : { ...entry, outcome: 'failure', metadata: { ...entry.metadata, reason: result.reason } },
    );
    return result;
  }

  /** Every handler's last word: a provider's outage is a 503, anything else a plain 500. */
  function guard(
    name: string,
    failed: string,
    handler: (req: ServerRequest, res: Response) => Promise<Response>,
  ) {
    return async (req: ServerRequest, res: Response): Promise<Response> => {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      try {
        return await handler(req, res);
      } catch (error) {
        if (error instanceof ProviderError) {
          const title = pick((req.body as { provider?: unknown } | undefined)?.provider)?.title;
          logger.warn(`[adminConnections] ${name}: ${title ?? 'The provider'} unavailable`, {
            code: error.code,
            status: error.status,
          });
          return refuse(
            res,
            503,
            ConnectionError.unavailable,
            `${title ?? 'The provider'} is not reachable`,
          );
        }
        logger.error(`[adminConnections] ${name} error:`, getSafeErrorMetadata(error));
        return res.status(500).json({ error: failed });
      }
    };
  }

  const list = guard('list', 'Failed to list connections', async (req, res) => {
    const [stored, events] = await Promise.all([connections.list(), resolve()]);
    const user = req.user;
    const access =
      deps.sharing && user?.id
        ? await deps.sharing.describe(stored, {
            id: user.id,
            ...(user.role != null && { role: user.role }),
            ...(user.tenantId != null && { tenantId: user.tenantId }),
          })
        : null;
    const found = access ? stored.filter((_, i) => access[i] != null) : stored;
    const shared = access?.filter((entry) => entry != null);
    const providers = flows.map((flow): ConnectionSetup => {
      const callback = settings(flow, events)?.setup.callback;
      return {
        provider: flow.name,
        configured: settings(flow, events) != null,
        ingress: ingress(flow.name),
        ...(callback != null && { callback }),
      };
    });
    // A token connection's webhooks, read in one query for every one listed.
    const tokens = found.filter((connection) => connection.kind === 'github_token');
    const hooks =
      tokens.length > 0 && connections.hooks
        ? await connections.hooks(tokens.map((connection) => connection.id))
        : null;
    const body: AdminConnections = {
      connections: found.map((connection, i) => {
        const entry = shared?.[i];
        const held = hooks?.get(connection.id);
        const avatar = pictureOf(connection, events?.github?.host);
        return {
          ...view(connection),
          ...(avatar != null && { avatar }),
          ...(entry && { access: entry }),
          ...(held && { hooks: held }),
        };
      }),
      ingress: ingress(fallback?.name ?? 'github'),
      configured: providers[0]?.configured ?? false,
      providers,
      tokens: events?.github?.tokens === true,
    };
    return res.status(200).json(body);
  });

  const install = guard('install', 'Failed to start an install', async (req, res) => {
    const { provider } = (req.body ?? {}) as { provider?: unknown };
    const flow = pick(provider);
    if (flow == null && provider != null) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid provider');
    }
    const ready = flow == null ? null : settings(flow, await resolve());
    if (flow == null || ready == null) {
      return refuse(res, 409, ConnectionError.unconfigured, 'Agent events are not configured');
    }
    if (!(await allowed(flow.name))) {
      return refuse(res, 403, ConnectionError.kind, 'This kind of connection is not allowed');
    }
    const { setup, key } = ready;
    const claims: InstallState = {
      sub: req.user!.id,
      tenant: req.user!.tenantId ?? null,
      provider: flow.name,
      nonce: randomUUID(),
    };
    // Dated by the same clock it is checked against.
    const state = jwt.sign({ ...claims, iat: Math.floor(now() / 1000) }, key, {
      audience: AUDIENCE,
      algorithm: 'HS256',
      expiresIn: STATE_LIFETIME_S,
    });
    const links = await setup.start(state);
    if (!links.ok) {
      return refused(res, links, flow.title);
    }
    const body: ConnectionInstall = links.value;
    return res.status(200).json(body);
  });

  const bind = guard('bind', 'Failed to bind the installation', async (req, res) => {
    const sent = (req.body ?? {}) as Readonly<Record<string, unknown>>;
    const { state } = sent;
    const flow = pick(sent.provider);
    const callback = flow?.callback?.(sent) ?? null;
    if (flow == null || callback == null || typeof state !== 'string') {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid installation, state or code');
    }
    if (!(await allowed(flow.name))) {
      return refuse(res, 403, ConnectionError.kind, 'This kind of connection is not allowed');
    }
    const ready = settings(flow, await resolve());
    if (ready == null) {
      return refuse(res, 409, ConnectionError.unconfigured, 'Agent events are not configured');
    }
    const { setup, key } = ready;
    const { title } = flow;
    if (!verify(state, key, req, flow)) {
      return refuse(res, 403, ConnectionError.state, 'Install state is not valid for this admin');
    }
    // The provider's proofs that this admin can access the install, since the id alone could
    // be anyone's install of the app, and that the install is this app's.
    const observed = new Date(now());
    const claimed = await setup.claim(callback);
    if (!claimed.ok) {
      return claimed.error.code === 'inaccessible'
        ? refuse(
            res,
            403,
            ConnectionError.inaccessible,
            `Installation is not accessible to this ${title} account`,
          )
        : refused(res, { ok: false, error: claimed.error }, title);
    }
    const { installation, account, suspended, credentials } = claimed.value;
    const provider = flow.name;
    const done = await audited(
      req,
      res,
      {
        action: 'event_connection.bound',
        severity: 'warning',
        target: { type: 'event_connection', id: installation, name: account.name },
        metadata: { provider, account: account.name },
      },
      async (): Promise<Result<ConnectionView>> => {
        const bound = await connections.bind({
          provider,
          installation,
          account,
          createdBy: req.user!.id,
          providerState: { status: suspended ? 'suspended' : 'active', at: observed },
          ...(credentials != null && { credentials }),
        });
        return bound.ok ? bound : { ok: false, reason: bound.error.code };
      },
    );
    if (done == null) {
      return res;
    }
    if (!done.ok) {
      return done.reason === 'taken'
        ? refuse(res, 409, ConnectionError.taken, 'Installation is bound elsewhere')
        : refuse(res, 404, ConnectionError.missing, 'Connection not found');
    }
    // A connection bound for the first time gets its owner, the binder, and is shared with
    // the tenant as every connection was before sharing. A rebind leaves its sharing alone.
    await deps.sharing?.welcome(done.value);
    return res.status(201).json(view(done.value));
  });

  /** The connection a path names, or `null` once its refusal is sent. */
  async function named(req: ServerRequest, res: Response): Promise<ConnectionView | null> {
    const { id = '' } = req.params as { id?: string };
    if (!CONNECTION.test(id)) {
      refuse(res, 400, ConnectionError.invalid, 'Invalid connection id');
      return null;
    }
    const found = await connections.get(id);
    if (found == null) {
      refuse(res, 404, ConnectionError.missing, 'Connection not found');
    }
    return found;
  }

  function entry(action: Action, connection: Connection): Omit<AdminAuditEvent, 'outcome'> {
    return {
      action,
      severity: 'warning',
      target: {
        type: 'event_connection',
        id: connection.installation,
        name: connection.account.name,
      },
      metadata: { provider: connection.provider, connection: connection.id },
    };
  }

  const mark = guard('mark', 'Failed to update the connection', async (req, res) => {
    const { status } = (req.body ?? {}) as { status?: unknown };
    if (!isStatus(status)) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid status');
    }
    const connection = await named(req, res);
    if (connection == null) {
      return res;
    }
    const held = connection.operatorSuspended ?? connection.status === 'suspended';
    if (held === (status === 'suspended')) {
      return res.status(200).json(view(connection));
    }
    const action =
      status === 'suspended' ? 'event_connection.suspended' : 'event_connection.resumed';
    const done = await audited(
      req,
      res,
      entry(action, connection),
      async (): Promise<Result<ConnectionView>> => {
        const marked = await connections.mark(connection.id, status);
        return marked == null ? { ok: false, reason: 'missing' } : { ok: true, value: marked };
      },
    );
    if (done == null) {
      return res;
    }
    return done.ok
      ? res.status(200).json(view(done.value))
      : refuse(res, 404, ConnectionError.missing, 'Connection not found');
  });

  const remove = guard('remove', 'Failed to remove the connection', async (req, res) => {
    const connection = await named(req, res);
    if (connection == null) {
      return res;
    }
    const done = await audited(
      req,
      res,
      entry('event_connection.removed', connection),
      async (): Promise<Result<true>> => {
        // A token connection is withdrawn once the removal is on record; the reconcile job deletes
        // its webhooks and then it, since once its record is gone nothing knows to.
        if (deps.withdraw && (await deps.withdraw(connection))) return { ok: true, value: true };
        return (await connections.remove(connection.id))
          ? { ok: true, value: true }
          : { ok: false, reason: 'missing' };
      },
    );
    if (done == null) {
      return res;
    }
    if (!done.ok) {
      return refuse(res, 404, ConnectionError.missing, 'Connection not found');
    }
    // A withdrawn token connection keeps its entries until the job removes it.
    if (connection.kind !== 'github_token' || deps.withdraw == null) {
      await deps.sharing?.forget(connection);
    }
    const body: ConnectionRemoved = { id: connection.id, removed: true };
    return res.status(200).json(body);
  });

  return { list, install, bind, mark, remove };
}
