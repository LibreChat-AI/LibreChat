const { BroadcastChannel, parentPort } = require('node:worker_threads');

let count = 0;

parentPort.on('message', ({ idPrefix }) => {
  if (idPrefix.startsWith('spin:')) {
    const ch = new BroadcastChannel(idPrefix.slice(5));
    ch.postMessage('spinning');
    ch.close();
    while (true) {
      /* spin until terminated */
    }
  }
  if (idPrefix === 'crash-') {
    throw new Error('conversion crash');
  }
  parentPort.postMessage({ ok: true, svg: `<svg data-n="${++count}"/>` });
});

parentPort.postMessage({ ready: true });
