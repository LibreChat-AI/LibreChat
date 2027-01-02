import { Readable } from 'node:stream';
import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import {
  STTRefusalError,
  resolveSTTLanguage,
  handleSTTServiceError,
  sanitizeSTTExtraParams,
  prepareOpenAISTTRequest,
  getValidatedLanguageCode,
  prepareAzureOpenAISTTRequest,
} from './stt';
import { EmptyExtractedTextError } from './upload/errors';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

describe('STT OpenAI request preparation', () => {
  const baseSchema = {
    url: 'http://whisper.local/v1/audio/transcriptions',
    apiKey: 'test-key',
    model: 'whisper-1',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getValidatedLanguageCode', () => {
    it.each([
      ['pl', 'pl'],
      ['en', 'en'],
      ['en-US', 'en'],
      ['EN-US', 'en'],
      ['pt-br', 'pt'],
      [' zh-CN ', 'zh'],
    ])('normalizes valid locale %p to %p', (input, expected) => {
      expect(getValidatedLanguageCode(input)).toBe(expected);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([undefined, null, '', '   '])('returns null silently for empty input %p', (input) => {
      expect(getValidatedLanguageCode(input)).toBeNull();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('warns without echoing submitted invalid language strings', () => {
      const secret = 'PRIVATE-LANGUAGE@example.com';
      expect(getValidatedLanguageCode(secret)).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid language format'));
      expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toContain(secret);
    });

    it('warns without crashing for non-string language payloads', () => {
      expect(getValidatedLanguageCode(['en', 'pl'])).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid language format'));
    });
  });

  describe('resolveSTTLanguage', () => {
    it('prefers a non-empty client language over the server fallback', () => {
      expect(resolveSTTLanguage('en-US', 'pl')).toBe('en-US');
    });

    it.each([undefined, null, '', '   '])(
      'falls back to server language when client language is %p',
      (clientLanguage) => {
        expect(resolveSTTLanguage(clientLanguage, 'pl')).toBe('pl');
      },
    );

    it('preserves non-empty invalid client values so validation warns instead of silently replacing them', () => {
      expect(resolveSTTLanguage('invalid-lang', 'pl')).toBe('invalid-lang');
      expect(resolveSTTLanguage(['en'], 'pl')).toEqual(['en']);
    });
  });

  describe('sanitizeSTTExtraParams', () => {
    it('keeps valid primitive parameters including falsy values', () => {
      expect(
        sanitizeSTTExtraParams({
          vad_filter: true,
          word_timestamps: false,
          temperature: 0,
          beam_size: 5,
          prompt: '',
          hotwords: 'LibreChat',
        }),
      ).toEqual({
        vad_filter: true,
        word_timestamps: false,
        temperature: 0,
        beam_size: 5,
        prompt: '',
        hotwords: 'LibreChat',
      });
    });

    it('filters reserved keys, response-contract keys, prototype keys, empty keys, and non-primitive values', () => {
      const input = JSON.parse(
        '{"file":"bad","model":"other","language":"fr","stream":true,"response_format":"text","__proto__":"pollute","constructor":"bad","prototype":"bad","":"empty","nil":null,"nested":{"a":1},"arr":[1],"ok":true}',
      ) as Record<string, unknown>;
      input.inf = Number.POSITIVE_INFINITY;
      input.nan = Number.NaN;

      const result = sanitizeSTTExtraParams(input);
      expect(result).toEqual({ ok: true });
      expect(({} as Record<string, unknown>).pollute).toBeUndefined();
    });

    it.each([undefined, null, []])('returns an empty object for %p', (input) => {
      expect(sanitizeSTTExtraParams(input as Record<string, unknown> | null)).toEqual({});
    });
  });

  describe('prepareOpenAISTTRequest', () => {
    it.each([undefined, '', '   ', null, ' gpt-transcribe '])(
      'defaults model %p to gpt-transcribe when url is omitted or empty',
      (model) => {
        const audio = Buffer.from('audio');
        for (const url of [undefined, '', '  ']) {
          const [, data] = prepareOpenAISTTRequest({ url, model, language: 'pl-PL' }, audio);
          expect(data).toEqual({ file: audio, model: 'gpt-transcribe', languages: ['pl'] });
        }
      },
    );

    it.each(['', '   '])('preserves string model %p on a custom URL', (model) => {
      const audio = Buffer.from('audio');
      const [, data] = prepareOpenAISTTRequest({ ...baseSchema, model, language: 'pl-PL' }, audio);
      expect(data).toEqual({ file: audio, model, language: 'pl' });
    });

    it.each([undefined, null])('rejects missing or null model %p on a custom URL', (model) => {
      const audio = Buffer.from('audio');
      expect(() => prepareOpenAISTTRequest({ ...baseSchema, model }, audio)).toThrow('model');
    });

    it.each(['gpt-transcribe', 'gpt-transcribe-2026-03-01'])(
      'sends the client language as a list for %s and omits it for auto-detection',
      (model) => {
        const audio = Buffer.from('audio');
        const schema = {
          ...baseSchema,
          model,
          extraParams: { language: 'fr', languages: 'de', 'languages[]': 'es' },
        };
        const [, data] = prepareOpenAISTTRequest({ ...schema, language: 'pl' }, audio, 'en-US');
        expect(data).toEqual({ file: audio, model, languages: ['en'] });
        expect(prepareOpenAISTTRequest(schema, audio)[1]).toEqual({ file: audio, model });
      },
    );

    it.each(['whisper-1', 'gpt-4o-transcribe', 'gpt-live-transcribe', 'vendor/gpt-transcribe'])(
      'keeps the singular language for %s',
      (model) => {
        const audio = Buffer.from('audio');
        const [, data] = prepareOpenAISTTRequest({ ...baseSchema, model }, audio, 'en-US');
        expect(data).toEqual({ file: audio, model, language: 'en' });
      },
    );

    it('uses the default OpenAI URL when schema url is omitted', () => {
      const stream = Readable.from(Buffer.from('audio'));
      const [url, data, headers] = prepareOpenAISTTRequest(
        { apiKey: 'sk-test', model: 'whisper-1' },
        stream,
      );

      expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
      expect(data).toEqual({ file: stream, model: 'whisper-1' });
      expect(headers).toEqual({
        'Content-Type': 'multipart/form-data',
        Authorization: 'Bearer sk-test',
      });
    });

    it('expands env placeholders in schema url, including path suffixes', () => {
      const previous = process.env.STT_BASE_URI;
      process.env.STT_BASE_URI = 'http://127.0.0.1:8000';
      try {
        const [url] = prepareOpenAISTTRequest(
          {
            url: '${STT_BASE_URI}/audio/stt',
            apiKey: 'sk-test',
            model: 'whisper-1',
          },
          Buffer.from('audio'),
        );
        expect(url).toBe('http://127.0.0.1:8000/audio/stt');
      } finally {
        if (previous === undefined) {
          delete process.env.STT_BASE_URI;
        } else {
          process.env.STT_BASE_URI = previous;
        }
      }
    });

    it('omits Authorization header when apiKey is missing, empty, whitespace, or an unset env variable', () => {
      const envName = 'UNSET_STT_OPENAI_API_KEY_SPEC';
      const setEnvName = 'SET_STT_OPENAI_API_KEY_SPEC';
      delete process.env[envName];
      process.env[setEnvName] = 'sk-from-env';
      try {
        for (const apiKey of [undefined, '', '   ', `\${${envName}}`, ` \${${envName}} `]) {
          const [, , headers] = prepareOpenAISTTRequest(
            { url: baseSchema.url, model: 'whisper-1', ...(apiKey !== undefined && { apiKey }) },
            Buffer.from('audio'),
          );
          expect(headers).toEqual({ 'Content-Type': 'multipart/form-data' });
          expect(headers.Authorization).toBeUndefined();
        }

        const [, , resolvedHeaders] = prepareOpenAISTTRequest(
          { url: baseSchema.url, model: 'whisper-1', apiKey: `\${${setEnvName}}` },
          Buffer.from('audio'),
        );
        expect(resolvedHeaders.Authorization).toBe('Bearer sk-from-env');
      } finally {
        delete process.env[envName];
        delete process.env[setEnvName];
      }
    });

    it('prefers client language over schema language', () => {
      const [, data] = prepareOpenAISTTRequest(
        { ...baseSchema, language: 'pl' },
        Buffer.from('audio'),
        'en-US',
      );
      expect(data.language).toBe('en');
    });

    it('falls back to schema language when client language is empty, whitespace, or omitted', () => {
      for (const clientLanguage of ['', '   ', undefined]) {
        const [, data] = prepareOpenAISTTRequest(
          { ...baseSchema, language: 'pl-PL' },
          Buffer.from('audio'),
          clientLanguage,
        );
        expect(data.language).toBe('pl');
      }
    });

    it('omits language when neither client nor schema configures one', () => {
      const [, data] = prepareOpenAISTTRequest(baseSchema, Buffer.from('audio'), '');
      expect(data.language).toBeUndefined();
    });

    it('forwards safe extraParams and never allows reserved fields to override core payload fields', () => {
      const stream = Readable.from(Buffer.from('audio'));
      const [, data] = prepareOpenAISTTRequest(
        {
          ...baseSchema,
          language: 'pl',
          extraParams: {
            file: 'evil',
            model: 'evil-model',
            language: 'de',
            vad_filter: true,
            temperature: 0,
            prompt: 'custom terms',
          },
        },
        stream,
        '',
      );

      expect(data.file).toBe(stream);
      expect(data.model).toBe('whisper-1');
      expect(data.language).toBe('pl');
      expect(data.vad_filter).toBe(true);
      expect(data.temperature).toBe(0);
      expect(data.prompt).toBe('custom terms');
    });

    it('prevents extraParams.language from injecting a language when no language is set', () => {
      const [, data] = prepareOpenAISTTRequest(
        {
          ...baseSchema,
          extraParams: { language: 'not-a-valid-code', vad_filter: true },
        },
        Buffer.from('audio'),
        '',
      );

      expect(data.language).toBeUndefined();
      expect(data.vad_filter).toBe(true);
    });

    it('merges configured headers with user placeholders beneath provider headers', () => {
      const [, , headers] = prepareOpenAISTTRequest(
        {
          ...baseSchema,
          headers: {
            'x-end-user': '{{LIBRECHAT_USER_EMAIL}}',
            authorization: 'Bearer spoofed',
            'content-type': 'text/plain',
          },
        },
        Buffer.from('audio'),
        '',
        { id: 'u1', email: 'user@example.com' },
      );

      expect(headers).toEqual({
        'Content-Type': 'multipart/form-data',
        Authorization: 'Bearer test-key',
        'x-end-user': 'user@example.com',
      });
    });
  });
});

describe('handleSTTServiceError', () => {
  const createResponse = () => {
    const res = {
      status: jest.fn(),
      json: jest.fn(),
      sendStatus: jest.fn(),
    };
    res.status.mockReturnValue(res);
    return res as unknown as Response & {
      status: jest.Mock;
      json: jest.Mock;
      sendStatus: jest.Mock;
    };
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('answers 400 with a stable code and no error log when the transcript is empty', () => {
    const res = createResponse();

    handleSTTServiceError(
      new EmptyExtractedTextError('STT service returned no readable text'),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      code: 'EMPTY_EXTRACTED_TEXT',
      message: 'com_error_files_no_readable_text',
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('maps speech service refusals to 4xx codes without leaking provider text and keeps other failures as 500', () => {
    const secret = 'PRIVATE-PROVIDER-TEXT sk-secret-key';

    const refusals: Array<{ status: number; data: unknown; code: string; message: string }> = [
      {
        status: 400,
        data: { error: { message: secret } },
        code: 'STT_AUDIO_REJECTED',
        message: 'com_ui_speech_transcription_failed',
      },
      {
        status: 400,
        data: secret,
        code: 'STT_AUDIO_REJECTED',
        message: 'com_ui_speech_transcription_failed',
      },
      {
        status: 413,
        data: { error: { message: secret } },
        code: 'STT_AUDIO_TOO_LARGE',
        message: 'com_ui_speech_audio_too_large',
      },
      {
        status: 415,
        data: secret,
        code: 'STT_UNSUPPORTED_AUDIO',
        message: 'com_ui_speech_audio_unsupported',
      },
      {
        status: 429,
        data: { error: { message: secret } },
        code: 'STT_RATE_LIMITED',
        message: 'com_ui_speech_busy',
      },
    ];

    for (const entry of refusals) {
      jest.clearAllMocks();
      const res = createResponse();
      const error = Object.assign(new Error(secret), {
        response: { status: entry.status, data: entry.data },
      });

      handleSTTServiceError(error, res);

      expect(res.status).toHaveBeenCalledWith(entry.status);
      expect(res.json).toHaveBeenCalledWith({ code: entry.code, message: entry.message });
      expect(logger.error).toHaveBeenCalledWith(
        `[STT] An error occurred while processing the audio (status ${entry.status}):`,
        { type: 'Error', status: entry.status },
      );
      expect(JSON.stringify(res.json.mock.calls)).not.toContain(secret);
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(secret);
    }

    const internalCases: Array<{
      error: Error;
      expectedMessage: string;
      expectedLog: Record<string, unknown>;
    }> = [
      {
        error: Object.assign(new Error(secret), { response: { status: 401, data: secret } }),
        expectedMessage: '[STT] An error occurred while processing the audio (status 401):',
        expectedLog: { type: 'Error', status: 401 },
      },
      {
        error: Object.assign(new Error(secret), { response: { status: 500, data: secret } }),
        expectedMessage: '[STT] An error occurred while processing the audio (status 500):',
        expectedLog: { type: 'Error', status: 500 },
      },
      {
        error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
        expectedMessage: '[STT] An error occurred while processing the audio (timeout):',
        expectedLog: { type: 'Error', reason: 'timeout' },
      },
      {
        error: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        expectedMessage: '[STT] An error occurred while processing the audio (unreachable):',
        expectedLog: { type: 'Error', reason: 'unreachable' },
      },
    ];

    for (const entry of internalCases) {
      jest.clearAllMocks();
      const res = createResponse();

      handleSTTServiceError(entry.error, res);

      expect(res.sendStatus).toHaveBeenCalledWith(500);
      expect(logger.error).toHaveBeenCalledWith(entry.expectedMessage, entry.expectedLog);
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(secret);
    }
  });
});

describe('prepareAzureOpenAISTTRequest', () => {
  const baseSchema = {
    instanceName: 'my-inst',
    deploymentName: 'whisper-dep',
    apiVersion: '2024-02-01',
  };
  const audioFile = { originalname: 'clip.wav', mimetype: 'audio/wav', size: 5 };

  it('builds the Azure STT URL, FormData, and api-key header, omitting api-key when missing, blank, or unset', () => {
    const envName = 'UNSET_AZURE_STT_KEY_SPEC';
    delete process.env[envName];

    const [url, formData, headers] = prepareAzureOpenAISTTRequest(
      { ...baseSchema, apiKey: 'az-stt-key' },
      Buffer.from('audio'),
      audioFile,
      'en-US',
    );
    expect(url).toBe(
      'https://my-inst.openai.azure.com/openai/deployments/whisper-dep/audio/transcriptions?api-version=2024-02-01',
    );
    expect(formData.getHeaders()['content-type']).toMatch(/^multipart\/form-data;/);
    expect(headers['api-key']).toBe('az-stt-key');
    expect(headers['content-type']).toMatch(/^multipart\/form-data;/);

    for (const apiKey of [undefined, '', '   ', `\${${envName}}`]) {
      const [, , keylessHeaders] = prepareAzureOpenAISTTRequest(
        { ...baseSchema, ...(apiKey !== undefined && { apiKey }) },
        Buffer.from('audio'),
        audioFile,
      );
      expect(keylessHeaders['api-key']).toBeUndefined();
      expect(keylessHeaders['content-type']).toMatch(/^multipart\/form-data;/);
    }
  });

  it('throws STTRefusalError 413 for oversize audio and 415 for unsupported MIME types', () => {
    expect(() =>
      prepareAzureOpenAISTTRequest(baseSchema, Buffer.alloc(25 * 1024 * 1024 + 1), audioFile),
    ).toThrow(STTRefusalError);
    expect(() =>
      prepareAzureOpenAISTTRequest(baseSchema, Buffer.from('audio'), {
        originalname: 'clip.aac',
        mimetype: 'audio/aac',
      }),
    ).toThrow(STTRefusalError);
  });
});
