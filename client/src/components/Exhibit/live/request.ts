import { dataService } from 'librechat-data-provider';
import type { TLiveAnswer, TLiveCode, TLiveLine, TLiveRequest } from 'librechat-data-provider';

const STATUS_CODES: Partial<Record<number, TLiveCode>> = { 403: 'off', 404: 'off', 429: 'busy' };

/** `size`: characters of the answer as it came. */
export type OnAnswer = (index: number, answer: TLiveAnswer, size: number) => void;

/** Why a request has brought nothing, or has ended early. */
export type RequestEnd =
  | { ok: true }
  | { ok: false; code: TLiveCode }
  /** The answers are for another person, who has signed in in another tab meanwhile. */
  | { ok: false; code: 'off'; isForeign: true };

const read = (line: string): TLiveLine => JSON.parse(line);

/** Makes some calls of a page at once and passes each answer on when it is there. */
export async function requestCalls(
  page: { userId: string; artifactId: string; version: number },
  calls: TLiveRequest['calls'],
  signal: AbortSignal,
  onAnswer: OnAnswer,
): Promise<RequestEnd> {
  const response = await dataService.runArtifactCalls(
    page.artifactId,
    page.version,
    { calls },
    signal,
  );
  if (!response.ok || !response.body) {
    void response.body?.cancel();
    return { ok: false, code: STATUS_CODES[response.status] ?? 'failed' };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  let isTheirs = false;
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const text of lines) {
      const line = read(text);
      if ('user' in line) {
        isTheirs = line.user === page.userId;
        if (!isTheirs) {
          void reader.cancel();
          return { ok: false, code: 'off', isForeign: true };
        }
      } else if (isTheirs) {
        const { index, ...answer } = line;
        onAnswer(index, answer, text.length);
      }
    }
    if (done) {
      return { ok: true };
    }
  }
}
