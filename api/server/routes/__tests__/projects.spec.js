const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const resolvedConfig = {
  projects: {
    maxFiles: 3,
    maxInstructionsLength: 120,
    maxDescriptionLength: 80,
  },
};
const mockHandler = jest.fn((req, res) => {
  res.status(200).json({ config: req.config });
});
const mockCreateProjectHandlers = jest.fn(() => ({
  listProjects: mockHandler,
  createProject: mockHandler,
  assignConversationToProject: mockHandler,
  getProject: mockHandler,
  updateProject: mockHandler,
  deleteProject: mockHandler,
  listProjectFiles: mockHandler,
  openProjectFile: mockHandler,
  listAvailableProjectFiles: mockHandler,
  addProjectFile: mockHandler,
  removeProjectFile: mockHandler,
}));
const mockConfigMiddleware = jest.fn((req, _res, next) => {
  req.config = resolvedConfig;
  next();
});

const mockLimiter = jest.fn((_req, _res, next) => next());
const mockCheckBan = jest.fn((_req, _res, next) => next());

const mockGetRoleByName = jest.fn(async () => ({
  name: 'USER',
  permissions: { PROJECTS: { SHARE_CHATS: true } },
}));

jest.mock('passport', () => ({
  authenticate: (_strategy, _options, done) => (req) =>
    done(
      null,
      req.headers.authorization && { id: 'project-user', tenantId: 'tenant-a', role: 'USER' },
    ),
}));
jest.mock('~/server/middleware/checkBan', () => mockCheckBan);
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createFileResponder: jest.fn(),
  createProjectChatHandlers: () => ({
    getStatus: mockHandler,
    listChats: mockHandler,
    shareChat: mockHandler,
    openChat: mockHandler,
    stopChat: mockHandler,
    continueChat: mockHandler,
    openFile: mockHandler,
    downloadFile: mockHandler,
    previewFile: mockHandler,
  }),
  createProjectHandlers: mockCreateProjectHandlers,
  createProjectHandOver: () => ({ handOver: mockHandler, countShared: mockHandler }),
}));
jest.mock('~/models', () => ({
  getRoleByName: (...args) => mockGetRoleByName(...args),
  findSession: async () => ({ _id: 'active' }),
  getUserById: async (id) => ({ _id: id, tenantId: 'tenant-a', role: 'USER' }),
  listChatProjects: jest.fn(),
  createChatProject: jest.fn(),
  getChatProjectGrant: jest.fn(),
  updateChatProject: jest.fn(),
  deleteChatProject: jest.fn(),
  assignConversationToProject: jest.fn(),
  addChatProjectFile: jest.fn(),
  removeChatProjectFile: jest.fn(),
  releaseLostChats: jest.fn(),
  listSharedChatProjects: jest.fn(),
  countChatProjectShares: jest.fn(),
  getUserNames: jest.fn(),
  getProjectFiles: jest.fn(),
  getAvailableProjectFiles: jest.fn(),
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({ hasCapability: jest.fn() }));
jest.mock('~/server/services/Files/strategies', () => ({ getStrategyFunctions: jest.fn() }));
jest.mock('~/server/middleware', () => ({
  checkBan: mockCheckBan,
  requireJwtAuth: mockRequireJwtAuth,
  configMiddleware: mockConfigMiddleware,
}));

jest.mock('~/cache/accountBan', () => async () => false);
jest.mock('~/server/middleware/limiters', () => ({
  createForkLimiters: () => ({ forkIpLimiter: mockLimiter, forkUserLimiter: mockLimiter }),
  createShareLimiters: () => ({ shareIpLimiter: mockLimiter, shareUserLimiter: mockLimiter }),
}));
jest.mock('~/server/utils/import/fork', () => ({ forkSharedConversation: jest.fn() }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

const mockRequireJwtAuth = jest.fn(require('~/server/middleware/requireJwtAuth'));
const projectsRouter = require('../projects');

const app = express();
app.use(express.json());
app.use('/api/projects', projectsRouter);
const member = request.agent(app).set('Authorization', 'Bearer token');
process.env.JWT_REFRESH_SECRET = 'project-test-secret';
const cookie = 'refreshToken=' + jwt.sign({ id: 'cookie-user' }, process.env.JWT_REFRESH_SECRET);

const routeCases = [
  { name: 'list projects', method: 'get', path: '/api/projects', resolvesConfig: true },
  { name: 'create projects', method: 'post', path: '/api/projects', resolvesConfig: true },
  {
    name: 'assign conversations',
    method: 'put',
    path: '/api/projects/conversations/conversation-id',
    resolvesConfig: false,
  },
  {
    name: 'read how a chat is shared',
    method: 'get',
    path: '/api/projects/conversations/conversation-id/share',
    resolvesConfig: true,
  },
  {
    name: 'list shared chats',
    method: 'get',
    path: '/api/projects/project-id/chats',
    resolvesConfig: false,
  },
  {
    name: 'share a chat',
    method: 'put',
    path: '/api/projects/project-id/chats',
    resolvesConfig: true,
  },
  {
    name: 'open a shared chat',
    method: 'get',
    path: '/api/projects/project-id/chats/chat-id',
    resolvesConfig: true,
  },
  {
    name: 'stop sharing a chat',
    method: 'delete',
    path: '/api/projects/project-id/chats/chat-id',
    resolvesConfig: false,
  },
  {
    name: 'continue a shared chat',
    method: 'post',
    path: '/api/projects/project-id/chats/chat-id/continue',
    resolvesConfig: true,
  },
  {
    name: 'list available project files',
    method: 'get',
    path: '/api/projects/project-id/files/available',
    resolvesConfig: false,
  },
  {
    name: 'list project files',
    method: 'get',
    path: '/api/projects/project-id/files',
    resolvesConfig: false,
  },
  {
    name: 'add project files',
    method: 'post',
    path: '/api/projects/project-id/files',
    resolvesConfig: true,
  },
  {
    name: 'open project files',
    method: 'get',
    path: '/api/projects/project-id/files/file-id',
    resolvesConfig: true,
  },
  {
    name: 'remove project files',
    method: 'delete',
    path: '/api/projects/project-id/files/file-id',
    resolvesConfig: false,
  },
  {
    name: 'count shared projects',
    method: 'get',
    path: '/api/projects/owned/shared',
    resolvesConfig: false,
  },
  {
    name: 'hand projects over',
    method: 'post',
    path: '/api/projects/project-id/owner',
    resolvesConfig: false,
  },
  {
    name: 'get projects',
    method: 'get',
    path: '/api/projects/project-id',
    resolvesConfig: false,
  },
  {
    name: 'update projects',
    method: 'patch',
    path: '/api/projects/project-id',
    resolvesConfig: true,
  },
  {
    name: 'delete projects',
    method: 'delete',
    path: '/api/projects/project-id',
    resolvesConfig: true,
  },
];

describe('Projects route middleware', () => {
  beforeEach(() => {
    mockGetRoleByName.mockClear();
    mockRequireJwtAuth.mockClear();
    mockConfigMiddleware.mockClear();
    mockHandler.mockClear();
  });

  it.each(routeCases)(
    '$name resolves config only when required',
    async ({ method, path, resolvesConfig }) => {
      const response = await member[method](path);

      expect(response.status).toBe(200);
      expect(mockRequireJwtAuth).toHaveBeenCalledTimes(1);
      expect(mockHandler).toHaveBeenCalledTimes(1);
      expect(mockHandler.mock.calls[0][0].config).toEqual(
        resolvesConfig ? resolvedConfig : undefined,
      );

      if (resolvesConfig) {
        expect(mockConfigMiddleware).toHaveBeenCalledTimes(1);
        expect(mockConfigMiddleware.mock.calls[0][0].user).toEqual({
          id: 'project-user',
          tenantId: 'tenant-a',
          role: 'USER',
        });
        expect(mockRequireJwtAuth.mock.invocationCallOrder[0]).toBeLessThan(
          mockConfigMiddleware.mock.invocationCallOrder[0],
        );
        expect(mockConfigMiddleware.mock.invocationCallOrder[0]).toBeLessThan(
          mockHandler.mock.invocationCallOrder[0],
        );
      } else {
        expect(mockConfigMiddleware).not.toHaveBeenCalled();
        expect(mockRequireJwtAuth.mock.invocationCallOrder[0]).toBeLessThan(
          mockHandler.mock.invocationCallOrder[0],
        );
      }
    },
  );
});

describe('Projects route permissions', () => {
  const projectsRole = (permissions) => ({ name: 'USER', permissions: { PROJECTS: permissions } });

  beforeEach(() => {
    mockHandler.mockClear();
    mockGetRoleByName.mockReset();
  });

  const counting = ({ name }) => name === 'count shared projects';

  it('counts the shared projects that go with an account, also without PROJECTS.USE', async () => {
    mockGetRoleByName.mockResolvedValue(projectsRole({ USE: false, CREATE: false }));
    const { method, path } = routeCases.find(counting);

    const response = await member[method](path);

    expect(response.status).toBe(200);
    expect(mockHandler).toHaveBeenCalledTimes(1);
  });

  it.each(routeCases.filter((route) => !counting(route)))(
    '$name answers 403 without PROJECTS.USE',
    async ({ method, path }) => {
      mockGetRoleByName.mockResolvedValue(projectsRole({ USE: false, CREATE: true }));

      const response = await member[method](path);

      expect(response.status).toBe(403);
      expect(mockHandler).not.toHaveBeenCalled();
      expect(mockGetRoleByName).toHaveBeenCalledWith('USER');
    },
  );

  it.each(routeCases)('$name refuses a banned account first', async ({ method, path }) => {
    mockCheckBan.mockImplementationOnce((_req, res) => res.status(403).json({ message: 'banned' }));

    const response = await member[method](path);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'banned' });
    expect(mockCheckBan.mock.lastCall[0].user.id).toBe('project-user');
    expect(mockGetRoleByName).not.toHaveBeenCalled();
    expect(mockHandler).not.toHaveBeenCalled();
  });

  it.each(routeCases)('$name without PROJECTS.CREATE', async ({ method, path, name }) => {
    mockGetRoleByName.mockResolvedValue(
      projectsRole({ USE: true, CREATE: false, SHARE_CHATS: true }),
    );

    const response = await member[method](path);

    const isCreate = name === 'create projects';
    expect(response.status).toBe(isCreate ? 403 : 200);
    expect(mockHandler).toHaveBeenCalledTimes(isCreate ? 0 : 1);
  });

  it.each([
    ['refuses sharing a chat', undefined, 403],
    ['refuses sharing a chat', false, 403],
    ['allows sharing a chat', true, 200],
  ])('%s when SHARE_CHATS is %s', async (_name, allowed, status) => {
    mockGetRoleByName.mockResolvedValue(projectsRole({ USE: true, SHARE_CHATS: allowed }));
    expect((await member.put('/api/projects/project-id/chats')).status).toBe(status);
    expect((await member.get('/api/projects/project-id/chats/chat-id')).status).toBe(200);
    expect((await member.delete('/api/projects/project-id/chats/chat-id')).status).toBe(200);
  });

  it.each([
    ['share a chat', 'put', ''],
    ['open a shared chat', 'get', '/chat-id'],
    ['continue a shared chat', 'post', '/chat-id/continue'],
  ])('limits how often one can %s', async (_name, method, rest) => {
    mockGetRoleByName.mockResolvedValue(projectsRole({ USE: true, SHARE_CHATS: true }));
    mockLimiter.mockImplementationOnce((_req, res) => res.status(429).json({ message: 'slow' }));
    const response = await member[method](`/api/projects/project-id/chats${rest}`);
    expect(response.status).toBe(429);
    expect(mockHandler).not.toHaveBeenCalled();
  });

  it('keeps projects for a role stored before the PROJECTS permission existed', async () => {
    mockGetRoleByName.mockResolvedValue({
      name: 'USER',
      permissions: { BOOKMARKS: { USE: true } },
    });

    const response = await member.post('/api/projects');

    expect(response.status).toBe(200);
    expect(mockHandler).toHaveBeenCalledTimes(1);
  });

  it('answers 500 without reaching the handler when the role read fails', async () => {
    mockGetRoleByName.mockRejectedValue(new Error('mongo down'));

    const response = await member.get('/api/projects');

    expect(response.status).toBe(500);
    expect(response.body.message).not.toContain('mongo');
    expect(mockHandler).not.toHaveBeenCalled();
  });
});

describe.each(['', '/download', '/preview'])('files of a shared chat%s', (rest) => {
  const path = `/api/projects/project-id/chats/chat-id/files/file-id${rest}`;
  const signedIn = (headers) => request(app).get(path).set(headers);

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRoleByName.mockResolvedValue({ name: 'USER', permissions: { PROJECTS: { USE: true } } });
  });

  it.each([
    ['a token', { authorization: 'Bearer token' }, 'project-user'],
    ['the cookie an image sends', { cookie }, 'cookie-user'],
  ])('open with %s', async (_name, headers, user) => {
    expect((await signedIn(headers)).status).toBe(200);
    expect(mockHandler.mock.calls[0][0].user.id).toBe(user);
    expect(mockHandler.mock.calls[0][0].config).toEqual(resolvedConfig);
  });

  it('refuse somebody signed out, banned or without projects', async () => {
    expect((await signedIn({})).status).toBe(401);
    mockCheckBan.mockImplementationOnce((_req, res) => res.status(403).end());
    expect((await signedIn({ cookie })).status).toBe(403);
    mockGetRoleByName.mockResolvedValue({
      name: 'USER',
      permissions: { PROJECTS: { USE: false } },
    });
    expect((await signedIn({ cookie })).status).toBe(403);
    expect(mockHandler).not.toHaveBeenCalled();
  });
});
