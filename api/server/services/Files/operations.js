const { createFileProvisionRecovery } = require('@librechat/api');
const db = require('~/models');

let storage;
const getFileStorage = () =>
  (storage ??= {
    recovery: createFileProvisionRecovery(),
    acquireFileProvision: db.acquireFileProvision,
    settleFileProvision: db.settleFileProvision,
    releaseFileProvision: db.releaseFileProvision,
    commitFileProvision: db.commitFileProvision,
    acquireFileDeletion: db.acquireFileDeletion,
    renewFileDeletion: db.renewFileDeletion,
    releaseFileDeletion: db.releaseFileDeletion,
  });

module.exports = { getFileStorage };
