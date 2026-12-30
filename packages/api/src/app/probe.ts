import { logger } from '@librechat/data-schemas';
import { DEFAULT_READINESS_SILENT_MS } from 'librechat-data-provider';

/** How long a readiness request waits for an answer. Kubernetes gives up after 1 second by default. */
const WAIT_MS = 500;
/** How long an answer counts before the next readiness request asks again. */
const FRESH_MS = 2000;

/** Resolves within `WAIT_MS` to whether the service is available. */
export type Probe = () => Promise<boolean>;

/**
 * Tells whether a service answers, for readiness requests, which are frequent and must return fast.
 * All of them share one request to the service, and there is no second one while it is unanswered,
 * so nothing piles up on a service that hangs. One failed answer, or a slow one within `silentMs`,
 * changes nothing: the service is unavailable only after that long without a good answer, and
 * available again with the first one.
 *
 * `ask` gets half of `silentMs` as its own time limit. Where another connection could answer, it
 * must give up by then, so that one lost connection does not make the service unavailable.
 */
export function createProbe(
  name: string,
  ask: (limitMs: number) => Promise<unknown>,
  silentMs: number = DEFAULT_READINESS_SILENT_MS,
): Probe {
  let asking = false;
  let askedAt = -Infinity;
  /** When the first request since the last good answer was sent. */
  let missingSince: number | undefined;
  let answer: Promise<void> = Promise.resolve();
  let available = true;

  const start = (): void => {
    asking = true;
    askedAt = performance.now();
    missingSince ??= askedAt;
    const settled = Promise.resolve()
      .then(() => ask(silentMs / 2))
      .then(
        () => {
          missingSince = undefined;
        },
        () => undefined,
      )
      .then(() => {
        asking = false;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WAIT_MS);
    });
    answer = Promise.race([settled, limit]).finally(() => clearTimeout(timer));
  };

  return async () => {
    if (!asking && performance.now() - askedAt >= FRESH_MS) {
      start();
    }
    await answer;
    const now = missingSince === undefined || performance.now() - missingSince < silentMs;
    if (now !== available) {
      available = now;
      if (now) logger.info(`[readiness] ${name} answers again`);
      else logger.warn(`[readiness] ${name} has not answered for ${silentMs / 1000} seconds`);
    }
    return now;
  };
}
