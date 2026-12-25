import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freePort, Server } from './server.mts';
import { Harness } from './harness.mts';

/** Holds a port, as a process that bound it first would, and answers every request with `status`. */
async function occupy(status: number) {
  const server = http.createServer((_, res) => res.writeHead(status).end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('No port to hold');
  const close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return { port: address.port, close };
}

test('a server whose port was taken starts on another one', { timeout: 400_000 }, async () => {
  /* The second holder answers `/readyz` with 200, as another server of this suite would. */
  const holders = [await occupy(503), await occupy(200)];
  const taken = holders.map((holder) => holder.port);
  const ports = [...taken];
  const harness = new Harness({ port: async () => ports.shift() ?? freePort() });
  try {
    await harness.start();
    assert.ok(!taken.includes(Number(new URL(harness.server.origin).port)));
  } finally {
    await harness.stop();
    await Promise.all(holders.map((holder) => holder.close()));
  }
});

test('any other failure to start is not tried again', { timeout: 240_000 }, async () => {
  /* A checkout without `boot.cjs`, so the server exits before it binds anything. */
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-empty-'));
  const ports = [await freePort()];
  const server = new Server({
    root,
    port: async () => ports.shift() ?? assert.fail('Started again'),
  });
  try {
    await assert.rejects(
      server.start({ provider: 'http://127.0.0.1:9/v1', mcp: 'http://127.0.0.1:9' }),
      /Server exited early/,
    );
  } finally {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
