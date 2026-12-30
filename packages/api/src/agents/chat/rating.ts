import type { StoredContentPart } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { ChargeMethods, UsageClient } from './usage';
import type { ServerRequest } from '~/types/http';
import type { ToolRater } from '../rating/rater';
import { collectedUsageParams, payer, turnUsage, usageDeps } from './usage';
import { isTemporaryTurn } from '~/conversations/retention';
import { recordCollectedUsage } from '../usage';
import { createRunRater } from '../rating/run';

/** What a chat client holds that its tool calls are rated with. */
interface RatedClient extends UsageClient {
  options: UsageClient['options'] & { req: ServerRequest };
  contentParts?: ReadonlyArray<StoredContentPart | null | undefined>;
}

/** What the answer holds of ratings, when it goes on after an approval. */
function getRated({ contentParts }: RatedClient): { rated: string[]; told: number } {
  const rated: string[] = [];
  let told = 0;
  for (const part of contentParts ?? []) {
    const call = part?.type === 'tool_call' ? part.tool_call : undefined;
    if (!call || !('stepId' in call) || !call.stepId || !call.rating) continue;
    rated.push(call.stepId);
    if (call.rating.told) told += 1;
  }
  return { rated, told };
}

/**
 * The rater of one chat turn, which the person pays like the rest of the turn. A rating can come
 * after the client was cleared, so what it needs of the client is read now.
 */
export function createChatRater(
  client: RatedClient,
  signal: AbortSignal,
  methods: ChargeMethods & Pick<AllMethods, 'addToolRating' | 'getValueKey'>,
): ToolRater | undefined {
  const { req } = client.options;
  const turn = turnUsage(client);
  const { conversationId, messageId } = turn;
  const userId = payer(turn);
  return createRunRater({
    signal,
    appConfig: req.config,
    ...getRated(client),
    isTemporary: isTemporaryTurn(req),
    getValueKey: methods.getValueKey,
    charge: (charge) =>
      recordCollectedUsage(
        usageDeps(methods),
        collectedUsageParams({ ...turn, user: userId }, charge),
      ),
    save: async ({ id, stepId }, rating) =>
      id != null &&
      messageId != null &&
      methods.addToolRating({ rating, stepId, userId, messageId, conversationId, toolCallId: id }),
  });
}
