import {
  isValidMemoryKey,
  hasActivePiiPatterns,
  MEMORY_KEY_ERROR_MESSAGE,
} from 'librechat-data-provider';
import type { MemoryMethods } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { MemoryContentInput } from '../protection/adapters/submissions';
import type { ProjectedStoredMemory } from './protection';
import { extractMemoryContent } from '../protection/adapters/submissions';
import { contentFilterBlockResponse } from '../middleware/contentFilter';
import { inspectContent } from '../protection/runtime';

interface MemoryUpdateBody {
  key?: string;
  value?: string;
}

interface MemoryQuery {
  agentId?: string | string[];
}

interface MemoryRequestConfig {
  filters?: FiltersConfig;
  memory?: {
    charLimit?: number;
    tokenLimit?: number;
  };
}

export interface MemoryTokenLimitParams {
  memories: ReadonlyArray<{ tokenCount?: number | null }>;
  tokenLimit?: number | null;
  nextTokens: number;
  previousTokens?: number;
}

export function getMemoryTokenLimitError({
  memories,
  tokenLimit,
  nextTokens,
  previousTokens,
}: MemoryTokenLimitParams): string | null {
  if (!tokenLimit || tokenLimit <= 0) {
    return null;
  }
  if (previousTokens !== undefined && nextTokens <= previousTokens) {
    return null;
  }
  const currentTotalTokens = memories.reduce((sum, memory) => sum + (memory.tokenCount || 0), 0);
  const projectedTotal = currentTotalTokens - (previousTokens ?? 0) + nextTokens;
  if (projectedTotal > tokenLimit) {
    return `Adding this memory would exceed the token limit of ${tokenLimit}. Current usage: ${currentTotalTokens} tokens.`;
  }
  return null;
}

export function blockMemoryTokenLimit(res: Response, params: MemoryTokenLimitParams): boolean {
  const error = getMemoryTokenLimitError(params);
  if (error == null) {
    return false;
  }
  res.status(400).json({ error });
  return true;
}

type MemoryRequest = Request<{ id: string }, object, MemoryUpdateBody, MemoryQuery> & {
  user?: { id?: string };
  config?: MemoryRequestConfig;
};

type ProjectStoredMemories = <T extends MemoryContentInput>(
  memories: readonly T[],
  filters?: FiltersConfig,
) => ProjectedStoredMemory<T>[];

export interface MemoryManagementHandlersDeps
  extends Pick<MemoryMethods, 'getUserMemories' | 'setMemoryById' | 'deleteMemoryById'> {
  countTokens: (value: string) => number | Promise<number>;
  projectStoredMemories: ProjectStoredMemories;
}

const getAgentId = (value?: string | string[]): string | undefined => {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized ? normalized : undefined;
};

const getUserId = (req: MemoryRequest): string => req.user?.id ?? '';

export function blockFilteredMemoryContent(
  req: MemoryRequest,
  res: Response,
  memory: MemoryContentInput,
): boolean {
  const filters = req.config?.filters;
  if (!hasActivePiiPatterns(filters?.memories?.pii)) {
    return false;
  }
  const finding = inspectContent(extractMemoryContent(memory), { filters });
  if (finding == null) {
    return false;
  }
  res.status(400).json(contentFilterBlockResponse(finding));
  return true;
}

export interface MemoryKeyRenameParams {
  userId: string;
  existingId?: string;
  newKey: string;
  value: string;
  tokenCount: number;
  agentId?: string;
  memories: ReadonlyArray<{ key?: string }>;
}

export async function renameMemoryByKey(
  res: Response,
  deps: Pick<MemoryMethods, 'setMemoryById'>,
  params: MemoryKeyRenameParams,
): Promise<Response> {
  if (params.memories.some((memory) => memory.key === params.newKey)) {
    return res.status(409).json({ error: 'Memory with this key already exists.' });
  }

  const result = await deps.setMemoryById({
    userId: params.userId,
    id: params.existingId ?? '',
    key: params.newKey,
    value: params.value,
    tokenCount: params.tokenCount,
    agentId: params.agentId,
  });

  if (result.conflict) {
    return res.status(409).json({ error: 'Memory with this key already exists.' });
  }

  if (!result.ok || !result.memory) {
    if (params.newKey.toLowerCase() === 'nothing') {
      return res.status(500).json({ error: 'Failed to update memory.' });
    }
    return res.status(404).json({ error: 'Memory not found.' });
  }

  return res.json({ updated: true, memory: result.memory });
}

export function createMemoryManagementHandlers(deps: MemoryManagementHandlersDeps): {
  updateById: (req: MemoryRequest, res: Response) => Promise<Response>;
  deleteById: (req: MemoryRequest, res: Response) => Promise<Response>;
} {
  async function updateById(req: MemoryRequest, res: Response): Promise<Response> {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }

    const value = req.body?.value;
    if (typeof value !== 'string' || value.trim() === '') {
      return res.status(400).json({ error: 'Value is required and must be a non-empty string.' });
    }

    const submittedKey = req.body?.key;
    if (submittedKey != null && (typeof submittedKey !== 'string' || submittedKey.trim() === '')) {
      return res.status(400).json({ error: 'Key must be a non-empty string when provided.' });
    }

    const key = submittedKey?.trim();
    const charLimit = req.config?.memory?.charLimit || 10000;
    if (key != null && key.length > 1000) {
      return res.status(400).json({
        error: `Key exceeds maximum length of 1000 characters. Current length: ${key.length} characters.`,
      });
    }
    if (key != null && !isValidMemoryKey(key)) {
      return res.status(400).json({ error: MEMORY_KEY_ERROR_MESSAGE });
    }
    if (value.length > charLimit) {
      return res.status(400).json({
        error: `Value exceeds maximum length of ${charLimit} characters. Current length: ${value.length} characters.`,
      });
    }
    if (blockFilteredMemoryContent(req, res, { ...(key != null ? { key } : {}), value })) {
      return res;
    }

    try {
      const agentId = getAgentId(req.query.agentId);
      const tokenCount = await deps.countTokens(value);
      const tokenLimit = req.config?.memory?.tokenLimit;
      if (tokenLimit && tokenLimit > 0) {
        const memories = await deps.getUserMemories({ userId, agentId });
        const existingMemory = memories.find((m) => m._id?.toString() === req.params.id);
        if (!existingMemory) {
          return res.status(404).json({ error: 'Memory not found.' });
        }
        if (
          blockMemoryTokenLimit(res, {
            memories,
            tokenLimit,
            nextTokens: tokenCount,
            previousTokens: existingMemory.tokenCount || 0,
          })
        ) {
          return res;
        }
      }

      const result = await deps.setMemoryById({
        userId,
        id: req.params.id,
        key,
        value,
        tokenCount,
        agentId,
      });
      if (result.conflict) {
        return res.status(409).json({ error: 'Memory with this key already exists.' });
      }
      if (!result.ok || !result.memory) {
        return res.status(404).json({ error: 'Memory not found.' });
      }

      const [memory] = deps.projectStoredMemories([result.memory], req.config?.filters);
      return res.status(200).json({ updated: true, memory });
    } catch (_error) {
      return res.status(500).json({ error: 'Failed to update memory.' });
    }
  }

  async function deleteById(req: MemoryRequest, res: Response): Promise<Response> {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }

    try {
      const result = await deps.deleteMemoryById({
        userId,
        id: req.params.id,
        agentId: getAgentId(req.query.agentId),
      });
      if (!result.ok) {
        return res.status(404).json({ error: 'Memory not found.' });
      }
      return res.status(200).json({ deleted: true });
    } catch (_error) {
      return res.status(500).json({ error: 'Failed to delete memory.' });
    }
  }

  return { updateById, deleteById };
}
