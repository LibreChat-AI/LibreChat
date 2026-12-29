import net from 'node:net';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { watch } from './monitor.mts';

const seen = (key: string) => `+1.5 [0 127.0.0.1:9] "set" "${key}" "v"\r\n`;

/** Answers as Redis does, and `MONITOR` with `answer`, all in one packet. */
async function serve(t: TestContext, answer: string) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (data) => {
      const sent = data.toString().toLowerCase();
      if (sent.includes('monitor')) return socket.write(answer);
      const count = sent.match(/\*\d+\r\n/g)?.length ?? 0;
      socket.write('$9\r\nloading:0\r\n'.repeat(count));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('No port');
  return { uri: `redis://127.0.0.1:${address.port}`, sockets };
}

test(
  'commands that come with the answer do not fail the monitor',
  { timeout: 10_000 },
  async (t) => {
    const { uri, sockets } = await serve(t, `+OK\r\n${seen('a')}${seen('b')}`);
    const redis = await watch(uri);
    t.after(() => redis.disconnect());
    const next = once(redis, 'monitor');
    for (const socket of sockets) socket.write(seen('c'));
    const [, args] = await next;
    assert.deepEqual(args, ['set', 'c', 'v']);
  },
);

test('a monitor that Redis refuses leaves no connection open', { timeout: 10_000 }, async (t) => {
  const { uri, sockets } = await serve(t, '-NOPERM no permission\r\n');
  await assert.rejects(watch(uri), /NOPERM/);
  await Promise.all([...sockets].map((socket) => once(socket, 'close')));
});
