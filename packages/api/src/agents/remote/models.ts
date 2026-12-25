import { logger } from '@librechat/data-schemas';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import { sendResponsesErrorResponse } from '../responses/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { sendErrorResponse } from '../openai/service';
import { isAgentOffered } from '~/modelSpecs/locks';

type Id = { toString(): string };

interface ListedAgent {
  id: string;
  name?: string | null;
  description?: string | null;
  provider?: string;
  createdAt?: Date | string | number;
}

export interface AgentModelDeps<T extends Id> {
  findAccessibleResources: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    requiredPermissions: number;
  }) => Promise<T[]>;
  getAgentModelSummaries: (ids: T[]) => Promise<ListedAgent[]>;
  getAgent: (search: { id: string }) => Promise<(ListedAgent & { _id: Id }) | null>;
}

export type AgentModelRequest = Pick<Request, 'params'> & {
  user?: { id?: string; role?: string };
  config?: Pick<AppConfig, 'modelSpecs'>;
};

type Handler = (req: AgentModelRequest, res: Response) => Promise<void>;

function describe(agent: ListedAgent) {
  return {
    id: agent.id,
    object: 'model',
    created: Math.floor(new Date(agent.createdAt || Date.now()).getTime() / 1000),
    owned_by: 'librechat',
    // LibreChat extensions
    name: agent.name,
    description: agent.description,
    provider: agent.provider,
  };
}

const describeForChat = (agent: ListedAgent) => ({
  ...describe(agent),
  permission: [],
  root: agent.id,
  parent: null,
});

/** The agents that a caller of the APIs may run, as the models that each protocol lists. */
export function createAgentModelHandlers<T extends Id>(
  deps: AgentModelDeps<T>,
): { listChatModels: Handler; getChatModel: Handler; listResponseModels: Handler } {
  const findAccessible = (userId: string, role?: string) =>
    deps.findAccessibleResources({
      userId,
      role,
      resourceType: ResourceType.REMOTE_AGENT,
      requiredPermissions: PermissionBits.VIEW,
    });

  async function findOffered({ user, config }: AgentModelRequest, userId: string) {
    const ids = await findAccessible(userId, user?.role);
    if (!ids.length) return [];
    const agents = await deps.getAgentModelSummaries(ids);
    return agents.filter(({ id }) => isAgentOffered(config?.modelSpecs, id));
  }

  return {
    async listChatModels(req, res) {
      const userId = req.user?.id;
      if (!userId) return sendErrorResponse(res, 401, 'Authentication required', 'auth_error');
      try {
        const agents = await findOffered(req, userId);
        res.json({ object: 'list', data: agents.map(describeForChat) });
      } catch (error) {
        logger.error('[OpenAI API] Error listing models:', getSafeErrorMetadata(error));
        sendErrorResponse(res, 500, 'Failed to list models', 'server_error');
      }
    },

    async getChatModel(req, res) {
      const userId = req.user?.id;
      if (!userId) return sendErrorResponse(res, 401, 'Authentication required', 'auth_error');
      const { model } = req.params;
      try {
        const agent = isAgentOffered(req.config?.modelSpecs, model)
          ? await deps.getAgent({ id: model })
          : null;
        if (!agent)
          return sendErrorResponse(
            res,
            404,
            `Model not found: ${model}`,
            'invalid_request_error',
            'model_not_found',
          );
        const agentId = agent._id.toString();
        const ids = await findAccessible(userId, req.user?.role);
        if (!ids.some((id) => id.toString() === agentId))
          return sendErrorResponse(
            res,
            403,
            `No remote access to model: ${model}`,
            'permission_error',
            'access_denied',
          );
        res.json(describeForChat(agent));
      } catch (error) {
        logger.error('[OpenAI API] Error getting model:', getSafeErrorMetadata(error));
        sendErrorResponse(res, 500, 'Failed to get model', 'server_error');
      }
    },

    async listResponseModels(req, res) {
      const userId = req.user?.id;
      if (!userId)
        return sendResponsesErrorResponse(res, 401, 'Authentication required', 'auth_error');
      try {
        const agents = await findOffered(req, userId);
        res.json({ object: 'list', data: agents.map(describe) });
      } catch (error) {
        logger.error('[Responses API] Error listing models:', getSafeErrorMetadata(error));
        sendResponsesErrorResponse(res, 500, 'Failed to list models', 'server_error');
      }
    },
  };
}
