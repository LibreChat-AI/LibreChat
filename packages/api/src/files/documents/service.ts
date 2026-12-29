import { logger } from '@librechat/data-schemas';
import { extractionServiceSchema } from 'librechat-data-provider';
import type { ExtractionServiceConfig } from 'librechat-data-provider';
import type { ExtractionClient } from './client';
import { createExtractionClient, ExtractionError } from './client';

const CHECK_ATTEMPTS = 6;
const CHECK_PAUSE_MS = 5_000;

let service: ExtractionClient | undefined;
let resolved = false;

/**
 * Chooses for this whole process who opens documents: the extraction service, or this process when
 * none is configured. One choice instead of a parameter, because a caller that forgets to pass a
 * parameter on would quietly open the document here.
 *
 * `config` is `fileConfig.extractionService` of librechat.yaml; `EXTRACTION_URL` and
 * `EXTRACTION_TOKEN_FILE` fill in what it leaves out. A choice that is refused changes nothing.
 */
export function setDocumentService(config?: ExtractionServiceConfig): void {
  const url = config?.url || process.env.EXTRACTION_URL?.trim();
  const tokenFile = config?.tokenFile || process.env.EXTRACTION_TOKEN_FILE?.trim();
  let next: ExtractionClient | undefined;
  if (config || url) {
    const parsed = extractionServiceSchema.safeParse({
      ...config,
      url: url || undefined,
      tokenFile: tokenFile || undefined,
    });
    if (!parsed.success) {
      throw new Error('Set EXTRACTION_URL to an address such as http://extraction:8000');
    }
    next = createExtractionClient(parsed.data);
  }
  service = next;
  resolved = true;
}

/** The service that opens documents, or nothing when this process does. */
export function getDocumentService(): ExtractionClient | undefined {
  if (!resolved) {
    setDocumentService();
  }
  return service;
}

/** Says once in the log who opens documents. A service that is still starting gets half a minute. */
export function checkDocumentService(pauseMs: number = CHECK_PAUSE_MS): Promise<void> {
  return report(getDocumentService(), pauseMs);
}

async function report(client: ExtractionClient | undefined, pauseMs: number): Promise<void> {
  if (!client) {
    logger.info(
      'Uploaded documents are read inside the LibreChat server. ' +
        'Set fileConfig.extractionService to read them in the isolated service.',
    );
    return;
  }
  let reason = '';
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt++) {
    try {
      const { limits, isolation } = await client.capabilities();
      logger.info(
        `Uploaded documents are read in the extraction service: ${limits.concurrency} at a time, ` +
          `Landlock ${isolation.landlock > 0 ? `ABI ${isolation.landlock}` : 'not available'}.`,
      );
      return;
    } catch (error) {
      reason = (error instanceof ExtractionError && error.reason) || 'unknown error';
      if (attempt < CHECK_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs).unref());
      }
    }
  }
  logger.warn(
    `The extraction service does not answer (${reason}). ` +
      'LibreChat works, but documents cannot be read until it does.',
  );
}
