import { Constants, ContentTypes, EModelEndpoint, ForkOptions } from 'librechat-data-provider';
import type {
  MessageFilterPiiConfig,
  TForkConvoResponse,
  TInterfaceConfig,
  TConversation,
  FiltersConfig,
  TMessage,
} from 'librechat-data-provider';
import { getContentFilterError } from '~/middleware/contentFilter';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getAllMessagesUpToParent } from './lineage';
import { isConversationImportError } from './import';
import { isTemporaryRecord } from './retention';
import { forkFileScope } from './files';

type Conversation = TConversation & {
  expiredAt?: Date | string | null;
  files?: string[] | null;
};

type Builder = {
  sourceIsTemporary?: boolean;
  startConversation: (endpoint: string) => void;
  finishConversation: (
    title: string | null,
    createdAt: Date,
    source: Partial<Conversation>,
  ) => TForkConvoResponse;
  saveBatch: () => Promise<void>;
};

type BuilderFactory = (
  user: string,
  config?: TInterfaceConfig,
  filters?: FiltersConfig,
  legacyPii?: MessageFilterPiiConfig,
) => Builder;

type Options = {
  originalConvoId: string;
  targetMessageId: string;
  requestUserId: string;
  newTitle?: string;
  option?: string;
  records?: boolean;
  splitAtTarget?: boolean;
  latestMessageId?: string;
  excludeFiles?: boolean;
  filters?: FiltersConfig;
  legacyPii?: MessageFilterPiiConfig;
  builderFactory?: BuilderFactory;
  interfaceConfig?: TInterfaceConfig;
};

type AnchorOptions = Omit<Options, 'records'> & {
  expectedLineage?: readonly string[];
  transcriptOnly?: boolean;
};

type SourceMessage = TMessage & { privateTextTokens?: readonly string[] };

type Select = (messages: SourceMessage[], target: string) => SourceMessage[];

type Deps = {
  getConvo: (
    user: string,
    conversationId: string,
    options?: { omitMessages: boolean },
  ) => Promise<Conversation | null>;
  getMessages: (
    scope: { user: string; conversationId: string },
    projection: string,
    options?: { sort: false },
  ) => Promise<SourceMessage[]>;
  builderFactory: BuilderFactory;
  directPath: (scope: { messages: SourceMessage[]; parentMessageId: string }) => SourceMessage[];
  targetLevel: Select;
  splitAtLevel: Select;
  clone: (
    messages: TMessage[],
    builder: Builder,
    options: { detachSubagentRuntime: boolean; nativeCopy: true; excludeFiles: boolean },
  ) => Map<string, string>;
  logger: { debug: (message: string) => void; error: (message: string, error: object) => void };
};

/** `copied` means the copied rows were observed, not that a hand-off was admitted or receipted. */
export type NativeForkAnchorResult =
  | {
      status: 'copied';
      conversationId: string;
      anchor: { sourceMessageId: string; messageId: string };
    }
  | { status: 'anchor_not_selected' }
  | { status: 'unconfirmed' };

type NativeFork = {
  forkConversation: (options: Options) => Promise<TForkConvoResponse>;
  /** One copy attempt. `unconfirmed` is terminal for the caller, not a signal to fork again. */
  forkConversationWithAnchor: (options: AnchorOptions) => Promise<NativeForkAnchorResult>;
};

/** Compare the whole expected lineage, independent of readback order. */
function hasCopiedLineage(expected: TMessage[], stored: TMessage[], anchor: string): boolean {
  if (stored.length !== expected.length) return false;
  const parents = new Map(
    expected.map(({ messageId, parentMessageId }) => [messageId, parentMessageId]),
  );
  if (!parents.has(anchor)) return false;
  for (const { messageId, parentMessageId } of stored) {
    if (parents.get(messageId) !== parentMessageId || !parents.delete(messageId)) return false;
  }
  return true;
}

function matchesSelection(rows: TMessage[], lineage: readonly string[], tip: string): boolean {
  return (
    rows.length === lineage.length &&
    lineage[lineage.length - 1] === tip &&
    rows.every(
      (row, index) =>
        row.messageId === lineage[index] &&
        (row.parentMessageId ?? Constants.NO_PARENT) ===
          (index === 0 ? Constants.NO_PARENT : lineage[index - 1]),
    )
  );
}

/** Project display text, never tool calls/results or fields that rehydrate a source run. */
function transcript(message: SourceMessage): SourceMessage {
  const { messageId, parentMessageId, createdAt, isCreatedByUser, sender, text } = message;
  const content: TMessage['content'] = [];
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type !== ContentTypes.TEXT) continue;
      const value = typeof part.text === 'string' ? part.text : part.text?.value;
      if (typeof value === 'string') content.push({ type: ContentTypes.TEXT, text: value });
    }
  }
  return {
    messageId,
    conversationId: null,
    parentMessageId,
    createdAt,
    isCreatedByUser,
    sender,
    text,
    ...(content.length > 0 && { content }),
    // The native copy uses these only to inspect/reseal the retained text, not as clone fields.
    privacyRevision: message.privacyRevision,
    privateTextTokens: message.privateTextTokens,
  };
}

export function createNativeFork(deps: Deps): NativeFork {
  function fork(options: Options, withAnchor: false): Promise<TForkConvoResponse>;
  function fork(options: AnchorOptions, withAnchor: true): Promise<NativeForkAnchorResult>;
  async function fork(
    {
      originalConvoId,
      targetMessageId: target,
      requestUserId: user,
      newTitle,
      option = ForkOptions.TARGET_LEVEL,
      records = false,
      splitAtTarget = false,
      latestMessageId,
      excludeFiles = false,
      filters,
      legacyPii,
      builderFactory = deps.builderFactory,
      interfaceConfig,
      expectedLineage,
      transcriptOnly = false,
    }: Options & AnchorOptions,
    withAnchor: boolean,
  ): Promise<TForkConvoResponse | NativeForkAnchorResult> {
    const diagnostic = `Error forking conversation from original ID ${originalConvoId}`;
    try {
      const source = await deps.getConvo(user, originalConvoId);
      if (withAnchor && source == null) return { status: 'anchor_not_selected' };
      let messages = await deps.getMessages(
        { user, conversationId: originalConvoId },
        '+privateTextTokens',
      );
      if (splitAtTarget) {
        if (!latestMessageId) {
          throw new Error('Latest `messageId` is required for forking from target message.');
        }
        messages = deps.splitAtLevel(messages, target);
        target = latestMessageId;
      }
      if (source == null) throw new Error('Source conversation not found.');

      let selected: SourceMessage[] = [];
      if (option === ForkOptions.DIRECT_PATH) {
        selected = deps.directPath({ messages, parentMessageId: target });
      } else if (option === ForkOptions.INCLUDE_BRANCHES) {
        selected = getAllMessagesUpToParent(messages, target);
      } else if (option === ForkOptions.TARGET_LEVEL || !option) {
        selected = deps.targetLevel(messages, target);
      }

      if (
        withAnchor &&
        expectedLineage != null &&
        !matchesSelection(selected, expectedLineage, target)
      ) {
        return { status: 'anchor_not_selected' };
      }

      const builder =
        legacyPii == null
          ? builderFactory(user, interfaceConfig, filters)
          : builderFactory(user, interfaceConfig, filters, legacyPii);
      builder.sourceIsTemporary = isTemporaryRecord(source);
      builder.startConversation(
        transcriptOnly ? EModelEndpoint.agents : (source.endpoint ?? EModelEndpoint.openAI),
      );
      const messageId = deps
        .clone(transcriptOnly ? selected.map(transcript) : selected, builder, {
          // Child execution state must not accompany its visible transcript.
          detachSubagentRuntime: source.subagentThread != null,
          nativeCopy: true,
          excludeFiles,
        })
        .get(target);
      if (withAnchor && messageId == null) return { status: 'anchor_not_selected' };

      const title = newTitle || source.title;
      const result = builder.finishConversation(
        title,
        new Date(),
        transcriptOnly ? {} : forkFileScope(excludeFiles).conversation(source),
      );
      const { conversationId } = result.conversation;
      if (conversationId == null) throw new Error('Fork builder did not assign a conversation ID.');
      try {
        await builder.saveBatch();
      } catch (error) {
        if (!withAnchor || getContentFilterError(error) || isConversationImportError(error)) {
          throw error;
        }
        deps.logger.error(diagnostic, getSafeErrorMetadata(error));
        return { status: 'unconfirmed' };
      }

      if (withAnchor) {
        try {
          const [conversation, stored] = await Promise.all([
            deps.getConvo(user, conversationId, { omitMessages: true }),
            deps.getMessages({ user, conversationId }, 'messageId parentMessageId -_id', {
              sort: false,
            }),
          ]);
          if (
            messageId == null ||
            conversation?.conversationId !== conversationId ||
            !hasCopiedLineage(result.messages, stored, messageId)
          ) {
            return { status: 'unconfirmed' };
          }
          return {
            status: 'copied',
            conversationId,
            anchor: { sourceMessageId: target, messageId },
          };
        } catch (error) {
          deps.logger.error(diagnostic, getSafeErrorMetadata(error));
          return { status: 'unconfirmed' };
        }
      }

      deps.logger.debug(
        `user: ${user} | New conversation "${title}" forked from conversation ID ${originalConvoId}`,
      );
      if (!records) return result;

      const conversation = await deps.getConvo(user, conversationId);
      if (conversation == null) throw new Error('Forked conversation not found.');
      const stored = await deps.getMessages({ user, conversationId }, '-privateTextTokens');
      return { conversation, messages: stored };
    } catch (error) {
      deps.logger.error(diagnostic, getSafeErrorMetadata(error));
      throw error;
    }
  }

  return {
    forkConversation: (options) => fork(options, false),
    forkConversationWithAnchor: (options) => fork(options, true),
  };
}
