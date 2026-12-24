const crypto = require('crypto');
const {
  denyEvent,
  sendEvent,
  rejectUnprotectedDeniedMessage,
  stampPrivateTextMessage,
  savePrivateTextMessage,
  resolveDeniedChatConversation,
} = require('@librechat/api');
const { getResponseSender, ViolationTypes } = require('librechat-data-provider');
const { sendError } = require('~/server/middleware/error');
const { saveMessage, searchConversation } = require('~/models');

const RESUME_PATH = '/api/agents/chat/resume';

/**
 * Whether this is a HITL resume request, which expects a JSON acknowledgement
 * rather than an event stream.
 *
 * @param {Object} req - Express request object.
 * @returns {boolean}
 */
const isResumeRequest = (req) => {
  if (req.method !== 'POST') {
    return false;
  }
  const pathname = req.originalUrl?.split('?')[0]?.replace(/\/+$/, '');
  return pathname === RESUME_PATH;
};

/**
 * Denies a request by sending an error message and optionally saves the user's message.
 * Resume requests are rejected with an error status (429 for `message_limit`, 403 otherwise)
 * and nothing is saved or streamed, so the client does not mistake the denial for an accepted
 * acknowledgement. An event's turn is answered with a status too.
 *
 * @async
 * @function
 * @param {Object} req - Express request object.
 * @param {Object} req.body - The body of the request.
 * @param {string} [req.body.messageId] - The ID of the message.
 * @param {string} [req.body.conversationId] - The ID of the conversation.
 * @param {string} [req.body.parentMessageId] - The ID of the parent message.
 * @param {string} req.body.text - The text of the message.
 * @param {Object} res - Express response object.
 * @param {string} errorMessage - The error message to be sent.
 * @param {boolean} [persist=true] - Whether this denial can persist into a verified owned conversation.
 * @returns {Promise<Object>} A promise that resolves with the error response.
 * @throws {Error} Throws an error if there's an issue saving the message or sending the error.
 */
const denyRequest = async (req, res, errorMessage, persist = true) => {
  let responseText = errorMessage;
  if (typeof errorMessage === 'object') {
    responseText = JSON.stringify(errorMessage);
  }

  if (isResumeRequest(req)) {
    const status = errorMessage?.type === ViolationTypes.MESSAGE_LIMIT ? 429 : 403;
    return res.status(status).json({ message: responseText });
  }

  if (denyEvent(req, res, errorMessage) || rejectUnprotectedDeniedMessage(req, res)) {
    return;
  }

  const { messageId, conversationId: _convoId, parentMessageId, text } = req.body;
  const conversationId = _convoId ?? crypto.randomUUID();
  const conversation = await resolveDeniedChatConversation(req, searchConversation, persist);
  const shouldSaveMessage = conversation != null;

  const userMessage = stampPrivateTextMessage(
    req,
    {
      sender: 'User',
      messageId: messageId ?? crypto.randomUUID(),
      parentMessageId,
      conversationId,
      isCreatedByUser: true,
      text,
    },
    shouldSaveMessage,
  );

  if (shouldSaveMessage) {
    await savePrivateTextMessage(
      saveMessage,
      req,
      {
        userId: req?.user?.id,
        isTemporary: conversation.isTemporary ?? req.body.isTemporary,
        expiredAt: conversation.expiredAt,
        interfaceConfig: req?.config?.interfaceConfig,
      },
      { ...userMessage, user: req.user.id },
      { context: `api/server/middleware/denyRequest.js - ${responseText}` },
    );
  }

  sendEvent(res, { message: userMessage, created: true });
  return await sendError(req, res, {
    sender: getResponseSender(req.body),
    messageId: crypto.randomUUID(),
    conversationId,
    parentMessageId: userMessage.messageId,
    text: responseText,
    shouldSaveMessage,
    user: req.user.id,
  });
};

module.exports = denyRequest;
