const MIN_ANSWER_MS = 1000;

/** Waits until the minimum time of an answer has passed since `start`. */
export async function waitMinimum(start: number = performance.now()): Promise<void> {
  const left = start + MIN_ANSWER_MS - performance.now();
  if (left > 0) {
    await new Promise((resolve) => setTimeout(resolve, left));
  }
}

/** Answers no sooner than the minimum time, whatever came out. Only an answer `isRefused` names does not wait. */
export async function answerAfterMinimum<T>(
  work: () => Promise<T>,
  isRefused: (result: T) => boolean = () => false,
): Promise<T> {
  const start = performance.now();
  const result = await work();
  if (!isRefused(result)) {
    await waitMinimum(start);
  }
  return result;
}
