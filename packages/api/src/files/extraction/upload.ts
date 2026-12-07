import { FileSources, isNativelyReadableText } from 'librechat-data-provider';
import type { ExtractionServiceConfig } from 'librechat-data-provider';
import type { MistralOCRUploadResult, ServerRequest } from '~/types';
import type { ExtractionUploadPersistence } from './commit';
import type { ExtractionLifetime } from './lifetime';
import type { DocumentExtractor } from './client';
import type { parseText } from '../text';
import {
  createDocumentExtractor,
  extractionText,
  getExtractionFormat,
  readExtractionInput,
} from './client';
import { withExtractionLifetime, assertExtractionActive } from './lifetime';
import { ExtractionServiceError } from './client';

interface DocumentText {
  text?: string | null;
}

/** PDF/DOCX use isolation unless an explicitly configured cloud OCR succeeds. */
export async function resolveUploadDocumentText<T extends DocumentText>(
  input: {
    file: Express.Multer.File;
    signal?: ExtractionLifetime['signal'];
    request?: ExtractionLifetime['request'];
    response?: ExtractionLifetime['response'];
    config?: ExtractionServiceConfig;
    extractor?: DocumentExtractor;
    persistence?: ExtractionUploadPersistence;
  } & (
    | { extract: () => Promise<T> }
    | {
        configuredOCR?: boolean;
        ocrStrategy?: string;
        configuredText?: boolean;
        extractOCR: (signal?: AbortSignal) => Promise<T>;
        extractConfiguredText: () => Promise<T>;
        extractDocument: () => Promise<T>;
        onFailure: (source: 'ocr' | 'rag' | 'document', error: unknown) => void;
      }
  ),
): Promise<T | MistralOCRUploadResult> {
  const format = getExtractionFormat(input.file.originalname, input.file.mimetype);
  if (format) input.persistence?.select();
  if (
    format &&
    'configuredOCR' in input &&
    input.configuredOCR &&
    input.ocrStrategy != null &&
    input.ocrStrategy !== FileSources.document_parser
  ) {
    try {
      const result = await withExtractionLifetime({ ...input, deadlineMs: false }, (signal) =>
        input.extractOCR(signal),
      );
      assertExtractionActive(input);
      return result;
    } catch (error) {
      if (error instanceof ExtractionServiceError && error.code === 'CANCELLED') throw error;
      input.onFailure('ocr', error);
    }
  }
  if (format) {
    const extractor = input.extractor ?? createDocumentExtractor(input.config);
    return withExtractionLifetime(
      { ...input, deadlineMs: extractor.deadlineMs },
      async (signal) => {
        const result = await extractor.extract(
          await readExtractionInput(input.file, extractor, signal),
          format,
          signal,
        );
        const text = extractionText(result);
        return {
          filename: input.file.originalname,
          bytes: Buffer.byteLength(text, 'utf8'),
          filepath: FileSources.document_parser,
          text,
          images: [],
        };
      },
    );
  }
  if ('extract' in input) return input.extract();
  if (input.configuredText) {
    try {
      return await input.extractConfiguredText();
    } catch (error) {
      input.onFailure('rag', error);
    }
  }
  if (input.configuredOCR) {
    try {
      return await withExtractionLifetime({ ...input, deadlineMs: false }, (signal) =>
        input.extractOCR(signal),
      );
    } catch (error) {
      if (error instanceof ExtractionServiceError && error.code === 'CANCELLED') throw error;
      input.onFailure('ocr', error);
    }
  }
  try {
    return await input.extractDocument();
  } catch (error) {
    input.onFailure('document', error);
    throw error;
  }
}

/** Wires configured and native extraction through the same isolation and ownership policy. */
export function createAgentDocumentResolver<T extends DocumentText>({
  req,
  response,
  file,
  fileId,
  persistence,
  configuredOCR,
  configuredText,
  upload,
  readText,
  details,
  log,
}: {
  req: ServerRequest;
  response: ExtractionLifetime['response'];
  file: Express.Multer.File;
  fileId: string;
  persistence: ExtractionUploadPersistence;
  configuredOCR: boolean;
  configuredText: boolean;
  upload: (strategy: string, signal?: AbortSignal) => Promise<T>;
  readText: typeof parseText;
  details: (error: unknown) => { errorMetadata: unknown; fileLabel: string };
  log: { error: (message: string, metadata: unknown) => void };
}): {
  configured: () => Promise<T | Awaited<ReturnType<typeof parseText>> | MistralOCRUploadResult>;
  native: () => Promise<Awaited<ReturnType<typeof parseText>> | MistralOCRUploadResult>;
} {
  const ocrStrategy = req.config?.ocr?.strategy;
  const owner = {
    file,
    config: req.config?.fileConfig?.extractionService,
    persistence,
    request: req,
    response,
  };
  const text = (allowNativeFallback: boolean) =>
    readText({ req, file, file_id: fileId, allowNativeFallback });
  return {
    configured: () =>
      resolveUploadDocumentText<T | Awaited<ReturnType<typeof parseText>>>({
        ...owner,
        configuredOCR,
        ocrStrategy,
        configuredText,
        extractOCR: (signal) => upload(ocrStrategy ?? FileSources.document_parser, signal),
        extractDocument: () => upload(FileSources.document_parser),
        extractConfiguredText: () => text(false),
        onFailure: (source, error) => {
          const { errorMetadata, fileLabel } = details(error);
          log.error(
            `[processAgentFileUpload] ${source} extraction failed for ${fileLabel}:`,
            errorMetadata,
          );
        },
      }),
    native: () =>
      resolveUploadDocumentText({
        ...owner,
        extract: () => text(isNativelyReadableText(file.mimetype)),
      }),
  };
}
