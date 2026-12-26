require('dotenv').config();
const mongoose = require('mongoose');
const {
  createMongoConnector,
  buildMongoConnectionOptions,
  instrumentMongooseQueryMetrics,
} = require('@librechat/api/cli');

instrumentMongooseQueryMetrics(mongoose);

const connectDb = createMongoConnector({
  mongoose,
  uri: process.env.MONGO_URI,
  cacheHost: global,
});

module.exports = {
  connectDb,
  buildMongoConnectionOptions,
};
