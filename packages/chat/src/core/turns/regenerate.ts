import { Constants } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { TAskFunction, TRegenerateFunction } from './types';

/** Builds `regenerate`: replays the user message a response answers, with its skills, quotes and
 *  reasoning. `false` when nothing was sent. */
export const createRegenerate =
  (
    ask: TAskFunction,
    getMessages: (conversationId?: string | null) => TMessage[] | undefined,
  ): TRegenerateFunction =>
  (message, options) => {
    const messages = getMessages();
    const parentMessageId =
      message.isCreatedByUser === true ? message.messageId : message.parentMessageId;
    const targetResponseMessageId =
      message.isCreatedByUser === true ? undefined : message.messageId;
    const parentMessage = messages?.find((element) => element.messageId == parentMessageId);

    if (parentMessage && parentMessage.isCreatedByUser) {
      /** A message still without a conversation id was refused as a chat's first send: nothing
       *  holds it server-side, so a regenerate would answer no message. It is sent again. */
      const { conversationId } = parentMessage;
      if (!conversationId || conversationId === Constants.NEW_CONVO) {
        return ask(
          { text: parentMessage.text, parentMessageId: Constants.NO_PARENT as string },
          {
            addedConvo: options?.addedConvo ?? undefined,
            sendUnchecked: options?.sendUnchecked,
            /** Everything comes from the message, so nothing staged for the next one is spent. */
            overrideFiles: parentMessage.files ?? [],
            overrideQuotes: parentMessage.quotes ?? [],
            overrideManualSkills: parentMessage.manualSkills ?? [],
            overrideReasoning: parentMessage.reasoningOverride ?? null,
            overrideImageEdit: parentMessage.imageEdit,
          },
        );
      }
      return ask(
        { ...parentMessage },
        {
          isRegenerate: true,
          addedConvo: options?.addedConvo ?? undefined,
          sendUnchecked: options?.sendUnchecked,
          targetResponseMessageId,
          /** Carry the original user message's manual skill picks forward
           *  so the regenerated response is primed with the same skills.
           *  The compose-time atom was drained on the first submit; without
           *  this the model sees an unprimed turn even though the pills
           *  still show on the user bubble. */
          overrideManualSkills: parentMessage.manualSkills,
          /** Carry the original user message's quoted excerpts forward so the
           *  regenerated response is sent the same referenced context. */
          overrideQuotes: parentMessage.quotes,
          /** Replay the exact request-scoped reasoning selection used by this turn. */
          overrideReasoning: parentMessage.reasoningOverride ?? null,
        },
      );
    } else {
      console.error(
        'Failed to regenerate the message: parentMessage not found or not created by user.',
      );
      return false;
    }
  };
