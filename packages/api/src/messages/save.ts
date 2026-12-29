import { ContentTypes } from 'librechat-data-provider';
import type { AppConfig, IMessage } from '@librechat/data-schemas';
import type { PluginNote } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { admitSubmission } from '../agents/hooks/submission';
import { withoutServerRecords } from '../utils/message';
import { getReferencedQuotes } from '../utils/quotes';

interface SaveRequest extends Request<{ conversationId: string }> {
  user: { id: string };
  config?: AppConfig;
  resolvedConversation?: { isTemporary?: boolean; expiredAt?: Date | null } | null;
}

interface SaveContext {
  userId: string;
  isTemporary?: boolean;
  expiredAt?: Date | null;
  interfaceConfig?: AppConfig['interfaceConfig'];
}

interface Dependencies {
  rejectConversationWrite: (req: SaveRequest, res: Response, id: string) => Promise<boolean>;
  saveMessage: (
    ctx: SaveContext,
    message: Record<string, unknown>,
    options: { context: string },
  ) => Promise<IMessage | null | undefined>;
  saveConvo: (
    ctx: SaveContext,
    update: Record<string, unknown>,
    options: { context: string; startsLater: true; appendMessageIds?: unknown[] },
  ) => Promise<unknown>;
  admitSubmission: typeof admitSubmission;
  toClientMessage: (message: IMessage) => unknown;
  logger: { error: (message: string, error: unknown) => void };
}

interface PostedMessage {
  text?: unknown;
  model?: unknown;
  quotes?: unknown;
  content?: unknown;
  iconURL?: unknown;
  endpoint?: unknown;
  contextMeta?: unknown;
  sendUnchecked?: unknown;
  conversationId: string;
  isUserSubmitted?: unknown;
  userSubmittedPaths?: unknown;
  userSubmittedMessageFieldPaths?: unknown;
}

const CONTEXT = 'POST /api/messages/:conversationId';

/** Every text a posted message shows. Who wrote it is the client's word, so all of it counts. */
export function readMessageText({ text, content }: { text?: unknown; content?: unknown }): string {
  const parts = Array.isArray(content) ? content : [];
  const texts = parts.flatMap((part) => {
    const value = part?.type === ContentTypes.TEXT ? part.text : undefined;
    return [typeof value === 'object' ? value?.value : value];
  });
  return [text, ...texts]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join('\n\n');
}

/** Saves a message without a run. Records that only the server writes never come from the body. */
export async function handleMessageSave(
  req: SaveRequest,
  res: Response,
  deps: Dependencies,
): Promise<void> {
  try {
    const { conversationId } = req.params;
    if (await deps.rejectConversationWrite(req, res, conversationId)) {
      return;
    }
    const {
      contextMeta: _meta,
      sendUnchecked,
      isUserSubmitted: _submitted,
      userSubmittedPaths: _paths,
      userSubmittedMessageFieldPaths: _fields,
      ...message
    } = withoutServerRecords<PostedMessage>({ ...req.body, conversationId });
    let pluginContext: PluginNote[] | undefined;
    const text = readMessageText(message);
    const quotes = getReferencedQuotes(message.quotes);
    if (text.length > 0 || quotes !== null) {
      const admission = await deps.admitSubmission(
        {
          text,
          quotes,
          canAsk: true,
          userId: req.user.id,
          sessionId: conversationId,
          sendUnchecked: sendUnchecked === true,
        },
        req.config,
      );
      if (!admission.ok) {
        res.status(admission.status).json(admission.body);
        return;
      }
      pluginContext = admission.pluginContext;
    }
    const conversation = req.resolvedConversation;
    const ctx: SaveContext = {
      userId: req.user.id,
      isTemporary: conversation?.isTemporary ?? req.body?.isTemporary,
      expiredAt: conversation?.expiredAt,
      interfaceConfig: req.config?.interfaceConfig,
    };
    const saved = await deps.saveMessage(
      ctx,
      {
        ...message,
        /* An empty list too: the text may take the place of one that had notes. */
        ...(pluginContext && { pluginContext }),
        user: req.user.id,
        isUserSubmitted: true,
      },
      { context: CONTEXT },
    );
    if (!saved) {
      res.status(400).json({ error: 'Message not saved' });
      return;
    }
    const update = {
      conversationId: saved.conversationId,
      ...(message.endpoint !== undefined && { endpoint: saved.endpoint }),
      ...(message.model !== undefined && { model: saved.model }),
      ...(message.iconURL !== undefined && { iconURL: saved.iconURL }),
    };
    await deps.saveConvo(ctx, update, {
      context: CONTEXT,
      startsLater: true,
      ...(saved._id != null && { appendMessageIds: [saved._id] }),
    });
    res.status(201).json(deps.toClientMessage(saved));
  } catch (error) {
    deps.logger.error('Error saving message:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
