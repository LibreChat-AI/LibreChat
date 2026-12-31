import { OCRStrategy } from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';
import { EmptyExtractedTextError } from './upload/errors';
import { hasUsableExtractedText } from './extract';
import { abortOnClose } from '../utils/streams';

export function loadOCRConfig(config?: TCustomConfig['ocr']): TCustomConfig['ocr'] | undefined {
  if (!config) return;
  const baseURL = config?.baseURL ?? '';
  const apiKey = config?.apiKey ?? '';
  const mistralModel = config?.mistralModel ?? '';
  return {
    apiKey,
    baseURL,
    mistralModel,
    strategy: config?.strategy ?? OCRStrategy.MISTRAL_OCR,
    allowedAddresses: config?.allowedAddresses,
  };
}

export async function extractDocumentText<T extends { text?: string | null }>({
  response,
  configured,
  strategy,
  upload,
  log,
  details,
}: {
  response: Parameters<typeof abortOnClose>[0];
  configured: boolean;
  strategy?: OCRStrategy;
  upload: (strategy: OCRStrategy, signal?: AbortSignal) => Promise<T>;
  log: { error: (message: string, metadata: unknown) => void };
  details: (error: unknown) => { fileLabel: string; errorMetadata: unknown };
}): Promise<T> {
  const signal =
    configured || typeof response?.once === 'function' ? abortOnClose(response) : undefined;
  let configuredEmptyError: EmptyExtractedTextError | undefined;
  if (configured && signal) {
    signal.throwIfAborted();
    try {
      const result = await upload(strategy ?? OCRStrategy.DOCUMENT_PARSER, signal);
      signal.throwIfAborted();
      if (hasUsableExtractedText(result?.text)) {
        return result;
      }
      configuredEmptyError = new EmptyExtractedTextError('OCR service returned no readable text');
      throw configuredEmptyError;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof EmptyExtractedTextError) {
        configuredEmptyError = error;
      }
      const { fileLabel, errorMetadata } = details(error);
      log.error(
        `[processAgentFileUpload] Configured OCR failed for ${fileLabel}, falling back to document_parser:`,
        errorMetadata,
      );
    }
  }
  try {
    signal?.throwIfAborted();
    const result = await upload(OCRStrategy.DOCUMENT_PARSER, signal);
    signal?.throwIfAborted();
    if (!hasUsableExtractedText(result?.text)) {
      throw new EmptyExtractedTextError('Document parser returned no readable text');
    }
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    const { fileLabel, errorMetadata } = details(error);
    log.error(`[processAgentFileUpload] Document parser failed for ${fileLabel}:`, errorMetadata);
    if (
      configuredEmptyError != null &&
      error instanceof Error &&
      error.message.startsWith('Unsupported file type in document parser:')
    ) {
      throw configuredEmptyError;
    }
    throw error;
  }
}
