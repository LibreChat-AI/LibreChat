const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockNext = (_req, _res, next) => next();

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isEnabled: () => true,
  generateCheckAccess: () => mockNext,
  createSharedLinkConfigMiddleware: () => mockNext,
  createSharedLangfuseSessionResolver: () => jest.fn(),
  createSharedFileResolver: () => mockNext,
  buildSharedLinkStartupPayload: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('~/models', () => ({
  getFiles: jest.fn(),
  getSharedMessages: jest.fn(),
  getSharedLinkFile: jest.fn(),
  backfillSharedLinkFiles: jest.fn(),
  getSharedLinks: jest.fn(),
  getSharedLink: jest.fn(),
  createSharedLink: jest.fn(),
  updateSharedLink: jest.fn(),
  findShareConversationRetention: jest.fn(),
  findOwnedSharedLink: jest.fn(),
  acquireResourceLock: jest.fn(),
  renewResourceLock: jest.fn(),
  releaseResourceLock: jest.fn(),
}));
jest.mock('~/server/services/Files/strategies', () => ({}));
jest.mock('~/server/utils/files', () => ({}));
jest.mock('~/server/utils/import/fork', () => ({ forkSharedConversation: jest.fn() }));
jest.mock('~/server/services/Exhibits', () => ({
  slotHandlers: { forReader: jest.fn() },
  checkHandlers: { forReader: jest.fn() },
  chatArtifacts: { mayShow: () => false },
  chatArtifactHandlers: { view: jest.fn(), offer: jest.fn(), chosen: jest.fn() },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/middleware/config/app', () => mockNext);
jest.mock('~/server/middleware/optionalJwtAuth', () => mockNext);
jest.mock('~/server/middleware/optionalShareFileAuth', () => mockNext);
jest.mock(
  '~/server/middleware/requireJwtAuth',
  () => (req, res, next) => (req.user ? next() : res.status(401).end()),
);
jest.mock('~/server/middleware/limiters', () => ({
  createForkLimiters: () => ({ forkIpLimiter: mockNext, forkUserLimiter: mockNext }),
  createShareLimiters: () => ({ shareIpLimiter: mockNext, shareUserLimiter: mockNext }),
}));
/** The real gate (`canAccessSharedLink.js` and the middleware it builds), wrapped in a spy. */
jest.mock('~/server/middleware/canAccessSharedLink', () => {
  const gate = jest.requireActual('~/server/middleware/canAccessSharedLink');
  return jest.fn((...args) => gate(...args));
});

const { createMethods, createModels, runAsSystem } = require('@librechat/data-schemas');
const canAccessSharedLink = require('~/server/middleware/canAccessSharedLink');
const models = require('~/models');
const { buildSharedLinkStartupPayload } = require('@librechat/api');
const { forkSharedConversation } = require('~/server/utils/import/fork');
const shareRouter = require('../share');

const buildApp = (user) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  app.use('/api/share', shareRouter);
  return app;
};

/** [method, route path, sample URL] */
const GATED_ROUTES = [
  ['get', '/:shareId/config', '/api/share/s1/config'],
  ['get', '/:shareId', '/api/share/s1'],
  ['post', '/:shareId/fork', '/api/share/s1/fork'],
  ['get', '/:shareId/files/:file_id/preview', '/api/share/s1/files/f1/preview'],
  ['get', '/:shareId/files/:file_id/download', '/api/share/s1/files/f1/download'],
  ['get', '/:shareId/files/:file_id/labeled', '/api/share/s1/files/f1/labeled'],
  ['get', '/:shareId/files/:file_id', '/api/share/s1/files/f1'],
];

/** Owner-scoped management routes: `requireJwtAuth`, then queries keyed by `req.user.id`. */
const OWNER_ROUTES = [
  ['get', '/', '/api/share'],
  ['get', '/link/:conversationId', '/api/share/link/c1'],
  ['get', '/link/:conversationId/artifacts', '/api/share/link/c1/artifacts'],
  ['post', '/:conversationId', '/api/share/c1'],
  ['patch', '/:shareId', '/api/share/s1'],
  ['delete', '/:shareId', '/api/share/s1'],
];

/**
 * Applies the rule of the gate by itself, because it needs the sharer as well and gives one answer
 * to every refusal. Tested with the real rule in `packages/api/src/exhibit/chat.spec.ts`, and for
 * artifacts inside a page in `packages/api/src/exhibit/embed/embed.spec.ts`.
 */
const SELF_GATED_ROUTES = [
  ['get', '/:shareId/artifacts/:artifactId/versions/:version'],
  ['post', '/:shareId/artifacts/embeds'],
  ['post', '/:shareId/artifacts/:artifactId/versions/:version/check'],
];

const expectNothingRead = () => {
  for (const read of Object.values(models)) {
    expect(read).not.toHaveBeenCalled();
  }
  expect(forkSharedConversation).not.toHaveBeenCalled();
  expect(buildSharedLinkStartupPayload).not.toHaveBeenCalled();
};

const viewerId = new mongoose.Types.ObjectId();
let mongoServer;

/** Ties `fork_allow_is_authenticated_view` and the file routes to the router. The real gate runs
 *  against a share the viewer holds no grant on; the handlers' reads and the fork are mocked so a
 *  call proves a request got past it. Sign-in is a `req.user` fixture: JWT verification is not the
 *  subject here, only that each route runs its auth check and the gate before any read. */
describe('share routes sit behind the shared-link gate', () => {
  beforeAll(async () => {
    delete process.env.DEFAULT_TENANT_ID;
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    await runAsSystem(async () =>
      mongoose.models.SharedLink.create({
        shareId: 's1',
        conversationId: 'convo',
        user: new mongoose.Types.ObjectId().toString(),
        messages: [],
      }),
    );
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns a retryable conflict when the publication lease is lost during PATCH', async () => {
    const user = viewerId.toString();
    const conversationId = 'patch-conversation';
    const shareId = 'patch-lost-lease';
    const db = createMethods(mongoose);
    const message = await mongoose.models.Message.create({
      user,
      conversationId,
      messageId: 'published',
    });
    await mongoose.models.SharedLink.create({
      user,
      conversationId,
      shareId,
      messages: [message._id],
    });
    models.findOwnedSharedLink.mockImplementationOnce(db.findOwnedSharedLink);
    models.findShareConversationRetention.mockResolvedValueOnce(null);
    models.updateSharedLink.mockImplementationOnce(db.updateSharedLink);
    models.acquireResourceLock.mockResolvedValueOnce(true);
    models.renewResourceLock.mockResolvedValueOnce(false);
    models.releaseResourceLock.mockResolvedValueOnce(true);
    const response = await request(buildApp({ id: user, _id: viewerId }))
      .patch('/api/share/' + shareId)
      .send({ snapshotFiles: false });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RESOURCE_PERMISSIONS_BUSY');
  });

  it.each(GATED_ROUTES)(
    '%s %s returns 403 and reads nothing when the viewer holds no grant',
    async (method, _path, url) => {
      const response = await request(buildApp({ id: viewerId.toString(), _id: viewerId }))[method](
        url,
      );

      expect(response.status).toBe(403);
      expect(canAccessSharedLink).toHaveBeenCalledTimes(1);
      expectNothingRead();
    },
  );

  it.each(GATED_ROUTES)(
    '%s %s returns 404 and reads nothing for a share that does not exist',
    async (method, _path, url) => {
      const response = await request(buildApp({ id: viewerId.toString(), _id: viewerId }))[method](
        url.replace('/s1', '/missing'),
      );

      expect(response.status).toBe(404);
      expect(canAccessSharedLink).toHaveBeenCalledTimes(1);
      expectNothingRead();
    },
  );

  it('rejects Continue without a signed-in user before the gate runs', async () => {
    const response = await request(buildApp(null)).post('/api/share/s1/fork');

    expect(response.status).toBe(401);
    expect(canAccessSharedLink).not.toHaveBeenCalled();
  });

  it.each(OWNER_ROUTES)(
    '%s %s rejects an anonymous request before any read',
    async (method, _path, url) => {
      const response = await request(buildApp(null))[method](url);

      expect(response.status).toBe(401);
      expect(canAccessSharedLink).not.toHaveBeenCalled();
      expectNothingRead();
    },
  );

  /** A new share route must be classified as gated, gated by itself, or owner-scoped. */
  it('exposes exactly the classified routes', () => {
    const routes = shareRouter.stack
      .filter((layer) => layer.route)
      .flatMap((layer) =>
        Object.keys(layer.route.methods).map((method) => `${method} ${layer.route.path}`),
      )
      .sort();

    expect(routes).toEqual(
      [...GATED_ROUTES, ...SELF_GATED_ROUTES, ...OWNER_ROUTES]
        .map(([method, path]) => `${method} ${path}`)
        .sort(),
    );
  });
});
