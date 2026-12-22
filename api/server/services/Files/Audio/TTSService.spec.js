const { PassThrough, Readable } = require('node:stream');

jest.mock('axios');
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  genAzureEndpoint: jest.fn(),
  logAxiosError: jest.fn(),
  applyAxiosProxyConfig: jest.fn(),
  resolveConfigSecret: jest.fn(),
  capSpeechInput: jest.requireActual('@librechat/api').capSpeechInput,
  streamSpeechChunks: jest.requireActual('@librechat/api').streamSpeechChunks,
  pipeToResponse: jest.fn(),
  abortOnClose: jest.requireActual('@librechat/api').abortOnClose,
  createSpeechBudget: jest.requireActual('@librechat/api').createSpeechBudget,
  getSpeechChunkChars: jest.requireActual('@librechat/api').getSpeechChunkChars,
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
  getRandomVoiceId: jest.fn(),
  createChunkProcessor: jest.fn(),
  splitTextIntoChunks: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

const { resolveConfigSecret } = require('@librechat/api');
const { TTSService, getProvider } = require('./TTSService');

describe('TTSService provider header construction with an undecryptable apiKey', () => {
  let service;

  beforeEach(() => {
    service = new TTSService();
    resolveConfigSecret.mockReset();
  });

  it('omits the Authorization header for openAIProvider instead of sending "Bearer undefined"', () => {
    resolveConfigSecret.mockReturnValue(undefined);
    const [, , headers] = service.openAIProvider(
      { apiKey: 'v3:corrupted', voices: [] },
      'hi',
      'alloy',
    );
    expect(headers).not.toHaveProperty('Authorization');
  });

  it('sets the Authorization header normally when the key resolves', () => {
    resolveConfigSecret.mockReturnValue('sk-real-key');
    const [, , headers] = service.openAIProvider({ apiKey: 'v3:ok', voices: [] }, 'hi', 'alloy');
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

  it('omits the Authorization header for localAIProvider instead of sending "Bearer undefined"', () => {
    resolveConfigSecret.mockReturnValue(undefined);
    const [, , headers] = service.localAIProvider(
      { apiKey: 'v3:corrupted', voices: [] },
      'hi',
      'voice1',
    );
    expect(headers).not.toHaveProperty('Authorization');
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
    expect(ttsRequest.mock.calls[0][2]).toEqual({ input: 'a'.repeat(10), voice: 'alloy' });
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

describe('TTSService read aloud chunking', () => {
  it.each([
    ['sentence-sized chunks by default', {}, 300],
    ['speech.tts.chunkChars', { chunkChars: 1000 }, 1000],
  ])('splits text longer than one chunk with %s', async (_name, tts, chunkChars) => {
    const { splitTextIntoChunks } = require('./streamAudio');
    const service = new TTSService();
    jest.spyOn(service, 'getVoice').mockResolvedValue('alloy');
    splitTextIntoChunks.mockReturnValue([]);
    const ttsRequest = jest.spyOn(service, 'ttsRequest').mockResolvedValue({ data: {} });
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      setHeader: jest.fn(),
      once: jest.fn(),
      end: jest.fn(),
    };
    const input = 'Sentence. '.repeat(120);

    await service.processTextToSpeech(
      {
        body: { input },
        config: { speech: { tts: { ...tts, openai: { apiKey: 'sk', model: 'tts-1' } } } },
      },
      res,
    );

    expect(splitTextIntoChunks).toHaveBeenLastCalledWith(input, chunkChars);
    expect(ttsRequest).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalledTimes(1);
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
