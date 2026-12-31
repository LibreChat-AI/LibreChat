const { createSealer } = require('@librechat/api');
const { encryptV2, decryptV2 } = require('@librechat/data-schemas');

/**
 * Encrypts the credentials that processes share. The one that executes runs has no key for it.
 * @returns {import('@librechat/api').Sealer | undefined}
 */
const getSealer = () =>
  createSealer({ key: process.env.CREDS_KEY, encrypt: encryptV2, decrypt: decryptV2 });

module.exports = { getSealer };
