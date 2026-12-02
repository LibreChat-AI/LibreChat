import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { extractDocumentText, performOCR } from '@librechat/api';
import { OCRStrategy } from 'librechat-data-provider';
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
    extractDocumentText({
      response,
      configured: true,
      strategy: OCRStrategy.MISTRAL_OCR,
      upload: async (strategy, signal) => {
        if (strategy === OCRStrategy.DOCUMENT_PARSER) {
          fallback = true;
          throw new Error('Unexpected fallback');
        }
        return performOCR({
          apiKey: 'test',
          baseURL: endpoint.origin,
          allowedAddresses: [endpoint.host],
          url: 'data:image/png;base64,AA==',
          documentType: 'image_url',
          signal,
        });
      },
      log: console,
      details: (error) => ({ fileLabel: 'test', errorMetadata: error }),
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
