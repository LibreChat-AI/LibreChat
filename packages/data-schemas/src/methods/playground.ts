import { coveredByCompaction, isRetiredEndpoint } from 'librechat-data-provider';
import type {
  PlaygroundAuthor,
  PlaygroundChange,
  PlaygroundResult,
  PlaygroundState,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { AppConfig, IConversation, IMessage } from '~/types';
import type { FixedScheduleWrites } from './fixedSchedule';
import type { ForcedRetention } from './playgroundChange';
import { activeExpirationFilter } from '~/utils/retention';
import { startPlaygroundRepair } from './playgroundRepair';
import { playgroundHistory } from './playgroundHistory';
import { fixedScheduleClaim } from './fixedSchedule';
import { writePlayground } from './playgroundChange';
import logger from '~/config/winston';

export type PlaygroundScope = { user: string; conversationId: string };

export interface PlaygroundMethods {
  startPlaygroundRecovery(batchSize?: number, enabled?: boolean): () => Promise<void>;
  readPlaygroundHistory: ReturnType<typeof playgroundHistory>['read'];
  readPlaygroundMessage: ReturnType<typeof playgroundHistory>['readMessage'];
  changePlayground(
    scope: PlaygroundScope,
    change: PlaygroundChange,
    tokenCount: number,
    fence: () => Promise<void>,
    retain?: ForcedRetention,
    author?: PlaygroundAuthor,
    config?: AppConfig['interfaceConfig'],
  ): Promise<PlaygroundResult>;
  getPlayground(scope: PlaygroundScope): Promise<PlaygroundState | null>;
}

export function createPlaygroundMethods(
  mongoose: typeof import('mongoose'),
  deps?: FixedScheduleWrites,
): PlaygroundMethods {
  let enabled = false;
  function storage() {
    return playgroundHistory(
      mongoose.models.Conversation,
      mongoose.models.Message,
      fixedScheduleClaim(deps) != null,
    );
  }
  async function getPlayground(scope: PlaygroundScope): Promise<PlaygroundState | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const Message = mongoose.models.Message as Model<IMessage>;
    const conversation = await Conversation.findOne({
      ...scope,
      ...activeExpirationFilter<IConversation>(),
    })
      .select(
        'endpoint endpointType messageHistoryRevision agentEventActor agentEventActorSuspension subagentThread +messageDeletionInProgress',
      )
      .lean();
    if (!conversation) return null;
    const state: PlaygroundState = {
      revision: conversation.messageHistoryRevision ?? null,
      covered: [],
    };
    if (isRetiredEndpoint(conversation.endpoint) || isRetiredEndpoint(conversation.endpointType)) {
      return { ...state, reason: 'assistants_history_locked' };
    }
    const suspension = conversation.agentEventActorSuspension?.status;
    if (
      conversation.subagentThread ||
      conversation.agentEventActor?.checkpoint ||
      conversation.agentEventActor?.summary ||
      (suspension && ['pending', 'claimed', 'pending_owned', 'claimed_owned'].includes(suspension))
    ) {
      return { ...state, reason: 'agent_history_locked' };
    }
    if (conversation.messageDeletionInProgress) return { ...state, reason: 'conversation_busy' };
    const filter = { ...scope, ...activeExpirationFilter<IMessage>() };
    const [rows, summaries] = await Promise.all([
      Message.find(filter).select('messageId parentMessageId endpoint summary').lean(),
      Message.find({ ...filter, 'content.type': 'summary' })
        .select('messageId parentMessageId content')
        .lean(),
    ]);
    if (rows.some((row) => isRetiredEndpoint(row.endpoint))) {
      return { ...state, reason: 'assistants_history_locked' };
    }
    state.covered = [...coveredByCompaction([...rows, ...summaries])];
    return state;
  }
  return {
    getPlayground,
    readPlaygroundHistory: (scope, load, options) =>
      storage().read(scope, load, { ...options, enabled: options?.enabled ?? enabled }),
    readPlaygroundMessage: (identity, load) => storage().readMessage(identity, load),
    // A deployment can disable new edits while a previously published operation still needs repair.
    startPlaygroundRecovery: (batchSize, configured) => {
      enabled = configured === true;
      return startPlaygroundRepair(
        storage(),
        () => logger.error('[playground] Could not repair pending conversation history'),
        batchSize,
      );
    },
    changePlayground: (scope, change, tokenCount, fence, retain, author, config) =>
      writePlayground(
        mongoose,
        scope,
        change,
        tokenCount,
        () => getPlayground(scope),
        fence,
        retain,
        author,
        config,
        fixedScheduleClaim(deps) != null,
      ),
  };
}
