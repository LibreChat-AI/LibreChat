import { z } from 'zod';
import { isTriggered } from '~/agents/chat/origin';

export const SESSION_START_SOURCE = 'agent-session-start';
export const SESSION_START_EVENT = 'agent.session.start';
export const sessionStartTitle = z.string().trim().min(1).max(1_024);

/** This metadata only comes from a signed internal fire dispatch. */
export function readSessionStartTitle(req?: {
  _isAgentTrigger?: boolean;
  body?: object;
}): string | undefined {
  if (req == null || !isTriggered(req)) return;
  const parsed = z
    .object({
      agentTrigger: z.object({
        event: z.object({
          type: z.literal(SESSION_START_EVENT),
          source: z.object({ type: z.literal('internal'), id: z.literal(SESSION_START_SOURCE) }),
        }),
        metadata: z.object({ title: sessionStartTitle }),
      }),
    })
    .safeParse(req.body);
  if (parsed.success) return parsed.data.agentTrigger.metadata.title;
}
