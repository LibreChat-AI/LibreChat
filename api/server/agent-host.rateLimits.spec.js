const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createRateLimits, writeConfig, ignored } = require('~/test/helpers/rateLimits');

const mockStartRunHost = jest.fn();
const mockRuns = [];

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    startRunHost: (steps) => mockStartRunHost(steps),
    createAgentRunConcurrency: (options) => {
      mockRuns.push(Number(options.max), Number(options.lease));
      return actual.createAgentRunConcurrency(options);
    },
    createAgentRunRateLimiters: (options) => {
      for (const { max, window } of [options.user, options.key]) {
        mockRuns.push(Number(max), Number(window));
      }
      return actual.createAgentRunRateLimiters(options);
    },
  };
});

/* The setup file replaces it for every spec; this process starts with the real one. */
jest.mock('~/config', () => jest.requireActual('~/config'));

const { runGracefulShutdown } = require('@librechat/api');

/** The process that executes runs builds its own limiters, for the routes that it serves. */
describe('rateLimits in the agent host', () => {
  const rateLimits = createRateLimits();
  let removeConfig;
  let mongoServer;

  beforeAll(async () => {
    removeConfig = writeConfig({ rateLimits });
    mongoServer = await MongoMemoryServer.create();
    process.env.LIBRECHAT_ENV_PATH = '/dev/null';
    require('./agent-host');
    const [[steps]] = mockStartRunHost.mock.calls;
    await mongoose.connect(mongoServer.getUri());
    const app = express();
    const config = await steps.loadConfig();
    await steps.prepare(app, config);
    steps.mount(app, config);
  }, 120_000);

  afterAll(async () => {
    await runGracefulShutdown();
    await mongoose.disconnect();
    await mongoServer?.stop();
    removeConfig?.();
  });

  it('agentRuns applies every field that is set', () => {
    expect(ignored(rateLimits.agentRuns, new Set(mockRuns))).toEqual([]);
  });
});
