import http from 'node:http';
import { EToolResources, mergeFileConfig } from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import { assertUploadContentAllowed, MAX_FILTERABLE_TEXT_BYTES } from './preflight';
import { abortOnClose, ClientDisconnectedError } from '../utils/streams';
import { getContentFilterError } from '../middleware/contentFilter';

const pattern = { id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' };

function filters(
  fields: NonNullable<NonNullable<FiltersConfig['files']>['pii']>['fields'],
  uninspectable?: 'allow' | 'block',
): FiltersConfig {
  return {
    files: {
      pii: { fields, starterPatterns: [], customPatterns: [pattern], uninspectable },
    },
  };
}

const server = http.createServer();

afterAll(() => new Promise((resolve) => server.close(resolve)));

const baseInput = {
  fileConfig: mergeFileConfig(undefined),
  ocrConfigured: false,
  ragConfigured: false,
};

describe('upload content preflight', () => {
  it('stops checking a large text when the client hangs up', async () => {
    let checked: Promise<void> = Promise.resolve();
    const started = new Promise<void>((resolve) => {
      server.once('request', (_req, res) => {
        checked = assertUploadContentAllowed({
          ...baseInput,
          filters: { files: { pii: { starterPatterns: ['iban', 'email_address'] } } },
          file: { originalname: 'a.txt', mimetype: 'text/plain', path: '/tmp/a', size: 64 },
          readFile: async () => Buffer.from(`${'DE89 '.repeat(1_500_000)} ada@example.org`),
          signal: abortOnClose(res),
        });
        checked.catch(() => undefined);
        resolve();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const client = http.get({ port, host: '127.0.0.1' });
    client.on('error', () => undefined);
    await started;
    client.destroy();

    /* Without the hang-up, the address at the end of the text blocks the upload. */
    await expect(checked).rejects.toBeInstanceOf(ClientDisconnectedError);
  });

  it('materializes inspectable upload text once and blocks before processing', async () => {
    const readFile = jest.fn().mockResolvedValue(Buffer.from('contains PRIVATE-TOKEN'));

    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['content']),
        file: {
          originalname: 'safe.txt',
          mimetype: 'application/octet-stream',
          path: '/tmp/upload',
          size: 64,
        },
        readFile,
      }),
    ).rejects.toMatchObject({ code: 'content_filter_block' });
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('fails closed without reading bytes when the route declares the file opaque', async () => {
    const readFile = jest.fn();

    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['content'], 'block'),
        file: {
          originalname: 'image.png',
          mimetype: 'image/png',
          path: '/tmp/image',
          size: 64,
        },
        rawFileMode: 'opaque',
        readFile,
      }),
    ).rejects.toMatchObject({ code: 'content_filter_uninspectable' });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('returns the typed 413 policy error for oversized textual input', async () => {
    let thrown: unknown;
    try {
      await assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['content'], 'block'),
        file: {
          originalname: 'large.txt',
          mimetype: 'text/plain; charset=utf-8',
          path: '/tmp/large',
          size: MAX_FILTERABLE_TEXT_BYTES + 1,
        },
      });
    } catch (error) {
      thrown = error;
    }

    expect(getContentFilterError(thrown)).toMatchObject({
      statusCode: 413,
      body: { error: 'content_filter_input_too_large', field: 'content' },
    });
  });

  it('defers supported context-document extraction without reading binary bytes', async () => {
    const readFile = jest.fn();

    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['extracted_text'], 'block'),
        endpoint: 'agents',
        toolResource: EToolResources.context,
        file: {
          originalname: 'report.pdf',
          mimetype: 'application/pdf',
          path: '/tmp/report',
          size: 64,
        },
        rawFileMode: 'opaque',
        readFile,
      }),
    ).resolves.toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('classifies transcript deferral through the merged STT configuration', async () => {
    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['transcript'], 'block'),
        endpoint: 'agents',
        toolResource: EToolResources.context,
        file: { originalname: 'audio.mp3', mimetype: 'audio/mpeg' },
      }),
    ).resolves.toBeUndefined();

    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['transcript'], 'block'),
        endpoint: 'agents',
        toolResource: EToolResources.file_search,
        file: { originalname: 'audio.mp3', mimetype: 'audio/mpeg' },
      }),
    ).rejects.toMatchObject({ code: 'content_filter_uninspectable' });
  });

  it('does not read file bytes for a name-only policy', async () => {
    const readFile = jest.fn();

    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['name']),
        file: {
          originalname: 'safe.txt',
          mimetype: 'text/plain',
          path: '/tmp/upload',
          size: 64,
        },
        readFile,
      }),
    ).resolves.toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('decodes UTF-16 LE and Latin-1 text uploads for PII inspection and strict uninspectable policy', async () => {
    const utf16Blocked = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Caf\u00e9 PRIVATE-SECRET', 'utf16le'),
    ]);
    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['content'], 'block'),
        file: {
          originalname: 'utf16.txt',
          mimetype: 'text/plain',
          path: '/tmp/utf16',
          size: utf16Blocked.length,
        },
        readFile: jest.fn().mockResolvedValue(utf16Blocked),
      }),
    ).rejects.toMatchObject({ code: 'content_filter_block' });

    const latin1Clean = Buffer.from('Cr\u00e8me br\u00fbl\u00e9e', 'latin1');
    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['content'], 'block'),
        file: {
          originalname: 'latin1.txt',
          mimetype: 'text/plain',
          path: '/tmp/latin1',
          size: latin1Clean.length,
        },
        readFile: jest.fn().mockResolvedValue(latin1Clean),
      }),
    ).resolves.toBeUndefined();

    const latin1Blocked = Buffer.from('Cr\u00e8me PRIVATE-SECRET', 'latin1');
    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        filters: filters(['content'], 'block'),
        file: {
          originalname: 'latin1-pii.txt',
          mimetype: 'text/plain',
          path: '/tmp/latin1-pii',
          size: latin1Blocked.length,
        },
        readFile: jest.fn().mockResolvedValue(latin1Blocked),
      }),
    ).rejects.toMatchObject({ code: 'content_filter_block' });

    await expect(
      assertUploadContentAllowed({
        ...baseInput,
        fileConfig: mergeFileConfig({ text: { allowWindows1252Fallback: false } }),
        filters: filters(['content'], 'block'),
        file: {
          originalname: 'latin1-disabled.txt',
          mimetype: 'text/plain',
          path: '/tmp/latin1-disabled',
          size: latin1Clean.length,
        },
        readFile: jest.fn().mockResolvedValue(latin1Clean),
      }),
    ).rejects.toMatchObject({ code: 'content_filter_uninspectable' });
  });
});
