import { logger } from '@librechat/data-schemas';
import { isNativelyReadableText, documentParserMimeTypes } from 'librechat-data-provider';
import type {
  PdfGaps,
  FiltersConfig,
  EndpointFileConfig,
  TDefaultLLMDeliveryPath,
} from 'librechat-data-provider';
import type { DecodeTextOptions } from '~/files/decode';
import type { TurnCaller } from '~/agents/scope';
import {
  hasUsableExtractedText,
  extractInspectableFileText,
  getFileExtractionLogDetails,
  MAX_STORED_EXTRACTED_TEXT_BYTES,
} from '~/files/extract';
import { hasActiveFileFieldPolicy, UninspectableFileError } from '~/protection/files';
import { DocumentServiceError, EmptyExtractedTextError } from './errors';
import { extractFileContent } from '~/protection/adapters/submissions';
import { SpreadsheetLimitError } from '~/files/documents/workbook';
import { inspectLargeContent } from '~/protection/runtime';
import { parseDocument } from '~/files/documents/reader';
import { parseTextNative } from '~/files/text';

export const UPLOAD_FALLBACK_TEXT_PLANS = {
  documentParser: 'document_parser',
  nativeText: 'native_text',
} as const;

export type UploadFallbackTextPlan =
  (typeof UPLOAD_FALLBACK_TEXT_PLANS)[keyof typeof UPLOAD_FALLBACK_TEXT_PLANS];

export interface UploadFallbackTextRoute {
  /** The route the upload resolved to. */
  deliveryPath: TDefaultLLMDeliveryPath;
  /** Whether the user chose the destination, by tool resource or the legacy chooser. */
  destinationChosen: boolean;
  /** Whether the upload attaches to a message; an agent's own tool files never reach a prompt. */
  isMessageAttachment: boolean;
  mimeType: string;
  /** The upload endpoint's file config, which opts in through `textFallbackWithoutTools`. */
  endpointConfig?: Pick<EndpointFileConfig, 'textFallbackWithoutTools'>;
}

interface ExtractedText {
  readonly pdfGaps?: PdfGaps;
  readonly text?: string | null;
}

/** The built-in readers fallback text comes from. */
export interface UploadFallbackTextExtractors {
  parseDocument: (params: {
    file: Express.Multer.File;
    req?: Pick<TurnCaller, 'config'>;
    signal?: AbortSignal;
  }) => Promise<ExtractedText>;
  parseTextNative: (
    file: Express.Multer.File,
    options?: DecodeTextOptions,
  ) => Promise<ExtractedText>;
}

const builtInExtractors: UploadFallbackTextExtractors = { parseDocument, parseTextNative };

/**
 * Which built-in extractor stores text for an upload left to tools, or `null` when none runs.
 *
 * Where the endpoint enables `textFallbackWithoutTools`, a turn that runs no tool able to read a
 * `none`-routed file delivers this text instead (`resolveTurnLLMDeliveryPath`). Only an inferred
 * route on a message attachment qualifies: a turn never re-resolves a destination the user chose,
 * and files kept on an agent's tool resources never reach a prompt. A file filed
 * under a tool that reads it still gets text, because a later turn may run without that tool: a
 * handoff agent, or the same agent after its tools or grants change. Only built-in extractors
 * run, so a file meant for a tool never costs a RAG or OCR call.
 */
export function getUploadFallbackTextPlan(
  route: UploadFallbackTextRoute,
): UploadFallbackTextPlan | null {
  if (
    route.endpointConfig?.textFallbackWithoutTools !== true ||
    route.deliveryPath !== 'none' ||
    route.destinationChosen ||
    !route.isMessageAttachment
  ) {
    return null;
  }
  const normalizedMime = route.mimeType.split(';', 1)[0].trim().toLowerCase();
  if (documentParserMimeTypes.some((pattern) => pattern.test(normalizedMime))) {
    return UPLOAD_FALLBACK_TEXT_PLANS.documentParser;
  }
  return isNativelyReadableText(route.mimeType) ? UPLOAD_FALLBACK_TEXT_PLANS.nativeText : null;
}

export const UPLOAD_FALLBACK_WARNINGS = {
  empty: 'com_ui_files_extraction_empty',
  parserLimit: 'com_ui_files_extraction_parser_limit',
  storageLimit: 'com_ui_files_extraction_storage_limit',
  contentPolicy: 'com_ui_files_extraction_policy',
  unavailable: 'com_ui_files_extraction_unavailable',
  failed: 'com_ui_files_extraction_failed',
} as const;

export type UploadFallbackWarning =
  (typeof UPLOAD_FALLBACK_WARNINGS)[keyof typeof UPLOAD_FALLBACK_WARNINGS];

function resolveFallbackWarning(reason: string, error?: unknown): UploadFallbackWarning {
  if (reason === 'empty' || error instanceof EmptyExtractedTextError) {
    return UPLOAD_FALLBACK_WARNINGS.empty;
  }
  if (reason === 'extracted text exceeds the storage limit') {
    return UPLOAD_FALLBACK_WARNINGS.storageLimit;
  }
  if (
    reason === 'extracted text matched a content policy' ||
    error instanceof UninspectableFileError
  ) {
    return UPLOAD_FALLBACK_WARNINGS.contentPolicy;
  }
  if (error instanceof DocumentServiceError) {
    return UPLOAD_FALLBACK_WARNINGS.unavailable;
  }
  if (error instanceof SpreadsheetLimitError) {
    return UPLOAD_FALLBACK_WARNINGS.parserLimit;
  }
  const message = error instanceof Error ? error.message : '';
  if (message.includes('No text found in document')) {
    return UPLOAD_FALLBACK_WARNINGS.empty;
  }
  if (message.includes('document parser limit')) {
    return UPLOAD_FALLBACK_WARNINGS.parserLimit;
  }
  return UPLOAD_FALLBACK_WARNINGS.failed;
}

export interface UploadFallbackResult {
  pdfGaps?: PdfGaps;
  text?: string;
  warning?: UploadFallbackWarning;
}

export type ResolveUploadFallbackParams = Omit<UploadFallbackTextRoute, 'mimeType'> & {
  file: Express.Multer.File;
  fileId: string;
  req?: Pick<TurnCaller, 'config'>;
  filters?: FiltersConfig;
  extractors?: UploadFallbackTextExtractors;
  /** Rejects with its reason when the upload is cancelled, instead of leaving the text out. */
  signal?: AbortSignal;
};

/**
 * Text a turn without a reading tool can fall back to for this upload, plus a safe warning key
 * when fallback extraction applies but produces no usable text.
 *
 * Reads the upload before storage can move it, with the extractor its plan names. Best effort by
 * design: an extractor failure, text a policy cannot inspect, an overrun of the storage cap, or a
 * content finding leaves the upload without fallback text rather than refusing a file whose
 * primary reader is a tool. Text that is delivered later is inspected again as model-bound
 * content.
 */
export async function resolveUploadFallback({
  file,
  fileId,
  req,
  filters,
  extractors = builtInExtractors,
  signal,
  ...route
}: ResolveUploadFallbackParams): Promise<UploadFallbackResult> {
  const plan = getUploadFallbackTextPlan({ ...route, mimeType: file.mimetype });
  if (plan == null) {
    return {};
  }
  const skip = (reason: string, error?: unknown): UploadFallbackResult => {
    const { fileLabel, errorMetadata } = getFileExtractionLogDetails({
      filters,
      filename: file.originalname,
      fileId,
      error,
    });
    logger.warn(
      `[resolveUploadFallbackText] No fallback text for ${fileLabel}: ${reason}`,
      errorMetadata,
    );
    return { warning: resolveFallbackWarning(reason, error) };
  };
  try {
    const decodeOptions: DecodeTextOptions = {
      allowWindows1252: req?.config?.fileConfig?.text?.allowWindows1252Fallback ?? true,
    };
    const result = await extractInspectableFileText({
      filters,
      extract: () =>
        plan === UPLOAD_FALLBACK_TEXT_PLANS.documentParser
          ? extractors.parseDocument({ file, req, signal })
          : extractors.parseTextNative(file, decodeOptions),
    });
    const text = result?.text;
    if (!hasUsableExtractedText(text)) {
      return skip('empty');
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_STORED_EXTRACTED_TEXT_BYTES) {
      return skip('extracted text exceeds the storage limit');
    }
    if (
      filters != null &&
      hasActiveFileFieldPolicy(filters, ['extracted_text']) &&
      (await inspectLargeContent(
        extractFileContent({ extractedText: text }),
        { filters },
        signal,
      )) != null
    ) {
      return skip('extracted text matched a content policy');
    }
    return { text, ...(result?.pdfGaps && { pdfGaps: result.pdfGaps }) };
  } catch (error) {
    signal?.throwIfAborted();
    return skip('extraction failed', error);
  }
}

/**
 * Convenience wrapper returning only the extracted fallback text, optionally forwarding any
 * fallback extraction warning through `onWarning`.
 */
export async function resolveUploadFallbackText({
  onWarning,
  ...params
}: ResolveUploadFallbackParams & {
  onWarning?: (warning: UploadFallbackWarning) => void;
}): Promise<string | undefined> {
  const { text, warning } = await resolveUploadFallback(params);
  if (warning) {
    onWarning?.(warning);
  }
  return text;
}
