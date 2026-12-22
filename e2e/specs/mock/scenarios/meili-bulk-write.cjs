/** Runs duplicate, fork, import, or startup indexSync against the scenario fixtures. */
const { setTimeout: delay } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const path = require('path');
const mongoose = require('mongoose');
const { createModels } = require('@librechat/data-schemas');
const { Constants, EModelEndpoint } = require('librechat-data-provider');

require('module-alias')({ base: path.resolve(__dirname, '../../../../api') });
createModels(mongoose);

const indexSync = require('~/db/indexSync');
const { saveConvo, saveMessage, deleteConvos } = require('~/models');
const { duplicateConversation, forkConversation } = require('~/server/utils/import/fork');
const { createImportBatchBuilder } = require('~/server/utils/import/importBatchBuilder');

async function waitForIndexed(Model, primaryKey, ids, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await Model.countDocuments({
      [primaryKey]: { $in: ids },
      _meiliIndex: true,
    });
    if (count === ids.length) {
      return;
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${Model.modelName} indexing (${ids.length} docs)`);
}

async function main() {
  const mode = process.argv[2];
  const payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
  await mongoose.connect(process.env.MONGO_URI);

  try {
    const Conversation = mongoose.models.Conversation;
    const Message = mongoose.models.Message;

    if (mode === 'sync') {
      await indexSync();
      return;
    }

    if (mode === 'duplicate-fork-import') {
      const { userId, originalConversationId, userMessageId, replyMessageId } = payload;

      await saveConvo(
        { userId },
        {
          conversationId: originalConversationId,
          title: 'Original Zebrafish Chat',
          endpoint: EModelEndpoint.openAI,
        },
        { context: 'meili-bulk-scenario' },
      );
      await saveMessage(
        { userId },
        {
          messageId: userMessageId,
          conversationId: originalConversationId,
          parentMessageId: Constants.NO_PARENT,
          sender: 'User',
          isCreatedByUser: true,
          text: 'Notes about the zebrafish tank',
        },
        { context: 'meili-bulk-scenario' },
      );
      await saveMessage(
        { userId },
        {
          messageId: replyMessageId,
          conversationId: originalConversationId,
          parentMessageId: userMessageId,
          sender: 'Assistant',
          isCreatedByUser: false,
          text: '',
          content: [{ type: 'text', text: 'Keep zebrafish water at 26C' }],
        },
        { context: 'meili-bulk-scenario' },
      );
      await waitForIndexed(Conversation, 'conversationId', [originalConversationId]);
      await waitForIndexed(Message, 'messageId', [userMessageId, replyMessageId]);

      const duplicated = await duplicateConversation({
        userId,
        conversationId: originalConversationId,
        title: 'Duplicated Zebrafish Chat',
      });

      await deleteConvos(userId, { conversationId: originalConversationId });

      const forked = await forkConversation({
        originalConvoId: duplicated.conversation.conversationId,
        targetMessageId: duplicated.messages[1].messageId,
        requestUserId: userId,
        recordsToClone: duplicated.messages,
      });

      const builder = createImportBatchBuilder(userId);
      builder.startConversation(EModelEndpoint.openAI);
      const importedUser = builder.addUserMessage('Imported axolotl habitat guide');
      const importedReply = builder.addGptMessage('Axolotls prefer cool water');
      const imported = builder.finishConversation('Imported Axolotl Chat', new Date());
      await builder.saveBatch();

      const expectedConversationIds = [
        duplicated.conversation.conversationId,
        forked.conversation.conversationId,
        imported.conversation.conversationId,
      ];
      const expectedMessageIds = [
        ...duplicated.messages.map((msg) => msg.messageId),
        ...forked.messages.map((msg) => msg.messageId),
        importedUser.messageId,
        importedReply.messageId,
      ];

      await waitForIndexed(Conversation, 'conversationId', expectedConversationIds);
      await waitForIndexed(Message, 'messageId', expectedMessageIds);

      process.stdout.write(
        `\nSCENARIO_RESULT:${JSON.stringify({
          duplicatedConversationId: duplicated.conversation.conversationId,
          forkedConversationId: forked.conversation.conversationId,
          importedConversationId: imported.conversation.conversationId,
          expectedConversationIds,
          expectedMessageIds,
        })}\n`,
      );
      return;
    }

    if (mode === 'offline-import') {
      const { userId } = payload;
      const builder = createImportBatchBuilder(userId);
      builder.startConversation(EModelEndpoint.openAI);
      const importedUser = builder.addUserMessage('Offline imported zebrafish notes');
      const importedReply = builder.addGptMessage('Reconciled after restart');
      const imported = builder.finishConversation('Offline Imported Chat', new Date());
      await builder.saveBatch();

      // Let detached retries finish against the unavailable search server.
      await delay(1500);

      const convoProgress = await Conversation.getSyncProgress();
      const messageProgress = await Message.getSyncProgress();
      process.stdout.write(
        `\nSCENARIO_RESULT:${JSON.stringify({
          importedConversationId: imported.conversation.conversationId,
          importedMessageIds: [importedUser.messageId, importedReply.messageId],
          convoProgress,
          messageProgress,
        })}\n`,
      );
      return;
    }

    throw new Error(`Unknown mode: ${mode}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
