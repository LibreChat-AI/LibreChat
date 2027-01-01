import { isAllDataRetention, isForcedTemporaryRetention } from 'librechat-data-provider';
import type { AppConfig, FilePlace, IMessage } from '~/types';
import type { ConversationMethods } from './conversation';
import type { MessageMethods } from './message';
import { createConversationMethods } from './conversation';
import { createMessageMethods } from './message';

/** Plain, server-owned projection of one immutable terminal receipt. No database handles escape. */
export interface ResponseTurnWrites {
  intentJSON: string;
  context: {
    userId: string;
    isTemporary?: boolean;
    expiredAt?: Date;
    interfaceConfig?: AppConfig['interfaceConfig'];
  };
  conversation: { conversationId: string; [key: string]: unknown };
  initialAgentId: string | null;
  /** When the conversation started, should this turn be the one that stores it. */
  createdAtOnInsert?: Date;
  messages: (Pick<
    IMessage,
    | 'messageId'
    | 'conversationId'
    | 'parentMessageId'
    | 'isCreatedByUser'
    | 'isUserSubmitted'
    | 'text'
    | 'content'
    | 'sender'
    | 'endpoint'
    | 'model'
    | 'metadata'
    | 'responseFileReplay'
    | 'providerBlock'
    | 'unfinished'
    | 'finish_reason'
    | 'tokenCount'
    | 'attachments'
    | 'langfuseCentralTraceExportEnabled'
    | 'langfuseSampled'
    | 'langfuseDestinationIds'
    | 'langfuseRunId'
    /** When a message of the person was sent, if a later prompt states that. */
    | 'createdAt'
    /** The changes that the prompt announced with a message of the person. */
    | 'contextUpdates'
  > & {
    /** The stored files that a message of the person names. */
    namedFiles?: readonly FilePlace[];
  })[];
}

export type ResponseTurnWriters = Pick<MessageMethods, 'saveMessage'> &
  Pick<ConversationMethods, 'saveConvo'>;

/** The canonical privacy, provenance, retention and budget writers. Their writes survive a
 * failover, so a response never becomes final over a turn that a new primary does not have. */
export function createTurnWriters(
  mongoose: typeof import('mongoose'),
  getMCPAppMessageBudget: () => Promise<number | undefined>,
): ResponseTurnWriters {
  const { saveMessage, getMessages, deleteMessages } = createMessageMethods(mongoose, {
    durable: true,
    getMCPAppMessageBudget,
  });
  const { saveConvo } = createConversationMethods(mongoose, {
    durable: true,
    getMessages,
    deleteMessages,
  });
  return { saveMessage, saveConvo };
}

export function isRetainedTurn({ context }: ResponseTurnWrites): boolean {
  const mode = context.interfaceConfig?.retentionMode;
  return (
    context.expiredAt != null ||
    context.isTemporary === true ||
    isAllDataRetention(mode) ||
    isForcedTemporaryRetention(mode)
  );
}
