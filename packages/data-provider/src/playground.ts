import { z } from 'zod';
import { MAX_AGENT_QUEUED_TURN_TEXT_LENGTH } from './types/queuedTurns';
import { Constants } from './config';

const turn = z.object({
  requestId: z.string().uuid(),
  revision: z.string().nullable(),
  role: z.enum(['user', 'assistant']),
  text: z.string().trim().min(1).max(MAX_AGENT_QUEUED_TURN_TEXT_LENGTH),
});

export const playgroundChange = z.discriminatedUnion('action', [
  turn
    .extend({
      action: z.literal('insert'),
      selection: z
        .object({
          endpoint: z.string().min(1).max(256),
          model: z.string().min(1).max(512),
          spec: z.string().min(1).max(256).optional(),
        })
        .strict()
        .optional(),
      parentMessageId: z.string().min(1).max(Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH),
    })
    .strict(),
  turn
    .extend({
      action: z.literal('correct'),
      messageId: z.string().min(1).max(Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH),
    })
    .strict(),
]);

export type PlaygroundChange = z.infer<typeof playgroundChange>;

export type PlaygroundAuthor = {
  endpoint: string;
  model: string;
  sender: string;
  iconURL?: string;
};
export type PlaygroundState = {
  revision: string | null;
  reason?: 'agent_history_locked' | 'assistants_history_locked' | 'conversation_busy';
  covered: string[];
  manual: string[];
  shared: string[];
};

export type PlaygroundFailure =
  | NonNullable<PlaygroundState['reason']>
  | 'compaction_history_locked'
  | 'playground_stale'
  | 'playground_shared';

export type PlaygroundResult = { messageId: string } | { code: PlaygroundFailure } | null;
