import { logger } from '@librechat/data-schemas';
import {
  FileContext,
  PermissionBits,
  Permissions,
  PermissionTypes,
  ResourceType,
} from 'librechat-data-provider';
import type { AppConfig, IAgent, IRole, IUser, SystemCapability } from '@librechat/data-schemas';
import type { AgentToolResources } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import type { AgentManagementProjectionSource } from './management';
import type { FileDeletionOutcome } from '../files/deletion';
import {
  mapAgentManagementError,
  toAgentManagementAccessCode,
  authorizeAgentManagementTarget,
  agentManagementDeleteResponseSchema,
} from './management';
import { checkAccessWithRequestCache } from '../middleware/access';
import { createExpiredFileSweepRequest } from '../files/sweep';
import { getSafeErrorMetadata } from '../utils/errors';
import { collectToolResourceFileIds } from './orphans';

type AgentManagementRecord = AgentManagementProjectionSource & { _id: Types.ObjectId };

/** The fields cleanup reads; the whole record goes on to the delete pass. */
type AgentFile = {
  file_id: string;
  context?: string;
  source?: string;
  user?: { toString(): string } | string;
  tenantId?: string;
};

export type AgentFileCleanupDeps<TFile extends AgentFile> = {
  getFiles: (
    filter: { file_id: { $in: string[] } },
    sort: null,
    select: { text: 0 },
  ) => Promise<TFile[] | null | undefined>;
  /** Which of these ids an agent still lists. */
  getSharedResourceFileIds: (params: { file_ids: string[] }) => Promise<string[]>;
  /** The full delete pass: storage, vectors and metadata. */
  deleteFiles: (params: {
    req: ReturnType<typeof createExpiredFileSweepRequest>;
    files: TFile[];
  }) => Promise<FileDeletionOutcome>;
};

/**
 * Destroys the files uploaded for an agent that has just been deleted, unless another agent lists
 * them. Anything else the agent listed, such as a chat attachment, is the user's own file and stays.
 *
 * Run it after the agent is gone, so a failed agent delete costs no files and two agents sharing a
 * file cannot each keep it for the other. It never throws: what could not be deleted stays in its
 * owner's files.
 */
export async function cleanupAgentFiles<TFile extends AgentFile>(
  {
    req,
    agent,
  }: {
    req: Request & { config?: AppConfig };
    /** What the delete removed; nothing when another request got there first. */
    agent?: { tool_resources?: AgentToolResources | null } | null;
  },
  deps: AgentFileCleanupDeps<TFile>,
): Promise<void> {
  const fileIds = collectToolResourceFileIds(agent?.tool_resources);
  if (fileIds.length === 0) {
    return;
  }

  try {
    const [files, sharedIds] = await Promise.all([
      deps.getFiles({ file_id: { $in: fileIds } }, null, { text: 0 }),
      deps.getSharedResourceFileIds({ file_ids: fileIds }),
    ]);
    const shared = new Set(sharedIds);
    /** Storage is deleted within its owner's namespace, so each uploader gets a pass of their own. */
    const owners = new Map<string, TFile[]>();
    for (const file of files ?? []) {
      const owner = file.user?.toString();
      if (!owner || file.context !== FileContext.agents || shared.has(file.file_id)) {
        continue;
      }
      owners.set(owner, [...(owners.get(owner) ?? []), file]);
    }

    await Promise.all(
      Array.from(owners, async ([userId, owned]) => {
        try {
          const request = createExpiredFileSweepRequest({
            appConfig: req.config,
            file: owned[0],
            userId,
          });
          const { failedFileIds } = await deps.deleteFiles({ req: request, files: owned });
          if (failedFileIds?.length) {
            logger.warn('[cleanupAgentFiles] Some agent files could not be deleted', {
              failedFileIds,
            });
          }
        } catch (error) {
          logger.error(
            '[cleanupAgentFiles] Error deleting agent files',
            getSafeErrorMetadata(error),
          );
        }
      }),
    );
  } catch (error) {
    logger.error('[cleanupAgentFiles] Error finding agent files', getSafeErrorMetadata(error));
  }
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
  deleteAgent: (search: { id: string; tenantId: string }) => Promise<IAgent | null>;
  cleanupAgentFiles: (req: Request, agent: IAgent) => Promise<void>;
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

      const deleted = await deps.deleteAgent({ id: req.params.id, tenantId: user.tenantId });
      if (!deleted) {
        return sendError(res, 'not_found');
      }
      await deps.cleanupAgentFiles(req, deleted);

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
