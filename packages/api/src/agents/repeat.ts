import type { Response } from 'express';

/**
 * Says in a failure that the request must not be sent again. OpenAI's clients repeat one by
 * themselves after a 408, 409, 429 or 5xx, unless this header forbids it, and a run that got as far
 * as its model would pay for it and use its tools once more.
 */
export function forbidRepeat(res: Pick<Response, 'headersSent' | 'setHeader'>): void {
  if (!res.headersSent) res.setHeader('x-should-retry', 'false');
}
