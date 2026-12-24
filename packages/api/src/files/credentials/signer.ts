import { Worker } from 'node:worker_threads';
import type { SignJob, SignReply } from './signing-worker';
import type { SigningIdentity } from './identity';

/** Why an image was saved unsigned. */
export type UnsignedCode =
  | 'no_identity'
  | 'queue_full'
  | 'queue_timeout'
  | 'timeout'
  | 'worker_stopped'
  | 'sign_failed'
  | 'certificate_refused'
  | 'unsupported_format';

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
  settle: (result: SignResult) => void;
}

/** Images that may wait; each holds its bytes in memory. */
const MAX_WAITING = 32;
/** With less time than this left, starting would only cost the next image its worker. */
const MIN_RUN_MS = 250;

/**
 * Signs images one at a time on a single worker thread. The worker starts with the first image and
 * holds the process open only while it works. An image that runs past its deadline takes the
 * worker down with it, because the C2PA module cannot be interrupted; the next image gets a new
 * one. An image whose deadline passes while it waits leaves the queue and disturbs nobody.
 */
export function createImageSigner(
  workerPath: string,
  loadIdentity: () => Promise<SigningIdentity | null>,
): ImageSigner {
  const waiting: Task[] = [];
  let running: Task | undefined;
  let active: Worker | undefined;
  let nextId = 0;
  let closed = false;

  const stop = async (): Promise<void> => {
    const worker = active;
    active = undefined;
    await worker?.terminate();
  };

  const finish = (task: Task, result: SignResult): void => {
    if (running !== task) {
      return;
    }
    running = undefined;
    active?.unref();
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
      if (running) {
        finish(running, { ok: false, code: 'worker_stopped' });
      }
    };
    worker.on('message', (reply: SignReply) => {
      if (active !== worker || running?.id !== reply.id) {
        return;
      }
      if (!reply.ok) {
        finish(running, { ok: false, code: reply.refused ? 'certificate_refused' : 'sign_failed' });
        return;
      }
      const { buffer, byteOffset, byteLength } = reply.image;
      const image = Buffer.from(buffer as ArrayBuffer, byteOffset, byteLength);
      finish(running, { ok: true, image, stamp: reply.stamp });
    });
    worker.on('error', fail);
    worker.on('exit', fail);
    return worker;
  };

  const run = async (task: Task): Promise<void> => {
    const identity = await loadIdentity();
    if (running !== task) {
      return;
    }
    if (!identity) {
      finish(task, { ok: false, code: 'no_identity' });
      return;
    }
    const { alg, key, chain } = identity;
    active ??= start();
    active.ref();
    active.postMessage({
      ...task.request,
      id: task.id,
      alg,
      key,
      chain,
      remainingMs: task.deadline - performance.now(),
    } satisfies SignJob);
  };

  function pump(): void {
    while (!running) {
      const task = waiting.shift();
      if (!task) {
        return;
      }
      if (task.deadline - performance.now() < MIN_RUN_MS) {
        task.settle({ ok: false, code: 'queue_timeout' });
        continue;
      }
      running = task;
      run(task).catch(() => finish(task, { ok: false, code: 'worker_stopped' }));
    }
  }

  const expire = (task: Task): void => {
    if (running === task) {
      void stop();
      finish(task, { ok: false, code: 'timeout' });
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
        if (waiting.length >= MAX_WAITING) {
          resolve({ ok: false, code: 'queue_full' });
          return;
        }
        const task: Task = {
          id: nextId++,
          request,
          deadline: performance.now() + timeoutMs,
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
      const open = running ? [running, ...waiting] : [...waiting];
      running = undefined;
      waiting.length = 0;
      for (const task of open) {
        task.settle({ ok: false, code: 'worker_stopped' });
      }
      return stop();
    },
  };
}
