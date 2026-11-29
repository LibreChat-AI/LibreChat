import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { extractWithOCR, performOCR } from '@librechat/api';
import type { Server } from 'node:http';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a local HTTP port');
  }
  return new URL(`http://127.0.0.1:${address.port}`);
}

test('disconnecting during OCR closes the provider request and skips fallback @scenario:disconnect', async () => {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const provider = createServer((_req, res) => {
    res.once('close', closed.resolve);
    started.resolve();
  });
  const endpoint = await listen(provider);
  const outcome = Promise.withResolvers<unknown>();
  let fallback = false;
  const upload = createServer((_req, response) => {
    extractWithOCR({
      response,
      extract: (signal) =>
        performOCR({
          apiKey: 'test',
          baseURL: endpoint.origin,
          allowedAddresses: [endpoint.host],
          url: 'data:image/png;base64,AA==',
          documentType: 'image_url',
          signal,
        }),
      fallback: async () => {
        fallback = true;
        throw new Error('Unexpected fallback');
      },
      onError: () => {},
    }).then(outcome.resolve, outcome.resolve);
  });
  const controller = new AbortController();
  try {
    const url = await listen(upload);
    const client = fetch(url, { method: 'POST', signal: controller.signal }).catch(() => {});
    await started.promise;
    controller.abort();
    await Promise.all([client, closed.promise]);
    expect(await outcome.promise).toMatchObject({ name: 'AbortError' });
    expect(fallback).toBe(false);
  } finally {
    controller.abort();
    for (const server of [upload, provider]) {
      server.closeAllConnections();
      server.close();
    }
  }
});
