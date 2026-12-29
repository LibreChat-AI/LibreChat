const fs = require('fs');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { rateLimitSchema } = require('librechat-data-provider');
const { createRateLimits, writeConfig, readLimits, ignored } = require('~/test/helpers/rateLimits');

/** What every limiter in the process was built with, in the order they were built. */
const mockLimiters = [];
const mockRuns = [];

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  return {
    ...actual,
    rateLimit: (options) => {
      mockLimiters.push(options);
      return actual.rateLimit(options);
    },
  };
});

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    createAgentRunConcurrency: (options) => {
      mockRuns.push(Number(options.max), Number(options.lease));
      return actual.createAgentRunConcurrency(options);
    },
  };
});

/* The setup file replaces it for every spec; this server starts with the real one. */
jest.mock('~/config', () => jest.requireActual('~/config'));

const { runGracefulShutdown } = require('@librechat/api');

// A cold Jest cache (a fresh CI runner) boots this in over 30 s, and in over 60 s on a busy host.
const BOOT_TIMEOUT_MS = 120_000;
const INDEX_HTML =
  '<!DOCTYPE html><html><head><title>LibreChat</title></head><body><div id="root"></div></body></html>';

/**
 * Boots `server/index.js` with a `librechat.yaml` that sets every rate limit. Limiters take their
 * numbers when they are built, so a module that loads one before the startup checks have applied
 * the file switches that setting off without an error.
 */
describe('rateLimits in the running server', () => {
  const rateLimits = createRateLimits();
  const { readFileSync } = fs;
  let removeConfig;
  let mongoServer;
  let server;
  let values;

  beforeAll(async () => {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    fs.readFileSync = (file, ...rest) =>
      String(file).endsWith('index.html') ? INDEX_HTML : readFileSync(file, ...rest);
    removeConfig = writeConfig({ rateLimits });
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    process.env.PORT = '0';
    /* The file wins over the environment, for the settings that have a variable too. */
    process.env.AGENT_RUN_USER_MAX = '7';
    process.env.EMAIL_CHANGE_USER_MAX = '7';
    /* A range gets the limit of one address times its factor: with 1, the factor itself. */
    process.env.LOGIN_MAX = '1';
    process.env.REGISTER_MAX = '1';

    /* index.js listens at module scope and exports only the app, so capture the server to close it. */
    const listen = jest.spyOn(express.application, 'listen');
    const app = require('~/server');
    while ((await request(app).get('/readyz')).status !== 200) {
      if (Date.now() > deadline) {
        throw new Error('The server was not ready in time');
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    server = listen.mock.results[0].value;
    listen.mockRestore();
    const { getAppConfig } = require('~/server/services/Config');
    values = await readLimits(mockLimiters, await getAppConfig({ baseOnly: true }));
    mockRuns.forEach((value) => values.add(value));
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    fs.readFileSync = readFileSync;
    await runGracefulShutdown(server);
    await mongoose.disconnect();
    await mongoServer?.stop();
    removeConfig?.();
  });

  it.each(Object.keys(rateLimitSchema.shape))('%s applies every field that is set', (key) => {
    expect(Object.keys(rateLimits[key])).not.toHaveLength(0);
    expect(ignored(rateLimits[key], values)).toEqual([]);
  });
});
