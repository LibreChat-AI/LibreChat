/** Stands in for the signing worker: the first byte of the image says how to behave. */
const { parentPort, threadId } = require('node:worker_threads');

const HANG = 1;
const CRASH = 2;
const SLOW = 3;

parentPort.on('message', (job) => {
  const [mode] = job.image;
  if (mode === HANG) {
    return;
  }
  if (mode === CRASH) {
    process.exit(1);
  }
  const reply = () =>
    parentPort.postMessage({ id: job.id, ok: true, image: new Uint8Array([threadId]) });
  setTimeout(reply, mode === SLOW ? 600 : 0);
});
