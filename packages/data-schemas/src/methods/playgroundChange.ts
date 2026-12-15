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
import { createChatExpirationDate, createTempChatExpirationDate } from '~/utils/tempChatRetention';
import { settleRecords, withInsightsAttribution } from './insightsAttribution';
import { playgroundHistory, PlaygroundHistoryBusy } from './playgroundHistory';
import { activeExpirationFilter } from '~/utils/retention';
import { FixedScheduleConflict } from './fixedSchedule';
import { tenantStorage } from '~/config/tenantContext';

/** Makes the chat temporary by the proposed deadline and resolves the one that took effect. */
export type ForcedRetention = (proposed: Date) => Promise<Date | undefined>;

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
  retain?: ForcedRetention,
  author?: PlaygroundAuthor,
  config?: AppConfig['interfaceConfig'],
  guardFixedSchedule = false,
): Promise<PlaygroundResult> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const target = change.parentMessageId;
  const inserted =
    change.action === 'insert' ? [{ ...scope, tenantId: tenantStorage.getStore()?.tenantId }] : [];
  const [conversation, existing, [attributed]] = await Promise.all([
    Conversation.findOne({ ...scope, ...activeExpirationFilter<IConversation>() })
      .select('expiredAt isTemporary endpoint +retentionDeadline')
      .lean(),
    Message.findOne({ ...scope, messageId: target, ...activeExpirationFilter<IMessage>() })
      .select('expiredAt endpoint')
      .lean(),
    withInsightsAttribution(mongoose, inserted),
  ]);
  if (!conversation || !existing) return null;
  const deadlines = [conversation.expiredAt, existing.expiredAt].filter(
    (date): date is Date => date instanceof Date,
  );
  const guard = async () => {
    const current = await state();
    if (!current) throw new Refusal();
    if (current.reason) throw new Refusal(current.reason);
    if (current.revision !== change.revision) throw new Refusal('playground_stale');
    if (current.covered.includes(target)) throw new Refusal('compaction_history_locked');
    await fence();
  };
  await fence();
  try {
    const forced = retain
      ? (conversation.expiredAt ??
        conversation.retentionDeadline ??
        createTempChatExpirationDate(config))
      : undefined;
    if (forced) deadlines.push(forced);
    if (config?.retentionMode === RetentionMode.ALL) {
      deadlines.push(createChatExpirationDate(config, conversation.isTemporary === true));
    }
    const record = forced && attributed ? { ...attributed, insightsAgentId: '' } : attributed;
    const result = await playgroundHistory(Conversation, Message, guardFixedSchedule).write(
      scope,
      {
        action: change.action,
        base: change.revision,
        requestId: change.requestId,
        messageId: randomUUID(),
        rowId: new mongoose.Types.ObjectId(),
        target,
        text: change.text,
        role: change.role,
        tokenCount,
        endpoint: conversation.endpoint ?? existing.endpoint ?? undefined,
        ...(change.role === 'assistant' && author),
        isTemporary: forced ? true : conversation.isTemporary,
        ...(record?.insightsAgentId != null && { insightsAgentId: record.insightsAgentId }),
        expiredAt: deadlines.length
          ? new Date(Math.min(...deadlines.map((date) => date.getTime())))
          : null,
      },
      guard,
      /* The staged row already carries this deadline. A different one means another writer
       * stamped the chat first, and the retry picks that up. */
      retain &&
        forced &&
        (async () => {
          if ((await retain(forced))?.getTime() !== forced.getTime())
            throw new PlaygroundHistoryBusy();
        }),
    );
    if (record && 'messageId' in result) await settleRecords(mongoose, [record]);
    return result;
  } catch (error) {
    if (error instanceof Refusal) return error.code ? { code: error.code } : null;
    if (error instanceof PlaygroundHistoryBusy || error instanceof FixedScheduleConflict)
      return { code: 'conversation_busy' };
    throw error;
  }
}
