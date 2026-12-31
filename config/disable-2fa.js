const path = require('path');
const mongoose = require('mongoose');
const { createModels, createMethods } = require('@librechat/data-schemas');
createModels(mongoose);
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { disableTwoFactorByEmail, listExternalTwoFactorAccounts } = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');
const { exitWhenFlushed } = require('./helpers');
const connect = require('./connect');

const methods = createMethods(mongoose, { getCache: getLogStores });

const findAccounts = (filter) =>
  methods.findUsers(filter, '_id email provider tenantId twoFactorEnabled');

/** @param {string} message */
const fail = (message) => {
  console.red(message);
  process.exitCode = 1;
};

const label = ({ id, tenantId }) => (tenantId ? `${id} (tenant ${tenantId})` : id);

const listAccounts = async () => {
  const accounts = await listExternalTwoFactorAccounts(findAccounts);
  console.orange('Usage: npm run disable-2fa <email>');
  if (!accounts.length) {
    return console.green('No account of an outside sign-in provider has two-factor on.');
  }
  console.purple(
    `${accounts.length} account(s) of outside sign-in providers have two-factor on. They are asked for a code while twoFactor.externalSignIn is on:`,
  );
  for (const { _id, email, provider, tenantId } of accounts) {
    console.log(`${email}  ${provider}  ${label({ id: _id.toString(), tenantId })}`);
  }
};

const disableTwoFactor = async () => {
  await connect();
  const [email, ...rest] = process.argv.slice(2);
  if (!email) {
    return listAccounts();
  }
  if (rest.length || !email.includes('@')) {
    return fail('Error: Use: npm run disable-2fa <email>');
  }

  const result = await disableTwoFactorByEmail({
    email,
    findAccounts,
    updateUser: (userId, update, expected = {}) =>
      methods.updateUser(userId, update, expected, { preserveExpiresAt: true }),
    deleteSessions: (userId) => methods.deleteAllUserSessions({ userId }),
    awaitAuthUserDocEviction: methods.awaitAuthUserDocEviction,
  });
  if (!result.ok && result.error.code === 'unknown_email') {
    return fail('Error: No user with that email was found!');
  }
  if (!result.ok && result.error.code === 'not_enabled') {
    return fail('Error: Two-factor is not on for that user. Nothing was changed.');
  }
  for (const account of result.accounts) {
    if (!account.disabled) {
      fail(`Error: Two-factor of account ${label(account)} could not be turned off.`);
    } else if (!account.signedOut) {
      fail(`Error: Two-factor of account ${label(account)} is off, but it may stay signed in.`);
    } else {
      console.green(`Two-factor of account ${label(account)} is off. The user must sign in again.`);
    }
  }
};

disableTwoFactor()
  .catch((error) => fail(`Error: Two-factor could not be turned off (${error.name}).`))
  .then(exitWhenFlushed);
