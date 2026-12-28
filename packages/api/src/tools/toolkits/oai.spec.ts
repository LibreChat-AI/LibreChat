import sharp from 'sharp';
import FormData from 'form-data';
import { once } from 'node:events';
import { Agent, request } from 'undici';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Dispatcher } from 'undici';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import {
  oaiToolkit,
  getImageData,
  readImageResult,
  EMPTY_IMAGE_MESSAGE,
  MAX_IMAGE_URL_BYTES,
  IMAGE_DOWNLOAD_MESSAGE,
  IMAGE_SIZE_PATTERN,
  appendImageEditOptions,
  getImageGenClientOptions,
  resolveImageOutputFormat,
} from './oai';
import { DEFAULT_OUTBOUND_TIMEOUTS_MS } from '~/utils/timeouts';
import { createRemoteFileDownloader } from '~/storage/url';

const sizeSchemas = [
  ['image_gen_oai', oaiToolkit.image_gen_oai.schema.properties?.size],
  ['image_edit_oai', oaiToolkit.image_edit_oai.schema.properties?.size],
] as const;

describe('OpenAI image toolkit size schema', () => {
  const pattern = new RegExp(IMAGE_SIZE_PATTERN);

  it.each(sizeSchemas)('%s accepts any WIDTHxHEIGHT instead of a fixed list', (_name, size) => {
    expect(size?.enum).toBeUndefined();
    expect(size?.pattern).toBe(IMAGE_SIZE_PATTERN);
  });

  it.each([
    'auto',
    '8x8',
    '100000x100000',
    '1024x1024',
    '1536x1024',
    '256x256',
    '2048x1152',
    '3840x2160',
    '2160x3840',
  ])('accepts %s', (value) => {
    expect(pattern.test(value)).toBe(true);
  });

  it.each(['', '4K', '3840', '3840X2160', '3840 x 2160', '0x1024', '1024x0', 'auto1024x1024'])(
    'rejects %s',
    (value) => {
      expect(pattern.test(value)).toBe(false);
    },
  );
});

describe('OpenAI image toolkit quality schema', () => {
  const standardQuality = ['auto', 'high', 'medium', 'low'];
  const extendedQuality = [...standardQuality, 'xhigh', 'max'];
  const originalModel = process.env.IMAGE_GEN_OAI_MODEL;

  afterEach(() => {
    if (originalModel === undefined) {
      delete process.env.IMAGE_GEN_OAI_MODEL;
    } else {
      process.env.IMAGE_GEN_OAI_MODEL = originalModel;
    }
  });

  it.each([
    [undefined, extendedQuality],
    ['', extendedQuality],
    ['gpt-image-2.5-flare', extendedQuality],
    ['gpt-image-2.5-flare-2026-09-08', extendedQuality],
    ['gpt-image-2.5-sunburst', extendedQuality],
    ['gpt-image-2.5-sunburst-2026-09-08', extendedQuality],
    ['gpt-image-2.6-sunburst', extendedQuality],
    ['gpt-image-2.6-flare', extendedQuality],
    ['gpt-image-1', standardQuality],
    ['gpt-image-1-mini', standardQuality],
    ['gpt-image-1.5', standardQuality],
    ['gpt-image-2', standardQuality],
    ['gpt-image-2-2026-04-21', standardQuality],
    ['gpt-image-2.5-flare-custom', standardQuality],
    ['custom-image-deployment', standardQuality],
    [' ', standardQuality],
  ])('exposes only the configured quality levels for %j', (model, qualities) => {
    if (model === undefined) {
      delete process.env.IMAGE_GEN_OAI_MODEL;
    } else {
      process.env.IMAGE_GEN_OAI_MODEL = model;
    }

    jest.isolateModules(() => {
      const { oaiToolkit: toolkit } = jest.requireActual<typeof import('./oai')>('./oai');
      for (const tool of [toolkit.image_gen_oai, toolkit.image_edit_oai]) {
        expect(tool.schema.properties?.quality?.enum).toEqual(qualities);
        expect(tool.schema.properties?.quality?.description).not.toContain('only supported');
        expect(tool.schema.properties?.size?.pattern).toBe(IMAGE_SIZE_PATTERN);
        expect(tool.schema.properties?.complexity).toBeUndefined();
        expect(tool.schema.properties?.output_format).toBeUndefined();
      }
    });
  });
});

describe('getImageData', () => {
  it('returns the first base64 image', () => {
    expect(getImageData({ data: [{ b64_json: 'first' }, { b64_json: 'second' }] })).toBe('first');
  });

  it.each([
    ['an empty data array', { data: [] }],
    ['a null data field', { data: null }],
    ['no data field', {}],
    ['an entry without b64_json', { data: [{}] }],
    ['a null b64_json', { data: [{ b64_json: null }] }],
    ['no response', undefined],
  ])('returns undefined for %s', (_label, response) => {
    expect(getImageData(response)).toBeUndefined();
  });
});

describe('readImageResult', () => {
  const { readRemoteFileBuffer: read } = createRemoteFileDownloader();
  let jpeg: Buffer;
  let webp: Buffer;
  const servers: Server[] = [];
  const elsewhere = jest.fn((_req: IncomingMessage, res: ServerResponse) => {
    res.end(jpeg);
  });
  let baseUrl: string;
  let otherUrl: string;
  let headers: IncomingMessage['headers'];

  async function listen(handler: RequestListener): Promise<string> {
    const server = createServer(handler).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeAll(async () => {
    jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#112233' } })
      .jpeg()
      .toBuffer();
    webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#112233' } })
      .webp()
      .toBuffer();
    otherUrl = await listen(elsewhere);
    baseUrl = await listen((req, res) => {
      headers = req.headers;
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `${otherUrl}/image` }).end();
      } else if (req.url === '/page') {
        res.end('<html>not an image</html>');
      } else if (req.url === '/oversized') {
        res.write(jpeg);
        res.end(Buffer.alloc(MAX_IMAGE_URL_BYTES));
      } else if (req.url !== '/silent') {
        res.end(jpeg);
      }
    });
  });

  afterAll(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  const download = (url: string, signal?: AbortSignal) =>
    readImageResult({
      response: { data: [{ url }] },
      format: 'png',
      read,
      baseUrl: `${baseUrl}/v1`,
      signal,
    });

  it('downloads an image from the configured origin without any API credentials', async () => {
    await expect(download(`${baseUrl}/image`)).resolves.toEqual({
      ok: true,
      url: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    });
    expect(headers.authorization).toBeUndefined();
    expect(headers['api-key']).toBeUndefined();
  });

  it.each([
    ['a private address on another origin', () => `${otherUrl}/image`],
    ['a redirect to a private address on another origin', () => `${baseUrl}/redirect`],
    ['a scheme other than http', () => 'file:///etc/hostname'],
    ['content that is not an image', () => `${baseUrl}/page`],
    ['a body over the size limit', () => `${baseUrl}/oversized`],
  ])('refuses %s', async (_label, url) => {
    await expect(download(url())).resolves.toEqual({ ok: false, message: IMAGE_DOWNLOAD_MESSAGE });
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it('stops the download when the request is cancelled', async () => {
    const controller = new AbortController();
    const result = download(`${baseUrl}/silent`, controller.signal);
    setTimeout(() => controller.abort(), 50);

    await expect(result).resolves.toEqual({ ok: false, message: IMAGE_DOWNLOAD_MESSAGE });
  });

  it('keeps valid base64 images and rejects empty, non-image, or truncated base64 data', async () => {
    const params = { format: 'webp', read, baseUrl };
    const encoded = webp.toString('base64');
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 37) & 255;
    }
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const bigJpeg = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .jpeg()
      .toBuffer();
    const cutPng = png.subarray(0, Math.floor(png.length * 0.4));
    const cutJpeg = bigJpeg.subarray(0, Math.floor(bigJpeg.length * 0.4));

    await expect(
      readImageResult({ ...params, response: { data: [{ b64_json: encoded, url: otherUrl }] } }),
    ).resolves.toEqual({ ok: true, url: `data:image/webp;base64,${encoded}` });
    await expect(
      readImageResult({
        ...params,
        response: { data: [{ b64_json: '!!!' }] },
      }),
    ).resolves.toEqual({ ok: false, message: EMPTY_IMAGE_MESSAGE });
    await expect(
      readImageResult({
        ...params,
        response: { data: [{ b64_json: Buffer.from('not-an-image').toString('base64') }] },
      }),
    ).resolves.toEqual({ ok: false, message: EMPTY_IMAGE_MESSAGE });
    await expect(
      readImageResult({
        ...params,
        response: { data: [{ b64_json: cutPng.toString('base64') }] },
      }),
    ).resolves.toEqual({ ok: false, message: EMPTY_IMAGE_MESSAGE });
    await expect(
      readImageResult({
        ...params,
        response: { data: [{ b64_json: cutJpeg.toString('base64') }] },
      }),
    ).resolves.toEqual({ ok: false, message: EMPTY_IMAGE_MESSAGE });
    await expect(readImageResult({ ...params, response: { data: [] } })).resolves.toEqual({
      ok: false,
      message: EMPTY_IMAGE_MESSAGE,
    });
    expect(elsewhere).not.toHaveBeenCalled();
  });
});

describe('getImageGenClientOptions', () => {
  const defaultMs = DEFAULT_OUTBOUND_TIMEOUTS_MS.imageGenerationMs;

  it('defaults to the imageGenerationMs budget and passes matching transport timeouts to the dispatcher factory', () => {
    const dispatcher = {} as Dispatcher;
    const getDispatcher = jest.fn((_options: DispatcherTimeoutOptions) => dispatcher);

    const options = getImageGenClientOptions(undefined, getDispatcher);

    expect(options).toEqual({
      timeout: defaultMs,
      fetchOptions: { dispatcher },
    });
    expect(getDispatcher).toHaveBeenCalledWith({
      headersTimeout: defaultMs,
      bodyTimeout: defaultMs,
    });
  });

  it('uses timeouts.imageGenerationMs when set', () => {
    const dispatcher = {} as Dispatcher;
    const getDispatcher = jest.fn((_options: DispatcherTimeoutOptions) => dispatcher);

    const options = getImageGenClientOptions(
      { timeouts: { imageGenerationMs: 1_800_000 } },
      getDispatcher,
    );

    expect(options).toEqual({
      timeout: 1_800_000,
      fetchOptions: { dispatcher },
    });
    expect(getDispatcher).toHaveBeenCalledWith({
      headersTimeout: 1_800_000,
      bodyTimeout: 1_800_000,
    });
  });

  it('enforces the configured headersTimeout on slow responses and completes within budget', async () => {
    const agents: Agent[] = [];
    const createAgent = (options: DispatcherTimeoutOptions): Dispatcher => {
      const agent = new Agent(options);
      agents.push(agent);
      return agent;
    };

    const server = createServer((req, res) => {
      if (req.url === '/hang') {
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const tight = getImageGenClientOptions({ timeouts: { imageGenerationMs: 100 } }, createAgent);
      await expect(
        request(`${baseUrl}/hang`, { dispatcher: tight.fetchOptions.dispatcher }),
      ).rejects.toMatchObject({ code: 'UND_ERR_HEADERS_TIMEOUT' });

      const generous = getImageGenClientOptions(
        { timeouts: { imageGenerationMs: 5_000 } },
        createAgent,
      );
      const res = await request(`${baseUrl}/ok`, { dispatcher: generous.fetchOptions.dispatcher });
      expect(res.statusCode).toBe(200);
      await res.body.dump();
    } finally {
      await Promise.all(agents.map((agent) => agent.close()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('OpenAI image toolkit background schema', () => {
  const backgroundSchemas = [
    ['image_gen_oai', oaiToolkit.image_gen_oai.schema.properties?.background],
    ['image_edit_oai', oaiToolkit.image_edit_oai.schema.properties?.background],
  ] as const;

  it.each(backgroundSchemas)('%s exposes the supported background modes', (_name, background) => {
    expect(background?.enum).toEqual(['transparent', 'opaque', 'auto']);
  });
});

describe('resolveImageOutputFormat', () => {
  it.each([
    ['png', 'png'],
    ['webp', 'webp'],
    ['PNG', 'png'],
    ['WEBP', 'webp'],
  ])('preserves %s as %s for transparent backgrounds', (outputFormat, expected) => {
    const onFallback = jest.fn();
    expect(resolveImageOutputFormat('transparent', outputFormat, onFallback)).toBe(expected);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it.each(['jpeg', 'JPEG'])(
    'defaults transparent backgrounds to PNG and notifies fallback for %j',
    (outputFormat) => {
      const onFallback = jest.fn();
      expect(resolveImageOutputFormat('transparent', outputFormat, onFallback)).toBe('png');
      expect(onFallback).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['', undefined, null])(
    'defaults missing output format %j to PNG without triggering fallback',
    (outputFormat) => {
      const onFallback = jest.fn();
      expect(resolveImageOutputFormat('transparent', outputFormat, onFallback)).toBe('png');
      expect(onFallback).not.toHaveBeenCalled();
    },
  );

  it.each(['auto', 'opaque', undefined, null])(
    'preserves the configured output format for %j backgrounds',
    (background) => {
      const onFallback = jest.fn();
      expect(resolveImageOutputFormat(background, 'jpeg', onFallback)).toBe('jpeg');
      expect(onFallback).not.toHaveBeenCalled();
    },
  );
});

describe('appendImageEditOptions', () => {
  it('sends a transparent background with a compatible output format', () => {
    const formData = new FormData();

    const outputFormat = appendImageEditOptions(formData, {
      background: 'transparent',
      configuredOutputFormat: 'jpeg',
    });

    const body = formData.getBuffer().toString('utf8');
    expect(outputFormat).toBe('png');
    expect(body).toMatch(/name="background"[\s\S]*?transparent/);
    expect(body).toMatch(/name="output_format"[\s\S]*?png/);
    expect(body).toMatch(/name="quality"[\s\S]*?auto/);
    expect(body).toMatch(/name="size"[\s\S]*?auto/);
  });

  it('sends an opaque background and custom quality and size with configured format', () => {
    const formData = new FormData();

    const outputFormat = appendImageEditOptions(formData, {
      background: 'opaque',
      configuredOutputFormat: 'jpeg',
      quality: 'high',
      size: '1536x1024',
    });

    const body = formData.getBuffer().toString('utf8');
    expect(outputFormat).toBe('jpeg');
    expect(body).toMatch(/name="background"[\s\S]*?opaque/);
    expect(body).toMatch(/name="output_format"[\s\S]*?jpeg/);
    expect(body).toMatch(/name="quality"[\s\S]*?high/);
    expect(body).toMatch(/name="size"[\s\S]*?1536x1024/);
  });

  it.each([undefined, null, '', '   ', 'auto', 'AUTO'])(
    'omits background for %j and preserves the configured output format',
    (background) => {
      const formData = new FormData();

      const outputFormat = appendImageEditOptions(formData, {
        background,
        configuredOutputFormat: 'webp',
      });

      const body = formData.getBuffer().toString('utf8');
      expect(outputFormat).toBe('webp');
      expect(body).not.toContain('name="background"');
      expect(body).toMatch(/name="output_format"[\s\S]*?webp/);
      expect(body).toMatch(/name="quality"[\s\S]*?auto/);
      expect(body).toMatch(/name="size"[\s\S]*?auto/);
    },
  );
});
