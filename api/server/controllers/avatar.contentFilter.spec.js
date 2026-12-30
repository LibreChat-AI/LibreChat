jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));
jest.mock('~/models', () => ({
  getAgent: jest.fn(),
  createAgent: jest.fn(),
  updateAgent: jest.fn(),
  deleteFileByFilter: jest.fn(),
  updateAssistantDoc: jest.fn(),
}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));
jest.mock('~/server/services/Files/images/avatar', () => ({
  resizeAvatar: jest.fn(),
}));
jest.mock('~/server/services/Files/process', () => ({
  filterFile: jest.fn(),
}));
jest.mock('~/server/services/PermissionService', () => ({
  findPubliclyAccessibleResources: jest.fn(),
  getResourcePermissionsMap: jest.fn(),
  findAccessibleResources: jest.fn(),
  hasPublicPermission: jest.fn(),
  grantPermission: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getCachedTools: jest.fn(),
}));
jest.mock('~/server/services/MCP', () => ({
  createMCPPermissionContext: jest.fn(),
  resolveConfigServers: jest.fn(),
  userCanUseMCPServers: jest.fn(),
}));
jest.mock('~/server/services/Agents/ownerContact', () => ({
  attachOwnerContacts: jest.fn(),
}));
jest.mock('~/config', () => ({
  getMCPServersRegistry: jest.fn(),
}));
jest.mock('~/cache', () => ({
  getLogStores: jest.fn(),
}));
jest.mock('~/server/services/ActionService', () => ({
  deleteAssistantActions: jest.fn(),
}));

const fs = require('fs').promises;
const { EventEmitter } = require('events');
const {
  agentUpload,
  contentFilterBlockResponse,
  contentFilterUninspectableResponse,
} = require('@librechat/api');
const db = require('~/models');
const { filterFile } = require('~/server/services/Files/process');
const { uploadAgentAvatar, updateWithAvatar, createWithAvatar } = require('./agents/v1');

describe('entity avatar filename content filtering', () => {
  let readFileSpy;
  let unlinkSpy;

  const filters = { files: { pii: { fields: ['name'] } } };
  const opaqueContentFilters = {
    files: {
      pii: {
        fields: ['content'],
        uninspectable: 'block',
      },
    },
  };
  const finding = {
    ruleId: 'reserved',
    label: 'protected value',
    source: 'file',
    field: 'name',
  };

  const createRequest = (params, requestFilters = filters) => ({
    config: { filters: requestFilters },
    file: {
      path: '/tmp/avatar.png',
      originalname: 'avatar.png',
      mimetype: 'image/png',
      size: 10,
    },
    user: { id: 'user-1', tenantId: 'tenant-1' },
    params,
    body: {},
  });

  const createResponse = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    readFileSpy = jest.spyOn(fs, 'readFile').mockResolvedValue(Buffer.from('image'));
    unlinkSpy = jest.spyOn(fs, 'unlink').mockResolvedValue();
  });

  afterEach(() => {
    readFileSpy.mockRestore();
    unlinkSpy.mockRestore();
  });

  it('invalidates the tenant-scoped list avatar cache after an accepted upload', async () => {
    const { getLogStores } = require('~/cache');
    const { getStrategyFunctions } = require('~/server/services/Files/strategies');
    const { resizeAvatar } = require('~/server/services/Files/images/avatar');
    const avatarCache = { delete: jest.fn().mockResolvedValue(undefined) };
    getLogStores.mockReturnValue(avatarCache);
    getStrategyFunctions.mockReturnValue({
      processAvatar: jest.fn().mockResolvedValue('new-avatar.jpg'),
    });
    resizeAvatar.mockResolvedValue(Buffer.from('resized'));
    db.getAgent.mockResolvedValue({ id: 'agent-1', avatar: null });
    db.updateAgent.mockResolvedValue({ id: 'agent-1', avatar: { filepath: 'new-avatar.jpg' } });

    const req = createRequest({ agent_id: 'agent-1' });
    req.config.fileStrategy = 's3';
    const res = createResponse();
    await uploadAgentAvatar(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(db.updateAgent).toHaveBeenCalled();
    expect(avatarCache.delete).toHaveBeenCalledWith('user-1:tenant-1:agents_avatar_refresh_v2');
  });

  const rule = { id: finding.ruleId, label: finding.label, regex: 'garden' };
  const names = { files: { pii: { fields: ['name'], customPatterns: [rule] } } };
  it.each([
    [names, contentFilterBlockResponse(finding)],
    [opaqueContentFilters, contentFilterUninspectableResponse('content')],
  ])('blocks agent avatar uploads for %j before database or storage work', async (policy, body) => {
    const { getStrategyFunctions } = require('~/server/services/Files/strategies');
    for (const handler of [uploadAgentAvatar, createWithAvatar, updateWithAvatar]) {
      const req = createRequest({ agent_id: 'agent-1', id: 'agent-1' }, policy);
      req.file.originalname = 'garden.png';
      req.body.agent = '{}';
      const res = Object.assign(new EventEmitter(), createResponse());
      unlinkSpy.mockClear();
      agentUpload((req, res, next) => next())(req, res, () => {});
      await handler(req, res);
      res.emit('close');
      expect(filterFile).toHaveBeenCalledWith({ req, file: req.file, image: true, isAvatar: true });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(body);
      expect(unlinkSpy).toHaveBeenCalledWith(req.file.path);
    }
    expect(db.createAgent).not.toHaveBeenCalled();
    expect(db.updateAgent).not.toHaveBeenCalled();
    expect(getStrategyFunctions).not.toHaveBeenCalled();
    expect(db.getAgent).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
  });
});
