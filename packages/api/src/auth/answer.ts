const MIN_ANSWER_MS = 1000;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Answers no sooner than the minimum time, whatever came out. Only an answer `isRefused` names does not wait. */
export async function answerAfterMinimum<T>(
  work: () => Promise<T>,
  isRefused: (result: T) => boolean = () => false,
): Promise<T> {
  const start = performance.now();
  const result = await work();
  const left = start + MIN_ANSWER_MS - performance.now();
  if (!isRefused(result) && left > 0) {
    await wait(left);
  }
  return result;
}

/** Answers a request for a mail the same way for every address. The work goes on by itself. */
export async function answerMailRequest<T>(
  answer: T,
  work: () => Promise<unknown>,
  onError: (error: unknown) => void,
): Promise<T> {
  void work().catch(onError);
  await wait(MIN_ANSWER_MS);
  return answer;
}
