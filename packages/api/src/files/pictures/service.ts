import { logger } from '@librechat/data-schemas';
import type { ExtractionClient } from '../documents/client';
import type { PictureJob } from './worker';
import type { Picture } from './steps';
import { ExtractionError, logOutage, PICTURE_OPERATION } from '../documents/client';
import { InvalidImageError, PictureServiceError } from '../upload/errors';
import { getPictureService, OLD_SERVICE } from '../documents/service';
import { resolveImageMimeType, sniffImageMimeType } from '../mime';
import { isKeepable } from './steps';

const PAUSE_MS = 500;
/** How long the answer of a service that is too old holds. */
const REFUSAL_MS = 60_000;

export interface PictureOptions {
  /** With `false` there is one attempt, for pictures that something more important waits for. */
  wait?: boolean;
}

/** What a service said about pictures: the most bytes it takes, or `null` when it is too old. */
interface Offer {
  inputBytes: number | null;
  askedAt: number;
}

const offers = new WeakMap<ExtractionClient, Offer>();
/**
 * The current outage. It is one for all pictures, so that the second picture of a reply does not
 * wait as long as the first one did.
 */
let outage: { since: number; seen: number } | undefined;

async function askOffer(client: ExtractionClient, signal?: AbortSignal): Promise<Offer> {
  const known = offers.get(client);
  if (known && (known.inputBytes !== null || Date.now() - known.askedAt < REFUSAL_MS)) {
    return known;
  }
  const { operations } = await client.capabilities(signal);
  const picture = operations[PICTURE_OPERATION];
  const offer = {
    inputBytes: picture ? (picture.inputBytes ?? Infinity) : null,
    askedAt: Date.now(),
  };
  if (!picture && known?.inputBytes !== null) {
    logger.warn(`[extraction] ${OLD_SERVICE}`);
  }
  offers.set(client, offer);
  return offer;
}

/** Whether the first bytes are of the kind that was asked for and that the answer names. */
function isAsDescribed({ buffer, facts }: Picture, job: PictureJob): boolean {
  const wanted = job.operation === 'change' ? job.passes[job.passes.length - 1]?.format : undefined;
  const asked = job.operation === 'verify' ? job.format : wanted;
  if (asked && asked !== facts.format) {
    return false;
  }
  const found = sniffImageMimeType(buffer);
  if (facts.format && isKeepable(facts.format)) {
    return found === resolveImageMimeType(facts);
  }
  return !found || !isKeepable(found.replace('image/', ''));
}

/**
 * Notes a failure of the service and says how long this picture has waited already. A picture whose
 * attempts are far apart counts from its own first failure, `failedAt`.
 */
function noteOutage(failedAt: number, waitMs: number): number {
  const now = Date.now();
  if (!outage || now - outage.seen > waitMs) {
    outage = { since: now, seen: now };
  }
  outage.seen = now;
  return now - Math.min(outage.since, failedAt);
}

/**
 * Runs a job on a picture in the extraction service. Returns `undefined` when this process has to
 * do it: no service is set up for pictures, or the one there is says that it does not know them. A
 * service that fails never leads to that.
 *
 * @throws {PictureServiceError} when nobody could look at the picture.
 * @throws {InvalidImageError} when the picture is what failed.
 */
export async function runElsewhere(
  input: Buffer,
  job: PictureJob,
  { wait = true, overlay }: PictureOptions & { overlay?: Buffer } = {},
): Promise<Picture | undefined> {
  const service = getPictureService();
  if (!service) {
    return undefined;
  }
  const { client, waitMs, quickMs } = service;
  const signal = wait ? undefined : AbortSignal.timeout(quickMs);
  let failedAt: number | undefined;
  let wasCut = false;
  for (;;) {
    try {
      const { inputBytes } = await askOffer(client, signal);
      if (inputBytes === null) {
        return undefined;
      }
      if (!input.length) {
        throw new InvalidImageError('INVALID_PICTURE');
      }
      if (input.length + (overlay?.length ?? 0) > inputBytes) {
        throw new InvalidImageError('INPUT_LIMIT');
      }
      const picture = await client.picture(input, job, overlay, signal);
      outage = undefined;
      if (!isAsDescribed(picture, job)) {
        throw new InvalidImageError('INVALID_PICTURE');
      }
      return picture;
    } catch (error) {
      if (!(error instanceof ExtractionError)) {
        throw error;
      }
      if (error.code === 'BUSY') {
        throw new PictureServiceError('BUSY');
      }
      /* The time for the only attempt is over, which says nothing about the picture. */
      if (signal?.aborted) {
        throw new PictureServiceError('UNAVAILABLE');
      }
      if (error.code !== 'UNAVAILABLE') {
        throw new InvalidImageError(error.code);
      }
      /* Another version may come back. */
      offers.delete(client);
      const isCut = error.outage === 'cut';
      failedAt ??= Date.now();
      const waited = noteOutage(failedAt, waitMs);
      if (!wait || waited >= waitMs || !error.outage || (isCut && wasCut)) {
        logOutage(error);
        throw new PictureServiceError('UNAVAILABLE');
      }
      wasCut ||= isCut;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  }
}
