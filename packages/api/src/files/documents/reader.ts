import { readFile } from 'node:fs/promises';
import { excelMimeTypes, megabyte } from 'librechat-data-provider';
import type { PdfPageCountLimits } from 'librechat-data-provider';
import type { DocumentFile, ParseDocumentParams } from './crud';
import type { MistralOCRUploadResult } from '~/types';
import type { OfficeHtmlOptions } from './html';
import { DocumentReadError, DocumentServiceError, UploadRefusalError } from '../upload/errors';
import { bufferToOfficeHtml, isOfficePreviewCdnDisabled, officeHtmlBucket } from './html';
import { ODT_MAX_DECOMPRESSED_SIZE, parseDocument as parseInProcess } from './crud';
import { parsePdfInProcess } from '../pdf-process';
import { SpreadsheetLimitError } from './workbook';
import { getDocumentService } from './service';
import { ExtractionError } from './client';
import { PPTX_MAX_SLIDES } from './pptx';

const ODS = 'application/vnd.oasis.opendocument.spreadsheet';
const ODT = 'application/vnd.oasis.opendocument.text';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
/** Starting a process and sending the document, on top of the time that counting may take. */
const PAGE_COUNT_OVERHEAD_MS = 5_000;

const isSpreadsheet = (mimeType: string): boolean =>
  excelMimeTypes.test(mimeType) || mimeType === ODS;

/** The errors that uploads already know, wherever the document was read. */
function toReadError(error: unknown, mimeType: string): unknown {
  if (!(error instanceof ExtractionError)) {
    return error;
  }
  if (error.code === 'UNAVAILABLE' || error.code === 'BUSY') {
    return new DocumentServiceError(error.code);
  }
  if (isSpreadsheet(mimeType) && /_LIMIT$|^DEADLINE$/.test(error.code)) {
    return new SpreadsheetLimitError();
  }
  if (mimeType === PPTX && error.code === 'STRUCTURE_LIMIT') {
    return new UploadRefusalError(
      `Presentation exceeds the ${PPTX_MAX_SLIDES} slide document parser limit. Try a shorter presentation.`,
      413,
      {
        code: 'STRUCTURE_LIMIT',
        userMessage: 'com_error_files_presentation_slide_limit',
        userMessageParams: { 0: PPTX_MAX_SLIDES },
      },
    );
  }
  if (mimeType === ODT && error.code === 'DECOMPRESSION_LIMIT') {
    const limitMB = ODT_MAX_DECOMPRESSED_SIZE / megabyte;
    return new UploadRefusalError(
      `Document exceeds the ${limitMB}MB decompressed size limit. Try a shorter document.`,
      413,
      {
        code: 'DECOMPRESSION_LIMIT',
        userMessage: 'com_error_files_decompressed_size_limit',
        userMessageParams: { 0: limitMB },
      },
    );
  }
  if (mimeType === PPTX && error.code === 'DECOMPRESSION_LIMIT') {
    return new UploadRefusalError(
      'Presentation exceeds the decompressed size limit. Try a shorter presentation.',
      413,
      {
        code: 'DECOMPRESSION_LIMIT',
        userMessage: 'com_error_files_presentation_decompressed',
      },
    );
  }
  return new DocumentReadError(error.code);
}

/** The text of an uploaded document. Same contract as the parser in `./crud`. */
export async function parseDocument({
  signal,
  ...params
}: Omit<ParseDocumentParams, 'read'> & {
  signal?: AbortSignal;
}): Promise<MistralOCRUploadResult> {
  const client = getDocumentService();
  if (!client) {
    return parseInProcess({ ...params, signal });
  }
  const read = async ({ path, mimetype }: DocumentFile) => {
    /* As in `./crud`: a type may come in capitals or with parameters. */
    const type = mimetype.split(';', 1)[0].trim().toLowerCase();
    try {
      return await client.text(await readFile(path), type, signal);
    } catch (error) {
      if (error instanceof ExtractionError && error.code === 'EMPTY_OUTPUT') {
        return '';
      }
      throw toReadError(error, type);
    }
  };
  return parseInProcess({ ...params, read });
}

/** The HTML preview of an office document, or `null` for a file that has none. */
export async function renderOfficePreview(
  buffer: Buffer,
  name: string,
  mimeType: string,
  options?: OfficeHtmlOptions,
  signal?: AbortSignal,
): Promise<string | null> {
  const client = getDocumentService();
  if (!client) {
    return options
      ? bufferToOfficeHtml(buffer, name, mimeType, options)
      : bufferToOfficeHtml(buffer, name, mimeType);
  }
  const bucket = officeHtmlBucket(name, mimeType);
  if (!bucket) {
    return null;
  }
  const { metafileLimits } = options ?? {};
  return client.preview(
    buffer,
    bucket,
    { metafileLimits, offline: isOfficePreviewCdnDisabled() },
    signal,
  );
}

/**
 * How many pages a PDF has, or `null` when it cannot be read.
 * @throws {DocumentServiceError} when nobody could look at it, so nothing is known about the PDF.
 */
export async function readPdfPageCount(
  input: Buffer,
  limits: PdfPageCountLimits,
): Promise<number | null> {
  const client = getDocumentService();
  if (!client) {
    return parsePdfInProcess(input, limits);
  }
  const signal = AbortSignal.timeout(limits.timeoutMs + PAGE_COUNT_OVERHEAD_MS);
  try {
    return await client.pages(input, signal);
  } catch (error) {
    /* The time may have gone by while the PDF waited its turn. */
    if (signal.aborted) {
      throw new DocumentServiceError('BUSY');
    }
    const known = toReadError(error, 'application/pdf');
    if (known instanceof DocumentReadError) {
      return null;
    }
    throw known;
  }
}
