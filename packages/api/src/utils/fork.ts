import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { childEnv } from './childEnv';

/**
 * Starts a process for work on files that are not ours. It may use `heapMb` for JavaScript values
 * and inherits only system settings. A worker thread is not enough:
 * `--max-old-space-size` on the server, which our image sets, replaces the memory limit of its
 * threads. Buffers are not part of the heap, so a worker that allocates by the size a file claims
 * needs a limit for those as well.
 */
export function forkWorker(workerPath: string, heapMb: number): ChildProcess {
  const worker = fork(workerPath, [], {
    env: childEnv('worker'),
    execArgv: [`--max-old-space-size=${heapMb}`, '--max-semi-space-size=8'],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  /** Without a listener, an idle process that fails would end this one. */
  worker.on('error', () => undefined);
  return worker;
}

/** Kills the process and resolves once it is gone. */
export function endWorker(worker: ChildProcess): Promise<void> {
  if (worker.pid === undefined || worker.exitCode !== null || worker.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    worker.once('exit', () => resolve());
    worker.kill('SIGKILL');
  });
}
