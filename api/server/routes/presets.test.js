const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createMethods, createModels } = require('@librechat/data-schemas');

let mockAppConfig = {};
const mockGetPresets = jest.fn();
const mockSavePreset = jest.fn();
const mockDeletePresets = jest.fn();

jest.mock('~/models', () => ({
  getPresets: mockGetPresets,
  savePreset: mockSavePreset,
  deletePresets: mockDeletePresets,
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1' };
    next();
  },
  configMiddleware: (req, _res, next) => {
    req.config = mockAppConfig;
    next();
  },
}));

const app = express();
app.use(express.json());
app.use('/api/presets', require('./presets'));

const privatePattern = {
  starterPatterns: [],
  customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
};

describe('POST /api/presets', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await createModels(mongoose).Preset.init();
    mockSavePreset.mockImplementation(createMethods(mongoose).savePreset);
  });

  afterAll(async () => {
    mockSavePreset.mockReset();
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('returns the saved preset with status 201', async () => {
    const input = { presetId: 'preset-1', title: 'My preset' };

    const response = await request(app).post('/api/presets').send(input).expect(201);

    expect(response.body).toMatchObject({ ...input, user: 'user-1' });
  });

  it('returns a generic 500 response when the database rejects the write', async () => {
    for (const presetId of ['original', 'existing']) {
      await request(app).post('/api/presets').send({ presetId, title: presetId }).expect(201);
    }

    const response = await request(app)
      .post('/api/presets')
      .send({ presetId: 'original', newPresetId: 'existing' })
      .expect(500);

    expect(response.text).toBe('There was an error when saving the preset');
  });
});

describe('POST /api/presets/delete', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await createModels(mongoose).Preset.init();
    const methods = createMethods(mongoose);
    mockSavePreset.mockImplementation(methods.savePreset);
    mockGetPresets.mockImplementation(methods.getPresets);
    mockDeletePresets.mockImplementation(methods.deletePresets);
  });

  afterAll(async () => {
    mockSavePreset.mockReset();
    mockGetPresets.mockReset();
    mockDeletePresets.mockReset();
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    await mongoose.models.Preset.deleteMany({});
  });

  it('rejects non-empty bodies without a valid presetId while preserving single and clear-all deletion', async () => {
    await request(app).post('/api/presets').send({ presetId: 'preset-a', title: 'A' }).expect(201);
    await request(app).post('/api/presets').send({ presetId: 'preset-b', title: 'B' }).expect(201);

    for (const invalidPayload of [
      { presetId: null, title: 'Unsaved draft', endpoint: 'openAI' },
      { title: 'Missing id', endpoint: 'openAI' },
      { presetId: '' },
      { presetId: { $ne: '' } },
    ]) {
      await request(app).post('/api/presets/delete').send(invalidPayload).expect(400);
    }

    const afterInvalid = await mongoose.models.Preset.find({ user: 'user-1' }).lean();
    expect(afterInvalid.map((p) => p.presetId).sort()).toEqual(['preset-a', 'preset-b']);

    await request(app).post('/api/presets/delete').send({ presetId: 'preset-a' }).expect(201);
    const afterSingle = await mongoose.models.Preset.find({ user: 'user-1' }).lean();
    expect(afterSingle.map((p) => p.presetId)).toEqual(['preset-b']);

    await request(app).post('/api/presets/delete').expect(201);
    const afterClearAll = await mongoose.models.Preset.find({ user: 'user-1' }).lean();
    expect(afterClearAll).toEqual([]);
  });
});

describe('preset content filtering', () => {
  beforeEach(() => {
    mockAppConfig = {};
    mockGetPresets.mockReset();
    mockSavePreset.mockReset();
    mockDeletePresets.mockReset();
  });

  it('returns stored presets unchanged when filters are not configured', async () => {
    const storedPreset = {
      presetId: 'preset-1',
      title: 'PRIVATE-TITLE',
      promptPrefix: 'PRIVATE-PROMPT',
      endpoint: 'openAI',
    };
    mockGetPresets.mockResolvedValue([storedPreset]);

    const response = await request(app).get('/api/presets').expect(200);

    expect(response.body).toEqual([storedPreset]);
    expect(mockGetPresets).toHaveBeenCalledWith('user-1');
  });

  it('redacts every policy-covered field from blocked stored presets', async () => {
    const safePreset = {
      presetId: 'safe-preset',
      title: 'Safe preset',
      promptPrefix: 'Safe instructions',
      endpoint: 'openAI',
    };
    const blockedPreset = {
      _id: 'blocked-record',
      presetId: 'blocked-preset',
      user: 'user-1',
      title: 'PRIVATE-TITLE',
      promptPrefix: 'PRIVATE-PROMPT',
      system: 'PRIVATE-SYSTEM',
      context: 'PRIVATE-CONTEXT',
      instructions: 'PRIVATE-INSTRUCTIONS',
      additional_instructions: 'PRIVATE-ADDITIONAL',
      greeting: 'PRIVATE-GREETING',
      examples: [{ input: 'PRIVATE-INPUT', output: 'PRIVATE-OUTPUT' }],
      endpoint: 'openAI',
      model: 'gpt-safe',
      order: 2,
    };
    mockGetPresets.mockResolvedValue([safePreset, blockedPreset]);
    mockAppConfig = {
      filters: {
        prompts: {
          pii: privatePattern,
        },
      },
    };

    const response = await request(app).get('/api/presets').expect(200);

    expect(response.body[0]).toEqual(safePreset);
    expect(response.body[1]).toEqual({
      _id: 'blocked-record',
      presetId: 'blocked-preset',
      user: 'user-1',
      title: '',
      endpoint: 'openAI',
      model: 'gpt-safe',
      order: 2,
      contentFilterBlocked: true,
    });
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE-');
  });

  it('redacts blocked nested model request fields under the model-parameter scope', async () => {
    mockGetPresets.mockResolvedValue([
      {
        presetId: 'blocked-options',
        title: 'Safe title',
        endpoint: 'openAI',
        options: {
          vendor: {
            routingHint: 'PRIVATE-ROUTE',
          },
        },
      },
    ]);
    mockAppConfig = {
      filters: {
        modelParameters: {
          pii: privatePattern,
        },
      },
    };

    const response = await request(app).get('/api/presets').expect(200);

    expect(response.body).toEqual([
      {
        presetId: 'blocked-options',
        title: '',
        endpoint: 'openAI',
        contentFilterBlocked: true,
      },
    ]);
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE-ROUTE');
  });

  it('fails closed when selected stored preset fields exceed bounded traversal', async () => {
    mockGetPresets.mockResolvedValue([
      {
        presetId: 'oversized-examples',
        title: 'Safe title',
        endpoint: 'openAI',
        examples: Array.from({ length: 4_097 }, () => ({
          input: 'Safe input',
          output: 'Safe output',
        })),
      },
    ]);
    mockAppConfig = {
      filters: {
        prompts: {
          pii: { ...privatePattern, fields: ['example_input'] },
        },
      },
    };

    const response = await request(app).get('/api/presets').expect(200);

    expect(response.body).toEqual([
      {
        presetId: 'oversized-examples',
        title: '',
        endpoint: 'openAI',
        contentFilterBlocked: true,
      },
    ]);
  });

  it('does not apply a message-only policy to stored preset content', async () => {
    const storedPreset = {
      presetId: 'preset-1',
      title: 'PRIVATE-TITLE',
      promptPrefix: 'PRIVATE-PROMPT',
      endpoint: 'openAI',
    };
    mockGetPresets.mockResolvedValue([storedPreset]);
    mockAppConfig = {
      filters: {
        messages: {
          pii: privatePattern,
        },
      },
    };

    const response = await request(app).get('/api/presets').expect(200);

    expect(response.body).toEqual([storedPreset]);
  });
});
