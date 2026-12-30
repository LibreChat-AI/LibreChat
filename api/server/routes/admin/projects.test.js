const express = require('express');
const request = require('supertest');

const mockHeld = new Set();
const mockAnswer = (name) => (req, res) => res.status(200).json({ name });

jest.mock('@librechat/api', () => ({
  createProjectHandOver: jest.fn(() => ({
    listOwned: mockAnswer('listOwned'),
    listPeople: mockAnswer('listPeople'),
    handOverManaged: mockAnswer('handOverManaged'),
    handOver: mockAnswer('handOver'),
  })),
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(),
  requireCapability: (capability) => (req, res, next) =>
    mockHeld.has(capability) ? next() : res.status(403).json({ message: 'Forbidden' }),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) =>
    req.headers.authorization ? next() : res.status(401).json({ message: 'Unauthorized' }),
}));
jest.mock('~/server/services/PermissionService', () => ({ grantPermission: jest.fn() }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/models', () => ({}));

const { SystemCapabilities } = require('@librechat/data-schemas');
const { createProjectHandOver } = require('@librechat/api');

const app = express();
app.use('/api/admin/projects', require('./projects'));
const [given] = createProjectHandOver.mock.calls[0];

const routes = [
  ['get', '/api/admin/projects', 'listOwned'],
  ['get', '/api/admin/projects/p-1/people', 'listPeople'],
  ['post', '/api/admin/projects/p-1/owner', 'handOverManaged'],
];

describe('admin project routes', () => {
  beforeEach(() => mockHeld.clear());

  it.each(routes)('%s %s needs to be signed in', async (method, path) => {
    expect((await request(app)[method](path)).status).toBe(401);
  });

  it.each(routes)('%s %s needs both capabilities', async (method, path, name) => {
    const call = () => request(app)[method](path).set('Authorization', 'Bearer token');
    expect((await call()).status).toBe(403);
    mockHeld.add(SystemCapabilities.ACCESS_ADMIN);
    expect((await call()).status).toBe(403);
    mockHeld.add(SystemCapabilities.MANAGE_PROJECTS);
    const answer = await call();
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ name });
  });

  it('checks the capability again where a project is opened', () => {
    expect(given.hasCapability).toEqual(expect.any(Function));
  });
});
