const express = require('express');
const request = require('supertest');

const mockCreateInsightsAccessHandler = jest.fn(() => (_req, res) => res.json({ access: true }));
const mockCreateInsightsHandler = jest.fn(() => (_req, res) => res.json({ summary: {} }));
const mockCreateConversationsHandler = jest.fn(
  () => (_req, res) => res.json({ conversations: [] }),
);
const mockResolveAccess = jest.fn();
let mockResolverCreateCount = 0;
let mockAccessHandlerDeps;
let mockDashboardHandlerDeps;
let mockConversationsHandlerDeps;
let mockUser = { id: 'user-id', role: 'USER' };

jest.mock('@librechat/api', () => ({
  createUsageHandler: () => jest.fn(),
  createInsightsAccessHandler: (...args) => {
    [mockAccessHandlerDeps] = args;
    return mockCreateInsightsAccessHandler(...args);
  },
  createInsightsAccessResolver: () => {
    mockResolverCreateCount += 1;
    return mockResolveAccess;
  },
  createInsightsHandler: (...args) => {
    [mockDashboardHandlerDeps] = args;
    return mockCreateInsightsHandler(...args);
  },
  createInsightsConversationsHandler: (...args) => {
    [mockConversationsHandlerDeps] = args;
    return mockCreateConversationsHandler(...args);
  },
  isEnabled: (value) => value === 'true',
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
  configMiddleware: (req, _res, next) => {
    req.config = { interfaceConfig: {} };
    next();
  },
}));

jest.mock('~/models', () => ({
  findAccessibleResources: jest.fn(),
  getAgents: jest.fn(),
  getInsights: jest.fn(),
  getInsightsConversations: jest.fn(),
  getUserPrincipals: jest.fn(),
  hasCapabilityForPrincipals: jest.fn(),
}));

const insightsRouter = require('../insights');

function createApp() {
  const app = express();
  app.use('/api/insights', insightsRouter);
  return app;
}

describe('Insights routes', () => {
  beforeEach(() => {
    mockUser = { id: 'user-id', role: 'USER' };
  });

  it('serves the access probe, the dashboard and the conversations for authenticated users', async () => {
    const app = createApp();

    await expect(request(app).get('/api/insights/access')).resolves.toMatchObject({
      status: 200,
      body: { access: true },
    });
    await expect(request(app).get('/api/insights')).resolves.toMatchObject({
      status: 200,
      body: { summary: {} },
    });
    await expect(request(app).get('/api/insights/conversations')).resolves.toMatchObject({
      status: 200,
      body: { conversations: [] },
    });
  });

  it('uses one shared access resolver for every handler', () => {
    expect(mockResolverCreateCount).toBe(1);
    for (const deps of [
      mockAccessHandlerDeps,
      mockDashboardHandlerDeps,
      mockConversationsHandlerDeps,
    ]) {
      expect(deps).toEqual(expect.objectContaining({ resolveAccess: mockResolveAccess }));
    }
  });
});
