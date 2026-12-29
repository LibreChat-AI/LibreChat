const express = require('express');
const request = require('supertest');
const { Permissions, PermissionTypes } = require('librechat-data-provider');

let currentUser = { id: 'user-1', role: 'NO_MCP' };
const roles = {
  NO_MCP: { permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: false } } },
  USER: { permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } } },
  ADMIN: { permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } } },
};
const mockUpdateUserPlugins = jest.fn((_req, res) => res.status(200).send());
const noop = (_req, _res, next) => next();

jest.mock('~/models', () => ({
  getRoleByName: jest.fn(async (name) => roles[name] ?? null),
  updateUserStatefulCodeEnvironment: jest.fn(),
  updateUser: jest.fn(),
}));
jest.mock(
  '~/server/controllers/UserController',
  () =>
    new Proxy(
      { updateUserPluginsController: (...args) => mockUpdateUserPlugins(...args) },
      { get: (target, prop) => target[prop] ?? ((_req, res) => res.status(204).end()) },
    ),
);
jest.mock(
  '~/server/middleware',
  () =>
    new Proxy(
      {
        requireJwtAuth: (req, _res, next) => {
          req.user = currentUser;
          next();
        },
      },
      { get: (target, prop) => target[prop] ?? noop },
    ),
);
jest.mock('./settings', () => require('express').Router());

const app = express();
app.use(express.json());
app.use('/api/user', require('./user'));

describe('POST /api/user/plugins MCP_SERVERS.USE gate', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['NO_MCP', 'mcp_srv', 'install', { K: 'v' }, 403],
    ['NO_MCP', 'tool_mcp_srv', 'install', { K: 'v' }, 403],
    ['NO_MCP', 'mcp_srv', 'install', { K: null, M: 'v' }, 403],
    ['NO_MCP', 'mcp_srv', 'install', { K: null }, 200],
    ['NO_MCP', 'mcp_srv', 'uninstall', {}, 200],
    ['NO_MCP', 'mcp_srv', 'uninstall', { K: '' }, 200],
    ['NO_MCP', 'web_search', 'install', { K: 'v' }, 200],
    ['USER', 'mcp_srv', 'install', { K: 'v' }, 200],
    ['ADMIN', 'mcp_srv', 'install', { K: 'v' }, 200],
  ])('%s %s %s -> %d', async (role, pluginKey, action, auth, expectedStatus) => {
    currentUser = { id: 'user-1', role };
    const res = await request(app).post('/api/user/plugins').send({ pluginKey, action, auth });
    expect(res.status).toBe(expectedStatus);
    if (expectedStatus === 403) {
      expect(res.body).toEqual({ message: 'Forbidden: Insufficient permissions' });
      expect(mockUpdateUserPlugins).not.toHaveBeenCalled();
    } else {
      expect(mockUpdateUserPlugins).toHaveBeenCalledTimes(1);
    }
  });
});
