import { logger, SystemCapabilities } from '@librechat/data-schemas';
import {
  Permissions,
  PermissionBits,
  PermissionTypes,
  ConnectionError,
} from 'librechat-data-provider';
import type { Connections, Subscriptions, Watches } from '@librechat/data-schemas';
import type { ConnectionUsage, EventSetupAccess } from 'librechat-data-provider';
import type { NextFunction, Response } from 'express';
import type { CapabilityUser, HasCapabilityFn } from '~/middleware/capabilities';
import type { CheckAccessParams } from '~/middleware/access';
import type { ConnectionSharing } from './sharing';
import type { ServerRequest } from '~/types/http';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { CONNECTION } from '~/admin/connections';

/**
 * What the startup config tells a signed-in client about agent events: only whether the
 * deployment turned them on, so a client asks who may set them up only where it can matter.
 */
export function eventsCapabilities(config: { enabled?: boolean } | null | undefined): {
  agentEventsEnabled: boolean;
} {
  return { agentEventsEnabled: config?.enabled === true };
}

/** Terminal response on the legacy cluster's authenticated event route. */
export function rejectClusteredAgentEvents(_req: ServerRequest, res: Response): void {
  res.status(501).json({
    code: 'AGENT_EVENTS_NOT_SUPPORTED',
    error: 'Agent events are not available in clustered mode.',
  });
}

export interface SetupDeps {
  /** Whether a user holds a system grant, in their own tenant. */
  has: HasCapabilityFn;
  /** The caller's tenant's connections; the store never reads another tenant's. */
  connections: Pick<Connections, 'get'>;
  subscriptions: Pick<Subscriptions, 'count'>;
  watches: Pick<Watches, 'count'>;
  /**
   * Whether the caller may use a connection: it is shared with them, or they hold
   * `manage:events`. A connection that is not answers as one that does not exist.
   */
  usable: ConnectionSharing['usable'];
  /**
   * What the caller may do with each connection, for one who sets events up through the agent
   * events permission alone: they are told what removing a token connection stops only where
   * they may remove it. Absent, only a holder of `read:events` is told any usage.
   */
  describe?: ConnectionSharing['describe'];
  /**
   * A role's permissions, for the agent events permission: whoever holds it lists the
   * connections and sources shared with them. Absent, only the grants list them.
   */
  getRoleByName?: CheckAccessParams['getRoleByName'];
  /** Unix time in milliseconds; the system clock when omitted. */
  now?: () => number;
}

/** The caller as the grant check names them, or `null` for a request nobody signed. */
function caller(req: ServerRequest): CapabilityUser | null {
  const id = req.user?.id ?? req.user?._id?.toString();
  if (req.user == null || !id) {
    return null;
  }
  return {
    id,
    role: req.user.role ?? '',
    tenantId: req.user.tenantId,
    idOnTheSource: req.user.idOnTheSource ?? null,
  };
}

/**
 * What the app's own setup surfaces need beside the connection and dead-letter handlers:
 * which of them to show the caller, and what a connection's removal would stop.
 *
 * `access` decides nothing. It reports the caller's event grants so a client can leave out
 * what would be refused; each route it describes checks the grant again where it is served.
 */
export function createSetupHandlers(deps: SetupDeps): {
  access: (req: ServerRequest, res: Response) => Promise<Response>;
  usage: (req: ServerRequest, res: Response) => Promise<Response>;
  /**
   * Lets a caller list connections and sources: a holder of `read:events`, or of the agent
   * events permission, who then sees only what is shared with them.
   */
  listable: (req: ServerRequest, res: Response, next: NextFunction) => Promise<unknown>;
} {
  const now = deps.now ?? Date.now;

  /** Whether the caller's role holds the agent events permission. */
  const uses = (req: ServerRequest): Promise<boolean> =>
    deps.getRoleByName
      ? checkAccess({
          user: req.user as NonNullable<ServerRequest['user']>,
          getRoleByName: deps.getRoleByName,
          permissionType: PermissionTypes.AGENT_EVENTS,
          permissions: [Permissions.USE],
        })
      : Promise.resolve(false);

  async function listable(req: ServerRequest, res: Response, next: NextFunction) {
    const user = caller(req);
    if (user == null) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    try {
      if ((await deps.has(user, SystemCapabilities.READ_EVENTS)) || (await uses(req))) {
        return next();
      }
      return res.status(403).json({ error: 'Forbidden' });
    } catch (error) {
      logger.error('[eventSetup] list access error:', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to read event access' });
    }
  }

  async function access(req: ServerRequest, res: Response): Promise<Response> {
    const user = caller(req);
    if (user == null) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    try {
      const [read, manage, use] = await Promise.all([
        deps.has(user, SystemCapabilities.READ_EVENTS),
        deps.has(user, SystemCapabilities.MANAGE_EVENTS),
        uses(req),
      ]);
      const body: EventSetupAccess = { read, manage, use };
      return res.status(200).json(body);
    } catch (error) {
      logger.error('[eventSetup] access error:', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to read event access' });
    }
  }

  async function usage(req: ServerRequest, res: Response): Promise<Response> {
    const user = caller(req);
    if (user == null) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { id = '' } = req.params as { id?: string };
    if (!CONNECTION.test(id)) {
      return res
        .status(400)
        .json({ error: 'Invalid connection id', code: ConnectionError.invalid });
    }
    try {
      const found = await deps.connections.get(id);
      const who = { id: user.id, role: user.role, tenantId: user.tenantId };
      // What a connection is used by is told only to whoever may use it: one not shared with
      // the caller answers exactly as one that does not exist, so neither is given away. One
      // who sets events up without `read:events` is told only about a token connection they may
      // remove, before they remove it.
      const told = async (candidate: NonNullable<typeof found>): Promise<boolean> => {
        if (await deps.has(user, SystemCapabilities.READ_EVENTS)) {
          return deps.usable(candidate, who);
        }
        if (candidate.kind !== 'github_token' || deps.describe == null) return false;
        const [access] = await deps.describe([candidate], who);
        return ((access?.permissions ?? 0) & PermissionBits.DELETE) !== 0;
      };
      const connection = found != null && (await told(found)) ? found : null;
      if (connection == null) {
        return res
          .status(404)
          .json({ error: 'Connection not found', code: ConnectionError.missing });
      }
      const [subscriptions, watches] = await Promise.all([
        deps.subscriptions.count(connection),
        deps.watches.count(connection, new Date(now())),
      ]);
      const body: ConnectionUsage = { subscriptions, watches };
      return res.status(200).json(body);
    } catch (error) {
      logger.error('[eventSetup] usage error:', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Failed to read connection usage' });
    }
  }

  return { access, usage, listable };
}
