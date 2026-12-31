import { logger } from '@librechat/data-schemas';
import { extractionServiceSchema } from 'librechat-data-provider';
import type { ExtractionServiceConfig } from 'librechat-data-provider';
import type { ExtractionClient } from './client';
import { createExtractionClient, ExtractionError, PICTURE_OPERATION } from './client';

const CHECK_ATTEMPTS = 6;
const CHECK_PAUSE_MS = 5_000;
/** The first version of the service that works on pictures. */
const PICTURES_SINCE = '1.387';
export const OLD_SERVICE =
  'The extraction service is too old for pictures, so they are processed inside the LibreChat ' +
  `server. Its version ${PICTURES_SINCE} and later ones can do it.`;

export interface PictureService {
  client: ExtractionClient;
  /** How long a picture waits for a service that is starting again. */
  waitMs: number;
  /** How long the only attempt may take where nobody should wait for the picture. */
  quickMs: number;
}

let service: ExtractionClient | undefined;
let pictures: PictureService | undefined;
let resolved = false;

/**
 * Chooses for this whole process who opens documents and pictures: the extraction service, or this
 * process when none is configured. One choice instead of a parameter, because a caller that forgets to pass a
 * parameter on would quietly open the document here.
 *
 * `config` is `fileConfig.extractionService` of librechat.yaml; `EXTRACTION_URL` and
 * `EXTRACTION_TOKEN_FILE` fill in what it leaves out. A choice that is refused changes nothing.
 */
export function setDocumentService(config?: ExtractionServiceConfig): void {
  const url = config?.url || process.env.EXTRACTION_URL?.trim();
  const tokenFile = config?.tokenFile || process.env.EXTRACTION_TOKEN_FILE?.trim();
  let next: ExtractionClient | undefined;
  let nextPictures: PictureService | undefined;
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
    const { pictures: takesPictures, pictureWaitMs, pictureQuickMs } = parsed.data;
    if (takesPictures) {
      nextPictures = { client: next, waitMs: pictureWaitMs, quickMs: pictureQuickMs };
    }
  }
  service = next;
  pictures = nextPictures;
  resolved = true;
}

/** The service that opens documents, or nothing when this process does. */
export function getDocumentService(): ExtractionClient | undefined {
  if (!resolved) {
    setDocumentService();
  }
  return service;
}

/** The service that works on pictures, or nothing when this process does. */
export function getPictureService(): PictureService | undefined {
  if (!resolved) {
    setDocumentService();
  }
  return pictures;
}

/** Says once in the log who opens documents and pictures. A service that is still starting gets half a minute. */
export function checkDocumentService(pauseMs: number = CHECK_PAUSE_MS): Promise<void> {
  return report(getDocumentService(), pauseMs);
}

function whereArePictures(isOffered: boolean): string {
  if (!pictures) {
    return 'Pictures are processed inside the LibreChat server.';
  }
  return isOffered ? 'Pictures are processed there too.' : OLD_SERVICE;
}

async function report(client: ExtractionClient | undefined, pauseMs: number): Promise<void> {
  if (!client) {
    logger.info(
      'Uploaded documents and pictures are opened inside the LibreChat server. ' +
        'Set fileConfig.extractionService to open them in the isolated service.',
    );
    return;
  }
  let reason = '';
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt++) {
    try {
      const { limits, isolation, operations } = await client.capabilities();
      logger.info(
        `Uploaded documents are read in the extraction service: ${limits.concurrency} at a time, ` +
          `Landlock ${isolation.landlock > 0 ? `ABI ${isolation.landlock}` : 'not available'}. ` +
          whereArePictures(PICTURE_OPERATION in operations),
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
      `LibreChat works, but documents${pictures ? ' and pictures' : ''} cannot be opened until it does.`,
  );
}
