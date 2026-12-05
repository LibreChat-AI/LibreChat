import * as fs from 'fs';
import yauzl from 'yauzl';
import { megabyte, excelMimeTypes, FileSources } from 'librechat-data-provider';
import type { ExtractionServiceConfig, SpreadsheetParsing } from 'librechat-data-provider';
import type { ExtractionLifetime } from '~/files/extraction/lifetime';
import type { MistralOCRUploadResult, ServerRequest } from '~/types';
import type { DocumentExtractor } from '~/files/extraction/client';
import {
  createDocumentExtractor,
  extractionText,
  getExtractionFormat,
  readExtractionInput,
} from '~/files/extraction/client';
import { withExtractionLifetime } from '~/files/extraction/lifetime';
import { spreadsheetToText } from './spreadsheet';
import { contentToText } from './odt';

type FileParseFn = (file: Express.Multer.File) => Promise<string>;

const DOCUMENT_PARSER_MAX_FILE_SIZE = 15 * megabyte;
const ODT_MAX_DECOMPRESSED_SIZE = 50 * megabyte;

/**
 * Parses an uploaded document and extracts its text content and metadata.
 * Handled types must stay in sync with `documentParserMimeTypes` from data-provider.
 *
 * @throws {Error} if `file.mimetype` is not handled, file exceeds size limit, or no text is found.
 */
export async function parseDocument({
  file,
  req,
  res,
  extractor,
  signal,
}: {
  file: Express.Multer.File;
  req?: ExtractionLifetime['request'] & {
    config?: Pick<NonNullable<ServerRequest['config']>, 'spreadsheetParsing'> & {
      fileConfig?: { extractionService?: ExtractionServiceConfig };
    };
  };
  res?: ExtractionLifetime['response'];
  extractor?: DocumentExtractor;
  signal?: AbortSignal;
}): Promise<MistralOCRUploadResult> {
  const format = getExtractionFormat(file.originalname, file.mimetype);
  if (format) {
    const client = extractor ?? createDocumentExtractor(req?.config?.fileConfig?.extractionService);
    return withExtractionLifetime(
      { request: req, response: res, signal, deadlineMs: client.deadlineMs },
      async (signal) => {
        const result = await client.extract(
          await readExtractionInput(file, client, signal),
          format,
          signal,
        );
        const text = extractionText(result);
        return {
          filename: file.originalname,
          bytes: Buffer.byteLength(text, 'utf8'),
          filepath: FileSources.document_parser,
          text,
          images: [],
        };
      },
    );
  }
  const parseFn = getParserForMimeType(file.mimetype, req?.config?.spreadsheetParsing);
  if (!parseFn) {
    throw new Error(`Unsupported file type in document parser: ${file.mimetype}`);
  }

  const fileSize = file.size ?? (file.path != null ? (await fs.promises.stat(file.path)).size : 0);
  if (fileSize > DOCUMENT_PARSER_MAX_FILE_SIZE) {
    const limitMB = DOCUMENT_PARSER_MAX_FILE_SIZE / megabyte;
    const sizeMB = Math.ceil(fileSize / megabyte);
    throw new Error(
      `File "${file.originalname}" exceeds the ${limitMB}MB document parser limit (${sizeMB}MB).`,
    );
  }

  const text = await parseFn(file);

  if (!text?.trim()) {
    throw new Error('No text found in document');
  }

  return {
    filename: file.originalname,
    bytes: Buffer.byteLength(text, 'utf8'),
    filepath: FileSources.document_parser,
    text,
    images: [],
  };
}

/** Maps a MIME type to its document parser function, or `undefined` if unsupported. */
function getParserForMimeType(
  mimetype: string,
  configured?: Partial<SpreadsheetParsing>,
): FileParseFn | undefined {
  if (
    excelMimeTypes.test(mimetype) ||
    mimetype === 'application/vnd.oasis.opendocument.spreadsheet'
  ) {
    return (file) => spreadsheetToText(file, configured);
  }
  if (mimetype === 'application/vnd.oasis.opendocument.text') {
    return odtToText;
  }
  return undefined;
}

/** Parses OpenDocument Text (.odt), returns text inside, with each table as CSV rows. */
async function odtToText(file: Express.Multer.File): Promise<string> {
  return contentToText(await extractOdtContentXml(file.path));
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
              readStream.destroy(
                new Error(
                  `ODT content.xml exceeds the ${ODT_MAX_DECOMPRESSED_SIZE / megabyte}MB decompressed limit`,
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
