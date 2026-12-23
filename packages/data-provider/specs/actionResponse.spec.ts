import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { ActionRequest } from '../src/actions';

it('bounds decoded Action responses before returning any data to the caller', async () => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(gzipSync(req.url === '/large' ? 'x'.repeat(4096) : 'small'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP listener');
    const execute = (path: string) =>
      new ActionRequest(
        `http://127.0.0.1:${address.port}`,
        path,
        'GET',
        'test',
        false,
        'text/plain',
      )
        .createExecutor()
        .execute({ maxResponseBytes: 256, timeout: 1000 });

    await expect(execute('/small')).resolves.toMatchObject({ data: 'small' });
    await expect(execute('/large')).rejects.toMatchObject({ code: 'ERR_BAD_RESPONSE' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
