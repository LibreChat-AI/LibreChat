process.on('message', ({ files: [{ path }] }) => {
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
