const { once } = require('node:events');
const { createServer } = require('node:http');
const { resizeAvatar } = require('./avatar');

it('rejects a literal loopback avatar before opening a connection', async () => {
  const server = createServer((_req, res) => res.writeHead(404).end());
  const connected = jest.fn();
  server.on('connection', connected);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    await expect(
      resizeAvatar({ userId: 'avatar-test', input: `http://127.0.0.1:${port}/avatar` }),
    ).rejects.toMatchObject({ code: 'ESSRF' });
    expect(connected).not.toHaveBeenCalled();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
