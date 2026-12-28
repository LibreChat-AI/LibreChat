import { logger } from '@librechat/data-schemas';
import type { ActionMetadata } from 'librechat-data-provider';
import type { ActionOAuthTokenDeleteQuery } from './update';
import { buildActionOAuthTokenDeleteQueries } from './update';
import { getSafeErrorMetadata } from '~/utils/errors';

type AgentRefs = { tools: string[]; actions: string[] };

type ActionRecord = { metadata: ActionMetadata; agent_id: string; user?: string };

export type PersistActionParams = {
  agentId: string;
  userId: string;
  actionId: string;
  isNew: boolean;
  /** Invalidate the action's OAuth sign-ins, which belong to the target it had before. */
  deleteSignIns: boolean;
  next: AgentRefs;
  previous: AgentRefs;
  record: ActionRecord;
};

export type PersistActionDeps<TAgent, TAction> = {
  updateAgent: (
    query: { id: string; updatedAt?: Date } & Partial<AgentRefs>,
    data: AgentRefs,
    options: { updatingUserId: string; forceVersion: true; preserveMCPAccess: true },
  ) => Promise<TAgent | null>;
  updateAction: (
    query: { actionId: string; agentId: string },
    data: ActionRecord & { action_id: string },
  ) => Promise<TAction | null>;
  deleteAction: (query: { actionId: string; agentId: string }) => Promise<unknown>;
  deleteTokens: (query: ActionOAuthTokenDeleteQuery) => Promise<unknown>;
};

/** Undo steps are best effort: the save has already failed, and its error is the one to report. */
async function attempt(step: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    logger.error(`[Actions] Could not ${step}`, getSafeErrorMetadata(error));
  }
}

/**
 * Writes an action and the agent's references to it so that a failed save leaves the two matching.
 *
 * A new action is written first and removed if the agent refuses it. For an existing one the agent
 * goes first, so a revision conflict changes nothing; a later failure gives the agent its previous
 * tools and actions back, unless someone else has changed them since.
 */
export async function persistAgentAction<TAgent, TAction>(
  params: PersistActionParams,
  deps: PersistActionDeps<TAgent, TAction>,
): Promise<{ agent: TAgent | null; action: TAction | null }> {
  const { agentId, userId, actionId, isNew, next, previous, record } = params;
  const query = { actionId, agentId };
  const options = {
    updatingUserId: userId,
    forceVersion: true,
    preserveMCPAccess: true,
  } as const;
  const data = { action_id: actionId, ...record };
  /** `updateAgent` adds its own operators to the object it is given, so each write gets a copy. */
  const writeAgent = () => deps.updateAgent({ id: agentId }, { ...next }, options);

  if (isNew) {
    const action = await deps.updateAction(query, data);
    try {
      const agent = await writeAgent();
      return { agent, action };
    } catch (error) {
      await attempt('remove the unused action', () => deps.deleteAction(query));
      throw error;
    }
  }

  const agent = await writeAgent();
  try {
    /* The order matters. Sign-ins go after the agent write, so a refused save signs nobody out,
     * and before the action write, so none is stored beside a target it was not issued for. */
    if (params.deleteSignIns) {
      await Promise.all(buildActionOAuthTokenDeleteQueries(actionId).map(deps.deleteTokens));
    }
    return { agent, action: await deps.updateAction(query, data) };
  } catch (error) {
    /* Two saves can write the same references, so the revision tells them apart and leaves a
     * later change by someone else in place. */
    const { updatedAt } = (agent ?? {}) as { updatedAt?: Date };
    await attempt('restore the agent', () =>
      deps.updateAgent(
        { id: agentId, tools: next.tools, actions: next.actions, ...(updatedAt && { updatedAt }) },
        { ...previous },
        options,
      ),
    );
    throw error;
  }
}
