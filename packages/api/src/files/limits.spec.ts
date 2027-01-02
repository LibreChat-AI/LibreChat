import { Types } from 'mongoose';
import { Readable } from 'stream';
import { Providers } from '@librechat/agents';
import { VisionModes } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest, StrategyFunctions } from '~/types';
import {
  validateAudio,
  validateBedrockDocument,
  validateImage,
  validatePdf,
  validateVideo,
} from './validation';
import { encodeAndFormatDocuments } from './encode/document';
import { encodeAndFormatImages } from './encode/image';
import { createValidPdf } from './encode/pdf.fixture';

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

  it('treats zero as no admin cap while preserving provider limits across images, PDFs, Bedrock, audio, and video', async () => {
    const smallPdf = padded(createValidPdf(1), 2 * MB);
    const smallMedia = Buffer.alloc(2 * MB, 1);
    const largeMedia = Buffer.alloc(76 * MB, 1);

    await expect(validateImage(png, png.length, Providers.OPENAI, 0)).resolves.toMatchObject({
      isValid: true,
    });
    await expect(validateImage(png, png.length, Providers.ANTHROPIC, 0)).resolves.toMatchObject({
      isValid: false,
      limit: 7.5 * MB,
    });
    await expect(
      validateImage(png, png.length, Providers.ANTHROPIC, 0, { endpoint: 'Gateway' }),
    ).resolves.toMatchObject({ isValid: true });
    await expect(
      validateAudio(smallMedia, smallMedia.length, Providers.GOOGLE, 0),
    ).resolves.toMatchObject({ isValid: true });
    await expect(
      validateAudio(largeMedia, largeMedia.length, Providers.GOOGLE, 0),
    ).resolves.toMatchObject({ isValid: false });
    await expect(
      validateVideo(smallMedia, smallMedia.length, Providers.GOOGLE, 0),
    ).resolves.toMatchObject({ isValid: true });
    await expect(
      validateVideo(largeMedia, largeMedia.length, Providers.GOOGLE, 0),
    ).resolves.toMatchObject({ isValid: false });
    await expect(
      validatePdf(smallPdf, smallPdf.length, Providers.ANTHROPIC, 0),
    ).resolves.toMatchObject({ isValid: true });
    await expect(validatePdf(pdf, pdf.length, Providers.OPENAI, 0)).resolves.toMatchObject({
      isValid: false,
    });
    await expect(
      validateBedrockDocument(smallPdf.length, 'application/pdf', smallPdf, 0),
    ).resolves.toMatchObject({ isValid: true });
  });

  it('checks images against the lowest limit among image-reading handoff and parallel agents', async () => {
    const sendWith = (
      primary: { provider: Providers; endpoint?: string; vision?: boolean; textOnly?: boolean },
      recipients: Array<{
        provider: Providers;
        endpoint?: string;
        model?: string;
        vision?: boolean;
        text_only?: boolean;
      }>,
      content = png,
      req = reqWith(unrelated),
    ) =>
      encodeAndFormatImages(
        req,
        [createFile('image/png', 'scan.png', content.length)],
        { ...primary, recipients },
        { getStrategyFunctions: strategyFor(content), httpClient: { get: jest.fn() } },
        VisionModes.agents,
      );

    await expect(
      sendWith({ provider: Providers.OPENAI, endpoint: 'openAI' }, [
        { provider: Providers.ANTHROPIC, endpoint: 'anthropic' },
      ]),
    ).rejects.toThrow('is over the 7.5 MB limit');

    await expect(
      sendWith(
        { provider: Providers.OPENAI, endpoint: 'openAI' },
        [{ provider: Providers.ANTHROPIC, endpoint: 'anthropic' }],
        png.subarray(0, 6 * MB),
        onVertex,
      ),
    ).rejects.toThrow('is over the 5 MB limit');

    await expect(
      sendWith({ provider: Providers.OPENAI, endpoint: 'openAI' }, [
        { provider: Providers.ANTHROPIC, endpoint: 'anthropic', vision: false },
        { provider: Providers.ANTHROPIC, endpoint: 'anthropic', text_only: true },
      ]),
    ).resolves.toHaveProperty('image_urls.length', 1);

    await expect(
      sendWith({ provider: Providers.ANTHROPIC, endpoint: 'anthropic', vision: false }, [
        { provider: Providers.OPENAI, endpoint: 'openAI' },
      ]),
    ).resolves.toHaveProperty('image_urls.length', 1);

    const lowestConfig = reqWith({ endpoints: { Gateway: { fileSizeLimit: 4 } } });
    await expect(
      sendWith(
        { provider: Providers.OPENAI, endpoint: 'openAI' },
        [
          { provider: Providers.ANTHROPIC, endpoint: 'anthropic' },
          { provider: Providers.ANTHROPIC, endpoint: 'Gateway' },
        ],
        png,
        lowestConfig,
      ),
    ).rejects.toThrow('is over the 4 MB limit');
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
