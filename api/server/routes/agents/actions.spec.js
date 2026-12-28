const dns = require('node:dns');
const express = require('express');
const request = require('supertest');
const { PermissionBits } = require('librechat-data-provider');

const mockEncryptMetadata = jest.fn();
const mockDecryptMetadata = jest.fn();
const mockDomainParser = jest.fn();
const mockGetResourcePermissionsMap = jest.fn().mockResolvedValue(new Map());

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  decryptActionMetadata: mockDecryptMetadata,
  generateCheckAccess: jest.fn(() => (_req, _res, next) => next()),
}));
jest.mock('~/server/services/ActionService', () => ({
  encryptMetadata: mockEncryptMetadata,
  domainParser: mockDomainParser,
}));
jest.mock('~/server/services/PermissionService', () => ({
  findAccessibleResources: jest.fn(),
  getResourcePermissionsMap: mockGetResourcePermissionsMap,
  grantPermission: jest.fn(),
}));
jest.mock('~/server/services/Agents/ownerContact', () => ({
  attachOwnerContacts: jest.fn(async (agents) => agents),
}));
jest.mock('~/models', () => ({
  getRoleByName: jest.fn(),
  getUserPrincipals: jest.fn().mockResolvedValue([]),
  hasCapabilityForPrincipals: jest.fn().mockResolvedValue(false),
  deleteTokens: jest.fn(),
  getListAgentsByAccess: jest.fn(),
  getActions: jest.fn(),
  getAgent: jest.fn(),
  // `instructionsPromptAccess` (below) reads this to tell an inaccessible-but-
  // existing link (redact) apart from one whose group has been deleted (show
  // as-is). The tests here exercise permission-only redaction, so the group
  // always exists.
  getPromptGroup: jest.fn().mockResolvedValue({
    _id: '507f1f77bcf86cd799439011',
    name: 'Fixture Group',
    author: 'owner-id',
    authorName: 'Owner',
  }),
  updateAgent: jest.fn(),
  updateAction: jest.fn(),
  deleteAction: jest.fn(),
}));
jest.mock('~/server/middleware', () => ({
  canAccessAgentResource: jest.fn(() => (_req, _res, next) => next()),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
}));

const router = require('./actions');
const db = require('~/models');

function createApp(actions) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.config = { filters: {}, actions };
    req.user = { id: 'user-id', role: 'USER' };
    next();
  });
  app.use(router);
  return app;
}

const groupId = '507f1f77bcf86cd799439011';

const linkedInstructionsPrompt = {
  source: 'native',
  groupId,
  selection: { type: 'production' },
};

describe('POST /actions/:agent_id instructionsPrompt presentation', () => {
  let lookup;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEncryptMetadata.mockImplementation(async (metadata) => metadata);
    mockDecryptMetadata.mockImplementation(async (metadata) => metadata);
    mockDomainParser.mockResolvedValue('encoded');
    mockGetResourcePermissionsMap.mockResolvedValue(new Map());
    db.getAgent.mockResolvedValue({
      id: 'agent-id',
      actions: [],
      tools: [],
      author: 'owner-id',
    });
    db.updateAction.mockResolvedValue({ metadata: { domain: 'example.test' } });
    lookup = jest.spyOn(dns.promises, 'lookup').mockImplementation(async (host) => {
      if (host.startsWith('unknown')) throw new Error(`getaddrinfo ENOTFOUND ${host}`);
      return [{ address: host.startsWith('private') ? '10.20.30.40' : '8.8.8.8', family: 4 }];
    });
  });

  afterEach(() => lookup.mockRestore());

  const postAction = (app, metadata = { domain: 'example.test' }) =>
    request(app)
      .post('/agent-id')
      .send({
        functions: [
          {
            type: 'function',
            function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } },
          },
        ],
        metadata,
      });

  it('checks the port in the effective OpenAPI destination before persisting an action', async () => {
    const response = await postAction(createApp({ allowedAddresses: ['127.0.0.1:80'] }), {
      domain: 'http://127.0.0.1',
      raw_spec: JSON.stringify({
        servers: [{ url: 'http://127.0.0.1:8080/api' }],
        paths: { '/test': { get: {} } },
      }),
    });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('actions.allowedAddresses in librechat.yaml');
    expect(db.updateAgent).not.toHaveBeenCalled();
  });

  it('gives a private host and an unknown one the same answer', async () => {
    const [hidden, unknown] = [
      await postAction(createApp(), { domain: 'https://private.example.test' }),
      await postAction(createApp(), { domain: 'https://unknown.example.test' }),
    ];
    expect(hidden.status).toBe(400);
    expect(hidden.body.message).not.toContain('10.20.30.40');
    expect(unknown.status).toBe(400);
    expect(unknown.body).toEqual(hidden.body);
    expect(hidden.body.code).toBe('ACTION_ADDRESS_NOT_ALLOWED');
    expect(db.updateAgent).not.toHaveBeenCalled();
  });

  it('redacts an updatedAgent.instructionsPrompt link the caller cannot VIEW', async () => {
    db.updateAgent.mockResolvedValue({
      id: 'agent-id',
      instructionsPrompt: linkedInstructionsPrompt,
    });

    const response = await postAction(createApp());

    expect(response.status).toBe(200);
    expect(response.body[0].instructionsPrompt).toEqual({ source: 'native', restricted: true });
  });

  it('keeps a visible updatedAgent.instructionsPrompt link intact', async () => {
    mockGetResourcePermissionsMap.mockResolvedValue(new Map([[groupId, PermissionBits.VIEW]]));
    db.updateAgent.mockResolvedValue({
      id: 'agent-id',
      instructionsPrompt: linkedInstructionsPrompt,
    });

    const response = await postAction(createApp());

    expect(response.status).toBe(200);
    expect(response.body[0].instructionsPrompt).toEqual(linkedInstructionsPrompt);
  });

  it('redacts an inaccessible link inside updatedAgent.versions[] as well', async () => {
    db.updateAgent.mockResolvedValue({
      id: 'agent-id',
      versions: [{ name: 'v1', instructionsPrompt: linkedInstructionsPrompt }],
    });

    const response = await postAction(createApp());

    expect(response.status).toBe(200);
    expect(response.body[0].versions).toEqual([
      {
        name: 'v1',
        instructionsPrompt: { source: 'native', restricted: true, matchesCurrent: false },
      },
    ]);
  });

  it('leaves the response unchanged when the updated agent carries no link', async () => {
    db.updateAgent.mockResolvedValue({ id: 'agent-id' });

    const response = await postAction(createApp());

    expect(response.status).toBe(200);
    expect(response.body[0]).not.toHaveProperty('instructionsPrompt');
    expect(mockGetResourcePermissionsMap).not.toHaveBeenCalled();
  });
});

describe('POST /actions/:agent_id consistency', () => {
  const functions = [{ type: 'function', function: { name: 'lookup' } }];
  const metadata = { domain: 'https://example.test' };
  let agent;
  let actions;
  let lookup;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEncryptMetadata.mockImplementation(async (value) => value);
    mockDecryptMetadata.mockImplementation(async (value) => value);
    mockDomainParser.mockResolvedValue('encoded');
    lookup = jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    agent = { id: 'agent-id', actions: [], tools: ['web_search'], author: 'owner-id' };
    actions = new Map();
    db.getAgent.mockImplementation(async () => ({ ...agent }));
    db.getActions.mockImplementation(async ({ actionId }) =>
      actions.has(actionId) ? [actions.get(actionId)] : [],
    );
    db.updateAgent.mockImplementation(async (_query, data) => Object.assign(agent, data));
    db.updateAction.mockImplementation(async ({ actionId }, data) => {
      actions.set(actionId, { ...actions.get(actionId), ...data });
      return actions.get(actionId);
    });
    db.deleteAction.mockImplementation(async ({ actionId }) => actions.delete(actionId));
  });

  afterEach(() => lookup.mockRestore());

  it.each([
    ['an empty body', {}],
    ['functions that are not an array', { functions: 'lookup', metadata }],
    ['no functions', { functions: [], metadata }],
    ['a function that is not an object', { functions: [null], metadata }],
    ['no metadata', { functions }],
    ['metadata that is not an object', { functions, metadata: 'https://example.test' }],
    ['a domain that is not a string', { functions, metadata: { domain: 1 } }],
  ])('answers 400 for %s', async (_label, body) => {
    const response = await request(createApp()).post('/agent-id').send(body);

    expect(response.status).toBe(400);
    expect(db.updateAgent).not.toHaveBeenCalled();
    expect(db.updateAction).not.toHaveBeenCalled();
  });

  it('leaves no new action behind when the agent update is refused', async () => {
    db.updateAgent.mockRejectedValue(Object.assign(new Error('changed'), { statusCode: 409 }));

    const response = await request(createApp()).post('/agent-id').send({ functions, metadata });

    expect(response.status).toBe(409);
    expect(actions.size).toBe(0);
  });

  it('gives the agent its previous tools and actions when the action write fails', async () => {
    agent.actions = ['encoded_action_abc'];
    agent.tools = ['web_search', 'old_action_encoded'];
    actions.set('abc', { action_id: 'abc', agent_id: 'agent-id', metadata });
    db.updateAction.mockRejectedValue(new Error('db down'));

    const response = await request(createApp())
      .post('/agent-id')
      .send({ functions, metadata, action_id: 'abc' });

    expect(response.status).toBe(500);
    expect(agent.tools).toEqual(['web_search', 'old_action_encoded']);
    expect(agent.actions).toEqual(['encoded_action_abc']);
    expect(db.deleteTokens).not.toHaveBeenCalled();
  });
});
