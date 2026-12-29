const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createMethods, createModels } = require('@librechat/data-schemas');
const {
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  FileContext,
  FileSources,
  EToolResources,
} = require('librechat-data-provider');

jest.mock('~/server/services/Files/OpenAI', () => ({ getOpenAIFileStream: jest.fn() }));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    deleteFile: jest.fn().mockResolvedValue(undefined),
  })),
  readRemoteFileBuffer: jest.fn(),
}));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));
jest.mock('sharp', () =>
  jest.fn(() => ({
    metadata: jest.fn().mockResolvedValue({}),
    toFormat: jest.fn().mockReturnThis(),
    toBuffer: jest.fn().mockResolvedValue(Buffer.alloc(0)),
  })),
);
jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => ({ get: jest.fn(), set: jest.fn() })),
}));
jest.mock('~/config', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const router = require('./files');

describe('DELETE /files agent resource removal (real MongoDB)', () => {
  let mongoServer;
  let db;
  let Agent;
  let File;
  let Message;
  let User;
  let AclEntry;
  let ownerId;
  let collaboratorId;
  let currentUserId;
  let app;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30_000 } });
    await mongoose.connect(mongoServer.getUri());
    const models = createModels(mongoose);
    Object.assign(mongoose.models, models);
    const methods = createMethods(mongoose);
    await methods.seedDefaultRoles();

    db = require('~/models');
    Agent = models.Agent;
    File = models.File;
    Message = models.Message;
    User = models.User;
    AclEntry = models.AclEntry;

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: currentUserId.toString(), role: SystemRoles.USER };
      req.config = {};
      req.app = { locals: {} };
      next();
    });
    app.use('/files', router);
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      Agent.deleteMany({}),
      File.deleteMany({}),
      Message.deleteMany({}),
      User.deleteMany({}),
      AclEntry.deleteMany({}),
    ]);

    ownerId = new mongoose.Types.ObjectId();
    collaboratorId = new mongoose.Types.ObjectId();
    currentUserId = ownerId;

    await User.create([
      { _id: ownerId, username: 'owner', email: 'owner@test.com' },
      { _id: collaboratorId, username: 'collab', email: 'collab@test.com' },
    ]);
  });

  const makeFile = async (overrides = {}) => {
    const file_id = uuidv4();
    const user = overrides.user ?? ownerId;
    await db.createFile(
      {
        file_id,
        user,
        context: FileContext.agents,
        filename: 'guide.txt',
        filepath: `/uploads/${user}/${file_id}__guide.txt`,
        source: FileSources.text,
        text: 'important guide content',
        type: 'text/plain',
        bytes: 23,
        ...overrides,
      },
      true,
    );
    return {
      file_id,
      filepath: overrides.filepath ?? `/uploads/${user}/${file_id}__guide.txt`,
    };
  };

  it('keeps an owned File Context file that a permanent chat or saved agent version still uses', async () => {
    const chatFile = await makeFile();
    const versionedFile = await makeFile({ filename: 'v1.txt' });
    const agent = await db.createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Support Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: ownerId,
    });
    await db.addAgentResourceFile({
      agent_id: agent.id,
      tool_resource: EToolResources.context,
      file_id: chatFile.file_id,
    });
    await db.addAgentResourceFile({
      agent_id: agent.id,
      tool_resource: EToolResources.context,
      file_id: versionedFile.file_id,
    });
    await Agent.updateOne(
      { id: agent.id },
      {
        $push: {
          versions: {
            tool_resources: { [EToolResources.context]: { file_ids: [versionedFile.file_id] } },
          },
        },
      },
    );
    await Message.create({
      messageId: uuidv4(),
      conversationId: uuidv4(),
      user: ownerId.toString(),
      files: [{ file_id: chatFile.file_id }],
    });

    const response = await request(app)
      .delete('/files')
      .send({
        agent_id: agent.id,
        tool_resource: EToolResources.context,
        files: [chatFile, versionedFile],
      });

    expect(response.status).toBe(200);
    expect(response.body.failedFileIds ?? []).toEqual([]);
    expect(response.body.trashedFileIds).toBeUndefined();

    const updatedAgent = await Agent.findOne({ id: agent.id }).lean();
    expect(updatedAgent.tool_resources.context.file_ids).toEqual([]);

    const [keptChatFile, keptVersionFile] = await Promise.all([
      File.findOne({ file_id: chatFile.file_id }).lean(),
      File.findOne({ file_id: versionedFile.file_id }).lean(),
    ]);
    expect(keptChatFile).not.toBeNull();
    expect(keptChatFile.trashedAt ?? null).toBeNull();
    expect(keptVersionFile).not.toBeNull();
    expect(keptVersionFile.trashedAt ?? null).toBeNull();
  });

  it('moves unused owned files to Trash with default settings and lets them be restored', async () => {
    const contextFile = await makeFile();
    const codeFile = await makeFile({
      filename: 'data.csv',
      source: FileSources.local,
      text: undefined,
      metadata: {
        codeEnvRef: { sessionId: 'sess-1', fileId: 'code-1', provisionedAt: Date.now() },
      },
    });
    const agent = await db.createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Analyst Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: ownerId,
    });
    await db.addAgentResourceFile({
      agent_id: agent.id,
      tool_resource: EToolResources.context,
      file_id: contextFile.file_id,
    });
    await db.addAgentResourceFile({
      agent_id: agent.id,
      tool_resource: EToolResources.execute_code,
      file_id: codeFile.file_id,
    });

    const contextRes = await request(app)
      .delete('/files')
      .send({
        agent_id: agent.id,
        tool_resource: EToolResources.context,
        files: [contextFile],
      });
    const codeRes = await request(app)
      .delete('/files')
      .send({
        agent_id: agent.id,
        tool_resource: EToolResources.execute_code,
        files: [codeFile],
      });

    expect(contextRes.status).toBe(200);
    expect(contextRes.body.trashedFileIds).toEqual([contextFile.file_id]);
    expect(contextRes.body.blockedFileIds).toBeUndefined();

    expect(codeRes.status).toBe(200);
    expect(codeRes.body.trashedFileIds).toEqual([codeFile.file_id]);
    expect(codeRes.body.blockedFileIds).toBeUndefined();

    const updatedAgent = await Agent.findOne({ id: agent.id }).lean();
    expect(updatedAgent.tool_resources.context.file_ids).toEqual([]);
    expect(updatedAgent.tool_resources.execute_code.file_ids).toEqual([]);

    const trash = await db.listTrashedFiles({ userId: ownerId.toString() });
    expect(trash.files.map((file) => file.file_id).sort()).toEqual(
      [contextFile.file_id, codeFile.file_id].sort(),
    );

    const restored = await db.restoreFile(
      { userId: ownerId.toString(), fileId: contextFile.file_id },
      new Date(),
    );
    expect(restored).toBe(true);
    const active = await File.findOne({ file_id: contextFile.file_id }).lean();
    expect(active.trashedAt ?? null).toBeNull();
  });

  it('only unlinks a file owned by someone else', async () => {
    const ownersFile = await makeFile({ user: ownerId });
    const agent = await db.createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Shared Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: ownerId,
      tool_resources: {
        [EToolResources.context]: { file_ids: [ownersFile.file_id] },
      },
    });

    const { grantPermission } = require('~/server/services/PermissionService');
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: collaboratorId,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      accessRoleId: AccessRoleIds.AGENT_EDITOR,
      grantedBy: ownerId,
    });

    currentUserId = collaboratorId;
    const response = await request(app)
      .delete('/files')
      .send({
        agent_id: agent.id,
        tool_resource: EToolResources.context,
        files: [ownersFile],
      });

    expect(response.status).toBe(200);
    expect(response.body.trashedFileIds).toBeUndefined();

    const updatedAgent = await Agent.findOne({ id: agent.id }).lean();
    expect(updatedAgent.tool_resources.context.file_ids).toEqual([]);

    const kept = await File.findOne({ file_id: ownersFile.file_id }).lean();
    expect(kept).not.toBeNull();
    expect(kept.trashedAt ?? null).toBeNull();
  });

  it('only unlinks an already-trashed file and preserves its Trash dates', async () => {
    const existingTrashedAt = new Date('2026-12-20T10:00:00.000Z');
    const existingPurgeAfter = new Date('2027-01-19T10:00:00.000Z');
    const trashedFile = await makeFile({
      trashedAt: existingTrashedAt,
      purgeAfter: existingPurgeAfter,
    });
    const agent = await db.createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Trashed File Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: ownerId,
    });
    await db.addAgentResourceFile({
      agent_id: agent.id,
      tool_resource: EToolResources.context,
      file_id: trashedFile.file_id,
    });

    const response = await request(app)
      .delete('/files')
      .send({
        agent_id: agent.id,
        tool_resource: EToolResources.context,
        files: [trashedFile],
      });

    expect(response.status).toBe(200);
    expect(response.body.trashedFileIds).toBeUndefined();

    const updatedAgent = await Agent.findOne({ id: agent.id }).lean();
    expect(updatedAgent.tool_resources.context.file_ids).toEqual([]);

    const stored = await File.findOne({ file_id: trashedFile.file_id }).lean();
    expect(stored).not.toBeNull();
    expect(stored.trashedAt.getTime()).toBe(existingTrashedAt.getTime());
    expect(stored.purgeAfter.getTime()).toBe(existingPurgeAfter.getTime());
  });
});
