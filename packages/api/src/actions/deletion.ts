import { logger } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import { deleteActionForRequest, getAgentActionWriteStatus } from './update';
import { getSafeErrorMetadata } from '~/utils/errors';

type ActionParams = { agent_id: string; action_id: string };

export type ActionDeleteDeps = Parameters<typeof deleteActionForRequest>[1] & {
  getAgent: (query: { id: string }) => Promise<{ actions?: string[]; tools?: string[] } | null>;
};

/**
 * `DELETE /:agent_id/:action_id`. The route's middleware has already checked EDIT on the agent.
 * An Action that only the agent or only the database still knows is cleaned up; 404 means that
 * neither does.
 */
export function createActionDeleteHandler(deps: ActionDeleteDeps): RequestHandler<ActionParams> {
  return async (req: Request<ActionParams> & { user?: { id?: string } }, res: Response) => {
    const { agent_id: agentId, action_id: actionId } = req.params;
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }
    try {
      const agent = await deps.getAgent({ id: agentId });
      if (!agent) {
        res.status(404).json({ message: 'Agent not found for deleting action' });
        return;
      }
      const outcome = await deleteActionForRequest(
        { agentId, actionId, userId, actions: agent.actions ?? [], tools: agent.tools ?? [] },
        deps,
      );
      if (outcome === 'missing') {
        res.status(404).json({ message: 'Action not found' });
        return;
      }
      res.status(200).json({ message: 'Action deleted successfully' });
    } catch (error) {
      const message = 'Trouble deleting the Agent Action';
      logger.error(message, getSafeErrorMetadata(error));
      res.status(getAgentActionWriteStatus(error)).json({ message });
    }
  };
}
