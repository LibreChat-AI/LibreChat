const v8 = require('node:v8');

const MAX_HEAP = 512 * 1024 * 1024;

process.on('message', ({ content }) => {
  if (content === 'wait') return;
  if (content === 'crash') throw new Error('PRIVATE-WORKER-DIAGNOSTIC');
  if (content === 'memory') {
    /** Answers instead of taking everything when nothing stops it. */
    const held = [];
    while (v8.getHeapStatistics().used_heap_size < MAX_HEAP) {
      for (let i = 0; i < 100; i++) held.push(new Array(1000).fill(content));
    }
  }
  const strategies = content === 'env' ? Object.keys(process.env) : [];
  process.send({ ok: true, result: { content, strategies } });
});
