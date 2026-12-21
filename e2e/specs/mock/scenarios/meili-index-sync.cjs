/** Runs startup search sync or an incremental message write against the scenario fixtures. */
const { setTimeout: delay } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const path = require('path');
const mongoose = require('mongoose');
const { createModels } = require('@librechat/data-schemas');

require('module-alias')({ base: path.resolve(__dirname, '../../../../api') });
createModels(mongoose);
const indexSync = require('~/db/indexSync');

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  try {
    if (process.argv[2] !== 'incremental') {
      await indexSync();
      return;
    }

    const Message = mongoose.models.Message;
    const documents = JSON.parse(readFileSync(0, 'utf8'));
    for (const document of documents) {
      await Message.findOneAndUpdate(
        { messageId: document.messageId, user: document.user },
        { $set: document },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true },
      );
    }

    // The write hook acknowledges either an index write or a cleanup before we disconnect.
    const filter = {
      messageId: { $in: documents.map((doc) => doc.messageId) },
      $or: [
        { _meiliIndex: true },
        { _meiliCleanupVersion: { $exists: true }, _meiliIndexAttempted: { $exists: false } },
      ],
    };
    const deadline = Date.now() + 10_000;
    while ((await Message.countDocuments(filter)) !== documents.length) {
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for incremental indexing');
      }
      await delay(25);
    }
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
