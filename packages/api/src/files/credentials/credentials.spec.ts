import os from 'node:os';
import sharp from 'sharp';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { logger } from '@librechat/data-schemas';
import { FileContext } from 'librechat-data-provider';
import type { TImageCredentialsConfig } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import type { ImageGenerationSetting } from '../resize';
import type { ProviderImage } from './index';
import {
  prepareGeneratedImage,
  saveDirectGeneratedImage,
  resizeImageBuffer,
  prepareUploadedImageBuffer,
  writeGeneratedImageFile,
} from '../resize';
import {
  attachProviderImage,
  configureImageCredentials,
  getClientFileConfig,
  getProviderImage,
} from './index';
import { createTestIdentity, SERVER_AUTH } from './certificate.helper';
import { setDocumentService } from '../documents/service';
import { createImageSigner } from './signer';
import { readRecord } from './record.helper';

const AI = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const EDITED =
  'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia';

/** Adds metadata to a PNG in which every field that could be read says `OUTSIDE`. */
function withMetadata(png: Buffer): Buffer {
  const xmp =
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF ' +
    'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" ' +
    'xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmpMM:InstanceID="OUTSIDE-INSTANCE" xmpMM:DocumentID="OUTSIDE-DOCUMENT" ' +
    'dc:title="OUTSIDE-TITLE" dc:description="OUTSIDE-TEXT"/></rdf:RDF></x:xmpmeta>';
  const body = Buffer.from(`iTXtXML:com.adobe.xmp\0\0\0\0\0${xmp}`, 'utf8');
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  /** After the signature and the header, which take 33 bytes in every PNG. */
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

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

  /** Gives a picture a record of its own, made by another program with a name of its choice. */
  const makeRecorded = async (image: Buffer): Promise<Buffer> => {
    const { key, chain } = createTestIdentity();
    const other = createImageSigner(
      path.join(
        path.dirname(require.resolve('@librechat/api')),
        'files/credentials/signing-worker.cjs',
      ),
      async () => ({ alg: 'es256', key, chain, notAfter: Infinity }),
    );
    const made = await other.sign(
      {
        image,
        type: 'image/png',
        source: 'generated',
        original: image,
        originalType: 'image/png',
        actions: [{ action: 'c2pa.edited', description: 'OUTSIDE-ACTION' }],
        version: 'OUTSIDE-VERSION',
      },
      10_000,
    );
    await other.close();
    if (!made.ok) {
      throw new Error(made.code);
    }
    return made.image;
  };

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
        resizeImageBuffer(buffer, 'high', undefined, options),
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
    const labelled = ['c2pa.created', 'c2pa.addedText'];
    await expect(read(generated)).resolves.toMatchObject({ actions: labelled, sourceType: AI });
    await expect(read(edited)).resolves.toMatchObject({ actions: labelled, sourceType: EDITED });
    await expect(read(created)).resolves.toMatchObject({ actions: labelled, sourceType: AI });
    await expect(read(changed)).resolves.toMatchObject({ actions: labelled, sourceType: EDITED });
    for (const image of [returned, unknownGemini]) {
      const record = await read(image);
      expect(record.actions).toEqual(['c2pa.opened', 'c2pa.addedText']);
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
      actions: ['c2pa.opened', 'c2pa.addedText', 'c2pa.transcoded'],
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
      resize: (buffer) => resizeImageBuffer(buffer, 'high'),
    });

    await expect(readRecord(image.buffer)).resolves.toMatchObject({
      state: 'Valid',
      actions: ['c2pa.opened', 'c2pa.placed', 'c2pa.edited'],
      placements: { 'c2pa.opened': ['parentOf'], 'c2pa.placed': ['componentOf'] },
      gathered: [],
      sourceType: EDITED,
      records: madeBy ? 2 : 1,
      ingredients: ['componentOf', 'parentOf'],
    });
  });

  it.each([
    ['carries the records of both', 50, 3, ['componentOf', 'parentOf']],
    [
      'names both without their records, over the size limit,',
      0.001,
      1,
      ['componentOf', 'parentOf'],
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
      resize: (buffer) => resizeImageBuffer(buffer, 'high'),
    });

    await expect(readRecord(image.buffer)).resolves.toMatchObject({
      state: 'Valid',
      records,
      ingredients,
      placements: { 'c2pa.opened': ['parentOf'], 'c2pa.placed': ['componentOf'] },
      gathered: [],
    });
  });

  it('says that text was added only when the label shows some', async () => {
    const small = await sharp(original).resize(24, 16).png().toBuffer();
    const actionsOf = async (image: Buffer) =>
      (await readRecord((await prepare(image, 'flux', settings({}))).buffer)).actions;

    expect(await actionsOf(original)).toEqual(['c2pa.created', 'c2pa.addedText']);
    expect(await actionsOf(small)).toEqual(['c2pa.created', 'c2pa.edited']);
  });

  it.each([
    ['a new image', 'flux', false, false],
    ['an original without a record', 'OUTSIDE_mcp_OUTSIDE', false, false],
    ['an original with a record', 'OUTSIDE_mcp_OUTSIDE', true, false],
    ['an area edit without records', 'image_edit_oai', false, true],
    ['an area edit with records', 'image_edit_oai', true, true],
  ])('takes no action, name or ID from outside for %s', async (_case, toolName, recorded, area) => {
    const plain = withMetadata(original);
    const imported = recorded ? await makeRecorded(plain) : plain;
    /** The label is the text of the administrator, but it is on the image and not in the record. */
    const setting: ImageGenerationSetting = {
      percentage: 100,
      watermark: { enabled: true, includeMcp: true, text: 'OUTSIDE' },
      contentCredentials: { enabled: true, includeMcp: true },
    };

    const image = await prepareGeneratedImage(imported, {
      setting,
      configuredSetting: setting,
      toolName,
      parent: area ? imported : undefined,
      resize: (buffer, _resolution, _endpoint, options) =>
        resizeImageBuffer(buffer, { px: 100 }, undefined, options),
    });

    const { state, created, gathered, records } = await readRecord(image.buffer);
    expect({ state, gathered, records }).toEqual({
      state: 'Valid',
      gathered: [],
      records: recorded ? 2 : 1,
    });
    expect(created).toContain('c2pa.actions.v2');
    expect(created).not.toContain('OUTSIDE');
    expect(created).not.toContain('service-result');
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

  it.each<
    [
      string,
      { recorded?: boolean; label?: boolean; resized?: boolean; maxSizeMB?: number },
      string[],
      boolean,
    ]
  >([
    ['opened and stored as it is', { recorded: true }, ['c2pa.opened'], true],
    ['made by the service', {}, ['c2pa.created'], false],
    ['labelled', { recorded: true, label: true }, ['c2pa.opened', 'c2pa.addedText'], false],
    ['resized before', { recorded: true, resized: true }, ['c2pa.opened'], false],
    ['stored without its record', { recorded: true, maxSizeMB: 0.001 }, ['c2pa.opened'], false],
  ])(
    'tells whether every action is listed for an image %s',
    async (_case, { recorded, label = false, resized, maxSizeMB }, actions, complete) => {
      const buffer = recorded ? await makeRecorded(original) : original;

      const image = await prepareUploadedImageBuffer(
        { buffer },
        {
          resized,
          toolName: 'flux',
          context: FileContext.image_generation,
          setting: settings({ maxSizeMB }, label),
        },
      );

      await expect(readRecord(image.buffer)).resolves.toMatchObject({
        state: 'Valid',
        actionLists: [{ created: true, complete, actions }],
      });
    },
  );

  it('does not call the list complete for an image that was only re-encoded', async () => {
    const recorded = await makeRecorded(original);

    const image = await prepare(recorded, 'flux', settings({}, false));

    await expect(readRecord(image.buffer)).resolves.toMatchObject({
      state: 'Valid',
      actionLists: [{ created: true, complete: false, actions: ['c2pa.opened'] }],
    });
  });

  it('signs images that are kept as they came because no picture can be processed', async () => {
    const setting = settings({}, false);
    const tokenFile = path.join(folder, 'private.key');
    setDocumentService({ url: 'http://127.0.0.1:1', tokenFile, pictureWaitMs: 0 });
    try {
      const kept = await prepare(original, 'flux', setting);
      const direct = await prepareUploadedImageBuffer(
        { buffer: original },
        { setting, toolName: 'flux', context: FileContext.image_generation },
      );
      for (const { buffer, bytes, type } of [kept, direct]) {
        expect({ bytes, type }).toEqual({ bytes: buffer.length, type: 'image/png' });
        await expect(readRecord(buffer)).resolves.toMatchObject({
          state: 'Valid',
          sourceType: AI,
          actions: ['c2pa.created'],
        });
      }
    } finally {
      setDocumentService();
    }
  });

  it('never tells clients how images are signed', () => {
    const imageGeneration = { px: 512, contentCredentials: { enabled: true, timeoutMs: 2000 } };

    expect(getClientFileConfig({ avatarSizeLimit: 2, imageGeneration })).toEqual({
      avatarSizeLimit: 2,
      imageGeneration: { px: 512 },
    });
  });

  it('closes the signing worker on graceful shutdown without hanging in-flight signs', async () => {
    let onRequest: (() => void) | undefined;
    const requested = new Promise<void>((resolve) => {
      onRequest = resolve;
    });
    const server = createServer((_req, _res) => {
      onRequest?.();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await jest.isolateModulesAsync(async () => {
        const [fresh, shutdown] = await Promise.all([
          import('./index'),
          import('../../app/shutdown'),
        ]);
        shutdown.__resetShutdownStateForTests();
        try {
          await fresh.configureImageCredentials({
            enabled: true,
            timestampUrl: `http://127.0.0.1:${port}`,
          });
          const image = { buffer: original, type: 'image/png' };
          const pending = fresh.signImage({
            image,
            original: image,
            toolName: 'image_gen_oai',
            setting: settings({ timeoutMs: 10_000 }),
          });
          await requested;
          await shutdown.runGracefulShutdown();
          await expect(pending).resolves.toBeNull();
        } finally {
          shutdown.__resetShutdownStateForTests();
        }
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
