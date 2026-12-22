import { Readable } from 'node:stream';
import { logger } from '@librechat/data-schemas';
import {
  resolveSTTLanguage,
  sanitizeSTTExtraParams,
  prepareOpenAISTTRequest,
  getValidatedLanguageCode,
} from './stt';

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

    it('omits Authorization header when apiKey is missing or empty', () => {
      const [, , headers] = prepareOpenAISTTRequest(
        { url: baseSchema.url, model: 'whisper-1' },
        Buffer.from('audio'),
      );
      expect(headers).toEqual({ 'Content-Type': 'multipart/form-data' });
      expect(headers.Authorization).toBeUndefined();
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

    it('sends gpt-transcribe its hints and the client language as languages, never language', () => {
      const [, data] = prepareOpenAISTTRequest(
        {
          ...baseSchema,
          model: 'gpt-transcribe',
          prompt: 'Retail and software terms.',
          keywords: ['LibreChat'],
          languages: ['de', 'en'],
        },
        Buffer.from('audio'),
        'de-DE',
      );

      expect(data.prompt).toBe('Retail and software terms.');
      expect(data.keywords).toEqual(['LibreChat']);
      expect(data.languages).toEqual(['de']);
      expect(data.language).toBeUndefined();
    });

    it('sends gpt-transcribe the schema language as the user choice it stands in for', () => {
      for (const clientLanguage of ['', '   ', undefined]) {
        const [, data] = prepareOpenAISTTRequest(
          { ...baseSchema, model: 'gpt-transcribe', language: 'pl-PL', languages: ['de', 'en'] },
          Buffer.from('audio'),
          clientLanguage,
        );
        expect(data.languages).toEqual(['pl']);
        expect(data.language).toBeUndefined();
      }
    });

    it('sends gpt-transcribe the admin languages when neither side names a language', () => {
      const [, data] = prepareOpenAISTTRequest(
        { ...baseSchema, model: 'gpt-transcribe', languages: ['de', 'en'] },
        Buffer.from('audio'),
      );
      expect(data.languages).toEqual(['de', 'en']);
      expect(data.language).toBeUndefined();
    });

    it('sends older models the configured prompt with the singular language', () => {
      const audio = Buffer.from('audio');
      const [, data] = prepareOpenAISTTRequest(
        { ...baseSchema, prompt: 'Retail terms.', keywords: ['LibreChat'], languages: ['de'] },
        audio,
        'en-US',
      );
      expect(data).toEqual({
        file: audio,
        model: 'whisper-1',
        prompt: 'Retail terms.',
        language: 'en',
      });
    });

    it('lets the configured hints win over the same keys in extraParams', () => {
      const [, data] = prepareOpenAISTTRequest(
        {
          ...baseSchema,
          model: 'gpt-transcribe',
          prompt: 'Configured prompt.',
          keywords: ['LibreChat'],
          languages: ['de'],
          extraParams: { prompt: 'bag prompt', keywords: 'bag', languages: 'fr', vad_filter: true },
        },
        Buffer.from('audio'),
      );

      expect(data.prompt).toBe('Configured prompt.');
      expect(data.keywords).toEqual(['LibreChat']);
      expect(data.languages).toEqual(['de']);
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
