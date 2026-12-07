import { validate as isUUID } from 'uuid';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { Response } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { ConversationTarget, ResolvedSpecTarget } from './target';
import { getSafeErrorMetadata } from '../utils/errors';

type ConversationRequest = {
  params: { conversationId?: string };
  query?: { missing?: unknown };
  user?: { id: string; tenantId?: string };
};

type StoredConversation = Pick<TConversation, 'conversationId' | 'subagentThread'> &
  ConversationTarget;

interface ConversationDependencies {
  getConvo: (userId: string, conversationId: string) => Promise<StoredConversation | null>;
  resolveTarget?: (
    req: ConversationRequest,
    stored: StoredConversation,
  ) => Promise<ResolvedSpecTarget | undefined>;
  jobs: Pick<GenerationJobManagerClass, 'getResumeState'>;
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
  now?: () => number;
}

/**
 * A first-turn MCP sign-in can precede normal history persistence.
 *
 * `?missing=empty` answers a conversation there is nothing to show for 204 instead of 404,
 * for a caller that asks about a chat which may not be written yet, such as a running chat a
 * sidebar follows: a brand-new chat runs before its record exists, and a 404 is logged by the
 * browser as a failed resource load on every poll. Every other answer is unchanged.
 */
export function createGetConversationHandler(deps: ConversationDependencies) {
  const now = deps.now ?? Date.now;
  return async (req: ConversationRequest, res: Response): Promise<Response> => {
    if (!req.user?.id) return res.status(401).json({ error: 'unauthorized' });
    const absent = () => res.status(req.query?.missing === 'empty' ? 204 : 404).end();
    const conversationId = req.params.conversationId;
    if (!conversationId) return absent();
    try {
      const stored = await deps.getConvo(req.user.id, conversationId);
      if (stored != null) {
        if (stored.subagentThread != null) return absent();
        let view = stored;
        try {
          const target = await deps.resolveTarget?.(req, stored);
          if (target) view = { ...stored, ...target };
        } catch (error) {
          deps.logger.error(
            '[conversations] Saved target lookup failed',
            getSafeErrorMetadata(error),
          );
          res.set('Cache-Control', 'no-store');
          return res.status(200).json({ ...stored, targetResolutionFailed: true });
        }
        return res.status(200).json(view);
      }
      if (!isUUID(conversationId)) return absent();

      const user = req.user;
      let eligible: Readonly<SerializableJobData> | undefined;
      const state = await deps.jobs.getResumeState(conversationId, undefined, {
        readIf(job) {
          const deadline = job.retentionExpiresAt;
          const expiresAt = deadline == null ? undefined : Date.parse(deadline);
          if (
            job.status !== 'running' ||
            job.streamId !== conversationId ||
            job.conversationId !== conversationId ||
            job.userId !== user.id ||
            (job.tenantId || undefined) !== (user.tenantId || undefined) ||
            job.endpoint !== EModelEndpoint.agents ||
            !job.agent_id ||
            job.isNewConversation !== true ||
            job.isTemporary === true ||
            typeof job.userMessage?.messageId !== 'string' ||
            !job.userMessage.messageId ||
            job.userMessage.conversationId !== conversationId ||
            !Number.isFinite(new Date(job.createdAt).getTime()) ||
            (expiresAt != null && (!Number.isFinite(expiresAt) || expiresAt <= now()))
          )
            return false;
          eligible = job;
          return true;
        },
      });
      const job = eligible;
      if (
        !job ||
        state?.conversationId !== conversationId ||
        state.userMessage?.messageId !== job.userMessage?.messageId ||
        !state.pendingOAuthPrompts?.some(
          (prompt) =>
            prompt.expiresAt != null &&
            Number.isFinite(prompt.expiresAt) &&
            prompt.expiresAt > now(),
        )
      )
        return absent();

      // Read-only projection: the existing turn remains the sole history writer.
      const view: TConversation = {
        conversationId,
        endpoint: EModelEndpoint.agents,
        agent_id: job.agent_id,
        model: job.model,
        title: 'New Chat',
        user: req.user.id,
        createdAt: new Date(job.createdAt).toISOString(),
        updatedAt: new Date(job.createdAt).toISOString(),
      };
      res.set('Cache-Control', 'no-store');
      return res.status(200).json(view);
    } catch (error) {
      deps.logger.error('[conversations] Conversation lookup failed', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'conversation_load_failed' });
    }
  };
}
