import { ResourceType, PermissionBits } from 'librechat-data-provider';
import { logger as defaultLogger, SystemCapabilities } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { HasCapabilityFn, CapabilityUser } from '~/middleware/capabilities';
import type { ParsedServerConfig } from '~/mcp/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { notFound } from '~/middleware/access';
import { isUserSourced } from '~/mcp/utils';

export interface EditableServersDeps {
  hasCapability: HasCapabilityFn;
  getResourcePermissionsMap: (params: {
    userId: string;
    role: string;
    resourceType: ResourceType;
    resourceIds: string[];
  }) => Promise<Map<string, number>>;
  logger?: Pick<typeof defaultLogger, 'warn'>;
}

export interface EditableServersOptions {
  /**
   * Leaves out the check of the capability where no server is stored, for a caller that reads none
   * of the fields it opens.
   */
  skipCapabilityWithoutDbIds?: boolean;
}

export type FindEditableServers = (
  user: CapabilityUser,
  servers: Record<string, ParsedServerConfig>,
  options?: EditableServersOptions,
) => Promise<Map<string, boolean>>;

/**
 * Which servers a person may edit: the same rule as in the routes that change one. The server of a
 * plugin is never edited by itself, whatever else the person may do.
 */
export function createEditableServers({
  hasCapability,
  getResourcePermissionsMap,
  logger = defaultLogger,
}: EditableServersDeps): FindEditableServers {
  return async (user, servers, { skipCapabilityWithoutDbIds = false } = {}) => {
    const entries = Object.entries(servers);
    const stored = entries.flatMap(([name, { dbId }]) => (dbId ? [{ name, dbId }] : []));
    const editable = new Map(
      entries.map(([name, config]) => [
        name,
        !config.dbId && !config.pluginId && isUserSourced(config),
      ]),
    );
    if (skipCapabilityWithoutDbIds && stored.length === 0) {
      return editable;
    }
    try {
      if (await hasCapability(user, SystemCapabilities.MANAGE_MCP_SERVERS)) {
        return new Map(entries.map(([name, { pluginId }]) => [name, !pluginId]));
      }
    } catch (error) {
      const details = getSafeErrorMetadata(error);
      logger.warn('[MCP] The capability to manage servers was not checked', details);
    }
    if (stored.length === 0) {
      return editable;
    }
    try {
      const rights = await getResourcePermissionsMap({
        userId: user.id,
        role: user.role,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: stored.map(({ dbId }) => dbId),
      });
      for (const { name, dbId } of stored) {
        editable.set(name, ((rights.get(String(dbId)) ?? 0) & PermissionBits.EDIT) !== 0);
      }
    } catch (error) {
      const details = getSafeErrorMetadata(error);
      logger.warn('[MCP] The rights to edit servers were not read, so none is given', details);
    }
    return editable;
  };
}

/** Registry entries from configuration need not have a database record to change. */
export function requireStoredMCPServer(
  findServer: AllMethods['findMCPServerByServerName'],
): RequestHandler {
  return async (req: Request & { resourceAccess?: { customResourceId: string } }, res, next) => {
    const { serverName } = req.params;
    // The resource check already resolved the name unless the caller can manage all servers.
    if (req.resourceAccess?.customResourceId !== serverName && !(await findServer(serverName))) {
      res.status(404).json(notFound(ResourceType.MCPSERVER));
      return;
    }
    next();
  };
}
