require('module-alias/register');
const mongoose = require('mongoose');
const { createModels, createMethods, runAsSystem } = require('@librechat/data-schemas');
const { runFileEmbeddingRecovery } = require('@librechat/api/cli');

createModels(mongoose);
const methods = createMethods(mongoose);

runFileEmbeddingRecovery(process.argv.slice(2), {
  connect: () => require('./db/connect').connectDb(),
  disconnect: () => mongoose.disconnect(),
  reconcile: (scope) => runAsSystem(() => methods.reconcileOfflineFileEmbeddings(scope)),
  write: console.log,
  writeError: console.error,
}).then((code) => {
  process.exitCode = code;
});
