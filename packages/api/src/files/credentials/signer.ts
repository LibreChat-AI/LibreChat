import { Worker } from 'node:worker_threads';
import type { SignJob, SignReply } from './signing-worker';
import type { SigningIdentity } from './identity';
import type { UnsignedCode } from './codes';

export type { UnsignedCode };

export type SignResult =
  | { ok: true; image: Buffer; stamp?: boolean }
  | { ok: false; code: UnsignedCode };

export type SignRequest = Omit<SignJob, 'id' | 'remainingMs' | keyof SigningIdentity>;

export interface ImageSigner {
  /**
   * Signs one image. `timeoutMs` starts now and covers waiting for other images as well as the
   * signing itself. Never rejects: whatever goes wrong comes back as a code.
   */
  sign: (request: SignRequest, timeoutMs: number) => Promise<SignResult>;
  /** Stops for good: every image still running or waiting comes back unsigned. */
  close: () => Promise<void>;
}

interface Task {
  id: number;
  request: SignRequest;
  deadline: number;
  worker?: Worker;
  retried: boolean;
  settle: (result: SignResult) => void;
}

/** Images that may wait; each holds its bytes in memory. */
const MAX_WAITING = 32;
/** Images that may overlap in the worker while waiting on a time stamp server. */
const MAX_CONCURRENT = 16;
/** With less time than this left, starting would only cost the next image its worker. */
const MIN_RUN_MS = 250;

/**
 * Signs images on a single worker thread. The worker starts with the first image and holds the
 * process open only while it works. Images that ask a time stamp server overlap up to
 * `MAX_CONCURRENT` on that worker so network waits do not block each other; images without a time
 * stamp run one at a time. An image that runs past its deadline takes the worker down with it,
 * because the C2PA module cannot be interrupted; any sibling that still has time is tried once on
 * the replacement worker. An image whose deadline passes while it waits leaves the queue and
 * disturbs nobody.
 */
export function createImageSigner(
  workerPath: string,
  loadIdentity: () => Promise<SigningIdentity | null>,
): ImageSigner {
  const waiting: Task[] = [];
  const running = new Map<number, Task>();
  const stopping = new Set<Promise<number>>();
  let active: Worker | undefined;
  let nextId = 0;
  let closed = false;
  let closing: Promise<void> | undefined;

  const stop = async (): Promise<void> => {
    const worker = active;
    active = undefined;
    if (!worker) {
      return;
    }
    const done = worker.terminate();
    stopping.add(done);
    try {
      await done;
    } finally {
      stopping.delete(done);
    }
  };

  const syncRef = (): void => {
    if (!active) {
      return;
    }
    for (const task of running.values()) {
      if (task.worker === active) {
        return;
      }
    }
    active.unref();
  };

  const finish = (task: Task, result: SignResult): void => {
    if (running.get(task.id) !== task) {
      return;
    }
    running.delete(task.id);
    task.worker = undefined;
    syncRef();
    task.settle(result);
    pump();
  };

  const start = (): Worker => {
    const worker = new Worker(workerPath, { execArgv: [] });
    const fail = (): void => {
      if (active !== worker) {
        return;
      }
      active = undefined;
      const affected = [...running.values()].filter((task) => task.worker === worker);
      for (const task of affected) {
        running.delete(task.id);
        task.worker = undefined;
      }
      for (const task of affected) {
        task.settle({ ok: false, code: 'worker_stopped' });
      }
      pump();
    };
    worker.on('message', (reply: SignReply) => {
      if (active !== worker) {
        return;
      }
      const task = running.get(reply.id);
      if (!task || task.worker !== worker) {
        return;
      }
      if (!reply.ok) {
        finish(task, { ok: false, code: reply.code });
        return;
      }
      const { buffer, byteOffset, byteLength } = reply.image;
      const image = Buffer.from(buffer as ArrayBuffer, byteOffset, byteLength);
      finish(task, { ok: true, image, stamp: reply.stamp });
    });
    worker.on('error', fail);
    worker.on('exit', fail);
    return worker;
  };

  const run = async (task: Task): Promise<void> => {
    const identity = await loadIdentity();
    if (running.get(task.id) !== task) {
      return;
    }
    if (!identity) {
      finish(task, { ok: false, code: 'no_identity' });
      return;
    }
    const remainingMs = task.deadline - performance.now();
    if (remainingMs <= 0) {
      finish(task, { ok: false, code: 'timeout' });
      return;
    }
    const { alg, key, chain } = identity;
    const worker = (active ??= start());
    task.worker = worker;
    worker.ref();
    worker.postMessage({
      ...task.request,
      id: task.id,
      alg,
      key,
      chain,
      remainingMs,
    } satisfies SignJob);
  };

  const canOverlap = (next: Task): boolean => {
    if (running.size === 0) {
      return true;
    }
    if (!next.request.timestampUrl || running.size >= MAX_CONCURRENT) {
      return false;
    }
    for (const task of running.values()) {
      if (!task.request.timestampUrl) {
        return false;
      }
    }
    return true;
  };

  function pump(): void {
    while (!closed && waiting.length > 0) {
      const next = waiting[0];
      if (!canOverlap(next)) {
        return;
      }
      waiting.shift();
      if (next.deadline - performance.now() < MIN_RUN_MS) {
        next.settle({ ok: false, code: 'queue_timeout' });
        continue;
      }
      running.set(next.id, next);
      run(next).catch(() => finish(next, { ok: false, code: 'worker_stopped' }));
    }
  }

  const expire = (task: Task): void => {
    if (running.get(task.id) === task) {
      const worker = task.worker;
      running.delete(task.id);
      task.worker = undefined;
      const dropped: Task[] = [];
      if (worker && active === worker) {
        const siblings = [...running.values()].filter((other) => other.worker === worker);
        void stop();
        for (let i = siblings.length - 1; i >= 0; i--) {
          const sibling = siblings[i];
          running.delete(sibling.id);
          sibling.worker = undefined;
          if (!sibling.retried && !closed && sibling.deadline - performance.now() >= MIN_RUN_MS) {
            sibling.retried = true;
            waiting.unshift(sibling);
          } else {
            dropped.push(sibling);
          }
        }
      } else {
        syncRef();
      }
      task.settle({ ok: false, code: 'timeout' });
      for (const sibling of dropped) {
        sibling.settle({ ok: false, code: 'worker_stopped' });
      }
      pump();
      return;
    }
    const index = waiting.indexOf(task);
    if (index !== -1) {
      waiting.splice(index, 1);
      task.settle({ ok: false, code: 'queue_timeout' });
    }
  };

  return {
    sign: (request, timeoutMs) =>
      new Promise((resolve) => {
        if (closed) {
          resolve({ ok: false, code: 'worker_stopped' });
          return;
        }
        if (running.size + waiting.length > MAX_WAITING) {
          resolve({ ok: false, code: 'queue_full' });
          return;
        }
        const task: Task = {
          id: nextId++,
          request,
          deadline: performance.now() + timeoutMs,
          retried: false,
          settle: (result) => {
            clearTimeout(timer);
            resolve(result);
          },
        };
        const timer = setTimeout(() => expire(task), timeoutMs);
        waiting.push(task);
        pump();
      }),
    close: () => {
      closed = true;
      const open = [...running.values(), ...waiting];
      running.clear();
      waiting.length = 0;
      for (const task of open) {
        task.worker = undefined;
        task.settle({ ok: false, code: 'worker_stopped' });
      }
      closing ??= stop().then(async () => {
        await Promise.allSettled([...stopping]);
      });
      return closing;
    },
  };
}
