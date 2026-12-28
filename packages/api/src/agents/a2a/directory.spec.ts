import express from 'express';
import request from 'supertest';
import { TaskState } from '@a2a-js/sdk';
import { createServer } from 'node:http';
import { agentsEndpointSchema, ErrorTypes } from 'librechat-data-provider';
import type { AgentCard } from '@a2a-js/sdk';
import type { AddressInfo } from 'node:net';
import type { ServerRequest } from '~/types/http';
import type { A2AServer } from './server.helper';
import { startA2AServer } from './server.helper';
import { createA2ADirectory } from './directory';
import { connectA2AAgent } from './card';
import { a2aHost } from './run';

let server: A2AServer;

afterEach(() => server.close());

async function serve(role: string, card: Partial<AgentCard> = {}, address?: string) {
  server = await startA2AServer(
    (script) => script.status(TaskState.TASK_STATE_COMPLETED),
    () => card,
  );
  const a2a = {
    card: address ? `http://${address}/card.json` : server.card,
    checkRetryMs: 1000,
    checkTimeoutMs: 300,
    allowedAddresses: [address ?? server.address],
    auth: { type: 'bearer', secret: 'private-agent-secret' },
  };
  const agents = agentsEndpointSchema.parse({
    sdkRuntimes: {
      travel: { a2a, roles: ['USER'] },
      module: { module: './runtime.js', roles: ['USER'] },
    },
  });
  const describeA2AAgent = createA2ADirectory({
    connect: (options) => connectA2AAgent(options, a2aHost),
  });
  const app = express();
  app.get('/a2a/:id', (req, res) => {
    const known = Object.assign(req, { config: { endpoints: { agents } }, user: { role } });
    return describeA2AAgent(known as unknown as ServerRequest & { params: { id: string } }, res);
  });
  return (id: string) => request(app).get(`/a2a/${id}`);
}

describe('createA2ADirectory', () => {
  it('answers with the words of the card and its host, and nothing else', async () => {
    const get = await serve('USER');
    const { status, body } = await get('travel');
    expect(status).toBe(200);
    expect(body).toEqual({
      name: 'Travel',
      description: 'Books trains',
      host: server.address,
    });
  });

  it('cuts the words of a card to size, and to one line', async () => {
    const get = await serve('USER', {
      name: `Tra\u202evel\n\u0007desk ${'n'.repeat(5000)}`,
      description: 'd'.repeat(100_000),
    });
    const { body } = await get('travel');
    expect(body.name).toMatch(/^Tra vel desk n+$/);
    expect(body.name).toHaveLength(200);
    expect(body.description).toHaveLength(1000);
  });

  it.each([
    ['a role outside the list', 'GUEST', 'travel'],
    ['an agent that is not configured', 'USER', 'other'],
    ['a runtime that is no remote agent', 'USER', 'module'],
    ['a name that every object has', 'USER', 'constructor'],
  ])('answers %s the same way, and asks nobody', async (_name, role, id) => {
    const get = await serve(role);
    const { status, body } = await get(id);
    expect(status).toBe(404);
    expect(body).toEqual({ code: ErrorTypes.SDK_RUNTIME_UNAVAILABLE });
    expect(server.requests).toEqual([]);
  });

  it('says only that an agent is unavailable with the time left, and asks it again after a while', async () => {
    const get = await serve('USER', { supportedInterfaces: [] });
    const check = async () => {
      const { status, body, headers } = await get('travel');
      expect(status).toBe(503);
      expect(body).toEqual({
        code: ErrorTypes.A2A_UNAVAILABLE,
        retryAfterSeconds: expect.any(Number),
      });
      expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(headers['retry-after']).toBe(String(body.retryAfterSeconds));
    };
    await Promise.all([check(), check(), check()]);
    await check();
    expect(server.requests).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await check();
    expect(server.requests).toHaveLength(2);
  });

  it('asks once for a card that it can use', async () => {
    const get = await serve('USER');
    await Promise.all([get('travel'), get('travel')]);
    expect((await get('travel')).status).toBe(200);
    expect(server.requests).toHaveLength(1);
  });

  it('does not wait for an agent that keeps the connection open', async () => {
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;
    const get = await serve('USER', {}, `127.0.0.1:${port}`);
    const started = Date.now();
    expect((await get('travel')).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(2000);
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(resolve));
  });
});
