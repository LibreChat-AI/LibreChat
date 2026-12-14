const { BroadcastChannel, parentPort } = require('node:worker_threads');

parentPort.on('message', () => {
  parentPort.postMessage({ ok: true, svg: '<svg data-n="1"/>' });
});

const ch = new BroadcastChannel('lc-emf-test-hold-ready');
ch.onmessage = ({ data }) => {
  if (data !== 'release') {
    return;
  }
  ch.close();
  parentPort.postMessage({ ready: true });
};
ch.postMessage('booted');
