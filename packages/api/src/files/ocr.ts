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

export async function extractWithOCR<T>({
  response,
  extract,
  fallback,
  onError,
}: {
  response: Parameters<typeof abortOnClose>[0];
  extract: (signal: AbortSignal) => Promise<T>;
  fallback: (signal: AbortSignal) => Promise<T>;
  onError: (error: unknown) => void;
}): Promise<T> {
  const signal = abortOnClose(response);
  signal.throwIfAborted();
  try {
    const result = await extract(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    onError(error);
  }
  const result = await fallback(signal);
  signal.throwIfAborted();
  return result;
}
