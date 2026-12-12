/**
 * Loads the real route against the real packages. Only the app's own singletons are stood in
 * for, so the role checks and the access check run as they do in the server.
 */
const express = require('express');
const request = require('supertest');
const { PermissionTypes, Permissions } = require('librechat-data-provider');

jest.mock('~/models', () => ({
  getRoleByName: jest.fn(),
  getMessage: jest.fn(),
  createPublishedArtifact: jest.fn(),
  getPublishedArtifact: jest.fn(),
  getPublishedArtifactVersion: jest.fn(),
  listPublishedArtifacts: jest.fn(),
  deletePublishedArtifact: jest.fn(),
}));
jest.mock('~/server/services/PermissionService', () => ({
  grantPermission: jest.fn(),
  checkPermission: jest.fn(),
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(async () => false),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: '507f1f77bcf86cd799439011', role: 'USER' };
    next();
  },
  configMiddleware: (_req, _res, next) => next(),
  canAccessResource: jest.requireActual('~/server/middleware/accessResources/canAccessResource')
    .canAccessResource,
}));

const db = require('~/models');
const { checkPermission } = require('~/server/services/PermissionService');
const router = require('../artifactLibrary');

const app = express();
app.use(express.json());
app.use('/api/artifact-library', router);

const ID = '507f191e810c19729de860ea';
const role = (permissions) => db.getRoleByName.mockResolvedValue({ permissions });
const library = (flags) => role({ [PermissionTypes.ARTIFACT_LIBRARY]: flags });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('artifact library routes', () => {
  it.each([
    ['get', '/'],
    ['post', '/'],
    ['get', `/${ID}`],
    ['delete', `/${ID}`],
  ])('%s %s is refused to a role without the library', async (method, path) => {
    role({});
    const res = await request(app)[method](`/api/artifact-library${path}`).send({});
    expect(res.status).toBe(403);
  });

  it('refuses publishing to a role that may only use the library', async () => {
    library({ [Permissions.USE]: true });
    const res = await request(app).post('/api/artifact-library').send({});
    expect(res.status).toBe(403);
    expect(db.getMessage).not.toHaveBeenCalled();
  });

  it('reaches the publish handler for a role that may publish, which checks the body', async () => {
    library({ [Permissions.USE]: true, [Permissions.CREATE]: true });
    const res = await request(app).post('/api/artifact-library').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_request' });
  });

  it("checks the item's access entry before opening or unpublishing it", async () => {
    library({ [Permissions.USE]: true });
    checkPermission.mockResolvedValue(false);

    const opened = await request(app).get(`/api/artifact-library/${ID}`);
    const removed = await request(app).delete(`/api/artifact-library/${ID}`);

    expect(opened.status).toBe(403);
    expect(removed.status).toBe(403);
    expect(db.getPublishedArtifact).not.toHaveBeenCalled();
    expect(db.deletePublishedArtifact).not.toHaveBeenCalled();
    expect(checkPermission).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: 'publishedArtifact', resourceId: ID }),
    );
  });

  it('lists the requester’s own items', async () => {
    library({ [Permissions.USE]: true });
    db.listPublishedArtifacts.mockResolvedValue({ artifacts: [], nextCursor: null });

    const res = await request(app).get('/api/artifact-library?type=text/html');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ artifacts: [], nextCursor: null, canListAll: false });
    expect(db.listPublishedArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({ author: '507f1f77bcf86cd799439011', type: 'text/html' }),
    );
  });
});
