let count = 0;

process.on('message', ({ idPrefix }) => {
  if (idPrefix === 'spin-') {
    while (true) {
      /* spin until terminated */
    }
  }
  if (idPrefix === 'crash-') {
    throw new Error('conversion crash');
  }
  process.send({ ok: true, svg: `<svg data-n="${++count}"/>` });
});

process.send({ ready: true });
