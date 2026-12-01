import { playgroundChange, isForcedTemporaryRetention } from 'librechat-data-provider';
import type { PlaygroundChange, PlaygroundResult, PlaygroundState } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import type { ForcedRetentionStore } from '../conversations/retention';
import type { LeaseDeps } from '../admin/lease';
import {
  ResourcePermissionsBusyError,
  ResourcePermissionsUnavailableError,
} from '../acl/accessControlService';
import {
  assertChatMutationAllowed,
  assertStoredMessageMutationAllowed,
} from '../protection/messageMutations';
import { isContentFilterError } from '../middleware/contentFilter';
import { applyForcedRetention } from '../conversations/retention';
import { getSafeErrorMetadata } from '../utils/errors';
import { withConversationHistory } from './remove';
import { countTokens } from '../utils/tokenizer';

type Scope = { user: string; conversationId: string };
type Request = {
  params: { conversationId: string };
  user: { id: string; tenantId?: string };
  config?: Pick<AppConfig, 'interfaceConfig' | 'filters'>;
  body?: unknown;
};

type Dependencies = {
  retentionStore: ForcedRetentionStore;
  lease: LeaseDeps;
  getPlayground: (scope: Scope) => Promise<PlaygroundState | null>;
  changePlayground: (
    scope: Scope,
    change: PlaygroundChange,
    tokenCount: number,
    fence: () => Promise<void>,
    retain?: () => Promise<Date | undefined>,
  ) => Promise<PlaygroundResult>;
  jobs: {
    getCleanupBlockingJobIdsForConversations: (
      user: string,
      ids: string[],
      tenant?: string,
    ) => Promise<string[]>;
  };
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
};

export function requirePlayground(req: Request, res: Response, next: NextFunction): void {
  if (req.config?.interfaceConfig?.playground === true) next();
  else res.sendStatus(404);
}

export function playgroundHandler(
  write: boolean,
  deps: Dependencies,
): (req: Request, res: Response) => Promise<Response> {
  return async (req, res) => {
    if (req.config?.interfaceConfig?.playground !== true) return res.sendStatus(404);
    const scope = { user: req.user.id, conversationId: req.params.conversationId };
    try {
      const active = () =>
        deps.jobs.getCleanupBlockingJobIdsForConversations(
          scope.user,
          [scope.conversationId],
          req.user.tenantId,
        );
      if (!write) {
        const [state, jobs] = await Promise.all([deps.getPlayground(scope), active()]);
        if (!state) return res.sendStatus(404);
        return res.json(
          jobs.length && !state.reason ? { ...state, reason: 'conversation_busy' } : state,
        );
      }
      const parsed = playgroundChange.safeParse(req.body);
      if (!parsed.success) return res.sendStatus(400);
      const change = parsed.data;
      assertStoredMessageMutationAllowed(req.config.filters, {
        text: change.text,
        role: change.role,
      });
      assertChatMutationAllowed(req.config.filters, { text: change.text });
      const tokenCount = await countTokens(change.text);
      const result = await withConversationHistory(
        deps.lease,
        req.user,
        scope.conversationId,
        async (fence) => {
          if ((await active()).length) return { code: 'conversation_busy' };
          const config = req.config?.interfaceConfig;
          const retain = isForcedTemporaryRetention(config?.retentionMode)
            ? () =>
                applyForcedRetention(deps.retentionStore, {
                  ctx: { userId: scope.user, interfaceConfig: config },
                  conversationId: scope.conversationId,
                  messageId: change.action === 'insert' ? change.parentMessageId : change.messageId,
                })
            : undefined;
          return deps.changePlayground(scope, change, tokenCount, fence, retain);
        },
      );
      if (!result) return res.sendStatus(404);
      if ('code' in result) return res.status(409).json(result);
      return res.json(result);
    } catch (error) {
      if (isContentFilterError(error)) return res.status(error.statusCode).json(error.body);
      if (error instanceof ResourcePermissionsBusyError)
        return res.status(409).json({ code: 'conversation_busy' });
      if (error instanceof ResourcePermissionsUnavailableError) return res.sendStatus(503);
      deps.logger.error('Playground request failed', getSafeErrorMetadata(error));
      return res.sendStatus(500);
    }
  };
}
