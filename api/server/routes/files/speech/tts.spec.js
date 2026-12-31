const express = require('express');
const request = require('supertest');

const mockBlockResponse = {
  error: 'content_filter_block',
  message: 'Submitted content contains a protected value. Remove it and try again.',
  source: 'message',
  field: 'text',
};

jest.mock('@librechat/api', () => ({
  formLimits: jest.requireActual('@librechat/api').formLimits,
  ErrorController: jest.requireActual('@librechat/api').ErrorController,
  MAX_FORM_FIELDS: jest.requireActual('@librechat/api').MAX_FORM_FIELDS,
  createPlaybackHandler: jest.requireActual('@librechat/api').createPlaybackHandler,
  OpenIDReauthRequiredError: jest.requireActual('@librechat/api').OpenIDReauthRequiredError,
  inspectContent: jest.fn(),
  extractStoredMessageContent: jest.fn((input) => [input]),
  contentFilterBlockResponse: jest.fn(() => mockBlockResponse),
  restoreTenantContextFromReq: (req, res, next) => next(),
  rejectNonStringUploadFields: (req, res, next) => next(),
}));

jest.mock('~/server/services/Files/Audio', () => ({
  getVoices: jest.fn(),
  streamAudio: jest.fn(),
  textToSpeech: jest.fn((req, res) => res.sendStatus(200)),
}));

jest.mock('~/cache', () => ({
  distributedLock: jest.requireActual('@librechat/api').createDistributedLock(),
}));

const {
  inspectContent,
  ErrorController,
  MAX_FORM_FIELDS,
  OpenIDReauthRequiredError,
  extractStoredMessageContent,
  contentFilterBlockResponse,
} = require('@librechat/api');
const { streamAudio, textToSpeech } = require('~/server/services/Files/Audio');
const router = require('./tts');

const createApp = (config, user) => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = user;
    req.config = config;
    next();
  });
  app.use(router);
  app.use(ErrorController);
  return app;
};

describe('manual TTS content filtering', () => {
  beforeEach(() => {
    inspectContent.mockReturnValue(null);
  });

  it('refuses a form with too many fields before calling the TTS provider', async () => {
    const send = (count) =>
      Array.from({ length: count }).reduce(
        (form, _, index) => form.field(`field${index}`, 'value'),
        request(createApp({})).post('/manual'),
      );
    textToSpeech.mockClear();

    const refused = await send(MAX_FORM_FIELDS + 1);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ message: 'Too many form fields' });
    expect(textToSpeech).not.toHaveBeenCalled();

    expect((await send(MAX_FORM_FIELDS)).status).toBe(200);
    textToSpeech.mockClear();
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

describe('automatic TTS playback', () => {
  const post = (id = 'user', tenantId = 'tenant', body = { runId: 'run' }) =>
    request(createApp({}, { id, tenantId })).post('/').send(body);

  it('only excludes the same tenant, user and run until the owner finishes', async () => {
    const started = Promise.withResolvers();
    const owner = Promise.withResolvers();
    streamAudio.mockImplementationOnce(() => {
      started.resolve();
      return owner.promise;
    });
    const first = post().then((res) => res.status);
    await started.promise;
    try {
      await post().expect(401);
      await post('other').expect(200);
      await post('user', 'other').expect(200);
      await post().expect(401);
    } finally {
      owner.resolve();
      expect(await first).toBe(200);
    }
    await post().expect(200);
  });

  it('allows immediate retry after failure without exposing provider details', async () => {
    streamAudio.mockRejectedValueOnce(new Error('private provider details'));
    const response = await post().expect(500);
    expect(response.body).toEqual({ error: 'Failed to stream audio' });
    await post().expect(200);
  });

  it('preserves 401 OpenID reauth responses and releases the playback lock', async () => {
    streamAudio.mockRejectedValueOnce(new OpenIDReauthRequiredError('Session expired'));
    const response = await post().expect(401);
    expect(response.body).toEqual({ error: 'invalid_token', message: 'Session expired' });
    await post().expect(200);
  });

  it('releases on disconnect even while the provider is still pending', async () => {
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const pending = Promise.withResolvers();
    streamAudio.mockImplementationOnce((req, res) => {
      res.once('close', closed.resolve);
      started.resolve();
      return pending.promise;
    });
    const server = createApp({}, { id: 'user', tenantId: 'tenant' }).listen(0);
    try {
      const client = request(server).post('/').send({ runId: 'run' });
      client.end(() => {});
      await started.promise;
      client.abort();
      await closed.promise;
      expect((await post()).status).toBe(200);
    } finally {
      pending.resolve();
      server.close();
    }
  });

  it('accepts omitted run IDs and rejects invalid supplied IDs', async () => {
    expect((await post('user', 'tenant', {})).status).toBe(200);
    for (const runId of [null, {}, '  ']) {
      await post('user', 'tenant', { runId }).expect(400);
    }
  });
});
