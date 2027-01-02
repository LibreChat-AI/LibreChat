const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const { nanoid } = require('nanoid');
const { v4: uuidv4 } = require('uuid');
const {
  AgentSortCursorError,
  createModels,
  tenantStorage,
  SystemCapabilities,
} = require('@librechat/data-schemas');
const {
  Tools,
  SkillsScope,
  FileSources,
  Permissions,
  PermissionBits,
  PermissionTypes,
  PrincipalModel,
  PrincipalType,
  ResourceType,
  ErrorTypes,
  actionDelimiter,
  InstructionsPromptErrorCode,
} = require('librechat-data-provider');
const { MongoMemoryServer } = require('mongodb-memory-server');

// Only mock the dependencies that are not database-related
jest.mock('~/server/services/Config', () => ({
  getCachedTools: jest.fn().mockResolvedValue({
    web_search: true,
    execute_code: true,
    file_search: true,
  }),
  getAppConfig: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));

jest.mock('~/server/services/Files/images/avatar', () => ({
  resizeAvatar: jest.fn(),
}));

jest.mock('sharp', () =>
  jest.fn(() => ({
    metadata: jest.fn().mockResolvedValue({}),
    toFormat: jest.fn().mockReturnThis(),
    toBuffer: jest.fn().mockResolvedValue(Buffer.alloc(0)),
  })),
);

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  mergeDeploymentSkillIds: jest.fn((ids) => ids),
  refreshAgentS3AvatarUrl: jest.fn(),
}));

jest.mock('~/server/services/MCP', () => {
  const actual = jest.requireActual('~/server/services/MCP');
  return {
    ...actual,
    getAccessibleMCPServers: jest.fn(actual.getAccessibleMCPServers),
    userCanUseMCPServers: jest.fn(actual.userCanUseMCPServers),
  };
});

jest.mock('~/server/services/Files/process', () => ({
  filterFile: jest.fn(),
}));

jest.mock('~/server/services/PermissionService', () => ({
  findAccessibleResources: jest.fn().mockResolvedValue([]),
  findPubliclyAccessibleResources: jest.fn().mockResolvedValue([]),
  getResourcePermissionsMap: jest.fn().mockResolvedValue(new Map()),
  grantPermission: jest.fn(),
  hasPublicPermission: jest.fn().mockResolvedValue(false),
}));

jest.mock('~/models', () => {
  const mongoose = require('mongoose');
  const { createMethods } = require('@librechat/data-schemas');
  const methods = createMethods(mongoose, {
    removeAllPermissions: jest.fn().mockResolvedValue(undefined),
  });
  return {
    ...methods,
    getCategoriesWithCounts: jest.fn(),
    deleteFileByFilter: jest.fn(),
  };
});

// Mock cache for S3 avatar refresh tests
const mockCache = {
  get: jest.fn(),
  set: jest.fn(),
  delete: jest.fn(),
};
jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => mockCache),
}));

const {
  createAgent: createAgentHandler,
  createAgentForRequest,
  getAgent: getAgentHandler,
  getAgentExpanded,
  getAgentVersions: getAgentVersionsHandler,
  duplicateAgent: duplicateAgentHandler,
  revertAgentVersion: revertAgentVersionHandler,
  updateAgent: routeUpdateAgent,
  updateWithAvatar,
  updateAgentForRequest,
  getListAgents: getListAgentsHandler,
  uploadAgentAvatar: uploadAgentAvatarHandler,
} = require('./v1');

const {
  findAccessibleResources,
  findPubliclyAccessibleResources,
  getResourcePermissionsMap,
} = require('~/server/services/PermissionService');
const { getAppConfig } = require('~/server/services/Config');

const {
  CONTENT_TRAVERSAL_MAX_DEPTH,
  toUpdatableAgent,
  createAgentAccessMiddleware,
  createAgentManagementAuth,
  createAgentManagementCreateHandler,
  createAgentManagementDeleteHandler,
  createAgentManagementReadHandlers,
  createAgentManagementUpdateHandler,
  mergeDeploymentSkillIds,
  refreshAgentS3AvatarUrl,
} = require('@librechat/api');
const { grantPermission } = require('~/server/services/PermissionService');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { resizeAvatar } = require('~/server/services/Files/images/avatar');
const { promptService } = require('~/server/services/Prompts');
const db = require('~/models');

/** The PATCH route authorizes and loads the agent before the handler runs, with the same
 *  version-count loader as `routes/agents/v1.js`. These tests cover the handler, so the
 *  authorization grants every agent and passes a missing one through. */
const authorizeUpdate = createAgentAccessMiddleware(
  { requiredPermission: PermissionBits.EDIT, includeVersionCount: true },
  {
    getAgentWithVersionCount: (agentId) =>
      db.getAgentWithVersionCount({ id: agentId }).then(toUpdatableAgent),
    hasCapability: async () => true,
    checkPermission: async () => true,
  },
);
const updateAgentHandler = (req, res) =>
  authorizeUpdate(req, res, () => routeUpdateAgent(req, res));

/**
 * @type {import('mongoose').Model<import('@librechat/data-schemas').IAgent>}
 */
let Agent;
let AclEntry;
let User;

const OWNER_PERMISSION_BITS =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

const createOwner = (overrides = {}) =>
  User.create({
    name: 'Agent Owner',
    email: `owner-${nanoid(8)}@example.com`,
    provider: 'local',
    emailVerified: true,
    ...overrides,
  });

const createOverflowingActionValue = () => {
  const root = { visible: 'safe visible value' };
  let current = root;
  for (let depth = 0; depth < CONTENT_TRAVERSAL_MAX_DEPTH; depth++) {
    current.nested = {};
    current = current.nested;
  }
  current.nested = { hidden: 'BLOCK-HIDDEN' };
  return root;
};

const grantAgentOwner = ({ agent, owner, grantedAt = new Date() }) =>
  AclEntry.create({
    principalType: PrincipalType.USER,
    principalModel: PrincipalModel.USER,
    principalId: owner._id,
    resourceType: ResourceType.AGENT,
    resourceId: agent._id,
    permBits: OWNER_PERMISSION_BITS,
    grantedBy: owner._id,
    grantedAt,
  });

describe('Agent Controllers - Mass Assignment Protection', () => {
  let mongoServer;
  let mockReq;
  let mockRes;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);
    createModels(mongoose);
    Agent = mongoose.models.Agent;
    AclEntry = mongoose.models.AclEntry;
    User = mongoose.models.User;
  }, 20000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    await Agent.deleteMany({});
    await AclEntry.deleteMany({});
    await User.deleteMany({});
    await mongoose.models.File.deleteMany({});

    // Reset all mocks
    jest.clearAllMocks();
    mergeDeploymentSkillIds.mockImplementation((ids) => ids);

    // Setup mock request and response objects
    mockReq = {
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        role: 'USER',
      },
      body: {},
      params: {},
      query: {},
      app: {
        locals: {
          fileStrategy: 'local',
        },
      },
    };

    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
  });

  describe('tool_options HTTP validation', () => {
    test.each([
      ['key length', { ['q' + '_mcp_z'.repeat(4000)]: { approval_mode: 'ask' } }],
      [
        'entry count',
        Object.fromEntries(
          Array.from({ length: 1025 }, (_, i) => [`${i}`, { approval_mode: 'ask' }]),
        ),
      ],
      [
        'key bytes',
        Object.fromEntries(
          Array.from({ length: 129 }, (_, i) => [
            `${i}`.padEnd(256, 'é'),
            { approval_mode: 'ask' },
          ]),
        ),
      ],
    ])(
      'rejects excess %s over POST and PATCH without changing persisted data',
      async (_label, tool_options) => {
        const existing = await Agent.create({
          id: `agent_${uuidv4()}`,
          name: 'Unchanged',
          provider: 'openai',
          model: 'gpt-4',
          author: mockReq.user.id,
          tool_options: { web_search: { approval_mode: 'ask' } },
        });
        const before = await Agent.findById(existing._id).lean();
        const app = express();
        app.use(express.json({ limit: '3mb' }));
        app.use((req, _res, next) => {
          req.user = mockReq.user;
          req.config = {};
          next();
        });
        app.post('/api/agents', createAgentHandler);
        app.patch('/api/agents/:id', updateAgentHandler);

        for (const response of [
          await request(app).post('/api/agents').send({
            name: 'Rejected',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            tool_options,
          }),
          await request(app)
            .patch(`/api/agents/${existing.id}`)
            .send({ name: 'Rejected', tool_options }),
        ]) {
          expect(response.status).toBe(400);
          expect(response.body).toMatchObject({
            error: 'Invalid request data',
            details: [expect.objectContaining({ path: ['tool_options'] })],
          });
        }
        expect(await Agent.countDocuments()).toBe(1);
        expect(await Agent.findById(existing._id).lean()).toEqual(before);
      },
    );
  });

  describe('inference input boundary', () => {
    test.each(['modelKwargs', 'configuration', 'fallbacks', 'apiKey', 'callbacks'])(
      'rejects %s on creation without persisting or disclosing its value',
      async (key) => {
        mockReq.body = {
          name: 'Rejected settings',
          provider: 'openAI',
          model: 'gpt-4o-mini',
          model_parameters: { temperature: 0.2, [key]: { value: 'submitted-secret' } },
        };
        await createAgentHandler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(await Agent.countDocuments()).toBe(0);
        expect(JSON.stringify(mockRes.json.mock.calls)).not.toContain('submitted-secret');
      },
    );

    test('preserves configured Bedrock region and reasoning controls on creation', async () => {
      mockReq.config = { endpoints: { bedrock: { availableRegions: ['us-west-2'] } } };
      mockReq.body = {
        name: 'Bedrock inference',
        provider: 'bedrock',
        model: 'moonshot.kimi',
        model_parameters: { region: 'us-west-2', reasoning_effort: 'low' },
      };
      await createAgentHandler(mockReq, mockRes);
      expect(mockRes.status).toHaveBeenCalledWith(201);
      const stored = await Agent.findOne({ name: 'Bedrock inference' }).lean();
      expect(stored.model_parameters).toEqual({ region: 'us-west-2', reasoning_effort: 'low' });
    });

    test('rejects an unsafe partial update using the existing provider and retains stored settings', async () => {
      const existing = await Agent.create({
        id: 'agent_inference_boundary',
        name: 'Existing',
        author: mockReq.user.id,
        provider: 'openAI',
        model: 'gpt-4o-mini',
        model_parameters: { temperature: 0.2 },
      });
      mockReq.params.id = existing.id;
      mockReq.body = {
        model_parameters: { configuration: { baseURL: 'https://unchecked.invalid' } },
      };
      await updateAgentHandler(mockReq, mockRes);
      expect(mockRes.status).toHaveBeenCalledWith(400);
      const after = await Agent.findOne({ id: existing.id }).lean();
      expect(after.model_parameters).toEqual({ temperature: 0.2 });
    });
  });

  describe('agent machine allowlist authorization', () => {
    test.each(['create', 'update', 'duplicate', 'restore'])(
      '%s refuses machine references outside the principal-scoped configuration',
      async (ingress) => {
        const source = await Agent.create({
          id: `agent_${uuidv4()}`,
          name: 'Machine reference source',
          provider: 'openai',
          model: 'gpt-4',
          author: mockReq.user.id,
          stateful_code_sessions: false,
          code_environment_ids: ingress === 'duplicate' ? ['another-users-vm'] : [],
          versions: [
            {
              name: 'Earlier',
              provider: 'openai',
              model: 'gpt-4',
              code_environment_ids: ['another-users-vm'],
            },
          ],
        });
        mockReq.config = {
          endpoints: {
            agents: {
              statefulCodeSessions: {
                allowedEnvironments: ['user'],
                environments: [
                  {
                    id: 'own-vm',
                    name: 'Own VM',
                    type: 'attached',
                    baseURL: 'https://own.example.com/v1',
                  },
                ],
              },
            },
          },
        };
        mockReq.params.id = source.id;
        if (ingress === 'create') {
          mockReq.body = {
            name: 'New agent',
            provider: 'openai',
            model: 'gpt-4',
            code_environment_ids: ['another-users-vm'],
          };
          await createAgentHandler(mockReq, mockRes);
        } else if (ingress === 'update') {
          mockReq.body = { code_environment_ids: ['another-users-vm'] };
          await updateAgentHandler(mockReq, mockRes);
        } else if (ingress === 'duplicate') {
          await duplicateAgentHandler(mockReq, mockRes);
        } else {
          mockReq.body = { version_index: 0 };
          await revertAgentVersionHandler(mockReq, mockRes);
        }
        expect(mockRes.status).toHaveBeenCalledWith(403);
        expect(await Agent.countDocuments()).toBe(1);
        const persisted = await Agent.findOne({ id: source.id }).lean();
        expect(persisted.code_environment_ids).toEqual(source.code_environment_ids);
      },
    );
  });

  describe('createAgentHandler', () => {
    test('removes programmatic tool options when Code Interpreter capability is disabled', async () => {
      mockReq.body = {
        name: 'Invalid Programmatic Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [Tools.execute_code, 'search_mcp_example'],
        tool_options: {
          search_mcp_example: { allowed_callers: ['code_execution'] },
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({});
    });

    test('rejects a stateful environment excluded by deployment policy', async () => {
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { allowedEnvironments: ['user'] },
          },
        },
      };
      mockReq.body = {
        name: 'Disallowed Stateful Agent',
        provider: 'openai',
        model: 'gpt-4',
        stateful_code_sessions: true,
        stateful_code_environment: 'conversation',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(await Agent.countDocuments()).toBe(0);
    });

    test('rejects an unconfigured code environment id', async () => {
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'configured-vm',
                  name: 'Configured VM',
                  type: 'attached',
                  baseURL: 'https://code.example.com/v1',
                  default: true,
                },
              ],
            },
          },
        },
      };
      mockReq.body = {
        name: 'Invalid Environment Agent',
        provider: 'openai',
        model: 'gpt-4',
        stateful_code_sessions: true,
        code_environment_id: 'missing-vm',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(await Agent.countDocuments()).toBe(0);
    });

    test('rejects a pairing-only control plane as a code environment id', async () => {
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'personal-workers',
                  name: 'Personal workers',
                  type: 'attached',
                  baseURL: 'https://code.example.com/v1',
                  pairing: {
                    allowPrincipalWorkers: true,
                    tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
                  },
                },
              ],
            },
          },
        },
      };
      mockReq.body = {
        name: 'Invalid Control Plane Agent',
        provider: 'openai',
        model: 'gpt-4',
        stateful_code_sessions: true,
        code_environment_id: 'personal-workers',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(await Agent.countDocuments()).toBe(0);
    });

    test('rejects a workspace default without an explicit attached environment', async () => {
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'default-vm',
                  name: 'Default VM',
                  type: 'attached',
                  baseURL: 'https://code.example.com/v1',
                  default: true,
                },
              ],
            },
          },
        },
      };
      mockReq.body = {
        name: 'Unbound Workspace Agent',
        provider: 'openai',
        model: 'gpt-4',
        code_workspace_id: 'project-a',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Code workspace defaults require an explicit attached code environment',
      });
      expect(await Agent.countDocuments()).toBe(0);
    });

    test('rejects a workspace default for a managed environment', async () => {
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'managed-runtime',
                  name: 'Managed Runtime',
                  type: 'managed',
                  baseURL: 'https://code.example.com/v1',
                },
              ],
            },
          },
        },
      };
      mockReq.body = {
        name: 'Managed Workspace Agent',
        provider: 'openai',
        model: 'gpt-4',
        code_environment_id: 'managed-runtime',
        code_workspace_id: 'project-a',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Code workspace defaults require an explicit attached code environment',
      });
      expect(await Agent.countDocuments()).toBe(0);
    });

    test('should block configured agent instruction content before persistence', async () => {
      mockReq.config = {
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: ['sk_prefix'],
            },
          },
        },
      };
      mockReq.body = {
        name: 'Filtered Agent',
        provider: 'openai',
        model: 'gpt-4',
        instructions: 'Use sk-private-token for requests',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'agent_instruction',
          field: 'instructions',
        }),
      );
      await expect(Agent.countDocuments()).resolves.toBe(0);
    });

    test('should create agent with allowed fields only', async () => {
      const validData = {
        name: 'Test Agent',
        description: 'A test agent',
        instructions: 'Be helpful',
        provider: 'openai',
        model: 'gpt-4',
        tools: ['web_search'],
        model_parameters: { temperature: 0.7 },
        tool_resources: {
          file_search: { file_ids: ['file1', 'file2'] },
        },
      };

      mockReq.body = validData;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalled();

      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.name).toBe('Test Agent');
      expect(createdAgent.description).toBe('A test agent');
      expect(createdAgent.provider).toBe('openai');
      expect(createdAgent.model).toBe('gpt-4');
      expect(createdAgent.author.toString()).toBe(mockReq.user.id);
      expect(createdAgent.tools).toContain('web_search');

      // Verify in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id });
      expect(agentInDb).toBeDefined();
      expect(agentInDb.name).toBe('Test Agent');
      expect(agentInDb.author.toString()).toBe(mockReq.user.id);
    });

    test('management creation can be updated and read through the authenticated management API', async () => {
      const tenantId = `tenant-${nanoid(8)}`;
      const clientId = `client-${nanoid(8)}`;
      const principal = await tenantStorage.run({ tenantId }, () => createOwner());
      const userId = principal._id.toString();
      const getRoleByName = jest.fn().mockResolvedValue({
        permissions: {
          [PermissionTypes.AGENTS]: {
            [Permissions.USE]: true,
            [Permissions.CREATE]: true,
          },
        },
      });
      grantPermission.mockImplementation(
        async ({ principalType, principalId, resourceType, resourceId, grantedBy }) =>
          AclEntry.create({
            principalType,
            principalModel: PrincipalModel.USER,
            principalId,
            resourceType,
            resourceId,
            permBits: OWNER_PERMISSION_BITS,
            grantedBy,
            grantedAt: new Date(),
          }),
      );
      const auth = createAgentManagementAuth({
        findUser: db.findUser,
        isPrincipalActive: jest.fn().mockResolvedValue(true),
        getAppConfig: jest.fn().mockResolvedValue({
          endpoints: {
            agents: {
              managementApi: {
                auth: {
                  oidc: {
                    enabled: true,
                    audience: 'agent-management',
                    issuer: 'https://issuer.example.com/',
                  },
                  clients: [{ clientId, tenantId, userId }],
                },
              },
            },
          },
        }),
        verifyAccessToken: jest.fn().mockResolvedValue({
          azp: clientId,
          sub: `${clientId}@clients`,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      });
      const create = createAgentManagementCreateHandler({
        getRoleByName,
        createAgent: createAgentForRequest,
      });
      const checkAgentPermission = async ({
        userId: accessibleUserId,
        resourceType,
        resourceId,
        requiredPermission,
      }) =>
        (await AclEntry.exists({
          principalId: accessibleUserId,
          resourceType,
          resourceId,
          permBits: { $bitsAllSet: requiredPermission },
        })) != null;
      const hasCapability = jest.fn().mockResolvedValue(false);
      const reads = createAgentManagementReadHandlers({
        getRoleByName,
        getAgentWithVersionCount: db.getAgentWithVersionCount,
        getAgentManagementListByAccess: db.getAgentManagementListByAccess,
        findAccessibleResources: async ({ userId: accessibleUserId, resourceType }) =>
          AclEntry.distinct('resourceId', {
            principalId: accessibleUserId,
            resourceType,
            permBits: { $bitsAllSet: PermissionBits.EDIT },
          }),
        checkPermission: checkAgentPermission,
        hasCapability,
      });
      const update = createAgentManagementUpdateHandler({
        getRoleByName,
        getAgentWithVersionCount: (search) =>
          db.getAgentWithVersionCount(search).then(toUpdatableAgent),
        checkPermission: checkAgentPermission,
        hasCapability,
        updateAgent: updateAgentForRequest,
      });
      const remove = createAgentManagementDeleteHandler({
        getRoleByName,
        getAgentWithVersionCount: db.getAgentWithVersionCount,
        checkPermission: checkAgentPermission,
        hasCapability,
        deleteAgent: db.deleteAgent,
      });
      const app = express();
      app.use(express.json());
      app.use('/api/agents/v1/agents', auth);
      app.post('/api/agents/v1/agents', (req, res) => {
        req.config = {};
        return create(req, res);
      });
      app.get('/api/agents/v1/agents', reads.list);
      app.get('/api/agents/v1/agents/:id', reads.get);
      app.patch('/api/agents/v1/agents/:id', (req, res) => {
        req.config = {};
        return update(req, res);
      });
      app.delete('/api/agents/v1/agents/:id', remove);

      const createdResponse = await request(app)
        .post('/api/agents/v1/agents')
        .set('Authorization', 'Bearer valid-token')
        .send({
          name: 'Managed Agent',
          description: 'Description that remains unchanged',
          provider: 'openai',
          model: 'gpt-4',
          avatar: { filepath: 'avatars/managed.png', source: 'local' },
          conversation_starters: ['Help me get started'],
        });

      expect(createdResponse.status).toBe(201);
      expect(createdResponse.body).toEqual(
        expect.objectContaining({
          id: expect.stringMatching(/^agent_/),
          name: 'Managed Agent',
          provider: 'openai',
          model: 'gpt-4',
          version: 1,
        }),
      );
      expect(createdResponse.body).not.toHaveProperty('_id');
      expect(createdResponse.body).not.toHaveProperty('author');
      expect(createdResponse.body).not.toHaveProperty('tenantId');

      const [retrievedResponse, listedResponse] = await Promise.all([
        request(app)
          .get(`/api/agents/v1/agents/${createdResponse.body.id}`)
          .set('Authorization', 'Bearer valid-token'),
        request(app).get('/api/agents/v1/agents').set('Authorization', 'Bearer valid-token'),
      ]);

      expect(retrievedResponse.status).toBe(200);
      expect(retrievedResponse.body).toEqual(createdResponse.body);
      expect(listedResponse.status).toBe(200);
      expect(listedResponse.body.data).toEqual([createdResponse.body]);

      const otherTenantId = `tenant-${nanoid(8)}`;
      const currentTenantGraphId = `agent_${nanoid()}`;
      const otherTenantGraphId = `agent_${nanoid()}`;
      await tenantStorage.run({ tenantId }, async () => {
        await Agent.create({
          id: currentTenantGraphId,
          name: 'Current tenant graph',
          provider: 'openai',
          model: 'gpt-4',
          author: principal._id,
          edges: [{ from: '', to: createdResponse.body.id, edgeType: 'handoff' }],
        });
        await User.updateOne(
          { _id: principal._id },
          { $set: { favorites: [{ agentId: createdResponse.body.id }] } },
        );
      });
      const otherTenantPrincipal = await tenantStorage.run(
        { tenantId: otherTenantId },
        async () => {
          const owner = await createOwner();
          await Agent.create({
            id: createdResponse.body.id,
            name: 'Other tenant Agent',
            provider: 'openai',
            model: 'gpt-4',
            author: owner._id,
          });
          await Agent.create({
            id: otherTenantGraphId,
            name: 'Other tenant graph',
            provider: 'openai',
            model: 'gpt-4',
            author: owner._id,
            edges: [{ from: '', to: createdResponse.body.id, edgeType: 'handoff' }],
          });
          await User.updateOne(
            { _id: owner._id },
            { $set: { favorites: [{ agentId: createdResponse.body.id }] } },
          );
          return owner;
        },
      );

      const updatedResponse = await request(app)
        .patch(`/api/agents/v1/agents/${createdResponse.body.id}`)
        .set('Authorization', 'Bearer valid-token')
        .send({
          name: 'Updated Managed Agent',
          avatar: null,
          conversation_starters: [],
        });

      expect(updatedResponse.status).toBe(200);
      expect(updatedResponse.body).toEqual(
        expect.objectContaining({
          id: createdResponse.body.id,
          name: 'Updated Managed Agent',
          description: 'Description that remains unchanged',
          avatar: null,
          conversation_starters: [],
          version: 2,
        }),
      );
      expect(updatedResponse.body).not.toHaveProperty('_id');
      expect(updatedResponse.body).not.toHaveProperty('author');
      expect(updatedResponse.body).not.toHaveProperty('tenantId');

      const retrievedAfterUpdate = await request(app)
        .get(`/api/agents/v1/agents/${createdResponse.body.id}`)
        .set('Authorization', 'Bearer valid-token');
      expect(retrievedAfterUpdate.status).toBe(200);
      expect(retrievedAfterUpdate.body).toEqual(updatedResponse.body);

      const created = await Agent.collection.findOne({
        id: createdResponse.body.id,
        tenantId,
      });
      const otherTenantAgent = await Agent.collection.findOne({
        id: createdResponse.body.id,
        tenantId: otherTenantId,
      });
      expect(created.tenantId).toBe(tenantId);
      expect(created.author.toString()).toBe(userId);
      expect(created.name).toBe('Updated Managed Agent');
      expect(created.description).toBe('Description that remains unchanged');
      expect(created.avatar).toBeNull();
      expect(created.conversation_starters).toEqual([]);
      expect(created.versions).toHaveLength(2);
      expect(otherTenantAgent.name).toBe('Other tenant Agent');
      expect(grantPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.USER,
          principalId: userId,
          resourceType: ResourceType.AGENT,
        }),
      );

      const deletedResponse = await request(app)
        .delete(`/api/agents/v1/agents/${createdResponse.body.id}`)
        .set('Authorization', 'Bearer valid-token');
      expect(deletedResponse.status).toBe(200);
      expect(deletedResponse.body).toEqual({ id: createdResponse.body.id, deleted: true });

      const [retrievedAfterDelete, repeatedDelete] = await Promise.all([
        request(app)
          .get(`/api/agents/v1/agents/${createdResponse.body.id}`)
          .set('Authorization', 'Bearer valid-token'),
        request(app)
          .delete(`/api/agents/v1/agents/${createdResponse.body.id}`)
          .set('Authorization', 'Bearer valid-token'),
      ]);
      expect(retrievedAfterDelete.status).toBe(404);
      expect(repeatedDelete.status).toBe(404);
      await expect(Agent.exists({ id: createdResponse.body.id, tenantId })).resolves.toBeNull();
      await expect(
        Agent.exists({ id: createdResponse.body.id, tenantId: otherTenantId }),
      ).resolves.not.toBeNull();
      await expect(
        Agent.exists({
          id: currentTenantGraphId,
          tenantId,
          'edges.to': createdResponse.body.id,
        }),
      ).resolves.toBeNull();
      await expect(
        Agent.exists({
          id: otherTenantGraphId,
          tenantId: otherTenantId,
          'edges.to': createdResponse.body.id,
        }),
      ).resolves.not.toBeNull();
      await expect(
        User.exists({
          _id: principal._id,
          tenantId,
          'favorites.agentId': createdResponse.body.id,
        }),
      ).resolves.toBeNull();
      await expect(
        User.exists({
          _id: otherTenantPrincipal._id,
          tenantId: otherTenantId,
          'favorites.agentId': createdResponse.body.id,
        }),
      ).resolves.not.toBeNull();
    });

    test('management creation rejects caller-controlled ownership', async () => {
      const handler = createAgentManagementCreateHandler({
        getRoleByName: jest.fn().mockResolvedValue({
          permissions: {
            [PermissionTypes.AGENTS]: {
              [Permissions.USE]: true,
              [Permissions.CREATE]: true,
            },
          },
        }),
        createAgent: createAgentForRequest,
      });
      mockReq.user.tenantId = 'tenant-a';
      mockReq.body = {
        name: 'Managed Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: new mongoose.Types.ObjectId().toString(),
      };

      await handler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(await Agent.countDocuments()).toBe(0);
    });

    test('should reject creation with unauthorized fields (mass assignment protection)', async () => {
      const maliciousData = {
        // Required fields
        provider: 'openai',
        model: 'gpt-4',
        name: 'Malicious Agent',

        // Unauthorized fields that should be stripped
        author: new mongoose.Types.ObjectId().toString(), // Should not be able to set author
        authorName: 'Hacker', // Should be stripped
        versions: [], // Should be stripped
        _id: new mongoose.Types.ObjectId(), // Should be stripped
        id: 'custom_agent_id', // Should be overridden
        createdAt: new Date('2020-01-01'), // Should be stripped
        updatedAt: new Date('2020-01-01'), // Should be stripped
      };

      mockReq.body = maliciousData;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];

      // Verify unauthorized fields were not set
      expect(createdAgent.author.toString()).toBe(mockReq.user.id); // Should be the request user, not the malicious value
      expect(createdAgent.authorName).toBeUndefined();
      expect(createdAgent.versions).toHaveLength(1); // Should have exactly 1 version from creation
      expect(createdAgent.id).not.toBe('custom_agent_id'); // Should have generated ID
      expect(createdAgent.id).toMatch(/^agent_/); // Should have proper prefix

      // Verify timestamps are recent (not the malicious dates)
      const createdTime = new Date(createdAgent.createdAt).getTime();
      const now = Date.now();
      expect(now - createdTime).toBeLessThan(5000); // Created within last 5 seconds

      // Verify in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id });
      expect(agentInDb.author.toString()).toBe(mockReq.user.id);
      expect(agentInDb.authorName).toBeUndefined();
    });

    test('should validate required fields', async () => {
      const invalidData = {
        name: 'Missing Required Fields',
        // Missing provider and model
      };

      mockReq.body = invalidData;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid request data',
          details: expect.any(Array),
        }),
      );

      // Verify nothing was created in database
      const count = await Agent.countDocuments();
      expect(count).toBe(0);
    });

    test('should handle tool_resources validation', async () => {
      const dataWithInvalidToolResources = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Tool Resources',
        tool_resources: {
          // Valid resources
          file_search: {
            file_ids: ['file1', 'file2'],
            vector_store_ids: ['vs1'],
          },
          execute_code: {
            file_ids: ['file3'],
          },
          // Invalid resource (should be stripped by schema)
          invalid_resource: {
            file_ids: ['file4'],
          },
        },
      };

      mockReq.body = dataWithInvalidToolResources;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.tool_resources).toBeDefined();
      expect(createdAgent.tool_resources.file_search).toBeDefined();
      expect(createdAgent.tool_resources.execute_code).toBeDefined();
      expect(createdAgent.tool_resources.invalid_resource).toBeUndefined(); // Should be stripped

      // Verify in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id });
      expect(agentInDb.tool_resources.invalid_resource).toBeUndefined();
    });

    test('should strip runtime file records before persisting an agent', async () => {
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with forged runtime file',
        tool_resources: {
          execute_code: {
            files: [
              {
                file_id: 'forged-file',
                filepath: '/etc/passwd',
                source: FileSources.local,
              },
            ],
          },
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.tool_resources?.execute_code?.files).toBeUndefined();

      const agentInDb = await Agent.findOne({ id: createdAgent.id }).lean();
      expect(agentInDb.tool_resources?.execute_code?.files).toBeUndefined();
      expect(agentInDb.versions[0].tool_resources?.execute_code?.files).toBeUndefined();
    });

    test('should strip file_ids not owned by the creator from tool_resources', async () => {
      const File = mongoose.models.File;

      const ownedFileId = `file_${uuidv4()}`;
      const otherFileId = `file_${uuidv4()}`;
      await File.create({
        file_id: ownedFileId,
        user: mockReq.user.id,
        filename: `${ownedFileId}.txt`,
        filepath: `/tmp/${ownedFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      await File.create({
        file_id: otherFileId,
        user: new mongoose.Types.ObjectId(),
        filename: `${otherFileId}.txt`,
        filepath: `/tmp/${otherFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });

      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Files',
        tool_resources: {
          file_search: { file_ids: [ownedFileId, otherFileId] },
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.tool_resources.file_search.file_ids).toEqual([ownedFileId]);
    });

    test('saves only the tools the creator may attach', async () => {
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Tools',
        tools: ['web_search', 'unregistered_tool', 'search_mcp_example'],
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.tools).toEqual(['web_search']);
      const saved = await Agent.findOne({ id: createdAgent.id }).lean();
      expect(saved.tools).toEqual(['web_search']);
    });

    test('hydrates owned file_ids before fail-close agent resource inspection', async () => {
      const File = mongoose.models.File;
      const ownedFileId = `file_${uuidv4()}`;
      await File.create({
        file_id: ownedFileId,
        user: mockReq.user.id,
        filename: `${ownedFileId}.txt`,
        filepath: `/tmp/${ownedFileId}`,
        text: 'safe extracted text',
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      mockReq.config = {
        filters: {
          files: {
            pii: {
              fields: ['extracted_text'],
              uninspectable: 'block',
            },
          },
        },
      };
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with inspected files',
        tool_resources: {
          file_search: { file_ids: [ownedFileId] },
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json.mock.calls[0][0].tool_resources.file_search.file_ids).toEqual([
        ownedFileId,
      ]);
    });

    test('blocks agent creation when hydrated resource text matches file policy', async () => {
      const File = mongoose.models.File;
      const ownedFileId = `file_${uuidv4()}`;
      await File.create({
        file_id: ownedFileId,
        user: mockReq.user.id,
        filename: `${ownedFileId}.txt`,
        filepath: `/tmp/${ownedFileId}`,
        text: 'PRIVATE-CANONICAL-CONTEXT',
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      mockReq.config = {
        filters: {
          files: {
            pii: {
              fields: ['extracted_text'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'private-canonical-context',
                  label: 'private canonical context',
                  regex: 'PRIVATE-CANONICAL-CONTEXT',
                },
              ],
              uninspectable: 'block',
            },
          },
        },
      };
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with blocked files',
        tool_resources: {
          file_search: { file_ids: [ownedFileId] },
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'file',
          field: 'extracted_text',
        }),
      );
      await expect(Agent.countDocuments()).resolves.toBe(0);
    });

    test('canonicalizes hydrated tool resource files before create persistence', async () => {
      const File = mongoose.models.File;
      const ownedFileId = `file_${uuidv4()}`;
      const otherFileId = `file_${uuidv4()}`;
      await File.create({
        file_id: ownedFileId,
        user: mockReq.user.id,
        filename: `${ownedFileId}.txt`,
        filepath: `/tmp/${ownedFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      await File.create({
        file_id: otherFileId,
        user: new mongoose.Types.ObjectId(),
        filename: `${otherFileId}.txt`,
        filepath: `/tmp/${otherFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Hydrated Files',
        tool_resources: {
          execute_code: {
            files: [
              { file_id: ownedFileId, filename: 'PRIVATE-SENTINEL' },
              { file_id: otherFileId, metadata: { codeEnvRef: { file_id: 'untrusted' } } },
            ],
          },
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.tool_resources.execute_code.file_ids).toEqual([ownedFileId]);
      expect(createdAgent.tool_resources.execute_code.files).toBeUndefined();
      expect(JSON.stringify(createdAgent)).not.toContain('PRIVATE-SENTINEL');
      expect(JSON.stringify(createdAgent)).not.toContain('untrusted');
    });

    test('should handle support_contact with empty strings', async () => {
      const dataWithEmptyContact = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Empty Contact',
        support_contact: {
          name: '',
          email: '',
        },
      };

      mockReq.body = dataWithEmptyContact;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.name).toBe('Agent with Empty Contact');
      expect(createdAgent.support_contact).toBeDefined();
      expect(createdAgent.support_contact.name).toBe('');
      expect(createdAgent.support_contact.email).toBe('');
    });

    test('should handle support_contact with valid email', async () => {
      const dataWithValidContact = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Valid Contact',
        support_contact: {
          name: 'Support Team',
          email: 'support@example.com',
        },
      };

      mockReq.body = dataWithValidContact;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.support_contact).toBeDefined();
      expect(createdAgent.support_contact.name).toBe('Support Team');
      expect(createdAgent.support_contact.email).toBe('support@example.com');
    });

    test('should reject support_contact with invalid email', async () => {
      const dataWithInvalidEmail = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Invalid Email',
        support_contact: {
          name: 'Support',
          email: 'not-an-email',
        },
      };

      mockReq.body = dataWithInvalidEmail;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid request data',
          details: expect.arrayContaining([
            expect.objectContaining({
              path: ['support_contact', 'email'],
            }),
          ]),
        }),
      );
    });

    test('should handle avatar validation', async () => {
      const dataWithAvatar = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Avatar',
        avatar: {
          filepath: 'https://example.com/avatar.png',
          source: 's3',
        },
      };

      mockReq.body = dataWithAvatar;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.avatar).toEqual({
        filepath: 'https://example.com/avatar.png',
        source: 's3',
      });
    });

    test('should remove empty strings from model_parameters (Issue Fix)', async () => {
      // This tests the fix for empty strings being sent to API instead of being omitted
      // When a user clears a numeric field (like max_tokens), it should be removed, not sent as ""
      const dataWithEmptyModelParams = {
        provider: 'azureOpenAI',
        model: 'gpt-4',
        name: 'Agent with Empty Model Params',
        model_parameters: {
          temperature: 0.7, // Valid number - should be preserved
          max_tokens: '', // Empty string - should be removed
          maxContextTokens: '', // Empty string - should be removed
          topP: 0, // Zero value - should be preserved (not treated as empty)
          frequency_penalty: '', // Empty string - should be removed
        },
      };

      mockReq.body = dataWithEmptyModelParams;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.model_parameters).toBeDefined();
      // Valid numbers should be preserved
      expect(createdAgent.model_parameters.temperature).toBe(0.7);
      expect(createdAgent.model_parameters.top_p).toBe(0);
      // Empty strings should be removed
      expect(createdAgent.model_parameters.max_tokens).toBeUndefined();
      expect(createdAgent.model_parameters.maxContextTokens).toBeUndefined();
      expect(createdAgent.model_parameters.frequency_penalty).toBeUndefined();

      // Verify in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id });
      expect(agentInDb.model_parameters.temperature).toBe(0.7);
      expect(agentInDb.model_parameters.top_p).toBe(0);
      expect(agentInDb.model_parameters.max_tokens).toBeUndefined();
      expect(agentInDb.model_parameters.maxContextTokens).toBeUndefined();
    });

    test('should reject corrupt numeric model_parameters without persisting them', async () => {
      // Regression test for #12920: a stray placeholder string ("System") persisted
      // into max_tokens was forwarded to the provider, causing a 400
      const dataWithCorruptModelParams = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Corrupt Model Params',
        model_parameters: {
          max_tokens: 'System',
          maxContextTokens: '256000',
          fileTokenLimit: 256000,
          useResponsesApi: true,
        },
      };

      mockReq.body = dataWithCorruptModelParams;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(await Agent.countDocuments()).toBe(0);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Invalid request data' }),
      );
    });

    test('should handle invalid avatar format', async () => {
      const dataWithInvalidAvatar = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Agent with Invalid Avatar',
        avatar: 'just-a-string', // Invalid format
      };

      mockReq.body = dataWithInvalidAvatar;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid request data',
        }),
      );
    });
  });

  describe('getAgentHandler', () => {
    test('returns only safe VIEW fields when Express supplies a next callback', async () => {
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Azure Agent',
        description: 'Uses Responses API',
        instructions: 'Editor-only instructions',
        tools: ['file_search', 'execute_code', 'custom_tool'],
        tool_resources: { file_search: { file_ids: ['editor-only-file'] } },
        provider: 'azureOpenAI',
        model: 'gpt-5.5',
        author: mockReq.user.id,
        model_parameters: {
          useResponsesApi: true,
          web_search: true,
          thinking: false,
          reasoning_effort: 'low',
          thinkingLevel: 'private-value',
          maxContextTokens: 4096,
          temperature: 0.7,
          apiKey: 'secret-value',
        },
      });

      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes, jest.fn());

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.name).toBe('Azure Agent');
      expect(response).not.toHaveProperty('instructions');
      expect(response).not.toHaveProperty('tool_resources');
      expect(response.tools).toEqual(['file_search', 'execute_code']);
      expect(response.model_parameters).toEqual({
        useResponsesApi: true,
        web_search: true,
        thinking: false,
        reasoning_effort: 'low',
        maxContextTokens: 4096,
      });
      expect(response.model_parameters.temperature).toBeUndefined();
      expect(response.model_parameters.apiKey).toBeUndefined();
    });

    test('loads an agent stored without an author and leaves the author out', async () => {
      const id = `agent_${uuidv4()}`;
      /** The schema requires `author`, so a record without one only comes from outside it. */
      await Agent.collection.insertOne({
        id,
        name: 'No Author',
        provider: 'openai',
        model: 'gpt-4',
      });

      mockReq.params = { id };

      await getAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.id).toBe(id);
      expect(response.author).toBeUndefined();
    });

    test('should return owner_contact from the first ACL owner when support_contact is missing', async () => {
      const owner = await createOwner({
        name: 'Primary Owner',
        email: 'primary.owner@example.com',
      });
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Owner Contact Agent',
        description: 'Uses owner fallback',
        provider: 'openai',
        model: 'gpt-4',
        author: owner._id,
      });
      await grantAgentOwner({ agent, owner });

      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.owner_contact).toEqual({ name: 'Primary Owner' });
      expect(response.owner_contact).not.toHaveProperty('email');
    });

    test('should omit owner_contact when the owner name and username are the account email', async () => {
      const email = 'sso.owner@example.com';
      const owner = await createOwner({ name: email, username: email, email });
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'SSO Owner Agent',
        description: 'Owner has email-shaped name from SSO fallback',
        provider: 'openai',
        model: 'gpt-4',
        author: owner._id,
      });
      await grantAgentOwner({ agent, owner });

      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.owner_contact).toBeUndefined();
    });

    test('should not return owner_contact when support_contact is present', async () => {
      const owner = await createOwner({
        name: 'Primary Owner',
        email: 'primary.owner@example.com',
      });
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Support Contact Agent',
        description: 'Uses support contact',
        provider: 'openai',
        model: 'gpt-4',
        author: owner._id,
        support_contact: { name: 'Support Team', email: 'support@example.com' },
      });
      await grantAgentOwner({ agent, owner });

      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.support_contact).toEqual({
        name: 'Support Team',
        email: 'support@example.com',
      });
      expect(response.owner_contact).toBeUndefined();
    });

    test('should include conversation_starters in the basic VIEW response', async () => {
      const starters = ['Summarize this page', 'What can you do?'];
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Starter Agent',
        description: 'Exposes conversation starters',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        conversation_starters: starters,
      });

      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.conversation_starters).toEqual(starters);
    });

    test('should name only the MCP servers the person can use in the basic VIEW response', async () => {
      const MCP = require('~/server/services/MCP');
      MCP.userCanUseMCPServers.mockResolvedValueOnce(true);
      MCP.getAccessibleMCPServers.mockResolvedValueOnce({ linear: {}, other: {} });
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'MCP Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        mcpServerNames: ['linear', 'github'],
      });

      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.mcpServerNames).toEqual(['linear']);
    });
  });

  describe('getAgentVersionsHandler', () => {
    test('returns the version history and excludes it from the basic VIEW response', async () => {
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Versioned Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        versions: [
          { name: 'V1', provider: 'openai', model: 'gpt-4', updatedAt: new Date() },
          { name: 'V2', provider: 'openai', model: 'gpt-4', updatedAt: new Date() },
        ],
      });
      mockReq.params = { id: agent.id };

      await getAgentHandler(mockReq, mockRes);
      const basicResponse = mockRes.json.mock.calls[0][0];
      expect(basicResponse.versions).toBeUndefined();
      expect(basicResponse.version).toBe(2);

      mockRes.json.mockClear();
      await getAgentVersionsHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const versions = mockRes.json.mock.calls[0][0];
      expect(Array.isArray(versions)).toBe(true);
      expect(versions).toHaveLength(2);
      expect(versions.map((v) => v.name)).toEqual(['V1', 'V2']);
    });

    test('returns 404 when the agent does not exist', async () => {
      mockReq.params = { id: `agent_${uuidv4()}` };

      await getAgentVersionsHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    test('sends a generic 500 without the thrown message', async () => {
      mockReq.params = { id: `agent_${uuidv4()}` };
      jest
        .spyOn(db, 'getAgentVersions')
        .mockRejectedValueOnce(new Error('mongodb://admin:secret@db.internal failed'));

      await getAgentVersionsHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Failed to get agent versions' });
    });
  });

  describe('updateAgentHandler', () => {
    let existingAgentId;
    let existingAgentAuthorId;

    beforeEach(async () => {
      // Create an existing agent for update tests
      existingAgentAuthorId = new mongoose.Types.ObjectId();
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Original Agent',
        provider: 'openai',
        model: 'gpt-3.5-turbo',
        author: existingAgentAuthorId,
        description: 'Original description',
        versions: [
          {
            name: 'Original Agent',
            provider: 'openai',
            model: 'gpt-3.5-turbo',
            description: 'Original description',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });
      existingAgentId = agent.id;
    });

    test('should update agent with allowed fields only', async () => {
      mockReq.user.id = existingAgentAuthorId.toString(); // Set as author
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        name: 'Updated Agent',
        description: 'Updated description',
        model: 'gpt-4',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.status).not.toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalled();

      const updatedAgent = mockRes.json.mock.calls[0][0];
      expect(updatedAgent.name).toBe('Updated Agent');
      expect(updatedAgent.description).toBe('Updated description');
      expect(updatedAgent.model).toBe('gpt-4');
      expect(updatedAgent.author).toBe(existingAgentAuthorId.toString());

      // Verify in database
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.name).toBe('Updated Agent');
    });

    test('removes newly added programmatic options when Code Interpreter capability is disabled', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        { tools: [Tools.execute_code, 'search_mcp_example'] },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        tool_options: {
          search_mcp_example: { allowed_callers: ['code_execution'] },
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({});
    });

    test('removes programmatic callers when Code Interpreter is disabled', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          tools: [Tools.execute_code, 'search_mcp_example'],
          tool_options: {
            search_mcp_example: {
              allowed_callers: ['code_execution'],
              defer_loading: true,
            },
          },
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = { tools: ['search_mcp_example'] };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({
        search_mcp_example: { defer_loading: true },
      });
    });

    test('allows unrelated edits to a legacy inconsistent agent', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          tools: ['search_mcp_example'],
          tool_options: {
            search_mcp_example: { allowed_callers: ['code_execution'] },
          },
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = { description: 'Still saveable' };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json.mock.calls[0][0].description).toBe('Still saveable');
    });

    test('allows detaching a programmatic tool from a legacy inconsistent agent', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          tools: ['search_mcp_example'],
          tool_options: {
            search_mcp_example: { allowed_callers: ['code_execution'] },
          },
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = { tools: [] };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json.mock.calls[0][0].tools).toEqual([]);
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({});
    });

    test('allows clearing programmatic options from a legacy inconsistent agent', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          tools: ['search_mcp_example'],
          tool_options: {
            search_mcp_example: { allowed_callers: ['code_execution'] },
          },
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = { tool_options: {} };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({});
    });

    test('removes all newly submitted programmatic options from a legacy agent', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          tools: ['search_mcp_example', 'lookup_mcp_example'],
          tool_options: {
            search_mcp_example: { allowed_callers: ['code_execution'] },
          },
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        tool_options: {
          search_mcp_example: { allowed_callers: ['code_execution'] },
          lookup_mcp_example: { allowed_callers: ['code_execution'] },
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({});
    });

    test('rejects selecting a stateful environment excluded by deployment policy', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { allowedEnvironments: ['user'] },
          },
        },
      };
      mockReq.body = {
        stateful_code_sessions: true,
        stateful_code_environment: 'conversation',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.stateful_code_sessions).not.toBe(true);
    });

    test('rejects updating an agent to an unconfigured code environment id', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [],
            },
          },
        },
      };
      mockReq.body = { code_environment_id: 'missing-vm' };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.code_environment_id).toBeUndefined();
    });

    test('allows a workspace-only update for an existing attached environment', async () => {
      await Agent.updateOne({ id: existingAgentId }, { code_environment_id: 'attached-vm' });
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'attached-vm',
                  name: 'Attached VM',
                  type: 'attached',
                  baseURL: 'https://bridge.example.com/v1',
                },
              ],
            },
          },
        },
      };
      mockReq.body = { code_workspace_id: 'project-a' };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.code_environment_id).toBe('attached-vm');
      expect(agentInDb.code_workspace_id).toBe('project-a');
    });

    test('validates and persists additional defaults on the selected attached machine', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        { code_environment_id: 'attached-vm', code_workspace_id: 'project-a' },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      const workspaces = { allowAdditionalWorkspaces: true };
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              environments: [
                {
                  id: 'attached-vm',
                  name: 'Attached VM',
                  type: 'attached',
                  baseURL: 'https://bridge.example.com/v1',
                  configSchema: { workspaces },
                },
              ],
            },
          },
        },
      };

      mockReq.body = { code_additional_workspace_ids: ['project-b'] };
      await updateAgentHandler(mockReq, mockRes);
      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect((await Agent.findOne({ id: existingAgentId })).code_additional_workspace_ids).toEqual([
        'project-b',
      ]);

      mockReq.body = { code_additional_workspace_ids: ['project-a'] };
      await updateAgentHandler(mockReq, mockRes);
      expect(mockRes.status).toHaveBeenLastCalledWith(400);

      workspaces.allowAdditionalWorkspaces = false;
      mockRes.status.mockClear();
      mockReq.body = { code_additional_workspace_ids: ['project-b'] };
      await updateAgentHandler(mockReq, mockRes);
      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ code_additional_workspace_ids: ['project-b'] }),
      );

      mockReq.body = { code_additional_workspace_ids: ['project-c'] };
      await updateAgentHandler(mockReq, mockRes);
      expect(mockRes.status).toHaveBeenLastCalledWith(400);
      expect((await Agent.findOne({ id: existingAgentId })).code_additional_workspace_ids).toEqual([
        'project-b',
      ]);

      mockReq.body = { code_additional_workspace_ids: [] };
      await updateAgentHandler(mockReq, mockRes);
      expect((await Agent.findOne({ id: existingAgentId })).code_additional_workspace_ids).toEqual(
        [],
      );
    });

    test('rejects a workspace-only update without an attached environment', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'default-vm',
                  name: 'Default VM',
                  type: 'attached',
                  baseURL: 'https://bridge.example.com/v1',
                  default: true,
                },
              ],
            },
          },
        },
      };
      mockReq.body = { code_workspace_id: 'project-a' };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.code_workspace_id).toBeUndefined();
    });

    test('allows disabling stateful sessions after the configured environment is removed', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          stateful_code_sessions: true,
          code_environment_id: 'removed-vm',
          code_workspace_id: 'project-a',
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [],
            },
          },
        },
      };
      mockReq.body = {
        stateful_code_sessions: false,
        code_environment_id: 'removed-vm',
        code_workspace_id: 'project-a',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.stateful_code_sessions).toBe(false);
      expect(agentInDb.code_environment_id).toBe('removed-vm');
      expect(agentInDb.code_workspace_id).toBe('project-a');
    });

    test('restores the deployment-default code environment', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          stateful_code_sessions: true,
          code_environment_id: 'attached-vm',
          code_workspace_id: 'project-a',
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'attached-vm',
                  name: 'Attached VM',
                  type: 'attached',
                  baseURL: 'https://bridge.example.com/v1',
                  default: true,
                },
              ],
            },
          },
        },
      };
      mockReq.body = { code_environment_id: null };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.code_environment_id).toBeUndefined();
      expect(agentInDb.code_workspace_id).toBe('');
    });

    test('clears a configured Git identity', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        { git_identity: { name: 'Coding Agent', email: 'agent@example.com' } },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = { git_identity: null };

      await updateAgentHandler(mockReq, mockRes);

      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.git_identity).toBeUndefined();
    });

    test('allows unrelated edits to an existing scope after policy is tightened', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        { stateful_code_sessions: true, stateful_code_environment: 'conversation' },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { allowedEnvironments: ['user'] },
          },
        },
      };
      mockReq.body = {
        name: 'Still editable',
        stateful_code_sessions: true,
        stateful_code_environment: 'conversation',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(403);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.name).toBe('Still editable');
      expect(agentInDb.stateful_code_environment).toBe('conversation');
    });

    test('rejects reactivating code execution with a retained disallowed scope', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          tools: [],
          stateful_code_sessions: true,
          stateful_code_environment: 'conversation',
        },
      );
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { allowedEnvironments: ['user'] },
          },
        },
      };
      mockReq.body = { tools: [Tools.execute_code] };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.tools).not.toContain(Tools.execute_code);
    });

    test('rejects graph topology that becomes invalid after self-placeholder rewrite', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.config = {
        endpoints: { agents: { capabilities: ['subagents'] } },
      };
      mockReq.body = {
        subagents: {
          enabled: true,
          allowSelf: false,
          graphs: [
            {
              type: 'collapsed_team',
              name: 'Collapsed team',
              description: 'Becomes invalid after placeholder replacement',
              agent_ids: ['', existingAgentId],
              edges: [{ from: '', to: existingAgentId, edgeType: 'direct' }],
              entry_agent_id: '',
              result_agent_id: existingAgentId,
            },
          ],
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Invalid request data' }),
      );
    });

    test('should reject corrupt numeric updates and preserve the existing agent', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        name: 'Healed Agent',
        model_parameters: {
          max_tokens: 'System',
          maxContextTokens: 256000,
          temperature: '0.7',
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.name).not.toBe('Healed Agent');
      expect(agentInDb.model_parameters?.maxContextTokens).not.toBe(256000);
    });

    test('should reject update with unauthorized fields (mass assignment protection)', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        name: 'Updated Name',

        // Unauthorized fields that should be stripped
        author: new mongoose.Types.ObjectId().toString(), // Should not be able to change author
        authorName: 'Hacker', // Should be stripped
        id: 'different_agent_id', // Should be stripped
        _id: new mongoose.Types.ObjectId(), // Should be stripped
        versions: [], // Should be stripped
        createdAt: new Date('2020-01-01'), // Should be stripped
        updatedAt: new Date('2020-01-01'), // Should be stripped
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();

      const updatedAgent = mockRes.json.mock.calls[0][0];

      // Verify unauthorized fields were not changed
      expect(updatedAgent.author).toBe(existingAgentAuthorId.toString()); // Should not have changed
      expect(updatedAgent.authorName).toBeUndefined();
      expect(updatedAgent.id).toBe(existingAgentId); // Should not have changed
      expect(updatedAgent.name).toBe('Updated Name'); // Only this should have changed

      // Verify in database
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.author.toString()).toBe(existingAgentAuthorId.toString());
      expect(agentInDb.id).toBe(existingAgentId);
    });

    test('should allow admin to update any agent', async () => {
      const adminUserId = new mongoose.Types.ObjectId().toString();
      mockReq.user.id = adminUserId;
      mockReq.user.role = 'ADMIN'; // Set as admin
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        name: 'Admin Update',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalled();

      const updatedAgent = mockRes.json.mock.calls[0][0];
      expect(updatedAgent.name).toBe('Admin Update');
    });

    test('should allow an editor to add their own file but not another user file', async () => {
      const File = mongoose.models.File;
      const adminUserId = new mongoose.Types.ObjectId().toString();
      const authorFileId = `file_${uuidv4()}`;
      const adminFileId = `file_${uuidv4()}`;

      await File.create({
        file_id: authorFileId,
        user: existingAgentAuthorId,
        filename: `${authorFileId}.txt`,
        filepath: `/tmp/${authorFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      await File.create({
        file_id: adminFileId,
        user: adminUserId,
        filename: `${adminFileId}.txt`,
        filepath: `/tmp/${adminFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });

      mockReq.user.id = adminUserId;
      mockReq.user.role = 'ADMIN';
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        tool_resources: {
          file_search: { file_ids: [authorFileId, adminFileId] },
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
      expect(agentInDb.tool_resources.file_search.file_ids).toEqual([adminFileId]);
    });

    test('should validate tool_resources in updates', async () => {
      // Back these ids with real File docs so the orphan-pruning added for
      // issue #12776 does not strip them — this test is about OCR conversion
      // and schema filtering, not file existence.
      const File = mongoose.models.File;
      for (const id of ['ocr1', 'ocr2', 'img1']) {
        await File.create({
          file_id: id,
          user: existingAgentAuthorId,
          filename: `${id}.txt`,
          filepath: `/tmp/${id}`,
          object: 'file',
          type: 'text/plain',
          bytes: 1,
          source: FileSources.local,
        });
      }

      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        tool_resources: {
          /** Legacy conversion from `ocr` to `context` */
          ocr: {
            file_ids: ['ocr1', 'ocr2'],
          },
          execute_code: {
            file_ids: ['img1'],
          },
          // Invalid tool resource
          invalid_tool: {
            file_ids: ['invalid'],
          },
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();

      const updatedAgent = mockRes.json.mock.calls[0][0];
      expect(updatedAgent.tool_resources).toBeDefined();
      expect(updatedAgent.tool_resources.ocr).toBeUndefined();
      expect(updatedAgent.tool_resources.context).toBeDefined();
      expect(updatedAgent.tool_resources.execute_code).toBeDefined();
      expect(updatedAgent.tool_resources.invalid_tool).toBeUndefined();
    });

    test('canonicalizes hydrated tool resource files before update persistence', async () => {
      const File = mongoose.models.File;
      const ownedFileId = `file_${uuidv4()}`;
      const otherFileId = `file_${uuidv4()}`;
      await File.create({
        file_id: ownedFileId,
        user: existingAgentAuthorId,
        filename: `${ownedFileId}.txt`,
        filepath: `/tmp/${ownedFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      await File.create({
        file_id: otherFileId,
        user: new mongoose.Types.ObjectId(),
        filename: `${otherFileId}.txt`,
        filepath: `/tmp/${otherFileId}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        tool_resources: {
          execute_code: {
            files: [
              { file_id: ownedFileId, filename: 'PRIVATE-SENTINEL' },
              { file_id: otherFileId, metadata: { codeEnvRef: { file_id: 'untrusted' } } },
            ],
          },
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
      expect(agentInDb.tool_resources.execute_code.file_ids).toEqual([ownedFileId]);
      expect(agentInDb.tool_resources.execute_code.files).toBeUndefined();
      expect(JSON.stringify(agentInDb)).not.toContain('PRIVATE-SENTINEL');
      expect(JSON.stringify(agentInDb)).not.toContain('untrusted');
    });

    test('should strip runtime file records before persisting an update', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        tool_resources: {
          execute_code: {
            files: [
              {
                file_id: 'forged-file',
                filepath: '/etc/passwd',
                source: FileSources.local,
              },
            ],
          },
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();
      const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
      expect(agentInDb.tool_resources.execute_code.files).toBeUndefined();
      const latestVersion = agentInDb.versions[agentInDb.versions.length - 1];
      expect(latestVersion.tool_resources.execute_code.files).toBeUndefined();
    });

    test('should remove empty strings from model_parameters during update (Issue Fix)', async () => {
      // First create an agent with valid model_parameters
      await Agent.updateOne(
        { id: existingAgentId },
        {
          model_parameters: {
            temperature: 0.5,
            max_tokens: 1000,
            maxContextTokens: 2000,
          },
        },
      );

      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      // Simulate user clearing the fields (sends empty strings)
      mockReq.body = {
        model_parameters: {
          temperature: 0.7, // Change to new value
          max_tokens: '', // Clear this field (should be removed, not sent as "")
          maxContextTokens: '', // Clear this field (should be removed, not sent as "")
        },
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();

      const updatedAgent = mockRes.json.mock.calls[0][0];
      expect(updatedAgent.model_parameters).toBeDefined();
      // Valid number should be updated
      expect(updatedAgent.model_parameters.temperature).toBe(0.7);
      // Empty strings should be removed, not sent as ""
      expect(updatedAgent.model_parameters.max_tokens).toBeUndefined();
      expect(updatedAgent.model_parameters.maxContextTokens).toBeUndefined();

      // Verify in database
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.model_parameters.temperature).toBe(0.7);
      expect(agentInDb.model_parameters.max_tokens).toBeUndefined();
      expect(agentInDb.model_parameters.maxContextTokens).toBeUndefined();
    });

    test('should return 404 for non-existent agent', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = `agent_${uuidv4()}`; // Non-existent ID
      mockReq.body = {
        name: 'Update Non-existent',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Not Found',
        message: 'agent not found',
        type: ErrorTypes.AGENT_NOT_FOUND,
      });
    });

    test('should include version field in update response', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        name: 'Updated with Version Check',
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();
      const updatedAgent = mockRes.json.mock.calls[0][0];

      // Verify version field is included and is a number
      expect(updatedAgent).toHaveProperty('version');
      expect(typeof updatedAgent.version).toBe('number');
      expect(updatedAgent.version).toBeGreaterThanOrEqual(1);

      // Verify in database
      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(updatedAgent.version).toBe(agentInDb.versions.length);
    });

    test('should allow resetting avatar when value is explicitly null', async () => {
      await Agent.updateOne(
        { id: existingAgentId },
        {
          avatar: {
            filepath: 'https://example.com/avatar.png',
            source: 's3',
          },
        },
      );

      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        avatar: null,
      };

      await updateAgentHandler(mockReq, mockRes);

      const updatedAgent = mockRes.json.mock.calls[0][0];
      expect(updatedAgent.avatar).toBeNull();

      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.avatar).toBeNull();
    });

    test('should ignore avatar field when value is undefined', async () => {
      const originalAvatar = {
        filepath: 'https://example.com/original.png',
        source: 's3',
      };
      await Agent.updateOne({ id: existingAgentId }, { avatar: originalAvatar });

      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        avatar: undefined,
      };

      await updateAgentHandler(mockReq, mockRes);

      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.avatar.filepath).toBe(originalAvatar.filepath);
      expect(agentInDb.avatar.source).toBe(originalAvatar.source);
    });

    test('should not bump version when no mutable fields change', async () => {
      const existingAgent = await Agent.findOne({ id: existingAgentId });
      const originalVersionCount = existingAgent.versions.length;

      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        avatar: undefined,
      };

      await updateAgentHandler(mockReq, mockRes);

      const agentInDb = await Agent.findOne({ id: existingAgentId });
      expect(agentInDb.versions.length).toBe(originalVersionCount);
    });

    test('should handle validation errors properly', async () => {
      mockReq.user.id = existingAgentAuthorId.toString();
      mockReq.params.id = existingAgentId;
      mockReq.body = {
        model_parameters: 'invalid-not-an-object', // Should be an object
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid request data',
          details: expect.any(Array),
        }),
      );
    });

    describe('orphan file_id pruning (issue #12776)', () => {
      const File = () => mongoose.models.File;

      const createFileDoc = async (file_id, userId) =>
        File().create({
          file_id,
          user: userId,
          filename: `${file_id}.txt`,
          filepath: `/tmp/${file_id}`,
          object: 'file',
          type: 'text/plain',
          bytes: 1,
          source: FileSources.local,
        });

      beforeEach(async () => {
        await File().deleteMany({});
      });

      test('strips orphan file_ids from incoming tool_resources before persisting', async () => {
        const keeper = `file_${uuidv4()}`;
        const orphan = `file_${uuidv4()}`;
        await createFileDoc(keeper, existingAgentAuthorId);

        mockReq.user.id = existingAgentAuthorId.toString();
        mockReq.params.id = existingAgentId;
        mockReq.body = {
          tool_resources: {
            file_search: { file_ids: [keeper, orphan] },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
        expect(agentInDb.tool_resources.file_search.file_ids).toEqual([keeper]);
      });

      test('leaves tool_resources alone when the update omits it', async () => {
        const orphan = `file_${uuidv4()}`;
        await Agent.updateOne(
          { id: existingAgentId },
          { $set: { tool_resources: { file_search: { file_ids: [orphan] } } } },
        );

        mockReq.user.id = existingAgentAuthorId.toString();
        mockReq.params.id = existingAgentId;
        mockReq.body = { name: 'Unrelated Rename' };

        await updateAgentHandler(mockReq, mockRes);

        const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
        expect(agentInDb.name).toBe('Unrelated Rename');
        // Save-time pruning is intentionally scoped to tool_resources updates.
        // The delete-time fix and migration script cover the untouched case.
        expect(agentInDb.tool_resources.file_search.file_ids).toEqual([orphan]);
      });

      test('fails the write and keeps existing file references when the file lookup fails', async () => {
        const db = require('~/models');
        const keeper = `file_${uuidv4()}`;
        await createFileDoc(keeper, existingAgentAuthorId);
        await Agent.updateOne(
          { id: existingAgentId },
          { $set: { tool_resources: { file_search: { file_ids: [keeper] } } } },
        );
        const before = await Agent.findOne({ id: existingAgentId }).lean();
        jest.spyOn(db, 'getFiles').mockRejectedValueOnce(new Error('transient DB error'));

        mockReq.user.id = existingAgentAuthorId.toString();
        mockReq.params.id = existingAgentId;
        mockReq.body = {
          name: 'Should Not Save',
          tool_resources: { file_search: { file_ids: [keeper] } },
        };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
        expect(agentInDb.name).toBe(before.name);
        expect(agentInDb.tool_resources.file_search.file_ids).toEqual([keeper]);

        mockRes.status.mockClear();
        mockRes.json.mockClear();
        jest.spyOn(db, 'getFiles').mockRejectedValueOnce(new Error('mongo replica secret detail'));
        mockReq.params = { id: existingAgentId };
        await duplicateAgentHandler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({ error: 'Failed to duplicate agent' });

        mockRes.status.mockClear();
        mockRes.json.mockClear();
        await Agent.updateOne(
          { id: existingAgentId },
          {
            $set: {
              versions: [
                {
                  name: before.name,
                  provider: before.provider,
                  model: before.model,
                  tools: [],
                  tool_resources: { file_search: { file_ids: [keeper] } },
                },
              ],
            },
          },
        );
        jest.spyOn(db, 'getFiles').mockRejectedValueOnce(new Error('mongo replica secret detail'));
        mockReq.params = { id: existingAgentId };
        mockReq.body = { version_index: 0 };
        await revertAgentVersionHandler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({ error: 'Failed to revert agent version' });
      });

      test('strips file_ids owned by another user from incoming tool_resources', async () => {
        const keeper = `file_${uuidv4()}`;
        const otherUsersFile = `file_${uuidv4()}`;
        await createFileDoc(keeper, existingAgentAuthorId);
        await createFileDoc(otherUsersFile, new mongoose.Types.ObjectId());

        mockReq.user.id = existingAgentAuthorId.toString();
        mockReq.params.id = existingAgentId;
        mockReq.body = {
          tool_resources: {
            file_search: { file_ids: [keeper, otherUsersFile] },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
        expect(agentInDb.tool_resources.file_search.file_ids).toEqual([keeper]);
      });

      test('preserves existing attached file_ids owned by another user', async () => {
        const authorFile = `file_${uuidv4()}`;
        const editorFile = `file_${uuidv4()}`;
        const editorId = new mongoose.Types.ObjectId();
        await createFileDoc(authorFile, existingAgentAuthorId);
        await createFileDoc(editorFile, editorId);
        await Agent.updateOne(
          { id: existingAgentId },
          { $set: { tool_resources: { file_search: { file_ids: [editorFile] } } } },
        );

        mockReq.user.id = existingAgentAuthorId.toString();
        mockReq.params.id = existingAgentId;
        mockReq.body = {
          tool_resources: {
            file_search: { file_ids: [authorFile, editorFile] },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        const agentInDb = await Agent.findOne({ id: existingAgentId }).lean();
        expect(agentInDb.tool_resources.file_search.file_ids).toEqual([authorFile, editorFile]);
      });
    });
  });

  describe('tool_resources ownership pruning in alternate write paths', () => {
    const createFileDoc = (file_id, userId) =>
      mongoose.models.File.create({
        file_id,
        user: userId,
        filename: `${file_id}.txt`,
        filepath: `/tmp/${file_id}`,
        object: 'file',
        type: 'text/plain',
        bytes: 1,
        source: FileSources.local,
      });
    const createActionSpec = (operationId) =>
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Filtered Action', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/lookup': {
            get: {
              operationId,
              description: 'Look up a record',
              responses: {
                200: { description: 'Success' },
              },
            },
          },
        },
      });

    test('duplicateAgentHandler should block cloned content before action or agent writes', async () => {
      const sourceAuthorId = new mongoose.Types.ObjectId();
      const cloneAuthorId = new mongoose.Types.ObjectId();
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Source Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: sourceAuthorId,
        instructions: 'Use sk-private-token for requests',
        actions: [`api.example.com${actionDelimiter}source-action`],
      });
      const db = require('~/models');
      jest.spyOn(db, 'getActions').mockResolvedValueOnce([
        {
          action_id: 'source-action',
          metadata: { domain: 'api.example.com' },
        },
      ]);
      const updateActionSpy = jest.spyOn(db, 'updateAction');
      const createAgentSpy = jest.spyOn(db, 'createAgent');

      mockReq.config = {
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: ['sk_prefix'],
            },
          },
        },
      };
      mockReq.user.id = cloneAuthorId.toString();
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const response = mockRes.json.mock.calls[0][0];
      expect(response).toEqual(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'agent_instruction',
          field: 'instructions',
        }),
      );
      expect(JSON.stringify(response)).not.toContain('sk-private-token');
      expect(updateActionSpy).not.toHaveBeenCalled();
      expect(createAgentSpy).not.toHaveBeenCalled();
      await expect(Agent.countDocuments()).resolves.toBe(1);
    });

    test('duplicateAgentHandler should block sanitized action metadata before any writes', async () => {
      const sourceAuthorId = new mongoose.Types.ObjectId();
      const cloneAuthorId = new mongoose.Types.ObjectId();
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Source Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: sourceAuthorId,
        actions: [`api.example.com${actionDelimiter}source-action`],
      });
      const db = require('~/models');
      jest.spyOn(db, 'getActions').mockResolvedValueOnce([
        {
          action_id: 'source-action',
          metadata: {
            domain: 'api.example.com',
            api_key: 'REMOVED-BEFORE-INSPECTION',
            auth: {
              authorization_url: 'https://auth.example.test/BLOCK-AUTH',
            },
          },
        },
      ]);
      const updateActionSpy = jest.spyOn(db, 'updateAction');
      const createAgentSpy = jest.spyOn(db, 'createAgent');

      mockReq.config = {
        filters: {
          actionMetadata: {
            pii: {
              fields: ['authorization_url'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
      };
      mockReq.user.id = cloneAuthorId.toString();
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const response = mockRes.json.mock.calls[0][0];
      expect(response).toEqual(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'action_metadata',
          field: 'authorization_url',
        }),
      );
      expect(JSON.stringify(response)).not.toContain('BLOCK-AUTH');
      expect(JSON.stringify(response)).not.toContain('REMOVED-BEFORE-INSPECTION');
      expect(updateActionSpy).not.toHaveBeenCalled();
      expect(createAgentSpy).not.toHaveBeenCalled();
      await expect(Agent.countDocuments()).resolves.toBe(1);
    });

    test('duplicateAgentHandler should fail closed on oversized protected action metadata', async () => {
      const sourceAuthorId = new mongoose.Types.ObjectId();
      const cloneAuthorId = new mongoose.Types.ObjectId();
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Source Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: sourceAuthorId,
        actions: [`api.example.com${actionDelimiter}source-action`],
      });
      const db = require('~/models');
      jest.spyOn(db, 'getActions').mockResolvedValueOnce([
        {
          action_id: 'source-action',
          metadata: {
            domain: 'api.example.com',
            raw_spec: createOverflowingActionValue(),
          },
        },
      ]);
      const updateActionSpy = jest.spyOn(db, 'updateAction');
      const createAgentSpy = jest.spyOn(db, 'createAgent');

      mockReq.config = {
        filters: {
          actionMetadata: {
            pii: {
              fields: ['raw_spec'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'protected-content',
                  label: 'protected content',
                  regex: 'BLOCK-NOT-PRESENT',
                },
              ],
            },
          },
        },
      };
      mockReq.user.id = cloneAuthorId.toString();
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'content_filter_uninspectable',
        }),
      );
      expect(updateActionSpy).not.toHaveBeenCalled();
      expect(createAgentSpy).not.toHaveBeenCalled();
      await expect(Agent.countDocuments()).resolves.toBe(1);
    });

    test('duplicateAgentHandler should inspect stored action function definitions before writes', async () => {
      const sourceAuthorId = new mongoose.Types.ObjectId();
      const cloneAuthorId = new mongoose.Types.ObjectId();
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Source Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: sourceAuthorId,
        actions: [`api.example.com${actionDelimiter}source-action`],
      });
      const db = require('~/models');
      jest.spyOn(db, 'getActions').mockResolvedValueOnce([
        {
          action_id: 'source-action',
          metadata: {
            domain: 'api.example.com',
            raw_spec: createActionSpec('BLOCK-TOOL'),
          },
        },
      ]);
      const updateActionSpy = jest.spyOn(db, 'updateAction');
      const createAgentSpy = jest.spyOn(db, 'createAgent');

      mockReq.config = {
        filters: {
          agentInstructions: {
            pii: {
              fields: ['name'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
      };
      mockReq.user.id = cloneAuthorId.toString();
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const response = mockRes.json.mock.calls[0][0];
      expect(response).toEqual(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'agent_instruction',
          field: 'name',
        }),
      );
      expect(JSON.stringify(response)).not.toContain('BLOCK-TOOL');
      expect(updateActionSpy).not.toHaveBeenCalled();
      expect(createAgentSpy).not.toHaveBeenCalled();
    });

    test('duplicateAgentHandler should prune file_ids not owned by the clone author', async () => {
      const sourceAuthorId = new mongoose.Types.ObjectId();
      const cloneAuthorId = new mongoose.Types.ObjectId();
      const sourceFileId = `file_${uuidv4()}`;
      const cloneAuthorFileId = `file_${uuidv4()}`;

      await createFileDoc(sourceFileId, sourceAuthorId);
      await createFileDoc(cloneAuthorFileId, cloneAuthorId);
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Source Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: sourceAuthorId,
        tool_resources: {
          context: {
            files: [
              { file_id: sourceFileId, filename: 'source.txt' },
              { file_id: cloneAuthorFileId, filename: 'clone.txt' },
            ],
          },
        },
      });

      mockReq.user.id = cloneAuthorId.toString();
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const { agent } = mockRes.json.mock.calls[0][0];
      expect(agent.author.toString()).toBe(cloneAuthorId.toString());
      expect(agent.tool_resources.context.file_ids).toEqual([cloneAuthorFileId]);
      expect(agent.tool_resources.context.files).toBeUndefined();
    });

    test('revertAgentVersionHandler should block selected content before persistence', async () => {
      const agentAuthorId = new mongoose.Types.ObjectId();
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: agentAuthorId,
        instructions: 'Current allowed instructions',
        versions: [
          {
            name: 'Historical Agent',
            provider: 'openai',
            model: 'gpt-4',
            instructions: 'Use sk-private-token for requests',
          },
        ],
      });
      const db = require('~/models');
      const updateAgentSpy = jest.spyOn(db, 'updateAgent');

      mockReq.config = {
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: ['sk_prefix'],
            },
          },
        },
      };
      mockReq.user.id = agentAuthorId.toString();
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const response = mockRes.json.mock.calls[0][0];
      expect(response).toEqual(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'agent_instruction',
          field: 'instructions',
        }),
      );
      expect(JSON.stringify(response)).not.toContain('sk-private-token');
      expect(updateAgentSpy).not.toHaveBeenCalled();
      const agentInDb = await Agent.findOne({ id: agent.id }).lean();
      expect(agentInDb.name).toBe('Current Agent');
      expect(agentInDb.instructions).toBe('Current allowed instructions');
    });

    test('revertAgentVersionHandler should block reactivated action metadata before persistence', async () => {
      const agentAuthorId = new mongoose.Types.ObjectId();
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: agentAuthorId,
        versions: [
          {
            name: 'Historical Agent',
            provider: 'openai',
            model: 'gpt-4',
            actions: [`api.example.com${actionDelimiter}source-action`],
          },
        ],
      });
      const db = require('~/models');
      jest.spyOn(db, 'getActions').mockResolvedValueOnce([
        {
          action_id: 'source-action',
          agent_id: agent.id,
          metadata: {
            domain: 'api.example.com',
            auth: {
              authorization_url: 'https://auth.example.test/BLOCK-AUTH',
            },
          },
        },
      ]);
      const updateAgentSpy = jest.spyOn(db, 'updateAgent');

      mockReq.config = {
        filters: {
          actionMetadata: {
            pii: {
              fields: ['authorization_url'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
      };
      mockReq.user.id = agentAuthorId.toString();
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const response = mockRes.json.mock.calls[0][0];
      expect(response).toEqual(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'action_metadata',
          field: 'authorization_url',
        }),
      );
      expect(JSON.stringify(response)).not.toContain('BLOCK-AUTH');
      expect(updateAgentSpy).not.toHaveBeenCalled();
      const agentInDb = await Agent.findOne({ id: agent.id }).lean();
      expect(agentInDb.name).toBe('Current Agent');
      expect(agentInDb.actions).toBeUndefined();
    });

    test('revertAgentVersionHandler should inspect reactivated action function definitions', async () => {
      const agentAuthorId = new mongoose.Types.ObjectId();
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: agentAuthorId,
        versions: [
          {
            name: 'Historical Agent',
            provider: 'openai',
            model: 'gpt-4',
            actions: [`api.example.com${actionDelimiter}source-action`],
          },
        ],
      });
      const db = require('~/models');
      jest.spyOn(db, 'getActions').mockResolvedValueOnce([
        {
          action_id: 'source-action',
          agent_id: agent.id,
          metadata: {
            domain: 'api.example.com',
            raw_spec: createActionSpec('BLOCK-TOOL'),
          },
        },
      ]);
      const updateAgentSpy = jest.spyOn(db, 'updateAgent');

      mockReq.config = {
        filters: {
          agentInstructions: {
            pii: {
              fields: ['name'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
      };
      mockReq.user.id = agentAuthorId.toString();
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      const response = mockRes.json.mock.calls[0][0];
      expect(response).toEqual(
        expect.objectContaining({
          error: 'content_filter_block',
          source: 'agent_instruction',
          field: 'name',
        }),
      );
      expect(JSON.stringify(response)).not.toContain('BLOCK-TOOL');
      expect(updateAgentSpy).not.toHaveBeenCalled();
      const agentInDb = await Agent.findOne({ id: agent.id }).lean();
      expect(agentInDb.name).toBe('Current Agent');
      expect(agentInDb.actions).toBeUndefined();
    });

    test('revertAgentVersionHandler should canonicalize and prune target-only file_ids', async () => {
      const agentAuthorId = new mongoose.Types.ObjectId();
      const otherUserId = new mongoose.Types.ObjectId();
      const ownedFileId = `file_${uuidv4()}`;
      const currentSharedFileId = `file_${uuidv4()}`;
      const targetOnlyFileId = `file_${uuidv4()}`;
      const orphanFileId = `file_${uuidv4()}`;

      await createFileDoc(ownedFileId, agentAuthorId);
      await createFileDoc(currentSharedFileId, otherUserId);
      await createFileDoc(targetOnlyFileId, otherUserId);
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: agentAuthorId,
        tool_resources: {
          file_search: { file_ids: [currentSharedFileId] },
        },
        versions: [
          {
            name: 'Historical Agent',
            provider: 'openai',
            model: 'gpt-4',
            tool_resources: {
              file_search: {
                files: [
                  { file_id: ownedFileId, filename: 'owned.txt' },
                  { file_id: currentSharedFileId, filename: 'already-attached.txt' },
                  { file_id: targetOnlyFileId, filename: 'target-only.txt' },
                  { file_id: orphanFileId, filename: 'missing.txt' },
                ],
              },
            },
          },
        ],
      });

      mockReq.user.id = agentAuthorId.toString();
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();
      const agentInDb = await Agent.findOne({ id: agent.id }).lean();
      expect(agentInDb.tool_resources.file_search.file_ids).toEqual([
        ownedFileId,
        currentSharedFileId,
      ]);
      expect(agentInDb.tool_resources.file_search.files).toBeUndefined();
    });

    test('duplicateAgentHandler removes programmatic options without Code Interpreter', async () => {
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Legacy Programmatic Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        tools: ['search_mcp_example'],
        tool_options: {
          search_mcp_example: { allowed_callers: ['code_execution'] },
        },
      });
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json.mock.calls[0][0].agent.tool_options).toEqual({});
    });

    test('duplicateAgentHandler preserves a disabled stale workspace binding', async () => {
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Disabled BYOM Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        stateful_code_sessions: false,
        code_environment_id: 'removed-vm',
        code_workspace_id: 'project-a',
      });
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { environments: [] },
          },
        },
      };
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json.mock.calls[0][0].agent).toEqual(
        expect.objectContaining({
          stateful_code_sessions: false,
          code_environment_id: 'removed-vm',
          code_workspace_id: 'project-a',
        }),
      );
    });

    describe('disabled additional workspace defaults', () => {
      let configuration;

      beforeEach(() => {
        mockReq.config = {
          endpoints: {
            agents: {
              statefulCodeSessions: {
                environments: [
                  {
                    id: 'attached-vm',
                    name: 'Attached VM',
                    type: 'attached',
                    baseURL: 'https://bridge.example.com/v1',
                    configSchema: { workspaces: { allowAdditionalWorkspaces: false } },
                  },
                ],
              },
            },
          },
        };
        configuration = {
          name: 'Agent with additional workspace defaults',
          provider: 'openai',
          model: 'gpt-4',
          code_environment_id: 'attached-vm',
          code_workspace_id: 'primary',
          code_additional_workspace_ids: ['additional'],
        };
      });

      test.each(['create', 'duplicate', 'revert'])(
        'rejects %s without persisting disabled additional workspace defaults',
        async (operation) => {
          let source;
          if (operation === 'create') {
            mockReq.body = configuration;
            await createAgentHandler(mockReq, mockRes);
          } else {
            source = await Agent.create({
              id: `agent_${uuidv4()}`,
              author: mockReq.user.id,
              ...(operation === 'duplicate'
                ? configuration
                : {
                    name: 'Current Agent',
                    provider: 'openai',
                    model: 'gpt-4',
                    versions: [configuration],
                  }),
            });
            mockReq.params.id = source.id;
            if (operation === 'duplicate') {
              await duplicateAgentHandler(mockReq, mockRes);
            } else {
              mockReq.body = { version_index: 0 };
              await revertAgentVersionHandler(mockReq, mockRes);
            }
          }

          expect(mockRes.status).toHaveBeenCalledWith(400);
          expect(mockRes.json).toHaveBeenCalledWith({
            error:
              'Additional workspace defaults require distinct workspaces on an enabled attached machine with an explicit default workspace',
          });
          expect(await Agent.countDocuments()).toBe(source ? 1 : 0);
          if (source) {
            expect(await Agent.findOne({ id: source.id }).lean()).toEqual(source.toObject());
          }
        },
      );
    });

    test('duplicateAgentHandler rejects an active stale workspace binding', async () => {
      const sourceAgent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Active BYOM Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        stateful_code_sessions: true,
        code_environment_id: 'removed-vm',
        code_workspace_id: 'project-a',
      });
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { environments: [] },
          },
        },
      };
      mockReq.params.id = sourceAgent.id;

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Code workspace defaults require an explicit attached code environment',
      });
    });

    test('revertAgentVersionHandler removes restored programmatic options without Code Interpreter', async () => {
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        versions: [
          {
            name: 'Legacy Programmatic Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: ['search_mcp_example'],
            tool_options: {
              search_mcp_example: { allowed_callers: ['code_execution'] },
            },
          },
        ],
      });
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();
      expect(mockRes.json.mock.calls[0][0].tool_options).toEqual({});
    });

    test('revertAgentVersionHandler restores a disabled stale workspace binding', async () => {
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        versions: [
          {
            name: 'Disabled Historical BYOM Agent',
            provider: 'openai',
            model: 'gpt-4',
            stateful_code_sessions: false,
            code_environment_id: 'removed-vm',
            code_workspace_id: 'project-a',
          },
        ],
      });
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { environments: [] },
          },
        },
      };
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      const persisted = await Agent.findOne({ id: agent.id }).lean();
      expect(persisted).toEqual(
        expect.objectContaining({
          stateful_code_sessions: false,
          code_environment_id: 'removed-vm',
          code_workspace_id: 'project-a',
        }),
      );
    });

    test('revertAgentVersionHandler rejects a stale binding when the restored version has active sessions', async () => {
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        stateful_code_sessions: true,
        versions: [
          {
            name: 'Historical BYOM Agent',
            provider: 'openai',
            model: 'gpt-4',
            stateful_code_sessions: true,
            code_environment_id: 'removed-vm',
            code_workspace_id: 'project-a',
          },
        ],
      });
      mockReq.config = {
        endpoints: {
          agents: {
            statefulCodeSessions: { environments: [] },
          },
        },
      };
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Code workspace defaults require an explicit attached code environment',
      });
    });

    test('revertAgentVersionHandler does not update unchanged tool options', async () => {
      const agent = await Agent.create({
        id: `agent_${uuidv4()}`,
        name: 'Current Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: mockReq.user.id,
        versions: [
          {
            name: 'Historical Agent',
            provider: 'openai',
            model: 'gpt-4',
            tool_options: {},
          },
        ],
      });
      const db = require('~/models');
      const updateAgentSpy = jest.spyOn(db, 'updateAgent');
      mockReq.params.id = agent.id;
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalled();
      expect(updateAgentSpy).not.toHaveBeenCalled();
    });

    test('revertAgentVersionHandler clears actions on v0 restore and restores them back for owner', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const agentId = `agent_${uuidv4()}`;
      const actionId = `act_${uuidv4()}`;
      const encodedDomain = Buffer.from('api.example.com').toString('base64').substring(0, 10);
      const actionRef = `${encodedDomain}${actionDelimiter}${actionId}`;
      const actionTool = `pingDemo${actionDelimiter}${encodedDomain}`;
      const Action = mongoose.models.Action;
      await Action.create({
        user: ownerId,
        action_id: actionId,
        agent_id: agentId,
        metadata: {
          domain: 'api.example.com',
          raw_spec: createActionSpec('pingDemo'),
          auth: { type: 'none' },
        },
      });
      const db = require('~/models');
      await db.createAgent({
        id: agentId,
        name: 'Action Restore Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        author: ownerId,
      });
      await db.updateAgent(
        { id: agentId },
        { actions: [actionRef], tools: [actionTool] },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );

      mockReq.user.id = ownerId.toString();
      mockReq.params.id = agentId;
      mockReq.body = { version_index: 0 };
      await revertAgentVersionHandler(mockReq, mockRes);

      const afterV0 = await Agent.findOne({ id: agentId }).lean();
      expect(afterV0.actions).toBeUndefined();
      expect(afterV0.tools).toEqual([]);

      mockRes.json.mockClear();
      mockReq.body = { version_index: 1 };
      await revertAgentVersionHandler(mockReq, mockRes);

      const afterV1 = await Agent.findOne({ id: agentId }).lean();
      expect(afterV1.actions).toEqual([actionRef]);
      expect(afterV1.tools).toEqual([actionTool]);
    });

    test('revertAgentVersionHandler prunes deleted actions and their tools on restore', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const agentId = `agent_${uuidv4()}`;
      const actionId = `act_${uuidv4()}`;
      const actionRef = `api---example---com${actionDelimiter}${actionId}`;
      const actionTool = `pingDemo${actionDelimiter}api---example---com`;
      const Action = mongoose.models.Action;
      await Action.create({
        user: ownerId,
        action_id: actionId,
        agent_id: agentId,
        metadata: {
          domain: 'api.example.com',
          raw_spec: createActionSpec('pingDemo'),
          auth: { type: 'none' },
        },
      });
      const db = require('~/models');
      await db.createAgent({
        id: agentId,
        name: 'Deleted Action Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        author: ownerId,
      });
      await db.updateAgent(
        { id: agentId },
        { actions: [actionRef], tools: [actionTool, 'web_search'] },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );
      await Action.deleteOne({ action_id: actionId, agent_id: agentId });
      await db.updateAgent(
        { id: agentId },
        { actions: [], tools: ['web_search'], instructions: 'after delete' },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );

      mockReq.user.id = ownerId.toString();
      mockReq.params.id = agentId;
      mockReq.body = { version_index: 1 };
      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.status).not.toHaveBeenCalledWith(500);
      const afterRestore = await Agent.findOne({ id: agentId }).lean();
      expect(afterRestore.actions).toEqual([]);
      expect(afterRestore.tools).toEqual(['web_search']);
    });

    test('revertAgentVersionHandler does not let a non-owner editor reattach a detached action', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const editorId = new mongoose.Types.ObjectId();
      const agentId = `agent_${uuidv4()}`;
      const actionId = `act_${uuidv4()}`;
      const actionRef = `api---example---com${actionDelimiter}${actionId}`;
      const actionTool = `pingDemo${actionDelimiter}api---example---com`;
      const Action = mongoose.models.Action;
      await Action.create({
        user: ownerId,
        action_id: actionId,
        agent_id: agentId,
        metadata: {
          domain: 'api.example.com',
          raw_spec: createActionSpec('pingDemo'),
          api_key: 'encrypted-owner-key',
          auth: { type: 'service_http' },
        },
      });
      const db = require('~/models');
      await db.createAgent({
        id: agentId,
        name: 'Shared Action Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        author: ownerId,
      });
      await db.updateAgent(
        { id: agentId },
        { actions: [actionRef], tools: [actionTool] },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );
      await db.revertAgentVersion({ id: agentId }, 0);

      mockReq.user.id = editorId.toString();
      mockReq.params.id = agentId;
      mockReq.body = { version_index: 1 };
      await revertAgentVersionHandler(mockReq, mockRes);

      const afterEditorRevert = await Agent.findOne({ id: agentId }).lean();
      expect(afterEditorRevert.actions).toEqual([]);
      expect(afterEditorRevert.tools).toEqual([]);
    });

    test('revertAgentVersionHandler lets a non-owner editor keep an already-attached action and rejects concurrent reverts with 409', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const editorId = new mongoose.Types.ObjectId();
      const agentId = `agent_${uuidv4()}`;
      const actionId = `act_${uuidv4()}`;
      const encodedDomain = Buffer.from('api.example.com').toString('base64').substring(0, 10);
      const actionRef = `${encodedDomain}${actionDelimiter}${actionId}`;
      const actionTool = `pingDemo${actionDelimiter}${encodedDomain}`;
      const Action = mongoose.models.Action;
      await Action.create({
        user: ownerId,
        action_id: actionId,
        agent_id: agentId,
        metadata: {
          domain: 'api.example.com',
          raw_spec: createActionSpec('pingDemo'),
          api_key: 'encrypted-owner-key',
          auth: { type: 'service_http' },
        },
      });
      const db = require('~/models');
      await db.createAgent({
        id: agentId,
        name: 'Attached Action Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        author: ownerId,
      });
      await db.updateAgent(
        { id: agentId },
        { actions: [actionRef], tools: [actionTool], instructions: 'v1' },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );
      await db.updateAgent(
        { id: agentId },
        { instructions: 'v2' },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );

      mockReq.user.id = editorId.toString();
      mockReq.params.id = agentId;
      mockReq.body = { version_index: 1 };
      await revertAgentVersionHandler(mockReq, mockRes);

      const afterEditorRevert = await Agent.findOne({ id: agentId }).lean();
      expect(afterEditorRevert.instructions).toBe('v1');
      expect(afterEditorRevert.actions).toEqual([actionRef]);
      expect(afterEditorRevert.tools).toEqual([actionTool]);

      // Two concurrent restores against the same revision: one succeeds, one gets 409
      const makeRes = () => ({
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      });
      const resA = makeRes();
      const resB = makeRes();
      const reqA = { ...mockReq, body: { version_index: 2 } };
      const reqB = { ...mockReq, body: { version_index: 0 } };
      /** Neither saves before both have read the same revision. */
      const { getAgent } = db;
      let read = 0;
      let bothRead;
      const gate = new Promise((resolve) => (bothRead = resolve));
      const reads = jest.spyOn(db, 'getAgent').mockImplementation(async (...args) => {
        const agent = await getAgent(...args);
        if (++read === 2) bothRead();
        await gate;
        return agent;
      });
      await Promise.all([
        revertAgentVersionHandler(reqA, resA),
        revertAgentVersionHandler(reqB, resB),
      ]);
      reads.mockRestore();
      const statuses = [
        resA.status.mock.calls[0]?.[0] ?? 200,
        resB.status.mock.calls[0]?.[0] ?? 200,
      ].sort();
      expect(statuses).toEqual([200, 409]);
    });

    test('duplicateAgentHandler does not clone an action detached by restoring v0', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const agentId = `agent_${uuidv4()}`;
      const actionId = `act_${uuidv4()}`;
      const actionRef = `api---example---com${actionDelimiter}${actionId}`;
      const actionTool = `pingDemo${actionDelimiter}api---example---com`;
      const Action = mongoose.models.Action;
      await Action.create({
        user: ownerId,
        action_id: actionId,
        agent_id: agentId,
        metadata: {
          domain: 'api.example.com',
          raw_spec: createActionSpec('pingDemo'),
          auth: { type: 'none' },
        },
      });
      const db = require('~/models');
      await db.createAgent({
        id: agentId,
        name: 'Detached Action Clone Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        author: ownerId,
      });
      await db.updateAgent(
        { id: agentId },
        { actions: [actionRef], tools: [actionTool] },
        { updatingUserId: ownerId.toString(), forceVersion: true },
      );
      await db.revertAgentVersion({ id: agentId }, 0);

      mockReq.user.id = ownerId.toString();
      mockReq.params.id = agentId;
      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const { agent: duplicated, actions: duplicatedActions } = mockRes.json.mock.calls[0][0];
      expect(duplicated.actions).toEqual([]);
      expect(duplicatedActions).toEqual([]);
    });
  });

  describe('Mass Assignment Attack Scenarios', () => {
    test('should prevent setting system fields during creation', async () => {
      const systemFields = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'System Fields Test',

        // System fields that should never be settable by users
        __v: 99,
        _id: new mongoose.Types.ObjectId(),
        versions: [
          {
            name: 'Fake Version',
            provider: 'fake',
            model: 'fake-model',
          },
        ],
      };

      mockReq.body = systemFields;

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];

      // Verify system fields were not affected
      expect(createdAgent.__v).not.toBe(99);
      expect(createdAgent.versions).toHaveLength(1); // Should only have the auto-created version
      expect(createdAgent.versions[0].name).toBe('System Fields Test'); // From actual creation
      expect(createdAgent.versions[0].provider).toBe('openai'); // From actual creation

      // Verify in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id });
      expect(agentInDb.__v).not.toBe(99);
    });

    test('should prevent author hijacking', async () => {
      const originalAuthorId = new mongoose.Types.ObjectId();
      const attackerId = new mongoose.Types.ObjectId();

      // Admin creates an agent
      mockReq.user.id = originalAuthorId.toString();
      mockReq.user.role = 'ADMIN';
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Admin Agent',
        author: attackerId.toString(), // Trying to set different author
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];

      // Author should be the actual user, not the attempted value
      expect(createdAgent.author.toString()).toBe(originalAuthorId.toString());
      expect(createdAgent.author.toString()).not.toBe(attackerId.toString());

      // Verify in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id });
      expect(agentInDb.author.toString()).toBe(originalAuthorId.toString());
    });

    test('should strip unknown fields to prevent future vulnerabilities', async () => {
      mockReq.body = {
        provider: 'openai',
        model: 'gpt-4',
        name: 'Future Proof Test',

        // Unknown fields that might be added in future
        superAdminAccess: true,
        bypassAllChecks: true,
        internalFlag: 'secret',
        futureFeature: 'exploit',
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);

      const createdAgent = mockRes.json.mock.calls[0][0];

      // Verify unknown fields were stripped
      expect(createdAgent.superAdminAccess).toBeUndefined();
      expect(createdAgent.bypassAllChecks).toBeUndefined();
      expect(createdAgent.internalFlag).toBeUndefined();
      expect(createdAgent.futureFeature).toBeUndefined();

      // Also check in database
      const agentInDb = await Agent.findOne({ id: createdAgent.id }).lean();
      expect(agentInDb.superAdminAccess).toBeUndefined();
      expect(agentInDb.bypassAllChecks).toBeUndefined();
      expect(agentInDb.internalFlag).toBeUndefined();
      expect(agentInDb.futureFeature).toBeUndefined();
    });
  });

  describe('getListAgentsHandler - Security Tests', () => {
    let userA, userB;
    let agentA1, agentA2, agentA3, agentB1;

    beforeEach(async () => {
      await Agent.deleteMany({});
      jest.clearAllMocks();

      // Create two test users
      userA = new mongoose.Types.ObjectId();
      userB = new mongoose.Types.ObjectId();

      // Create agents for User A
      agentA1 = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent A1',
        description: 'User A agent 1',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        versions: [
          {
            name: 'Agent A1',
            description: 'User A agent 1',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      agentA2 = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent A2',
        description: 'User A agent 2',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        versions: [
          {
            name: 'Agent A2',
            description: 'User A agent 2',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      agentA3 = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent A3',
        description: 'User A agent 3',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        category: 'productivity',
        versions: [
          {
            name: 'Agent A3',
            description: 'User A agent 3',
            provider: 'openai',
            model: 'gpt-4',
            category: 'productivity',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      // Create an agent for User B
      agentB1 = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent B1',
        description: 'User B agent 1',
        provider: 'openai',
        model: 'gpt-4',
        author: userB,
        versions: [
          {
            name: 'Agent B1',
            description: 'User B agent 1',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });
    });
    test('maps cursor contract failures to HTTP 409 without restarting the walk', async () => {
      const listSpy = jest
        .spyOn(db, 'getListAgentsByAccess')
        .mockRejectedValue(new AgentSortCursorError('ordering-mismatch'));

      await getListAgentsHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(409);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'cursor_ordering_mismatch' });
      expect(mockRes.status).not.toHaveBeenCalledWith(500);
      listSpy.mockRestore();
    });

    test('tells viewers the kind of runtime of an agent, but not which one it is', async () => {
      const bind = (agent, id) =>
        Agent.updateOne({ id: agent.id }, { $set: { sdk_runtime: { id, protocolVersion: 1 } } });
      await Promise.all([
        bind(agentA1, 'secret-a2a'),
        bind(agentA2, 'secret-module'),
        bind(agentA3, 'secret-removed'),
      ]);
      mockReq.user = { id: userB.toString(), role: 'USER', idOnTheSource: null };
      // The route loads no config for the request, so the handler has to read it.
      delete mockReq.config;
      getAppConfig.mockResolvedValueOnce({
        endpoints: {
          agents: {
            sdkRuntimes: {
              'secret-a2a': { a2a: { card: 'https://secret.example/card.json' }, roles: ['ADMIN'] },
              'secret-module': { module: './secret.cjs', roles: ['ADMIN'] },
            },
          },
        },
      });
      findAccessibleResources.mockResolvedValue([
        agentA1._id,
        agentA2._id,
        agentA3._id,
        agentB1._id,
      ]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      const kinds = Object.fromEntries(response.data.map(({ id, runtime }) => [id, runtime]));
      expect(kinds).toEqual({
        [agentA1.id]: 'a2a',
        [agentA2.id]: 'other',
        [agentA3.id]: 'other',
        [agentB1.id]: undefined,
      });
      expect(JSON.stringify(response)).not.toMatch(/secret|sdk_runtime/);
      expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
    });

    test('lets a manage:agents role discover unshared agents by search', async () => {
      await db.grantCapability({
        principalType: PrincipalType.ROLE,
        principalId: 'LIST_MANAGER_TEST',
        capability: SystemCapabilities.MANAGE_AGENTS,
      });
      mockReq.user = {
        id: userB.toString(),
        role: 'LIST_MANAGER_TEST',
        idOnTheSource: null,
      };
      mockReq.query.search = 'A2';
      findAccessibleResources.mockResolvedValue([]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      expect(await hasCapability(mockReq.user, SystemCapabilities.MANAGE_AGENTS)).toBe(true);
      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data.map((agent) => agent.id)).toEqual([agentA2.id]);
      expect(response.data[0].isEditable).toBe(true);
      expect(findAccessibleResources).toHaveBeenCalledWith(
        expect.objectContaining({ resourceType: ResourceType.AGENT }),
      );
    });

    test('restricts a manager to the authenticated tenant even without ambient tenant context', async () => {
      const tenantA = `tenant-a-${uuidv4()}`;
      const tenantB = `tenant-b-${uuidv4()}`;
      const name = 'Tenant-Scoped Discovery';
      const agentInA = await tenantStorage.run({ tenantId: tenantA }, () =>
        Agent.create({
          id: `agent_${nanoid(12)}`,
          name,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
        }),
      );
      await tenantStorage.run({ tenantId: tenantB }, () =>
        Agent.create({
          id: `agent_${nanoid(12)}`,
          name,
          provider: 'openai',
          model: 'gpt-4',
          author: userB,
        }),
      );
      await db.grantCapability({
        principalType: PrincipalType.ROLE,
        principalId: 'LIST_TENANT_MANAGER',
        capability: SystemCapabilities.MANAGE_AGENTS,
      });
      mockReq.user = {
        id: userB.toString(),
        role: 'LIST_TENANT_MANAGER',
        idOnTheSource: null,
        tenantId: tenantA,
      };
      mockReq.query.search = name;
      findAccessibleResources.mockResolvedValue([]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);
      expect(mockCache.get).toHaveBeenCalledWith(
        `${userB.toString()}:${tenantA}:agents_avatar_refresh_v2`,
      );
      expect(mockRes.json.mock.calls[0][0].data.map((agent) => agent.id)).toEqual([agentInA.id]);

      mockRes.json.mockClear();
      mockReq.user.tenantId = undefined;
      await getListAgentsHandler(mockReq, mockRes);
      expect(mockRes.json.mock.calls[0][0].data).toHaveLength(0);
    });

    test('should return empty list when user has no accessible agents', async () => {
      // User B has no permissions and no owned agents
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      expect(findAccessibleResources).toHaveBeenCalledWith({
        userId: userB.toString(),
        role: 'USER',
        resourceType: 'agent',
        requiredPermissions: 1, // VIEW permission
      });

      expect(mockRes.json).toHaveBeenCalledWith({
        object: 'list',
        data: [],
        first_id: null,
        last_id: null,
        has_more: false,
        after: null,
      });
    });

    test('should not return other users agents when accessibleIds is empty', async () => {
      // User B trying to see agents with no permissions
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(0);

      // Verify User A's agents are not included
      const agentIds = response.data.map((a) => a.id);
      expect(agentIds).not.toContain(agentA1.id);
      expect(agentIds).not.toContain(agentA2.id);
      expect(agentIds).not.toContain(agentA3.id);
    });

    test('should only return agents user has access to', async () => {
      // User B has access to one of User A's agents
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].id).toBe(agentA1.id);
      expect(response.data[0].name).toBe('Agent A1');
    });

    test('should return owner_contact for list agents missing support_contact', async () => {
      const owner = await createOwner({
        _id: userA,
        name: 'List Owner',
        email: 'list.owner@example.com',
      });
      await grantAgentOwner({ agent: agentA1, owner });

      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data[0].owner_contact).toEqual({ name: 'List Owner' });
      expect(response.data[0].owner_contact).not.toHaveProperty('email');
    });

    test('should use the first ACL owner when an agent has multiple owners', async () => {
      const firstOwner = await createOwner({
        name: 'First Owner',
        email: 'first.owner@example.com',
      });
      const secondOwner = await createOwner({
        name: 'Second Owner',
        email: 'second.owner@example.com',
      });
      await grantAgentOwner({
        agent: agentA1,
        owner: secondOwner,
        grantedAt: new Date('2024-02-01T00:00:00.000Z'),
      });
      await grantAgentOwner({
        agent: agentA1,
        owner: firstOwner,
        grantedAt: new Date('2024-01-01T00:00:00.000Z'),
      });

      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data[0].owner_contact).toEqual({ name: 'First Owner' });
    });

    test('should omit owner_contact when no owner user can be resolved', async () => {
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data[0].owner_contact).toBeUndefined();
    });

    test('should mark isEditable per agent on a VIEW-scoped list', async () => {
      mockReq.user.id = userA.toString();
      mockReq.query = { requiredPermission: String(PermissionBits.VIEW) };
      /** VIEW reaches all three; the EDIT lookup only reaches agentA1. */
      findAccessibleResources.mockImplementation(({ resourceType, requiredPermissions }) => {
        if (resourceType === 'agent' && requiredPermissions === PermissionBits.EDIT) {
          return Promise.resolve([agentA1._id]);
        }
        if (resourceType === 'agent') {
          return Promise.resolve([agentA1._id, agentA2._id, agentA3._id]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const byId = Object.fromEntries(
        mockRes.json.mock.calls[0][0].data.map((a) => [a.id, a.isEditable]),
      );
      expect(byId[agentA1.id]).toBe(true);
      expect(byId[agentA2.id]).toBe(false);
      expect(byId[agentA3.id]).toBe(false);
    });

    test('should forward idOnTheSource to every ACL lookup', async () => {
      /** Without it `getUserPrincipals` reads the user document once per lookup, so the
       *  handler pays an extra `User.findById` for each permission it resolves. */
      mockReq.user.id = userA.toString();
      mockReq.user.idOnTheSource = 'external-oid-1';
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      expect(findAccessibleResources.mock.calls.length).toBeGreaterThan(1);
      for (const [args] of findAccessibleResources.mock.calls) {
        expect(args.idOnTheSource).toBe('external-oid-1');
      }
    });

    test('should mark every agent editable when the request is already EDIT-scoped', async () => {
      mockReq.user.id = userA.toString();
      mockReq.query = { requiredPermission: String(PermissionBits.EDIT) };
      findAccessibleResources.mockResolvedValue([agentA1._id, agentA2._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data.every((a) => a.isEditable === true)).toBe(true);
      /** No extra EDIT lookup: an EDIT-scoped match is editable by definition. */
      const editCalls = findAccessibleResources.mock.calls.filter(
        ([args]) =>
          args.resourceType === 'agent' && args.requiredPermissions === PermissionBits.EDIT,
      );
      expect(editCalls).toHaveLength(1);
    });

    test('should return only expected safe list fields for VIEW callers', async () => {
      const hiddenSkillId = new mongoose.Types.ObjectId();
      await Agent.findByIdAndUpdate(agentA1._id, {
        avatar: { filepath: '/avatars/a1.png', source: FileSources.local },
        category: 'general',
        support_contact: { name: 'Support', email: 'support@example.com' },
        is_promoted: true,
        instructions: 'private system instructions',
        tools: ['execute_code'],
        actions: ['example.com::action'],
        model_parameters: { temperature: 0.7 },
        tool_resources: { file_search: { file_ids: ['file-1'] } },
        tool_options: { execute_code: { defer_loading: true } },
        subagents: { enabled: true, agent_ids: [agentA2.id] },
        edges: [{ from: agentA1.id, to: agentA2.id }],
        skills_enabled: true,
        skills: [hiddenSkillId.toString()],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.VIEW);
      findAccessibleResources.mockImplementation(({ resourceType }) => {
        if (resourceType === ResourceType.AGENT) {
          return Promise.resolve([agentA1._id]);
        }
        if (resourceType === ResourceType.SKILL) {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      const agent = response.data[0];
      expect(Object.keys(agent).sort()).toEqual(
        [
          '_id',
          'agent_ids',
          'author',
          'avatar',
          'category',
          'conversation_starters',
          'description',
          'edges',
          'id',
          'isEditable',
          'is_promoted',
          'name',
          'subagents',
          'support_contact',
          'tools',
          'updatedAt',
        ].sort(),
      );
      expect(agent).toEqual(
        expect.objectContaining({
          id: agentA1.id,
          name: 'Agent A1',
          description: 'User A agent 1',
          author: userA.toString(),
          category: 'general',
          is_promoted: true,
          tools: ['execute_code'],
          edges: [{ from: agentA1.id, to: agentA2.id }],
          subagents: { enabled: true, agent_ids: [agentA2.id] },
        }),
      );
    });

    test('should return multiple accessible agents', async () => {
      // User B has access to multiple agents
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([agentA1._id, agentA3._id, agentB1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(3);

      const agentIds = response.data.map((a) => a.id);
      expect(agentIds).toContain(agentA1.id);
      expect(agentIds).toContain(agentA3.id);
      expect(agentIds).toContain(agentB1.id);
      expect(agentIds).not.toContain(agentA2.id);
    });

    test.each(['search', 'category'])('rejects repeated %s values', async (key) => {
      mockReq.query = { [key]: ['a', 'b'] };
      await getListAgentsHandler(mockReq, mockRes);
      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'invalid_filter' });
    });

    test('pages the matching agent grants and returns exactly the kinds that can be filtered', async () => {
      const rows = Array.from({ length: 9 }, (_, index) => ({
        _id: new mongoose.Types.ObjectId(),
        id: 'agent_sample_' + index,
        author: index < 3 ? userB : userA,
        name: 'Report ' + index,
        description: index === 7 ? 'Other' : 'Newsletter',
        category: index === 6 ? 'writing' : 'work',
        skills_enabled: true,
        skills_scope: 'none',
        agent_ids: index < 5 ? ['private-child'] : [],
        tools: index >= 5 ? ['web_search'] : [],
        updatedAt: new Date(2026, 0, 1, index),
        tenantId: index === 8 ? 'other' : 'here',
      }));
      await Agent.collection.insertMany(rows);
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue(rows.slice(0, 8).map((row) => row._id));
      findPubliclyAccessibleResources.mockResolvedValue([]);
      const walk = async (filters) => {
        let cursor;
        const matches = [];
        do {
          mockReq.query = { summary: '1', limit: '2', cursor, ...filters };
          mockRes.json.mockClear();
          await getListAgentsHandler(mockReq, mockRes);
          const { data, after } = mockRes.json.mock.calls[0][0];
          matches.push(...data);
          cursor = after;
        } while (cursor && matches.length <= rows.length);
        return matches;
      };
      const filters = { category: 'work', search: 'NEWS', sort: 'name' };
      const all = await walk(filters);
      expect(all.map((row) => row.name)).toEqual(rows.slice(0, 6).map((row) => row.name));
      expect(all[0].abilities).toEqual(['subagents']);
      expect(all[5].abilities).toEqual(['web']);
      for (const ability of ['web', 'skills', 'subagents']) {
        expect(await walk({ ...filters, ability })).toEqual(
          all.filter((row) => row.abilities.includes(ability)),
        );
      }
      expect(await walk({ ...filters, mine: '1', sort: 'oldest' })).toEqual(all.slice(0, 3));
      expect(await walk({ ...filters, shared: '1', sort: undefined })).toEqual(
        all.slice(3).reverse(),
      );
      const tenant = await db.getListAgentsByAccess({
        accessibleIds: null,
        tenantId: 'here',
        summary: true,
        sort: 'name',
      });
      expect(tenant.data.map((row) => row.id)).toEqual(rows.slice(0, 8).map((row) => row.id));
    });

    test.each([
      [{ skills_scope: 'selected', skills_enabled: true, skills: [] }, []],
      [{ skills: ['legacy'] }, ['skills']],
      [{ tools: ['artifact_tools'] }, ['artifacts']],
      [{ tools: ['mcp_weather', 'find_mcp_Weather'] }, ['servers']],
      [{ edges: [{ edgeType: 'direct' }] }, []],
      [{ edges: [{ from: 'a', to: ['b', 'c'] }] }, []],
      [{ edges: [{ from: 'a', to: 'b' }] }, ['subagents']],
      [{ subagents: { graphsEnabled: true, graphs: [] } }, []],
      [{ tool_resources: { file_search: { file_ids: ['one'] } } }, ['files']],
      [{ tool_resources: { context: { file_ids: ['two'] } } }, ['files']],
      [{ tool_resources: { execute_code: { file_ids: ['three'] } } }, ['code']],
      [{ tool_resources: { execute_code: { file_ids: [] } } }, []],
    ])('summarizes and filters stored settings %j', async (settings, expected) => {
      const { insertedId } = await Agent.collection.insertOne({
        id: 'agent_sample',
        name: 'Sample',
        author: userB,
        ...settings,
      });
      const read = async (ability) =>
        (
          await db.getListAgentsByAccess({
            accessibleIds: [insertedId],
            summary: true,
            ability,
          })
        ).data;
      expect((await read())[0].abilities).toEqual(expected);
      let ability = expected[0] ?? 'subagents';
      if (!expected[0] && settings.skills) {
        ability = 'skills';
      } else if (!expected[0] && settings.tool_resources) {
        ability = 'code';
      }
      expect(await read(ability)).toHaveLength(expected.length);
    });

    test.each([
      [{ mine: '1', unlisted: '1' }, ['Original']],
      [{ mine: '1' }, ['Original', 'Copy']],
      [{ unlisted: '1' }, ['Original', 'Copy']],
    ])('keeps installed copies out of personal Marketplace rows %j', async (filters, names) => {
      const { insertedIds } = await Agent.collection.insertMany([
        { id: 'agent_original', name: 'Original', author: userB },
        {
          id: 'agent_copy',
          name: 'Copy',
          author: userB,
          marketplace: { listingId: new mongoose.Types.ObjectId() },
        },
      ]);
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue(Object.values(insertedIds));
      findPubliclyAccessibleResources.mockResolvedValue([]);
      mockReq.query = { summary: '1', ...filters };
      await getListAgentsHandler(mockReq, mockRes);
      expect(mockRes.json.mock.calls[0][0].data.map((row) => row.name).sort()).toEqual(
        [...names].sort(),
      );
    });

    test.each(['name', 'recent'])(
      'keeps an unseen match edited past the %s boundary',
      async (sort) => {
        const options = {
          accessibleIds: [agentA1._id, agentA2._id, agentA3._id].map(String),
          summary: true,
          sort,
          limit: 1,
        };
        const first = await db.getListAgentsByAccess(options);
        const unseen = [agentA3, agentA1].find((row) => row.id !== first.data[0].id);
        await Agent.findByIdAndUpdate(unseen._id, { name: 'A changed name' });
        const second = await db.getListAgentsByAccess({ ...options, after: first.after });
        expect(second.data.map((row) => row.id)).toContain(unseen.id);
      },
    );

    test('author order includes a viewer grant supplied as a string id', async () => {
      const result = await db.getListAgentsByAccess({
        accessibleIds: [String(agentA1._id)],
        sort: 'author',
        limit: 2,
      });
      expect(result.data.map((row) => row.id)).toEqual([agentA1.id]);
    });

    test.each(['viewer', 'owner', 'denied'])('agent summary for %s', async (role) => {
      await Agent.findByIdAndUpdate(agentA1._id, {
        tools: ['web_search', 'read_mcp_private-user', 'send_action_private.test', 'private-tool'],
        instructions: 'private instructions',
        mcpServerNames: ['private-user@private.test'],
        plugins: [{ id: 'private-plugin', version: 1 }],
        skills_enabled: true,
        skills: ['private-skill'],
        subagents: { enabled: true, agent_ids: ['private-child'] },
        code_environment_id: 'private-machine',
      });
      mockReq.user.id = (role === 'owner' ? userA : userB).toString();
      mockReq.query = {
        summary: '1',
        requiredPermission: String(role === 'owner' ? PermissionBits.EDIT : PermissionBits.VIEW),
      };
      findAccessibleResources.mockImplementation(async ({ resourceType, requiredPermissions }) =>
        resourceType === ResourceType.AGENT &&
        (role === 'owner' || (role === 'viewer' && requiredPermissions === PermissionBits.VIEW))
          ? [agentA1._id]
          : [],
      );
      findPubliclyAccessibleResources.mockResolvedValue([]);
      await getListAgentsHandler(mockReq, mockRes);
      const { data } = mockRes.json.mock.calls[0][0];
      if (role === 'denied') {
        expect(data).toEqual([]);
        return;
      }
      expect(data).toHaveLength(1);
      expect(data[0].isEditable).toBe(role === 'owner');
      expect(data[0].abilities.sort()).toEqual([
        'actions',
        'plugins',
        'servers',
        'skills',
        'subagents',
        'tools',
        'web',
      ]);
      expect(JSON.stringify(data)).not.toContain('private');
      for (const key of [
        'tools',
        'plugins',
        'subagents',
        'skills_enabled',
        'mcpServerNames',
        'instructions',
        'code_environment_id',
      ]) {
        expect(data[0]).not.toHaveProperty(key);
      }
    });

    test('should apply category filter correctly with ACL', async () => {
      // User has access to all agents but filters by category
      mockReq.user.id = userB.toString();
      mockReq.query.category = 'productivity';
      findAccessibleResources.mockResolvedValue([agentA1._id, agentA2._id, agentA3._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].id).toBe(agentA3.id);
      expect(response.data[0].category).toBe('productivity');
    });

    test('should apply search filter correctly with ACL', async () => {
      // User has access to multiple agents but searches for specific one
      mockReq.user.id = userB.toString();
      mockReq.query.search = 'A2';
      findAccessibleResources.mockResolvedValue([agentA1._id, agentA2._id, agentA3._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].id).toBe(agentA2.id);
    });

    test('should handle pagination with ACL filtering', async () => {
      // Create more agents for pagination testing
      const moreAgents = [];
      for (let i = 4; i <= 10; i++) {
        const agent = await Agent.create({
          id: `agent_${nanoid(12)}`,
          name: `Agent A${i}`,
          description: `User A agent ${i}`,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
          versions: [
            {
              name: `Agent A${i}`,
              description: `User A agent ${i}`,
              provider: 'openai',
              model: 'gpt-4',
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ],
        });
        moreAgents.push(agent);
      }

      // User has access to all agents
      const allAgentIds = [agentA1, agentA2, agentA3, ...moreAgents].map((a) => a._id);
      mockReq.user.id = userB.toString();
      mockReq.query.limit = '5';
      findAccessibleResources.mockResolvedValue(allAgentIds);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(5);
      expect(response.has_more).toBe(true);
      expect(response.after).toBeTruthy();
    });

    test('should mark publicly accessible agents', async () => {
      // User has access to agents, some are public
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockResolvedValue([agentA1._id, agentA2._id]);
      findPubliclyAccessibleResources.mockResolvedValue([agentA2._id]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(2);

      const publicAgent = response.data.find((a) => a.id === agentA2.id);
      const privateAgent = response.data.find((a) => a.id === agentA1.id);

      expect(publicAgent.isPublic).toBe(true);
      expect(privateAgent.isPublic).toBeUndefined();
    });

    test('should handle requiredPermission parameter', async () => {
      // Test with different permission levels
      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = '15'; // FULL_ACCESS
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      expect(findAccessibleResources).toHaveBeenCalledWith({
        userId: userB.toString(),
        role: 'USER',
        resourceType: 'agent',
        requiredPermissions: 15,
      });

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
    });

    test('should return only viewer-accessible skill scope for VIEW list callers', async () => {
      const visibleSkillId = new mongoose.Types.ObjectId();
      const hiddenSkillId = new mongoose.Types.ObjectId();
      await Agent.findByIdAndUpdate(agentA1._id, {
        skills_enabled: true,
        skills: [visibleSkillId.toString(), hiddenSkillId.toString()],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.VIEW);
      findAccessibleResources.mockImplementation(({ resourceType }) => {
        if (resourceType === ResourceType.AGENT) {
          return Promise.resolve([agentA1._id]);
        }
        if (resourceType === ResourceType.SKILL) {
          return Promise.resolve([visibleSkillId]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].skills_enabled).toBe(true);
      expect(response.data[0].skills).toEqual([visibleSkillId.toString()]);
      expect(response.data[0].skills).not.toContain(hiddenSkillId.toString());
    });

    test('should omit skill scope for VIEW list callers with no accessible configured skills', async () => {
      const hiddenSkillId = new mongoose.Types.ObjectId();
      await Agent.findByIdAndUpdate(agentA1._id, {
        skills_enabled: true,
        skills: [hiddenSkillId.toString()],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.VIEW);
      findAccessibleResources.mockImplementation(({ resourceType }) => {
        if (resourceType === ResourceType.AGENT) {
          return Promise.resolve([agentA1._id]);
        }
        if (resourceType === ResourceType.SKILL) {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].skills).toBeUndefined();
      expect(response.data[0].skills_enabled).toBeUndefined();
    });

    test('should preserve deployment skill scope for VIEW list callers', async () => {
      const deploymentSkillId = new mongoose.Types.ObjectId();
      await Agent.findByIdAndUpdate(agentA1._id, {
        skills_enabled: true,
        skills: [deploymentSkillId.toString()],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.VIEW);
      findAccessibleResources.mockImplementation(({ resourceType }) => {
        if (resourceType === ResourceType.AGENT) {
          return Promise.resolve([agentA1._id]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);
      mergeDeploymentSkillIds.mockImplementation((ids) => [...ids, deploymentSkillId]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].skills_enabled).toBe(true);
      expect(response.data[0].skills).toEqual([deploymentSkillId.toString()]);
    });

    test('should preserve enabled skill scope for VIEW list callers with an empty allowlist', async () => {
      await Agent.findByIdAndUpdate(agentA1._id, {
        skills_enabled: true,
        skills: [],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.VIEW);
      findAccessibleResources.mockImplementation(({ resourceType }) => {
        if (resourceType === ResourceType.AGENT) {
          return Promise.resolve([agentA1._id]);
        }
        if (resourceType === ResourceType.SKILL) {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].skills).toBeUndefined();
      expect(response.data[0].skills_enabled).toBe(true);
    });

    test('should preserve an enabled empty catalog for VIEW list callers', async () => {
      await Agent.findByIdAndUpdate(agentA1._id, {
        skills_enabled: false,
        skill_authoring_enabled: true,
        skills_scope: SkillsScope.none,
        skills: [],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.VIEW);
      findAccessibleResources.mockImplementation(({ resourceType }) => {
        if (resourceType === ResourceType.AGENT) {
          return Promise.resolve([agentA1._id]);
        }
        return Promise.resolve([]);
      });
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].skills).toBeUndefined();
      expect(response.data[0].skills_enabled).toBeUndefined();
      expect(response.data[0].skill_authoring_enabled).toBe(true);
      expect(response.data[0].skills_scope).toBeUndefined();
    });

    test('should return raw skill configuration for EDIT list callers', async () => {
      const visibleSkillId = new mongoose.Types.ObjectId();
      const hiddenSkillId = new mongoose.Types.ObjectId();
      await Agent.findByIdAndUpdate(agentA1._id, {
        skills_enabled: true,
        skills: [visibleSkillId.toString(), hiddenSkillId.toString()],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.requiredPermission = String(PermissionBits.EDIT);
      findAccessibleResources.mockResolvedValue([agentA1._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].skills_enabled).toBe(true);
      expect(response.data[0].skills).toEqual([
        visibleSkillId.toString(),
        hiddenSkillId.toString(),
      ]);
      expect(findAccessibleResources).not.toHaveBeenCalledWith(
        expect.objectContaining({ resourceType: ResourceType.SKILL }),
      );
    });

    test('should handle promoted filter with ACL', async () => {
      // Create a promoted agent
      const promotedAgent = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Promoted Agent',
        description: 'A promoted agent',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        is_promoted: true,
        versions: [
          {
            name: 'Promoted Agent',
            description: 'A promoted agent',
            provider: 'openai',
            model: 'gpt-4',
            is_promoted: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.promoted = '1';
      findAccessibleResources.mockResolvedValue([agentA1._id, agentA2._id, promotedAgent._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].id).toBe(promotedAgent.id);
      expect(response.data[0].is_promoted).toBe(true);
    });

    test('should handle errors gracefully', async () => {
      mockReq.user.id = userB.toString();
      findAccessibleResources.mockRejectedValue(new Error('Permission service error'));

      await getListAgentsHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Server error',
      });
    });

    test('should respect combined filters with ACL', async () => {
      // Create agents with specific attributes
      const productivityPromoted = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Productivity Pro',
        description: 'A promoted productivity agent',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        category: 'productivity',
        is_promoted: true,
        versions: [
          {
            name: 'Productivity Pro',
            description: 'A promoted productivity agent',
            provider: 'openai',
            model: 'gpt-4',
            category: 'productivity',
            is_promoted: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      mockReq.user.id = userB.toString();
      mockReq.query.category = 'productivity';
      mockReq.query.promoted = '1';
      findAccessibleResources.mockResolvedValue([
        agentA1._id,
        agentA2._id,
        agentA3._id,
        productivityPromoted._id,
      ]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      await getListAgentsHandler(mockReq, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.data).toHaveLength(1);
      expect(response.data[0].id).toBe(productivityPromoted.id);
      expect(response.data[0].category).toBe('productivity');
      expect(response.data[0].is_promoted).toBe(true);
    });
  });

  describe('S3 Avatar Refresh', () => {
    let userA, userB;
    let agentWithS3Avatar, agentWithLocalAvatar, agentOwnedByOther;

    beforeEach(async () => {
      await Agent.deleteMany({});
      jest.clearAllMocks();

      // Reset cache mock
      mockCache.get.mockResolvedValue(false);
      mockCache.set.mockResolvedValue(undefined);

      userA = new mongoose.Types.ObjectId();
      userB = new mongoose.Types.ObjectId();

      // Create agent with S3 avatar owned by userA
      agentWithS3Avatar = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent with S3 Avatar',
        description: 'Has S3 avatar',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        avatar: {
          source: FileSources.s3,
          filepath: 'old-s3-path.jpg',
        },
        versions: [
          {
            name: 'Agent with S3 Avatar',
            description: 'Has S3 avatar',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      // Create agent with local avatar owned by userA
      agentWithLocalAvatar = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent with Local Avatar',
        description: 'Has local avatar',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        avatar: {
          source: 'local',
          filepath: 'local-path.jpg',
        },
        versions: [
          {
            name: 'Agent with Local Avatar',
            description: 'Has local avatar',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      // Create agent with S3 avatar owned by userB
      agentOwnedByOther = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent Owned By Other',
        description: 'Owned by userB',
        provider: 'openai',
        model: 'gpt-4',
        author: userB,
        avatar: {
          source: FileSources.s3,
          filepath: 'other-s3-path.jpg',
        },
        versions: [
          {
            name: 'Agent Owned By Other',
            description: 'Owned by userB',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });
    });

    test('refreshes only manager search results without writing or losing later cursor pages', async () => {
      const db = require('~/models');
      const name = 'Paged Manager Avatar';
      const firstAgent = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name,
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        avatar: { source: FileSources.s3, filepath: 'first.jpg' },
      });
      const secondAgent = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name,
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        avatar: { source: FileSources.s3, filepath: 'second.jpg' },
      });
      await db.grantCapability({
        principalType: PrincipalType.ROLE,
        principalId: 'LIST_AVATAR_MANAGER',
        capability: SystemCapabilities.MANAGE_AGENTS,
      });
      const mockReq = {
        user: { id: userB.toString(), role: 'LIST_AVATAR_MANAGER', idOnTheSource: null },
        query: { search: name, limit: '1' },
      };
      const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const listSpy = jest.spyOn(db, 'getListAgentsByAccess');
      const updateSpy = jest.spyOn(db, 'updateAgent');
      findAccessibleResources.mockResolvedValue([]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockImplementation(async ({ filepath }) => `signed:${filepath}`);

      try {
        await getListAgentsHandler(mockReq, mockRes);
        const pageOne = mockRes.json.mock.calls[0][0];
        expect(pageOne.data).toHaveLength(1);
        expect(pageOne.after).toBeTruthy();
        expect(pageOne.data[0].avatar.filepath).toMatch(/^signed:/);
        expect(listSpy).toHaveBeenCalledTimes(1);
        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(1);
        expect(updateSpy).not.toHaveBeenCalled();

        mockRes.json.mockClear();
        mockReq.query.cursor = pageOne.after;
        await getListAgentsHandler(mockReq, mockRes);
        const pageTwo = mockRes.json.mock.calls[0][0];
        expect(pageTwo.data).toHaveLength(1);
        expect([pageOne.data[0].id, pageTwo.data[0].id].sort()).toEqual(
          [firstAgent.id, secondAgent.id].sort(),
        );
        expect(pageTwo.data[0].avatar.filepath).toMatch(/^signed:/);
        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(2);
        expect(updateSpy).not.toHaveBeenCalled();
      } finally {
        listSpy.mockRestore();
        updateSpy.mockRestore();
      }
    });

    test('should skip avatar refresh if cache already covers the page', async () => {
      /* Coverage is only coverage while it names the filepath it was taken for: a cached
         URL for a replaced avatar is a link to a file the agent no longer shows. */
      mockCache.get.mockResolvedValue({
        urlCache: {},
        coveredIds: [agentWithS3Avatar.id],
        coveredFilepaths: { [agentWithS3Avatar.id]: 'old-s3-path.jpg' },
      });
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Should not call refreshAgentS3AvatarUrl when cache hit
      expect(refreshAgentS3AvatarUrl).not.toHaveBeenCalled();
    });

    test('does not treat a manager page cache as an ACL-wide refresh after role downgrade', async () => {
      mockCache.get.mockResolvedValue({ urlCache: {}, scope: 'page' });
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('refreshed-after-downgrade.jpg');
      const mockReq = { user: { id: userA.toString(), role: 'USER' }, query: {} };
      const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

      await getListAgentsHandler(mockReq, mockRes);

      expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(1);
      expect(mockRes.json.mock.calls[0][0].data[0].avatar.filepath).toBe(
        'refreshed-after-downgrade.jpg',
      );
    });

    test('should refresh and persist S3 avatars on cache miss', async () => {
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-s3-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Verify S3 URL was refreshed
      expect(refreshAgentS3AvatarUrl).toHaveBeenCalled();

      // Verify cache was set with urlCache map, not a plain boolean
      expect(mockCache.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ urlCache: expect.any(Object) }),
        expect.any(Number),
      );

      // Verify response was returned
      expect(mockRes.json).toHaveBeenCalled();
    });

    test('should load the requested page before refreshing its avatars', async () => {
      const db = require('~/models');
      const order = [];
      refreshAgentS3AvatarUrl.mockImplementation(async () => {
        order.push('avatar-refresh');
        return 'new-s3-path.jpg';
      });
      const listSpy = jest.spyOn(db, 'getListAgentsByAccess').mockImplementation(async (params) => {
        order.push('list-query');
        if (params.includeSkillConfig) {
          return {
            object: 'list',
            data: [agentWithS3Avatar.toObject()],
            has_more: false,
            after: null,
          };
        }
        return { object: 'list', data: [], has_more: false, after: null };
      });
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      const mockReq = { user: { id: userA.toString(), role: 'USER' }, query: {} };
      const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

      try {
        await getListAgentsHandler(mockReq, mockRes);
        expect(order).toEqual(['list-query', 'avatar-refresh']);
      } finally {
        listSpy.mockRestore();
        refreshAgentS3AvatarUrl.mockReset();
      }
    });

    test('should serve the refreshed filepath in the same response on cache miss', async () => {
      const agentId = agentWithS3Avatar.id;
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-s3-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      const responseData = mockRes.json.mock.calls[0][0];
      const agent = responseData.data.find((a) => a.id === agentId);
      /** The page was read before avatar refresh, so the new path must be applied from the cache. */
      expect(agent.avatar.filepath).toBe('new-s3-path.jpg');
    });

    test('should keep the page query unfiltered while selecting only S3 rows for refresh', async () => {
      const db = require('~/models');
      const listSpy = jest.spyOn(db, 'getListAgentsByAccess');
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithLocalAvatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      try {
        await getListAgentsHandler(mockReq, mockRes);

        expect(listSpy).toHaveBeenCalledTimes(1);
        expect(listSpy).toHaveBeenCalledWith(
          expect.objectContaining({ includeSkillConfig: true, otherParams: {} }),
        );
        expect(refreshAgentS3AvatarUrl).not.toHaveBeenCalled();
        const responseData = mockRes.json.mock.calls[0][0];
        const agent = responseData.data.find((a) => a.id === agentWithLocalAvatar.id);
        expect(agent.avatar.filepath).toBe('local-path.jpg');
      } finally {
        listSpy.mockRestore();
      }
    });

    test('should refresh avatars for all accessible agents (VIEW permission)', async () => {
      mockCache.get.mockResolvedValue(false);
      // User A has access to both their own agent and userB's agent
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id, agentOwnedByOther._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Should be called for both agents - any user with VIEW access can refresh
      expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(2);
    });

    test('should skip non-S3 avatars', async () => {
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithLocalAvatar._id, agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Should only be called for S3 avatar agent
      expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(1);
    });

    test('should not update if S3 URL unchanged', async () => {
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      // Return the same path - no update needed
      refreshAgentS3AvatarUrl.mockResolvedValue('old-s3-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Verify refreshAgentS3AvatarUrl was called
      expect(refreshAgentS3AvatarUrl).toHaveBeenCalled();

      // Response should still be returned
      expect(mockRes.json).toHaveBeenCalled();
    });

    test('should handle S3 refresh errors gracefully', async () => {
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockRejectedValue(new Error('S3 error'));

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      // Should not throw - handles error gracefully
      await expect(getListAgentsHandler(mockReq, mockRes)).resolves.not.toThrow();

      // Response should still be returned
      expect(mockRes.json).toHaveBeenCalled();
    });

    test('should process agents in batches', async () => {
      mockCache.get.mockResolvedValue(false);

      // Create 25 agents (should be processed in batches of 20)
      const manyAgents = [];
      for (let i = 0; i < 25; i++) {
        const agent = await Agent.create({
          id: `agent_${nanoid(12)}`,
          name: `Agent ${i}`,
          description: `Agent ${i} description`,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
          avatar: {
            source: FileSources.s3,
            filepath: `path${i}.jpg`,
          },
          versions: [
            {
              name: `Agent ${i}`,
              description: `Agent ${i} description`,
              provider: 'openai',
              model: 'gpt-4',
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ],
        });
        manyAgents.push(agent);
      }

      const allAgentIds = manyAgents.map((a) => a._id);
      findAccessibleResources.mockResolvedValue(allAgentIds);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockImplementation((avatar) =>
        Promise.resolve(avatar.filepath.replace('.jpg', '-new.jpg')),
      );

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // All 25 should be processed
      expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(25);
    });

    describe('avatarRefresh limits', () => {
      const createS3Agents = async (count) => {
        const created = [];
        for (let i = 0; i < count; i++) {
          created.push(
            await Agent.create({
              id: `agent_${nanoid(12)}`,
              name: `Agent ${i}`,
              description: `Agent ${i} description`,
              provider: 'openai',
              model: 'gpt-4',
              author: userA,
              avatar: { source: FileSources.s3, filepath: `path${i}.jpg` },
              versions: [
                {
                  name: `Agent ${i}`,
                  description: `Agent ${i} description`,
                  provider: 'openai',
                  model: 'gpt-4',
                  createdAt: new Date(),
                  updatedAt: new Date(),
                },
              ],
            }),
          );
        }
        findAccessibleResources.mockResolvedValue(created.map((agent) => agent._id));
        findPubliclyAccessibleResources.mockResolvedValue([]);
        return created;
      };

      /** Signs after a macrotask, so the signings in flight at once are one batch's. */
      const trackSignings = () => {
        const state = { inFlight: 0, peak: 0 };
        refreshAgentS3AvatarUrl.mockImplementation(async (avatar) => {
          state.inFlight++;
          state.peak = Math.max(state.peak, state.inFlight);
          await new Promise((resolve) => setImmediate(resolve));
          state.inFlight--;
          return avatar.filepath.replace('.jpg', '-new.jpg');
        });
        return state;
      };

      const listAgents = async (config) => {
        getAppConfig.mockResolvedValueOnce(config);
        const mockReq = { user: { id: userA.toString(), role: 'USER' }, query: {} };
        const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
        await getListAgentsHandler(mockReq, mockRes);
        return mockRes;
      };

      test('applies the limits set under endpoints.agents.avatarRefresh', async () => {
        await createS3Agents(3);
        const signings = trackSignings();

        const res = await listAgents({
          endpoints: {
            agents: {
              avatarRefresh: {
                maxAgents: 2,
                batchSize: 1,
                coverageTtlMs: 2 * 60 * 60 * 1000,
                coverageLimit: 2,
              },
            },
          },
        });

        expect(res.json).toHaveBeenCalled();
        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(2);
        /* A two hour window signs again any URL that expires within four. */
        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledWith(
          expect.anything(),
          4 * 60 * 60,
          expect.any(String),
          undefined,
        );
        expect(signings.peak).toBe(1);
        const [, entry, ttl] = mockCache.set.mock.calls[0];
        expect(Object.keys(entry.coveredIds)).toHaveLength(2);
        expect(ttl).toBeGreaterThan(2 * 60 * 60 * 1000 - 10_000);
        expect(ttl).toBeLessThanOrEqual(2 * 60 * 60 * 1000);
      });

      test('keeps the limits the refresh ran under when none are configured', async () => {
        await createS3Agents(25);
        const signings = trackSignings();

        await listAgents({ endpoints: { agents: {} } });

        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(25);
        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledWith(
          expect.anything(),
          3600,
          expect.any(String),
          undefined,
        );
        expect(signings.peak).toBe(20);
        const [, entry, ttl] = mockCache.set.mock.calls[0];
        expect(Object.keys(entry.coveredIds)).toHaveLength(25);
        expect(ttl).toBeGreaterThan(30 * 60 * 1000 - 10_000);
        expect(ttl).toBeLessThanOrEqual(30 * 60 * 1000);
      });
    });

    test('should skip agents without id or author', async () => {
      mockCache.get.mockResolvedValue(false);

      // Create agent without proper id field (edge case)
      const agentWithoutId = await Agent.create({
        id: `agent_${nanoid(12)}`,
        name: 'Agent without ID field',
        description: 'Testing',
        provider: 'openai',
        model: 'gpt-4',
        author: userA,
        avatar: {
          source: FileSources.s3,
          filepath: 'test-path.jpg',
        },
        versions: [
          {
            name: 'Agent without ID field',
            description: 'Testing',
            provider: 'openai',
            model: 'gpt-4',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      findAccessibleResources.mockResolvedValue([agentWithoutId._id, agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Should still complete without errors
      expect(mockRes.json).toHaveBeenCalled();
    });

    test('should refresh rows on a non-default page ordering beyond the old warm-up cap', async () => {
      const db = require('~/models');
      const accessibleIds = [
        agentWithS3Avatar._id,
        ...Array.from({ length: 1000 }, () => new mongoose.Types.ObjectId()),
      ];
      const listSpy = jest.spyOn(db, 'getListAgentsByAccess').mockImplementation(async (params) => {
        if (!params.includeSkillConfig) {
          return { object: 'list', data: [], has_more: false, after: null };
        }
        return {
          object: 'list',
          data: [agentWithS3Avatar.toObject()],
          has_more: false,
          after: null,
        };
      });
      mockCache.get.mockResolvedValue(false);
      findAccessibleResources.mockResolvedValue(accessibleIds);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('oldest-page-presigned-url.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: { sort: 'oldest', limit: '32' },
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      try {
        await getListAgentsHandler(mockReq, mockRes);

        expect(listSpy).toHaveBeenCalledTimes(1);
        expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ sort: 'oldest' }));
        expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(1);
        const responseData = mockRes.json.mock.calls[0][0];
        expect(responseData.data[0].avatar.filepath).toBe('oldest-page-presigned-url.jpg');
      } finally {
        listSpy.mockRestore();
      }
    });

    test('should treat legacy boolean cache entry as a miss and run refresh', async () => {
      // Simulate a cache entry written by the pre-fix code
      mockCache.get.mockResolvedValue(true);
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-s3-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      // Boolean true fails the shape guard, so refresh must run
      expect(refreshAgentS3AvatarUrl).toHaveBeenCalled();
      // Cache is overwritten with the proper format
      expect(mockCache.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ urlCache: expect.any(Object) }),
        expect.any(Number),
      );
    });

    test('should apply cached urlCache filepath to paginated response on cache hit', async () => {
      const agentId = agentWithS3Avatar.id;
      const cachedUrl = 'cached-presigned-url.jpg';

      mockCache.get.mockResolvedValue({
        urlCache: { [agentId]: { filepath: 'old-s3-path.jpg', url: cachedUrl } },
        coveredIds: { [agentId]: Date.now() + 30 * 60 * 1000 },
        coveredFilepaths: { [agentId]: 'old-s3-path.jpg' },
      });
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      expect(refreshAgentS3AvatarUrl).not.toHaveBeenCalled();

      const responseData = mockRes.json.mock.calls[0][0];
      const agent = responseData.data.find((a) => a.id === agentId);
      // Cached URL is served, not the stale DB value 'old-s3-path.jpg'
      expect(agent.avatar.filepath).toBe(cachedUrl);
    });

    test('should refresh page rows absent from a prior cache coverage entry', async () => {
      mockCache.get.mockResolvedValue({ urlCache: {}, coveredIds: [] });
      findAccessibleResources.mockResolvedValue([agentWithS3Avatar._id]);
      findPubliclyAccessibleResources.mockResolvedValue([]);
      refreshAgentS3AvatarUrl.mockResolvedValue('new-s3-path.jpg');

      const mockReq = {
        user: { id: userA.toString(), role: 'USER' },
        query: {},
      };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await getListAgentsHandler(mockReq, mockRes);

      expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(1);
      const responseData = mockRes.json.mock.calls[0][0];
      const agent = responseData.data.find((a) => a.id === agentWithS3Avatar.id);
      expect(agent.avatar.filepath).toBe('new-s3-path.jpg');
    });
  });

  describe('Edge ACL validation', () => {
    let targetAgent;

    beforeEach(async () => {
      targetAgent = await Agent.create({
        id: `agent_${nanoid()}`,
        author: new mongoose.Types.ObjectId().toString(),
        name: 'Target Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
      });
    });
    test('createAgentHandler should return 403 when user lacks VIEW on an edge-referenced agent', async () => {
      const permMap = new Map();
      getResourcePermissionsMap.mockResolvedValueOnce(permMap);

      mockReq.body = {
        name: 'Attacker Agent',
        provider: 'openai',
        model: 'gpt-4',
        edges: [{ from: '', to: targetAgent.id, edgeType: 'handoff' }],
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.agent_ids).toContain(targetAgent.id);
    });

    test.each(['direct', 'team'])(
      'allows a parent update after deleting its %s subagent',
      async (kind) => {
        const parentId = `agent_${nanoid()}`;
        await Agent.create({
          id: parentId,
          author: mockReq.user.id,
          name: 'Parent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          subagents: {
            enabled: true,
            allowSelf: false,
            agent_ids: kind === 'direct' ? [targetAgent.id] : [],
            graphs:
              kind === 'team'
                ? [
                    {
                      type: 'team',
                      name: 'Team',
                      description: 'Team',
                      agent_ids: [targetAgent.id],
                      edges: [],
                      entry_agent_id: targetAgent.id,
                      result_agent_id: targetAgent.id,
                    },
                  ]
                : [],
          },
        });

        await db.deleteAgent({ id: targetAgent.id });
        const parent = await Agent.findOne({ id: parentId }).lean();
        mockReq.config = { endpoints: { agents: { capabilities: ['subagents'] } } };
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          req.user = mockReq.user;
          req.config = mockReq.config;
          next();
        });
        app.patch('/api/agents/:id', updateAgentHandler);
        const response = await request(app)
          .patch(`/api/agents/${parentId}`)
          .send({ name: 'Renamed parent', subagents: parent.subagents });

        expect(response.status).toBe(200);
        expect(response.body.name).toBe('Renamed parent');
        const saved = await Agent.findOne({ id: parentId }).lean();
        expect(saved.name).toBe('Renamed parent');
        expect(saved.subagents).toEqual({
          enabled: true,
          allowSelf: false,
          agent_ids: [],
          graphs: [],
        });
      },
    );

    describe('shared parent subagent updates', () => {
      const config = (id, kind) =>
        kind === 'direct'
          ? { enabled: true, agent_ids: [id] }
          : {
              enabled: false,
              graphsEnabled: true,
              graphs: [
                {
                  type: 'team',
                  name: 'Team',
                  description: 'Team',
                  agent_ids: [id],
                  edges: [],
                  entry_agent_id: id,
                  result_agent_id: id,
                },
              ],
            };

      const sharedParent = async (subagents) => {
        const parent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: targetAgent.author,
          name: 'Shared parent',
          provider: 'openai',
          model: 'gpt-4',
          subagents,
        });
        mockReq.config = {
          endpoints: { agents: { capabilities: ['subagents', 'subagent_graphs'] } },
        };
        mockReq.params = { id: parent.id };
        return parent;
      };

      test.each(['direct', 'graph'])('omits unchanged %s settings from the write', async (kind) => {
        const subagents = config(targetAgent.id, kind);
        const parent = await sharedParent(subagents);
        mockReq.body = { name: 'Renamed parent', subagents };
        const write = jest.spyOn(db, 'updateAgent');

        try {
          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.json).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'Renamed parent' }),
          );
          expect(write).toHaveBeenCalledTimes(1);
          expect(write.mock.calls[0][1]).not.toHaveProperty('subagents');
          expect(getResourcePermissionsMap).not.toHaveBeenCalled();
          const saved = await Agent.findOne({ id: parent.id }).lean();
          expect(saved.subagents).toEqual(subagents);
        } finally {
          write.mockRestore();
        }
      });

      test('keeps an agent editable that lists a subagent on a module runtime, but adds none', async () => {
        await Agent.updateOne(
          { id: targetAgent.id },
          { $set: { sdk_runtime: { id: 'inside', protocolVersion: 1 } } },
        );
        const subagents = config(targetAgent.id, 'direct');
        await sharedParent(subagents);
        const sdkRuntimes = { inside: { module: './runtime.cjs', roles: ['USER'] } };
        mockReq.config.endpoints.agents.sdkRuntimes = sdkRuntimes;
        mockReq.body = { name: 'Renamed parent', subagents };
        await updateAgentHandler(mockReq, mockRes);
        expect(mockRes.json).toHaveBeenLastCalledWith(
          expect.objectContaining({ name: 'Renamed parent' }),
        );

        await sharedParent({ enabled: true });
        mockReq.config.endpoints.agents.sdkRuntimes = sdkRuntimes;
        mockReq.body = { subagents };
        getResourcePermissionsMap.mockResolvedValueOnce(
          new Map([[targetAgent._id.toString(), PermissionBits.VIEW]]),
        );
        await updateAgentHandler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenLastCalledWith(400);
        expect(mockRes.json).toHaveBeenLastCalledWith({
          error:
            'Agents that run on a runtime of their own can be subagents only when it is a configured A2A agent',
          agent_ids: [targetAgent.id],
        });
      });

      test.each([
        ['add a direct reference', () => ({ enabled: true }), (id) => config(id, 'direct')],
        [
          'replace a direct reference',
          () => config('agent_existing', 'direct'),
          (id) => config(id, 'direct'),
        ],
        [
          're-enable a direct reference',
          (id) => ({ ...config(id, 'direct'), enabled: false }),
          (id) => config(id, 'direct'),
        ],
        [
          're-enable a graph reference',
          (id) => ({ ...config(id, 'graph'), graphsEnabled: false }),
          (id) => config(id, 'graph'),
        ],
        [
          'change a graph containing the same member',
          (id) => config(id, 'graph'),
          (id) => {
            const next = config(id, 'graph');
            next.graphs[0].description = 'Different routing instructions';
            return next;
          },
        ],
      ])('requires VIEW to %s', async (_label, previous, next) => {
        const subagents = previous(targetAgent.id);
        const parent = await sharedParent(subagents);
        mockReq.body = { name: 'Renamed parent', subagents: next(targetAgent.id) };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(403);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: 'You do not have access to one or more agents referenced in subagents',
          agent_ids: [targetAgent.id],
        });
        const saved = await Agent.findOne({ id: parent.id }).lean();
        expect(saved.name).toBe(parent.name);
        expect(saved.subagents).toEqual(subagents);
      });
    });

    test('createAgentHandler should reject a missing graph-subagent member', async () => {
      const missingMemberId = 'agent_missing_graph_member';
      mockReq.config = {
        endpoints: { agents: { capabilities: ['subagents'] } },
      };
      mockReq.body = {
        name: 'Graph Parent',
        provider: 'openai',
        model: 'gpt-4',
        subagents: {
          enabled: true,
          allowSelf: false,
          graphs: [
            {
              type: 'research_team',
              name: 'Research team',
              description: 'Researches before answering',
              agent_ids: [targetAgent.id, missingMemberId],
              edges: [{ from: targetAgent.id, to: missingMemberId, edgeType: 'direct' }],
              entry_agent_id: targetAgent.id,
              result_agent_id: missingMemberId,
            },
          ],
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'One or more agents referenced in subagents do not exist',
        agent_ids: [missingMemberId],
      });
    });

    test('createAgentHandler should return 403 without VIEW on a subagent and create nothing', async () => {
      mockReq.config = { endpoints: { agents: { capabilities: ['subagents'] } } };
      mockReq.body = {
        name: 'Subagent Parent',
        provider: 'openai',
        model: 'gpt-4',
        subagents: { enabled: true, allowSelf: false, agent_ids: [targetAgent.id] },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'You do not have access to one or more agents referenced in subagents',
        agent_ids: [targetAgent.id],
      });
      expect(getResourcePermissionsMap).toHaveBeenCalledWith(
        expect.objectContaining({ userId: mockReq.user.id, resourceType: ResourceType.AGENT }),
      );
      await expect(Agent.countDocuments({ name: 'Subagent Parent' })).resolves.toBe(0);
    });

    test('createAgentHandler should rewrite a graph self placeholder to the generated ID', async () => {
      mockReq.config = {
        endpoints: { agents: { capabilities: ['subagents'] } },
      };
      mockReq.body = {
        name: 'Self Graph Parent',
        provider: 'openai',
        model: 'gpt-4',
        subagents: {
          enabled: true,
          graphs: [
            {
              type: 'self_review',
              name: 'Self review',
              description: 'Runs the new agent in an isolated context',
              agent_ids: [''],
              edges: [],
              entry_agent_id: '',
              result_agent_id: '',
            },
          ],
        },
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const createdAgent = mockRes.json.mock.calls[0][0];
      expect(createdAgent.subagents.graphs[0]).toMatchObject({
        agent_ids: [createdAgent.id],
        entry_agent_id: createdAgent.id,
        result_agent_id: createdAgent.id,
      });
    });

    test('createAgentHandler should succeed when user has VIEW on all edge-referenced agents', async () => {
      const permMap = new Map([[targetAgent._id.toString(), 1]]);
      getResourcePermissionsMap.mockResolvedValueOnce(permMap);

      mockReq.body = {
        name: 'Legit Agent',
        provider: 'openai',
        model: 'gpt-4',
        edges: [{ from: '', to: targetAgent.id, edgeType: 'handoff' }],
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.edges).toEqual([
        { from: response.id, to: targetAgent.id, edgeType: 'handoff' },
      ]);
    });

    test('createAgentHandler should reject a non-existent handoff target', async () => {
      mockReq.body = {
        name: 'Dangling Edge Agent',
        provider: 'openai',
        model: 'gpt-4',
        edges: [{ from: '', to: 'agent_missing_target', edgeType: 'handoff' }],
      };

      await createAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'One or more agents referenced in edges do not exist',
        agent_ids: ['agent_missing_target'],
      });
    });

    test('updateAgentHandler should return 403 when user lacks VIEW on an edge-referenced agent', async () => {
      const ownedAgent = await Agent.create({
        id: `agent_${nanoid()}`,
        author: mockReq.user.id,
        name: 'Owned Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
      });

      const permMap = new Map([[ownedAgent._id.toString(), PermissionBits.VIEW]]);
      getResourcePermissionsMap.mockResolvedValueOnce(permMap);

      mockReq.params = { id: ownedAgent.id };
      mockReq.body = {
        edges: [{ from: ownedAgent.id, to: targetAgent.id, edgeType: 'handoff' }],
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.agent_ids).toContain(targetAgent.id);
      expect(response.agent_ids).not.toContain(ownedAgent.id);
    });

    test('updateAgentHandler should repair a legacy empty handoff source', async () => {
      const ownedAgent = await Agent.create({
        id: `agent_${nanoid()}`,
        author: mockReq.user.id,
        name: 'Legacy Router',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        edges: [{ from: '', to: targetAgent.id, edgeType: 'handoff' }],
      });
      getResourcePermissionsMap.mockResolvedValueOnce(
        new Map([
          [ownedAgent._id.toString(), PermissionBits.VIEW],
          [targetAgent._id.toString(), PermissionBits.VIEW],
        ]),
      );

      mockReq.params = { id: ownedAgent.id };
      mockReq.body = {
        edges: [{ from: '', to: targetAgent.id, edgeType: 'handoff' }],
      };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          edges: [{ from: ownedAgent.id, to: targetAgent.id, edgeType: 'handoff' }],
        }),
      );
      const persisted = await Agent.findOne({ id: ownedAgent.id }).lean();
      expect(persisted.edges).toEqual([
        { from: ownedAgent.id, to: targetAgent.id, edgeType: 'handoff' },
      ]);
    });

    test('updateAgentHandler should succeed when edges field is absent from payload', async () => {
      const ownedAgent = await Agent.create({
        id: `agent_${nanoid()}`,
        author: mockReq.user.id,
        name: 'Owned Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
      });

      mockReq.params = { id: ownedAgent.id };
      mockReq.body = { name: 'Renamed Agent' };

      await updateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(403);
      const response = mockRes.json.mock.calls[0][0];
      expect(response.name).toBe('Renamed Agent');
    });

    test('duplicateAgentHandler should move current and legacy handoff sources to the clone', async () => {
      const sourceAgentId = `agent_${nanoid()}`;
      const secondTarget = await Agent.create({
        id: `agent_${nanoid()}`,
        author: new mongoose.Types.ObjectId().toString(),
        name: 'Second Target Agent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
      });
      const sourceAgent = await Agent.create({
        id: sourceAgentId,
        author: mockReq.user.id,
        name: 'Legacy Clone Source',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        edges: [
          { from: sourceAgentId, to: targetAgent.id, edgeType: 'handoff' },
          { from: '', to: secondTarget.id, edgeType: 'handoff' },
        ],
      });
      getResourcePermissionsMap.mockResolvedValueOnce(
        new Map([
          [targetAgent._id.toString(), PermissionBits.VIEW],
          [secondTarget._id.toString(), PermissionBits.VIEW],
        ]),
      );
      jest.spyOn(require('~/models'), 'getActions').mockResolvedValueOnce([]);

      mockReq.params = { id: sourceAgent.id };

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const { agent } = mockRes.json.mock.calls[0][0];
      expect(agent.edges).toEqual([
        { from: agent.id, to: targetAgent.id, edgeType: 'handoff' },
        { from: agent.id, to: secondTarget.id, edgeType: 'handoff' },
      ]);
    });

    test('duplicateAgentHandler should rewrite and allow a graph-team self member', async () => {
      const sourceAgentId = `agent_${nanoid()}`;
      await Agent.create({
        id: sourceAgentId,
        author: mockReq.user.id,
        name: 'Self Graph Clone Source',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        subagents: {
          enabled: true,
          allowSelf: false,
          graphs: [
            {
              type: 'self_team',
              name: 'Self team',
              description: 'Contains the parent and a worker',
              agent_ids: [sourceAgentId, targetAgent.id],
              edges: [{ from: sourceAgentId, to: targetAgent.id, edgeType: 'direct' }],
              entry_agent_id: sourceAgentId,
              result_agent_id: targetAgent.id,
            },
          ],
        },
      });
      getResourcePermissionsMap.mockResolvedValueOnce(
        new Map([[targetAgent._id.toString(), PermissionBits.VIEW]]),
      );
      jest.spyOn(require('~/models'), 'getActions').mockResolvedValueOnce([]);
      mockReq.config = { endpoints: { agents: { capabilities: ['subagents'] } } };
      mockReq.params = { id: sourceAgentId };

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const { agent } = mockRes.json.mock.calls[0][0];
      expect(agent.subagents.graphs[0]).toMatchObject({
        agent_ids: [agent.id, targetAgent.id],
        edges: [{ from: agent.id, to: targetAgent.id, edgeType: 'direct' }],
        entry_agent_id: agent.id,
        result_agent_id: targetAgent.id,
      });
    });

    test('duplicateAgentHandler should return 400 for a missing handoff target', async () => {
      const missingTargetId = `agent_${nanoid()}`;
      const sourceAgent = await Agent.create({
        id: `agent_${nanoid()}`,
        author: mockReq.user.id,
        name: 'Stale Clone Source',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        edges: [{ from: '', to: missingTargetId, edgeType: 'handoff' }],
      });

      mockReq.params = { id: sourceAgent.id };

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'One or more agents referenced in edges do not exist',
        agent_ids: [missingTargetId],
      });
      expect(await Agent.countDocuments()).toBe(2);
    });

    test('duplicateAgentHandler should return 403 without VIEW access to a handoff target', async () => {
      const sourceAgentId = `agent_${nanoid()}`;
      const sourceAgent = await Agent.create({
        id: sourceAgentId,
        author: mockReq.user.id,
        name: 'Restricted Clone Source',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        edges: [{ from: sourceAgentId, to: targetAgent.id, edgeType: 'handoff' }],
      });
      getResourcePermissionsMap.mockResolvedValueOnce(new Map());

      mockReq.params = { id: sourceAgent.id };

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'You do not have access to one or more agents referenced in edges',
        agent_ids: [targetAgent.id],
      });
      expect(await Agent.countDocuments()).toBe(2);
    });

    test('duplicateAgentHandler should return 403 without VIEW access to a graph-subagent member', async () => {
      const sourceAgent = await Agent.create({
        id: `agent_${nanoid()}`,
        author: mockReq.user.id,
        name: 'Restricted Graph Clone Source',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        subagents: {
          enabled: true,
          allowSelf: false,
          graphs: [
            {
              type: 'restricted_team',
              name: 'Restricted team',
              description: 'Contains a restricted member',
              agent_ids: [targetAgent.id],
              edges: [],
              entry_agent_id: targetAgent.id,
              result_agent_id: targetAgent.id,
            },
          ],
        },
      });
      getResourcePermissionsMap.mockResolvedValueOnce(new Map());
      mockReq.config = { endpoints: { agents: { capabilities: ['subagents'] } } };
      mockReq.params = { id: sourceAgent.id };

      await duplicateAgentHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'You do not have access to one or more agents referenced in subagents',
        agent_ids: [targetAgent.id],
      });
      expect(await Agent.countDocuments()).toBe(2);
    });

    test('revertAgentVersionHandler should clear handoffs when the historical version has none', async () => {
      const agentId = `agent_${nanoid()}`;
      await Agent.create({
        id: agentId,
        author: mockReq.user.id,
        name: 'Current Router',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        edges: [{ from: agentId, to: targetAgent.id, edgeType: 'handoff' }],
        versions: [
          {
            name: 'Historical Router',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
          },
        ],
      });

      mockReq.params = { id: agentId };
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      const persisted = await Agent.findOne({ id: agentId }).lean();
      expect(persisted.name).toBe('Historical Router');
      expect(persisted.edges).toEqual([]);
    });

    test('revertAgentVersionHandler should restore accessible historical handoffs', async () => {
      const agentId = `agent_${nanoid()}`;
      const sourceAgent = await Agent.create({
        id: agentId,
        author: mockReq.user.id,
        name: 'Current Router',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        edges: [],
        versions: [
          {
            name: 'Historical Router',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            edges: [{ from: '', to: targetAgent.id, edgeType: 'handoff' }],
          },
        ],
      });
      getResourcePermissionsMap.mockResolvedValueOnce(
        new Map([
          [sourceAgent._id.toString(), PermissionBits.VIEW],
          [targetAgent._id.toString(), PermissionBits.VIEW],
        ]),
      );

      mockReq.params = { id: agentId };
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockRes.status).not.toHaveBeenCalledWith(403);
      const persisted = await Agent.findOne({ id: agentId }).lean();
      expect(persisted.name).toBe('Historical Router');
      expect(persisted.edges).toEqual([{ from: agentId, to: targetAgent.id, edgeType: 'handoff' }]);
    });

    test('revertAgentVersionHandler should return 400 before restoring a missing handoff target', async () => {
      const agentId = `agent_${nanoid()}`;
      const missingTargetId = `agent_${nanoid()}`;
      await Agent.create({
        id: agentId,
        author: mockReq.user.id,
        name: 'Current Router',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        versions: [
          {
            name: 'Stale Historical Router',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            edges: [{ from: agentId, to: missingTargetId, edgeType: 'handoff' }],
          },
        ],
      });

      mockReq.params = { id: agentId };
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'One or more agents referenced in edges do not exist',
        agent_ids: [missingTargetId],
      });
      const persisted = await Agent.findOne({ id: agentId }).lean();
      expect(persisted.name).toBe('Current Router');
    });

    test('revertAgentVersionHandler should return 400 before restoring a missing graph-subagent member', async () => {
      const agentId = `agent_${nanoid()}`;
      const missingMemberId = `agent_${nanoid()}`;
      await Agent.create({
        id: agentId,
        author: mockReq.user.id,
        name: 'Current Graph Parent',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        versions: [
          {
            name: 'Historical Graph Parent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            subagents: {
              enabled: true,
              allowSelf: false,
              graphs: [
                {
                  type: 'missing_team',
                  name: 'Missing team',
                  description: 'Contains a deleted member',
                  agent_ids: [missingMemberId],
                  edges: [],
                  entry_agent_id: missingMemberId,
                  result_agent_id: missingMemberId,
                },
              ],
            },
          },
        ],
      });
      mockReq.config = { endpoints: { agents: { capabilities: ['subagents'] } } };
      mockReq.params = { id: agentId };
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'One or more agents referenced in subagents do not exist',
        agent_ids: [missingMemberId],
      });
      const persisted = await Agent.findOne({ id: agentId }).lean();
      expect(persisted.name).toBe('Current Graph Parent');
    });

    test('revertAgentVersionHandler should return 403 before restoring a restricted handoff target', async () => {
      const agentId = `agent_${nanoid()}`;
      const sourceAgent = await Agent.create({
        id: agentId,
        author: mockReq.user.id,
        name: 'Current Router',
        provider: 'openai',
        model: 'gpt-4',
        tools: [],
        versions: [
          {
            name: 'Restricted Historical Router',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            edges: [{ from: agentId, to: targetAgent.id, edgeType: 'handoff' }],
          },
        ],
      });
      getResourcePermissionsMap.mockResolvedValueOnce(
        new Map([[sourceAgent._id.toString(), PermissionBits.VIEW]]),
      );

      mockReq.params = { id: agentId };
      mockReq.body = { version_index: 0 };

      await revertAgentVersionHandler(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'You do not have access to one or more agents referenced in edges',
        agent_ids: [targetAgent.id],
      });
      const persisted = await Agent.findOne({ id: agentId }).lean();
      expect(persisted.name).toBe('Current Router');
    });

    describe('with a handoff to an agent that now runs on a runtime of its own', () => {
      const refusal = {
        error: 'Agents that run on a runtime of their own cannot be part of handoffs',
      };

      beforeEach(async () => {
        await Agent.updateOne(
          { id: targetAgent.id },
          { $set: { sdk_runtime: { id: 'booking', protocolVersion: 1 } } },
        );
        getResourcePermissionsMap.mockResolvedValueOnce(
          new Map([[targetAgent._id.toString(), PermissionBits.VIEW]]),
        );
        mockReq.body = {};
      });

      test('duplicateAgentHandler should return 400 and create nothing', async () => {
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Router',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          edges: [{ from: agentId, to: targetAgent.id, edgeType: 'handoff' }],
        });
        const before = await Agent.countDocuments();
        mockReq.params = { id: agentId };

        await duplicateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({ ...refusal, agent_ids: [targetAgent.id] });
        expect(await Agent.countDocuments()).toBe(before);
      });

      test('revertAgentVersionHandler should return 400 and restore nothing', async () => {
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Router',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Historical Router',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              edges: [{ from: agentId, to: targetAgent.id, edgeType: 'handoff' }],
            },
          ],
        });
        // The version names its own agent too, so both have to be viewable.
        const source = await Agent.findOne({ id: agentId }).lean();
        getResourcePermissionsMap.mockReset().mockResolvedValue(new Map());
        getResourcePermissionsMap.mockResolvedValueOnce(
          new Map([
            [source._id.toString(), PermissionBits.VIEW],
            [targetAgent._id.toString(), PermissionBits.VIEW],
          ]),
        );
        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({ ...refusal, agent_ids: [targetAgent.id] });
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.name).toBe('Current Router');
      });
    });
  });

  describe('instructionsPrompt access control', () => {
    /** Grants PROMPTGROUP VIEW for every id in `visibleGroupIds`; every other id (and
     *  every other resource type) resolves with no permission, matching the file's
     *  default `getResourcePermissionsMap` behavior. */
    const mockGroupVisibility = (visibleGroupIds) => {
      getResourcePermissionsMap.mockImplementation(async ({ resourceIds }) => {
        const map = new Map();
        for (const id of resourceIds) {
          if (visibleGroupIds.has(id.toString())) {
            map.set(id.toString(), PermissionBits.VIEW);
          }
        }
        return map;
      });
    };

    const createPromptGroupFixture = async (name = 'Fixture Group') => {
      const { group, prompt } = await db.createPromptGroup({
        prompt: { prompt: 'You are a helpful assistant.', type: 'text' },
        group: { name },
        author: mockReq.user.id,
        authorName: 'Fixture Author',
      });
      return { groupId: group._id.toString(), promptId: prompt._id.toString() };
    };

    afterEach(() => {
      getResourcePermissionsMap.mockReset().mockResolvedValue(new Map());
    });

    describe('prompt-management capability', () => {
      test.each(['ADMIN', 'PROMPT_MANAGER_TEST'])(
        'allows %s to link, revise, and view prompts without group ACLs',
        async (role) => {
          mockReq.user.role = role;
          mockReq.user.idOnTheSource = null;
          await db.grantCapability({
            principalType: PrincipalType.ROLE,
            principalId: role,
            capability: SystemCapabilities.MANAGE_PROMPTS,
          });
          if (role !== 'ADMIN') {
            await mongoose.models.Role.findOneAndUpdate(
              { name: role },
              { $set: { [`permissions.${PermissionTypes.PROMPTS}.${Permissions.USE}`]: true } },
              { upsert: true },
            );
          }
          const { groupId, promptId } = await createPromptGroupFixture();
          const productionLink = { source: 'native', groupId, selection: { type: 'production' } };
          mockReq.body = {
            name: 'Manager Linked Agent',
            provider: 'openai',
            model: 'gpt-4',
            instructionsPrompt: productionLink,
          };
          await createAgentHandler(mockReq, mockRes);
          expect(mockRes.status).toHaveBeenCalledWith(201);
          const created = mockRes.json.mock.calls[0][0];
          expect(created.instructionsPrompt).toEqual(productionLink);
          mockRes.json.mockClear();
          mockRes.status.mockClear();
          mockReq.params = { id: created.id };
          const exactLink = { source: 'native', groupId, selection: { type: 'exact', promptId } };
          mockReq.body = { instructionsPrompt: exactLink };
          await updateAgentHandler(mockReq, mockRes);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const updated = mockRes.json.mock.calls[0][0];
          expect(updated.instructionsPrompt).toEqual(exactLink);
          expect(updated).not.toHaveProperty('versions');
          mockRes.json.mockClear();
          await getAgentVersionsHandler(mockReq, mockRes);
          const versions = mockRes.json.mock.calls[0][0];
          expect(versions.some((version) => version.instructionsPrompt?.groupId === groupId)).toBe(
            true,
          );
          expect(versions.every((version) => version.instructionsPrompt?.restricted !== true)).toBe(
            true,
          );
          expect(getResourcePermissionsMap).not.toHaveBeenCalled();
        },
      );
    });

    describe('createAgentHandler', () => {
      test('persists the agent when the linked prompt group is viewable', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };

        mockReq.body = {
          name: 'Prompt-Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt,
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toEqual(instructionsPrompt);
        const persisted = await Agent.findOne({ id: response.id }).lean();
        expect(persisted.instructionsPrompt).toEqual(instructionsPrompt);
      });

      test('returns 403 instructions_prompt_forbidden for a group the creator cannot VIEW', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        mockReq.body = {
          name: 'Attacker Prompt Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(403);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.FORBIDDEN,
        });
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('returns 400 instructions_prompt_unavailable for a selection that does not resolve', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        mockGroupVisibility(new Set([groupId]));
        mockReq.body = {
          name: 'Dangling Prompt Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.UNAVAILABLE,
        });
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('returns 400 instructions_prompt_unavailable when the linked content violates the agent-instructions content policy (but not the prompts policy)', async () => {
        const { group } = await db.createPromptGroup({
          prompt: { prompt: 'Use sk-private-token for requests', type: 'text' },
          group: { name: 'Sensitive Content Group' },
          author: mockReq.user.id,
          authorName: 'Fixture Author',
        });
        const groupId = group._id.toString();
        mockGroupVisibility(new Set([groupId]));
        // Only the agent-instructions policy is active; the prompts-library policy is
        // not, so `resolvePrompt` itself must succeed before this gate applies.
        mockReq.config = {
          filters: {
            agentInstructions: {
              pii: {
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        };
        mockReq.body = {
          name: 'Blocked Prompt Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.UNAVAILABLE,
        });
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('excludes the submitted (now-dead) inline instructions from the save-time scan when a safe link is set', async () => {
        const { groupId } = await createPromptGroupFixture('Create Scan Safe Group');
        mockGroupVisibility(new Set([groupId]));
        mockReq.config = {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        };
        mockReq.body = {
          name: 'Linked At Creation',
          provider: 'openai',
          model: 'gpt-4',
          instructions: 'Use sk-private-token for requests',
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt.groupId).toBe(groupId);
      });
    });

    describe('updateAgentHandler', () => {
      test('preserves a link the editor cannot VIEW when the edit is unrelated', async () => {
        const { groupId } = await createPromptGroupFixture();
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Renamable Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt,
        });
        // No VIEW grant for `groupId`: the editor cannot see the linked group.

        mockReq.params = { id: agent.id };
        mockReq.body = { name: 'Renamed Agent' };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.name).toBe('Renamed Agent');
        expect(persisted.instructionsPrompt).toEqual(instructionsPrompt);
      });

      test("changes to a new link the editor can VIEW, regardless of the previous link's visibility", async () => {
        const { groupId: restrictedGroupId } = await createPromptGroupFixture('Restricted Group');
        const { groupId: nextGroupId } = await createPromptGroupFixture('Next Group');
        mockGroupVisibility(new Set([nextGroupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Restricted Link Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId: restrictedGroupId,
            selection: { type: 'production' },
          },
        });

        mockReq.params = { id: agent.id };
        mockReq.body = {
          instructionsPrompt: {
            source: 'native',
            groupId: nextGroupId,
            selection: { type: 'production' },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt.groupId).toBe(nextGroupId);
      });

      test('removes the link (via $unset) when the update sets it to null', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Removable Link Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        });

        mockReq.params = { id: agent.id };
        mockReq.body = { instructionsPrompt: null };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toBeUndefined();
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
      });

      test('removes the link (via $unset) when the update sets it to null, even without VIEW', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set());
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Removable Link Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        });

        mockReq.params = { id: agent.id };
        mockReq.body = { instructionsPrompt: null };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toBeUndefined();
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
      });

      test('returns 400 instructions_prompt_unavailable for a selection that does not resolve', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        mockGroupVisibility(new Set([groupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'No Link Yet Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
        });

        mockReq.params = { id: agent.id };
        mockReq.body = {
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.UNAVAILABLE,
        });
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
      });

      describe('a linked group that has been deleted', () => {
        test('allows the owner to remove a link to a deleted group (update null) even without VIEW', async () => {
          const { groupId } = await createPromptGroupFixture('Doomed Group');
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Agent With Deleted Link',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructionsPrompt: {
              source: 'native',
              groupId,
              selection: { type: 'production' },
            },
          });
          // The group is deleted (its ACL entries go with it): the owner no
          // longer has VIEW on it. `mockGroupVisibility` is never called with
          // `groupId`, so it stays out of visibility either way.
          await db.deletePromptGroup({ _id: groupId });

          mockReq.params = { id: agent.id };
          mockReq.body = { instructionsPrompt: null };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          const response = mockRes.json.mock.calls[0][0];
          expect(response.instructionsPrompt).toBeUndefined();
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructionsPrompt).toBeUndefined();
        });

        test('allows the owner to replace a link to a deleted group with an accessible one', async () => {
          const { groupId: deletedGroupId } = await createPromptGroupFixture('Doomed Group 2');
          const { groupId: nextGroupId } = await createPromptGroupFixture('Replacement Group');
          mockGroupVisibility(new Set([nextGroupId]));
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Agent With Deleted Link',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructionsPrompt: {
              source: 'native',
              groupId: deletedGroupId,
              selection: { type: 'production' },
            },
          });
          await db.deletePromptGroup({ _id: deletedGroupId });

          mockReq.params = { id: agent.id };
          mockReq.body = {
            instructionsPrompt: {
              source: 'native',
              groupId: nextGroupId,
              selection: { type: 'production' },
            },
          };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructionsPrompt.groupId).toBe(nextGroupId);
        });
      });

      test('sends no versions[] in the PATCH response and redacts an inaccessible link in the history read, without touching the persisted snapshot', async () => {
        const { groupId: restrictedGroupId } = await createPromptGroupFixture(
          'Restricted History Group',
        );
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Agent With History',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Old Linked Name',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: {
                source: 'native',
                groupId: restrictedGroupId,
                selection: { type: 'production' },
              },
            },
          ],
        });
        // No VIEW grant for `restrictedGroupId`.

        mockReq.params = { id: agent.id };
        mockReq.body = { name: 'Agent With History Renamed' };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const response = mockRes.json.mock.calls[0][0];
        expect(response).not.toHaveProperty('versions');
        expect(response.version).toBe(2);
        mockRes.json.mockClear();
        await getAgentVersionsHandler(mockReq, mockRes);
        const versions = mockRes.json.mock.calls[0][0];
        // The agent carries no current link at all, so the redacted snapshot's link
        // cannot match it.
        expect(versions[0].instructionsPrompt).toEqual({
          source: 'native',
          restricted: true,
          matchesCurrent: false,
        });
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.versions[0].instructionsPrompt.groupId).toBe(restrictedGroupId);
      });

      test('keeps a viewable link inside versions[] intact in the history read after a PATCH', async () => {
        const { groupId } = await createPromptGroupFixture('Visible History Group');
        mockGroupVisibility(new Set([groupId]));
        const versionInstructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Agent With Visible History',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Old Linked Name',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: versionInstructionsPrompt,
            },
          ],
        });

        mockReq.params = { id: agent.id };
        mockReq.body = { name: 'Agent With Visible History Renamed' };

        await updateAgentHandler(mockReq, mockRes);

        const response = mockRes.json.mock.calls[0][0];
        expect(response).not.toHaveProperty('versions');
        mockRes.json.mockClear();
        await getAgentVersionsHandler(mockReq, mockRes);
        const versions = mockRes.json.mock.calls[0][0];
        expect(versions[0].instructionsPrompt).toEqual(versionInstructionsPrompt);
      });

      describe('save-time content scan when a link governs the agent', () => {
        const blockedInstructions = 'Use sk-private-token for requests';
        const blockedFilters = {
          agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
        };

        test('excludes the stored (now-dead) inline instructions from the scan when switching to a safe link', async () => {
          const { groupId } = await createPromptGroupFixture('Scan Safe Group');
          mockGroupVisibility(new Set([groupId]));
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Switching Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          mockReq.body = {
            instructions: blockedInstructions,
            instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructionsPrompt.groupId).toBe(groupId);
          // The inline text is stored as submitted; only the scan ignored it.
          expect(persisted.instructions).toBe(blockedInstructions);
        });

        test('still rejects switching back to Inline while the stored inline text is blocked', async () => {
          const { groupId } = await createPromptGroupFixture('Scan Safe Group Two');
          mockGroupVisibility(new Set([groupId]));
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Switching Back Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
            instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          mockReq.body = { instructions: blockedInstructions, instructionsPrompt: null };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(400);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructionsPrompt.groupId).toBe(groupId);
          expect(persisted.instructions).toBe(blockedInstructions);
        });

        test('still rejects blocked inline text on an agent with no link at all', async () => {
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Unlinked Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          mockReq.body = { instructions: blockedInstructions };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(400);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructions).toBeUndefined();
        });

        test('allows a safe partial edit of an unlinked agent even when its stored instructions would fail content policy (regression guard)', async () => {
          // An agent that was never linked has no `previous` link to remove, so an
          // unrelated edit must scan only what the payload sends — never fall back
          // to stored `instructions` the write doesn't touch. Mirrors
          // e2e/specs/mock/content-filters.persisted.spec.ts's "safe partial edits
          // work" scenario.
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Unlinked Agent With Stored Blocked Text',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          mockReq.body = { name: 'Renamed Unlinked Agent' };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.name).toBe('Renamed Unlinked Agent');
          expect(persisted.instructions).toBe(blockedInstructions);
        });

        test('rejects removing a link over stored disallowed inline text the update never resends', async () => {
          const { groupId } = await createPromptGroupFixture('Removal Scan Blocked Group');
          mockGroupVisibility(new Set([groupId]));
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Linked With Dead Text',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
            instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          // Only the link is touched; `instructions` is not resent, so the stored
          // text — never scanned while the link stayed valid — must fall in.
          mockReq.body = { instructionsPrompt: null };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(400);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          // The write never applied: the link and stored text are untouched.
          expect(persisted.instructionsPrompt.groupId).toBe(groupId);
          expect(persisted.instructions).toBe(blockedInstructions);
        });

        test('allows removing a link over stored allowed inline text', async () => {
          const { groupId } = await createPromptGroupFixture('Removal Scan Allowed Group');
          mockGroupVisibility(new Set([groupId]));
          const allowedInstructions = 'Be helpful and concise.';
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Linked With Allowed Text',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: allowedInstructions,
            instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          mockReq.body = { instructionsPrompt: null };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructionsPrompt).toBeUndefined();
          expect(persisted.instructions).toBe(allowedInstructions);
        });

        test('allows removing a link while sending new allowed instructions over stored disallowed text', async () => {
          const { groupId } = await createPromptGroupFixture('Removal Scan Replace Group');
          mockGroupVisibility(new Set([groupId]));
          const newInstructions = 'Be helpful and concise.';
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Linked, Replacing Dead Text',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
            instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };
          mockReq.body = { instructions: newInstructions, instructionsPrompt: null };

          await updateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const persisted = await Agent.findOne({ id: agent.id }).lean();
          expect(persisted.instructionsPrompt).toBeUndefined();
          expect(persisted.instructions).toBe(newInstructions);
        });
      });
    });

    describe('getAgentHandler', () => {
      test('EDIT branch presents a restricted stub for a link the editor cannot VIEW', async () => {
        const { groupId } = await createPromptGroupFixture();
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Restricted View Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { id: agent.id };

        await getAgentExpanded(mockReq, mockRes, jest.fn());

        expect(mockRes.status).toHaveBeenCalledWith(200);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toEqual({ source: 'native', restricted: true });
      });

      test('EDIT branch keeps a visible link intact', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Visible Link Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt,
        });

        mockReq.params = { id: agent.id };

        await getAgentExpanded(mockReq, mockRes, jest.fn());

        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toEqual(instructionsPrompt);
      });

      test('VIEW-only branch never includes instructionsPrompt', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'View Only Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
        });

        mockReq.params = { id: agent.id };

        await getAgentHandler(mockReq, mockRes);

        const response = mockRes.json.mock.calls[0][0];
        expect(response).not.toHaveProperty('instructionsPrompt');
      });
    });

    describe('duplicateAgentHandler', () => {
      test('copies the link for somebody who can VIEW its group', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Source Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt,
        });

        mockReq.params = { id: agent.id };

        await duplicateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const newAgentId = mockRes.json.mock.calls[0][0].agent.id;
        const persisted = await Agent.findOne({ id: newAgentId }).lean();
        expect(persisted.instructionsPrompt).toEqual(instructionsPrompt);
        expect(mockRes.json.mock.calls[0][0]).not.toHaveProperty('instructionsPromptOmitted');
      });

      test("copies without the link and says so when the duplicator can't VIEW the group", async () => {
        const { groupId } = await createPromptGroupFixture();
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Source Agent Two',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructions: 'Saved text',
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        });

        mockReq.params = { id: agent.id };

        await duplicateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPromptOmitted).toBe(true);
        expect(response.agent).not.toHaveProperty('instructionsPrompt');
        const persisted = await Agent.findOne({ id: response.agent.id }).lean();
        expect(persisted).not.toHaveProperty('instructionsPrompt');
        expect(persisted.versions[0]).not.toHaveProperty('instructionsPrompt');
        expect(persisted.instructions).toBe('Saved text');
        const source = await Agent.findOne({ id: agent.id }).lean();
        expect(source.instructionsPrompt.groupId).toBe(groupId);
      });

      test('leaves nothing of the linked prompt in any field of a copy without the link', async () => {
        const { groupId, promptId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        mockReq.body = {
          name: 'Linked Source',
          provider: 'openai',
          model: 'gpt-4',
          instructions: 'Saved text',
          model_parameters: { temperature: 0.5 },
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'exact', promptId },
          },
        };
        await createAgentHandler(mockReq, mockRes);
        const { id } = mockRes.json.mock.calls[0][0];
        mockReq.params = { id };
        mockReq.body = { description: 'Second version' };
        await updateAgentHandler(mockReq, mockRes);
        const source = await Agent.findOne({ id }).lean();
        expect(source.versions).toHaveLength(2);
        expect(JSON.stringify(source)).toContain(groupId);

        mockGroupVisibility(new Set());
        mockRes.json.mockClear();
        mockReq.body = {};
        await duplicateAgentHandler(mockReq, mockRes);

        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPromptOmitted).toBe(true);
        const persisted = await Agent.findOne({ id: response.agent.id }).lean();
        expect(persisted).toMatchObject({
          instructions: 'Saved text',
          model_parameters: { temperature: 0.5 },
        });
        expect(persisted.versions).toHaveLength(1);
        for (const copy of [JSON.stringify(persisted), JSON.stringify(response)]) {
          expect(copy).not.toContain('You are a helpful assistant.');
          expect(copy).not.toContain(groupId);
          expect(copy).not.toContain(promptId);
        }
      });

      test('fails closed (201 with a restricted stub, never a 500) when the post-duplicate ACL lookup fails, and creates exactly one duplicate', async () => {
        const { groupId } = await createPromptGroupFixture();
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Source Agent Three',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt,
        });
        expect(await Agent.countDocuments({})).toBe(1);

        // The duplicate has already been persisted (with its cloned actions and
        // grants) by the time `presentForEditor` runs; a failure here must not
        // surface as a 500 — a client retry on that 500 would create another
        // duplicate against a write that already succeeded.
        getResourcePermissionsMap
          .mockResolvedValueOnce(new Map([[groupId, PermissionBits.VIEW]]))
          .mockImplementation(async () => {
            throw new Error('acl outage');
          });

        mockReq.params = { id: (await Agent.findOne({ name: 'Source Agent Three' })).id };

        await duplicateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        expect(mockRes.status).not.toHaveBeenCalledWith(500);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.agent.instructionsPrompt).toEqual({ source: 'native', restricted: true });
        expect(await Agent.countDocuments({})).toBe(2);
      });

      describe('save-time content scan when a link governs the source agent', () => {
        const blockedInstructions = 'Use sk-private-token for requests';
        const blockedFilters = {
          agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
        };

        test('excludes the copied (dead) inline instructions from the scan when the source is linked', async () => {
          const { groupId } = await createPromptGroupFixture('Duplicate Scan Safe Group');
          mockGroupVisibility(new Set([groupId]));
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Linked Source With Dead Text',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
            instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };

          await duplicateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(201);
          const newAgentId = mockRes.json.mock.calls[0][0].agent.id;
          const persisted = await Agent.findOne({ id: newAgentId }).lean();
          expect(persisted.instructionsPrompt.groupId).toBe(groupId);
          expect(persisted.instructions).toBe(blockedInstructions);
        });

        test('still rejects duplicating an unlinked agent whose inline text is blocked', async () => {
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Unlinked Source With Blocked Text',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructions: blockedInstructions,
          });

          mockReq.config = { filters: blockedFilters };
          mockReq.params = { id: agent.id };

          await duplicateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(400);
          expect(await Agent.countDocuments({})).toBe(1);
        });
      });

      describe('PROMPTS USE on a duplicate', () => {
        /** `getRoleByName` auto-creates a missing system role from defaults (which
         *  grant PROMPTS USE), so a role document must already exist to override it.
         *  Reset after each test so later tests see the auto-created default again. */
        const setPromptsUse = (allowed) =>
          mongoose.models.Role.findOneAndUpdate(
            { name: 'USER' },
            {
              $set: {
                name: 'USER',
                [`permissions.${PermissionTypes.PROMPTS}.${Permissions.USE}`]: allowed,
              },
            },
            { upsert: true },
          );

        afterEach(async () => {
          await mongoose.models.Role.deleteMany({ name: 'USER' });
        });

        test('copies without the link when the duplicator lacks PROMPTS USE', async () => {
          const { groupId } = await createPromptGroupFixture('Duplicate Gate Group');
          mockGroupVisibility(new Set([groupId]));
          const instructionsPrompt = {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          };
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Source Agent For Gated Duplicate',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructionsPrompt,
          });
          await setPromptsUse(false);

          mockReq.params = { id: agent.id };

          await duplicateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(201);
          const response = mockRes.json.mock.calls[0][0];
          expect(response.instructionsPromptOmitted).toBe(true);
          const persisted = await Agent.findOne({ id: response.agent.id }).lean();
          expect(persisted).not.toHaveProperty('instructionsPrompt');
        });

        test('allows duplicating an unlinked agent without PROMPTS USE', async () => {
          const agent = await Agent.create({
            id: `agent_${nanoid()}`,
            author: mockReq.user.id,
            name: 'Unlinked Source For Gated Duplicate',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
          });
          await setPromptsUse(false);

          mockReq.params = { id: agent.id };

          await duplicateAgentHandler(mockReq, mockRes);

          expect(mockRes.status).toHaveBeenCalledWith(201);
          expect(await Agent.countDocuments({})).toBe(2);
        });
      });
    });

    describe('revertAgentVersionHandler', () => {
      test('removes the link when reverting to a version that predates it and the editor can VIEW the current link', async () => {
        const { groupId } = await createPromptGroupFixture();
        mockGroupVisibility(new Set([groupId]));
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Prompt-Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
          versions: [
            {
              name: 'Pre-Link Agent',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
            },
          ],
        });

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.name).toBe('Pre-Link Agent');
        expect(response.instructionsPrompt).toBeUndefined();
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
      });

      test('returns 404 for an out-of-range version_index on a linked agent instead of a 500', async () => {
        const { groupId } = await createPromptGroupFixture();
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Prompt-Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
          versions: [
            {
              name: 'Pre-Link Agent',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
            },
          ],
        });

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 99 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
        expect(mockRes.json).toHaveBeenCalledWith({ error: 'Version 99 not found' });
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toEqual({
          source: 'native',
          groupId,
          selection: { type: 'production' },
        });
      });

      test('removes the current link via revert even though the editor cannot VIEW it', async () => {
        const { groupId } = await createPromptGroupFixture();
        // No VIEW grant for `groupId`: the editor cannot see the currently linked group.
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Prompt-Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId,
            selection: { type: 'production' },
          },
          versions: [
            {
              name: 'Pre-Link Agent',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
            },
          ],
        });

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.name).toBe('Pre-Link Agent');
        expect(persisted.instructionsPrompt).toBeUndefined();
      });

      test.each([
        ['cannot VIEW its group', false, true],
        ['lacks PROMPTS USE', true, false],
      ])(
        'refuses a version whose link differs when the editor %s',
        async (_reason, visible, usable) => {
          const { groupId } = await createPromptGroupFixture();
          mockGroupVisibility(new Set(visible ? [groupId] : []));
          await mongoose.models.Role.findOneAndUpdate(
            { name: 'USER' },
            { $set: { [`permissions.${PermissionTypes.PROMPTS}.${Permissions.USE}`]: usable } },
            { upsert: true },
          );
          const agentId = `agent_${nanoid()}`;
          await Agent.create({
            id: agentId,
            author: mockReq.user.id,
            name: 'Current Unlinked Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            versions: [
              {
                name: 'Linked Snapshot',
                provider: 'openai',
                model: 'gpt-4',
                tools: [],
                instructionsPrompt: {
                  source: 'native',
                  groupId,
                  selection: { type: 'production' },
                },
              },
            ],
          });

          mockReq.params = { id: agentId };
          mockReq.body = { version_index: 0 };

          await revertAgentVersionHandler(mockReq, mockRes);
          await mongoose.models.Role.deleteMany({ name: 'USER' });

          expect(mockRes.status).toHaveBeenCalledWith(403);
          expect(mockRes.json).toHaveBeenCalledWith({
            error: expect.any(String),
            code: InstructionsPromptErrorCode.FORBIDDEN,
          });
          const persisted = await Agent.findOne({ id: agentId }).lean();
          expect(persisted.name).toBe('Current Unlinked Agent');
          expect(persisted).not.toHaveProperty('instructionsPrompt');
          expect(persisted.versions).toHaveLength(1);
        },
      );

      test('reverts successfully when the snapshot link is accessible, even though it no longer resolves', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        mockGroupVisibility(new Set([groupId]));
        // No prompt group document exists for `groupId`: the snapshot's selection cannot
        // resolve. A revert still applies — a stale revision continues without
        // instructions at runtime rather than rejecting the write.
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Unlinked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Dangling Snapshot',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: {
                source: 'native',
                groupId,
                selection: { type: 'production' },
              },
            },
          ],
        });

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.name).toBe('Dangling Snapshot');
        expect(response.instructionsPrompt).toEqual({
          source: 'native',
          groupId,
          selection: { type: 'production' },
        });
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt.groupId).toBe(groupId);
      });

      test('reverts successfully when the snapshot link equals the current link, even without VIEW', async () => {
        const { groupId } = await createPromptGroupFixture();
        // No VIEW grant for `groupId`, but the snapshot's link is identical to the
        // current one, so this is not a change the access check needs to gate.
        const agentId = `agent_${nanoid()}`;
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Prompt-Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt,
          versions: [
            {
              name: 'Same-Link Snapshot',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt,
            },
          ],
        });

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.name).toBe('Same-Link Snapshot');
        // Not visible, so still presented as a restricted stub in the response.
        expect(response.instructionsPrompt).toEqual({ source: 'native', restricted: true });
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toEqual(instructionsPrompt);
      });

      describe('a linked group that has been deleted', () => {
        test('allows a revert that moves away from a deleted-group link, even without VIEW', async () => {
          const { groupId } = await createPromptGroupFixture('Doomed Current Link');
          const agentId = `agent_${nanoid()}`;
          await Agent.create({
            id: agentId,
            author: mockReq.user.id,
            name: 'Current Deleted-Link Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            instructionsPrompt: {
              source: 'native',
              groupId,
              selection: { type: 'production' },
            },
            versions: [
              {
                name: 'Pre-Link Agent',
                provider: 'openai',
                model: 'gpt-4',
                tools: [],
              },
            ],
          });
          await db.deletePromptGroup({ _id: groupId });

          mockReq.params = { id: agentId };
          mockReq.body = { version_index: 0 };

          await revertAgentVersionHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const response = mockRes.json.mock.calls[0][0];
          expect(response.name).toBe('Pre-Link Agent');
          expect(response.instructionsPrompt).toBeUndefined();
          const persisted = await Agent.findOne({ id: agentId }).lean();
          expect(persisted.instructionsPrompt).toBeUndefined();
        });

        test('allows a revert onto a version linking a deleted group', async () => {
          const { groupId } = await createPromptGroupFixture('Doomed Snapshot Link');
          const agentId = `agent_${nanoid()}`;
          await Agent.create({
            id: agentId,
            author: mockReq.user.id,
            name: 'Current Unlinked Agent',
            provider: 'openai',
            model: 'gpt-4',
            tools: [],
            versions: [
              {
                name: 'Deleted-Link Snapshot',
                provider: 'openai',
                model: 'gpt-4',
                tools: [],
                instructionsPrompt: {
                  source: 'native',
                  groupId,
                  selection: { type: 'production' },
                },
              },
            ],
          });
          await db.deletePromptGroup({ _id: groupId });

          mockReq.params = { id: agentId };
          mockReq.body = { version_index: 0 };

          await revertAgentVersionHandler(mockReq, mockRes);

          expect(mockRes.status).not.toHaveBeenCalledWith(400);
          expect(mockRes.status).not.toHaveBeenCalledWith(403);
          const response = mockRes.json.mock.calls[0][0];
          expect(response.name).toBe('Deleted-Link Snapshot');
          // The group's ACL entries went with it, so it reads as not-visible and is
          // stubbed the same as any other hidden group — redaction has no separate
          // existence check.
          expect(response.instructionsPrompt).toEqual({ source: 'native', restricted: true });
          const persisted = await Agent.findOne({ id: agentId }).lean();
          expect(persisted.instructionsPrompt.groupId).toBe(groupId);
        });
      });

      test("excludes the reverted snapshot's dead inline instructions from the scan when the snapshot's own link is valid", async () => {
        const { groupId } = await createPromptGroupFixture('Revert Scan Safe Group');
        mockGroupVisibility(new Set([groupId]));
        const blockedInstructions = 'Use sk-private-token for requests';
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Unlinked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Linked Snapshot',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructions: blockedInstructions,
              instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
            },
          ],
        });

        mockReq.config = {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        };
        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt.groupId).toBe(groupId);
        expect(persisted.instructions).toBe(blockedInstructions);
      });

      test('rejects a revert that removes the current link, landing on a snapshot whose own stored inline text is blocked', async () => {
        const { groupId } = await createPromptGroupFixture('Revert Removal Scan Group');
        mockGroupVisibility(new Set([groupId]));
        const blockedInstructions = 'Use sk-private-token for requests';
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Currently Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          versions: [
            {
              name: 'Pre-Link Snapshot With Dead Text',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructions: blockedInstructions,
            },
          ],
        });

        mockReq.config = {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        };
        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        const persisted = await Agent.findOne({ id: agentId }).lean();
        // The revert never applied: the current link and the snapshot are untouched.
        expect(persisted.instructionsPrompt.groupId).toBe(groupId);
        expect(persisted.versions[0].instructions).toBe(blockedInstructions);
      });

      test("rejects a revert that removes the current link, landing on a snapshot that omits instructions, by scanning the agent's current stored text", async () => {
        const { groupId } = await createPromptGroupFixture('Revert Fallback Scan Group');
        mockGroupVisibility(new Set([groupId]));
        const blockedInstructions = 'Use sk-private-token for requests';
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Currently Linked Agent With Dead Text',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructions: blockedInstructions,
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          versions: [
            {
              name: 'Unlinked Snapshot Without Instructions',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
            },
          ],
        });

        mockReq.config = {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        };
        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        const response = mockRes.json.mock.calls[0][0];
        expect(response).toEqual(
          expect.objectContaining({
            error: 'content_filter_block',
            source: 'agent_instruction',
            field: 'instructions',
          }),
        );
        const persisted = await Agent.findOne({ id: agentId }).lean();
        // The revert never applied: the current link and stored text are untouched.
        expect(persisted.instructionsPrompt.groupId).toBe(groupId);
        expect(persisted.instructions).toBe(blockedInstructions);
      });

      test("allows a revert that removes the current link, landing on a snapshot that omits instructions, when the agent's current stored text is allowed", async () => {
        const { groupId } = await createPromptGroupFixture('Revert Fallback Allowed Group');
        mockGroupVisibility(new Set([groupId]));
        const allowedInstructions = 'Current allowed instructions';
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Currently Linked Agent With Allowed Text',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructions: allowedInstructions,
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
          versions: [
            {
              name: 'Unlinked Snapshot Without Instructions',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
            },
          ],
        });

        mockReq.config = {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        };
        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
        expect(persisted.instructions).toBe(allowedInstructions);
      });

      test('leaves a never-linked revert unaffected by the fallback: no link to remove, so the base behavior (scan only what the snapshot sends) still applies', async () => {
        const blockedInstructions = 'Use sk-private-token for requests';
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Never-Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructions: blockedInstructions,
          versions: [
            {
              name: 'Snapshot Without Instructions',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
            },
          ],
        });

        mockReq.config = {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        };
        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        const persisted = await Agent.findOne({ id: agentId }).lean();
        // Unaffected by the fallback: no link to remove, so the stored text was
        // never a candidate for the scan.
        expect(persisted.instructions).toBe(blockedInstructions);
      });
    });

    describe('getAgentVersionsHandler', () => {
      test('redacts an inaccessible link in a version snapshot', async () => {
        const { groupId } = await createPromptGroupFixture('Versions Endpoint Restricted Group');
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Versioned Prompt Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Old Linked Name',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: {
                source: 'native',
                groupId,
                selection: { type: 'production' },
              },
            },
          ],
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { id: agent.id };

        await getAgentVersionsHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        const versions = mockRes.json.mock.calls[0][0];
        // The agent carries no current link at all, so the redacted snapshot's link
        // cannot match it.
        expect(versions[0].instructionsPrompt).toEqual({
          source: 'native',
          restricted: true,
          matchesCurrent: false,
        });
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.versions[0].instructionsPrompt.groupId).toBe(groupId);
      });

      test('keeps a viewable link in a version snapshot intact', async () => {
        const { groupId } = await createPromptGroupFixture('Versions Endpoint Visible Group');
        mockGroupVisibility(new Set([groupId]));
        const versionInstructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Versioned Prompt Agent Visible',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Old Linked Name',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: versionInstructionsPrompt,
            },
          ],
        });

        mockReq.params = { id: agent.id };

        await getAgentVersionsHandler(mockReq, mockRes);

        const versions = mockRes.json.mock.calls[0][0];
        expect(versions[0].instructionsPrompt).toEqual(versionInstructionsPrompt);
      });

      test("flags a redacted version stub as matchesCurrent against the agent's own hidden current link", async () => {
        const { groupId } = await createPromptGroupFixture('Hidden Current Group');
        const { groupId: otherGroupId } = await createPromptGroupFixture('Hidden Other Group');
        const currentInstructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Hidden Current Link Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: currentInstructionsPrompt,
          versions: [
            {
              name: 'Same Link Version',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: { ...currentInstructionsPrompt },
            },
            {
              name: 'Different Link Version',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: {
                source: 'native',
                groupId: otherGroupId,
                selection: { type: 'production' },
              },
            },
          ],
        });
        // No VIEW grant for either `groupId` or `otherGroupId`: both the current link
        // and every version's link are hidden from this editor.

        mockReq.params = { id: agent.id };

        await getAgentVersionsHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        const versions = mockRes.json.mock.calls[0][0];
        expect(versions[0].instructionsPrompt).toEqual({
          source: 'native',
          restricted: true,
          matchesCurrent: true,
        });
        expect(versions[1].instructionsPrompt).toEqual({
          source: 'native',
          restricted: true,
          matchesCurrent: false,
        });
      });
    });

    describe('uploadAgentAvatarHandler', () => {
      const createTempAvatarFile = () => {
        const filePath = path.join(os.tmpdir(), `avatar-${nanoid()}.png`);
        fs.writeFileSync(filePath, 'fake-image-bytes');
        return filePath;
      };

      beforeEach(() => {
        mockReq.config = {};
        getStrategyFunctions.mockReturnValue({
          processAvatar: jest.fn().mockResolvedValue('https://cdn.example/avatar.png'),
          deleteFile: jest.fn(),
        });
        resizeAvatar.mockResolvedValue(Buffer.from('resized'));
      });

      afterEach(() => {
        if (mockReq.file?.path) fs.rmSync(mockReq.file.path, { force: true });
      });

      test.each([{}, { conversation_starters: ['Summer'] }])(
        'saves a replacement picture in one version with changes %j',
        async (changes) => {
          const agent = await db.createAgent({
            id: `agent_${nanoid()}`,
            author: new mongoose.Types.ObjectId(),
            name: 'Garden',
            provider: 'openAI',
            model: 'gpt-4',
            avatar: { source: 'local', filepath: '/images/old.png' },
          });
          mockReq.params = { id: agent.id };
          mockReq.file = { path: createTempAvatarFile(), originalname: 'garden.png' };
          mockReq.body = { agent: JSON.stringify(changes) };
          await authorizeUpdate(mockReq, mockRes, () => updateWithAvatar(mockReq, mockRes));
          const stored = await Agent.findOne({ id: agent.id }).lean();
          expect(stored.versions).toHaveLength(2);
          expect(stored.versions[0].avatar.filepath).toBe('/images/old.png');
          expect(stored.versions[1]).toMatchObject({
            avatar: { filepath: 'https://cdn.example/avatar.png' },
            ...changes,
          });
          expect(String(stored.versions[1].updatedBy)).toBe(String(mockReq.user.id));
          expect(stored.avatar).toEqual(stored.versions[1].avatar);
        },
      );

      test('redacts an inaccessible link inside versions[] in the avatar-upload response', async () => {
        const { groupId } = await createPromptGroupFixture('Avatar History Restricted Group');
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Avatar Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Old Linked Name',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: {
                source: 'native',
                groupId,
                selection: { type: 'production' },
              },
            },
          ],
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { agent_id: agent.id };
        mockReq.file = { path: createTempAvatarFile(), originalname: 'avatar.png' };

        await uploadAgentAvatarHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const response = mockRes.json.mock.calls[0][0];
        // The agent carries no current link at all, so the redacted snapshot's link
        // cannot match it.
        expect(response.versions[0].instructionsPrompt).toEqual({
          source: 'native',
          restricted: true,
          matchesCurrent: false,
        });
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.versions[0].instructionsPrompt.groupId).toBe(groupId);
      });

      test('keeps a viewable top-level link intact in the avatar-upload response', async () => {
        const { groupId } = await createPromptGroupFixture('Avatar Visible Group');
        mockGroupVisibility(new Set([groupId]));
        const instructionsPrompt = {
          source: 'native',
          groupId,
          selection: { type: 'production' },
        };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Avatar Agent Visible',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt,
        });

        mockReq.params = { agent_id: agent.id };
        mockReq.file = { path: createTempAvatarFile(), originalname: 'avatar.png' };

        await uploadAgentAvatarHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toEqual(instructionsPrompt);
      });

      test('a duplicate and a restored version keep their own readable pictures', async () => {
        const {
          saveLocalBuffer,
          avatarFileName,
          createLocalFileDeleter,
        } = require('@librechat/api');
        const { getLocalFileStream } = require('~/server/services/Files/Local/crud');
        const publicPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pictures-'));
        const paths = { publicPath, imageOutput: path.join(publicPath, 'images') };
        mockReq.config = { paths };
        const processAvatar = ({ userId, agentId, buffer }) =>
          saveLocalBuffer({ paths, userId, buffer, fileName: avatarFileName(agentId, 'png') });
        getStrategyFunctions.mockReturnValue({
          processAvatar,
          getDownloadStream: getLocalFileStream,
          deleteFile: createLocalFileDeleter({ deleteRagFile: async () => true, logger: console }),
        });
        const read = (url) => fs.promises.readFile(path.join(publicPath, url), 'utf8');
        try {
          const id = `agent_${nanoid()}`;
          const filepath = await processAvatar({
            userId: mockReq.user.id,
            agentId: id,
            buffer: Buffer.from('spring'),
          });
          await db.createAgent({
            id,
            name: 'Spring',
            author: mockReq.user.id,
            provider: 'openAI',
            model: 'gpt-4',
            avatar: { source: 'local', filepath },
          });
          mockReq.params = { id, agent_id: id };
          resizeAvatar.mockImplementationOnce(async ({ input }) => input);
          await duplicateAgentHandler(mockReq, mockRes);
          const copy = mockRes.json.mock.calls[0][0].agent;
          expect(copy.avatar.filepath).toContain(`agent-${copy.id}-avatar-`);
          mockReq.file = { path: createTempAvatarFile(), originalname: 'summer.png' };
          await uploadAgentAvatarHandler(mockReq, mockRes);
          const current = await db.getAgent({ id });
          expect(await read(current.avatar.filepath)).toBe('resized');
          expect(await read(copy.avatar.filepath)).toBe('spring');
          mockReq.body = { version_index: 0 };
          await revertAgentVersionHandler(mockReq, mockRes);
          const restored = await db.getAgent({ id });
          expect(restored.avatar.filepath).toBe(filepath);
          expect(await read(filepath)).toBe('spring');

          await fs.promises.unlink(path.join(publicPath, filepath));
          mockRes.json.mockClear();
          await duplicateAgentHandler(mockReq, mockRes);
          expect(mockRes.status).toHaveBeenLastCalledWith(201);
          expect(mockRes.json.mock.calls[0][0].agent.avatar).toBeNull();
        } finally {
          await fs.promises.rm(publicPath, { recursive: true, force: true });
        }
      });

      test('restores other fields when a historical picture has already gone', async () => {
        const id = `agent_${nanoid()}`;
        const avatar = { source: 'local', filepath: `/images/user-1/agent-${id}-avatar-2.png` };
        await Agent.create({
          id,
          name: 'Summer',
          author: mockReq.user.id,
          provider: 'openAI',
          model: 'gpt-4',
          avatar,
          versions: [
            {
              name: 'Spring',
              avatar: { ...avatar, filepath: avatar.filepath.replace('2.png', '1.png') },
            },
          ],
        });
        mockReq.config.paths = { publicPath: os.tmpdir() };
        mockReq.params = { id };
        mockReq.body = { version_index: 0 };
        await revertAgentVersionHandler(mockReq, mockRes);
        expect(await db.getAgent({ id })).toMatchObject({ name: 'Spring', avatar });
      });

      test('keeps the previous avatar and removes the replacement when persisting the agent fails', async () => {
        const db = require('~/models');
        const oldAvatar = {
          filepath: '/images/user-1/agent-a1-avatar-1000.png?manual=false',
          source: FileSources.local,
        };
        const newAvatarUrl = '/images/user-1/agent-a1-avatar-2000.png?manual=false';
        const deleteFile = jest.fn().mockResolvedValue(undefined);
        const processAvatar = jest.fn().mockResolvedValue(newAvatarUrl);
        getStrategyFunctions.mockReturnValue({ processAvatar, deleteFile });

        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Avatar Persist Failure Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          avatar: oldAvatar,
        });
        const updateSpy = jest
          .spyOn(db, 'updateAgent')
          .mockRejectedValueOnce(new Error('database write failed'));
        const getAgentSpy = jest.spyOn(db, 'getAgent');

        mockReq.params = { agent_id: agent.id };
        mockReq.file = { path: createTempAvatarFile(), originalname: 'avatar.png' };

        try {
          await uploadAgentAvatarHandler(mockReq, mockRes);
          expect(getAgentSpy).toHaveBeenCalledWith(
            { id: agent.id },
            { avatar: 1, 'versions.avatar': 1 },
            { primary: true },
          );
        } finally {
          updateSpy.mockRestore();
          getAgentSpy.mockRestore();
        }

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(deleteFile).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ filepath: oldAvatar.filepath }),
        );
        expect(deleteFile).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ filepath: newAvatarUrl }),
        );
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.avatar).toEqual(oldAvatar);
      });
    });

    describe('role gate (PROMPTS USE)', () => {
      /** `getRoleByName` auto-creates a missing system role from defaults (which grant
       *  PROMPTS USE), so a role document must already exist to override it. Resets
       *  after each test so later tests see the auto-created default again. */
      const setPromptsUse = (allowed) =>
        mongoose.models.Role.findOneAndUpdate(
          { name: 'USER' },
          {
            $set: {
              name: 'USER',
              [`permissions.${PermissionTypes.PROMPTS}.${Permissions.USE}`]: allowed,
            },
          },
          { upsert: true },
        );

      afterEach(async () => {
        await mongoose.models.Role.deleteMany({ name: 'USER' });
      });

      test('returns 403 instructions_prompt_forbidden for a new link when the role lacks PROMPTS USE', async () => {
        const { groupId } = await createPromptGroupFixture('Role Gate New Link Group');
        mockGroupVisibility(new Set([groupId]));
        await setPromptsUse(false);

        mockReq.body = {
          name: 'No Prompts Permission Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(403);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.FORBIDDEN,
        });
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('returns 403 instructions_prompt_forbidden when changing to a different link and the role lacks PROMPTS USE', async () => {
        const { groupId: currentGroupId } =
          await createPromptGroupFixture('Role Gate Current Group');
        const { groupId: nextGroupId } = await createPromptGroupFixture('Role Gate Next Group');
        mockGroupVisibility(new Set([currentGroupId, nextGroupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Currently Linked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId: currentGroupId,
            selection: { type: 'production' },
          },
        });
        await setPromptsUse(false);

        mockReq.params = { id: agent.id };
        mockReq.body = {
          instructionsPrompt: {
            source: 'native',
            groupId: nextGroupId,
            selection: { type: 'production' },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(403);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.FORBIDDEN,
        });
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt.groupId).toBe(currentGroupId);
      });

      test('still allows removing a link when the role lacks PROMPTS USE', async () => {
        const { groupId } = await createPromptGroupFixture('Role Gate Removal Group');
        mockGroupVisibility(new Set([groupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Linked Agent For Removal',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        });
        await setPromptsUse(false);

        mockReq.params = { id: agent.id };
        mockReq.body = { instructionsPrompt: null };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
      });

      test('still allows an unrelated edit that leaves an inaccessible-role link untouched', async () => {
        const { groupId } = await createPromptGroupFixture('Role Gate Unrelated Edit Group');
        mockGroupVisibility(new Set([groupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Linked Agent For Unrelated Edit',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        });
        await setPromptsUse(false);

        mockReq.params = { id: agent.id };
        mockReq.body = { name: 'Renamed Without Prompts Permission' };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.name).toBe('Renamed Without Prompts Permission');
        expect(persisted.instructionsPrompt.groupId).toBe(groupId);
      });
    });

    describe('unexpected validation failures (500)', () => {
      /** Every case below forces the ACL lookup `checkInstructionsPromptWrite` calls
       *  (via `validateLinkWrite`, for create/update) to throw, and asserts the
       *  handler sends only the fixed, safe body: never the thrown message, and
       *  nothing is created or persisted. Duplicate and revert run their own check,
       *  `canCarryLink`, before they write. `presentForEditor`'s fail-closed behavior
       *  (stub, never 500) is covered under `duplicateAgentHandler` above. */
      const outageMessage = 'outage detail that must never reach the client';

      test('createAgentHandler returns the fixed 500 when the ACL lookup throws and creates nothing', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        getResourcePermissionsMap.mockImplementation(async () => {
          throw new Error(outageMessage);
        });

        mockReq.body = {
          name: 'Validation Failure Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: 'Unable to validate the linked prompt',
          code: InstructionsPromptErrorCode.VALIDATION_FAILED,
        });
        expect(mockRes.json).not.toHaveBeenCalledWith(
          expect.objectContaining({ error: expect.stringContaining(outageMessage) }),
        );
        expect(await Agent.countDocuments({})).toBe(0);
      });

      test('updateAgentHandler returns the fixed 500 when the ACL lookup throws and persists nothing', async () => {
        const { groupId: currentGroupId } = await createPromptGroupFixture(
          'Validation Failure Current Group',
        );
        const { groupId: nextGroupId } = await createPromptGroupFixture(
          'Validation Failure Next Group',
        );
        mockGroupVisibility(new Set([currentGroupId, nextGroupId]));
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Agent Pending Validation Failure',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: {
            source: 'native',
            groupId: currentGroupId,
            selection: { type: 'production' },
          },
        });

        getResourcePermissionsMap.mockImplementation(async () => {
          throw new Error(outageMessage);
        });

        mockReq.params = { id: agent.id };
        mockReq.body = {
          instructionsPrompt: {
            source: 'native',
            groupId: nextGroupId,
            selection: { type: 'production' },
          },
        };

        await updateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: 'Unable to validate the linked prompt',
          code: InstructionsPromptErrorCode.VALIDATION_FAILED,
        });
        expect(mockRes.json).not.toHaveBeenCalledWith(
          expect.objectContaining({ error: expect.stringContaining(outageMessage) }),
        );
        const persisted = await Agent.findOne({ id: agent.id }).lean();
        expect(persisted.instructionsPrompt.groupId).toBe(currentGroupId);
      });

      test('revertAgentVersionHandler returns the fixed 500 when the ACL lookup throws and restores nothing', async () => {
        const { groupId } = await createPromptGroupFixture('Validation Failure Revert Group');
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Unlinked Agent For Validation Failure',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Pre-Link Snapshot',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
            },
          ],
        });

        getResourcePermissionsMap.mockImplementation(async () => {
          throw new Error(outageMessage);
        });

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.not.stringContaining(outageMessage),
          code: InstructionsPromptErrorCode.VALIDATION_FAILED,
        });
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.name).toBe('Current Unlinked Agent For Validation Failure');
        expect(persisted).not.toHaveProperty('instructionsPrompt');
      });

      test('duplicateAgentHandler returns the fixed 500 when the ACL lookup throws and creates nothing', async () => {
        const { groupId } = await createPromptGroupFixture('Validation Failure Duplicate Group');
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Source Agent For Validation Failure',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        });

        getResourcePermissionsMap.mockImplementation(async () => {
          throw new Error(outageMessage);
        });

        mockReq.params = { id: agent.id };

        await duplicateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.not.stringContaining(outageMessage),
          code: InstructionsPromptErrorCode.VALIDATION_FAILED,
        });
        expect(await Agent.countDocuments({})).toBe(1);
      });
    });

    describe('Langfuse links', () => {
      /** Restored individually so sibling describe blocks' spies survive `afterEach`. */
      let activeSpies = [];

      /** Stubs the Langfuse resolve result; the real adapter dispatch is out of scope here. */
      const stubLangfuseResolve = (overrides = {}) => {
        const spy = jest.spyOn(promptService, 'resolvePrompt').mockResolvedValue({
          ok: true,
          value: {
            source: 'langfuse',
            prompt: 'You are a Langfuse-linked assistant.',
            type: 'text',
            version: 1,
            labels: ['production'],
            ...overrides,
          },
        });
        activeSpies.push(spy);
        return spy;
      };

      /** Spies on global `fetch` only to assert the Langfuse adapter never calls it. */
      const spyOnLangfuseFetch = () => {
        const spy = jest.spyOn(global, 'fetch');
        activeSpies.push(spy);
        return spy;
      };

      const switchOn = () => {
        mockReq.config = {
          endpoints: { agents: { linkedInstructions: { langfuse: { enabled: true } } } },
        };
      };

      afterEach(() => {
        activeSpies.forEach((spy) => spy.mockRestore());
        activeSpies = [];
      });

      test('returns 400 instructions_prompt_unavailable for a new Langfuse link while the switch is off', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        mockGroupVisibility(new Set([groupId]));
        mockReq.body = {
          name: 'Switch Off Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: { source: 'langfuse', groupId, selection: { type: 'production' } },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.UNAVAILABLE,
        });
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('allows re-saving the unchanged Langfuse link, and switching it to inline, while the switch is off', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        mockGroupVisibility(new Set([groupId]));
        const link = { source: 'langfuse', groupId, selection: { type: 'production' } };
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Previously Linked Langfuse Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: link,
        });

        mockReq.params = { id: agentId };
        mockReq.body = { instructionsPrompt: link };
        await updateAgentHandler(mockReq, mockRes);
        // `updateAgentHandler` only calls `res.status` on error, so no call means success.
        expect(mockRes.status).not.toHaveBeenCalled();
        const resaved = mockRes.json.mock.calls[0][0];
        expect(resaved.instructionsPrompt).toEqual(link);
        let persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toEqual(link);

        mockRes.json.mockClear();
        mockRes.status.mockClear();
        mockReq.body = { instructionsPrompt: null, instructions: 'Inline now.' };
        await updateAgentHandler(mockReq, mockRes);
        expect(mockRes.status).not.toHaveBeenCalled();
        const updated = mockRes.json.mock.calls[0][0];
        expect(updated.instructionsPrompt).toBeUndefined();
        persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toBeUndefined();
        expect(persisted.instructions).toBe('Inline now.');
      });

      test('persists a new Langfuse link once the switch is on, using the stubbed resolve', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        const link = { source: 'langfuse', groupId, selection: { type: 'exact', version: 4 } };
        const resolveSpy = stubLangfuseResolve({ groupId, version: 4 });
        switchOn();
        mockGroupVisibility(new Set([groupId]));
        mockReq.body = {
          name: 'Langfuse Version Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: link,
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const created = mockRes.json.mock.calls[0][0];
        expect(created.instructionsPrompt).toEqual(link);
        const persisted = await Agent.findOne({ id: created.id }).lean();
        expect(persisted.instructionsPrompt).toEqual(link);
        expect(resolveSpy).toHaveBeenCalledWith(
          expect.objectContaining({ groupId, source: 'langfuse' }),
        );
      });

      test('returns 400 instructions_prompt_unavailable for a native link to a real Langfuse group, with no Langfuse network call', async () => {
        // Real group and resolver: rejected on the group's recorded source before any Langfuse call.
        const { _id: groupId } = await db.createLangfusePromptGroup({
          name: 'Mismatched Source Group',
          author: mockReq.user.id,
          authorName: 'Fixture Author',
          sourceDestination: 'env',
          sourceProjectId: 'mismatch-project',
          sourcePromptName: 'mismatch-prompt',
        });
        const fetchSpy = spyOnLangfuseFetch();
        mockGroupVisibility(new Set([groupId]));
        mockReq.body = {
          name: 'Mismatched Source Agent',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: { source: 'native', groupId, selection: { type: 'production' } },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.UNAVAILABLE,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('returns 400 instructions_prompt_unavailable for a Langfuse link to a real native group while the switch is on, with no Langfuse network call', async () => {
        const { groupId } = await createPromptGroupFixture('Native Group For Langfuse Mismatch');
        const fetchSpy = spyOnLangfuseFetch();
        switchOn();
        mockGroupVisibility(new Set([groupId]));
        mockReq.body = {
          name: 'Langfuse Link To Native Group',
          provider: 'openai',
          model: 'gpt-4',
          instructionsPrompt: { source: 'langfuse', groupId, selection: { type: 'production' } },
        };

        await createAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: expect.any(String),
          code: InstructionsPromptErrorCode.UNAVAILABLE,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(await Agent.countDocuments()).toBe(0);
      });

      test('duplicateAgentHandler keeps the Langfuse link of a deleted group and presents it with its own source when restricted', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        const link = { source: 'langfuse', groupId, selection: { type: 'production' } };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Langfuse Source Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: link,
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { id: agent.id };

        await duplicateAgentHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.agent.instructionsPrompt).toEqual({ source: 'langfuse', restricted: true });
        const persisted = await Agent.findOne({ id: response.agent.id }).lean();
        expect(persisted.instructionsPrompt).toEqual(link);
      });

      test('revertAgentVersionHandler restores the Langfuse link of a deleted group and presents it with its own source when restricted', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        const link = { source: 'langfuse', groupId, selection: { type: 'exact', version: 2 } };
        const agentId = `agent_${nanoid()}`;
        await Agent.create({
          id: agentId,
          author: mockReq.user.id,
          name: 'Current Unlinked Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Langfuse-Linked Snapshot',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: link,
            },
          ],
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { id: agentId };
        mockReq.body = { version_index: 0 };

        await revertAgentVersionHandler(mockReq, mockRes);

        expect(mockRes.status).not.toHaveBeenCalledWith(403);
        expect(mockRes.status).not.toHaveBeenCalledWith(400);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.name).toBe('Langfuse-Linked Snapshot');
        expect(response.instructionsPrompt).toEqual({ source: 'langfuse', restricted: true });
        const persisted = await Agent.findOne({ id: agentId }).lean();
        expect(persisted.instructionsPrompt).toEqual(link);
      });

      test('getAgentHandler EDIT branch presents a restricted stub for a Langfuse link the editor cannot VIEW', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        const link = { source: 'langfuse', groupId, selection: { type: 'production' } };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Restricted Langfuse Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          instructionsPrompt: link,
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { id: agent.id };

        await getAgentExpanded(mockReq, mockRes, jest.fn());

        expect(mockRes.status).toHaveBeenCalledWith(200);
        const response = mockRes.json.mock.calls[0][0];
        expect(response.instructionsPrompt).toEqual({ source: 'langfuse', restricted: true });
      });

      test('getAgentVersionsHandler redacts an inaccessible Langfuse link in a version snapshot', async () => {
        const groupId = new mongoose.Types.ObjectId().toString();
        const link = { source: 'langfuse', groupId, selection: { type: 'production' } };
        const agent = await Agent.create({
          id: `agent_${nanoid()}`,
          author: mockReq.user.id,
          name: 'Langfuse Version History Agent',
          provider: 'openai',
          model: 'gpt-4',
          tools: [],
          versions: [
            {
              name: 'Old Linked Name',
              provider: 'openai',
              model: 'gpt-4',
              tools: [],
              instructionsPrompt: link,
            },
          ],
        });
        // No VIEW grant for `groupId`.

        mockReq.params = { id: agent.id };

        await getAgentVersionsHandler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        const versions = mockRes.json.mock.calls[0][0];
        expect(versions[0].instructionsPrompt).toEqual({
          source: 'langfuse',
          restricted: true,
          matchesCurrent: false,
        });
      });
    });
  });
});
