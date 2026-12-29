import mongoose from 'mongoose';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createDiscordWebhookPause, createDiscordPaceStore } from '@librechat/data-schemas';
import { createDiscordProviderClient } from './client';
import { createDiscordWebhookClient } from './webhook';
import { createDiscordPacer } from './pacer';

describe.each(['standalone', 'replica set'])('Discord private webhook limits on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;
  const rate = jest.fn();
  const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  let clock = Date.now();
  const worker = () =>
    createDiscordWebhookClient({
      fetch: request,
      rate,
      pause: createDiscordWebhookPause(db),
      now: () => clock,
    });
  const call = (token: string, ttl = 60000) => ({
    applicationId: '123',
    token,
    expiresAt: new Date(clock + ttl),
    attempts: 0,
    timeoutMs: 2000,
  });
  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(server.getUri(), { autoIndex: false });
  }, 60000);
  beforeEach(() => {
    request.mockReset();
    rate.mockClear();
    clock += 900001;
  });
  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('deletes the original before sending a private access-change notice', async () => {
    request
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ id: '55' }));
    const report = jest.fn();
    expect(await worker()({ ...call('changed'), revokePublic: true, report })).toEqual({
      state: 'ok',
    });
    expect(report.mock.calls).toEqual([
      [{ route: 'DELETE @original', httpStatus: 204, outcome: 'ok', reason: 'revoked_public' }],
      [{ route: 'POST followup', httpStatus: 200, outcome: 'ok', reason: 'delivered' }],
    ]);
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://discord.com/api/v10/webhooks/123/changed/messages/@original', 'DELETE'],
      ['https://discord.com/api/v10/webhooks/123/changed', 'POST'],
    ]);
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
      flags: 64,
      content: 'Access changed. Run /status here.',
      allowed_mentions: { parse: [] },
    });
  });
  it('enforces the same route cooldown for equivalent HTTP method casing', async () => {
    const pacer = createDiscordPacer({
      mongo: createDiscordPaceStore(db),
      redis: null,
      policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
      fetch: request,
      health: async () => {},
    });
    const url = 'https://discord.com/api/v10/webhooks/83/casing';
    request
      .mockResolvedValueOnce(Response.json({ retry_after: 5 }, { status: 429 }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    expect((await pacer(url, { method: 'POST' })).status).toBe(429);
    expect((await pacer(url, { method: 'post' })).status).toBe(429);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps pacing state for an interaction token no longer than the token lives', async () => {
    const pacer = createDiscordPacer({
      mongo: createDiscordPaceStore(db),
      redis: null,
      policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
      fetch: request,
      health: async () => {},
    });
    await db.models.DiscordPacer.deleteMany({});
    request.mockResolvedValue(new Response(null, { status: 204 }));
    await pacer('https://discord.com/api/v10/webhooks/83/short-lived', { method: 'POST' });
    const rows = await db.models.DiscordPacer.find().lean<{ expires: Date }[]>();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(+row.expires).toBeLessThanOrEqual(Date.now() + 16 * 60_000);
  });

  it('completes two independent healthy reads within each caller timeout', async () => {
    const pacer = createDiscordPacer({
      mongo: createDiscordPaceStore(db),
      redis: null,
      policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
      fetch: request,
      health: async () => true,
    });
    let arrived = 0;
    let release!: () => void;
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    request.mockImplementation(async (url) => {
      arrived += 1;
      if (arrived === 4) release();
      /** The first two only name their buckets, one after the other. The next two wait for each other. */
      if (arrived > 2) await together;
      return new Response(null, { status: 204, headers: { 'X-RateLimit-Bucket': String(url) } });
    });
    const read = (path: string) =>
      pacer(
        'https://discord.com/api/v10/' + path,
        {
          headers: { authorization: 'Bot concurrent-reads' },
          signal: AbortSignal.timeout(10_000),
        },
        '732',
      );
    const paths = ['applications/@me', 'users/@me'];
    await Promise.all(paths.map(read));
    const replies = await Promise.all(paths.map(read));
    expect(replies.map((r) => r.status)).toEqual([204, 204]);
  }, 20_000);
  it('starts each read of an unpaced token after the one before, so it has its whole timeout', async () => {
    const pacer = createDiscordPacer({
      mongo: createDiscordPaceStore(db),
      redis: null,
      policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
      fetch: request,
      health: async () => true,
    });
    let open = 0;
    const atOnce: number[] = [];
    const fetch: typeof pacer = (...read) => {
      open += 1;
      atOnce.push(open);
      return pacer(...read).finally(() => {
        open -= 1;
      });
    };
    const [applicationId, botUserId] = ['123456789012345678', '123456789012345679'];
    const bodies = new Map<string, object>([
      [
        'https://discord.com/api/v10/applications/@me',
        {
          id: applicationId,
          name: 'Bot',
          bot: { id: botUserId, bot: true },
          verify_key: 'a'.repeat(64),
          bot_require_code_grant: true,
        },
      ],
      ['https://discord.com/api/v10/users/@me', { id: botUserId, bot: true }],
    ]);
    request.mockImplementation(async (url) => {
      return Response.json(bodies.get(String(url)), {
        headers: { 'X-RateLimit-Bucket': String(url) },
      });
    });
    const client = createDiscordProviderClient({
      config: {
        redirectUri: 'https://chat.example/api/channels/discord/oauth/callback',
        requestTimeoutMs: 10_000,
        maxResponseBytes: 8192,
        botPermissions: '274877975552',
      },
      fetch,
    });
    await expect(
      client.verifyApplication({ applicationId, botToken: 'unpaced-bot-token', fresh: true }),
    ).resolves.toMatchObject({ ok: true, value: { applicationId, botUserId } });
    expect(atOnce).toEqual([1, 1]);
  }, 20_000);

  it('serializes a learned shared bucket and an exclusive write across pacer instances', async () => {
    const store = createDiscordPaceStore(db);
    let reserved!: () => void;
    const reservation = new Promise<void>((resolve) => {
      reserved = resolve;
    });
    const make = () =>
      createDiscordPacer({
        mongo: {
          ...store,
          write: async (...args) => {
            const written = await store.write(...args);
            if (written && args[2].writer) reserved();
            return written;
          },
        },
        redis: null,
        policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
        fetch: request,
        health: async () => true,
      });
    const first = make();
    const second = make();
    const headers = { authorization: 'Bot shared-read-window' };
    const base = 'https://discord.com/api/v10/channels/84/';
    const reply = () =>
      new Response(null, { status: 204, headers: { 'X-RateLimit-Bucket': 'common' } });
    request.mockImplementation(async () => reply());
    await first(base + 'pins', { headers });
    await second(base + 'messages', { headers });
    let begin!: () => void;
    const began = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    request.mockImplementationOnce(async () => {
      begin();
      await hold;
      return reply();
    });
    const pending = first(base + 'pins', { headers });
    await began;
    try {
      await expect(
        second(base + 'messages', { headers, signal: AbortSignal.timeout(150) }),
      ).rejects.toMatchObject({ name: 'TimeoutError' });
      const writer = second(base + 'typing', { method: 'POST', headers });
      await reservation;
      const later = first(base + 'threads', { headers });
      release();
      await Promise.all([writer, later]);
      expect(request.mock.calls.slice(-2).map(([url]) => url)).toEqual([
        base + 'typing',
        base + 'threads',
      ]);
    } finally {
      release();
      await pending;
    }
  });

  it('keeps learned route buckets independent for two bot credentials', async () => {
    const pacer = createDiscordPacer({
      mongo: createDiscordPaceStore(db),
      redis: null,
      policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
      fetch: request,
      health: async () => {},
    });
    const callRoute = (token: string, route: string) =>
      pacer('https://discord.com/api/v10/channels/70/' + route, {
        headers: { authorization: 'Bot ' + token },
      });
    const reply = (bucket: string, limit = false) =>
      new Response(null, {
        status: 204,
        headers: {
          'X-RateLimit-Bucket': bucket,
          'X-RateLimit-Remaining': limit ? '0' : '1',
          'X-RateLimit-Reset-After': '5',
        },
      });
    request
      .mockResolvedValueOnce(reply('x'))
      .mockResolvedValueOnce(reply('x'))
      .mockResolvedValueOnce(reply('y'))
      .mockResolvedValueOnce(reply('x', true))
      .mockResolvedValue(reply('y'));
    await callRoute('one', 'messages');
    await callRoute('one', 'pins');
    await callRoute('two', 'pins');
    await callRoute('one', 'messages');
    await expect(callRoute('one', 'pins')).resolves.toHaveProperty('status', 429);
    await expect(callRoute('two', 'pins')).resolves.toHaveProperty('status', 204);
    expect(request).toHaveBeenCalledTimes(5);
  });
  it('keeps a rejected token blocked after an inconclusive half-open probe', async () => {
    const store = createDiscordPaceStore(db);
    const policy = discordChannelConfigSchema.shape.pacer.parse({});
    let now = Date.now();
    const health = jest.fn(async () => true);
    const pacer = createDiscordPacer({
      mongo: { ...store, now: async () => now },
      redis: null,
      policy: async () => ({ pacer: policy }),
      fetch: request,
      health,
    });
    const check = () =>
      pacer(
        'https://discord.com/api/v10/users/@me',
        {
          headers: { authorization: 'Bot inconclusive-fixture' },
        },
        '732',
      );
    request.mockImplementation(async () => new Response(null, { status: 401 }));
    for (let i = 0; i < policy.invalidThreshold; i++) await check();
    now += policy.probeDelayMs + 1;
    request.mockResolvedValueOnce(new Response(null, { status: 408 }));
    expect((await check()).status).toBe(408);
    expect((await check()).status).toBe(401);
    expect(request).toHaveBeenCalledTimes(policy.invalidThreshold + 1);
    now += 2 * policy.probeDelayMs + 1;
    request.mockResolvedValueOnce(
      new Response('<html>Blocked</html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    expect((await check()).status).toBe(403);
    expect((await check()).status).toBe(401);
    expect(request).toHaveBeenCalledTimes(policy.invalidThreshold + 2);
    expect(health.mock.calls).not.toContainEqual(expect.arrayContaining([false]));
  });

  it('bounds a stalled policy refresh by the last configured request timeout', async () => {
    const mongo = createDiscordPaceStore(db);
    await mongo.read('warm-read');
    const settings = { ...discordChannelConfigSchema.shape.pacer.parse({}), timeoutMs: 500 };
    const policy = jest
      .fn<Promise<{ pacer: typeof settings }>, []>()
      .mockResolvedValueOnce({ pacer: settings })
      .mockImplementation(() => new Promise(() => {}));
    const pacer = createDiscordPacer({
      mongo,
      redis: null,
      policy,
      fetch: request,
      health: async () => {},
    });
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const url = 'https://discord.com/api/v10/webhooks/123/policy';
    await expect(pacer(url)).resolves.toHaveProperty('status', 204);
    const outer = AbortSignal.timeout(2000);
    await expect(pacer(url, { signal: outer })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(outer.aborted).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reports a pacer cooldown as a local pause without counting another invalid request', async () => {
    const report = jest.fn();
    const pacer = createDiscordPacer({
      mongo: createDiscordPaceStore(db),
      redis: null,
      policy: async () => ({ pacer: discordChannelConfigSchema.shape.pacer.parse({}) }),
      fetch: request,
      health: async () => {},
    });
    request.mockResolvedValueOnce(
      Response.json(
        { retry_after: 2 },
        {
          status: 429,
          headers: {
            'Retry-After': '2',
            'X-RateLimit-Scope': 'user',
            'X-RateLimit-Bucket': 'original',
          },
        },
      ),
    );
    const client = createDiscordWebhookClient({
      fetch: pacer,
      rate,
      pause: createDiscordWebhookPause(db),
      now: () => clock,
    });
    expect(await client({ ...call('cooldown'), report })).toMatchObject({ state: 'retry' });
    // Another token can learn the bucket while the original route cooldown still applies.
    request.mockResolvedValueOnce(
      Response.json(
        { id: '55' },
        {
          headers: { 'X-RateLimit-Bucket': 'learned' },
        },
      ),
    );
    expect(await client(call('independent'))).toMatchObject({ state: 'ok' });
    expect(await client({ ...call('cooldown'), report })).toMatchObject({ state: 'retry' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(rate.mock.calls).toEqual([['GET @original', 'user']]);
    expect(report.mock.calls.map(([r]) => [r.reason, r.httpStatus])).toEqual([
      ['rate_limited', 429],
      ['paused', 0],
    ]);
  });
  it('skips the followup after an unconfirmed deletion or token expiry', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const report = jest.fn();
    expect(await worker()({ ...call('lost'), revokePublic: true, report })).toEqual({
      state: 'discard',
    });
    expect(await worker()({ ...call('expired', 0), revokePublic: true, report })).toEqual({
      state: 'discard',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(report.mock.calls.map(([value]) => [value.httpStatus, value.reason])).toEqual([
      [403, 'client_error'],
      [0, 'expired'],
    ]);
  });
  it('edits the original with a text attachment and suppresses mentions', async () => {
    request.mockResolvedValueOnce(Response.json({ id: '55' }));
    expect(
      await worker()({ ...call('long'), reply: { content: 'Preview', attachment: 'Full text' } }),
    ).toEqual({ state: 'ok' });
    const form = request.mock.calls[0][1]?.body;
    expect(form).toBeInstanceOf(FormData);
    if (!(form instanceof FormData)) throw new Error('Expected multipart body');
    expect(JSON.parse(String(form.get('payload_json'))).allowed_mentions.parse).toEqual([]);
    const file = form.get('files[0]');
    expect(file).toBeInstanceOf(Blob);
    if (!(file instanceof Blob)) throw new Error('Expected answer attachment');
    expect(await file.text()).toBe('Full text');
  });
  it('backs off one token on a shared 429 and sends other private replies without mentions', async () => {
    const run = worker();
    request.mockResolvedValueOnce(
      Response.json(
        { retry_after: 2 },
        { status: 429, headers: { 'Retry-After': '1.5', 'X-RateLimit-Scope': 'shared' } },
      ),
    );
    const report = jest.fn();
    expect(await run({ ...call('private-one'), report })).toEqual({
      state: 'retry',
      at: new Date(clock + 2000),
    });
    expect(report.mock.calls).toEqual([
      [
        {
          route: 'GET @original',
          httpStatus: 429,
          outcome: 'retry',
          reason: 'rate_limited',
          exempt: true,
        },
      ],
    ]);
    request.mockResolvedValueOnce(Response.json({ id: '55' }));
    expect(await run({ ...call('private-two'), reply: { content: 'Linked' } })).toEqual({
      state: 'ok',
    });
    expect(request.mock.calls[1][1]?.method).toBe('PATCH');
    expect(JSON.parse(String(request.mock.calls[1][1]?.body)).allowed_mentions.parse).toEqual([]);
    expect(rate.mock.calls).toEqual([['GET @original', 'shared']]);
  });
  it('uses the same global deadline in separate workers and drops replies too close to expiry', async () => {
    const one = worker();
    const two = worker();
    request.mockResolvedValueOnce(
      Response.json({ global: true }, { status: 429, headers: { 'Retry-After': '4' } }),
    );
    expect(await one(call('first', 3000))).toEqual({ state: 'discard' });
    expect(await two(call('second'))).toEqual({ state: 'retry', at: new Date(clock + 4000) });
    expect(request).toHaveBeenCalledTimes(1);
    clock += 4001;
    request.mockResolvedValueOnce(Response.json({ id: '55' }));
    expect(await two(call('second'))).toEqual({ state: 'ok' });
    expect(rate.mock.calls).toEqual([['GET @original', 'global']]);
  });
  it('shares an outbound-IP pause on an HTML rate-limit response', async () => {
    request.mockResolvedValueOnce(
      new Response('Limited', {
        status: 429,
        headers: { 'Content-Type': 'text/html', 'Retry-After': '4' },
      }),
    );
    const first = await worker()(call('one'));
    expect(first).toEqual({ state: 'retry', at: new Date(clock + 4000) });
    expect(await worker()(call('two'))).toEqual(first);
    expect(request).toHaveBeenCalledTimes(1);
    expect(rate.mock.calls).toEqual([['GET @original', 'global']]);
  });
  it.each([401, 403, 404])('stops immediately on %s', async (status) => {
    request.mockResolvedValueOnce(new Response(null, { status }));
    expect(await worker()(call('private'))).toEqual({ state: 'discard' });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('retries a transient provider failure within the same token lifetime', async () => {
    const run = worker();
    const input = call('private');
    request
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: '55' }));
    expect(await run(input)).toMatchObject({ state: 'retry' });
    clock += 1000;
    expect(await run(input)).toEqual({ state: 'ok' });
    clock = input.expiresAt.getTime();
    expect(await run(input)).toEqual({ state: 'discard' });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
