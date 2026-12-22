const { v4: uuidv4 } = require('uuid');
const mongoose = require('mongoose');
const {
  logger,
  getTenantId,
  sanitizeUIResourceContent,
  stripMessageUIResourceMarkers,
} = require('@librechat/data-schemas');
const { EModelEndpoint, Constants, Tools } = require('librechat-data-provider');
const {
  importDates,
  toImportedDate,
  withoutServerRecords,
  linkChatGptCitations,
  stripProviderItems,
  normalizeImportedTitle,
  detectArrayImportFormat,
  buildChatGptConversation,
  runIsolatedConversationImports,
} = require('@librechat/api');
const { getEndpointsConfig } = require('~/server/services/Config');
const { createImportBatchBuilder } = require('./importBatchBuilder');
const { resolveImportDefaultModel, resolveImportEndpoint } = require('./defaults');
const { cloneMessagesWithTimestamps } = require('./fork');

const castImportedBoolean = mongoose.Schema.Types.Boolean.cast();
const castImportedString = mongoose.Schema.Types.String.cast();

function isImportedAssistantMessage(isCreatedByUser) {
  if (isCreatedByUser === null) {
    return false;
  }
  if (isCreatedByUser === undefined) {
    return true;
  }
  try {
    return castImportedBoolean(isCreatedByUser) !== true;
  } catch {
    return true;
  }
}

function isImportedAssistantContent(isCreatedByUser) {
  try {
    return castImportedBoolean(isCreatedByUser) !== true;
  } catch {
    return true;
  }
}

function castPersistedImportedText(text) {
  try {
    return castImportedString(text);
  } catch {
    return text;
  }
}

function normalizeImportedArray(value) {
  if (value == null) {
    return null;
  }
  return Array.isArray(value) ? value : [value];
}

/** Removes executable legacy MCP-UI payloads from untrusted conversation imports. */
function sanitizeImportedMessage(message) {
  const sanitizeTextMarkers = isImportedAssistantMessage(message.isCreatedByUser);
  const sanitizeContentMarkers = isImportedAssistantContent(message.isCreatedByUser);
  const text = castPersistedImportedText(message.text);
  const content = normalizeImportedArray(message.content);
  const attachments = normalizeImportedArray(message.attachments);
  /** Server-private run state, provider items and trace sampling records never come from an import. */
  const importable = withoutServerRecords({ ...message });
  delete importable.contextMeta;
  delete importable.privateText;
  delete importable.privacyRevision;
  delete importable.privateTextTokens;
  return {
    ...importable,
    isUserSubmitted: true,
    ...(text !== message.text && { text }),
    ...(sanitizeTextMarkers &&
      typeof text === 'string' && { text: stripMessageUIResourceMarkers(text, false) }),
    ...(content && {
      content: sanitizeUIResourceContent(stripProviderItems(content), sanitizeContentMarkers),
    }),
    ...(attachments && {
      attachments: attachments.filter((attachment) => attachment?.type !== Tools.ui_resources),
    }),
  };
}

/**
 * Returns the appropriate importer function based on the provided JSON data.
 *
 * @param {Object} jsonData - The JSON data to import.
 * @returns {Function} - The importer function.
 * @throws {Error} - If the import type is not supported.
 */
function getImporter(jsonData) {
  // For array-based formats (ChatGPT or Claude)
  if (Array.isArray(jsonData)) {
    const format = detectArrayImportFormat(jsonData);
    if (format === 'claude') {
      logger.info('Importing Claude conversation');
      return importClaudeConvo;
    }
    if (format === 'chatgpt') {
      logger.info('Importing ChatGPT conversation');
      return importChatGptConvo;
    }
    throw new Error('Unsupported import type');
  }

  // For ChatbotUI
  if (jsonData.version && Array.isArray(jsonData.history)) {
    logger.info('Importing ChatbotUI conversation');
    return importChatBotUiConvo;
  }

  // For LibreChat
  if (jsonData.conversationId && (jsonData.messagesTree || jsonData.messages)) {
    logger.info('Importing LibreChat conversation');
    return importLibreChatConvo;
  }

  throw new Error('Unsupported import type');
}

/**
 * Imports a chatbot-ui V1  conversation from a JSON file and saves it to the database.
 *
 * @param {Object} jsonData - The JSON data containing the chatbot conversation.
 * @param {string} requestUserId - The ID of the user making the import request.
 * @param {Function} [builderFactory=createImportBatchBuilder] - The factory function to create an import batch builder.
 * @returns {Promise<void>} - A promise that resolves when the import is complete.
 * @throws {Error} - If there is an error creating the conversation from the JSON file.
 */
async function importChatBotUiConvo(
  jsonData,
  requestUserId,
  builderFactory = createImportBatchBuilder,
  userRole,
) {
  // this have been tested with chatbot-ui V1 export https://github.com/mckaywrigley/chatbot-ui/tree/b865b0555f53957e96727bc0bbb369c9eaecd83b#legacy-code
  try {
    /** @type {ImportBatchBuilder} */
    const importBatchBuilder = builderFactory(requestUserId);
    const { endpoint, model: defaultModel } = await resolveImportEndpoint({
      preferredEndpoint: EModelEndpoint.openAI,
      requestUserId,
      userRole,
    });

    const summary = runIsolatedConversationImports({
      conversations: jsonData.history,
      batch: importBatchBuilder,
      requestUserId,
      onSkip: (message, meta) => logger.warn(message, meta),
      stage: (historyItem) => {
        if (!Array.isArray(historyItem?.messages)) {
          throw new Error('Conversation has no messages list');
        }
        importBatchBuilder.startConversation(endpoint);
        for (const message of historyItem.messages) {
          if (message?.role === 'assistant') {
            importBatchBuilder.addGptMessage(message.content, historyItem.model?.id);
          } else if (message?.role === 'user') {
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
    logger.info(`user: ${requestUserId} | ChatbotUI conversation imported`);
    return summary;
  } catch (error) {
    logger.error(`user: ${requestUserId} | Error creating conversation from ChatbotUI file`, error);
    throw error;
  }
}

/**
 * Extracts text and thinking content from a Claude message.
 * @param {Object} msg - Claude message object with content array and optional text field.
 * @returns {{textContent: string, thinkingContent: string}} Extracted text and thinking content.
 */
function extractClaudeContent(msg) {
  let textContent = '';
  let thinkingContent = '';

  for (const part of msg.content || []) {
    if (part.type === 'text' && part.text) {
      textContent += part.text;
    } else if (part.type === 'thinking' && part.thinking) {
      thinkingContent += part.thinking;
    }
  }

  // Use the text field as fallback if content array is empty
  if (!textContent && msg.text) {
    textContent = msg.text;
  }

  return { textContent, thinkingContent };
}

/**
 * Imports Claude conversations from provided JSON data.
 * Claude export format: array of conversations with chat_messages array.
 *
 * @param {Array} jsonData - Array of Claude conversation objects to be imported.
 * @param {string} requestUserId - The ID of the user who initiated the import process.
 * @param {Function} builderFactory - Factory function to create a new import batch builder instance.
 * @returns {Promise<void>} Promise that resolves when all conversations have been imported.
 */
async function importClaudeConvo(
  jsonData,
  requestUserId,
  builderFactory = createImportBatchBuilder,
  userRole,
) {
  try {
    const importBatchBuilder = builderFactory(requestUserId);
    const { endpoint, model: defaultModel } = await resolveImportEndpoint({
      preferredEndpoint: EModelEndpoint.anthropic,
      requestUserId,
      userRole,
    });

    const summary = runIsolatedConversationImports({
      conversations: jsonData,
      batch: importBatchBuilder,
      requestUserId,
      onSkip: (message, meta) => logger.warn(message, meta),
      stage: (conv) => {
        if (!Array.isArray(conv?.chat_messages)) {
          throw new Error('Conversation has no chat_messages list');
        }

        importBatchBuilder.startConversation(endpoint);

        let lastMessageId = Constants.NO_PARENT;
        let lastTimestamp = null;

        for (const msg of conv.chat_messages) {
          const isCreatedByUser = msg.sender === 'human';
          const messageId = uuidv4();

          const { textContent, thinkingContent } = extractClaudeContent(msg);

          // Skip empty messages
          if (!textContent && !thinkingContent) {
            continue;
          }

          // Parse timestamp, fallback to conversation create_time or current time
          const messageTime = msg.created_at || conv.created_at;
          let createdAt = messageTime ? toImportedDate(messageTime) : new Date();

          // Ensure timestamp is after the previous message.
          // Messages are sorted by createdAt and buildTree expects parents to appear before children.
          // This guards against any potential ordering issues in exports.
          if (lastTimestamp && createdAt <= lastTimestamp) {
            createdAt = new Date(lastTimestamp.getTime() + 1);
          }
          lastTimestamp = createdAt;

          const message = {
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

          // Add content array with thinking if present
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
    logger.info(`user: ${requestUserId} | Claude conversation imported`);
    return summary;
  } catch (error) {
    logger.error(`user: ${requestUserId} | Error creating conversation from Claude file`, error);
    throw error;
  }
}

/**
 * Imports a LibreChat conversation from JSON.
 *
 * @param {Object} jsonData - The JSON data representing the conversation.
 * @param {string} requestUserId - The ID of the user making the import request.
 * @param {Function} [builderFactory=createImportBatchBuilder] - The factory function to create an import batch builder.
 * @returns {Promise<void>} - A promise that resolves when the import is complete.
 */
async function importLibreChatConvo(
  jsonData,
  requestUserId,
  builderFactory = createImportBatchBuilder,
  userRole,
) {
  try {
    /** @type {ImportBatchBuilder} */
    const importBatchBuilder = builderFactory(requestUserId);
    const options = jsonData.options || {};

    /* Endpoint configuration */
    let endpoint = jsonData.endpoint ?? options.endpoint ?? EModelEndpoint.openAI;
    const endpointsConfig = await getEndpointsConfig({
      user: { id: requestUserId, role: userRole, tenantId: getTenantId() },
    });
    const endpointConfig = endpointsConfig?.[endpoint];
    if (!endpointConfig && endpointsConfig) {
      endpoint = Object.keys(endpointsConfig)[0];
    } else if (!endpointConfig) {
      endpoint = EModelEndpoint.openAI;
    }

    importBatchBuilder.startConversation(endpoint);

    const defaultModel = await resolveImportDefaultModel({
      endpoint,
      requestUserId,
      userRole,
    });

    let messagesToImport = jsonData.messagesTree || jsonData.messages;

    if (jsonData.recursive) {
      /**
       * Flatten the recursive message tree into a flat array
       * @param {TMessage[]} messages
       * @param {string} parentMessageId
       * @param {TMessage[]} flatMessages
       */
      const flattenMessages = (
        messages,
        parentMessageId = Constants.NO_PARENT,
        flatMessages = [],
      ) => {
        for (const message of messages) {
          if (!message.text && !message.content) {
            continue;
          }

          const flatMessage = {
            ...message,
            parentMessageId: parentMessageId,
            isUserSubmitted: true,
            children: undefined, // Remove children from flat structure
          };
          flatMessages.push(flatMessage);

          if (message.children && message.children.length > 0) {
            flattenMessages(message.children, message.messageId, flatMessages);
          }
        }
        return flatMessages;
      };

      messagesToImport = flattenMessages(messagesToImport);
    } else if (!messagesToImport) {
      throw new Error('Invalid LibreChat file format');
    }

    const { createdAt, updatedAt } = importDates(messagesToImport);
    cloneMessagesWithTimestamps(messagesToImport.map(sanitizeImportedMessage), importBatchBuilder);
    importBatchBuilder.finishConversation(
      jsonData.title,
      createdAt,
      options,
      defaultModel,
      updatedAt,
    );
    await importBatchBuilder.saveBatch();
    logger.debug(`user: ${requestUserId} | Conversation "${jsonData.title}" imported`);
    return { imported: 1, failed: 0 };
  } catch (error) {
    logger.error(`user: ${requestUserId} | Error creating conversation from LibreChat file`, error);
    throw error;
  }
}

/**
 * Imports ChatGPT conversations from provided JSON data.
 * Initializes the import process by creating a batch builder and processing each conversation in the data.
 *
 * @param {ChatGPTConvo[]} jsonData - Array of conversation objects to be imported.
 * @param {string} requestUserId - The ID of the user who initiated the import process.
 * @param {Function} builderFactory - Factory function to create a new import batch builder instance, defaults to createImportBatchBuilder.
 * @returns {Promise<void>} Promise that resolves when all conversations have been imported.
 */
async function importChatGptConvo(
  jsonData,
  requestUserId,
  builderFactory = createImportBatchBuilder,
  userRole,
) {
  try {
    const importBatchBuilder = builderFactory(requestUserId);
    const {
      endpoint,
      model: defaultModel,
      configuredModels,
    } = await resolveImportEndpoint({
      preferredEndpoint: EModelEndpoint.openAI,
      requestUserId,
      userRole,
    });
    const summary = runIsolatedConversationImports({
      conversations: jsonData,
      batch: importBatchBuilder,
      requestUserId,
      onSkip: (message, meta) => logger.warn(message, meta),
      stage: (conv) =>
        processConversation(conv, importBatchBuilder, requestUserId, defaultModel, {
          endpoint,
          configuredModels,
        }),
    });
    await importBatchBuilder.saveBatch();
    return summary;
  } catch (error) {
    logger.error(`user: ${requestUserId} | Error creating conversation from imported file`, error);
    throw error;
  }
}

/**
 * Processes a single ChatGPT conversation, staging visible messages and finishing the
 * conversation on the batch builder.
 *
 * @param {ChatGPTConvo} conv - A single conversation object from a ChatGPT export.
 * @param {ImportBatchBuilder} importBatchBuilder - The batch builder managing staged data.
 * @param {string} requestUserId - The ID of the user who initiated the import process.
 * @param {string} [defaultModel] - Resolved default model for the target endpoint.
 * @param {{ endpoint?: string, configuredModels?: readonly string[], assetNodeIds?: ReadonlySet<string> }} [options]
 * @returns {Map<string, string>} Original to imported message IDs.
 */
function processConversation(conv, importBatchBuilder, requestUserId, defaultModel, options = {}) {
  const built = buildChatGptConversation(conv, {
    requestUserId,
    defaultModel,
    endpoint: options.endpoint,
    configuredModels: options.configuredModels,
    assetNodeIds: options.assetNodeIds,
    createId: uuidv4,
  });

  if (built.messages.length === 0) {
    return built.messageMap;
  }

  importBatchBuilder.startConversation(built.endpoint);
  for (const message of built.messages) {
    importBatchBuilder.saveMessage(message);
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

/**
 * Processes text content of messages authored by an assistant, inserting citation links as required.
 * Uses citation start and end indices to place links at the correct positions.
 *
 * @param {ChatGPTMessage} messageData - The message data containing metadata about citations.
 * @param {string} messageText - The original text of the message which may be altered by inserting citation links.
 * @returns {string} - The updated message text after processing for citations.
 */
function processAssistantMessage(messageData, messageText) {
  if (!messageText) {
    return messageText;
  }

  return linkChatGptCitations(messageText, messageData.metadata?.citations);
}

module.exports = { getImporter, processAssistantMessage, processConversation };
