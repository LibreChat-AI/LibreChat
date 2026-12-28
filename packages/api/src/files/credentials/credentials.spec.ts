import os from 'node:os';
import sharp from 'sharp';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { logger } from '@librechat/data-schemas';
import { FileContext } from 'librechat-data-provider';
import type { TImageCredentialsConfig } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import type { ImageGenerationSetting } from '../resize';
import type { ProviderImage } from './index';
import {
  encodeResizedImageBuffer,
  prepareGeneratedImage,
  saveDirectGeneratedImage,
  writeGeneratedImageFile,
} from '../resize';
import {
  attachProviderImage,
  configureImageCredentials,
  getClientFileConfig,
  getProviderImage,
} from './index';
import { createTestIdentity, SERVER_AUTH } from './certificate.helper';
import { readRecord } from './record.helper';

const AI = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const EDITED =
  'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia';

describe('Content Credentials on generated images', () => {
  const env = { ...process.env };
  let folder: string;
  let original: Buffer;
  let warnings: string[];

  const settings = (
    contentCredentials: TImageCredentialsConfig,
    label = true,
  ): ImageGenerationSetting => ({
    percentage: 100,
    watermark: { enabled: label, includeMcp: true },
    contentCredentials: { enabled: true, ...contentCredentials },
  });

  const prepare = (
    input: Buffer,
    toolName: string,
    setting: ImageGenerationSetting,
    provider?: ProviderImage,
  ) =>
    prepareGeneratedImage(input, {
      setting,
      configuredSetting: setting,
      toolName,
      provider,
      resize: (buffer, _resolution, _endpoint, options) =>
        encodeResizedImageBuffer(buffer, {}, options),
    });

  beforeAll(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'credentials-'));
    const { key, chain } = createTestIdentity();
    process.env.IMAGE_SIGNING_KEY_PATH = path.join(folder, 'private.key');
    process.env.IMAGE_SIGNING_CERT_PATH = path.join(folder, 'chain.pem');
    await fs.writeFile(process.env.IMAGE_SIGNING_KEY_PATH, key);
    await fs.writeFile(process.env.IMAGE_SIGNING_CERT_PATH, chain);
    original = await sharp({
      create: { width: 200, height: 120, channels: 3, background: '#4080c0' },
    })
      .png()
      .toBuffer();
  });

  beforeEach(() => {
    warnings = [];
    jest.spyOn(logger, 'warn').mockImplementation((entry: unknown) => {
      warnings.push(String(entry));
      return logger;
    });
  });

  afterEach(() => configureImageCredentials(undefined));

  afterAll(async () => {
    process.env = env;
    await fs.rm(folder, { recursive: true, force: true });
  });

  it.each([
    ['a usable certificate', undefined, null, 'Valid'],
    ['a TLS server certificate', SERVER_AUTH, '(unsuitable_certificate)', undefined],
  ])('checks at startup whether %s can sign', async (_name, usage, report, state) => {
    const errors: string[] = [];
    const files = [process.env.IMAGE_SIGNING_KEY_PATH, process.env.IMAGE_SIGNING_CERT_PATH];
    const { key, chain } = createTestIdentity(-1, 90, { usage });
    process.env.IMAGE_SIGNING_KEY_PATH = path.join(folder, 'startup.key');
    process.env.IMAGE_SIGNING_CERT_PATH = path.join(folder, 'startup.pem');
    try {
      await fs.writeFile(process.env.IMAGE_SIGNING_KEY_PATH, key);
      await fs.writeFile(process.env.IMAGE_SIGNING_CERT_PATH, chain);
      await jest.isolateModulesAsync(async () => {
        const [fresh, logs] = await Promise.all([
          import('./index'),
          import('@librechat/data-schemas'),
        ]);
        jest.spyOn(logs.logger, 'error').mockImplementation((entry: unknown) => {
          errors.push(String(entry));
          return logs.logger;
        });
        await fresh.configureImageCredentials({ enabled: true });
        expect(errors).toEqual(report ? [expect.stringContaining(report)] : []);

        const image = { buffer: original, type: 'image/png' };
        const signed = await fresh.signImage({
          image,
          original: image,
          labelled: false,
          toolName: 'image_gen_oai',
          setting: settings({}),
        });
        expect(signed && (await readRecord(signed)).state).toBe(state ?? null);
        expect(errors).toHaveLength(report ? 1 : 0);
      });
    } finally {
      [process.env.IMAGE_SIGNING_KEY_PATH, process.env.IMAGE_SIGNING_CERT_PATH] = files;
    }
  });

  it('states only what is known about each source', async () => {
    const mcp = settings({ includeMcp: true });
    const gemini = (contents: { text?: string; inlineData?: object }[]) =>
      prepare(
        original,
        'gemini_image_gen',
        settings({}),
        getProviderImage(
          attachProviderImage(
            {},
            { buffer: original, contents },
            { toolName: 'gemini_image_gen', setting: settings({}) },
          ),
        ),
      );
    const [generated, edited, returned, created, changed, unknownGemini] = await Promise.all([
      prepare(original, 'image_gen_oai', settings({})),
      prepare(original, 'image_edit_oai', settings({})),
      prepare(original, 'draw_mcp_server', mcp),
      gemini([{ text: 'a cat' }]),
      gemini([{ text: 'a cat' }, { inlineData: { mimeType: 'image/png' } }]),
      prepare(original, 'gemini_image_gen', settings({})),
    ]);
    const read = async ({ buffer }: { buffer: Buffer }) => readRecord(buffer);

    expect(generated.bytes).toBe(generated.buffer.length);
    const labelled = ['c2pa.created', 'c2pa.edited'];
    await expect(read(generated)).resolves.toMatchObject({ actions: labelled, sourceType: AI });
    await expect(read(edited)).resolves.toMatchObject({ actions: labelled, sourceType: EDITED });
    await expect(read(created)).resolves.toMatchObject({ actions: labelled, sourceType: AI });
    await expect(read(changed)).resolves.toMatchObject({ actions: labelled, sourceType: EDITED });
    for (const image of [returned, unknownGemini]) {
      const record = await read(image);
      expect(record.actions).toEqual(['c2pa.opened', 'c2pa.edited']);
      expect(record.sourceType).toBeUndefined();
    }
  });

  it("carries the service's own record along, also when the tool converted the image", async () => {
    const service = await prepare(original, 'flux', settings({}, false));
    const converted = await sharp(service.buffer).webp().toBuffer();

    const image = await prepare(converted, 'gemini_image_gen', settings({}), {
      buffer: service.buffer,
      edited: false,
    });

    await expect(readRecord(image.buffer, 'image/webp')).resolves.toMatchObject({
      state: 'Valid',
      actions: ['c2pa.opened', 'c2pa.edited', 'c2pa.transcoded'],
      sourceType: undefined,
      records: 2,
    });
  });

  it.each([
    ['that carries its own record', 'flux'],
    ['without a record', undefined],
  ])('names the source of an area edit as the parent, one %s', async (_name, madeBy) => {
    const source = madeBy
      ? (await prepare(original, madeBy, settings({}, false))).buffer
      : original;
    const result = await sharp(original).negate().png().toBuffer();

    const image = await prepareGeneratedImage(result, {
      setting: settings({}, false),
      configuredSetting: settings({}, false),
      toolName: 'image_edit_oai',
      parent: source,
      resize: (buffer) => encodeResizedImageBuffer(buffer, {}),
    });

    await expect(readRecord(image.buffer)).resolves.toMatchObject({
      state: 'Valid',
      actions: ['c2pa.opened', 'c2pa.edited'],
      sourceType: EDITED,
      records: madeBy ? 2 : 1,
      ingredients: ['parentOf', 'componentOf'],
    });
  });

  it.each([
    ['carries the records of both', 50, 3, ['parentOf', 'componentOf']],
    [
      'names both without their records, over the size limit,',
      0.001,
      1,
      ['parentOf', 'componentOf'],
    ],
  ])('%s for an area edit', async (_name, maxSizeMB, records, ingredients) => {
    const source = (await prepare(original, 'flux', settings({}, false))).buffer;
    const service = await sharp(original).negate().png().toBuffer();
    const result = (await prepare(service, 'flux', settings({}, false))).buffer;
    const setting = settings({ maxSizeMB }, false);

    const image = await prepareGeneratedImage(result, {
      setting,
      configuredSetting: setting,
      toolName: 'image_edit_oai',
      parent: source,
      resize: (buffer) => encodeResizedImageBuffer(buffer, {}),
    });

    await expect(readRecord(image.buffer)).resolves.toMatchObject({
      state: 'Valid',
      records,
      ingredients,
    });
  });

  it('signs without the original when it is over the limit, and claims nothing about it', async () => {
    const noise = { type: 'gaussian' as const, mean: 128, sigma: 60 };
    const large = await sharp({
      create: { width: 700, height: 700, channels: 3, noise, background: '#000' },
    })
      .png()
      .toBuffer();
    expect(large.length).toBeGreaterThan(1024 * 1024);

    const image = await prepare(large, 'flux', settings({ maxSizeMB: 1 }, false));

    await expect(readRecord(image.buffer)).resolves.toMatchObject({
      state: 'Valid',
      actions: ['c2pa.opened'],
      sourceType: undefined,
    });
  });

  it('signs the labelled result when a stored conflict prevents keeping the original', async () => {
    const image = await prepare(original, 'flux', {
      keepOriginal: true,
      watermark: { enabled: true },
      contentCredentials: { enabled: true },
    });
    await expect(readRecord(image.buffer)).resolves.toMatchObject({ state: 'Valid' });
  });

  it('leaves images alone when off, for MCP by default, and with keepOriginal', async () => {
    const off = await prepare(original, 'flux', { percentage: 100 });
    const plain = off.buffer;

    const disabled = await prepare(original, 'flux', settings({ enabled: false }, false));
    const mcp = await prepare(original, 'draw_mcp_server', settings({}, false));
    const kept = await prepare(original, 'flux', {
      keepOriginal: true,
      contentCredentials: { enabled: true },
    });

    expect(disabled.buffer.equals(plain)).toBe(true);
    expect(mcp.buffer.equals(plain)).toBe(true);
    expect(kept.buffer.equals(original)).toBe(true);
  });

  it('asks only the time stamp server from startup, follows no redirect and signs without it', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(302, { location: '/redirected' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await configureImageCredentials({ timestampUrl: `${origin}/deployment` });
      const image = await prepare(
        original,
        'flux',
        settings({ timeoutMs: 1500, timestampUrl: `${origin}/override` }),
      );

      await expect(readRecord(image.buffer)).resolves.toMatchObject({ state: 'Valid' });
      expect(seen).toEqual(['/deployment']);
      expect(warnings).toEqual([expect.stringContaining('timestamp_failed')]);
    } finally {
      server.close();
    }
  });

  it('saves the labelled image unsigned, with one warning, when it cannot be signed', async () => {
    const avif = await sharp(original).avif().toBuffer();

    const image = await prepare(avif, 'flux', settings({}));

    expect(image.buffer.length).toBeGreaterThan(0);
    expect(warnings).toEqual([expect.stringContaining('unsupported_format')]);
  });

  it('signs images saved straight to disk and streamed from an address', async () => {
    const filepath = path.join(folder, 'legacy.png');
    const setting = settings({}, false);
    await writeGeneratedImageFile({
      filepath,
      setting,
      buffer: original,
      toolName: 'stable-diffusion',
    });
    await expect(readRecord(await fs.readFile(filepath))).resolves.toMatchObject({
      sourceType: AI,
    });

    const upload = jest.fn(async (params: { context: string; resize: boolean }) => params);
    const save = (readRemoteFileBuffer: () => Promise<Buffer>) =>
      saveDirectGeneratedImage<unknown>({
        imageUrl: 'https://images.example.com/a.png',
        imageName: 'a.png',
        toolName: 'flux',
        imageGeneration: setting,
        readRemoteFileBuffer,
        uploadImageBuffer: upload,
        processFileURL: async () => 'streamed',
      });
    await expect(save(async () => original)).resolves.toMatchObject({
      context: FileContext.image_generation,
      resize: false,
    });
    await expect(save(() => Promise.reject(new Error('too large')))).resolves.toBe('streamed');
  });

  it('never tells clients how images are signed', () => {
    const imageGeneration = { px: 512, contentCredentials: { enabled: true, timeoutMs: 2000 } };

    expect(getClientFileConfig({ avatarSizeLimit: 2, imageGeneration })).toEqual({
      avatarSizeLimit: 2,
      imageGeneration: { px: 512 },
    });
  });
});
