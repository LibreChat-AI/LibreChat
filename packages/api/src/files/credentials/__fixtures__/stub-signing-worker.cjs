/** Stands in for the signing worker: the first byte of the image says how to behave. */
const { parentPort, threadId } = require('node:worker_threads');

const HANG = 1;
const CRASH = 2;
const SLOW = 3;

parentPort.on('message', (job) => {
  const [mode, ticks] = job.image;
  if (mode === HANG) {
    return;
  }
  if (mode === CRASH) {
    process.exit(1);
  }
  const reply = () =>
    parentPort.postMessage({ id: job.id, ok: true, image: new Uint8Array([threadId]) });
  const slowMs = ticks ? ticks * 100 : 600;
  setTimeout(reply, mode === SLOW ? slowMs : 0);
});
