const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const Ajv2020 = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, tenantStorage } = require('@librechat/data-schemas');
const {
  EModelEndpoint,
  EToolResources,
  PermissionTypes,
  Permissions,
  SystemRoles,
} = require('librechat-data-provider');
const {
  ErrorController,
  createAgentManagementAuth,
  createAgentManagementCreateHandler,
  createAgentManagementFileHandlers,
  createAgentManagementUpdateHandler,
  createAgentManagementUploadResponse,
  createAgentUploadLock,
  createSkillManagementHandlers,
  handleJsonParseError,
  restoreTenantContextFromReq,
  toUpdatableAgent,
} = require('@librechat/api');
const { createMulterInstance } = require('~/server/routes/files/multer');

jest.mock('~/server/services/Config', () => ({
  checkCapability: jest.fn().mockResolvedValue(true),
  getAppConfig: jest.fn(),
}));

const specPath = path.resolve(__dirname, '../../../../../packages/api/openapi/agents.openapi.json');
const tenantId = 'openapi-contract-tenant';
const clientId = 'openapi-contract-client';
const subject = `${clientId}@clients`;
const audience = 'openapi-contract-audience';
const removingEnvironmentId = 'openapi-contract-removing-environment';
let skillId;

function pointerEscape(value) {
  return value.replaceAll('~', '~0').replaceAll('/', '~1');
}

function findOperation(spec, operationId) {
  for (const [routePath, pathItem] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(pathItem)) {
      if (operation.operationId === operationId) return { method, operation, routePath };
    }
  }
  throw new Error(`Missing OpenAPI operation ${operationId}`);
}

function expectResponseToMatchSpec(spec, operationId, response) {
  const { method, routePath } = findOperation(spec, operationId);
  const mediaType = response.headers['content-type'].split(';', 1)[0];
  const responseContract = spec.paths[routePath][method].responses[String(response.status)];
  const schema = responseContract?.content?.[mediaType]?.schema;
  expect(schema).toBeDefined();

  const schemaPointer = [
    'paths',
    routePath,
    method,
    'responses',
    String(response.status),
    'content',
    mediaType,
    'schema',
  ]
    .map(pointerEscape)
    .join('/');
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile({ ...spec, $ref: `#/${schemaPointer}` });
  const payload = mediaType === 'application/json' ? response.body : response.text;
  const valid = validate(payload);
  expect({ errors: validate.errors, valid }).toEqual({ errors: null, valid: true });
}

describe('Agents OpenAPI actual HTTP contract', () => {
  jest.setTimeout(120000);

  let app;
  let db;
  let fixtureRoot;
  let jwksServer;
  let mongoServer;
  let spec;
  let token;
  let wrongAudienceToken;
  let user;
  let agent;
  let originalUploadsPath;

  beforeAll(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-openapi-contract-'));
    const uploadsPath = path.join(fixtureRoot, 'uploads');
    fs.mkdirSync(uploadsPath, { recursive: true });
    const configuredPaths = require('~/config/paths');
    originalUploadsPath = configuredPaths.uploads;
    configuredPaths.uploads = uploadsPath;

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    db = require('~/models');
    await db.seedDefaultRoles();

    user = await mongoose.models.User.create({
      email: 'openapi-contract@example.test',
      name: 'OpenAPI Contract Principal',
      username: 'openapi-contract',
      provider: 'local',
      role: SystemRoles.ADMIN,
      emailVerified: true,
      tenantId,
    });
    agent = await tenantStorage.run({ tenantId }, () =>
      db.createAgent({
        id: crypto.randomUUID(),
        name: 'OpenAPI Contract Agent',
        provider: EModelEndpoint.openAI,
        model: 'gpt-5',
        author: user._id,
        tenantId,
      }),
    );
    const createdSkill = await tenantStorage.run({ tenantId }, () =>
      db.createSkill({
        name: 'openapi-contract-skill',
        displayTitle: 'OpenAPI Contract Skill',
        description: 'Disposable skill used to verify the public HTTP contract.',
        body: '# OpenAPI Contract Skill',
        author: user._id,
        authorName: user.name,
        tenantId,
      }),
    );
    skillId = createdSkill.skill._id;
    await tenantStorage.run({ tenantId }, () =>
      mongoose.models.CodeEnvironment.create({
        environmentId: removingEnvironmentId,
        name: 'Removing contract environment',
        type: 'attached',
        baseURL: 'https://code.example.test',
        controlPlaneId: 'openapi-contract-code-api',
        createdBy: user._id,
        deletionStartedAt: new Date(),
        tenantId,
      }),
    );

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyId = 'openapi-contract-key';
    const jwk = publicKey.export({ format: 'jwk' });
    Object.assign(jwk, { alg: 'RS256', kid: keyId, use: 'sig' });
    jwksServer = http.createServer((req, res) => {
      if (req.url !== '/jwks.json') {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const issuer = `http://127.0.0.1:${jwksServer.address().port}`;
    token = jwt.sign({ azp: clientId }, privateKey, {
      algorithm: 'RS256',
      audience,
      expiresIn: '5m',
      issuer,
      keyid: keyId,
      subject,
    });
    wrongAudienceToken = jwt.sign({ azp: clientId }, privateKey, {
      algorithm: 'RS256',
      audience: 'wrong-audience',
      expiresIn: '5m',
      issuer,
      keyid: keyId,
      subject,
    });

    const appConfig = {
      fileStrategy: 'local',
      skillDeletion: { finalizationEnabled: true },
      paths: { uploads: uploadsPath },
      fileConfig: {},
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: { enabled: true, issuer, audience, jwksUri: `${issuer}/jwks.json` },
              clients: [
                {
                  clientId,
                  subject,
                  userId: user._id.toString(),
                  tenantId,
                },
              ],
            },
          },
        },
      },
    };
    require('~/server/services/Config').getAppConfig.mockResolvedValue(appConfig);
    const auth = createAgentManagementAuth({
      findUser: (filter) => mongoose.models.User.findOne(filter),
      getAppConfig: async () => appConfig,
      isPrincipalActive: async () => true,
    });
    const getRoleByName = async () => ({
      name: SystemRoles.ADMIN,
      permissions: {
        [PermissionTypes.AGENTS]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
        [PermissionTypes.SKILLS]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
      },
    });

    const deletingAuth = createAgentManagementAuth({
      findUser: (filter) => mongoose.models.User.findOne(filter),
      getAppConfig: async () => appConfig,
      isPrincipalActive: async () => false,
    });
    /** Both writes reach the real agent methods, which reject a removing code environment. */
    const createHandler = createAgentManagementCreateHandler({
      getRoleByName,
      createAgent: (req, body) =>
        db.createAgent({
          ...body,
          id: crypto.randomUUID(),
          author: req.user._id,
          code_environment_id: removingEnvironmentId,
        }),
    });
    /** `revision-conflict` updates an agent that is gone by the guarded write. */
    const updateHandler = createAgentManagementUpdateHandler({
      getRoleByName,
      getAgentWithVersionCount: (search) =>
        db.getAgentWithVersionCount(search).then(toUpdatableAgent),
      checkPermission: async () => true,
      hasCapability: async () => true,
      updateAgent: (req, _agent, body) =>
        body.name === 'revision-conflict'
          ? db.updateAgent({ id: crypto.randomUUID() }, body, {
              updatingUserId: req.user.id,
              expectedMCPAccess: { names: [] },
            })
          : db.updateAgent(
              { id: req.params.id },
              { ...body, code_environment_id: removingEnvironmentId },
              { updatingUserId: req.user.id },
            ),
    });

    const { processAgentFileUpload } = require('~/server/services/Files/process');
    const fileHandlers = createAgentManagementFileHandlers({
      getRoleByName,
      getAgentWithVersionCount: db.getAgentWithVersionCount,
      getFiles: db.getFiles,
      checkPermission: async () => true,
      hasCapability: async () => true,
      removeAgentResourceFiles: db.removeAgentResourceFiles,
      processUpload: (req, res) =>
        processAgentFileUpload({
          req,
          res: createAgentManagementUploadResponse(res, req.file, req.body.tool_resource),
          metadata: { ...req.body, file_id: req.file_id },
        }),
      deleteTempFile: fs.promises.unlink,
      getUploadConfig: async () => ({
        endpoint: EModelEndpoint.openAI,
        endpointType: EModelEndpoint.openAI,
        disabled: false,
        fileSizeLimit: 1024 * 1024,
        fileLimit: 5,
        totalSizeLimit: 5 * 1024 * 1024,
      }),
      isUploadPurposeEnabled: async () => true,
      runUploadExclusive: createAgentUploadLock({ redisClient: null }),
    });
    const multipart = await createMulterInstance({
      fileConfig: appConfig.fileConfig,
      resolveEndpoint: fileHandlers.getUploadConfig,
      uniqueTempPath: true,
    });

    const { getSkillManagementFileSaver } = require('~/server/services/Endpoints/agents/skillDeps');
    const { getSkillsHandlers } = require('~/server/services/Skills/handlers');
    const skillHandlers = createSkillManagementHandlers({
      handlers: getSkillsHandlers(),
      getSkillById: db.getSkillById,
      getRoleByName,
      checkPermission: async () => true,
      hasCapability: async () => true,
      saveFile: getSkillManagementFileSaver(),
    });

    app = express();
    app.use(express.json({ limit: '3mb' }));
    app.use(handleJsonParseError);
    app.use('/api/agents/v1-deleting', deletingAuth);
    app.post('/api/agents/v1-deleting/agents', createHandler);
    app.use('/api/agents/v1', auth, (req, _res, next) => {
      req.config = appConfig;
      next();
    });
    app.post(
      '/api/agents/v1/agents/:id/files',
      fileHandlers.authorizeUpload,
      multipart.single('file'),
      restoreTenantContextFromReq,
      fileHandlers.upload,
    );
    app.post('/api/agents/v1/agents', createHandler);
    app.patch('/api/agents/v1/agents/:id', updateHandler);
    app.post('/api/agents/v1/skills', skillHandlers.create);
    app.delete('/api/agents/v1/skills/:id', skillHandlers.delete);
    app.put('/api/agents/v1/skills/:id/files/*relativePath', skillHandlers.updateFile);
    app.delete('/api/agents/v1/skills/:id/files/*relativePath', skillHandlers.deleteFile);
    app.get('/api/agents/v1/agents/:id', (_req, _res, next) =>
      next(new Error('contract fixture escaped error')),
    );
    app.use(ErrorController);

    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  });

  afterAll(async () => {
    if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
    require('~/config/paths').uploads = originalUploadsPath;
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it('documents and validates the real OIDC authentication rejection', async () => {
    const missing = await request(app).get(`/api/agents/v1/agents/${agent.id}`);
    const invalid = await request(app)
      .get(`/api/agents/v1/agents/${agent.id}`)
      .set('Authorization', `Bearer ${wrongAudienceToken}`);

    for (const response of [missing, invalid]) {
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
      expectResponseToMatchSpec(spec, 'getAgent', response);
    }
  });

  it('documents and validates a multipart upload persisted by the Agent upload pipeline', async () => {
    const content = 'actual HTTP upload contract\n';
    const response = await request(app)
      .post(`/api/agents/v1/agents/${agent.id}/files`)
      .set('Authorization', `Bearer ${token}`)
      .field('purpose', EToolResources.context)
      .attach('file', Buffer.from(content), {
        filename: 'contract.txt',
        contentType: 'text/plain',
      });

    expect(response.status).toBe(200);
    expectResponseToMatchSpec(spec, 'uploadAgentFile', response);
    const persisted = await mongoose.models.File.findOne({
      file_id: response.body.id,
      tenantId,
    }).lean();
    expect(persisted).toMatchObject({
      bytes: Buffer.byteLength(content),
      filename: 'contract.txt',
      tenantId,
      text: content,
      type: 'text/plain',
    });
    const persistedAgent = await mongoose.models.Agent.findOne({ id: agent.id, tenantId }).lean();
    expect(persistedAgent.tool_resources.context.file_ids).toContain(response.body.id);
  });

  it('documents and validates a skill-file write with Mongo and disk readback', async () => {
    const initialContent = '# Contract reference\nCreated through the production skill writer.\n';
    const content = '# Contract reference\nOverwritten through the production skill writer.\n';
    const relativePath = 'references/contract.md';
    const created = await request(app)
      .put(`/api/agents/v1/skills/${skillId}/files/references/contract.md`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: initialContent });
    const updated = await request(app)
      .put(`/api/agents/v1/skills/${skillId}/files/references/contract.md`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content });

    expect(created.status).toBe(200);
    expect(updated.status).toBe(200);
    expectResponseToMatchSpec(spec, 'updateSkillFile', created);
    expectResponseToMatchSpec(spec, 'updateSkillFile', updated);
    const persisted = await mongoose.models.SkillFile.findOne({ skillId, relativePath }).lean();
    expect(persisted).toMatchObject({
      bytes: Buffer.byteLength(content),
      mimeType: 'text/plain',
      relativePath,
      tenantId,
    });
    const diskPath = path.join(
      require('~/config/paths').uploads,
      user._id.toString(),
      path.basename(persisted.filepath),
    );
    expect(fs.readFileSync(diskPath, 'utf8')).toBe(content);
  });

  it('documents and validates Skill creation, file deletion, and whole-Skill deletion', async () => {
    const created = await request(app)
      .post('/api/agents/v1/skills')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'managed-contract-skill',
        description: 'Created through the versioned management contract.',
        body: '# Managed contract Skill',
      });
    expect(created.status).toBe(201);
    expectResponseToMatchSpec(spec, 'createSkill', created);
    expect(await mongoose.models.Skill.findById(created.body.id).lean()).toMatchObject({
      tenantId,
    });

    const file = await request(app)
      .put(`/api/agents/v1/skills/${created.body.id}/files/references/delete-me.md`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'temporary' });
    expect(file.status).toBe(200);

    const deletedFile = await request(app)
      .delete(`/api/agents/v1/skills/${created.body.id}/files/references/delete-me.md`)
      .set('Authorization', `Bearer ${token}`);
    expect(deletedFile.status).toBe(200);
    expectResponseToMatchSpec(spec, 'deleteSkillFile', deletedFile);
    expect(
      await mongoose.models.SkillFile.findOne({
        skillId: created.body.id,
        relativePath: 'references/delete-me.md',
      }).lean(),
    ).toBeNull();

    const deletedSkill = await request(app)
      .delete(`/api/agents/v1/skills/${created.body.id.toUpperCase()}`)
      .set('Authorization', `Bearer ${token}`);
    expect(deletedSkill.status).toBe(200);
    expectResponseToMatchSpec(spec, 'deleteSkill', deletedSkill);
    expect(deletedSkill.body).toEqual({
      id: created.body.id,
      deleted: true,
      cleanupComplete: true,
    });
    expect(await mongoose.models.Skill.findById(created.body.id).lean()).toBeNull();
  });

  it('validates parser and normalized management errors against their documented JSON forms', async () => {
    const malformed = await request(app)
      .put(`/api/agents/v1/skills/${skillId}/files/contract.md`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send('{');
    const invalid = await request(app)
      .put(`/api/agents/v1/skills/${skillId}/files/contract.md`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'valid', extra: true });
    const oversizedUtf8 = await request(app)
      .put(`/api/agents/v1/skills/${skillId}/files/contract.md`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'é'.repeat(512 * 1024 + 1) });

    expect(malformed.status).toBe(400);
    expect(invalid.status).toBe(400);
    expect(oversizedUtf8.status).toBe(400);
    expectResponseToMatchSpec(spec, 'updateSkillFile', malformed);
    expectResponseToMatchSpec(spec, 'updateSkillFile', invalid);
    expectResponseToMatchSpec(spec, 'updateSkillFile', oversizedUtf8);
  });

  it('documents and validates approved Agent write conflicts as 409', async () => {
    const created = await request(app)
      .post('/api/agents/v1/agents')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Conflicting contract agent',
        provider: EModelEndpoint.openAI,
        model: 'gpt-5',
      });
    const environmentRemoved = await request(app)
      .patch(`/api/agents/v1/agents/${agent.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'environment-removed' });
    const revisionMoved = await request(app)
      .patch(`/api/agents/v1/agents/${agent.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'revision-conflict' });

    const conflict = { error: { code: 'conflict', message: 'Resource conflict' } };
    for (const response of [created, environmentRemoved, revisionMoved]) {
      expect(response.status).toBe(409);
      expect(response.body).toEqual(conflict);
    }
    expectResponseToMatchSpec(spec, 'createAgent', created);
    expectResponseToMatchSpec(spec, 'updateAgent', environmentRemoved);
    expectResponseToMatchSpec(spec, 'updateAgent', revisionMoved);
    expect(
      await mongoose.models.Agent.exists({ name: 'Conflicting contract agent', tenantId }),
    ).toBeNull();
  });

  it('keeps the account-deletion 409 valid for Agent writes', async () => {
    const response = await request(app)
      .post('/api/agents/v1-deleting/agents')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Deleting contract agent', provider: EModelEndpoint.openAI, model: 'gpt-5' });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: 'Account deletion is in progress',
      code: 'ACCOUNT_DELETION_IN_PROGRESS',
    });
    expectResponseToMatchSpec(spec, 'createAgent', response);
  });

  it('records the global JSON size-limit response before authentication', async () => {
    const response = await request(app)
      .put(`/api/agents/v1/skills/${skillId}/files/contract.md`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ content: 'x'.repeat(3 * 1024 * 1024 + 1) }));

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      code: 'request_too_large',
      message: 'Request body is too large',
    });
    expectResponseToMatchSpec(spec, 'updateSkillFile', response);
  });

  it('documents and validates pre-route request body errors across JSON operations', async () => {
    const unsupportedCharset = await request(app)
      .post('/api/agents/v1/agents')
      .set('Content-Type', 'application/json; charset=latin1')
      .send('{"name":"latin1"}');
    const unsupportedEncoding = await request(app)
      .post('/api/agents/v1/agents')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'unsupported-codec')
      .send('{"name":"encoded"}');

    expect(unsupportedCharset.status).toBe(415);
    expect(unsupportedCharset.body).toEqual({
      code: 'unsupported_charset',
      message: 'Unsupported charset',
    });
    expect(unsupportedEncoding.status).toBe(415);
    expect(unsupportedEncoding.body).toEqual({
      code: 'unsupported_encoding',
      message: 'Unsupported content encoding',
    });
    expectResponseToMatchSpec(spec, 'createAgent', unsupportedCharset);
    expectResponseToMatchSpec(spec, 'createAgent', unsupportedEncoding);

    const jsonOperations = [];
    for (const pathItem of Object.values(spec.paths)) {
      for (const operation of Object.values(pathItem)) {
        if (operation.requestBody?.content?.['application/json']) {
          jsonOperations.push(operation);
        }
      }
    }
    expect(jsonOperations.length).toBeGreaterThan(1);
    const jsonHeaders = { 'content-type': 'application/json; charset=utf-8' };
    for (const operation of jsonOperations) {
      expectResponseToMatchSpec(spec, operation.operationId, {
        status: 400,
        headers: jsonHeaders,
        body: {
          code: 'request_size_invalid',
          message: 'Request size did not match content length',
        },
      });
      expectResponseToMatchSpec(spec, operation.operationId, {
        status: 413,
        headers: jsonHeaders,
        body: { code: 'request_too_large', message: 'Request body is too large' },
      });
      expectResponseToMatchSpec(spec, operation.operationId, {
        status: 415,
        headers: jsonHeaders,
        body: { code: 'unsupported_encoding', message: 'Unsupported content encoding' },
      });
    }
  });

  it('documents the final error controller string response with its actual text/html type', async () => {
    const response = await request(app)
      .get(`/api/agents/v1/agents/${agent.id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(500);
    expect(response.text).toBe('An unknown error occurred.');
    expectResponseToMatchSpec(spec, 'getAgent', response);
  });
});
