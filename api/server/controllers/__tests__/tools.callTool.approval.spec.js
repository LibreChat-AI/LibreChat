const mockInvoke = jest.fn();
const mockCreateToolCall = jest.fn(() => Promise.resolve());
const mockPrepareCodeOutputForInspection = jest.fn();
const mockProcessCodeOutput = jest.fn();

jest.mock('nanoid', () => ({
  nanoid: () => 'tool-call-id',
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    debug: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  checkAccess: jest.fn(async () => true),
  loadWebSearchAuth: jest.fn(),
}));

jest.mock('~/models', () => ({
  createToolCall: mockCreateToolCall,
  getRoleByName: jest.fn(),
  getToolCallsByConvo: jest.fn(),
  getMessage: jest.fn(async () => ({ messageId: 'message-id', conversationId: 'conversation-id' })),
}));

jest.mock('~/server/services/Files/process', () => ({
  processFileURL: jest.fn(),
  uploadImageBuffer: jest.fn(),
}));

jest.mock('~/server/services/Files/retention', () => ({
  getRetentionExpiry: jest.fn(async () => ({})),
}));

jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: mockProcessCodeOutput,
  runPreviewFinalize: jest.fn(),
  prepareCodeOutputForInspection: mockPrepareCodeOutputForInspection,
}));

jest.mock('~/server/services/Tools/credentials', () => ({
  loadAuthValues: jest.fn(),
}));

jest.mock('~/app/clients/tools/util', () => ({
  loadTools: jest.fn(async () => ({
    loadedTools: [{ invoke: mockInvoke }],
  })),
}));

jest.mock('~/server/controllers/PluginController', () => ({ getAvailableTools: jest.fn() }));
jest.mock('~/server/services/PermissionService', () => ({ checkPermission: jest.fn() }));
jest.mock('~/server/middleware/roles/capabilities', () => ({ hasCapability: jest.fn() }));
jest.mock('~/server/services/MCP', () => ({ resolveAllMcpConfigs: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getMCPServerTools: jest.fn() }));

let mockConfig;
jest.mock('~/server/middleware', () => ({
  toolCallLimiter: (_req, _res, next) => next(),
  strictConfigMiddleware: (req, _res, next) => {
    req.config = mockConfig;
    next();
  },
}));

const express = require('express');
const request = require('supertest');
const {
  setPluginHookSource,
  clearToolApprovalHooks,
  registerToolApprovalHook,
} = require('@librechat/api');

const app = express();
app.use(express.json(), (req, _res, next) => {
  /* What a tolerant read gives when the overrides of an admin cannot be read. */
  req.config = {};
  req.user = { id: 'user-id', role: 'USER', tenantId: 'tenant-id' };
  next();
});
app.use(require('~/server/routes/agents/tools'));

/** The person presses "Run code" beside a program in an answer. */
function press(toolApproval) {
  mockInvoke.mockResolvedValue({ content: 'done' });
  mockConfig = { endpoints: { agents: { toolApproval } }, fileStrategy: 'local', webSearch: {} };
  return request(app).post('/execute_code/call').send({
    lang: 'py',
    code: 'print(1)',
    messageId: 'message-id',
    partIndex: 0,
    blockIndex: 0,
  });
}

describe('the rules for tools and the button that runs code', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => {
    clearToolApprovalHooks();
    setPluginHookSource(undefined);
  });

  it.each([
    ['nobody has made rules', undefined],
    ['the rules are switched off', { enabled: false, deny: ['*'] }],
    ['a rule asks, which the press answers', { enabled: true, mode: 'default' }],
    ['a rule allows it', { enabled: true, mode: 'dontAsk', allow: ['execute_code', 'bash_tool'] }],
  ])('runs the code where %s', async (_what, rules) => {
    const response = await press(rules);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
  });

  it.each(['execute_code', 'bash_tool'])('refuses it where a rule denies %s', async (name) => {
    const response = await press({ enabled: true, mode: 'bypass', deny: [name] });
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
  });

  it.each([
    ['denies it', async () => ({ decision: 'deny' })],
    ['fails', () => Promise.reject(new Error('broken'))],
  ])('refuses it where a hook beside the policy %s', async (_what, hook) => {
    registerToolApprovalHook(() => hook);
    const response = await press({ enabled: true, mode: 'bypass' });
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
  });

  it('refuses it where the guard of a plugin denies it', async () => {
    setPluginHookSource({
      hasHooks: () => true,
      register: ({ registry }) => {
        registry.register('PreToolUse', { hooks: [async () => ({ decision: 'deny' })] });
        return 1;
      },
    });
    const response = await press();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
  });
});
