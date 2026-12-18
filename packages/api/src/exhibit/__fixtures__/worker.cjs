const { existsSync, writeFileSync } = require('node:fs');

process.on('message', ({ files: [{ path: name, content: marker }] }) => {
  let path = name;
  /** `loop-once` goes wrong the first time. The marker file tells a later process. */
  if (path.endsWith('-once')) {
    path = existsSync(marker) ? 'go' : path.slice(0, -'-once'.length);
    writeFileSync(marker, '');
  }
  if (path === 'wait') return;
  if (path === 'loop') for (;;);
  if (path === 'crash') throw new Error('PRIVATE-WORKER-DIAGNOSTIC');
  if (path === 'memory') {
    /** Large pieces on purpose: on a thread they ended the whole server. */
    const held = [];
    for (;;) held.push(new Array(10_000).fill(path));
  }
  const unchecked = path === 'env' ? Object.keys(process.env) : [];
  process.send({ ok: true, files: [], unchecked });
});
process.send('ready');
