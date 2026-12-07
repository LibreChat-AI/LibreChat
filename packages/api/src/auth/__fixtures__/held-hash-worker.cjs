const { parentPort } = require('node:worker_threads');

const held = [];

/** Holds every job as if mid-hash, and answers them all once a `release` job arrives. */
parentPort.on('message', ({ id, plain }) => {
  held.push({ id, value: plain });
  if (plain !== 'release') return;
  for (const reply of held.splice(0)) {
    parentPort.postMessage({ ...reply, ok: true });
  }
});
