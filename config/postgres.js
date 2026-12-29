#!/usr/bin/env node
require('dotenv').config();
require('module-alias/register');
const path = require('node:path');
require('module-alias').addAlias('~', path.resolve(__dirname, '../api'));
const { runPostgresCommand } = require('@librechat/api/cli');
const mongoose = require('mongoose');
const {
  cleanMongoUri,
  createMongoFavoriteStore,
  createPostgresDatabase,
} = require('@librechat/data-schemas');
const { exitWhenFlushed } = require('./helpers');
const loadCustomConfig = require('~/server/services/Config/loadCustomConfig');
runPostgresCommand({
  favorites: createMongoFavoriteStore(mongoose),
  createDatabase: createPostgresDatabase,
  connectDb: () =>
    mongoose.connect(cleanMongoUri(process.env.MONGO_URI), { autoCreate: false, autoIndex: false }),
  disconnectDb: () => mongoose.disconnect(),
  loadCustomConfig,
  args: process.argv.slice(2),
  env: process.env,
})
  .catch(() => {
    console.error('PostgreSQL operation failed. No automatic storage cutover was performed.');
    process.exitCode = 1;
  })
  .finally(exitWhenFlushed);
