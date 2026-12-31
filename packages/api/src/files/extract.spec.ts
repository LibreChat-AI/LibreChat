import type { FiltersConfig } from 'librechat-data-provider';
import {
  assertExtractedTextInspectable,
  assertUsableExtractedText,
  extractContextText,
  extractInspectableFileText,
  getFileExtractionLogDetails,
  hasUsableExtractedText,
  persistExtractedTextFile,
} from './extract';
import {
  resolveUploadErrorMessage,
  resolveUploadErrorParams,
  resolveUploadErrorStatus,
} from '~/utils/files';
import { EmptyExtractedTextError, SpreadsheetBusyError, UploadRefusalError } from './upload/errors';
import { SpreadsheetLimitError } from './documents/workbook';
import { UninspectableFileError } from '~/protection/files';

const strictExtractedTextFilters = {
  files: {
    pii: {
      fields: ['extracted_text'],
      uninspectable: 'block',
    },
  },
} as FiltersConfig;

describe('extracted file text inspection boundary', () => {
  it('removes submitted filenames and raw errors from protected extraction logs', () => {
    const rawFailure = Object.assign(new Error('PRIVATE provider response'), {
      response: { status: 502, data: 'PRIVATE document fragment' },
    });

    const protectedDetails = getFileExtractionLogDetails({
      filters: strictExtractedTextFilters,
      filename: 'PRIVATE-report.pdf',
      fileId: 'server-file-id',
      error: rawFailure,
    });

    expect(protectedDetails).toEqual({
      contentProtected: true,
      fileLabel: 'file_id=server-file-id',
      errorMetadata: { type: 'Error', status: 502 },
    });
    expect(JSON.stringify(protectedDetails)).not.toContain('PRIVATE');

    const compatibilityDetails = getFileExtractionLogDetails({
      filename: 'report.pdf',
      fileId: 'server-file-id',
      error: rawFailure,
    });
    expect(compatibilityDetails).toEqual({
      contentProtected: false,
      fileLabel: '"report.pdf"',
      errorMetadata: rawFailure,
    });
  });

  it('preserves retryable admission pressure without bypassing strict extraction', async () => {
    const error = new SpreadsheetBusyError();
    await expect(
      extractInspectableFileText({
        filters: strictExtractedTextFilters,
        extract: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
  });

  it('preserves resource-limit rejection under strict inspection without returning text', async () => {
    const error = new SpreadsheetLimitError();
    await expect(
      extractInspectableFileText({
        filters: strictExtractedTextFilters,
        extract: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
  });

  it('converts strict extraction failures into a stable raw-free policy error', async () => {
    const rawFailure = new Error('PRIVATE parser credential and document fragment');

    await expect(
      extractInspectableFileText({
        filters: strictExtractedTextFilters,
        extract: async () => {
          throw rawFailure;
        },
      }),
    ).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      statusCode: 400,
      body: {
        error: 'content_filter_uninspectable',
        message: 'Submitted file content could not be inspected before processing.',
        source: 'file',
        field: 'extracted_text',
      },
    });

    try {
      await extractInspectableFileText({
        filters: strictExtractedTextFilters,
        extract: async () => {
          throw rawFailure;
        },
      });
    } catch (error) {
      expect(error).toBeInstanceOf(UninspectableFileError);
      expect(JSON.stringify((error as UninspectableFileError).body)).not.toContain('PRIVATE');
    }
  });

  it.each([null, undefined, '', '   '])(
    'fails closed when strict extraction returns %p',
    async (text) => {
      await expect(
        extractInspectableFileText({
          filters: strictExtractedTextFilters,
          extract: async () => (text == null ? text : { text, bytes: text.length }),
        }),
      ).rejects.toBeInstanceOf(UninspectableFileError);
    },
  );

  it('returns inspectable extracted text unchanged', async () => {
    const extracted = { text: 'inspectable text', bytes: 16, filepath: 'doc://result' };

    await expect(
      extractInspectableFileText({
        filters: strictExtractedTextFilters,
        extract: async () => extracted,
      }),
    ).resolves.toBe(extracted);
  });

  it('preserves extraction failures and empty results when fail-close is not selected', async () => {
    const rawFailure = new Error('legacy extraction failure');

    await expect(
      extractInspectableFileText({
        extract: async () => {
          throw rawFailure;
        },
      }),
    ).rejects.toBe(rawFailure);
    await expect(
      extractInspectableFileText({
        extract: async () => ({ text: '   ', bytes: 3 }),
      }),
    ).resolves.toEqual({ text: '   ', bytes: 3 });
  });

  it('guards successful extraction before persistence while preserving compatibility mode', () => {
    expect(() =>
      assertExtractedTextInspectable({
        filters: strictExtractedTextFilters,
        text: '   ',
      }),
    ).toThrow(UninspectableFileError);
    expect(() => assertExtractedTextInspectable({ text: '   ' })).not.toThrow();
    expect(() =>
      assertExtractedTextInspectable({
        filters: strictExtractedTextFilters,
        text: 'inspectable text',
      }),
    ).not.toThrow();
  });

  it('routes empty configured RAG extraction to document_parser for documents, native fallback for text, and EmptyExtractedTextError otherwise', async () => {
    expect(hasUsableExtractedText('hello')).toBe(true);
    expect(hasUsableExtractedText('')).toBe(false);
    expect(hasUsableExtractedText(' \t\n\uFEFF ')).toBe(false);
    expect(() => assertUsableExtractedText('   ')).toThrow(EmptyExtractedTextError);

    const log = { warn: jest.fn() };
    const details = (error: unknown) => ({ errorMetadata: error });

    const docResult = await extractContextText({
      mimeType: 'application/pdf',
      filename: 'report.pdf',
      fileLabel: '"report.pdf"',
      shouldUseConfiguredText: true,
      parseText: async () => ({ text: '' }),
      resolveDocumentText: async () => ({ text: 'parsed pdf text' }),
      log,
      details,
    });
    expect(docResult).toEqual({ text: 'parsed pdf text' });

    const resolveDocForTxt = jest.fn();
    const txtResult = await extractContextText({
      mimeType: 'text/plain',
      filename: 'probe.txt',
      fileLabel: '"probe.txt"',
      shouldUseConfiguredText: true,
      parseText: async (allowNativeFallback) => ({
        text: allowNativeFallback ? 'native probe text' : '',
      }),
      resolveDocumentText: resolveDocForTxt,
      log,
      details,
    });
    expect(txtResult).toEqual({ text: 'native probe text' });
    expect(resolveDocForTxt).not.toHaveBeenCalled();

    await expect(
      extractContextText({
        mimeType: 'application/x-rag-document',
        filename: 'opaque.bin',
        fileLabel: '"opaque.bin"',
        shouldUseConfiguredText: true,
        parseText: async () => {
          throw new EmptyExtractedTextError();
        },
        resolveDocumentText: resolveDocForTxt,
        log,
        details,
      }),
    ).rejects.toBeInstanceOf(EmptyExtractedTextError);
  });

  it('rejects empty text and enforces inspection before persisting extracted text files', async () => {
    const store = jest.fn(async (validatedText: string) => ({ text: validatedText }));
    const sendSuccess = jest.fn();
    const json = jest.fn();
    const res = { status: jest.fn(() => ({ json })) };

    await expect(
      persistExtractedTextFile({
        text: '   \n\t  ',
        filename: 'blank.txt',
        res,
        store,
        sendSuccess,
      }),
    ).rejects.toBeInstanceOf(EmptyExtractedTextError);
    expect(store).not.toHaveBeenCalled();

    await expect(
      persistExtractedTextFile({
        text: '',
        filename: 'blank.txt',
        filters: strictExtractedTextFilters,
        res,
        store,
        sendSuccess,
      }),
    ).rejects.toBeInstanceOf(UninspectableFileError);
    expect(store).not.toHaveBeenCalled();

    await persistExtractedTextFile({
      text: 'usable content',
      filename: 'notes.txt',
      res,
      store,
      sendSuccess,
    });
    expect(store).toHaveBeenCalledWith('usable content');
    expect(sendSuccess).toHaveBeenCalledWith({ text: 'usable content' });
  });

  it('rejects oversized extracted text with 413 and the storage limit reason (unredacted and redacted)', async () => {
    const store = jest.fn();
    const sendSuccess = jest.fn();
    const res = { status: jest.fn(() => ({ json: jest.fn() })) };
    const twoMb = 2 * 1024 * 1024;
    let thrown: unknown;
    try {
      await persistExtractedTextFile({
        text: 'a'.repeat(twoMb + 1),
        filename: 'long-report.pdf',
        maxTextBytes: 1024 * 1024,
        res,
        store,
        sendSuccess,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(thrown)).toBe(413);
    expect(resolveUploadErrorMessage(thrown as Error, undefined, false)).toBe(
      'com_error_files_extracted_text_limit',
    );
    expect(resolveUploadErrorMessage(thrown as Error, undefined, true)).toBe(
      'com_error_files_extracted_text_limit',
    );
    expect(resolveUploadErrorParams(thrown)).toEqual({ 0: 1 });
    expect(store).not.toHaveBeenCalled();
  });
});
