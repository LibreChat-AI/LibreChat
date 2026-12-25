import { logger } from '@librechat/data-schemas';
import { ConnectionError, connectionNameSchema } from 'librechat-data-provider';
import type {
  EventSourceSecret,
  ConnectionErrorCode,
  ConnectionRemoved,
  EventSources,
  EventSource,
  Connection,
} from 'librechat-data-provider';
import type { Connections } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { AdminAuditEvent, RecordAuditEntry } from '~/admin/audit';
import type { PullRequestFetch } from '~/pulls/shared';
import type { EventsConfigSource } from './settings';
import type { ConnectionSharing } from './sharing';
import type { ServerRequest } from '~/types/http';
import type { Env, Sourced } from './provider';
import type { Providers } from './providers';
import { createAdminAuditEmitter } from '~/admin/audit';
import { allowsKind, eventSettings } from './settings';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createProviders } from './providers';

/** The provider whose connections are sources this deployment makes. */
const PROVIDER = 'webhook';
/** A connection id as the store issues it: anything else names nothing and is not looked up. */
const ID = /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SourceHandlersDeps {
  /** The caller's tenant's connections; the store never reads or writes another tenant's. */
  connections: Pick<Connections, 'add' | 'sources' | 'get' | 'rotate' | 'retire' | 'remove'>;
  /** The deployment's configuration, read per request so a reload applies. */
  getAppConfig: () => Promise<EventsConfigSource | null | undefined>;
  /** The process environment, for `DOMAIN_SERVER`, the origin a sender posts to. */
  env: Env;
  /** The deployment's HTTP client, so proxying is the caller's choice. */
  fetch: PullRequestFetch;
  /** The listed providers; opened over `fetch` when absent. */
  providers?: Providers;
  /** Audit emission for every write; fail-open unless `auditFailClosed`. */
  recordAuditEntry?: RecordAuditEntry;
  auditFailClosed?: boolean;
  /**
   * Sources as shared credentials: a list leaves out the ones not shared with the caller, and
   * a new source is owned by whoever added it. Absent, every source is listed, as before.
   */
  sharing?: Pick<ConnectionSharing, 'describe' | 'welcome' | 'forget'>;
}

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

type Action =
  | 'event_source.created'
  | 'event_source.rotated'
  | 'event_source.retired'
  | 'event_source.removed';

function refuse(res: Response, status: number, code: ConnectionErrorCode, error: string) {
  return res.status(status).json({ error, code });
}

/**
 * Webhook sources for whoever holds the events grants: listing them (`read:events`), and
 * adding one, giving it a new secret, retiring its older secret or removing it
 * (`manage:events`). The routes check the grant; every read and write here is the caller's own
 * tenant's.
 *
 * A source's secret is made here and handed back exactly once, in the answer to the request
 * that made it. It is never logged, audited, listed or returned again: the store keeps it
 * encrypted and only the receiver reads it, to check a delivery.
 */
export function createSourceHandlers(deps: SourceHandlersDeps): {
  list: (req: ServerRequest, res: Response) => Promise<Response>;
  create: (req: ServerRequest, res: Response) => Promise<Response>;
  rotate: (req: ServerRequest, res: Response) => Promise<Response>;
  retire: (req: ServerRequest, res: Response) => Promise<Response>;
  remove: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const { connections } = deps;
  const registry = deps.providers ?? createProviders({ fetch: deps.fetch });
  const origin = (deps.env.DOMAIN_SERVER || 'http://localhost:3080').replace(/\/+$/, '');
  const emitIntent = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    failClosed: deps.auditFailClosed,
    logPrefix: '[eventSources]',
  });
  /** An outcome entry records what already happened, so an audit outage does not undo it. */
  const emitOutcome = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    logPrefix: '[eventSources]',
  });

  /** Where a source's sender posts: the receiver, addressed by the source's own id. */
  const url = (id: string) => `${origin}/api/agents/events/in/${PROVIDER}/${id}`;

  const view = (connection: Connection, held: number): EventSource => ({
    id: connection.id,
    name: connection.name ?? connection.account.name,
    status: connection.status,
    url: url(connection.id),
    rotating: held > 1,
    createdBy: connection.createdBy,
  });

  /** How sources are made here, while events are on; `null` otherwise. */
  async function setup(): Promise<Sourced | null> {
    const config = await deps.getAppConfig();
    const resolved = eventSettings(config?.endpoints?.agents?.events, deps.env);
    if (resolved == null) {
      return null;
    }
    const offered = registry.get(PROVIDER, resolved)?.setup;
    return offered?.kind === 'source' ? offered : null;
  }

  const entry = (
    action: Action,
    target: { id: string; name: string },
  ): Omit<AdminAuditEvent, 'outcome'> => ({
    action,
    severity: 'warning',
    target: { type: 'event_connection', id: target.id, name: target.name },
    metadata: { provider: PROVIDER },
  });

  /**
   * Records the intent, runs the write, records the outcome. With fail-closed auditing a write
   * never happens without its entry; `null` means the refusal for that was already sent.
   */
  async function audited<T>(
    req: ServerRequest,
    res: Response,
    event: Omit<AdminAuditEvent, 'outcome'>,
    run: () => Promise<Result<T>>,
  ): Promise<Result<T> | null> {
    try {
      await emitIntent(req, { ...event, outcome: 'pending' });
    } catch (error) {
      logger.error(
        `[eventSources] ${event.action} audit failed (fail-closed), nothing changed`,
        getSafeErrorMetadata(error),
      );
      refuse(res, 500, ConnectionError.audit, 'Failed to record audit entry');
      return null;
    }
    let result: Result<T>;
    try {
      result = await run();
    } catch (error) {
      await emitOutcome(req, { ...event, outcome: 'failure' });
      throw error;
    }
    await emitOutcome(
      req,
      result.ok
        ? { ...event, outcome: 'success' }
        : { ...event, outcome: 'failure', metadata: { ...event.metadata, reason: result.reason } },
    );
    return result;
  }

  /** The caller's source the path names, or `null` once the refusal for that is sent. */
  async function named(req: ServerRequest, res: Response): Promise<Connection | null> {
    const { id = '' } = req.params as { id?: string };
    if (!ID.test(id)) {
      refuse(res, 400, ConnectionError.invalid, 'Invalid source id');
      return null;
    }
    const connection = await connections.get(id);
    if (connection == null || connection.provider !== PROVIDER) {
      refuse(res, 404, ConnectionError.missing, 'Source not found');
      return null;
    }
    return connection;
  }

  /** Every handler's last word: an unexpected failure is a plain 500, its text kept here. */
  function guard(
    name: string,
    failed: string,
    handler: (req: ServerRequest, res: Response) => Promise<Response>,
  ) {
    return async (req: ServerRequest, res: Response): Promise<Response> => {
      if (!req.user?.id) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      try {
        return await handler(req, res);
      } catch (error) {
        logger.error(`[eventSources] ${name} error:`, getSafeErrorMetadata(error));
        return res.status(500).json({ error: failed });
      }
    };
  }

  const list = guard('list', 'Failed to list sources', async (req, res) => {
    const [stored, made] = await Promise.all([connections.sources(), setup()]);
    const user = req.user;
    const access =
      deps.sharing && user?.id
        ? await deps.sharing.describe(
            stored.map(({ connection }) => connection),
            {
              id: user.id,
              ...(user.role != null && { role: user.role }),
              ...(user.tenantId != null && { tenantId: user.tenantId }),
            },
          )
        : null;
    const listed = stored.flatMap((entry, i) => {
      if (!access) return [view(entry.connection, entry.held)];
      const shared = access[i];
      return shared ? [{ ...view(entry.connection, entry.held), access: shared }] : [];
    });
    const body: EventSources = {
      sources: listed,
      configured: made != null,
      ...(made != null && { limit: made.limit }),
    };
    return res.status(200).json(body);
  });

  const create = guard('create', 'Failed to add the source', async (req, res) => {
    const parsed = connectionNameSchema.safeParse((req.body as { name?: unknown } | null)?.name);
    if (!parsed.success) {
      return refuse(res, 400, ConnectionError.invalid, 'Invalid source name');
    }
    const made = await setup();
    if (made == null) {
      return refuse(res, 409, ConnectionError.unconfigured, 'Agent events are not configured');
    }
    if (!allowsKind((await deps.getAppConfig())?.endpoints?.agents?.events, 'webhook')) {
      return refuse(res, 403, ConnectionError.kind, 'Webhook sources are not allowed');
    }
    const secret = made.mint();
    const done = await audited(
      req,
      res,
      { ...entry('event_source.created', { id: 'new', name: parsed.data }) },
      async (): Promise<Result<Connection>> => {
        const added = await connections.add(
          { name: parsed.data, secret, createdBy: req.user!.id },
          made.limit,
        );
        return added.ok ? added : { ok: false, reason: added.error.code };
      },
    );
    if (done == null) {
      return res;
    }
    if (!done.ok) {
      return refuse(res, 409, ConnectionError.limit, 'The tenant holds as many sources as it may');
    }
    await deps.sharing?.welcome(done.value);
    const body: EventSourceSecret = { source: view(done.value, 1), secret };
    return res.status(201).json(body);
  });

  const rotate = guard('rotate', 'Failed to rotate the secret', async (req, res) => {
    const connection = await named(req, res);
    if (connection == null) {
      return res;
    }
    const made = await setup();
    if (made == null) {
      return refuse(res, 409, ConnectionError.unconfigured, 'Agent events are not configured');
    }
    const secret = made.mint();
    const done = await audited(
      req,
      res,
      entry('event_source.rotated', { id: connection.id, name: view(connection, 1).name }),
      async (): Promise<Result<Connection>> => {
        const rotated = await connections.rotate(connection.id, secret);
        return rotated.ok ? rotated : { ok: false, reason: rotated.error.code };
      },
    );
    if (done == null) {
      return res;
    }
    if (!done.ok) {
      return done.reason === 'full'
        ? refuse(res, 409, ConnectionError.rotating, 'Retire the older secret first')
        : refuse(res, 404, ConnectionError.missing, 'Source not found');
    }
    const body: EventSourceSecret = { source: view(done.value, 2), secret };
    return res.status(200).json(body);
  });

  const retire = guard('retire', 'Failed to retire the secret', async (req, res) => {
    const connection = await named(req, res);
    if (connection == null) {
      return res;
    }
    const done = await audited(
      req,
      res,
      entry('event_source.retired', { id: connection.id, name: view(connection, 1).name }),
      async (): Promise<Result<Connection>> => {
        const retired = await connections.retire(connection.id);
        return retired.ok ? retired : { ok: false, reason: retired.error.code };
      },
    );
    if (done == null) {
      return res;
    }
    if (!done.ok) {
      return done.reason === 'single'
        ? refuse(res, 409, ConnectionError.single, 'A source keeps at least one secret')
        : refuse(res, 404, ConnectionError.missing, 'Source not found');
    }
    return res.status(200).json(view(done.value, 1));
  });

  const remove = guard('remove', 'Failed to remove the source', async (req, res) => {
    const connection = await named(req, res);
    if (connection == null) {
      return res;
    }
    const done = await audited(
      req,
      res,
      entry('event_source.removed', { id: connection.id, name: view(connection, 1).name }),
      async (): Promise<Result<true>> =>
        (await connections.remove(connection.id))
          ? { ok: true, value: true }
          : { ok: false, reason: 'missing' },
    );
    if (done == null) {
      return res;
    }
    if (!done.ok) {
      return refuse(res, 404, ConnectionError.missing, 'Source not found');
    }
    await deps.sharing?.forget(connection);
    const body: ConnectionRemoved = { id: connection.id, removed: true };
    return res.status(200).json(body);
  });

  return { list, create, rotate, retire, remove };
}
