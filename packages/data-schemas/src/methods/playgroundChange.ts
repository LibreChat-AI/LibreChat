import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import type {
  PlaygroundAuthor,
  PlaygroundChange,
  PlaygroundFailure,
  PlaygroundResult,
  PlaygroundState,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { AppConfig, IConversation, IMessage } from '~/types';
import { playgroundHistory, PlaygroundHistoryBusy } from './playgroundHistory';
import { createChatExpirationDate } from '~/utils/tempChatRetention';
import { activeExpirationFilter } from '~/utils/retention';

class Refusal extends Error {
  constructor(readonly code?: PlaygroundFailure) {
    super(code);
  }
}

export async function writePlayground(
  mongoose: typeof import('mongoose'),
  scope: { user: string; conversationId: string },
  change: PlaygroundChange,
  tokenCount: number,
  state: () => Promise<PlaygroundState | null>,
  fence: () => Promise<void>,
  retain?: () => Promise<Date | undefined>,
  author?: PlaygroundAuthor,
  config?: AppConfig['interfaceConfig'],
): Promise<PlaygroundResult> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const target = change.action === 'insert' ? change.parentMessageId : change.messageId;
  const [conversation, existing] = await Promise.all([
    Conversation.findOne({ ...scope, ...activeExpirationFilter<IConversation>() })
      .select(
        retain
          ? 'expiredAt isTemporary endpoint +playgroundReceipt'
          : 'expiredAt isTemporary endpoint',
      )
      .lean(),
    Message.findOne({ ...scope, messageId: target, ...activeExpirationFilter<IMessage>() })
      .select('expiredAt endpoint playgroundOrigin')
      .lean(),
  ]);
  if (!conversation || !existing || (change.action === 'correct' && !existing.playgroundOrigin))
    return null;
  const deadlines = [conversation.expiredAt, existing.expiredAt].filter(
    (date): date is Date => date instanceof Date,
  );
  const guard = async () => {
    const current = await state();
    if (!current) throw new Refusal();
    if (current.reason) throw new Refusal(current.reason);
    if (current.revision !== change.revision) throw new Refusal('playground_stale');
    if (current.covered.includes(target)) throw new Refusal('compaction_history_locked');
    if (change.action === 'correct' && current.shared.includes(target))
      throw new Refusal('playground_shared');
    await fence();
  };
  await fence();
  try {
    let forced: Date | undefined;
    if (retain && conversation.playgroundReceipt?.requestId !== change.requestId) {
      await guard();
      forced = await retain();
    }
    if (forced) deadlines.push(forced);
    if (change.action === 'insert' && config?.retentionMode === RetentionMode.ALL) {
      deadlines.push(createChatExpirationDate(config, conversation.isTemporary === true));
    }
    return await playgroundHistory(Conversation, Message).write(
      scope,
      {
        action: change.action,
        base: change.revision,
        requestId: change.requestId,
        messageId: change.action === 'insert' ? randomUUID() : target,
        rowId: change.action === 'insert' ? new mongoose.Types.ObjectId() : existing._id,
        target,
        text: change.text,
        role: change.role,
        tokenCount,
        endpoint: conversation.endpoint ?? existing.endpoint ?? undefined,
        ...(change.action === 'insert' && change.role === 'assistant' && author),
        isTemporary: forced ? true : conversation.isTemporary,
        expiredAt: deadlines.length
          ? new Date(Math.min(...deadlines.map((date) => date.getTime())))
          : null,
      },
      guard,
    );
  } catch (error) {
    if (error instanceof Refusal) return error.code ? { code: error.code } : null;
    if (error instanceof PlaygroundHistoryBusy) return { code: 'conversation_busy' };
    throw error;
  }
}
