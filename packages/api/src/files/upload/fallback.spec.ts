import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FiltersConfig } from 'librechat-data-provider';
import type { UploadFallbackTextExtractors } from './fallback';
import type { ServerRequest } from '~/types';
import {
  UPLOAD_FALLBACK_WARNINGS,
  UPLOAD_FALLBACK_TEXT_PLANS,
  getUploadFallbackTextPlan,
  resolveUploadFallbackText,
} from './fallback';
import { SpreadsheetLimitError } from '~/files/documents/workbook';
import { MAX_STORED_EXTRACTED_TEXT_BYTES } from '~/files/extract';
import { parseDocument } from '~/files/documents/crud';
import { EmptyExtractedTextError } from './errors';
import { parseTextNative } from '~/files/text';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const csvRoute = {
  deliveryPath: 'none' as const,
  destinationChosen: false,
  isMessageAttachment: true,
  mimeType: 'text/csv',
  endpointConfig: { textFallbackWithoutTools: true },
};

describe('getUploadFallbackTextPlan', () => {
  it('reads a natively textual file left to tools', () => {
    expect(getUploadFallbackTextPlan(csvRoute)).toBe(UPLOAD_FALLBACK_TEXT_PLANS.nativeText);
  });

  it('parses a spreadsheet with the built-in document parser', () => {
    expect(getUploadFallbackTextPlan({ ...csvRoute, mimeType: XLSX_MIME })).toBe(
      UPLOAD_FALLBACK_TEXT_PLANS.documentParser,
    );
  });

  it('runs nothing for a type no built-in extractor can read', () => {
    expect(getUploadFallbackTextPlan({ ...csvRoute, mimeType: 'image/png' })).toBeNull();
    expect(getUploadFallbackTextPlan({ ...csvRoute, mimeType: 'application/zip' })).toBeNull();
  });

  it('runs nothing where the upload endpoint has not enabled the fallback', () => {
    expect(getUploadFallbackTextPlan({ ...csvRoute, endpointConfig: undefined })).toBeNull();
    expect(
      getUploadFallbackTextPlan({
        ...csvRoute,
        endpointConfig: { textFallbackWithoutTools: false },
      }),
    ).toBeNull();
  });

  it('runs nothing for an upload that already reaches the model', () => {
    expect(getUploadFallbackTextPlan({ ...csvRoute, deliveryPath: 'text' })).toBeNull();
    expect(getUploadFallbackTextPlan({ ...csvRoute, deliveryPath: 'provider' })).toBeNull();
  });

  it('runs nothing for a destination the user chose, which no turn re-resolves', () => {
    expect(getUploadFallbackTextPlan({ ...csvRoute, destinationChosen: true })).toBeNull();
  });

  it('runs nothing for a file kept on an agent, which no turn delivers as text', () => {
    expect(getUploadFallbackTextPlan({ ...csvRoute, isMessageAttachment: false })).toBeNull();
  });
});

describe('resolveUploadFallbackText', () => {
  const { mimeType: _mimeType, ...route } = csvRoute;
  const privateTokenFilters: FiltersConfig = {
    files: {
      pii: {
        fields: ['extracted_text'],
        starterPatterns: [],
        customPatterns: [{ id: 'private', label: 'private token', regex: 'PRIVATE-[A-Z]+' }],
      },
    },
  };
  let uploadDir: string;

  beforeAll(() => {
    uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallback-text-'));
  });

  afterAll(() => {
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  /** A CSV upload as multer leaves it; without content, its temporary file is already gone. */
  function csvUpload(name: string, content?: string): Express.Multer.File {
    const filePath = path.join(uploadDir, name);
    if (content != null) {
      fs.writeFileSync(filePath, content);
    }
    return {
      originalname: name,
      path: filePath,
      mimetype: 'text/csv',
      size: content != null ? Buffer.byteLength(content) : 0,
    } as Express.Multer.File;
  }

  /** The real built-in extractors, observed. */
  function spiedExtractors() {
    return {
      parseDocument: jest.fn(parseDocument),
      parseTextNative: jest.fn(parseTextNative),
    } satisfies UploadFallbackTextExtractors;
  }

  it('stores the native text of a CSV without running the document parser', async () => {
    const extractors = spiedExtractors();
    const file = csvUpload('sales.csv', 'region,total\nwest,4');

    await expect(
      resolveUploadFallbackText({ ...route, file, fileId: 'file-1', extractors }),
    ).resolves.toBe('region,total\nwest,4');
    expect(extractors.parseDocument).not.toHaveBeenCalled();
  });

  it('omits legacy text from tool fallback when single-byte decoding is disabled', async () => {
    const file = csvUpload('legacy.csv');
    fs.writeFileSync(file.path, 'name,total\nCafé,4', 'latin1');
    const req = { config: { fileConfig: { text: { allowWindows1252Fallback: false } } } } as Pick<
      ServerRequest,
      'config'
    >;
    const upload = { ...route, file, fileId: 'legacy' };
    await expect(resolveUploadFallbackText(upload)).resolves.toBe('name,total\nCafé,4');
    await expect(resolveUploadFallbackText({ ...upload, req })).resolves.toBeUndefined();
  });

  it('uses the request parser policy for best-effort spreadsheet fallback', async () => {
    const file = {
      path: path.join(__dirname, '../documents/sample.xlsx'),
      originalname: 'sample.xlsx',
      mimetype: XLSX_MIME,
    } as Express.Multer.File;
    const req = { config: { spreadsheetParsing: { maxConcurrent: 0 } } } as Pick<
      ServerRequest,
      'config'
    >;
    const extractors = spiedExtractors();
    await expect(
      resolveUploadFallbackText({
        ...route,
        file,
        req,
        fileId: 'file-policy',
        extractors,
      }),
    ).resolves.toBeUndefined();
    expect(extractors.parseDocument).toHaveBeenCalledWith({ file, req });
  });

  it('stores the parsed text of a spreadsheet without decoding its bytes', async () => {
    const extractors = spiedExtractors();
    const file = {
      originalname: 'sample.xlsx',
      path: path.join(__dirname, '../documents/sample.xlsx'),
      mimetype: XLSX_MIME,
    } as Express.Multer.File;

    await expect(
      resolveUploadFallbackText({ ...route, file, fileId: 'file-1', extractors }),
    ).resolves.toBe('Sheet One:\nData,on,first,sheet\nSecond Sheet:\nData,On\nSecond,Sheet\n');
    expect(extractors.parseDocument).toHaveBeenCalledWith({ file, req: undefined });
    expect(extractors.parseTextNative).not.toHaveBeenCalled();
  });

  it('extracts nothing when no plan applies', async () => {
    const extractors = spiedExtractors();

    await expect(
      resolveUploadFallbackText({
        ...route,
        isMessageAttachment: false,
        file: csvUpload('kept.csv', 'region,total'),
        fileId: 'file-1',
        extractors,
      }),
    ).resolves.toBeUndefined();
    expect(extractors.parseDocument).not.toHaveBeenCalled();
    expect(extractors.parseTextNative).not.toHaveBeenCalled();
  });

  it('keeps the upload when extraction fails', async () => {
    await expect(
      resolveUploadFallbackText({ ...route, file: csvUpload('missing.csv'), fileId: 'file-1' }),
    ).resolves.toBeUndefined();
  });

  it('stores nothing for text with no content', async () => {
    await expect(
      resolveUploadFallbackText({ ...route, file: csvUpload('blank.csv', '  \n '), fileId: 'f' }),
    ).resolves.toBeUndefined();
  });

  it('stores nothing past the extracted-text storage cap', async () => {
    const extractors: UploadFallbackTextExtractors = {
      parseDocument,
      parseTextNative: async () => ({ text: 'a'.repeat(MAX_STORED_EXTRACTED_TEXT_BYTES + 1) }),
    };

    await expect(
      resolveUploadFallbackText({
        ...route,
        file: csvUpload('huge.csv', 'a'),
        fileId: 'file-1',
        extractors,
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects when the upload is cancelled, instead of going on without the text', async () => {
    const reason = new Error('cancelled');
    await expect(
      resolveUploadFallbackText({
        ...route,
        file: csvUpload('people.csv', 'name,mail'),
        fileId: 'file-1',
        filters: { files: { pii: { starterPatterns: ['email_address'] } } },
        signal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
  });

  it('stores nothing a configured content policy flags, and keeps text it does not', async () => {
    await expect(
      resolveUploadFallbackText({
        ...route,
        file: csvUpload('flagged.csv', 'token,PRIVATE-SECRET'),
        fileId: 'file-1',
        filters: privateTokenFilters,
      }),
    ).resolves.toBeUndefined();
    await expect(
      resolveUploadFallbackText({
        ...route,
        file: csvUpload('clean.csv', 'region,total'),
        fileId: 'file-2',
        filters: privateTokenFilters,
      }),
    ).resolves.toBe('region,total');
  });

  it('stores nothing a blocking policy cannot inspect', async () => {
    const filters: FiltersConfig = {
      files: { pii: { fields: ['extracted_text'], starterPatterns: [], uninspectable: 'block' } },
    };

    await expect(
      resolveUploadFallbackText({
        ...route,
        file: csvUpload('empty.csv', ''),
        fileId: 'file-1',
        filters,
      }),
    ).resolves.toBeUndefined();
  });

  it('invokes onWarning only when extraction fails, leaving successful and skipped routes silent', async () => {
    const onWarning = jest.fn();

    await expect(
      resolveUploadFallbackText({
        ...route,
        file: csvUpload('ok.csv', 'a,b\n1,2'),
        fileId: 'file-ok',
        onWarning,
      }),
    ).resolves.toBe('a,b\n1,2');
    await expect(
      resolveUploadFallbackText({
        ...route,
        isMessageAttachment: false,
        file: csvUpload('agent-only.csv', ''),
        fileId: 'file-agent',
        onWarning,
      }),
    ).resolves.toBeUndefined();
    expect(onWarning).not.toHaveBeenCalled();

    const cases: Array<{
      name: string;
      expected: string;
      run: () => Promise<string | undefined>;
    }> = [
      {
        name: 'empty text',
        expected: UPLOAD_FALLBACK_WARNINGS.empty,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: csvUpload('blank.csv', '  \n '),
            fileId: 'file-blank',
            onWarning,
          }),
      },
      {
        name: 'scanned document',
        expected: UPLOAD_FALLBACK_WARNINGS.empty,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: { ...csvUpload('scan.pdf', ''), mimetype: 'application/pdf' },
            fileId: 'file-scan',
            extractors: {
              parseDocument: async () => {
                throw new Error('No text found in document');
              },
              parseTextNative,
            },
            onWarning,
          }),
      },
      {
        name: 'empty extracted text error with parameterized MIME',
        expected: UPLOAD_FALLBACK_WARNINGS.empty,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: { ...csvUpload('blank.pdf', ''), mimetype: 'Application/PDF; charset=binary' },
            fileId: 'file-blank-pdf',
            extractors: {
              parseDocument: async () => {
                throw new EmptyExtractedTextError();
              },
              parseTextNative,
            },
            onWarning,
          }),
      },
      {
        name: 'parser size limit',
        expected: UPLOAD_FALLBACK_WARNINGS.parserLimit,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: { ...csvUpload('big.pdf', ''), mimetype: 'application/pdf' },
            fileId: 'file-big',
            extractors: {
              parseDocument: async () => {
                throw new Error('File "big.pdf" exceeds the 15MB document parser limit (18MB).');
              },
              parseTextNative,
            },
            onWarning,
          }),
      },
      {
        name: 'spreadsheet limit error',
        expected: UPLOAD_FALLBACK_WARNINGS.parserLimit,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: { ...csvUpload('huge.xlsx', ''), mimetype: XLSX_MIME },
            fileId: 'file-xlsx',
            extractors: {
              parseDocument: async () => {
                throw new SpreadsheetLimitError();
              },
              parseTextNative,
            },
            onWarning,
          }),
      },
      {
        name: 'storage limit',
        expected: UPLOAD_FALLBACK_WARNINGS.storageLimit,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: csvUpload('huge.csv', 'a'),
            fileId: 'file-storage',
            extractors: {
              parseDocument,
              parseTextNative: async () => ({
                text: 'a'.repeat(MAX_STORED_EXTRACTED_TEXT_BYTES + 1),
              }),
            },
            onWarning,
          }),
      },
      {
        name: 'content policy',
        expected: UPLOAD_FALLBACK_WARNINGS.contentPolicy,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: csvUpload('flagged.csv', 'token,PRIVATE-SECRET'),
            fileId: 'file-policy',
            filters: privateTokenFilters,
            onWarning,
          }),
      },
      {
        name: 'generic extraction failure',
        expected: UPLOAD_FALLBACK_WARNINGS.failed,
        run: () =>
          resolveUploadFallbackText({
            ...route,
            file: csvUpload('missing.csv'),
            fileId: 'file-missing',
            onWarning,
          }),
      },
    ];

    for (const testCase of cases) {
      onWarning.mockClear();
      await expect(testCase.run()).resolves.toBeUndefined();
      expect(onWarning).toHaveBeenCalledTimes(1);
      expect(onWarning).toHaveBeenCalledWith(testCase.expected);
    }
  });
});
