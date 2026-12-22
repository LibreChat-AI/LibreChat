import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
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

it('passes the private notice and the code modal through unchanged and refuses other shapes', async () => {
  const config = loadBootstrap(env);
  if (config.mode !== 'discord') throw new Error('Expected Discord');
  const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  transport.mockResolvedValueOnce(new Response(JSON.stringify(policy)));
  const app = await DiscordGatewayApp.start(
    config.config,
    log,
    new AbortController().signal,
    transport,
  );
  app.ready = true;
  const server = createServer((req, res) => void app.http(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const field = {
    type: 4,
    custom_id: 'pin',
    label: 'Code from LibreChat',
    style: 1,
    min_length: 6,
    max_length: 6,
    required: true,
  };
  const modal = (data: object = {}, input: object = field) => ({
    type: 9,
    data: {
      custom_id: 'lc1:pinm:abc123:' + 'A'.repeat(43),
      title: 'Enter your LibreChat code',
      components: [{ type: 1, components: [input] }],
      ...data,
    },
  });
  const notice = (data: object = {}) => ({
    type: 4,
    data: {
      content: 'This link request has expired.',
      flags: 64,
      allowed_mentions: { parse: [] },
      ...data,
    },
  });
  /** Relays one interaction whose upstream answer also claims an admission. */
  const relay = async (body: object) => {
    const before = transport.mock.calls.length;
    transport.mockResolvedValueOnce(
      new Response(JSON.stringify(body), { headers: { 'X-Discord-Admission': '987' } }),
    );
    const reply = await fetch(base + '/discord/123/interactions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature-ed25519': 'ab'.repeat(64),
        'x-signature-timestamp': '123',
      },
      body: '{"application_id":"123","type":3}',
    });
    const text = await reply.text();
    await new Promise((resolve) => setImmediate(resolve));
    return { status: reply.status, text, calls: transport.mock.calls.slice(before) };
  };
  try {
    const prefix = 'https://app.example.test/';
    const suffix = '/channels/link#discord.' + 'A'.repeat(43);
    const longLink = {
      type: 2,
      style: 5,
      label: 'Link',
      url: prefix + 'a'.repeat(512 - prefix.length - suffix.length) + suffix,
    };
    for (const body of [
      notice(),
      modal(),
      notice({ components: [{ type: 1, components: [longLink] }] }),
    ]) {
      const passed = await relay(body);
      expect(passed.status).toBe(200);
      expect(JSON.parse(passed.text)).toEqual(body);
      expect(passed.calls.map(([url]) => String(url))).toEqual([
        expect.stringMatching(/\/control\/123\/interaction$/),
      ]);
    }
    for (const body of [
      notice({
        components: [
          {
            type: 1,
            components: [{ ...longLink, url: longLink.url.replace(prefix, prefix + 'a') }],
          },
        ],
      }),
      modal({}, { ...field, placeholder: 'extra' }),
      modal({ extra: true }),
      modal({ custom_id: 'lc1:pin:abc123:' + 'A'.repeat(43) }),
      modal({ custom_id: 'b'.repeat(43) }),
      modal({ components: [{ type: 1, components: [field, field] }] }),
      modal({}, { ...field, custom_id: 'code' }),
      modal({}, { ...field, max_length: 4000 }),
      notice({ flags: 0 }),
      { type: 4, data: { content: 'public', allowed_mentions: { parse: [] } } },
      notice({ allowed_mentions: { parse: ['everyone'] } }),
      notice({ components: [] }),
      { type: 7, data: {} },
    ]) {
      const refused = await relay(body);
      expect(refused.status).toBe(503);
      expect(refused.text).not.toContain('lc1:');
      expect(refused.calls).toHaveLength(1);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('answers an authenticated PING from a signed public key manifest without a relay', async () => {
  const appKeys = generateKeyPairSync('ed25519');
  const signer = generateKeyPairSync('ed25519');
  const pin = signer.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const config = loadBootstrap({ ...env, DISCORD_EDGE_VERIFY_KEY: pin });
  if (config.mode !== 'discord') throw new Error('Expected Discord');
  const now = Date.now();
  const payload = JSON.stringify({
    version: 1,
    issuedAt: now,
    expiresAt: now + 30_000,
    maxBodyBytes: 1024,
    signatureToleranceSeconds: 30,
    complete: true,
    rereadIntervalMs: 3000,
    applications: [
      {
        id: '123',
        key: appKeys.publicKey
          .export({ type: 'spki', format: 'der' })
          .subarray(-32)
          .toString('hex'),
      },
    ],
  });
  const signature = sign(null, Buffer.from(payload), signer.privateKey).toString('base64url');
  const transport = jest
    .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(Response.json({ payload, signature }))
    .mockResolvedValueOnce(Response.json({ payload, signature }));
  const gateway = await DiscordGatewayApp.start(
    config.config,
    log,
    new AbortController().signal,
    transport,
  );
  gateway.ready = true;
  const server = createServer((req, res) => void gateway.http(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url =
    'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/discord/123/interactions';
  const timestamp = String(Math.floor(now / 1000));
  const body = JSON.stringify({ type: 1, application_id: '123' });
  const headers = {
    'content-type': 'application/json',
    'x-signature-timestamp': timestamp,
    'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), appKeys.privateKey).toString(
      'hex',
    ),
  };
  try {
    expect(await (await fetch(url, { method: 'POST', headers, body })).json()).toEqual({ type: 1 });
    expect((await fetch(url, { method: 'POST', headers, body: body + ' ' })).status).toBe(401);
    expect(transport).toHaveBeenCalledTimes(2);
    const unknown = url.replace('/123/', '/456/');
    expect((await fetch(unknown, { method: 'POST', headers, body })).status).toBe(401);
    expect(transport.mock.calls.some(([input]) => String(input).endsWith('/interaction'))).toBe(
      false,
    );
    // Within the manifest's re-read interval the last good read answers, without another fetch.
    const soon = jest.spyOn(Date, 'now').mockReturnValue(now + 2_000);
    try {
      expect((await fetch(unknown, { method: 'POST', headers, body })).status).toBe(401);
    } finally {
      soon.mockRestore();
    }
    transport.mockImplementation(async (input) =>
      String(input).endsWith('/keys')
        ? new Response(null, { status: 503 })
        : Response.json({ type: 1 }),
    );
    // A manifest that cannot be read again leaves an unknown id to the API.
    const later = jest.spyOn(Date, 'now').mockReturnValue(now + 5_000);
    try {
      expect((await fetch(unknown, { method: 'POST', headers, body })).status).toBe(200);
      // Within the same second the failed read is remembered, not taken for a fresh manifest.
      expect((await fetch(unknown, { method: 'POST', headers, body })).status).toBe(200);
    } finally {
      later.mockRestore();
    }
    // A read that hangs does not hold the acknowledgement; the API verifies instead.
    transport.mockImplementation(async (input, init) =>
      String(input).endsWith('/keys')
        ? new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          )
        : Response.json({ type: 1 }),
    );
    const slow = jest.spyOn(Date, 'now').mockReturnValue(now + 7_000);
    try {
      expect((await fetch(unknown, { method: 'POST', headers, body })).status).toBe(200);
    } finally {
      slow.mockRestore();
    }
    const time = jest.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    try {
      const relayed = await fetch(url, { method: 'POST', headers, body });
      expect(await relayed.json()).toEqual({ type: 1 });
      const relays = transport.mock.calls.filter(
        ([input]) => String(input).endsWith('/interaction') && String(input).includes('/123/'),
      );
      expect(relays).toHaveLength(1);
      expect(new Headers(relays[0][1]?.headers).has('X-Discord-Direct')).toBe(false);
    } finally {
      time.mockRestore();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
