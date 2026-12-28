const { v4: uuidv4 } = require('uuid');
const mongoose = require('mongoose');
const {
  logger,
  getTenantId,
  sanitizeUIResourceContent,
  stripMessageUIResourceMarkers,
} = require('@librechat/data-schemas');
const { Tools } = require('librechat-data-provider');
const {
  stripProviderItems,
  withoutServerRecords,
  createConversationImporters,
} = require('@librechat/api');
const { createImportBatchBuilder } = require('./importBatchBuilder');
const { resolveImportEndpoint } = require('./defaults');
const { cloneMessagesWithTimestamps, getAllowedForkAgents } = require('./fork');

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

module.exports = createConversationImporters({
  createImportBatchBuilder,
  resolveImportEndpoint,
  sanitizeImportedMessage,
  cloneMessagesWithTimestamps,
  getAllowedAgents: getAllowedForkAgents,
  getTenantId,
  createId: uuidv4,
  logger,
});
