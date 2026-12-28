import { megabyte, isNativelyReadableText, documentParserMimeTypes } from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';
import {
  getBlockedUninspectableFileField,
  hasActiveFilePolicy,
  UninspectableFileError,
} from '../protection/files';
import { EmptyExtractedTextError, SpreadsheetBusyError } from './upload/errors';
import { SpreadsheetLimitError } from './documents/workbook';
import { getSafeErrorMetadata } from '../utils/errors';

/**
 * The most extracted text a file document can hold. MongoDB refuses a document past 16 MiB and
 * the text shares it with the file's other fields, so this bounds storage rather than policy:
 * what reaches a model is governed by `fileContextCharLimit` and `fileTokenLimit`.
 */
export const MAX_STORED_EXTRACTED_TEXT_BYTES: number = 15 * megabyte;

interface ExtractedFileText {
  readonly text?: string | null;
}

/** True when extracted text is a string containing at least one non-whitespace character. */
export function hasUsableExtractedText(text: unknown): text is string {
  return typeof text === 'string' && /\S/.test(text);
}

/** Rejects empty or whitespace-only text before persisting a primary text-delivery file. */
export function assertUsableExtractedText(text: unknown): asserts text is string {
  if (!hasUsableExtractedText(text)) {
    throw new EmptyExtractedTextError();
  }
}

/** Keeps submitted filenames and provider/parser details out of protected extraction logs. */
export function getFileExtractionLogDetails(input: {
  readonly filters?: FiltersConfig;
  readonly filename: string;
  readonly fileId: string;
  readonly error: unknown;
}): {
  readonly contentProtected: boolean;
  readonly fileLabel: string;
  readonly errorMetadata: unknown;
} {
  const contentProtected = hasActiveFilePolicy(input.filters);
  if (!contentProtected) {
    return {
      contentProtected,
      fileLabel: `"${input.filename}"`,
      errorMetadata: input.error,
    };
  }
  return {
    contentProtected,
    fileLabel: `file_id=${input.fileId}`,
    errorMetadata: getSafeErrorMetadata(input.error),
  };
}

/** Requires a produced value when strict extracted-text coverage is configured. */
export function assertExtractedTextInspectable(input: {
  readonly filters?: FiltersConfig;
  readonly text?: string | null;
}): void {
  const blockedField = getBlockedUninspectableFileField(input.filters, ['extracted_text']);
  if (blockedField != null && !hasUsableExtractedText(input.text)) {
    throw new UninspectableFileError(blockedField);
  }
}

/** Converts extraction failures and empty results into the stable fail-close policy error. */
export async function extractInspectableFileText<T extends ExtractedFileText>(input: {
  readonly filters?: FiltersConfig;
  readonly extract: () => Promise<T | null | undefined>;
}): Promise<T | null | undefined> {
  const blockedField = getBlockedUninspectableFileField(input.filters, ['extracted_text']);
  try {
    const result = await input.extract();
    if (blockedField != null && !hasUsableExtractedText(result?.text)) {
      throw new UninspectableFileError(blockedField);
    }
    return result;
  } catch (error) {
    if (
      blockedField == null ||
      error instanceof UninspectableFileError ||
      error instanceof SpreadsheetBusyError ||
      error instanceof SpreadsheetLimitError
    ) {
      throw error;
    }
    throw new UninspectableFileError(blockedField);
  }
}

/**
 * Extracts text for a primary context upload, routing non-native configured-RAG documents to the
 * built-in document parser on failure or empty output while keeping natively readable text files
 * on the native fallback path and refusing binary native decoding.
 */
export async function extractContextText({
  mimeType,
  filename,
  fileLabel,
  shouldUseConfiguredText,
  filters,
  parseText,
  resolveDocumentText,
  extractInspectable = extractInspectableFileText,
  log,
  details,
}: {
  readonly mimeType: string;
  readonly filename: string;
  readonly fileLabel: string;
  readonly shouldUseConfiguredText: boolean;
  readonly filters?: FiltersConfig;
  readonly parseText: (allowNativeFallback: boolean) => Promise<{ text: string }>;
  readonly resolveDocumentText: () => Promise<{ text: string } | null | undefined>;
  readonly extractInspectable?: typeof extractInspectableFileText;
  readonly log: { warn: (message: string, metadata?: unknown) => void };
  readonly details: (error: unknown) => { errorMetadata: unknown };
}): Promise<{ text: string }> {
  const nativeReadable = isNativelyReadableText(mimeType);
  if (shouldUseConfiguredText && !nativeReadable) {
    try {
      const configuredText = await parseText(false);
      assertUsableExtractedText(configuredText?.text);
      return configuredText;
    } catch (err) {
      const normalizedMime = mimeType.split(';', 1)[0].trim().toLowerCase();
      const canUseDocumentParser = documentParserMimeTypes.some((pattern) =>
        pattern.test(normalizedMime),
      );
      if (!canUseDocumentParser) {
        const blockedField = getBlockedUninspectableFileField(filters, ['extracted_text']);
        if (blockedField != null) {
          throw new UninspectableFileError(blockedField);
        }
        throw err;
      }
      const { errorMetadata } = details(err);
      log.warn(
        `[processAgentFileUpload] Configured RAG text extraction unavailable for ${fileLabel}, using built-in document parser:`,
        errorMetadata,
      );
      const documentText = await extractInspectable({
        filters,
        extract: resolveDocumentText,
      });
      if (!documentText) {
        throw new Error(
          `Unable to extract text from "${filename}". RAG text extraction was unavailable and the built-in parser produced no result.`,
        );
      }
      assertUsableExtractedText(documentText.text);
      return documentText;
    }
  }

  const result = await extractInspectable({
    filters,
    extract: () => parseText(nativeReadable),
  });
  assertUsableExtractedText(result?.text);
  return result as { text: string };
}
