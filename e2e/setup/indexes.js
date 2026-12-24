/** CommonJS so that `record.js`, which plain Node runs, can share it with the TypeScript setup. */
const { Mongoose } = require('mongoose');
const { createModels } = require('@librechat/data-schemas');

/** What registering and signing in write to. */
const AUTH_MODELS = ['User', 'ResourceLock', 'Session'];

/**
 * Builds the auth indexes of the test server's database before setup registers anyone, and waits
 * for them without a deadline. The server builds every model's indexes at once and holds
 * registration and sign-in to a deadline that a cold database can outlast. Creates nothing for
 * other models.
 */
async function prepareAuthIndexes(uri) {
  const mongoose = new Mongoose();
  const models = createModels(mongoose);
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
  try {
    await Promise.all(AUTH_MODELS.map((name) => models[name].createIndexes()));
  } finally {
    await mongoose.disconnect();
  }
}

module.exports = { prepareAuthIndexes };
