import * as fs from 'fs';
import yauzl from 'yauzl';
import path from 'node:path';
import { megabyte, excelMimeTypes, FileSources } from 'librechat-data-provider';
import type { SpreadsheetParsing } from 'librechat-data-provider';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { MistralOCRUploadResult } from '~/types';
import type { TurnCaller } from '~/agents/scope';
import type { DocumentText } from './pages';
import { DocumentReadError, EmptyExtractedTextError, UploadRefusalError } from '../upload/errors';
import { assertSafeZipSize, ZipBombError } from './zipSafety';
import { spreadsheetToText } from './spreadsheet';
import { joinPdfPages } from './pages';
import { contentToText } from './odt';
import { pptxToText } from './pptx';
import { docxToText } from './docx';

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PDF_UNREADABLE_ERRORS = new Set([
  'InvalidPDFException',
  'MissingPDFException',
  'FormatError',
  'UnknownErrorException',
]);

function mapDocumentParseError(error: unknown, buffer?: Buffer): Error {
  if (
    error instanceof ZipBombError ||
    error instanceof UploadRefusalError ||
    error instanceof DocumentReadError
  ) {
    return error;
  }
  const record = error as NodeJS.ErrnoException | null;
  if (
    record != null &&
    typeof record === 'object' &&
    (typeof record.errno === 'number' ||
      record.code === 'MODULE_NOT_FOUND' ||
      record.code === 'ERR_MODULE_NOT_FOUND')
  ) {
    return error as Error;
  }
  const isOle2 =
    buffer != null &&
    buffer.length >= OLE2_MAGIC.length &&
    buffer.subarray(0, OLE2_MAGIC.length).equals(OLE2_MAGIC);
  const encrypted =
    isOle2 ||
    (error instanceof Error &&
      (error.name === 'PasswordException' || /encrypt|password/i.test(error.message)));
  return new DocumentReadError(encrypted ? 'ENCRYPTED_DOCUMENT' : 'INVALID_DOCUMENT');
}

/** The fields of an upload that parsing needs. */
export type DocumentFile = Pick<Express.Multer.File, 'path' | 'mimetype' | 'originalname'> &
  Partial<Pick<Express.Multer.File, 'size'>>;

type FileParseFn = (file: DocumentFile) => Promise<string | DocumentText>;

export const DOCUMENT_PARSER_MAX_FILE_SIZE: number = 15 * megabyte;
export const ODT_MAX_DECOMPRESSED_SIZE: number = 50 * megabyte;

export interface ParseDocumentParams {
  file: DocumentFile;
  req?: Pick<TurnCaller, 'config'>;
  /** Reads the document in place of the parser here, which then never opens it. */
  read?: FileParseFn;
  /** Aborts queued or running parser work when the caller disconnects or cancels. */
  signal?: AbortSignal;
}

/**
 * Parses an uploaded document and extracts its text content and metadata.
 * Handled types must stay in sync with `documentParserMimeTypes` from data-provider.
 * The server calls `parseDocument` of `./reader`, which knows who may open documents.
 *
 * @throws {Error} if `file.mimetype` is not handled, file exceeds size limit, or no text is found.
 */
export async function parseDocument({
  file,
  req,
  read,
  signal,
}: ParseDocumentParams): Promise<MistralOCRUploadResult> {
  const parseFn = getParserForMimeType(file.mimetype, req?.config?.spreadsheetParsing, signal);
  if (!parseFn) {
    throw new UploadRefusalError(
      `Unsupported file type in document parser: ${file.mimetype}`,
      415,
      { code: 'UNSUPPORTED_FORMAT', userMessage: 'com_error_files_unsupported' },
    );
  }

  const fileSize = file.size ?? (file.path != null ? (await fs.promises.stat(file.path)).size : 0);
  if (fileSize > DOCUMENT_PARSER_MAX_FILE_SIZE) {
    const limitMB = DOCUMENT_PARSER_MAX_FILE_SIZE / megabyte;
    const sizeMB = Math.ceil(fileSize / megabyte);
    throw new UploadRefusalError(
      `File "${file.originalname}" exceeds the ${limitMB}MB document parser limit (${sizeMB}MB). Try a shorter document.`,
      413,
      {
        code: 'INPUT_LIMIT',
        userMessage: 'com_error_files_document_parser_limit',
        userMessageParams: { 0: limitMB },
      },
    );
  }

  const result = await (read ?? parseFn)(file);
  const { text, pdfGaps } = typeof result === 'string' ? { text: result } : result;

  if (!text?.trim()) {
    throw new EmptyExtractedTextError('Document parser returned no readable text');
  }

  return {
    filename: file.originalname,
    bytes: Buffer.byteLength(text, 'utf8'),
    filepath: FileSources.document_parser,
    text,
    ...(pdfGaps && { pdfGaps }),
    images: [],
  };
}

/** Maps a MIME type to its document parser function, or `undefined` if unsupported. */
function getParserForMimeType(
  mimetype: string,
  configured?: Partial<SpreadsheetParsing>,
  signal?: AbortSignal,
): FileParseFn | undefined {
  const normalized = mimetype.split(';', 1)[0].trim().toLowerCase();
  if (normalized === 'application/pdf') {
    return pdfToText;
  }
  if (normalized === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return wordDocToText;
  }
  if (
    excelMimeTypes.test(normalized) ||
    normalized === 'application/vnd.oasis.opendocument.spreadsheet'
  ) {
    return (file) => spreadsheetToText(file, configured, signal);
  }
  if (normalized === 'application/vnd.oasis.opendocument.text') {
    return odtToText;
  }
  if (normalized === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    return slidesToText;
  }
  return undefined;
}

const findCharacterMaps = (): string =>
  path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'cmaps');

/**
 * Parses PDF, returns the text of each page. `maps` is the folder of pdf.js with the character maps
 * that a PDF may name without including them. Without it, their Chinese, Japanese and Korean text
 * is dropped with no error.
 */
export async function readPdfPages(
  filePath: string,
  maps: string = findCharacterMaps(),
): Promise<string[]> {
  // Imported inline so that Jest can test other routes without failing due to loading ESM
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');

  const data = new Uint8Array(await fs.promises.readFile(filePath));
  return extractPdfPages(getDocument, data, maps).catch((error) => {
    if (
      error instanceof Error &&
      (error.name === 'PasswordException' || PDF_UNREADABLE_ERRORS.has(error.name))
    ) {
      throw mapDocumentParseError(error);
    }
    throw error;
  });
}

async function extractPdfPages(
  getDocument: (typeof import('pdfjs-dist/legacy/build/pdf.mjs'))['getDocument'],
  data: Uint8Array,
  maps: string,
): Promise<string[]> {
  const pdf = await getDocument({ data, cMapUrl: `${maps}/`, cMapPacked: true }).promise;

  const pages: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    pages.push(
      textContent.items
        .filter((item): item is TextItem => !('type' in item))
        .map((item) => item.str)
        .join(' '),
    );
  }

  return pages;
}

/** Parses PDF, returns text inside. */
async function pdfToText(file: DocumentFile): Promise<DocumentText> {
  return joinPdfPages(await readPdfPages(file.path));
}

/** Parses Word document, returns text inside, with each table as CSV rows. */
async function wordDocToText(file: DocumentFile): Promise<string> {
  const buffer = await fs.promises.readFile(file.path);
  /* Reject zip-bomb DOCX before mammoth's internal extractor runs.
   * mammoth has no decompressed-size cap of its own; without this, a
   * sub-1MB compressed bomb (~200x ratio) would block the event loop
   * and spike RSS to ~1GB. See SEC review on PR #12934. */
  return assertSafeZipSize(buffer, { name: file.originalname ?? 'docx' })
    .then(() => docxToText(buffer))
    .catch((error) => {
      throw mapDocumentParseError(error, buffer);
    });
}

/** Parses OpenDocument Text (.odt), returns text inside, with each table as CSV rows. */
async function odtToText(file: DocumentFile): Promise<string> {
  const xml = await extractOdtContentXml(file.path).catch((error) => {
    throw mapDocumentParseError(error);
  });
  return contentToText(xml);
}

/** Parses PowerPoint presentation, returns the text on each slide. */
async function slidesToText(file: DocumentFile): Promise<string> {
  const buffer = await fs.promises.readFile(file.path);
  return assertSafeZipSize(buffer, { name: file.originalname ?? 'pptx' })
    .then(() => pptxToText(buffer))
    .catch((error) => {
      throw mapDocumentParseError(error, buffer);
    });
}

/**
 * Streams content.xml out of an ODT ZIP archive using yauzl, counting real
 * decompressed bytes and aborting mid-inflate if the cap is exceeded.
 * Unlike JSZip metadata checks, this cannot be bypassed by falsifying
 * the ZIP central directory's uncompressedSize fields.
 *
 * The zipfile is closed on all exit paths (success, size cap, missing entry,
 * error) to prevent file descriptor leaks.
 */
function extractOdtContentXml(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true }, (err, zipfile) => {
      if (err) {
        return reject(err);
      }
      if (!zipfile) {
        return reject(new Error('Failed to open ODT file'));
      }

      let settled = false;
      const finish = (error: Error | null, result?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        zipfile.close();
        if (error) {
          reject(error);
        } else {
          resolve(result as string);
        }
      };

      let found = false;
      zipfile.readEntry();

      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName !== 'content.xml') {
          zipfile.readEntry();
          return;
        }
        found = true;
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr) {
            return finish(streamErr);
          }
          if (!readStream) {
            return finish(new Error('Failed to open content.xml stream'));
          }

          let totalBytes = 0;
          const chunks: Buffer[] = [];

          readStream.on('data', (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > ODT_MAX_DECOMPRESSED_SIZE) {
              const limitMB = ODT_MAX_DECOMPRESSED_SIZE / megabyte;
              readStream.destroy(
                new UploadRefusalError(
                  `ODT content.xml exceeds the ${limitMB}MB decompressed limit. Try a shorter document.`,
                  413,
                  {
                    code: 'DECOMPRESSION_LIMIT',
                    userMessage: 'com_error_files_decompressed_size_limit',
                    userMessageParams: { 0: limitMB },
                  },
                ),
              );
              return;
            }
            chunks.push(chunk);
          });

          readStream.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
          readStream.on('error', (readErr: Error) => finish(readErr));
        });
      });

      zipfile.on('end', () => {
        if (!found) {
          finish(new Error('ODT file is missing content.xml'));
        }
      });

      zipfile.on('error', (zipErr: Error) => finish(zipErr));
    });
  });
}
