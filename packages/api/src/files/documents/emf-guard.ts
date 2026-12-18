import { workerData } from 'node:worker_threads';

export interface EmfGuardData {
  /** 1 while a picture is converted, 0 while the process waits for one. */
  busy: Int32Array;
  /** Memory of the idle process, with the fonts and libraries it has mapped. */
  baseBytes: number;
  limitBytes: number;
}

const CHECK_MS = 5;

/**
 * Pictures are held in buffers, which the heap limit does not count, and a conversion does not
 * yield. This thread therefore watches the memory of the whole process and ends it.
 */
const { busy, baseBytes, limitBytes }: EmfGuardData = workerData;
for (;;) {
  Atomics.wait(busy, 0, 0);
  if (process.memoryUsage.rss() - baseBytes > limitBytes) {
    process.kill(process.pid, 'SIGKILL');
  }
  Atomics.wait(busy, 0, 1, CHECK_MS);
}
