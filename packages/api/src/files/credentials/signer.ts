import { Worker } from 'node:worker_threads';
import type { SignJob, SignReply } from './signing-worker';
import type { SigningIdentity } from './identity';
import type { UnsignedCode } from './codes';

export type { UnsignedCode };

export type SignResult =
  | { ok: true; image: Buffer; stamp?: boolean }
  | { ok: false; code: UnsignedCode };

export type SignRequest = Omit<SignJob, 'id' | 'deadline' | keyof SigningIdentity>;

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
  bytes: number;
  deadline: number;
  worker?: Worker;
  /** Set after a shared worker crashes; runs alone and is not retried again after a crash. */
  isolated: boolean;
  settle: (result: SignResult) => void;
}

/** Images that may wait; each holds its bytes in memory. */
const MAX_WAITING = 32;
/** Images that may overlap in the worker while waiting on a time stamp server. */
const MAX_CONCURRENT = 16;
/**
 * Total image, original and parent bytes allowed to overlap in the worker at once. Keeps peak
 * worker memory near single-image signing for large files while still overlapping up to 16 typical
 * generated images; a single larger image always runs alone.
 */
const MAX_CONCURRENT_BYTES = 96 * 1024 * 1024;
/** With less time than this left on a warm worker, starting would only cost the next image its worker. */
const MIN_RUN_MS = 250;
/** With less time than this left before a worker has finished starting, boot alone would expire it for siblings. */
const MIN_COLD_RUN_MS = 750;

const NS_PER_MS = BigInt(1_000_000);
const now = (): number => Number(process.hrtime.bigint() / NS_PER_MS);

function requestBytes(request: SignRequest): number {
  return (
    request.image.byteLength +
    (request.original?.byteLength ?? 0) +
    (request.parent?.data?.byteLength ?? 0)
  );
}

/**
 * Signs images on a single worker thread. The worker starts with the first image and holds the
 * process open only while it works. Images that ask a time stamp server overlap up to
 * `MAX_CONCURRENT` and `MAX_CONCURRENT_BYTES` on that worker so network waits do not block each
 * other; images without a time stamp and single images larger than `MAX_CONCURRENT_BYTES` run one
 * at a time. An image that runs past its deadline takes the worker down with it, because the C2PA
 * module cannot be interrupted; siblings that still have enough time for a new worker are tried on
 * the replacement. When a shared worker crashes, its images are retried once each, one at a time,
 * so one bad image does not take the group down again. An image whose deadline passes while it
 * waits leaves the queue and disturbs nobody.
 */
export function createImageSigner(
  workerPath: string,
  loadIdentity: () => Promise<SigningIdentity | null>,
): ImageSigner {
  const waiting: Task[] = [];
  const running = new Map<number, Task>();
  const stopping = new Set<Promise<number>>();
  let active: Worker | undefined;
  let warm = false;
  let nextId = 0;
  let closed = false;
  let closing: Promise<void> | undefined;

  const minRunMs = (): number => (warm ? MIN_RUN_MS : MIN_COLD_RUN_MS);

  const stop = async (): Promise<void> => {
    const worker = active;
    active = undefined;
    warm = false;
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
      warm = false;
      const affected = [...running.values()].filter((task) => task.worker === worker);
      for (const task of affected) {
        running.delete(task.id);
        task.worker = undefined;
      }
      const dropped: Task[] = [];
      if (affected.length > 1) {
        for (let i = affected.length - 1; i >= 0; i--) {
          const task = affected[i];
          if (!task.isolated && !closed && task.deadline - now() >= MIN_COLD_RUN_MS) {
            task.isolated = true;
            waiting.unshift(task);
          } else {
            dropped.push(task);
          }
        }
      } else {
        dropped.push(...affected);
      }
      for (const task of dropped) {
        task.settle({ ok: false, code: 'worker_stopped' });
      }
      pump();
    };
    worker.on('message', (reply: SignReply) => {
      if (active !== worker) {
        return;
      }
      warm = true;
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
    if (task.deadline - now() < minRunMs()) {
      finish(task, { ok: false, code: 'queue_timeout' });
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
      deadline: task.deadline,
    } satisfies SignJob);
  };

  const canOverlap = (next: Task): boolean => {
    if (running.size === 0) {
      return true;
    }
    if (next.isolated || !next.request.timestampUrl || running.size >= MAX_CONCURRENT) {
      return false;
    }
    let used = 0;
    for (const task of running.values()) {
      if (task.isolated || !task.request.timestampUrl) {
        return false;
      }
      used += task.bytes;
    }
    return used + next.bytes <= MAX_CONCURRENT_BYTES;
  };

  function pump(): void {
    while (!closed && waiting.length > 0) {
      const next = waiting[0];
      if (!canOverlap(next)) {
        return;
      }
      waiting.shift();
      if (next.deadline - now() < minRunMs()) {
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
      if (worker && active === worker) {
        const siblings = [...running.values()].filter((other) => other.worker === worker);
        void stop();
        for (let i = siblings.length - 1; i >= 0; i--) {
          const sibling = siblings[i];
          running.delete(sibling.id);
          sibling.worker = undefined;
          waiting.unshift(sibling);
        }
      } else {
        syncRef();
      }
      task.settle({ ok: false, code: 'timeout' });
      pump();
      return;
    }
    const index = waiting.indexOf(task);
    if (index !== -1) {
      waiting.splice(index, 1);
      task.settle({ ok: false, code: 'queue_timeout' });
      pump();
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
          bytes: requestBytes(request),
          deadline: now() + timeoutMs,
          isolated: false,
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
