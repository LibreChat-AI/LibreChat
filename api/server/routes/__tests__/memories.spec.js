const express = require('express');
const request = require('supertest');

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  generateCheckAccess: jest.fn(() => (req, res, next) => next()),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
}));

jest.mock('~/models', () => ({
  getAllUserMemories: jest.fn(),
  getUserMemories: jest.fn(),
  toggleUserMemories: jest.fn(),
  getRoleByName: jest.fn(),
  createMemory: jest.fn(),
  deleteMemory: jest.fn(),
  setMemory: jest.fn(),
  setMemoryById: jest.fn(),
  getAgents: jest.fn(),
}));

jest.mock('~/server/services/PermissionService', () => ({
  findAccessibleResources: jest.fn().mockResolvedValue([]),
}));

let mockConfig;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
  configMiddleware: (req, res, next) => {
    req.config = mockConfig;
    next();
  },
}));

const { Tokenizer } = require('@librechat/api');
const { createMemory, getUserMemories, setMemory } = require('~/models');

/** Over the tokenizer's 4 KiB slice length, where the cold-start estimate is the byte length. */
const LONG_VALUE = 'The user prefers concise answers about gardening. '.repeat(100).trim();

/** Drops the loaded o200k encoding so the next count runs as the first one after startup. */
function resetTokenizer() {
  delete Tokenizer.tokenizersCache.o200k_base;
  delete Tokenizer.loadingPromises.o200k_base;
}

async function exactTokenCount(value) {
  const count = await Tokenizer.createExactTokenCounter('o200k_base');
  return count(value);
}

describe('memories routes', () => {
  let app;

  beforeAll(() => {
    const memoriesRouter = require('../memories');

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: 'user-1', role: 'USER' };
      next();
    });
    app.use('/api/memories', memoriesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig = undefined;
  });

  describe('POST /', () => {
    it('returns 400 when the key contains invalid characters', async () => {
      const response = await request(app)
        .post('/api/memories')
        .send({ key: 'My Key!', value: 'some value' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('lowercase letters, numbers, and underscores');
      expect(createMemory).not.toHaveBeenCalled();
    });

    it('returns 400 when the key contains uppercase letters', async () => {
      const response = await request(app)
        .post('/api/memories')
        .send({ key: 'myKey', value: 'some value' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('lowercase letters, numbers, and underscores');
      expect(createMemory).not.toHaveBeenCalled();
    });

    it('creates a memory when the key contains digits', async () => {
      const key = 'pull_request_feature_final_status_v2';
      getUserMemories
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ key, value: 'ready for review', tokenCount: 5 }]);
      createMemory.mockResolvedValue({ ok: true });

      const response = await request(app)
        .post('/api/memories')
        .send({ key, value: 'ready for review' });

      expect(response.status).toBe(201);
      expect(response.body.created).toBe(true);
      expect(createMemory).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', key }));
    });

    it('creates a memory when the key is valid', async () => {
      getUserMemories
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ key: 'my_key', value: 'some value', tokenCount: 5 }]);
      createMemory.mockResolvedValue({ ok: true });

      const response = await request(app)
        .post('/api/memories')
        .send({ key: 'my_key', value: 'some value' });

      expect(response.status).toBe(201);
      expect(response.body.created).toBe(true);
      expect(createMemory).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', key: 'my_key' }),
      );
    });

    it('stores the exact token count for a long value saved before the tokenizer loads', async () => {
      resetTokenizer();
      getUserMemories.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      createMemory.mockResolvedValue({ ok: true });

      const response = await request(app)
        .post('/api/memories')
        .send({ key: 'long_key', value: LONG_VALUE });

      expect(response.status).toBe(201);
      const { tokenCount } = createMemory.mock.calls[0][0];
      expect(tokenCount).toBe(await exactTokenCount(LONG_VALUE));
      expect(tokenCount).toBeLessThan(Buffer.byteLength(LONG_VALUE, 'utf8') / 2);
    });
  });

  describe('PATCH /:key', () => {
    it('stores the exact token count for a long update saved before the tokenizer loads', async () => {
      resetTokenizer();
      getUserMemories
        .mockResolvedValueOnce([{ key: 'my_key', value: 'old value', tokenCount: 5 }])
        .mockResolvedValueOnce([]);
      setMemory.mockResolvedValue({ ok: true });

      const response = await request(app).patch('/api/memories/my_key').send({ value: LONG_VALUE });

      expect(response.status).toBe(200);
      const { tokenCount } = setMemory.mock.calls[0][0];
      expect(tokenCount).toBe(await exactTokenCount(LONG_VALUE));
      expect(tokenCount).toBeLessThan(Buffer.byteLength(LONG_VALUE, 'utf8') / 2);
    });

    it('returns 400 when renaming to a key with invalid characters', async () => {
      const response = await request(app)
        .patch('/api/memories/my_key')
        .send({ key: 'New Key', value: 'updated value' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('lowercase letters, numbers, and underscores');
      expect(createMemory).not.toHaveBeenCalled();
    });

    it('allows renaming to a key containing digits', async () => {
      const { setMemoryById } = require('~/models');
      const nextKey = 'pull_request_feature_final_status_v2';
      getUserMemories.mockResolvedValueOnce([
        { _id: '507f1f77bcf86cd799439011', key: 'my_key', value: 'old value', tokenCount: 5 },
      ]);
      setMemoryById.mockResolvedValue({
        ok: true,
        memory: {
          _id: '507f1f77bcf86cd799439011',
          key: nextKey,
          value: 'updated value',
          tokenCount: 5,
        },
      });

      const response = await request(app)
        .patch('/api/memories/my_key')
        .send({ key: nextKey, value: 'updated value' });

      expect(response.status).toBe(200);
      expect(setMemoryById).toHaveBeenCalledWith(
        expect.objectContaining({ id: '507f1f77bcf86cd799439011', key: nextKey }),
      );
    });

    it('allows updating the value of an existing legacy key without renaming it', async () => {
      getUserMemories
        .mockResolvedValueOnce([{ key: 'legacy-key', value: 'old value', tokenCount: 5 }])
        .mockResolvedValueOnce([{ key: 'legacy-key', value: 'updated value', tokenCount: 5 }]);
      setMemory.mockResolvedValue({ ok: true });

      const response = await request(app)
        .patch('/api/memories/legacy-key')
        .send({ key: 'legacy-key', value: 'updated value' });

      expect(response.status).toBe(200);
      expect(response.body.updated).toBe(true);
      expect(setMemory).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', key: 'legacy-key', value: 'updated value' }),
      );
    });

    it('returns 400 when the key is not a string', async () => {
      const response = await request(app)
        .patch('/api/memories/my_key')
        .send({ key: 123, value: 'updated value' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Key must be a string.');
      expect(setMemory).not.toHaveBeenCalled();
      expect(createMemory).not.toHaveBeenCalled();
    });

    it('rejects a whitespace-only rename instead of updating the existing memory', async () => {
      getUserMemories.mockResolvedValue([{ key: 'my_key', value: 'old value', tokenCount: 5 }]);
      setMemory.mockResolvedValue({ ok: true });

      const response = await request(app)
        .patch('/api/memories/my_key')
        .send({ key: ' \t\n ', value: 'updated value' });

      expect(response.status).toBe(400);
      expect(setMemory).not.toHaveBeenCalled();
      expect(createMemory).not.toHaveBeenCalled();
    });

    it('trims the new key before validating and renaming', async () => {
      const { setMemoryById } = require('~/models');
      getUserMemories.mockResolvedValueOnce([
        { _id: '507f1f77bcf86cd799439011', key: 'my_key', value: 'old value', tokenCount: 5 },
      ]);
      setMemoryById.mockResolvedValue({
        ok: true,
        memory: {
          _id: '507f1f77bcf86cd799439011',
          key: 'new_key',
          value: 'updated value',
          tokenCount: 5,
        },
      });

      const response = await request(app)
        .patch('/api/memories/my_key')
        .send({ key: '  new_key  ', value: 'updated value' });

      expect(response.status).toBe(200);
      expect(setMemoryById).toHaveBeenCalledWith(
        expect.objectContaining({ id: '507f1f77bcf86cd799439011', key: 'new_key' }),
      );
    });

    it('updates the value when the key is unchanged', async () => {
      getUserMemories
        .mockResolvedValueOnce([{ key: 'my_key', value: 'old value', tokenCount: 5 }])
        .mockResolvedValueOnce([{ key: 'my_key', value: 'updated value', tokenCount: 5 }]);
      setMemory.mockResolvedValue({ ok: true });

      const response = await request(app)
        .patch('/api/memories/my_key')
        .send({ value: 'updated value' });

      expect(response.status).toBe(200);
      expect(response.body.updated).toBe(true);
      expect(setMemory).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', key: 'my_key' }),
      );
    });

    it('enforces tokenLimit on edit using total minus old plus new and allows shrinking when over limit', async () => {
      mockConfig = { memory: { tokenLimit: 100 } };

      getUserMemories.mockResolvedValueOnce([
        { key: 'my_key', value: 'old value', tokenCount: 20 },
        { key: 'other_key', value: 'other', tokenCount: 70 },
      ]);
      const overLimitValue = 'word '.repeat(50).trim();
      const rejected = await request(app)
        .patch('/api/memories/my_key')
        .send({ value: overLimitValue });

      expect(rejected.status).toBe(400);
      expect(rejected.body.error).toBe(
        'Adding this memory would exceed the token limit of 100. Current usage: 90 tokens.',
      );
      expect(setMemory).not.toHaveBeenCalled();

      // Already over limit (160 > 100): shrinking my_key (60 -> small) is still allowed.
      getUserMemories
        .mockResolvedValueOnce([
          { key: 'my_key', value: 'large existing value', tokenCount: 60 },
          { key: 'other_key', value: 'other', tokenCount: 100 },
        ])
        .mockResolvedValueOnce([{ key: 'my_key', value: 'short', tokenCount: 1 }]);
      setMemory.mockResolvedValue({ ok: true });

      const shrunk = await request(app).patch('/api/memories/my_key').send({ value: 'short' });

      expect(shrunk.status).toBe(200);
      expect(setMemory).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', key: 'my_key', value: 'short' }),
      );
    });
  });

  describe('PATCH /:key rename durability', () => {
    const mongoose = require('mongoose');
    const { MongoMemoryServer } = require('mongodb-memory-server');
    const { createMethods, createModels } = require('@librechat/data-schemas');
    const models = require('~/models');
    let mongoServer;
    let mongoApp;
    let userId;

    beforeAll(async () => {
      mongoServer = await MongoMemoryServer.create();
      await mongoose.connect(mongoServer.getUri());
      createModels(mongoose);
      const realMethods = createMethods(mongoose);
      models.getUserMemories.mockImplementation(realMethods.getUserMemories);
      models.createMemory.mockImplementation(realMethods.createMemory);
      models.deleteMemory.mockImplementation(realMethods.deleteMemory);
      models.setMemory.mockImplementation(realMethods.setMemory);
      models.setMemoryById.mockImplementation(realMethods.setMemoryById);

      userId = new mongoose.Types.ObjectId().toString();
      const memoriesRouter = require('../memories');
      mongoApp = express();
      mongoApp.use(express.json());
      mongoApp.use((req, _res, next) => {
        req.user = { id: userId, role: 'USER' };
        next();
      });
      mongoApp.use('/api/memories', memoriesRouter);
    });

    afterAll(async () => {
      models.getUserMemories.mockReset();
      models.createMemory.mockReset();
      models.deleteMemory.mockReset();
      models.setMemory.mockReset();
      models.setMemoryById.mockReset();
      await mongoose.disconnect();
      await mongoServer?.stop();
    });

    beforeEach(async () => {
      await mongoose.models.MemoryEntry.deleteMany({});
    });

    it('renames without leaving duplicate entries or blocking retry when a write fails', async () => {
      const MemoryEntry = mongoose.models.MemoryEntry;
      await models.createMemory({ userId, key: 'old_key', value: 'old value', tokenCount: 2 });

      const deleteSpy = jest
        .spyOn(MemoryEntry, 'deleteMany')
        .mockRejectedValueOnce(new Error('old key delete failed'));
      try {
        const firstAttempt = await request(mongoApp)
          .patch('/api/memories/old_key')
          .send({ key: 'new_key', value: 'new value' });

        if (firstAttempt.status === 500) {
          const afterFailure = await MemoryEntry.find({ userId }).lean();
          expect(afterFailure.map((m) => m.key)).toEqual(['old_key']);

          const retry = await request(mongoApp)
            .patch('/api/memories/old_key')
            .send({ key: 'new_key', value: 'new value' });
          expect(retry.status).toBe(200);
        } else {
          expect(firstAttempt.status).toBe(200);
        }
      } finally {
        deleteSpy.mockRestore();
      }

      const afterFirstRename = await MemoryEntry.find({ userId }).lean();
      expect(afterFirstRename.map((m) => ({ key: m.key, value: m.value }))).toEqual([
        { key: 'new_key', value: 'new value' },
      ]);

      const updateSpy = jest.spyOn(MemoryEntry, 'findOneAndUpdate').mockImplementationOnce(() => ({
        lean: () => Promise.reject(new Error('rename write failed')),
      }));
      try {
        const failedUpdate = await request(mongoApp)
          .patch('/api/memories/new_key')
          .send({ key: 'final_key', value: 'final value' });
        expect(failedUpdate.status).toBe(500);

        const afterUpdateFailure = await MemoryEntry.find({ userId }).lean();
        expect(afterUpdateFailure.map((m) => m.key)).toEqual(['new_key']);
      } finally {
        updateSpy.mockRestore();
      }

      const retried = await request(mongoApp)
        .patch('/api/memories/new_key')
        .send({ key: 'final_key', value: 'final value' });
      expect(retried.status).toBe(200);

      const stored = await MemoryEntry.find({ userId }).lean();
      expect(stored.map((m) => ({ key: m.key, value: m.value }))).toEqual([
        { key: 'final_key', value: 'final value' },
      ]);
    });
  });
});
