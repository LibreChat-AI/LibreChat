import { OCRStrategy } from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';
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

export async function extractDocumentText<T>({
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
  const signal = configured ? abortOnClose(response) : undefined;
  if (signal) {
    signal.throwIfAborted();
    try {
      const result = await upload(strategy ?? OCRStrategy.DOCUMENT_PARSER, signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      const { fileLabel, errorMetadata } = details(error);
      log.error(
        `[processAgentFileUpload] Configured OCR failed for ${fileLabel}, falling back to document_parser:`,
        errorMetadata,
      );
    }
  }
  try {
    const result = await upload(OCRStrategy.DOCUMENT_PARSER, signal);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    const { fileLabel, errorMetadata } = details(error);
    log.error(`[processAgentFileUpload] Document parser failed for ${fileLabel}:`, errorMetadata);
    throw error;
  }
}
