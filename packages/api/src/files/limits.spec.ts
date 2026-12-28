import { Types } from 'mongoose';
import { Readable } from 'stream';
import { Providers } from '@librechat/agents';
import { VisionModes } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest, StrategyFunctions } from '~/types';
import { encodeAndFormatDocuments } from './encode/document';
import { encodeAndFormatImages } from './encode/image';
import { createValidPdf } from './encode/pdf.fixture';
import { validateImage } from './validation';

const MB = 1024 * 1024;

/** A `fileConfig` section that says nothing about sizes. */
const unrelated = { endpoints: { default: { fileLimit: 5 } } };

function reqWith(fileConfig?: object): ServerRequest {
  return { body: {}, config: { fileConfig } } as unknown as ServerRequest;
}

function createFile(type: string, filename: string, bytes: number): IMongoFile {
  return {
    _id: new Types.ObjectId(),
    user: new Types.ObjectId(),
    file_id: `file-${filename}`,
    filename,
    filepath: `/uploads/${filename}`,
    source: 's3',
    type,
    bytes,
    height: 10,
    width: 10,
    object: 'file',
    usage: 0,
  } as IMongoFile;
}

const strategyFor = (content: Buffer) => () =>
  ({ getDownloadStream: async () => Readable.from([content]) }) as unknown as StrategyFunctions;

function padded(header: Buffer, bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes, 32);
  header.copy(buffer);
  return buffer;
}

/** Over the 50 MB OpenAI takes per file. */
const pdf = padded(createValidPdf(1), 51 * MB);
/** Over the 10 MB of base64 Anthropic takes per image. */
const png = padded(Buffer.from('89504e470d0a1a0a', 'hex'), 8 * MB);

function sendPdf(provider: Providers, endpoint: string, fileConfig?: object, content = pdf) {
  return encodeAndFormatDocuments(
    reqWith(fileConfig),
    [createFile('application/pdf', 'report.pdf', content.length)],
    { provider, endpoint },
    strategyFor(content),
  );
}

function sendImage(fileConfig?: object) {
  return encodeAndFormatImages(
    reqWith(fileConfig),
    [createFile('image/png', 'scan.png', png.length)],
    { provider: Providers.ANTHROPIC, endpoint: Providers.ANTHROPIC },
    {
      getStrategyFunctions: strategyFor(png),
      httpClient: { get: jest.fn() },
    },
    VisionModes.agents,
  );
}

describe('provider attachment limits alongside fileConfig', () => {
  const onVertex = {
    body: {},
    config: { endpoints: { anthropic: { vertexConfig: { enabled: true } } } },
  } as unknown as ServerRequest;

  it.each([
    ['no fileConfig', undefined],
    ['a fileConfig without a fileSizeLimit', unrelated],
    ['a fileSizeLimit for another endpoint', { endpoints: { google: { fileSizeLimit: 200 } } }],
  ])("applies the provider's own limit with %s", async (_name, fileConfig) => {
    await expect(sendPdf(Providers.OPENAI, 'openAI', fileConfig)).rejects.toThrow(
      'PDF file size (51MB) exceeds the 50MB limit',
    );
    await expect(sendImage(fileConfig)).rejects.toThrow('is over the 7.5 MB limit');
  });

  it.each([
    ['its own endpoint', 'openAI', 'anthropic', 100],
    ['the default endpoint', 'default', 'default', 100],
    ['the built-in default value', 'openAI', 'anthropic', 512],
  ])('lets a higher fileSizeLimit on %s win', async (_name, openAI, anthropic, fileSizeLimit) => {
    await expect(
      sendPdf(Providers.OPENAI, 'openAI', { endpoints: { [openAI]: { fileSizeLimit } } }),
    ).resolves.toHaveProperty('documents.length', 1);
    await expect(
      sendImage({ endpoints: { [anthropic]: { fileSizeLimit } } }),
    ).resolves.toHaveProperty('image_urls.length', 1);
  });

  it('applies the smaller Claude limit on Vertex but only written limits on named gateways', async () => {
    const content = png.subarray(0, 6 * MB);
    const send = (endpoint: string, req = reqWith(unrelated)) =>
      encodeAndFormatImages(
        req,
        [createFile('image/png', 'scan.png', content.length)],
        { provider: Providers.ANTHROPIC, endpoint },
        { getStrategyFunctions: strategyFor(content), httpClient: { get: jest.fn() } },
        VisionModes.agents,
      );

    await expect(send('anthropic')).resolves.toHaveProperty('image_urls.length', 1);
    await expect(send('anthropic', onVertex)).rejects.toThrow('is over the 5 MB limit');
    await expect(send('Gateway')).resolves.toHaveProperty('image_urls.length', 1);
    const configured = reqWith({ endpoints: { Gateway: { fileSizeLimit: 4 } } });
    await expect(send('Gateway', configured)).rejects.toThrow('is over the 4 MB limit');
  });

  it('treats zero as no admin cap while preserving provider image limits', async () => {
    await expect(validateImage(png, png.length, Providers.OPENAI, 0)).resolves.toMatchObject({
      isValid: true,
    });
    await expect(validateImage(png, png.length, Providers.ANTHROPIC, 0)).resolves.toMatchObject({
      isValid: false,
      limit: 7.5 * MB,
    });
  });

  it('holds Anthropic on Vertex AI to its smaller request', async () => {
    const content = padded(createValidPdf(1), 40 * MB);

    await expect(
      sendPdf(Providers.ANTHROPIC, 'anthropic', unrelated, content),
    ).resolves.toHaveProperty('documents.length', 1);
    await expect(
      encodeAndFormatDocuments(
        onVertex,
        [createFile('application/pdf', 'report.pdf', content.length)],
        { provider: Providers.ANTHROPIC, endpoint: 'anthropic' },
        strategyFor(content),
      ),
    ).rejects.toThrow('PDF file size (40MB) exceeds the 32MB limit');
  });

  it('leaves a custom endpoint, whose real limit is unknown, as it was', async () => {
    await expect(sendPdf(Providers.OPENAI, 'Gateway', unrelated)).resolves.toHaveProperty(
      'documents.length',
      1,
    );
    const small = padded(createValidPdf(1), 11 * MB);
    await expect(sendPdf(Providers.OPENAI, 'Gateway', undefined, small)).rejects.toThrow(
      'PDF file size (11MB) exceeds the 10MB limit',
    );
  });
});
