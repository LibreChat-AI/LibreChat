process.on('message', (message) => {
  process.send(message === 'release' ? { ready: true } : { ok: true, svg: '<svg data-n="1"/>' });
});

process.send({ booted: true });
