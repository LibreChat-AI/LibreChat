const { v4: uuidv4 } = require('uuid');
const mongoose = require('mongoose');
const {
  logger,
  getTenantId,
  sanitizeUIResourceContent,
  stripMessageUIResourceMarkers,
} = require('@librechat/data-schemas');
const { EModelEndpoint, Tools } = require('librechat-data-provider');
const {
  importDates,
  stripProviderItems,
  withoutServerRecords,
  extractLibreChatMessages,
  createConversationImporters,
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

    const messagesToImport = extractLibreChatMessages(jsonData);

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
  } catch (error) {
    logger.error(`user: ${requestUserId} | Error creating conversation from LibreChat file`, error);
    throw error;
  }
}

module.exports = createConversationImporters({
  createImportBatchBuilder,
  resolveImportEndpoint,
  importLibreChatConvo,
  createId: uuidv4,
  logger,
});
