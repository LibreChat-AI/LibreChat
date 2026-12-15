const { parentPort } = require('node:worker_threads');

parentPort.on('message', ({ files: [{ path }] }) => {
  if (path === 'wait') return;
  if (path === 'crash') throw new Error('PRIVATE-WORKER-DIAGNOSTIC');
  if (path === 'memory') {
    const held = [];
    for (;;) held.push(new Array(10_000).fill(path));
  }
  parentPort.postMessage({ ok: true, files: [], unchecked: [] });
});
