import type { TLiveAnswer } from 'librechat-data-provider';

/** What a page may fill in. The server checks it against what the version declares. */
export type LiveValue = string | number | boolean;

/** One call, as the page around an artifact passes it on. */
export interface PageCall {
  name: string;
  params: Record<string, LiveValue>;
  /** The page asks for a result that is not from memory. */
  isFresh: boolean;
}

/** `refresh`: seconds after which the page may ask again by itself. */
export interface PageReply {
  answer: TLiveAnswer;
  refresh?: number;
}

/** The signal ends when nobody waits for the answer any more. */
export type AnswerCall = (call: PageCall, signal: AbortSignal) => Promise<PageReply>;

export interface Desk {
  take: AnswerCall;
  /** From now on this answers, also what has come before. Answers with the function that ends it. */
  serve: (answer: AnswerCall) => () => void;
}

/**
 * Takes the calls of a page until there is somebody to answer them: what answers is only loaded for
 * a page that has calls, and the page does not wait for that.
 */
export function createDesk(): Desk {
  let current: AnswerCall | undefined;
  const waiting = new Set<(answer: AnswerCall) => void>();
  return {
    take: (call, signal) =>
      current
        ? current(call, signal)
        : new Promise((resolve, reject) => {
            const start = (answer: AnswerCall) => {
              signal.removeEventListener('abort', leave);
              answer(call, signal).then(resolve, reject);
            };
            const leave = () => {
              waiting.delete(start);
              reject(signal.reason);
            };
            waiting.add(start);
            signal.addEventListener('abort', leave, { once: true });
          }),
    serve: (answer) => {
      current = answer;
      const starts = [...waiting];
      waiting.clear();
      starts.forEach((start) => start(answer));
      return () => {
        if (current === answer) {
          current = undefined;
        }
      };
    },
  };
}

/** Resolves once a person can see the element: at once, or when they come back to it. */
export function whenSeen(element: Element, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let isInView = false;
    const end = () => {
      observer.disconnect();
      signal.removeEventListener('abort', leave);
      document.removeEventListener('visibilitychange', look);
    };
    const look = () => {
      if (isInView && document.visibilityState === 'visible') {
        end();
        resolve();
      }
    };
    const leave = () => {
      end();
      reject(signal.reason);
    };
    const observer = new IntersectionObserver((entries) => {
      isInView = entries[entries.length - 1].isIntersecting;
      look();
    });
    signal.addEventListener('abort', leave, { once: true });
    document.addEventListener('visibilitychange', look);
    observer.observe(element);
  });
}
