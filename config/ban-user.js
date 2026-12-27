const path = require('path');
const mongoose = require('mongoose');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { ViolationTypes } = require('librechat-data-provider');
createModels(mongoose);
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { isEnabled, banUserByEmail, parseBanDuration } = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');
const { askQuestion, exitWhenFlushed } = require('./helpers');
const connect = require('./connect');

const { findUsers, deleteAllUserSessions } = createMethods(mongoose);

/** @param {string} message */
const fail = (message) => {
  console.red(message);
  process.exitCode = 1;
};

const banUser = async () => {
  await connect();

  console.purple('---------------------');
  console.purple('Ban a user account!');
  console.purple('---------------------');

  const hasArguments = process.argv.length >= 4;
  if (!hasArguments) {
    console.orange('Usage: npm run ban-user <email> <duration>');
    console.orange('Note: if you do not pass in the arguments, you will be prompted for them.');
    console.purple('--------------------------');
  }

  /** `10 min` is two arguments: without this, it would ban for 10 milliseconds. */
  if (process.argv.length > 4) {
    return fail('Error: Too many arguments! Use: npm run ban-user <email> <duration>');
  }

  const email = hasArguments ? process.argv[2] : await askQuestion('Email:');
  /** The argument is in milliseconds, the answer to the prompt in minutes. */
  const duration = hasArguments
    ? parseBanDuration(process.argv[3])
    : parseBanDuration(await askQuestion('Duration (in minutes):'), 60000);

  if (duration === undefined) {
    return fail('Error: Invalid duration! Enter a whole number above 0.');
  }

  if (!email.includes('@')) {
    return fail('Error: Invalid email address!');
  }

  const result = await banUserByEmail({
    email,
    duration,
    enabled: isEnabled(process.env.BAN_VIOLATIONS),
    store: getLogStores(ViolationTypes.BAN),
    findAccounts: (address) => findUsers({ email: address }, '_id tenantId'),
    deleteSessions: (userId) => deleteAllUserSessions({ userId }),
  });

  if (!result.ok && result.error.code === 'disabled') {
    return fail(
      'Error: BAN_VIOLATIONS is not enabled, so the server would ignore a ban. Nothing was changed.',
    );
  }
  if (!result.ok && result.error.code === 'unknown_email') {
    return fail('Error: No user with that email was found!');
  }

  for (const { id, tenantId, expiresAt, signedOut } of result.accounts) {
    const account = tenantId ? `${id} (tenant ${tenantId})` : id;
    if (expiresAt === undefined) {
      fail(`Error: The ban of account ${account} could not be stored.`);
      continue;
    }
    console.green(`Banned account ${account} until ${new Date(expiresAt).toISOString()}.`);
    if (!signedOut) {
      fail(`Error: Account ${account} is banned, but its sessions could not be removed.`);
    }
  }

  if (result.accounts.some((account) => account.expiresAt !== undefined)) {
    console.orange('This script does not stop answers that are already being generated.');
  }
};

banUser()
  .catch((error) => fail(`Error: The ban could not be completed (${error.name}).`))
  .then(exitWhenFlushed);

process.on('uncaughtException', (err) => {
  if (!err.message.includes('fetch failed')) {
    console.error('There was an uncaught error:');
    console.error(err);
  }

  if (err.message.includes('fetch failed')) {
    return;
  } else {
    process.exit(1);
  }
});
