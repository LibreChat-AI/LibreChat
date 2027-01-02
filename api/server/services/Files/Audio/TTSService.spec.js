const { PassThrough, Readable } = require('node:stream');

jest.mock('axios');
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  genAzureEndpoint: jest.fn(),
  logAxiosError: jest.fn(),
  getSpeechTransport: jest.fn(),
  applySpeechTransport: jest.fn(),
  resolveConfigSecret: jest.fn(),
  normalizeSpeechApiKey: jest.requireActual('@librechat/api').normalizeSpeechApiKey,
  selectTTSVoice: jest.requireActual('@librechat/api').selectTTSVoice,
  prepareOpenAITTSRequest: jest.requireActual('@librechat/api').prepareOpenAITTSRequest,
  capSpeechInput: jest.requireActual('@librechat/api').capSpeechInput,
  streamSpeech: jest.fn(async ({ synthesize }) => {
    await synthesize('streamed sentence');
  }),
  streamSpeechChunks: jest.requireActual('@librechat/api').streamSpeechChunks,
  pipeToResponse: jest.fn(),
  abortOnClose: jest.requireActual('@librechat/api').abortOnClose,
  createSpeechBudget: jest.requireActual('@librechat/api').createSpeechBudget,
  handleTTSServiceError: jest.requireActual('@librechat/api').handleTTSServiceError,
}));
jest.mock('librechat-data-provider', () => ({
  /** Real constants: `validateTTSInput` comes from the built `@librechat/api`, which reads them. */
  ...jest.requireActual('librechat-data-provider'),
  extractEnvVariable: jest.fn((value) => value),
  /* Real selection logic: these tests are about which provider a schema resolves to. */
  listConfiguredSpeechProviders:
    jest.requireActual('librechat-data-provider').listConfiguredSpeechProviders,
  TTSProviders: {
    OPENAI: 'openai',
    AZURE_OPENAI: 'azureOpenAI',
    ELEVENLABS: 'elevenlabs',
    LOCALAI: 'localai',
  },
}));
jest.mock('./streamAudio', () => ({
  getRandomVoiceId: (voices) => voices[0],
  createChunkProcessor: jest.fn(),
  splitTextIntoChunks: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

const axios = require('axios');
const { resolveConfigSecret } = require('@librechat/api');
const { TTSService, getProvider } = require('./TTSService');

it.each(['openai', 'azureOpenAI', 'elevenlabs', 'localai'])(
  'uses the requested %s voice under ALL and falls back only to configured voices',
  async (provider) => {
    const service = new TTSService();
    const select = async (voices, requested) => {
      const schema = { voices, model: 'tts' };
      const voice = await service.getVoice(schema, requested, provider);
      const [url, data] = service.providerStrategies[provider](schema, 'hello', voice, true);
      if (provider === 'elevenlabs') {
        return new URL(url).pathname.split('/').at(-2);
      }
      return provider === 'localai' ? data.model : data.voice;
    };

    await expect(select(['ALL'], 'chosen')).resolves.toBe('chosen');
    await expect(select(['fallback', 'ALL'], 'chosen')).resolves.toBe('chosen');
    await expect(select(['fallback', 'ALL'], 'ALL')).resolves.toBe('fallback');
    await expect(select(['fallback'], 'chosen')).resolves.toBe('fallback');
    const schema = { voices: ['ALL'] };
    await expect(service.getVoice(schema, undefined, provider)).resolves.toBeUndefined();
    await expect(service.getVoice(schema, 'ALL', provider)).resolves.toBeUndefined();
    if (provider === 'elevenlabs') {
      await expect(service.getVoice(schema, 'invalid/voice', provider)).resolves.toBeUndefined();
    }
  },
);

it('sends an OpenAI-compatible request without a voice when ALL is the only choice', async () => {
  const service = new TTSService();
  const schema = { voices: ['ALL'], model: 'tts-1' };
  axios.post.mockResolvedValueOnce({ data: {} });

  const voice = await service.getVoice(schema, undefined, 'openai');
  await service.ttsRequest('openai', schema, { input: 'hello', voice });

  expect(axios.post.mock.calls.at(-1)[1]).toStrictEqual({ input: 'hello', model: 'tts-1' });
});

describe('TTSService provider header construction with an undecryptable apiKey', () => {
  let service;

  beforeEach(() => {
    service = new TTSService();
    resolveConfigSecret.mockReset();
  });

  it('omits the Authorization header for openAIProvider instead of sending "Bearer undefined"', () => {
    const [, , headers] = service.openAIProvider(
      { apiKey: 'v3:0123456789abcdef0123456789abcdef:deadbeef', voices: [] },
      'hi',
      'alloy',
    );
    expect(headers).not.toHaveProperty('Authorization');
  });

  it('sets the Authorization header normally when the key resolves', () => {
    const [, , headers] = service.openAIProvider(
      { apiKey: 'sk-real-key', voices: [] },
      'hi',
      'alloy',
    );
    expect(headers.Authorization).toBe('Bearer sk-real-key');
  });

  it('omits the xi-api-key header for elevenLabsProvider instead of sending "undefined"', () => {
    resolveConfigSecret.mockReturnValue(undefined);
    const [, , headers] = service.elevenLabsProvider(
      { apiKey: 'v3:corrupted', voices: ['ALL'] },
      'hi',
      'voice1',
      false,
    );
    expect(headers).not.toHaveProperty('xi-api-key');
  });

  it('omits the Authorization header for localAIProvider when the key is missing, undecryptable, or an unset env variable', () => {
    resolveConfigSecret.mockReturnValue(undefined);
    const [, , corruptedHeaders] = service.localAIProvider(
      { apiKey: 'v3:corrupted', voices: [] },
      'hi',
      'voice1',
    );
    expect(corruptedHeaders).not.toHaveProperty('Authorization');

    const [, , omittedHeaders] = service.localAIProvider({ voices: [] }, 'hi', 'voice1');
    expect(omittedHeaders).not.toHaveProperty('Authorization');

    resolveConfigSecret.mockReturnValue('${UNSET_LOCALAI_KEY}');
    const [, , unsetHeaders] = service.localAIProvider(
      { apiKey: '${UNSET_LOCALAI_KEY}', voices: [] },
      'hi',
      'voice1',
    );
    expect(unsetHeaders).not.toHaveProperty('Authorization');
  });
});

describe('TTSService schema headers', () => {
  const user = { id: 'u1', email: 'user@example.com' };
  const schema = {
    url: 'https://provider.test/tts',
    apiKey: 'sk-real',
    model: 'tts-1',
    voices: ['alloy'],
    headers: {
      'x-end-user': '{{LIBRECHAT_USER_EMAIL}}',
      authorization: 'Bearer spoofed',
      'content-type': 'text/plain',
    },
  };

  beforeEach(() => {
    axios.post.mockReset();
    resolveConfigSecret.mockReset().mockReturnValue('sk-real');
  });

  it('resolves schema headers for the requesting user and preserves provider headers', async () => {
    const service = new TTSService();
    axios.post.mockResolvedValueOnce({ data: {} });

    await service.ttsRequest('openai', schema, { input: 'hi', voice: 'alloy', user });

    expect(axios.post.mock.calls.at(-1)[2].headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-real',
      'x-end-user': 'user@example.com',
    });
  });

  it('forwards req.user through chunked processTextToSpeech and streamAudio', async () => {
    const { splitTextIntoChunks, createChunkProcessor } = require('./streamAudio');
    const service = new TTSService();
    jest.spyOn(service, 'getVoice').mockResolvedValue('alloy');
    splitTextIntoChunks.mockReturnValue([{ text: 'chunk one', isFinished: true }]);
    createChunkProcessor.mockReturnValue(jest.fn());
    axios.post
      .mockResolvedValueOnce({ data: Readable.from(['audio-chunk']) })
      .mockResolvedValueOnce({ data: Readable.from(['audio-stream']) });

    const chunkRes = Object.assign(new PassThrough(), {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
    });
    chunkRes.resume();

    await service.processTextToSpeech(
      {
        user,
        body: { input: 'a'.repeat(5000), voice: 'alloy' },
        config: { speech: { tts: { openai: schema } } },
      },
      chunkRes,
    );

    const streamRes = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
      once: jest.fn(),
    };

    await service.streamAudio(
      {
        user,
        body: { messageId: 'm1', voice: 'alloy' },
        config: { speech: { tts: { openai: schema } } },
      },
      streamRes,
    );

    expect(axios.post).toHaveBeenCalledTimes(2);
    for (const call of axios.post.mock.calls) {
      expect(call[2].headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk-real',
        'x-end-user': 'user@example.com',
      });
    }
  });
});

describe('TTSService getProvider detection', () => {
  const buildConfig = (tts) => ({ speech: { tts } });

  it('resolves exactly one provider when allowedAddresses is set alongside it', async () => {
    const provider = await getProvider(
      buildConfig({
        allowedAddresses: ['localhost:11434'],
        localai: { url: 'http://localhost:11434/tts', apiKey: 'sk' },
      }),
    );
    expect(provider).toBe('localai');
  });

  it('reports "No provider is set" when only allowedAddresses is present', async () => {
    await expect(
      getProvider(buildConfig({ allowedAddresses: ['localhost:11434'] })),
    ).rejects.toThrow('No provider is set');
  });

  it('reports "Multiple providers" when two providers are set even with allowedAddresses', async () => {
    await expect(
      getProvider(
        buildConfig({
          allowedAddresses: ['localhost:11434'],
          openai: { url: 'http://localhost:11434', apiKey: 'sk' },
          localai: { url: 'http://localhost:11434/tts', apiKey: 'sk' },
        }),
      ),
    ).rejects.toThrow('Multiple providers are set');
  });
});

describe('TTSService input cap', () => {
  it('sends a provider only the text up to the configured cap', async () => {
    const service = new TTSService();
    jest.spyOn(service, 'getVoice').mockResolvedValue('alloy');
    const ttsRequest = jest.spyOn(service, 'ttsRequest').mockResolvedValue({ data: {} });
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
      once: jest.fn(),
    };

    await service.processTextToSpeech(
      {
        body: { input: 'a'.repeat(11) },
        config: {
          speech: { tts: { maxInputChars: 10, openai: { apiKey: 'sk', model: 'tts-1' } } },
        },
      },
      res,
    );

    expect(ttsRequest).toHaveBeenCalledTimes(1);
    expect(ttsRequest.mock.calls[0][2]).toEqual({
      input: 'a'.repeat(10),
      voice: 'alloy',
      user: undefined,
    });
    expect(res.status).not.toHaveBeenCalled();
  });

  it('refuses a non-text body before calling any provider', async () => {
    const service = new TTSService();
    const ttsRequest = jest.spyOn(service, 'ttsRequest');
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
      once: jest.fn(),
    };

    await service.processTextToSpeech(
      {
        body: { input: ['a'.repeat(30_000)] },
        config: { speech: { tts: { openai: { apiKey: 'sk', model: 'tts-1' } } } },
      },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('Missing text in request body');
    expect(ttsRequest).not.toHaveBeenCalled();
  });
});

describe('TTSService chunked speech deadlines', () => {
  it('gives each chunk its own deadline and destroys a started response when a later chunk fails', async () => {
    const { splitTextIntoChunks } = require('./streamAudio');
    const service = new TTSService();
    jest.spyOn(service, 'getVoice').mockResolvedValue('alloy');
    splitTextIntoChunks.mockReturnValue([
      { text: 'first', isFinished: false },
      { text: 'second', isFinished: true },
    ]);
    const ttsRequest = jest
      .spyOn(service, 'ttsRequest')
      .mockResolvedValueOnce({ data: Readable.from(['audio-first']) })
      .mockRejectedValueOnce(new Error('Exceeded timeouts.speechMs'));
    const res = Object.assign(new PassThrough(), {
      headersSent: true,
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
    });
    res.resume();
    const destroySpy = jest.spyOn(res, 'destroy');

    await service.processTextToSpeech(
      {
        body: { input: 'a'.repeat(5000) },
        config: {
          speech: { tts: { maxInputChars: 6000, openai: { apiKey: 'sk', model: 'tts-1' } } },
        },
      },
      res,
    );

    expect(ttsRequest).toHaveBeenCalledTimes(2);
    expect(ttsRequest.mock.calls[0][4].signal).not.toBe(ttsRequest.mock.calls[1][4].signal);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });
});

describe('TTSService read aloud prefetch', () => {
  it('requests the next chunks before writing the current one, and writes them in order', async () => {
    const { splitTextIntoChunks } = require('./streamAudio');
    const service = new TTSService();
    jest.spyOn(service, 'getVoice').mockResolvedValue('alloy');
    splitTextIntoChunks.mockReturnValue([
      { text: 'one', isFinished: false },
      { text: 'two', isFinished: false },
      { text: 'three', isFinished: true },
    ]);
    const events = [];
    jest.spyOn(service, 'ttsRequest').mockImplementation(async (_p, _s, { input }) => {
      events.push(`request ${input}`);
      return { data: Readable.from([`<${input}>`]) };
    });
    const res = Object.assign(new PassThrough(), {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
    });
    let audio = '';
    res.on('data', (chunk) => {
      const value = chunk.toString();
      audio += value;
      events.push(`write ${value}`);
    });

    await service.processTextToSpeech(
      {
        body: { input: 'a'.repeat(5000) },
        config: {
          speech: { tts: { prefetchChunks: 4, openai: { apiKey: 'sk', model: 'tts-1' } } },
        },
      },
      res,
    );

    expect(audio).toBe('<one><two><three>');
    expect(events).toEqual([
      'request one',
      'request two',
      'request three',
      'write <one>',
      'write <two>',
      'write <three>',
    ]);
  });

  it('preserves serial synthesis by default when speech.tts.prefetchChunks is omitted', async () => {
    const { splitTextIntoChunks } = require('./streamAudio');
    const service = new TTSService();
    jest.spyOn(service, 'getVoice').mockResolvedValue('alloy');
    splitTextIntoChunks.mockReturnValue([
      { text: 'one', isFinished: false },
      { text: 'two', isFinished: false },
      { text: 'three', isFinished: true },
    ]);
    const events = [];
    jest.spyOn(service, 'ttsRequest').mockImplementation(async (_p, _s, { input }) => {
      events.push(`request ${input}`);
      return { data: Readable.from([`<${input}>`]) };
    });
    const res = Object.assign(new PassThrough(), {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
    });
    res.on('data', (chunk) => events.push(`write ${chunk.toString()}`));

    await service.processTextToSpeech(
      {
        body: { input: 'a'.repeat(5000) },
        config: {
          speech: { tts: { openai: { apiKey: 'sk', model: 'tts-1' } } },
        },
      },
      res,
    );

    expect(events).toEqual([
      'request one',
      'write <one>',
      'request two',
      'write <two>',
      'request three',
      'write <three>',
    ]);
  });
});
