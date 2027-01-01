import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { extractionServiceSchema } from 'librechat-data-provider';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { FiltersConfig } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import {
  extractCodeArtifactInspectionText,
  extractCodeArtifactText,
  resolveUploadFallback,
  countPdfPages,
  extractInspectableFileText,
} from '~/files';
import {
  resolveUploadErrorMessage,
  resolveUploadErrorParams,
  resolveUploadErrorStatus,
} from '~/utils/files';
import { checkDocumentService, getDocumentService, setDocumentService } from './service';
import { parseDocument, renderOfficePreview } from './reader';
import { getClientFileConfig } from '~/files/credentials';

/* With a service configured, nothing here may even load a library that opens documents. */
const loaded: string[] = [];
const mockLoaded = (name: string) => {
  loaded.push(name);
  return {};
};
jest.mock('mammoth', () => mockLoaded('mammoth'));
jest.mock('xlsx', () => mockLoaded('xlsx'));
jest.mock('sanitize-html', () => mockLoaded('sanitize-html'));
jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => mockLoaded('pdfjs-dist'));
jest.mock('./spreadsheet', () => ({ spreadsheetToText: () => mockLoaded('spreadsheet') }));
jest.mock('../pdf-process', () => ({ parsePdfInProcess: () => mockLoaded('pdf-process') }));

const TOKEN = 'a'.repeat(64);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PDF = 'application/pdf';

interface Seen {
  path?: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
type Answer = (seen: Seen) => { status?: number; body: unknown } | undefined;

let dir: string;
let tokenFile: string;
let server: Server;
let url: string;
let seen: Seen[] = [];
let dropped = 0;
let answer: Answer;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const refuse =
  (status: number, code: string): Answer =>
  () => ({ status, body: { error: { code } } });
const accept =
  (operation: string, content: object): Answer =>
  ({ body }) => ({ body: { version: 1, operation, inputSha256: sha256(body), ...content } });
const textOf = (...pages: string[]): Answer =>
  accept('document.extract-text', {
    segments: pages.map((text, i) => ({ kind: 'page', index: i + 1, text })),
  });

const fixture = (name: string) => path.join(__dirname, name);
const upload = async (name: string, mimetype: string) => {
  const { length } = await readFile(fixture(name));
  return { path: fixture(name), size: length, mimetype, originalname: name };
};

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'reader-'));
  tokenFile = path.join(dir, 'token');
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    res.once('close', () => {
      dropped += res.writableFinished ? 0 : 1;
    });
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = { path: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(request);
      const reply = answer(request);
      if (reply) {
        res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  seen = [];
  dropped = 0;
  await writeFile(tokenFile, `${TOKEN}\n`);
  setDocumentService({ url, tokenFile });
});

afterEach(() => {
  delete process.env.EXTRACTION_URL;
  delete process.env.EXTRACTION_TOKEN_FILE;
  delete process.env.OFFICE_PREVIEW_DISABLE_CDN;
  jest.restoreAllMocks();
  if (loaded.length > 0) {
    throw new Error(`The server loaded ${loaded.join(', ')}`);
  }
});

describe('documents read by the extraction service', () => {
  it('keeps PDF page gaps separate from text and leaves legacy answers alone', async () => {
    const file = await upload('sample.docx', PDF);
    answer = textOf('发票', ' ', 'last');
    const result = await parseDocument({ file });
    expect(result.text).toBe('发票\n \nlast\n');
    expect(result.pdfGaps).toEqual({ total: 3, missing: 1, ranges: [[2, 2]] });
    answer = accept('document.extract-text', { text: result.text });
    const legacy = await parseDocument({ file });
    expect(legacy.text).toBe(result.text);
    expect(legacy.pdfGaps).toBeUndefined();
  });

  it('returns the text as the parser of the server does', async () => {
    answer = textOf('first page', 'second page');
    const file = await upload('sample.docx', PDF);
    await expect(parseDocument({ file })).resolves.toEqual({
      filename: 'sample.docx',
      bytes: 23,
      filepath: 'document_parser',
      text: 'first page\nsecond page\n',
      images: [],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toBe('/v1/extract-text');
    expect(seen[0].body).toEqual(await readFile(fixture('sample.docx')));
    expect(seen[0].headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'x-extraction-version': '1',
      'x-extraction-format': 'pdf',
    });
  });

  it.each([
    ['sample.docx', DOCX, 'docx'],
    ['sample.xlsx', XLSX, 'xlsx'],
    ['sample.xls', 'application/vnd.ms-excel', 'xlsx'],
    ['sample.ods', 'application/vnd.oasis.opendocument.spreadsheet', 'ods'],
    ['sample.odt', 'application/vnd.oasis.opendocument.text', 'odt'],
    [
      'sample.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'pptx',
    ],
    ['sample.docx', `${DOCX.toUpperCase()}; charset=binary`, 'docx'],
    ['sample.xlsx', `${XLSX.toUpperCase()}; charset=binary`, 'xlsx'],
  ])('sends %s as %s', async (name, mimetype, format) => {
    answer = accept('document.extract-text', {
      segments: [{ kind: 'document', index: 1, text: 'text' }],
    });
    const { text } = await parseDocument({ file: await upload(name, mimetype) });
    expect(text).toBe('text');
    expect(seen[0].headers['x-extraction-format']).toBe(format);
  });

  it('keeps the messages for a type, a size and an empty document that LibreChat has', async () => {
    const file = await upload('sample.docx', DOCX);
    await expect(parseDocument({ file: { ...file, mimetype: 'image/png' } })).rejects.toThrow(
      'Unsupported file type in document parser: image/png',
    );
    await expect(parseDocument({ file: { ...file, size: 15 * 1024 * 1024 + 1 } })).rejects.toThrow(
      'exceeds the 15MB document parser limit',
    );
    expect(seen).toEqual([]);
    answer = refuse(422, 'EMPTY_OUTPUT');
    await expect(parseDocument({ file })).rejects.toMatchObject({
      message: 'com_error_files_no_readable_text',
      userErrorStatusCode: 400,
    });
  });

  it.each([
    ['ENCRYPTED_DOCUMENT', 422, DOCX, 422, 'com_error_files_document_unreadable'],
    ['DECOMPRESSION_LIMIT', 413, DOCX, 422, 'com_error_files_document_unreadable'],
    ['DEADLINE', 504, PDF, 422, 'com_error_files_document_unreadable'],
    ['BUSY', 429, DOCX, 503, 'com_error_files_documents_busy'],
    ['UNAVAILABLE', 503, DOCX, 503, 'com_error_files_documents_unavailable'],
    ['UNAUTHORIZED', 401, DOCX, 503, 'com_error_files_documents_unavailable'],
    ['INVALID_REQUEST', 400, DOCX, 503, 'com_error_files_documents_unavailable'],
  ])('answers an upload after %s', async (code, status, mimetype, expected, message) => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    answer = refuse(status, code);
    const error = await parseDocument({ file: await upload('sample.docx', mimetype) }).catch(
      (reason) => reason,
    );
    expect(resolveUploadErrorStatus(error)).toBe(expected);
    expect(resolveUploadErrorMessage(error, undefined, true)).toBe(message);
    expect(seen).toHaveLength(1);
  });

  it('keeps the limit error of spreadsheets', async () => {
    answer = refuse(413, 'STRUCTURE_LIMIT');
    for (const mimetype of [XLSX, `${XLSX.toUpperCase()}; charset=binary`]) {
      const file = await upload('sample.xlsx', mimetype);
      await expect(parseDocument({ file })).rejects.toMatchObject({
        code: 'SPREADSHEET_LIMIT',
        userErrorStatusCode: 413,
      });
    }
  });

  it.each([
    [
      'sample.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'STRUCTURE_LIMIT',
      'com_error_files_presentation_slide_limit',
      { 0: 500 },
    ],
    [
      'sample.odt',
      'application/vnd.oasis.opendocument.text',
      'DECOMPRESSION_LIMIT',
      'com_error_files_decompressed_size_limit',
      { 0: 50 },
    ],
    [
      'sample.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'DECOMPRESSION_LIMIT',
      'com_error_files_presentation_decompressed',
      undefined,
    ],
  ])(
    'preserves 413 limit refusals for %s (%s) across the document service',
    async (name, mimetype, code, expectedKey, expectedParams) => {
      answer = refuse(413, code);
      const error = await parseDocument({ file: await upload(name, mimetype) }).catch(
        (reason) => reason,
      );
      expect(resolveUploadErrorStatus(error)).toBe(413);
      expect(resolveUploadErrorMessage(error, undefined, false)).toBe(expectedKey);
      expect(resolveUploadErrorMessage(error, undefined, true)).toBe(expectedKey);
      expect(resolveUploadErrorParams(error)).toEqual(expectedParams);
    },
  );

  it('takes no answer that is not about this document', async () => {
    const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const file = await upload('sample.docx', DOCX);
    const segments = [{ kind: 'document', index: 1, text: 'text' }];
    const wrong: unknown[] = [
      'not JSON',
      { version: 2, operation: 'document.extract-text', inputSha256: 'x', segments },
      {
        version: 1,
        operation: 'document.extract-text',
        inputSha256: sha256(file && Buffer.from('other')),
        segments,
      },
      {
        version: 1,
        operation: 'document.preview',
        inputSha256: sha256(await readFile(file.path)),
        segments,
      },
    ];
    for (const body of wrong) {
      answer = () => ({ body });
      await expect(parseDocument({ file })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    expect(log).toHaveBeenCalledTimes(wrong.length);
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it('reads the token for every request', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    answer = textOf('text');
    const file = await upload('sample.docx', DOCX);
    await writeFile(tokenFile, 'b'.repeat(64));
    await parseDocument({ file });
    expect(seen[0].headers.authorization).toBe(`Bearer ${'b'.repeat(64)}`);
    await rm(tokenFile);
    await expect(parseDocument({ file })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(seen).toHaveLength(1);
  });

  it('ends the request with its caller', async () => {
    answer = () => undefined;
    const controller = new AbortController();
    const file = await upload('sample.docx', DOCX);
    const failure = parseDocument({ file, signal: controller.signal }).catch((error) => error);
    while (!seen.length) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    expect(await failure).toMatchObject({ code: 'DEADLINE' });
    while (!dropped) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });

  it('stops waiting after its own time limit', async () => {
    const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    setDocumentService({ url, tokenFile, deadlineMs: 1000 });
    answer = () => undefined;
    await expect(parseDocument({ file: await upload('sample.docx', DOCX) })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    expect(log.mock.calls[0][0]).toContain('time limit');
  });

  it('shows previews from the service, with the options of the server', async () => {
    answer = accept('document.preview', { html: '<p>preview</p>' });
    process.env.OFFICE_PREVIEW_DISABLE_CDN = 'true';
    const buffer = await readFile(fixture('sample.pptx'));
    const metafileLimits = { maxEntries: 3 };
    await expect(
      renderOfficePreview(buffer, 'deck.pptx', 'application/zip', { metafileLimits }),
    ).resolves.toBe('<p>preview</p>');
    expect(seen[0].headers).toMatchObject({
      'x-extraction-format': 'pptx',
      'x-extraction-offline': '1',
      'x-extraction-metafile-limits': '{"maxEntries":3}',
    });
    await expect(renderOfficePreview(buffer, 'notes.txt', 'text/plain')).resolves.toBeNull();
    await expect(
      extractCodeArtifactText(Buffer.from('a,b'), 'data.csv', 'text/csv', 'utf8-text'),
    ).resolves.toBe('<p>preview</p>');
  });

  it('gives no preview and no inspected text when the service fails', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    answer = refuse(503, 'UNAVAILABLE');
    const args = [await readFile(fixture('sample.docx')), 'a.docx', DOCX, 'document'] as const;
    await expect(extractCodeArtifactText(...args)).resolves.toBeNull();
    await expect(extractCodeArtifactInspectionText(...args)).resolves.toEqual({
      text: null,
      complete: false,
    });
  });

  it('counts pages, and asks again after the service was away', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const pdf = Buffer.from('%PDF-1.4 pages');
    answer = refuse(503, 'UNAVAILABLE');
    await expect(countPdfPages(pdf)).resolves.toBeNull();
    answer = accept('document.pdf-page-count', { pages: 7 });
    /** The next turn loads the file again. */
    await expect(countPdfPages(Buffer.from(pdf))).resolves.toBe(7);
    await expect(countPdfPages(pdf)).resolves.toBe(7);
    expect(seen).toHaveLength(2);

    const damaged = Buffer.from('%PDF-1.4 damaged');
    answer = refuse(422, 'INVALID_DOCUMENT');
    await expect(countPdfPages(damaged)).resolves.toBeNull();
    await expect(countPdfPages(damaged)).resolves.toBeNull();
    expect(seen).toHaveLength(3);
  });

  it('asks again for a page count that it gave up waiting for', async () => {
    const pdf = Buffer.from('%PDF-1.4 waiting');
    const late = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());
    answer = accept('document.pdf-page-count', { pages: 7 });
    await expect(countPdfPages(pdf)).resolves.toBeNull();
    late.mockRestore();
    await expect(countPdfPages(Buffer.from(pdf))).resolves.toBe(7);
  });

  it('keeps an attachment without its text and says why', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    answer = refuse(429, 'BUSY');
    await expect(
      resolveUploadFallback({
        file: (await upload('sample.docx', DOCX)) as Express.Multer.File,
        fileId: 'file',
        deliveryPath: 'none',
        destinationChosen: false,
        isMessageAttachment: true,
        endpointConfig: { textFallbackWithoutTools: true },
      }),
    ).resolves.toEqual({ warning: 'com_ui_files_extraction_unavailable' });
  });

  it('refuses an upload that strict content rules could not look at', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const filters: FiltersConfig = {
      files: {
        pii: {
          fields: ['extracted_text'],
          uninspectable: 'block',
        },
      },
    };
    const file = await upload('sample.docx', DOCX);
    for (const [status, code] of [
      [503, 'UNAVAILABLE'],
      [422, 'INVALID_DOCUMENT'],
    ] as const) {
      answer = refuse(status, code);
      await expect(
        extractInspectableFileText({ filters, extract: () => parseDocument({ file }) }),
      ).rejects.toThrow();
    }
  });
});

describe('the choice of the service', () => {
  it('comes from the environment when librechat.yaml does not say', async () => {
    process.env.EXTRACTION_URL = url;
    process.env.EXTRACTION_TOKEN_FILE = tokenFile;
    answer = textOf('text');
    const file = await upload('sample.docx', DOCX);
    setDocumentService();
    await parseDocument({ file });
    process.env.EXTRACTION_URL = 'http://127.0.0.1:1';
    setDocumentService({ url });
    await parseDocument({ file });
    expect(seen).toHaveLength(2);
  });

  it.each(['extraction:8000', 'http://user:secret@extraction', 'http://extraction/path?x=1'])(
    'refuses %s as an address',
    (value) => {
      process.env.EXTRACTION_URL = value;
      const before = getDocumentService();
      expect(() => setDocumentService()).toThrow('EXTRACTION_URL');
      expect(getDocumentService()).toBe(before);
    },
  );

  it('says at the start who reads documents, and waits for a service that starts later', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    let calls = 0;
    answer = () =>
      ++calls < 3
        ? { status: 503, body: {} }
        : {
            body: {
              version: 1,
              operations: {
                'document.extract-text': { path: '/v1/extract-text' },
                'document.preview': { path: '/v1/preview' },
                'document.pdf-page-count': { path: '/v1/pdf-page-count' },
              },
              limits: { concurrency: 2, deadlineMs: 60000 },
              isolation: { landlock: 7 },
            },
          };
    await checkDocumentService(1);
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining('2 at a time, Landlock ABI 7'));
    expect(warn).not.toHaveBeenCalled();

    answer = refuse(401, 'UNAUTHORIZED');
    await checkDocumentService(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('status 401'));

    setDocumentService();
    await checkDocumentService(1);
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining('inside the LibreChat server'));
  });

  it('is not told to browsers', () => {
    const fileConfig = {
      serverFileSizeLimit: 5,
      extractionService: extractionServiceSchema.parse({ url, tokenFile }),
    };
    expect(getClientFileConfig(fileConfig)).toEqual({ serverFileSizeLimit: 5 });
  });
});
