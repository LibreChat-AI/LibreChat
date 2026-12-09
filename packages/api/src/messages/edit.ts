import { ContentTypes, stripReasoningLabelMetadata } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type {
  assertStoredMessageMutationAllowed,
  assertChatMutationAllowed,
} from '../protection/messageMutations';
import type { applyForcedRetention, ForcedRetentionStore } from '../conversations/retention';
import type { mergeUserSubmittedPaths } from '../agents/hitl/protection';
import type { isContentFilterError } from '../middleware/contentFilter';
import type { mergeQuotedTextForCount } from '../utils/quotes';
import { sendHistoryReadError } from './history';

type EditRequest = Request<
  { conversationId: string; messageId: string },
  unknown,
  { text: string; index?: number; model?: string }
> & {
  user: { id: string };
  config?: AppConfig;
};
type Row = {
  conversationId: string;
  content?: TMessageContentParts[];
  tokenCount?: number;
  quotes?: string[];
  isCreatedByUser?: boolean;
  userSubmittedPaths?: string[];
  playgroundOrigin?: boolean;
};
type Dependencies = {
  getMessages: (
    filter: { messageId: string; conversationId: string; user: string },
    select: string,
  ) => Promise<Row[] | null>;
  updateMessage: (
    user: string,
    input: {
      messageId: string;
      text?: string;
      content?: TMessageContentParts[];
      tokenCount?: number;
      userSubmittedPaths?: string[];
    },
    options?: { editPublishedTurn: boolean },
  ) => Promise<unknown>;
  rejectSubagentThreadWrite: (req: EditRequest, res: Response, id: string) => Promise<boolean>;
  countTokens: (text?: string, model?: string) => Promise<number>;
  mergeQuotedTextForCount: typeof mergeQuotedTextForCount;
  assertStoredMessageMutationAllowed: typeof assertStoredMessageMutationAllowed;
  assertChatMutationAllowed: typeof assertChatMutationAllowed;
  mergeUserSubmittedPaths: typeof mergeUserSubmittedPaths;
  applyForcedRetention: typeof applyForcedRetention;
  isContentFilterError: typeof isContentFilterError;
  logger: Parameters<typeof sendHistoryReadError>[2];
  retentionStore: ForcedRetentionStore;
};

export async function handleMessageEdit(
  req: EditRequest,
  res: Response,
  deps: Dependencies,
): Promise<Response | undefined> {
  try {
    const { conversationId, messageId } = req.params;
    const message = (
      await deps.getMessages(
        { messageId, conversationId, user: req.user.id },
        'conversationId content tokenCount quotes isCreatedByUser userSubmittedPaths playgroundOrigin',
      )
    )?.[0];
    if (!message || message.conversationId !== conversationId) {
      return res.status(404).json({ error: 'Message not found' });
    }
    if (await deps.rejectSubagentThreadWrite(req, res, message.conversationId)) {
      return;
    }
    const updateMessage = (input: Parameters<Dependencies['updateMessage']>[1]) =>
      message.playgroundOrigin
        ? deps.updateMessage(req.user.id, input, { editPublishedTurn: true })
        : deps.updateMessage(req.user.id, input);
    const { text, index, model } = req.body;

    if (index !== undefined && (typeof index !== 'number' || index < 0)) {
      return res.status(400).json({ error: 'Invalid index' });
    }
    const reqCtx = { userId: req?.user?.id, interfaceConfig: req?.config?.interfaceConfig };

    if (index === undefined) {
      deps.assertStoredMessageMutationAllowed(req.config?.filters, { text });

      /** A user turn's persisted `quotes` are re-prepended into the prompt on
       *  every send, but this edit only changes `text`. Count the merged
       *  text+quotes so the stored `tokenCount` stays authoritative (matching the
       *  send path); a plain text-only count under-reports by the quote block. */
      const textToCount = deps.mergeQuotedTextForCount(
        text,
        message.quotes,
        message.isCreatedByUser === true,
      );
      deps.assertChatMutationAllowed(req.config?.filters, {
        text,
        quotes: message.isCreatedByUser === true ? message.quotes : undefined,
      });
      const tokenCount = await deps.countTokens(textToCount, model);
      const result = await updateMessage({
        messageId,
        text,
        tokenCount,
        userSubmittedPaths: deps.mergeUserSubmittedPaths(message.userSubmittedPaths, ['/text']),
      });
      await deps.applyForcedRetention(deps.retentionStore, {
        ctx: reqCtx,
        conversationId,
        messageId,
      });
      return res.status(200).json(result);
    }

    const existingContent = message.content;
    if (!Array.isArray(existingContent) || index >= existingContent.length) {
      return res.status(400).json({ error: 'Invalid index' });
    }

    const updatedContent = [...existingContent];
    if (!updatedContent[index]) {
      return res.status(400).json({ error: 'Content part not found' });
    }

    const currentPart = updatedContent[index];
    const currentPartType = currentPart.type;
    if (currentPartType !== ContentTypes.TEXT && currentPartType !== ContentTypes.THINK) {
      return res.status(400).json({ error: 'Cannot update non-text content' });
    }

    deps.assertStoredMessageMutationAllowed(req.config?.filters, {
      content: [{ [currentPartType]: text }],
    });

    /** A text part is `string | { value, annotations }`. Historical provider messages
     *  preserve the structured form with its file citations intact, and the editor
     *  reads it through the same union, so an edit has to be written into `value`
     *  rather than over the whole part. The same object is what gets counted below,
     *  and the tokenizer measures `length`, which an object does not have. */
    const currentValue =
      currentPart.type === ContentTypes.THINK ? currentPart.think : currentPart.text;
    const isStructuredValue = currentValue != null && typeof currentValue === 'object';
    const oldText = isStructuredValue ? (currentValue.value ?? '') : currentValue;
    const editedPart = {
      ...currentPart,
      [currentPartType]: isStructuredValue ? { ...currentValue, value: text } : text,
    };
    updatedContent[index] =
      currentPartType === ContentTypes.THINK ? stripReasoningLabelMetadata(editedPart) : editedPart;
    const stored = updatedContent[index];
    if (stored.type === ContentTypes.TEXT || stored.type === ContentTypes.THINK) {
      deps.assertStoredMessageMutationAllowed(req.config?.filters, { content: [stored] });
    }

    let tokenCount = message.tokenCount;
    if (tokenCount !== undefined) {
      const oldTokenCount = await deps.countTokens(oldText, model);
      const newTokenCount = await deps.countTokens(text, model);
      tokenCount = Math.max(0, tokenCount - oldTokenCount) + newTokenCount;
    }

    const result = await updateMessage({
      messageId,
      content: updatedContent,
      tokenCount,
      userSubmittedPaths: deps.mergeUserSubmittedPaths(message.userSubmittedPaths, [
        `/content/${index}/${currentPartType}`,
      ]),
    });
    await deps.applyForcedRetention(deps.retentionStore, {
      ctx: reqCtx,
      conversationId,
      messageId,
    });
    return res.status(200).json(result);
  } catch (error) {
    if (deps.isContentFilterError(error)) {
      return res.status(error.statusCode).json(error.body);
    }
    return sendHistoryReadError(res, error, deps.logger, 'Error updating message:');
  }
}
