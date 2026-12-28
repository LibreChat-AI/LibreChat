import type { TLiveAnswer } from 'librechat-data-provider';
import type { Memory, ResultKey } from './memory';
import type { RequestEnd } from './request';
import type { PageCall } from './desk';
import { requestCalls } from './request';
import { resultKey } from './memory';

/** Calls that a page makes in one moment go out together. */
const COLLECT_MS = 10;
/** As many as the server takes in one request. */
const MAX_CALLS = 10;
/** Whoever asks for a new result gets the last one if it is not older than this. */
export const FRESH_MS = 10_000;

interface Running {
  call: PageCall;
  key: ResultKey;
  waiting: Set<(answer: TLiveAnswer) => void>;
  answer: (answer: TLiveAnswer) => void;
  /** The last one who waited is gone. */
  leave: () => void;
}

export interface CallerDeps {
  page: { userId: string; artifactId: string; version: number };
  memory: Memory;
  /** Milliseconds for which a result of this call can be used again. */
  maxAgeOf: (name: string) => number;
  /** Told of a request that has brought nothing. */
  onEnd: (end: RequestEnd) => void;
}

export interface Caller {
  /** `at`: when the result was read from the server. */
  call: (call: PageCall, signal: AbortSignal) => Promise<{ answer: TLiveAnswer; at?: number }>;
}

/** Of all pages that are open, so that the same artifact in two places asks once. */
const running = new Map<string, Running>();

/**
 * Counts what people have decided here, for all pages that are open. Whatever began before a
 * decision is not used after it.
 */
let era = 0;
export const beginEra = (): void => void era++;
export const currentEra = (): number => era;

/** Makes the calls of one page: from memory, together with an equal one, or with others at once. */
export function createCaller({ page, memory, maxAgeOf, onEnd }: CallerDeps): Caller {
  let collected: Running[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function send(entries: Running[]): Promise<void> {
    const started = era;
    const controller = new AbortController();
    const open = new Set(entries);
    const settle = (entry: Running, answer: TLiveAnswer) => {
      if (open.delete(entry)) {
        entry.answer(answer);
      }
    };
    entries.forEach((entry) => {
      entry.leave = () => {
        open.delete(entry);
        if (open.size === 0) {
          controller.abort();
        }
      };
    });
    const calls = entries.map(({ call: { name, params } }) => ({ name, params }));
    let end: RequestEnd = { ok: false, code: 'failed' };
    try {
      end = await requestCalls(page, calls, controller.signal, (index, answer, size) => {
        const entry = entries[index];
        if (entry && open.has(entry)) {
          if (era === started && answer.ok && maxAgeOf(entry.call.name) > 0) {
            memory.keep(entry.key, answer.result, size);
          }
          settle(entry, answer);
        }
      });
    } catch {
      /** The connection broke, or nobody waits any more. */
    }
    if (controller.signal.aborted) {
      return;
    }
    onEnd(end);
    const code = end.ok ? 'failed' : end.code;
    [...open].forEach((entry) => settle(entry, { ok: false, code }));
  }

  function flush(): void {
    timer = undefined;
    const entries = collected;
    collected = [];
    for (let start = 0; start < entries.length; start += MAX_CALLS) {
      void send(entries.slice(start, start + MAX_CALLS));
    }
  }

  function begin(call: PageCall, key: ResultKey, id: string): Running {
    const end = () => {
      if (running.get(id) === entry) {
        running.delete(id);
      }
    };
    const entry: Running = {
      key,
      call,
      waiting: new Set(),
      answer: (answer) => {
        end();
        entry.waiting.forEach((resolve) => resolve(answer));
      },
      leave: () => {
        collected = collected.filter((other) => other !== entry);
      },
    };
    running.set(id, entry);
    collected.push(entry);
    timer ??= setTimeout(flush, COLLECT_MS);
    return entry;
  }

  return {
    async call(call, signal) {
      signal.throwIfAborted();
      const key = resultKey(page, call.name, call.params);
      const maxAge = maxAgeOf(call.name);
      const kept = memory.read(key, call.isFresh ? Math.min(FRESH_MS, maxAge) : maxAge);
      if (kept) {
        return { answer: { ok: true, result: kept.result }, at: kept.at };
      }
      const id = JSON.stringify([era, key]);
      const entry = running.get(id) ?? begin(call, key, id);
      return new Promise((resolve, reject) => {
        const finish = (answer: TLiveAnswer) => {
          signal.removeEventListener('abort', leave);
          resolve({ answer, ...(answer.ok && { at: Date.now() }) });
        };
        const leave = () => {
          entry.waiting.delete(finish);
          if (entry.waiting.size === 0) {
            if (running.get(id) === entry) {
              running.delete(id);
            }
            entry.leave();
          }
          reject(signal.reason);
        };
        entry.waiting.add(finish);
        signal.addEventListener('abort', leave, { once: true });
      });
    },
  };
}
