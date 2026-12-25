import { randomUUID } from 'node:crypto';
import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type { ChatGptExportConversation, ChatGptExportMessage } from '~/conversations/chatgpt';
import type { ResolvedImportEndpoint } from '~/conversations/defaults';
import type { ImportSummary } from '~/conversations/import';
import type { SafeErrorMetadata } from '~/utils/errors';
import {
  ConversationImportError,
  detectArrayImportFormat,
  importDates,
  normalizeImportedTitle,
  runIsolatedConversationImports,
  toImportedDate,
} from '~/conversations/import';
import {
  applyLibreChatImportEndpoint,
  resolveLibreChatImportTarget,
} from '~/conversations/defaults';
import { buildChatGptConversation, linkChatGptCitations } from '~/conversations/chatgpt';

export interface LegacyImportBatch {
  conversations: unknown[];
  messages: unknown[];
  startConversation(endpoint?: string): void;
  addUserMessage(text: string): unknown;
  addGptMessage(text: string, model?: string, sender?: string): unknown;
  saveMessage(message: Record<string, unknown>): unknown;
  finishConversation(
    title?: string,
    createdAt?: Date,
    originalConvo?: Record<string, unknown>,
    defaultModel?: string,
    updatedAt?: Date,
  ): unknown;
  saveBatch(): Promise<void>;
}

export type LegacyBatchFactory = (requestUserId: string) => LegacyImportBatch;

export type ConversationImporter = (
  jsonData: unknown,
  requestUserId: string,
  builderFactory?: LegacyBatchFactory,
  userRole?: string,
) => Promise<ImportSummary>;

export interface ConversationImportersLogger {
  debug?(message: string): void;
  info(message: string): void;
  warn(message: string, meta?: SafeErrorMetadata): void;
  error(message: string, error?: unknown): void;
}

export interface ConversationImportersDeps {
  createImportBatchBuilder: LegacyBatchFactory;
  resolveImportEndpoint: (params: {
    preferredEndpoint: string;
    requestUserId: string;
    userRole?: string;
  }) => Promise<ResolvedImportEndpoint>;
  importLibreChatConvo?: (
    jsonData: Record<string, unknown>,
    requestUserId: string,
    builderFactory?: LegacyBatchFactory,
    userRole?: string,
  ) => Promise<void>;
  sanitizeImportedMessage?: (message: Record<string, unknown>) => Record<string, unknown>;
  cloneMessagesWithTimestamps?: (
    messages: Record<string, unknown>[],
    importBatchBuilder: LegacyImportBatch,
  ) => unknown;
  getAllowedAgents?: (
    viewer: { userId: string; role?: string; tenantId?: string },
    ids: string[],
  ) => Promise<ReadonlySet<string>>;
  getTenantId?: () => string | undefined;
  logger: ConversationImportersLogger;
  createId?: () => string;
}

export interface ProcessChatGptConversationOptions {
  endpoint?: string;
  configuredModels?: readonly string[];
  assetNodeIds?: ReadonlySet<string>;
}

interface ClaudeContentPart {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
}

interface ClaudeMessage {
  sender?: unknown;
  text?: unknown;
  content?: unknown;
  created_at?: unknown;
}

interface ClaudeConversation {
  name?: unknown;
  created_at?: unknown;
  chat_messages?: unknown;
}

interface ChatBotUiMessage {
  role?: unknown;
  content?: unknown;
}

interface ChatBotUiHistoryItem {
  name?: unknown;
  model?: { id?: unknown } | null;
  messages?: unknown;
}

interface ChatBotUiExport {
  version?: unknown;
  history: ChatBotUiHistoryItem[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractClaudeContent(msg: ClaudeMessage): {
  textContent: string;
  thinkingContent: string;
} {
  let textContent = '';
  let thinkingContent = '';

  if (Array.isArray(msg.content)) {
    for (const part of msg.content as ClaudeContentPart[]) {
      if (!isRecord(part)) {
        continue;
      }
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        textContent += part.text;
      } else if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking) {
        thinkingContent += part.thinking;
      }
    }
  }

  if (!textContent && typeof msg.text === 'string' && msg.text) {
    textContent = msg.text;
  }

  return { textContent, thinkingContent };
}

function normalizeOptionalDate(value: unknown): Date | undefined {
  if (!(value instanceof Date) && typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  if (value === '' || value === 0) {
    return undefined;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export function normalizeLibreChatMessages(messages: unknown): Record<string, unknown>[] {
  if (!Array.isArray(messages)) {
    throw new ConversationImportError('Invalid LibreChat file format', 400);
  }
  const normalized: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (!isRecord(message)) {
      throw new ConversationImportError('Invalid LibreChat file format', 400);
    }
    if ('updatedAt' in message) {
      const parsed = normalizeOptionalDate(message.updatedAt);
      if (parsed === undefined) {
        const copy = { ...message };
        delete copy.updatedAt;
        normalized.push(copy);
        continue;
      }
    }
    normalized.push(message);
  }
  return normalized;
}

function flattenRecursiveMessages(
  messages: unknown,
  parentMessageId: string = Constants.NO_PARENT,
  flatMessages: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  for (const message of normalizeLibreChatMessages(messages)) {
    if (!message.text && !message.content) {
      continue;
    }
    flatMessages.push({
      ...message,
      parentMessageId,
      isUserSubmitted: true,
      children: undefined,
    });
    if (Array.isArray(message.children) && message.children.length > 0) {
      flattenRecursiveMessages(
        message.children,
        typeof message.messageId === 'string' ? message.messageId : Constants.NO_PARENT,
        flatMessages,
      );
    } else if (message.children != null && !Array.isArray(message.children)) {
      throw new ConversationImportError('Invalid LibreChat file format', 400);
    }
  }
  return flatMessages;
}

/**
 * Creates the legacy `/api/convos/import` importer suite with injected storage, endpoint
 * resolution, and logging dependencies so legacy CJS files stay pure wiring.
 */
export function createConversationImporters(deps: ConversationImportersDeps): {
  getImporter: (jsonData: unknown) => ConversationImporter;
  processAssistantMessage: (
    messageData: ChatGptExportMessage,
    messageText: string | undefined,
  ) => string | undefined;
  processConversation: (
    conv: ChatGptExportConversation,
    importBatchBuilder: LegacyImportBatch,
    requestUserId: string,
    defaultModel?: string,
    options?: ProcessChatGptConversationOptions,
  ) => Map<string, string>;
} {
  const createId = deps.createId ?? randomUUID;
  const onSkip = (message: string, meta?: SafeErrorMetadata) => deps.logger.warn(message, meta);

  function processAssistantMessage(
    messageData: ChatGptExportMessage,
    messageText: string | undefined,
  ): string | undefined {
    if (!messageText) {
      return messageText;
    }
    return linkChatGptCitations(messageText, messageData?.metadata?.citations);
  }

  function processConversation(
    conv: ChatGptExportConversation,
    importBatchBuilder: LegacyImportBatch,
    requestUserId: string,
    defaultModel?: string,
    options: ProcessChatGptConversationOptions = {},
  ): Map<string, string> {
    const built = buildChatGptConversation(conv, {
      requestUserId,
      defaultModel,
      endpoint: options.endpoint,
      configuredModels: options.configuredModels,
      assetNodeIds: options.assetNodeIds,
      createId,
    });

    if (built.messages.length === 0) {
      return built.messageMap;
    }

    importBatchBuilder.startConversation(built.endpoint);
    for (const message of built.messages) {
      importBatchBuilder.saveMessage(message as unknown as Record<string, unknown>);
    }
    importBatchBuilder.finishConversation(
      built.title,
      built.createdAt,
      built.conversationModel ? { model: built.conversationModel } : {},
      defaultModel,
      built.updatedAt,
    );
    return built.messageMap;
  }

  async function importChatGptConvo(
    jsonData: unknown,
    requestUserId: string,
    builderFactory: LegacyBatchFactory = deps.createImportBatchBuilder,
    userRole?: string,
  ): Promise<ImportSummary> {
    try {
      const importBatchBuilder = builderFactory(requestUserId);
      const {
        endpoint,
        model: defaultModel,
        configuredModels,
      } = await deps.resolveImportEndpoint({
        preferredEndpoint: EModelEndpoint.openAI,
        requestUserId,
        userRole,
      });
      const summary = runIsolatedConversationImports({
        conversations: Array.isArray(jsonData) ? (jsonData as ChatGptExportConversation[]) : [],
        batch: importBatchBuilder,
        requestUserId,
        onSkip,
        stage: (conv) =>
          processConversation(conv, importBatchBuilder, requestUserId, defaultModel, {
            endpoint,
            configuredModels,
          }),
      });
      await importBatchBuilder.saveBatch();
      return summary;
    } catch (error) {
      deps.logger.error(
        `user: ${requestUserId} | Error creating conversation from imported file`,
        error,
      );
      throw error;
    }
  }

  async function importClaudeConvo(
    jsonData: unknown,
    requestUserId: string,
    builderFactory: LegacyBatchFactory = deps.createImportBatchBuilder,
    userRole?: string,
  ): Promise<ImportSummary> {
    try {
      const importBatchBuilder = builderFactory(requestUserId);
      const { endpoint, model: defaultModel } = await deps.resolveImportEndpoint({
        preferredEndpoint: EModelEndpoint.anthropic,
        requestUserId,
        userRole,
      });

      const summary = runIsolatedConversationImports({
        conversations: Array.isArray(jsonData) ? (jsonData as ClaudeConversation[]) : [],
        batch: importBatchBuilder,
        requestUserId,
        onSkip,
        stage: (conv) => {
          if (!isRecord(conv) || !Array.isArray(conv.chat_messages)) {
            throw new Error('Conversation has no chat_messages list');
          }

          importBatchBuilder.startConversation(endpoint);

          let lastMessageId: string = Constants.NO_PARENT;
          let lastTimestamp: Date | null = null;

          for (const msg of conv.chat_messages as ClaudeMessage[]) {
            if (!isRecord(msg)) {
              continue;
            }
            const isCreatedByUser = msg.sender === 'human';
            const messageId = createId();

            const { textContent, thinkingContent } = extractClaudeContent(msg);
            if (!textContent && !thinkingContent) {
              continue;
            }

            const messageTime = msg.created_at || conv.created_at;
            let createdAt = messageTime ? toImportedDate(messageTime) : new Date();

            if (lastTimestamp && createdAt <= lastTimestamp) {
              createdAt = new Date(lastTimestamp.getTime() + 1);
            }
            lastTimestamp = createdAt;

            const message: Record<string, unknown> = {
              messageId,
              parentMessageId: lastMessageId,
              text: textContent,
              sender: isCreatedByUser ? 'user' : 'Claude',
              isCreatedByUser,
              isUserSubmitted: true,
              user: requestUserId,
              endpoint,
              createdAt,
            };

            if (thinkingContent && !isCreatedByUser) {
              message.content = [
                { type: 'think', think: thinkingContent },
                { type: 'text', text: textContent },
              ];
            }

            importBatchBuilder.saveMessage(message);
            lastMessageId = messageId;
          }

          if (lastMessageId === Constants.NO_PARENT) {
            return;
          }

          const createdAt = conv.created_at ? toImportedDate(conv.created_at) : new Date();
          importBatchBuilder.finishConversation(
            normalizeImportedTitle(conv.name) || 'Imported Claude Chat',
            createdAt,
            {},
            defaultModel,
          );
        },
      });

      await importBatchBuilder.saveBatch();
      deps.logger.info(`user: ${requestUserId} | Claude conversation imported`);
      return summary;
    } catch (error) {
      deps.logger.error(
        `user: ${requestUserId} | Error creating conversation from Claude file`,
        error,
      );
      throw error;
    }
  }

  async function importChatBotUiConvo(
    jsonData: unknown,
    requestUserId: string,
    builderFactory: LegacyBatchFactory = deps.createImportBatchBuilder,
    userRole?: string,
  ): Promise<ImportSummary> {
    try {
      const importBatchBuilder = builderFactory(requestUserId);
      const { endpoint, model: defaultModel } = await deps.resolveImportEndpoint({
        preferredEndpoint: EModelEndpoint.openAI,
        requestUserId,
        userRole,
      });
      const history =
        isRecord(jsonData) && Array.isArray(jsonData.history)
          ? (jsonData as unknown as ChatBotUiExport).history
          : [];

      const summary = runIsolatedConversationImports({
        conversations: history,
        batch: importBatchBuilder,
        requestUserId,
        onSkip,
        stage: (historyItem) => {
          if (!isRecord(historyItem) || !Array.isArray(historyItem.messages)) {
            throw new Error('Conversation has no messages list');
          }
          importBatchBuilder.startConversation(endpoint);
          const modelId =
            isRecord(historyItem.model) && typeof historyItem.model.id === 'string'
              ? historyItem.model.id
              : undefined;
          for (const message of historyItem.messages as ChatBotUiMessage[]) {
            if (!isRecord(message) || typeof message.content !== 'string') {
              continue;
            }
            if (message.role === 'assistant') {
              importBatchBuilder.addGptMessage(message.content, modelId);
            } else if (message.role === 'user') {
              importBatchBuilder.addUserMessage(message.content);
            }
          }
          importBatchBuilder.finishConversation(
            normalizeImportedTitle(historyItem.name),
            new Date(),
            {},
            defaultModel,
          );
        },
      });
      await importBatchBuilder.saveBatch();
      deps.logger.info(`user: ${requestUserId} | ChatbotUI conversation imported`);
      return summary;
    } catch (error) {
      deps.logger.error(
        `user: ${requestUserId} | Error creating conversation from ChatbotUI file`,
        error,
      );
      throw error;
    }
  }

  async function importLibreChat(
    jsonData: unknown,
    requestUserId: string,
    builderFactory: LegacyBatchFactory = deps.createImportBatchBuilder,
    userRole?: string,
  ): Promise<ImportSummary> {
    if (deps.importLibreChatConvo) {
      await deps.importLibreChatConvo(
        jsonData as Record<string, unknown>,
        requestUserId,
        builderFactory,
        userRole,
      );
      return { imported: 1, failed: 0 };
    }
    try {
      const record = jsonData as Record<string, unknown>;
      const importBatchBuilder = builderFactory(requestUserId);
      const target = await resolveLibreChatImportTarget({
        jsonData: record,
        requestUserId,
        userRole,
        tenantId: deps.getTenantId?.(),
        resolveImportEndpoint: deps.resolveImportEndpoint,
        getAllowedAgents: deps.getAllowedAgents,
      });

      if (
        target.options.tags != null &&
        (!Array.isArray(target.options.tags) ||
          target.options.tags.some((tag) => typeof tag !== 'string'))
      ) {
        throw new ConversationImportError('Invalid LibreChat file format', 400);
      }

      importBatchBuilder.startConversation(target.endpoint);

      const rawMessages = record.messagesTree ?? record.messages;
      const messagesToImport = record.recursive
        ? flattenRecursiveMessages(rawMessages)
        : normalizeLibreChatMessages(rawMessages);

      const { createdAt, updatedAt } = importDates(
        messagesToImport as Array<{ createdAt?: Date | string | number | null }>,
      );
      const sanitized = deps.sanitizeImportedMessage
        ? messagesToImport.map(deps.sanitizeImportedMessage)
        : messagesToImport;
      const prepared = applyLibreChatImportEndpoint(sanitized, target);
      if (deps.cloneMessagesWithTimestamps) {
        deps.cloneMessagesWithTimestamps(prepared, importBatchBuilder);
      } else {
        for (const message of prepared) {
          importBatchBuilder.saveMessage(message);
        }
      }
      importBatchBuilder.finishConversation(
        normalizeImportedTitle(record.title),
        createdAt,
        target.options,
        target.defaultModel,
        updatedAt,
      );
      await importBatchBuilder.saveBatch();
      deps.logger.debug?.(`user: ${requestUserId} | Conversation "${record.title}" imported`);
      return { imported: 1, failed: 0 };
    } catch (error) {
      deps.logger.error(
        `user: ${requestUserId} | Error creating conversation from LibreChat file`,
        error,
      );
      throw error;
    }
  }

  function getImporter(jsonData: unknown): ConversationImporter {
    if (Array.isArray(jsonData)) {
      const format = detectArrayImportFormat(jsonData);
      if (format === 'claude') {
        deps.logger.info('Importing Claude conversation');
        return importClaudeConvo;
      }
      if (format === 'chatgpt') {
        deps.logger.info('Importing ChatGPT conversation');
        return importChatGptConvo;
      }
      throw new ConversationImportError('Unsupported import type', 400);
    }

    if (isRecord(jsonData)) {
      if (jsonData.version && Array.isArray(jsonData.history)) {
        deps.logger.info('Importing ChatbotUI conversation');
        return importChatBotUiConvo;
      }
      if (
        typeof jsonData.conversationId === 'string' &&
        jsonData.conversationId.length > 0 &&
        Array.isArray(jsonData.messagesTree ?? jsonData.messages)
      ) {
        deps.logger.info('Importing LibreChat conversation');
        return importLibreChat;
      }
    }

    throw new ConversationImportError('Unsupported import type', 400);
  }

  return { getImporter, processAssistantMessage, processConversation };
}
