import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DiscordGatewayApp } from './app';
import { loadBootstrap } from '../config';

const secret = 'd'.repeat(40);
const slack = 's'.repeat(40);
const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const env = {
  CHANNEL_PROVIDER: 'discord',
  DISCORD_SERVICE_TOKEN: secret,
  CHANNEL_SERVICE_TOKEN: slack,
};
const policy = {
  maxBodyBytes: 1024,
  signatureToleranceSeconds: 300,
  interactionTimeoutMs: 2000,
  ingressConcurrency: 2,
};

it.each([undefined, 'short', slack])(
  'rejects invalid Discord service configuration without changing Slack startup',
  (token) => {
    expect(() => loadBootstrap({ ...env, DISCORD_SERVICE_TOKEN: token })).toThrow(
      'DISCORD_SERVICE_TOKEN must be a dedicated credential of at least 32 characters',
    );
    expect(loadBootstrap({ CHANNEL_SERVICE_TOKEN: slack }).mode).toBe('shared');
  },
);

it('relays exact bytes with Discord-only service authentication and filters upstream responses', async () => {
  const config = loadBootstrap(env);
  if (config.mode !== 'discord') throw new Error('Expected Discord');
  const response = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
  const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  transport.mockResolvedValueOnce(response(policy));
  const relayed = jest.fn();
  log.info.mockClear();
  const app = await DiscordGatewayApp.start(
    config.config,
    log,
    new AbortController().signal,
    transport,
    { relayed },
  );
  app.ready = true;
  const server = createServer((req, res) => void app.http(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const raw = ' { "application_id": "123", "type": 1 } ';
  const headers = {
    'content-type': 'application/json',
    'x-signature-ed25519': 'ab'.repeat(64),
    'x-signature-timestamp': '123',
  };
  try {
    transport.mockResolvedValueOnce(response({ type: 1 }));
    const signed = await fetch(base + '/discord/123/interactions', {
      method: 'POST',
      headers,
      body: raw,
    });
    expect(await signed.json()).toEqual({ type: 1 });
    const [url, init] = transport.mock.calls[1];
    expect(String(url)).toMatch(/\/api\/channels\/discord\/control\/123\/interaction$/);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + secret);
    expect(JSON.parse(String(init?.body))).toEqual({
      body: Buffer.from(raw).toString('base64'),
      timestamp: '123',
      signature: headers['x-signature-ed25519'],
    });
    const unsigned = await fetch(base + '/discord/123/interactions', { method: 'POST', body: raw });
    expect(unsigned.status).toBe(401);
    expect(transport).toHaveBeenCalledTimes(2);
    const large = await fetch(base + '/discord/123/interactions', {
      method: 'POST',
      headers,
      body: 'x'.repeat(1025),
    });
    expect(large.status).toBe(413);
    transport.mockResolvedValueOnce(response({ token: 'upstream-secret' }, 503));
    const failed = await fetch(base + '/discord/123/interactions', {
      method: 'POST',
      headers,
      body: raw,
    });
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('upstream-secret');
    const received = new Promise<string>((resolve) => {
      transport
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ type: 5, data: { flags: 64 } }), {
            headers: { 'X-Discord-Admission': '987' },
          }),
        )
        .mockImplementationOnce(async (url) => {
          resolve(String(url));
          return new Response(null, { status: 204 });
        });
    });
    const deferred = await fetch(base + '/discord/123/interactions', {
      method: 'POST',
      headers,
      body: raw,
    });
    expect(await deferred.json()).toEqual({ type: 5, data: { flags: 64 } });
    expect(deferred.headers.has('x-discord-admission')).toBe(false);
    expect(await received).toMatch(/\/control\/123\/ack\/987$/);
    const traceparent = (index: number) =>
      new Headers(transport.mock.calls[index][1]?.headers).get('traceparent');
    const count = transport.mock.calls.length;
    expect(traceparent(count - 2)).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(traceparent(count - 1)).toBe(traceparent(count - 2));
    expect(traceparent(1)).not.toBe(traceparent(count - 2));
    transport.mockResolvedValueOnce(response({ type: 5, data: { flags: 0 } }));
    const visible = await fetch(base + '/discord/123/interactions', {
      method: 'POST',
      headers,
      body: raw,
    });
    expect(await visible.json()).toEqual({ type: 5, data: { flags: 0 } });
    const lines = log.info.mock.calls.filter(([event]) => event === 'discord_ingress_relayed');
    expect(lines.map(([, fields]) => fields.status)).toEqual([200, 401, 503, 200, 200]);
    for (const [, fields] of lines) {
      expect(Object.keys(fields).sort()).toEqual([
        'applicationId',
        'latencyMs',
        'status',
        'traceId',
      ]);
      expect(fields).toMatchObject({
        applicationId: '123',
        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
    }
    expect(lines[3][1].traceId).toBe(traceparent(transport.mock.calls.length - 2)?.split('-')[1]);
    expect(relayed.mock.calls.map(([status]) => status)).toEqual([200, 401, 503, 200, 200]);
    expect(JSON.stringify([...log.warn.mock.calls, ...log.error.mock.calls])).not.toContain(secret);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
