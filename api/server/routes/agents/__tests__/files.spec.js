const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, tenantStorage } = require('@librechat/data-schemas');
const {
  FileContext,
  FileSources,
  Permissions,
  SystemRoles,
  EModelEndpoint,
  PermissionTypes,
} = require('librechat-data-provider');
const { toAttachmentData } = require('@librechat/api');

const mockConfig = { fileStrategy: 'local', paths: {}, endpoints: {} };

jest.mock('~/server/services/Config', () => ({
  checkCapability: jest.fn().mockResolvedValue(true),
  getAppConfig: jest.fn(async () => mockConfig),
}));

const BYTES = 'generated-bytes';
const SECRET = 'secret-bytes';

/** Real authentication, permission checks, database and local storage; only the config is fixed. */
describe('GET /api/agents/v1/files/:file_id/content', () => {
  jest.setTimeout(120000);

  let app;
  let db;
  let root;
  let mongoServer;
  let owner;
  let ownerKey;

  const createUser = (name, fields = {}) =>
    mongoose.models.User.create({
      name,
      username: name,
      email: `${name}@example.test`,
      provider: 'local',
      emailVerified: true,
      role: SystemRoles.USER,
      ...fields,
    });

  const allowRemoteAgents = () =>
    db.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
    });

  const createKey = (user, fields = {}) =>
    db.createAgentApiKey({ userId: user._id, name: 'files', ...fields });

  /** Stores bytes and their record the way a run of `user` does. */
  const createStored = async (user, fields = {}, bytes = BYTES) => {
    const file_id = fields.file_id ?? crypto.randomUUID();
    const filepath = fields.filepath ?? `/images/${user._id}/${file_id}.png`;
    if (!fields.filepath) {
      const target = path.join(root, filepath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }
    await mongoose.models.File.create({
      user: user._id,
      filename: `${file_id}.png`,
      bytes: bytes.length,
      type: 'image/png',
      object: 'file',
      source: FileSources.local,
      context: FileContext.image_generation,
      ...fields,
      file_id,
      filepath,
    });
    return { file_id, filepath, filename: `${file_id}.png`, type: 'image/png' };
  };

  const get = (fileId, key) => {
    const req = request(app).get(`/api/agents/v1/files/${fileId}/content`);
    return key ? req.set('Authorization', `Bearer ${key}`) : req;
  };

  /** The status of a refusal, once its answer is known to hold no bytes and no storage path. */
  const refusal = (res) => {
    const answer = `${res.text ?? ''}${res.body}${JSON.stringify(res.headers)}`;
    for (const leaked of [BYTES, SECRET, root, '/images/', '/uploads/']) {
      expect(answer).not.toContain(leaked);
    }
    return res.status;
  };

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-remote-files-'));
    fs.writeFileSync(path.join(root, 'secret.txt'), SECRET);
    mockConfig.paths = {
      uploads: path.join(root, 'uploads'),
      imageOutput: path.join(root, 'images'),
    };
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { autoIndex: false, autoCreate: false });
    createModels(mongoose);
    db = require('~/models');
    await db.seedDefaultRoles();
    await allowRemoteAgents();

    app = express();
    app.use('/api/agents/v1/files', require('../files'));

    owner = await createUser('owner');
    ownerKey = (await createKey(owner)).key;
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('downloads a generated file from the link of its attachment event', async () => {
    const file = await createStored(owner);
    const res = await request(app)
      .get(toAttachmentData(file).url)
      .set('Authorization', `Bearer ${ownerKey}`);

    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(BYTES);
    expect(res.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-disposition': expect.stringMatching(/^attachment; /),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
    });
    expect(res.headers).not.toHaveProperty('x-file-metadata');
    expect(JSON.stringify(res.headers)).not.toContain('/images/');
  });

  it('refuses a request without a usable key', async () => {
    const { file_id } = await createStored(owner);
    const revoked = await createKey(owner);
    await db.deleteAgentApiKey(revoked.id, owner._id);
    const expired = await createKey(owner, { expiresAt: new Date(Date.now() - 1000) });
    const bound = await createKey(owner, { binding: { kind: 'channel_run', id: 'channel/run' } });

    expect(refusal(await get(file_id))).toBe(401);
    expect(refusal(await get(file_id, 'sk-unknown'))).toBe(401);
    expect(refusal(await get(file_id, revoked.key))).toBe(401);
    expect(refusal(await get(file_id, expired.key))).toBe(401);
    expect(refusal(await get(file_id, bound.key))).toBe(403);
  });

  it('refuses the key of a user who may not use remote agents', async () => {
    await mongoose.models.Role.create({
      name: 'no-remote',
      permissions: { [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: false } },
    });
    const user = await createUser('no-remote', { role: 'no-remote' });
    const { file_id } = await createStored(user);
    expect(refusal(await get(file_id, (await createKey(user)).key))).toBe(403);
  });

  it('refuses the files of another user, also when an agent shares them', async () => {
    const other = await createUser('other');
    const plain = await createStored(other);
    const shared = await createStored(other);
    await db.createAgent({
      id: `agent_${crypto.randomUUID()}`,
      name: 'Shared files',
      provider: EModelEndpoint.openAI,
      model: 'gpt-5',
      author: owner._id,
      tool_resources: { file_search: { file_ids: [shared.file_id] } },
    });

    expect(refusal(await get(plain.file_id, ownerKey))).toBe(403);
    expect(refusal(await get(shared.file_id, ownerKey))).toBe(403);
  });

  it('refuses what the user owns but no agent generated', async () => {
    for (const context of [
      FileContext.message_attachment,
      FileContext.agents,
      FileContext.avatar,
    ]) {
      const { file_id } = await createStored(owner, { context });
      expect(refusal(await get(file_id, ownerKey))).toBe(403);
    }
  });

  it('answers 404 for expired, trashed and deleted files', async () => {
    const expired = await createStored(owner, { expiredAt: new Date(Date.now() - 1000) });
    const trashed = await createStored(owner, { trashedAt: new Date() });
    const deleted = await createStored(owner);
    await mongoose.models.File.deleteOne({ file_id: deleted.file_id });

    for (const { file_id } of [expired, trashed, deleted]) {
      expect(refusal(await get(file_id, ownerKey))).toBe(404);
    }
  });

  it('keeps tenants apart', async () => {
    const member = await createUser('member', { tenantId: 'tenant-a' });
    const { key } = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      await allowRemoteAgents();
      return createKey(member);
    });
    const own = await createStored(member, { tenantId: 'tenant-a' });
    const foreign = await createStored(member, { tenantId: 'tenant-b' });

    expect((await get(own.file_id, key)).status).toBe(200);
    expect(refusal(await get(foreign.file_id, key))).toBe(404);
    expect(refusal(await get(own.file_id, ownerKey))).toBe(403);
  });

  it('treats a path in the file id as an unknown file', async () => {
    const { file_id } = await createStored(owner);
    for (const id of [
      '..%2F..%2Fsecret.txt',
      '%2e%2e%2fsecret.txt',
      '..%5C..%5Csecret.txt',
      `..%2F${file_id}`,
      `${file_id}%2F..%2F..%2Fsecret.txt`,
      `${file_id}%00`,
      '%7B%22$ne%22%3Anull%7D',
    ]) {
      expect(refusal(await get(id, ownerKey))).toBe(404);
    }
  });

  it('does not follow a stored path out of the storage directory, or name it', async () => {
    const { file_id } = await createStored(owner, { filepath: '/images/../secret.txt' });
    expect(refusal(await get(file_id, ownerKey))).toBe(500);
  });
});
