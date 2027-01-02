import { createHash } from 'node:crypto';
import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  mbToBytes,
  EModelEndpoint,
  isOpenAILikeProvider,
  pdfPageCountSchema,
} from 'librechat-data-provider';
import type { PdfPageCountConfig, PdfPageCountLimits } from 'librechat-data-provider';
import type { ProviderRoute } from './route';
import { DocumentServiceError } from './upload/errors';
import { readPdfPageCount } from './documents/reader';
import { getModelMaxTokens } from '~/utils/tokens';
import { isProviderEndpoint } from './route';

/**
 * The limits each provider documents for a file sent inline, in binary megabytes. They apply when
 * the operator set no `fileSizeLimit`.
 */

/** A 128 MB request holds 96 MB of PDF once base64-encoded.
 * @see https://platform.claude.com/docs/en/api/overview#request-size-limits */
const ANTHROPIC_PDF_LIMIT = mbToBytes(96);
/** 10 MB per image, measured on the base64 string.
 * @see https://platform.claude.com/docs/en/build-with-claude/vision */
const ANTHROPIC_IMAGE_LIMIT = mbToBytes(7.5);
/** What a custom endpoint, or Anthropic on Vertex AI, is held to without a `fileSizeLimit`. */
const ANTHROPIC_HOSTED_PDF_LIMIT = mbToBytes(32);
/** What Anthropic on Vertex AI is held to without a `fileSizeLimit`. */
const ANTHROPIC_HOSTED_IMAGE_LIMIT = mbToBytes(5);
/** @see https://developers.openai.com/api/docs/guides/file-inputs */
const OPENAI_PDF_LIMIT = mbToBytes(50);
/** What a custom OpenAI-compatible endpoint is held to without a `fileSizeLimit`. */
const OPENAI_COMPATIBLE_PDF_LIMIT = mbToBytes(10);
/** @see https://ai.google.dev/gemini-api/docs/file-input-methods */
const GEMINI_PDF_LIMIT = mbToBytes(50);
/** A 100 MB request holds 75 MB of audio, video or image once base64-encoded. */
const GEMINI_FILE_LIMIT = mbToBytes(75);
/** The most any Gemini model takes on Vertex AI; some older ones take less.
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/document-understanding */
const VERTEX_FILE_LIMIT = mbToBytes(256);

/** Zero and negative values impose no admin per-file cap; provider limits still apply. */
const positiveLimit = (limit?: number): number | undefined =>
  limit != null && limit > 0 ? limit : undefined;

export interface ValidationResult {
  isValid: boolean;
  error?: string;
}

// Copied with a document block when it is renamed, omitted from provider JSON.
export const pdfPages: unique symbol = Symbol('pdfPages');
// Copied with a document block when it is renamed, omitted from provider JSON.
export const pdfImageLimit: unique symbol = Symbol('pdfImageLimit');

/** Direct OpenAI drops rendered PDF page images past page 150 while still reading text. */
export const OPENAI_PDF_IMAGE_PAGE_LIMIT = 150;

export interface PdfImageLimitFile {
  file_id?: string;
  filename: string;
}

export interface PDFValidationResult {
  pageCount?: number;
  imagePageLimitExceeded?: boolean;
  isValid: boolean;
  error?: string;
}

export interface VideoValidationResult {
  isValid: boolean;
  error?: string;
}

export interface AudioValidationResult {
  isValid: boolean;
  error?: string;
}

export interface ImageValidationResult {
  limit?: number;
  isValid: boolean;
  error?: string;
}

export async function validatePdf(
  pdfBuffer: Buffer,
  fileSize: number,
  provider: Providers,
  configuredFileSizeLimit?: number,
  model?: string,
  parser?: PdfPageCountConfig,
  route: ProviderRoute = {},
): Promise<PDFValidationResult> {
  if (provider === Providers.ANTHROPIC) {
    return validateAnthropicPdf(pdfBuffer, fileSize, configuredFileSizeLimit, model, parser, route);
  }

  if (provider === Providers.BEDROCK) {
    return validateBedrockDocument(
      fileSize,
      'application/pdf',
      pdfBuffer,
      configuredFileSizeLimit,
      model,
    );
  }

  if (isOpenAILikeProvider(provider)) {
    return validateOpenAIPdf(
      pdfBuffer,
      fileSize,
      configuredFileSizeLimit,
      provider,
      parser,
      route.endpoint ?? provider,
    );
  }

  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    return validateGooglePdf(fileSize, provider, configuredFileSizeLimit);
  }

  return { isValid: true };
}

/** Anthropic's per-request PDF page limit: 600 pages, or 100 on models with a 200k-token context window. */
const ANTHROPIC_PDF_MAX_PAGES = 600;
const ANTHROPIC_PDF_MAX_PAGES_200K = 100;
const ANTHROPIC_CONTEXT_1M = 1_000_000;

export function getAnthropicPdfPageLimit(model?: string): number {
  const contextWindow = model ? getModelMaxTokens(model, EModelEndpoint.anthropic) : undefined;
  return contextWindow != null && contextWindow >= ANTHROPIC_CONTEXT_1M
    ? ANTHROPIC_PDF_MAX_PAGES
    : ANTHROPIC_PDF_MAX_PAGES_200K;
}

const PDF_PAGE_COUNT_CACHE_MAX = 256;
const pdfPageCountCache = new Map<string, number | null>();
const inFlightPdfPageCounts = new Map<string, Promise<number | null>>();

function cachePdfPageCount(key: string, count: number | null): void {
  pdfPageCountCache.delete(key);
  if (pdfPageCountCache.size >= PDF_PAGE_COUNT_CACHE_MAX) {
    const oldest = pdfPageCountCache.keys().next().value;
    if (oldest !== undefined) {
      pdfPageCountCache.delete(oldest);
    }
  }
  pdfPageCountCache.set(key, count);
}

/**
 * Loaded PDFs that nobody could count. A turn checks the same buffer for each of its agents, and
 * that must not take the time of a failed count again. The next turn loads the file anew.
 */
const uncountedPdfs = new WeakMap<Buffer, DocumentServiceError>();

/**
 * Counts a PDF's pages by parsing it, so pages superseded by incremental
 * updates are not counted twice. History attachments are re-validated on every
 * turn, so counts are cached (LRU, keyed by content digest), concurrent
 * requests for the same content share one parse, and parsing runs under the
 * shared encode limiter.
 * @returns The page count, or `null` if the PDF cannot be parsed.
 * @throws {DocumentServiceError} when nobody could look at it, so nothing is known about the PDF.
 */
export async function readPdfPages(
  pdfBuffer: Buffer,
  parser?: PdfPageCountConfig,
): Promise<number | null> {
  const limits = pdfPageCountSchema.parse(parser ?? {});
  const digest = createHash('sha256').update(pdfBuffer).digest('hex');
  const key = `${limits.timeoutMs}:${limits.maxMemoryMiB}:${digest}`;
  if (pdfPageCountCache.has(key)) {
    const cached = pdfPageCountCache.get(key) ?? null;
    pdfPageCountCache.delete(key);
    pdfPageCountCache.set(key, cached);
    return cached;
  }

  const failure = uncountedPdfs.get(pdfBuffer);
  if (failure) {
    throw failure;
  }

  let pending = inFlightPdfPageCounts.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const count = await parsePdfPageCount(pdfBuffer, limits);
        cachePdfPageCount(key, count);
        return count;
      } finally {
        inFlightPdfPageCounts.delete(key);
      }
    })();
    inFlightPdfPageCounts.set(key, pending);
  }

  try {
    return await pending;
  } catch (error) {
    if (error instanceof DocumentServiceError) {
      uncountedPdfs.set(pdfBuffer, error);
    }
    throw error;
  }
}

/** Like `readPdfPages`, for a caller that goes on without the count: `null` whenever it is unknown. */
export async function countPdfPages(
  pdfBuffer: Buffer,
  parser?: PdfPageCountConfig,
): Promise<number | null> {
  try {
    return await readPdfPages(pdfBuffer, parser);
  } catch (error) {
    if (error instanceof DocumentServiceError) {
      logger.warn('Nobody could count the PDF pages, leaving the page limit to the provider');
      return null;
    }
    throw error;
  }
}

async function parsePdfPageCount(
  pdfBuffer: Buffer,
  limits: PdfPageCountLimits,
): Promise<number | null> {
  const count = await readPdfPageCount(pdfBuffer, limits);
  if (count === null) {
    logger.warn('Could not count PDF pages, leaving the page limit to the provider');
  }
  return count;
}

/**
 * Validates if a PDF meets Anthropic's requirements
 * @param pdfBuffer - The PDF file as a buffer
 * @param fileSize - The file size in bytes
 * @param configuredFileSizeLimit - Optional configured file size limit from fileConfig (in bytes)
 * @param model - Optional model name, used to pick the page limit
 * @returns Promise that resolves to validation result
 */
async function validateAnthropicPdf(
  pdfBuffer: Buffer,
  fileSize: number,
  configuredFileSizeLimit?: number,
  model?: string,
  parser?: PdfPageCountConfig,
  route: ProviderRoute = {},
): Promise<PDFValidationResult> {
  try {
    const providerLimit =
      !route.vertex && isProviderEndpoint(route.endpoint ?? Providers.ANTHROPIC)
        ? ANTHROPIC_PDF_LIMIT
        : ANTHROPIC_HOSTED_PDF_LIMIT;
    const effectiveLimit = positiveLimit(configuredFileSizeLimit) ?? providerLimit;

    if (fileSize > effectiveLimit) {
      const limitMB = Math.round(effectiveLimit / (1024 * 1024));
      return {
        isValid: false,
        error: `PDF file size (${Math.round(fileSize / (1024 * 1024))}MB) exceeds the ${limitMB}MB limit`,
      };
    }

    if (!pdfBuffer || pdfBuffer.length < 5) {
      return {
        isValid: false,
        error: 'Invalid PDF file: too small or corrupted',
      };
    }

    const pdfHeader = pdfBuffer.subarray(0, 5).toString();
    if (!pdfHeader.startsWith('%PDF-')) {
      return {
        isValid: false,
        error: 'Invalid PDF file: missing PDF header',
      };
    }

    if (
      pdfBuffer.includes('/Encrypt ') ||
      pdfBuffer.includes('/U (') ||
      pdfBuffer.includes('/O (')
    ) {
      return {
        isValid: false,
        error: 'PDF is password-protected or encrypted. Anthropic requires unencrypted PDFs.',
      };
    }

    const pageLimit = getAnthropicPdfPageLimit(model);
    const pageCount = await countPdfPages(pdfBuffer, parser);
    if (pageCount != null && pageCount > pageLimit) {
      return {
        isValid: false,
        error: `PDF has ${pageCount} pages, exceeding Anthropic's ${pageLimit}-page limit`,
      };
    }

    return pageCount ? { isValid: true, pageCount } : { isValid: true };
  } catch (error) {
    console.error('PDF validation error:', error);
    return {
      isValid: false,
      error: 'Failed to validate PDF file',
    };
  }
}

/**
 * Matches Bedrock Claude 4+ model identifiers in every form they occur:
 * prefixed (`anthropic.claude-*`, `us.anthropic.claude-*`,
 * `global.anthropic.claude-*`), bare (`claude-*`, used when the LibreChat model
 * ID maps to an application inference profile), and either segment order
 * (`claude-opus-5`, `claude-4-6-opus`).
 *
 * Two forms were previously dropped, each defaulting the model back to the
 * 4.5 MB limit: requiring a `-` after the major version excluded undated IDs
 * like `claude-opus-5`, and requiring a literal `anthropic.` excluded bare
 * inference-profile IDs. Fable/Mythos are Claude 4+ generation and take the
 * same PDF exemption.
 *
 * Mirrors `BEDROCK_CLAUDE_4PLUS_THINKING` in `librechat-data-provider`, which
 * matches on the family token for the same reason. Only reached for the Bedrock
 * provider, so the loose prefix cannot leak into other endpoints.
 */
const CLAUDE_FAMILY = 'sonnet|opus|haiku|fable|mythos';
const BEDROCK_CLAUDE_4_PLUS_RE = new RegExp(
  `(?:^|\\.)(?:anthropic\\.)?claude-(?:(?:${CLAUDE_FAMILY})-[4-9]\\d*|[4-9]\\d*(?:[-.]\\d+)?-(?:${CLAUDE_FAMILY}))(?:[-.]|$)`,
);
const isBedrockClaude4Plus = (model?: string): boolean =>
  model != null && BEDROCK_CLAUDE_4_PLUS_RE.test(model);

/**
 * Matches Bedrock Nova model identifiers, including cross-region inference profile IDs.
 * e.g. "amazon.nova-pro-v1:0" or "us.amazon.nova-pro-v1:0"
 */
const isBedrockNova = (model?: string): boolean =>
  model != null && /(?:^|\.)amazon\.nova-/.test(model);

const pdfMimeType = 'application/pdf';
const docxMimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * Returns true when the given model + MIME type combination is exempt from
 * Bedrock's default 4.5 MB per-document limit.
 *
 * Per AWS docs (https://docs.aws.amazon.com/bedrock/latest/userguide/inference-api-restrictions.html):
 * - Claude 4+: PDFs are exempt from the 4.5 MB limit
 * - Nova: PDFs and DOCX are exempt from the 4.5 MB limit
 */
const isExemptFromBedrockDocLimit = (model?: string, mimeType?: string): boolean => {
  if (mimeType === pdfMimeType) {
    return isBedrockClaude4Plus(model) || isBedrockNova(model);
  }
  if (mimeType === docxMimeType) {
    return isBedrockNova(model);
  }
  return false;
};

/**
 * The size limit for one Bedrock document of this type on this model: the operator's limit when
 * one is set, otherwise Bedrock's own. Known before anything is read, so it also bounds the read.
 */
export function getBedrockDocumentLimit(
  mimeType: string,
  configuredFileSizeLimit?: number,
  model?: string,
): number {
  /** Default 4.5 MB; exempt models (Claude 4+ PDF, Nova PDF/DOCX) take the 32 MB request bound */
  const providerLimit = isExemptFromBedrockDocLimit(model, mimeType)
    ? mbToBytes(32)
    : mbToBytes(4.5);
  return positiveLimit(configuredFileSizeLimit) ?? providerLimit;
}

/**
 * Validates a document against Bedrock size limits. The default limit is 4.5 MB,
 * but Claude 4+ (PDF) and Nova (PDF/DOCX) models are exempt per AWS docs.
 * When exempt, falls back to a 32 MB request-level limit as a reasonable upper bound.
 * @param fileSize - The file size in bytes
 * @param mimeType - The MIME type of the document
 * @param fileBuffer - The file buffer (used for PDF header validation)
 * @param configuredFileSizeLimit - Optional configured file size limit from fileConfig (in bytes)
 * @param model - Optional Bedrock model identifier for model-specific limit exceptions
 * @returns Promise that resolves to validation result
 */
export async function validateBedrockDocument(
  fileSize: number,
  mimeType: string,
  fileBuffer?: Buffer,
  configuredFileSizeLimit?: number,
  model?: string,
): Promise<ValidationResult> {
  try {
    const effectiveLimit = getBedrockDocumentLimit(mimeType, configuredFileSizeLimit, model);

    if (fileSize > effectiveLimit) {
      const limitMB = (effectiveLimit / (1024 * 1024)).toFixed(1);
      return {
        isValid: false,
        error: `File size (${(fileSize / (1024 * 1024)).toFixed(1)}MB) exceeds the ${limitMB}MB limit for Bedrock`,
      };
    }

    if (mimeType === pdfMimeType && fileBuffer) {
      if (fileBuffer.length < 5) {
        return {
          isValid: false,
          error: 'Invalid PDF file: too small or corrupted',
        };
      }

      const pdfHeader = fileBuffer.subarray(0, 5).toString();
      if (!pdfHeader.startsWith('%PDF-')) {
        return {
          isValid: false,
          error: 'Invalid PDF file: missing PDF header',
        };
      }
    }

    return { isValid: true };
  } catch (error) {
    console.error('Bedrock document validation error:', error);
    return {
      isValid: false,
      error: 'Failed to validate document file',
    };
  }
}

/** Direct OpenAI API only: excludes Azure OpenAI, other OpenAI-like providers, and custom gateways. */
const isDirectOpenAI = (provider: Providers, endpoint?: string): boolean =>
  provider === Providers.OPENAI && (endpoint ?? provider) === EModelEndpoint.openAI;

async function validateOpenAIPdf(
  pdfBuffer: Buffer,
  fileSize: number,
  configuredFileSizeLimit: number | undefined,
  provider: Providers,
  parser: PdfPageCountConfig | undefined,
  endpoint: string,
): Promise<PDFValidationResult> {
  const providerLimit = isProviderEndpoint(endpoint)
    ? OPENAI_PDF_LIMIT
    : OPENAI_COMPATIBLE_PDF_LIMIT;
  const effectiveLimit = positiveLimit(configuredFileSizeLimit) ?? providerLimit;

  if (fileSize > effectiveLimit) {
    const limitMB = Math.round(effectiveLimit / (1024 * 1024));
    return {
      isValid: false,
      error: `PDF file size (${Math.round(fileSize / (1024 * 1024))}MB) exceeds the ${limitMB}MB limit`,
    };
  }

  if (
    !isDirectOpenAI(provider, endpoint) ||
    !pdfBuffer ||
    pdfBuffer.length < 5 ||
    !pdfBuffer.subarray(0, 5).toString().startsWith('%PDF-')
  ) {
    return { isValid: true };
  }

  let pageCount: number | null;
  try {
    pageCount = await countPdfPages(pdfBuffer, parser);
  } catch {
    return { isValid: true };
  }

  return pageCount != null && pageCount > OPENAI_PDF_IMAGE_PAGE_LIMIT
    ? { isValid: true, imagePageLimitExceeded: true }
    : { isValid: true };
}

/**
 * Validates if a PDF meets Google's requirements
 * @param fileSize - The file size in bytes
 * @param configuredFileSizeLimit - Optional configured file size limit from fileConfig (in bytes)
 * @returns Promise that resolves to validation result
 */
async function validateGooglePdf(
  fileSize: number,
  provider: Providers,
  configuredFileSizeLimit?: number,
): Promise<PDFValidationResult> {
  const providerLimit = provider === Providers.VERTEXAI ? VERTEX_FILE_LIMIT : GEMINI_PDF_LIMIT;
  const effectiveLimit = positiveLimit(configuredFileSizeLimit) ?? providerLimit;

  if (fileSize > effectiveLimit) {
    const limitMB = Math.round(effectiveLimit / (1024 * 1024));
    return {
      isValid: false,
      error: `PDF file size (${Math.round(fileSize / (1024 * 1024))}MB) exceeds the ${limitMB}MB limit`,
    };
  }

  return { isValid: true };
}

/**
 * Validates video files for different providers
 * @param videoBuffer - The video file as a buffer
 * @param fileSize - The file size in bytes
 * @param provider - The provider to validate for
 * @param configuredFileSizeLimit - Optional configured file size limit from fileConfig (in bytes)
 * @returns Promise that resolves to validation result
 */
export async function validateVideo(
  videoBuffer: Buffer,
  fileSize: number,
  provider: Providers,
  configuredFileSizeLimit?: number,
): Promise<VideoValidationResult> {
  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    const providerLimit = provider === Providers.VERTEXAI ? VERTEX_FILE_LIMIT : GEMINI_FILE_LIMIT;
    const effectiveLimit = positiveLimit(configuredFileSizeLimit) ?? providerLimit;

    if (fileSize > effectiveLimit) {
      const limitMB = Math.round(effectiveLimit / (1024 * 1024));
      return {
        isValid: false,
        error: `Video file size (${Math.round(fileSize / (1024 * 1024))}MB) exceeds the ${limitMB}MB limit`,
      };
    }
  }

  if (!videoBuffer || videoBuffer.length < 10) {
    return {
      isValid: false,
      error: 'Invalid video file: too small or corrupted',
    };
  }

  return { isValid: true };
}

/**
 * Validates audio files for different providers
 * @param audioBuffer - The audio file as a buffer
 * @param fileSize - The file size in bytes
 * @param provider - The provider to validate for
 * @param configuredFileSizeLimit - Optional configured file size limit from fileConfig (in bytes)
 * @returns Promise that resolves to validation result
 */
export async function validateAudio(
  audioBuffer: Buffer,
  fileSize: number,
  provider: Providers,
  configuredFileSizeLimit?: number,
): Promise<AudioValidationResult> {
  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    const providerLimit = provider === Providers.VERTEXAI ? VERTEX_FILE_LIMIT : GEMINI_FILE_LIMIT;
    const effectiveLimit = positiveLimit(configuredFileSizeLimit) ?? providerLimit;

    if (fileSize > effectiveLimit) {
      const limitMB = Math.round(effectiveLimit / (1024 * 1024));
      return {
        isValid: false,
        error: `Audio file size (${Math.round(fileSize / (1024 * 1024))}MB) exceeds the ${limitMB}MB limit`,
      };
    }
  }

  if (!audioBuffer || audioBuffer.length < 10) {
    return {
      isValid: false,
      error: 'Invalid audio file: too small or corrupted',
    };
  }

  return { isValid: true };
}

/**
 * The per-image byte limit for one provider route, or `undefined` when neither the admin nor the
 * provider sets one. Named custom gateways carry no built-in image limit.
 */
export function getImageSizeLimit(
  provider: Providers | string,
  configuredFileSizeLimit?: number,
  route: ProviderRoute = {},
): number | undefined {
  const configured = positiveLimit(configuredFileSizeLimit);
  if (configured != null) {
    return configured;
  }
  if (!isProviderEndpoint(route.endpoint ?? provider)) {
    return undefined;
  }
  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    return provider === Providers.VERTEXAI ? VERTEX_FILE_LIMIT : GEMINI_FILE_LIMIT;
  }
  if (provider === Providers.ANTHROPIC) {
    return route.vertex ? ANTHROPIC_HOSTED_IMAGE_LIMIT : ANTHROPIC_IMAGE_LIMIT;
  }
  return undefined;
}

/**
 * Validates image files for different providers
 * @param imageBuffer - The image file as a buffer
 * @param fileSize - The file size in bytes
 * @param provider - The provider to validate for
 * @param configuredFileSizeLimit - Optional configured file size limit from fileConfig (in bytes)
 * @returns Promise that resolves to validation result
 */
export async function validateImage(
  imageBuffer: Buffer,
  fileSize: number,
  provider: Providers | string,
  configuredFileSizeLimit?: number,
  route: ProviderRoute = {},
): Promise<ImageValidationResult> {
  const limit = getImageSizeLimit(provider, configuredFileSizeLimit, route);

  if (limit != null && fileSize > limit) {
    const limitMB = Number((limit / (1024 * 1024)).toFixed(1));
    return {
      isValid: false,
      limit,
      error: `Image file size (${(fileSize / (1024 * 1024)).toFixed(1)}MB) exceeds the ${limitMB}MB limit`,
    };
  }

  if (!imageBuffer || imageBuffer.length < 10) {
    return {
      isValid: false,
      error: 'Invalid image file: too small or corrupted',
    };
  }

  return { isValid: true };
}
