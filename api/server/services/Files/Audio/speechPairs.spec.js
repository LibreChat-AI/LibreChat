jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

const { createServer } = require('node:http');
const { mergeOverrideLayers, createEnvReferencePolicy } = require('@librechat/api');
const { STTService } = require('./STTService');
const { textToSpeech } = require('./TTSService');

let server;
let host;
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.headers.authorization);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ text: 'hello' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  host = `127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests = [];
  process.env.GATEWAY_KEY = 'gateway-key-value';
});

afterEach(() => {
  delete process.env.GATEWAY_KEY;
});

/** The config served with the speech settings a stored document holds. */
function serve(envDestinations) {
  const allowed = { allowedAddresses: [host] };
  const url = `http://${host}/v1/audio`;
  const apiKey = '${GATEWAY_KEY}';
  return mergeOverrideLayers(
    { config: { envDestinations }, speech: { tts: { ...allowed }, stt: { ...allowed } } },
    [
      {
        principalType: 'role',
        principalId: 'USER',
        priority: 10,
        overrides: {
          speech: {
            tts: { openai: { url, apiKey, model: 'tts-1', voices: ['alloy'] } },
            stt: { openai: { url, apiKey, model: 'whisper-1' } },
          },
        },
      },
    ],
    {
      envPolicy: createEnvReferencePolicy({
        config: { envDestinations },
        allowlist: ['GATEWAY_KEY'],
      }),
    },
  );
}

async function transcribe(config) {
  const service = new STTService();
  const [provider, schema, allowedAddresses] = await service.getProviderSchema({ config });
  const audioFile = { originalname: 'a.wav', mimetype: 'audio/wav', size: 1 };
  const audio = { audioBuffer: Buffer.from('audio'), audioFile, language: '' };
  return service.sttRequest(provider, schema, audio, allowedAddresses);
}

async function speak(config) {
  const status = jest.fn(() => ({ end: jest.fn(), send: jest.fn(), json: jest.fn() }));
  const res = {
    status,
    headersSent: false,
    on: jest.fn(),
    end: jest.fn(),
    once: jest.fn(),
    emit: jest.fn(),
    write: jest.fn(),
    setHeader: jest.fn(),
    removeListener: jest.fn(),
  };
  await textToSpeech({ body: { input: 'hi', voice: 'alloy' }, user: { id: 'u1' }, config }, res);
  return status;
}

describe('speech settings a stored document gives a variable', () => {
  it('reach the address the variable is paired with', async () => {
    const config = serve({ GATEWAY_KEY: [`http://${host}`] });
    await expect(transcribe(config)).resolves.toBe('hello');
    expect(requests).toEqual(['Bearer gateway-key-value']);
    speak(config);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(requests).toEqual(['Bearer gateway-key-value', 'Bearer gateway-key-value']);
  });

  it('send nothing anywhere else, and answer that no provider is set', async () => {
    const config = serve();
    await expect(transcribe(config)).rejects.toThrow('No provider is set');
    const status = await speak(config);
    expect(status).toHaveBeenCalledWith(500);
    expect(requests).toEqual([]);
  });

  it('sends OpenAI STT and TTS requests without an Authorization header when apiKey is omitted', async () => {
    const url = `http://${host}/v1/audio`;
    const allowed = { allowedAddresses: [host] };
    const config = {
      config: {
        speech: {
          stt: { ...allowed, openai: { url, model: 'whisper-1' } },
          tts: { ...allowed, openai: { url, model: 'tts-1', voices: ['alloy'] } },
        },
      },
      speech: {
        stt: { ...allowed, openai: { url, model: 'whisper-1' } },
        tts: { ...allowed, openai: { url, model: 'tts-1', voices: ['alloy'] } },
      },
    };

    await expect(transcribe(config)).resolves.toBe('hello');
    await speak(config);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(requests).toEqual([undefined, undefined]);
  });
});
