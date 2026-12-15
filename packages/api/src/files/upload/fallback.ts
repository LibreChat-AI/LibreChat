import { logger } from '@librechat/data-schemas';
import { isNativelyReadableText, documentParserMimeTypes } from 'librechat-data-provider';
import type {
  FiltersConfig,
  EndpointFileConfig,
  TDefaultLLMDeliveryPath,
} from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import {
  extractInspectableFileText,
  getFileExtractionLogDetails,
  MAX_STORED_EXTRACTED_TEXT_BYTES,
} from '~/files/extract';
import { extractFileContent } from '~/protection/adapters/submissions';
import { hasActiveFileFieldPolicy } from '~/protection/files';
import { parseDocument } from '~/files/documents/crud';
import { inspectContent } from '~/protection/runtime';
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
  readonly text?: string | null;
}

/** The built-in readers fallback text comes from. */
export interface UploadFallbackTextExtractors {
  parseDocument: (params: {
    file: Express.Multer.File;
    req?: Pick<ServerRequest, 'config'>;
  }) => Promise<ExtractedText>;
  parseTextNative: (file: Express.Multer.File) => Promise<ExtractedText>;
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
  if (documentParserMimeTypes.some((pattern) => pattern.test(route.mimeType))) {
    return UPLOAD_FALLBACK_TEXT_PLANS.documentParser;
  }
  return isNativelyReadableText(route.mimeType) ? UPLOAD_FALLBACK_TEXT_PLANS.nativeText : null;
}

const BUILTIN_EXTRACTOR_WARNING_MESSAGES = {
  empty: 'No readable text could be extracted from this file. It may be scanned or image-only.',
  parserLimit: 'File exceeds the 15MB document parser limit; no text could be extracted.',
  storageLimit: 'Extracted text exceeds the storage limit; no fallback text could be stored.',
  contentPolicy:
    'No fallback text could be stored for this file because it could not pass content policy checks.',
  failed: 'Text extraction failed for this file; no fallback text is available.',
} as const;

function formatFallbackWarning(reason: string, error?: unknown): string {
  if (reason === 'empty') {
    return BUILTIN_EXTRACTOR_WARNING_MESSAGES.empty;
  }
  if (reason === 'extracted text exceeds the storage limit') {
    return BUILTIN_EXTRACTOR_WARNING_MESSAGES.storageLimit;
  }
  if (
    reason === 'extracted text matched a content policy' ||
    (error instanceof Error && error.name === 'UninspectableFileError')
  ) {
    return BUILTIN_EXTRACTOR_WARNING_MESSAGES.contentPolicy;
  }
  const message = error instanceof Error ? error.message : '';
  if (message.includes('No text found in document')) {
    return BUILTIN_EXTRACTOR_WARNING_MESSAGES.empty;
  }
  if (message.includes('document parser limit')) {
    return BUILTIN_EXTRACTOR_WARNING_MESSAGES.parserLimit;
  }
  return BUILTIN_EXTRACTOR_WARNING_MESSAGES.failed;
}

/**
 * Text a turn without a reading tool can fall back to for this upload, when one applies.
 *
 * Reads the upload before storage can move it, with the extractor its plan names. Best effort by
 * design: an extractor failure, text a policy cannot inspect, an overrun of the storage cap, or a
 * content finding leaves the upload without fallback text rather than refusing a file whose
 * primary reader is a tool. Text that is delivered later is inspected again as model-bound
 * content.
 */
export async function resolveUploadFallbackText({
  file,
  fileId,
  req,
  filters,
  extractors = builtInExtractors,
  onWarning,
  ...route
}: Omit<UploadFallbackTextRoute, 'mimeType'> & {
  file: Express.Multer.File;
  fileId: string;
  req?: Pick<ServerRequest, 'config'>;
  filters?: FiltersConfig;
  extractors?: UploadFallbackTextExtractors;
  onWarning?: (warning: string) => void;
}): Promise<string | undefined> {
  const plan = getUploadFallbackTextPlan({ ...route, mimeType: file.mimetype });
  if (plan == null) {
    return undefined;
  }
  const skip = (reason: string, error?: unknown): undefined => {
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
    onWarning?.(formatFallbackWarning(reason, error));
    return undefined;
  };
  try {
    const result = await extractInspectableFileText({
      filters,
      extract: () =>
        plan === UPLOAD_FALLBACK_TEXT_PLANS.documentParser
          ? extractors.parseDocument({ file, req })
          : extractors.parseTextNative(file),
    });
    const text = result?.text;
    if (typeof text !== 'string' || text.trim().length === 0) {
      return skip('empty');
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_STORED_EXTRACTED_TEXT_BYTES) {
      return skip('extracted text exceeds the storage limit');
    }
    if (
      filters != null &&
      hasActiveFileFieldPolicy(filters, ['extracted_text']) &&
      inspectContent(extractFileContent({ extractedText: text }), { filters }) != null
    ) {
      return skip('extracted text matched a content policy');
    }
    return text;
  } catch (error) {
    return skip('extraction failed', error);
  }
}
