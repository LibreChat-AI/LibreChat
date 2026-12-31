import { megabyte, isNativelyReadableText, documentParserMimeTypes } from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';
import type { DocumentText } from './documents/pages';
import {
  getBlockedUninspectableFileField,
  hasActiveFileFieldPolicy,
  hasActiveFilePolicy,
  UninspectableFileError,
} from '../protection/files';
import {
  DocumentServiceError,
  EmptyExtractedTextError,
  SpreadsheetBusyError,
  UploadRefusalError,
} from './upload/errors';
import { contentFilterBlockResponse } from '../middleware/contentFilter';
import { extractFileContent } from '../protection/adapters/submissions';
import { SpreadsheetLimitError } from './documents/workbook';
import { inspectLargeContent } from '../protection/runtime';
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
      error instanceof DocumentServiceError ||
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
  readonly resolveDocumentText: () => Promise<DocumentText | null | undefined>;
  readonly extractInspectable?: typeof extractInspectableFileText;
  readonly log: { warn: (message: string, metadata?: unknown) => void };
  readonly details: (error: unknown) => { errorMetadata: unknown };
}): Promise<DocumentText> {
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

export interface ExtractedTextBlockResponder {
  readonly status: (code: number) => { json: (body: unknown) => unknown };
}

export interface ExtractedTextSseStream {
  readonly sendError: (payload: Record<string, unknown>) => void;
}

/**
 * Validates extracted text or transcript content, runs active file content-filter policies, and
 * persists the file only after every check succeeds.
 */
export async function persistExtractedTextFile<TResult>({
  text,
  isTranscript = false,
  filename,
  filters,
  maxTextBytes = MAX_STORED_EXTRACTED_TEXT_BYTES,
  tempFileId = null,
  toolResource,
  res,
  sseStream,
  assertInspectable = assertExtractedTextInspectable,
  hasActiveFieldPolicy = hasActiveFileFieldPolicy,
  extractContent = extractFileContent,
  inspectContent = inspectLargeContent,
  getSignal,
  formatBlockResponse = contentFilterBlockResponse,
  store,
  sendSuccess,
}: {
  readonly text: string;
  readonly isTranscript?: boolean;
  readonly filename: string;
  readonly filters?: FiltersConfig;
  readonly maxTextBytes?: number;
  readonly tempFileId?: string | null;
  readonly toolResource?: string;
  readonly res: ExtractedTextBlockResponder;
  readonly sseStream?: ExtractedTextSseStream | null;
  readonly assertInspectable?: typeof assertExtractedTextInspectable;
  readonly hasActiveFieldPolicy?: typeof hasActiveFileFieldPolicy;
  readonly extractContent?: typeof extractFileContent;
  readonly inspectContent?: typeof inspectLargeContent;
  readonly getSignal?: () => AbortSignal | undefined;
  readonly formatBlockResponse?: typeof contentFilterBlockResponse;
  readonly store: (validatedText: string) => Promise<TResult>;
  readonly sendSuccess: (result: TResult) => void;
}): Promise<void> {
  if (!isTranscript) {
    assertInspectable({
      filters,
      text,
    });
  }
  assertUsableExtractedText(text);
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (textBytes > maxTextBytes) {
    const limitMB = Number((maxTextBytes / megabyte).toFixed(2));
    throw new UploadRefusalError(
      `Extracted text from "${filename}" exceeds the ${limitMB}MB storage limit (${Math.round(textBytes / megabyte)}MB). Try a shorter document.`,
      413,
      {
        redactedMessage: `Extracted text exceeds the ${limitMB}MB storage limit. Try a shorter document.`,
      },
    );
  }
  if (hasActiveFieldPolicy(filters, [isTranscript ? 'transcript' : 'extracted_text'])) {
    const content = isTranscript ? { transcript: text } : { extractedText: text };
    const finding = await inspectContent(extractContent(content), { filters }, getSignal?.());
    if (finding != null) {
      const blockResponse = formatBlockResponse(finding);
      if (sseStream) {
        sseStream.sendError({
          ...blockResponse,
          code: 400,
          temp_file_id: tempFileId,
          tool_resource: toolResource,
          display_to_user: true,
        });
      } else {
        res.status(400).json(blockResponse);
      }
      return;
    }
  }
  const result = await store(text);
  sendSuccess(result);
}
