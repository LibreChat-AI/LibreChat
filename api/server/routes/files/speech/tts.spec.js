const express = require('express');
const request = require('supertest');

const mockBlockResponse = {
  error: 'content_filter_block',
  message: 'Submitted content contains a protected value. Remove it and try again.',
  source: 'message',
  field: 'text',
};

jest.mock('@librechat/api', () => ({
  inspectContent: jest.fn(),
  extractStoredMessageContent: jest.fn((input) => [input]),
  contentFilterBlockResponse: jest.fn(() => mockBlockResponse),
  restoreTenantContextFromReq: (req, res, next) => next(),
  rejectNonStringUploadFields: (req, res, next) => next(),
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn() },
}));

jest.mock('librechat-data-provider', () => ({
  CacheKeys: { AUDIO_RUNS: 'audio-runs' },
  hasActivePiiFields: jest.fn((pii, candidates) => {
    if (pii == null) {
      return false;
    }
    const hasPatterns =
      pii.starterPatterns == null ||
      pii.starterPatterns.length > 0 ||
      (pii.customPatterns?.length ?? 0) > 0;
    return (
      hasPatterns && candidates.some((field) => pii.fields == null || pii.fields.includes(field))
    );
  }),
}));

jest.mock('~/server/services/Files/Audio', () => ({
  getVoices: jest.fn(),
  streamAudio: jest.fn(),
  textToSpeech: jest.fn((req, res) => res.sendStatus(200)),
}));

jest.mock('~/cache', () => ({
  getLogStores: jest.fn(),
}));

const {
  inspectContent,
  extractStoredMessageContent,
  contentFilterBlockResponse,
} = require('@librechat/api');
const { textToSpeech } = require('~/server/services/Files/Audio');
const { getLogStores } = require('~/cache');
const router = require('./tts');

const createApp = (config) => {
  const app = express();
  app.use((req, res, next) => {
    req.config = config;
    next();
  });
  app.use(router);
  return app;
};

describe('manual TTS content filtering', () => {
  beforeEach(() => {
    inspectContent.mockReturnValue(null);
  });

  it('blocks configured message content before calling the TTS provider', async () => {
    const filters = { messages: { pii: {} } };
    const finding = {
      label: 'protected value',
      source: 'message',
      field: 'text',
    };
    inspectContent.mockReturnValueOnce(finding);

    const response = await request(createApp({ filters }))
      .post('/manual')
      .field('input', 'submitted text');

    expect(response.status).toBe(400);
    expect(response.body).toEqual(mockBlockResponse);
    expect(extractStoredMessageContent).toHaveBeenCalledWith({ text: 'submitted text' });
    expect(inspectContent).toHaveBeenCalledWith([{ text: 'submitted text' }], {
      filters,
    });
    expect(contentFilterBlockResponse).toHaveBeenCalledWith(finding);
    expect(textToSpeech).not.toHaveBeenCalled();
  });

  it('preserves the default-off path without inspecting the input', async () => {
    const response = await request(createApp({})).post('/manual').field('input', 'submitted text');

    expect(response.status).toBe(200);
    expect(inspectContent).not.toHaveBeenCalled();
    expect(textToSpeech).toHaveBeenCalledTimes(1);
  });

  it('preserves the input path when the selected message policy has no active patterns', async () => {
    const filters = {
      messages: {
        pii: { fields: ['text'], starterPatterns: [], customPatterns: [] },
      },
    };

    const response = await request(createApp({ filters }))
      .post('/manual')
      .field('input', 'submitted text');

    expect(response.status).toBe(200);
    expect(inspectContent).not.toHaveBeenCalled();
    expect(textToSpeech).toHaveBeenCalledTimes(1);
  });

  it('does not broaden the legacy chat-only filter to manual TTS', async () => {
    const response = await request(createApp({ messageFilter: { pii: {} } }))
      .post('/manual')
      .field('input', 'submitted text');

    expect(response.status).toBe(200);
    expect(inspectContent).not.toHaveBeenCalled();
    expect(textToSpeech).toHaveBeenCalledTimes(1);
  });
});

describe("AUDIO_RUNS run lock", () => {
  const createAuthedApp = (userId) => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: userId };
      req.config = {};
      next();
    });
    app.use(router);
    return app;
  };

  const store = () => {
    const map = new Map();
    return {
      get: jest.fn(async (k) => map.get(k)),
      set: jest.fn(async (k, v) => map.set(k, v)),
      delete: jest.fn(async (k) => map.delete(k)),
      map,
    };
  };

  it("releases the run key after the stream completes, so the same runId can run again", async () => {
    const cache = store();
    getLogStores.mockReturnValue(cache);
    const app = createAuthedApp("user-1");

    const first = await request(app).post("/").send({ runId: "run-1" });
    expect(first.status).toBe(200);
    expect(cache.map.size).toBe(0);

    const second = await request(app).post("/").send({ runId: "run-1" });
    expect(second.status).toBe(200);
  });

  it("scopes the run key by user, so two users with the same runId do not collide", async () => {
    const cache = store();
    getLogStores.mockReturnValue(cache);

    const first = await request(createAuthedApp("user-1")).post("/").send({ runId: "shared" });
    const second = await request(createAuthedApp("user-2")).post("/").send({ runId: "shared" });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  it("rejects a non-string runId instead of stringifying it into the key", async () => {
    const cache = store();
    getLogStores.mockReturnValue(cache);
    const app = createAuthedApp("user-1");

    const response = await request(app).post("/").send({ runId: { evil: true } });
    expect(response.status).toBe(400);
    expect(cache.set).not.toHaveBeenCalled();
  });
});
