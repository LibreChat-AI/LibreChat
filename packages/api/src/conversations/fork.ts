import { createHash } from 'node:crypto';
import { createChatExpirationDate } from '@librechat/data-schemas';
import { Constants, ContentTypes, EModelEndpoint, ForkOptions } from 'librechat-data-provider';
import type {
  HandoffProposal,
  MessageFilterPiiConfig,
  TForkConvoResponse,
  TInterfaceConfig,
  TConversation,
  FiltersConfig,
  TMessage,
} from 'librechat-data-provider';
import {
  getUserSubmittedMessageFieldPathState,
  getUserSubmittedPathState,
} from '~/protection/provenance';
import { ConversationImportError, isConversationImportError } from './import';
import { getAllMessagesUpToParent, inSeparateTrees } from './lineage';
import { getContentFilterError } from '~/middleware/contentFilter';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isTemporaryRecord } from './retention';
import { forkFileScope } from './files';

type Conversation = TConversation & {
  expiredAt?: Date | string | null;
  files?: string[] | null;
  tenantId?: string;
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

type Retention = Partial<
  Pick<TInterfaceConfig, 'retentionMode' | 'generalChatRetention' | 'temporaryChatRetention'>
>;

type BuilderFactory = (
  user: string,
  config?: Retention,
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
  interfaceConfig?: Retention;
};

type AnchorOptions = Omit<Options, 'records'> & {
  expectedTranscript?: string;
  sourceTenantId?: string;
  expectedLineage?: readonly string[];
  transcriptOnly?: boolean;
};

type SourceMessage = TMessage & {
  privateTextTokens?: readonly string[];
  providerBlock?: string;
  tenantId?: string;
};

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
  getMessagesByCursor: (
    scope: { user: string; conversationId: string; messageId: { $in: readonly string[] } },
    options: { select: string; limit: number; maxBytes: number },
  ) => Promise<{ messages: SourceMessage[]; nextCursor: string | null }>;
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
  readForkTranscript: (
    input: Pick<Options, 'originalConvoId' | 'targetMessageId' | 'requestUserId'> & {
      expectedLineage: readonly string[];
      sourceTenantId?: string;
    },
  ) => Promise<{ digest: string; messages: HandoffProposal['messages'] } | null>;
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
function transcript(message: SourceMessage): SourceMessage | null {
  const { messageId, parentMessageId, createdAt, isCreatedByUser, sender, text } = message;
  const content: { type: ContentTypes.TEXT; text: string }[] = [];
  const indices = new Map<number, number>();
  const parts = Array.isArray(message.content) ? message.content : [];
  parts.forEach((part, index) => {
    if (part?.type !== ContentTypes.TEXT) return;
    const value = typeof part.text === 'string' ? part.text : part.text?.value;
    if (typeof value !== 'string') return;
    indices.set(index, content.length);
    content.push({ type: ContentTypes.TEXT, text: value });
  });
  if (
    isCreatedByUser &&
    !(content.length ? content.some((part) => part.text.trim()) : text?.trim())
  ) {
    return null;
  }
  const paths = getUserSubmittedPathState(message, { includeSemanticContent: false });
  const fields = getUserSubmittedMessageFieldPathState(message);
  if (paths.overflowed || fields.overflowed) return null;
  const projectPath = (path: string): string | undefined => {
    if (path === '/text') return path;
    if (path === '/content') return content.length > 0 ? path : undefined;
    const match = /^\/content\/(0|[1-9]\d*)(\/text(?:\/value)?)?$/.exec(path);
    if (!match) return;
    const index = indices.get(Number(match[1]));
    if (index != null) return `/content/${index}${match[2] ? '/text' : ''}`;
  };
  const userSubmittedPaths = [...new Set(paths.paths.flatMap((path) => projectPath(path) ?? []))];
  const userSubmittedMessageFieldPaths = fields.entries.flatMap(({ path, field }) => {
    const projected = projectPath(path);
    return projected == null ? [] : [{ path: projected, field }];
  });
  return {
    messageId,
    conversationId: null,
    parentMessageId,
    createdAt,
    isCreatedByUser,
    sender,
    text: text ?? '',
    ...(content.length > 0 && { content }),
    isUserSubmitted: message.isUserSubmitted,
    ...(userSubmittedPaths.length > 0 && { userSubmittedPaths }),
    ...(userSubmittedMessageFieldPaths.length > 0 && { userSubmittedMessageFieldPaths }),
    isTemporary: message.isTemporary,
    expiredAt: message.expiredAt,
    // The native copy uses these only to inspect/reseal the retained text, not as clone fields.
    privacyRevision: message.privacyRevision,
    privateTextTokens: message.privateTextTokens,
    providerBlock: message.providerBlock,
  };
}

type Retained = { isTemporary?: boolean; expiredAt?: Date | string | null };

/** Respect the active policy and never extend either the source row or its conversation. */
function capTranscriptRetention(
  result: TForkConvoResponse,
  source: Conversation,
  rows: readonly SourceMessage[],
  config?: Retention,
): void {
  let temporaryDeadline: number | undefined;
  const cap = (copy: TConversation | TMessage, original: Retained, parent?: Retained) => {
    if (copy.isTemporary || parent?.isTemporary || isTemporaryRecord(original)) {
      copy.isTemporary = true;
    } else if (original.isTemporary === false || parent?.isTemporary === false) {
      copy.isTemporary = false;
    }
    let deadline = Infinity;
    for (const date of [copy.expiredAt, original.expiredAt, parent?.expiredAt]) {
      if (date != null) deadline = Math.min(deadline, new Date(date).getTime());
    }
    if (copy.isTemporary) {
      temporaryDeadline ??= createChatExpirationDate(config, true).getTime();
      deadline = Math.min(deadline, temporaryDeadline);
    }
    if (Number.isFinite(deadline)) copy.expiredAt = new Date(deadline).toISOString();
  };
  cap(result.conversation, source);
  for (const [index, row] of result.messages.entries()) cap(row, rows[index], result.conversation);
}

// Protocol ceilings: reject oversize snapshots rather than approving a truncated transcript.
const MAX_TRANSCRIPT_ROWS = 64;
const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const TRANSCRIPT_FIELDS =
  'messageId parentMessageId createdAt isCreatedByUser sender text content isUserSubmitted ' +
  'userSubmittedPaths userSubmittedMessageFieldPaths privacyRevision privateTextTokens providerBlock tenantId isTemporary expiredAt';

function fingerprint(rows: readonly SourceMessage[]): string | null {
  const hash = createHash('sha256');
  let bytes = 0;
  for (const row of rows) {
    const value = JSON.stringify(row);
    bytes += value.length * 2;
    if (bytes > MAX_TRANSCRIPT_BYTES) return null;
    hash.update(value, 'utf16le').update('\n', 'utf16le');
  }
  return hash.digest('hex');
}

export function createNativeFork(deps: Deps): NativeFork {
  async function loadTranscript(
    user: string,
    conversationId: string,
    anchor: string,
    lineage: readonly string[],
    tenantId?: string,
  ): Promise<SourceMessage[] | null> {
    if (lineage.length === 0 || lineage.length > MAX_TRANSCRIPT_ROWS) return null;
    const { messages: rows, nextCursor } = await deps.getMessagesByCursor(
      { user, conversationId, messageId: { $in: lineage } },
      { select: TRANSCRIPT_FIELDS, limit: lineage.length, maxBytes: MAX_TRANSCRIPT_BYTES },
    );
    if (nextCursor != null || rows.length !== lineage.length) return null;
    const byId = new Map(rows.map((row) => [row.messageId, row]));
    const ordered: SourceMessage[] = [];
    const now = Date.now();
    for (const id of lineage) {
      const row = byId.get(id);
      if (
        row == null ||
        (row.tenantId ?? undefined) !== tenantId ||
        (row.expiredAt != null && !(new Date(row.expiredAt).getTime() > now)) ||
        !byId.delete(id)
      )
        return null;
      ordered.push(row);
    }
    if (!matchesSelection(ordered, lineage, anchor)) return null;
    const projected: SourceMessage[] = [];
    for (const row of ordered) {
      const snapshot = transcript(row);
      if (snapshot == null) return null;
      projected.push(snapshot);
    }
    return projected;
  }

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
      expectedTranscript,
      sourceTenantId,
      transcriptOnly = false,
    }: Options & AnchorOptions,
    withAnchor: boolean,
  ): Promise<TForkConvoResponse | NativeForkAnchorResult> {
    const diagnostic = `Error forking conversation from original ID ${originalConvoId}`;
    try {
      const source = await deps.getConvo(user, originalConvoId);
      if (withAnchor && source == null) return { status: 'anchor_not_selected' };
      let selected: SourceMessage[];
      if (transcriptOnly) {
        if (
          expectedLineage == null ||
          expectedTranscript == null ||
          (source?.tenantId ?? undefined) !== sourceTenantId ||
          (source?.expiredAt != null && !(new Date(source.expiredAt).getTime() > Date.now()))
        ) {
          return { status: 'anchor_not_selected' };
        }
        const rows = await loadTranscript(
          user,
          originalConvoId,
          target,
          expectedLineage,
          sourceTenantId,
        );
        if (rows == null || fingerprint(rows) !== expectedTranscript) {
          return { status: 'anchor_not_selected' };
        }
        // Clone the very rows that passed the proof, never a second source read.
        selected = rows;
      } else {
        if (splitAtTarget && !latestMessageId) {
          throw new ConversationImportError(
            'latestMessageId is required when splitAtTarget is true.',
            400,
          );
        }
        let messages = await deps.getMessages(
          { user, conversationId: originalConvoId },
          '+privateTextTokens +providerBlock',
        );
        if (splitAtTarget && latestMessageId) {
          const split = deps.splitAtLevel(messages, target);
          // A stale tail above the cut cannot select a path in the split. Internal copies
          // still require their exact anchor within the same tree.
          const useTail = withAnchor
            ? !inSeparateTrees(messages, target, latestMessageId)
            : split.some((message) => message.messageId === latestMessageId);
          if (useTail) {
            target = latestMessageId;
          }
          messages = split;
        }
        selected = [];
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
      }
      if (source == null) throw new Error('Source conversation not found.');

      const builder =
        legacyPii == null
          ? builderFactory(user, interfaceConfig, filters)
          : builderFactory(user, interfaceConfig, filters, legacyPii);
      builder.sourceIsTemporary = isTemporaryRecord(source);
      builder.startConversation(
        transcriptOnly ? EModelEndpoint.agents : (source.endpoint ?? EModelEndpoint.openAI),
      );
      const messageId = deps
        .clone(selected, builder, {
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
      if (transcriptOnly) capTranscriptRetention(result, source, selected, interfaceConfig);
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
      return { conversation, messages: stored, targetMessageId: messageId };
    } catch (error) {
      deps.logger.error(diagnostic, getSafeErrorMetadata(error));
      throw error;
    }
  }

  return {
    async readForkTranscript({
      requestUserId,
      originalConvoId,
      targetMessageId,
      expectedLineage,
      sourceTenantId,
    }) {
      const rows = await loadTranscript(
        requestUserId,
        originalConvoId,
        targetMessageId,
        expectedLineage,
        sourceTenantId,
      );
      if (rows == null) return null;
      const digest = fingerprint(rows);
      if (digest == null) return null;
      return {
        digest,
        messages: rows.map(({ messageId, sender, isCreatedByUser, text, content }) => ({
          messageId,
          sender,
          isCreatedByUser,
          text,
          parts: (content ?? []).flatMap((part) =>
            part.type === ContentTypes.TEXT && typeof part.text === 'string' ? [part.text] : [],
          ),
        })),
      };
    },
    forkConversation: (options) => fork(options, false),
    forkConversationWithAnchor: (options) => fork(options, true),
  };
}
