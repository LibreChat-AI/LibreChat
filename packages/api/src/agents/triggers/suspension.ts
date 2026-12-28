import { logger } from '@librechat/data-schemas';
import type { ConversationMethods, IAgentEventActorSuspension } from '@librechat/data-schemas';
import type { AgentEventSuspensionProjection } from './types';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface CurrentAgentEventSuspensionInput {
  user: string;
  conversationId: string;
  tenantId?: string;
  /** What the paused job recorded about its suspension. */
  projection: AgentEventSuspensionProjection;
  actionId: string;
  jobCreatedAt: number;
}

export type CurrentAgentEventSuspension =
  | { ok: true; value: IAgentEventActorSuspension }
  | {
      ok: false;
      error: { code: 'EVENT_ACTOR_NOT_READY' | 'EVENT_ACTOR_SUSPENSION_STALE'; message: string };
    };

/**
 * Reads the actor's stored suspension for the paused action being resumed. A failed read is
 * retryable; a suspension that is missing, settled or belongs to another action is stale.
 */
export async function readCurrentAgentEventSuspension(
  { projection, actionId, jobCreatedAt, ...owner }: CurrentAgentEventSuspensionInput,
  getSnapshot: ConversationMethods['getAgentEventActorSnapshot'],
): Promise<CurrentAgentEventSuspension> {
  const stale: CurrentAgentEventSuspension = {
    ok: false,
    error: {
      code: 'EVENT_ACTOR_SUSPENSION_STALE',
      message: 'This event actor action is no longer current',
    },
  };
  if (
    projection.version !== 1 ||
    typeof projection.suspensionId !== 'string' ||
    projection.suspensionId.length === 0 ||
    !Number.isSafeInteger(projection.attempt) ||
    projection.attempt < 0
  ) {
    return stale;
  }
  try {
    const record = (await getSnapshot(owner))?.suspension;
    const current =
      record?.status === 'pending' &&
      record.actionId === actionId &&
      record.jobCreatedAt === jobCreatedAt &&
      record.suspension.suspensionId === projection.suspensionId &&
      record.suspension.attempt === projection.attempt;
    return current ? { ok: true, value: record } : stale;
  } catch (error) {
    logger.warn('[agentEvents] Actor snapshot is unavailable', getSafeErrorMetadata(error));
    return {
      ok: false,
      error: {
        code: 'EVENT_ACTOR_NOT_READY',
        message: 'The event actor is temporarily unavailable',
      },
    };
  }
}
