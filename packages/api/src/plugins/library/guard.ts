import type { Request, RequestHandler } from 'express';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';

type ServerRequest = Request & { user?: { id?: string; role?: string } };

/** Refuses to change or delete the server of a plugin by itself: it belongs to the package. */
export function createPluginServerGuard(
  getRegistry: () => Pick<MCPServersRegistry, 'getServerConfig'>,
): RequestHandler {
  return async (req: ServerRequest, res, next) => {
    try {
      const { id, role } = req.user ?? {};
      const options = { includeHidden: true };
      const { serverName } = req.params;
      const server = await getRegistry().getServerConfig(serverName, id, undefined, role, options);
      if (!server?.pluginId) {
        next();
        return;
      }
      res.status(403).json({
        code: 'mcp_server_from_plugin',
        message: 'This server is part of a plugin. Change or remove the plugin instead.',
      });
    } catch (error) {
      next(error);
    }
  };
}
