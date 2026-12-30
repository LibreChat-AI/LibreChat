import { ContentTypes, stripReasoningLabelMetadata } from 'librechat-data-provider';
import type {
  PluginNote,
  TMessageContentParts,
  MessageFilterPiiConfig,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type {
  assertStoredMessageMutationAllowed,
  assertChatMutationAllowed,
} from '../protection/messageMutations';
import type { applyForcedRetention, ForcedRetentionStore } from '../conversations/retention';
import type { admitSubmission, SubmissionAdmission } from '../agents/hooks/submission';
import type { mergeUserSubmittedPaths } from '../agents/hitl/protection';
import type { isContentFilterError } from '../middleware/contentFilter';
import type { mergeQuotedTextForCount } from '../utils/quotes';
import { messageFilterErrorBody } from '../middleware/contentFilter';
import { sendHistoryReadError } from './history';

type EditRequest = Request<
  { conversationId: string; messageId: string },
  unknown,
  { text: string; index?: number; model?: string; sendUnchecked?: boolean }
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
  pluginContext?: PluginNote[];
};
type Dependencies = {
  getLegacyPii?: (req: EditRequest) => MessageFilterPiiConfig | undefined;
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
      pluginContext?: PluginNote[];
    },
    options?: { editPublishedTurn: boolean },
  ) => Promise<object>;
  rejectSubagentThreadWrite: (req: EditRequest, res: Response, id: string) => Promise<boolean>;
  countTokens: (text?: string, model?: string) => Promise<number>;
  admitSubmission: typeof admitSubmission;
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
        'conversationId content tokenCount quotes isCreatedByUser userSubmittedPaths playgroundOrigin pluginContext',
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
    const filters = req.config?.filters;
    const legacyPii = deps.getLegacyPii?.(req);

    if (index !== undefined && (typeof index !== 'number' || index < 0)) {
      return res.status(400).json({ error: 'Invalid index' });
    }
    /** Plugins read what a person wrote, once the content rules have let it pass. What they added
     *  to the earlier text goes with it; what they said as the chat started stays. */
    const admit = async (): Promise<SubmissionAdmission> => {
      if (message.isCreatedByUser !== true) {
        return { ok: true };
      }
      const admission = await deps.admitSubmission(
        {
          text,
          canAsk: true,
          quotes: message.quotes,
          userId: req.user.id,
          sessionId: conversationId,
          sendUnchecked: req.body.sendUnchecked === true,
        },
        req.config,
      );
      if (!admission.ok || !message.pluginContext?.length) {
        return admission;
      }
      const started = message.pluginContext.filter((note) => note.isStart === true);
      return { ok: true, pluginContext: [...started, ...(admission.pluginContext ?? [])] };
    };
    const reqCtx = { userId: req?.user?.id, interfaceConfig: req?.config?.interfaceConfig };

    if (index === undefined) {
      deps.assertStoredMessageMutationAllowed(filters, { text }, legacyPii);

      /** A user turn's persisted `quotes` are re-prepended into the prompt on
       *  every send, but this edit only changes `text`. Count the merged
       *  text+quotes so the stored `tokenCount` stays authoritative (matching the
       *  send path); a plain text-only count under-reports by the quote block. */
      const textToCount = deps.mergeQuotedTextForCount(
        text,
        message.quotes,
        message.isCreatedByUser === true,
      );
      const quotes = message.isCreatedByUser === true ? message.quotes : undefined;
      deps.assertChatMutationAllowed(filters, { text, quotes }, legacyPii);
      const admission = await admit();
      if (!admission.ok) {
        return res.status(admission.status).json(admission.body);
      }
      const { pluginContext } = admission;
      const tokenCount = await deps.countTokens(textToCount, model);
      const result = await updateMessage({
        messageId,
        text,
        tokenCount,
        ...(pluginContext && { pluginContext }),
        userSubmittedPaths: deps.mergeUserSubmittedPaths(message.userSubmittedPaths, ['/text']),
      });
      await deps.applyForcedRetention(deps.retentionStore, {
        ctx: reqCtx,
        conversationId,
        messageId,
      });
      return res.status(200).json({ ...result, ...(pluginContext && { pluginContext }) });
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

    const content = [{ [currentPartType]: text }];
    deps.assertStoredMessageMutationAllowed(filters, { content }, legacyPii);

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
      deps.assertStoredMessageMutationAllowed(filters, { content: [stored] });
    }

    const admission = await admit();
    if (!admission.ok) {
      return res.status(admission.status).json(admission.body);
    }
    const { pluginContext } = admission;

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
      ...(pluginContext && { pluginContext }),
      userSubmittedPaths: deps.mergeUserSubmittedPaths(message.userSubmittedPaths, [
        `/content/${index}/${currentPartType}`,
      ]),
    });
    await deps.applyForcedRetention(deps.retentionStore, {
      ctx: reqCtx,
      conversationId,
      messageId,
    });
    return res.status(200).json({ ...result, ...(pluginContext && { pluginContext }) });
  } catch (error) {
    if (deps.isContentFilterError(error)) {
      return res.status(error.statusCode).json(messageFilterErrorBody(error));
    }
    return sendHistoryReadError(res, error, deps.logger, 'Error updating message:');
  }
}
