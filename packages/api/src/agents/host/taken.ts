/**
 * Says that no run process took the run, so it surely has not started. Between the two processes,
 * and from the web process to its own delivery queue. Only a refusal with status 503 carries it.
 */
export const NOT_TAKEN_HEADER = 'x-lc-run-not-taken';

/** Whether an answer says that no run process took the run. Any other failure leaves it open. */
export function wasNotTaken(response: Pick<globalThis.Response, 'status' | 'headers'>): boolean {
  return response.status === 503 && response.headers.get(NOT_TAKEN_HEADER) === '1';
}
