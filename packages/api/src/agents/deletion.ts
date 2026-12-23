import { logger } from '@librechat/data-schemas';
import {
  PermissionBits,
  Permissions,
  PermissionTypes,
  ResourceType,
} from 'librechat-data-provider';
import type { AppConfig, IAgent, IRole, IUser, SystemCapability } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import type { AgentManagementProjectionSource } from './management';
import {
  mapAgentManagementError,
  toAgentManagementAccessCode,
  authorizeAgentManagementTarget,
  agentManagementDeleteResponseSchema,
} from './management';
import { checkAccessWithRequestCache } from '../middleware/access';
import { getSafeErrorMetadata } from '../utils/errors';
import { collectToolResourceFileIds } from './orphans';
import { trashFiles } from '../files/trash';

type AgentManagementRecord = AgentManagementProjectionSource & { _id: Types.ObjectId };

type DeletionRequest = Request & {
  config?: AppConfig;
  user?: { id?: string; tenantId?: string };
};
type AgentSearch = { id: string; tenantId?: string };

export type AgentFileDeletionDeps = {
  deleteAgent: (search: AgentSearch) => Promise<IAgent | null>;
  /** The ids among these that this user uploaded for an agent. */
  getAgentUploadIds: (fileIds: string[], userId: string) => Promise<string[]>;
  /** The ids among these that anything still references. */
  getUsedFileIds: (fileIds: string[], tenantId?: string | null) => Promise<string[]>;
  trashFile: Parameters<typeof trashFiles>[0];
};

/** Never throws: the agent is already gone, and a file that does not move stays in the library. */
async function trashAgentUploads(
  req: DeletionRequest,
  fileIds: string[],
  deps: AgentFileDeletionDeps,
): Promise<void> {
  const userId = req.user?.id;
  if (!userId || fileIds.length === 0) {
    return;
  }

  try {
    const uploads = await deps.getAgentUploadIds(fileIds, userId);
    if (uploads.length === 0) {
      return;
    }
    const tenantId = req.user?.tenantId;
    const used = new Set(await deps.getUsedFileIds(uploads, tenantId));
    const unused = uploads.filter((fileId) => !used.has(fileId));
    const results = await trashFiles(deps.trashFile, { userId, tenantId }, unused, req.config);
    const kept = unused.filter((_, index) => {
      const result = results[index];
      return result.status === 'rejected' || !result.value;
    });
    if (kept.length > 0) {
      logger.warn('[deleteAgentWithFiles] Some agent files could not be moved to Trash', {
        fileIds: kept,
      });
    }
  } catch (error) {
    logger.error(
      '[deleteAgentWithFiles] Error moving agent files to Trash',
      getSafeErrorMetadata(error),
    );
  }
}

/**
 * Deletes an agent, then moves to Trash the files that the person deleting it uploaded for it and
 * that nothing else references. Other people's uploads, files in use and anything that was not
 * uploaded for an agent stay as they are. Both the browser and the management API delete through
 * here.
 *
 * The agent goes first, so a failed delete moves no files and the agent's own references are gone
 * when the rest are looked up.
 */
export async function deleteAgentWithFiles(
  { search, req }: { search: AgentSearch; req: DeletionRequest },
  deps: AgentFileDeletionDeps,
): Promise<IAgent | null> {
  const agent = await deps.deleteAgent(search);
  /** Its saved versions go with it, so what only they still list is its own unused file too. */
  const listed = [agent, ...(agent?.versions ?? [])].flatMap((state) =>
    collectToolResourceFileIds(state?.tool_resources),
  );
  await trashAgentUploads(req, [...new Set(listed)], deps);
  return agent;
}

export interface AgentManagementDeleteDeps {
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  getAgentWithVersionCount: (search: {
    id: string;
    tenantId: string;
  }) => Promise<AgentManagementRecord | null>;
  checkPermission: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceId: Types.ObjectId;
    requiredPermission: PermissionBits;
  }) => Promise<boolean>;
  hasCapability: (user: IUser, capability: SystemCapability) => Promise<boolean>;
  deleteAgent: (search: { id: string; tenantId: string }, req: Request) => Promise<IAgent | null>;
}

function sendError(res: Response, code: Parameters<typeof mapAgentManagementError>[0]) {
  const mapped = mapAgentManagementError(code);
  return res.status(mapped.status).json(mapped.body);
}

/** Authorize a tenant-scoped deletion, then reuse the Agent model's existing cleanup path. */
export function createAgentManagementDeleteHandler(
  deps: AgentManagementDeleteDeps,
): (req: Request, res: Response) => Promise<Response> {
  return async function deleteAgent(req: Request, res: Response): Promise<Response> {
    try {
      const user = req.user as IUser | undefined;
      if (!user?.id || !user.tenantId) {
        return sendError(res, 'permission_denied');
      }

      const canDelete = await checkAccessWithRequestCache({
        req,
        user,
        permissionType: PermissionTypes.AGENTS,
        permissions: [Permissions.USE, Permissions.CREATE],
        getRoleByName: deps.getRoleByName,
      });
      if (!canDelete) {
        return sendError(res, 'permission_denied');
      }

      const authorization = await authorizeAgentManagementTarget(
        { user, tenantId: user.tenantId, agentId: req.params.id, required: 'DELETE' },
        deps,
      );
      if (!authorization.ok) {
        return sendError(res, toAgentManagementAccessCode(authorization.error.code));
      }

      const deleted = await deps.deleteAgent({ id: req.params.id, tenantId: user.tenantId }, req);
      if (!deleted) {
        return sendError(res, 'not_found');
      }

      return res.status(200).json(
        agentManagementDeleteResponseSchema.parse({
          id: req.params.id,
          deleted: true,
        }),
      );
    } catch (error) {
      logger.error('[AgentManagement] Error deleting Agent', error);
      return sendError(res, 'internal_error');
    }
  };
}
