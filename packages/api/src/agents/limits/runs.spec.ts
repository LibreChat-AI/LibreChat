import http from 'node:http';
import express from 'express';
import request from 'supertest';
import { Socket } from 'node:net';
import type { Request, RequestHandler, Response } from 'express';
import type { AgentRunWorker } from './runs';
import type { RunSlots } from './slots';
import { createAgentRunConcurrency, createAgentRunRateLimiters } from './runs';
import { createRunSlots } from './slots';

type Principal = { apiKeyId?: string; user?: { id: string } };

const workers = new WeakMap<Request, { userId: string; responseId: string }>();
const worker: AgentRunWorker = (req) => workers.get(req);

/** Stands in for remote auth: the user, an optional key, and an optional worker admission. */
const authenticate: RequestHandler = (req, _res, next) => {
  const userId = req.get('x-test-user') ?? 'user-1';
  const principal: Principal = { user: { id: userId } };
  const key = req.get('x-test-key');
  if (key) principal.apiKeyId = key;
  Object.assign(req, principal);
  const responseId = req.get('x-test-worker');
  if (responseId) workers.set(req, { userId, responseId });
  next();
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((done) => setTimeout(done, 10));
  }
}

describe('createAgentRunConcurrency', () => {
  let slots: RunSlots;
  let errors: unknown[];

  beforeEach(() => {
    slots = createRunSlots();
    errors = [];
  });

  /** Slots `owner` holds now, read by taking and returning one more. */
  async function held(owner = 'user-1'): Promise<number> {
    const id = `probe-${Math.random()}`;
    const probe = await slots.acquire(owner, id, 'probe', 1000, 60_000);
    await slots.release(owner, id, 'probe');
    return probe.held - 1;
  }

  function build(options: {
    max?: string;
    lease?: string;
    handler?: RequestHandler;
    between?: RequestHandler;
  }) {
    const concurrency = createAgentRunConcurrency({
      slots,
      max: options.max ?? '1',
      lease: options.lease,
      onError: (error) => errors.push(error),
      worker,
    });
    const app = express();
    app.use(authenticate);
    app.post(
      '/runs',
      concurrency.admit,
      options.between ?? ((_req, _res, next) => next()),
      concurrency.run(
        options.handler ??
          ((_req, res) => {
            res.json({ ok: true });
          }),
      ),
    );
    return { app, concurrency };
  }

  it('lets a run start under the limit and frees its slot when it succeeds', async () => {
    const { app } = build({});

    await request(app).post('/runs').expect(200);
    await request(app).post('/runs').expect(200);

    expect(await slots.acquire('user-1', 'next', 'probe', 1, 60_000)).toEqual({
      ok: true,
      held: 1,
    });
  });

  it('refuses a run over the limit with an OpenAI 429 and Retry-After, and starts nothing', async () => {
    const running = deferred();
    const release = deferred();
    const handler = jest.fn(async (_req: Request, res: Response) => {
      running.resolve();
      await release.promise;
      res.json({ ok: true });
    });
    const { app } = build({ handler });

    const first = request(app)
      .post('/runs')
      .then((response) => response);
    await running.promise;
    const refused = await request(app).post('/runs').expect(429);
    release.resolve();
    await first;

    expect(handler).toHaveBeenCalledTimes(1);
    expect(refused.headers['retry-after']).toBe('5');
    expect(refused.body).toEqual({
      error: {
        message: 'Too many agent runs in progress (limit 1). Retry after one finishes.',
        type: 'rate_limit_error',
        param: null,
        code: 'concurrent_runs_exceeded',
      },
    });
  });

  it('counts runs per user', async () => {
    const release = deferred();
    const { app } = build({
      handler: async (req, res) => {
        if (req.get('x-test-user') === 'user-1') await release.promise;
        res.json({ ok: true });
      },
    });

    const first = request(app)
      .post('/runs')
      .set('x-test-user', 'user-1')
      .then((r) => r);
    await waitFor(async () => (await held('user-1')) === 1);
    const other = await request(app).post('/runs').set('x-test-user', 'user-2');
    release.resolve();
    await first;

    expect(other.status).toBe(200);
  });

  it('frees the slot when the run fails', async () => {
    const { app } = build({
      handler: async () => {
        throw new Error('provider failed');
      },
    });

    await request(app).post('/runs').expect(500);

    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('frees the slot when the client disconnects and the run is cancelled', async () => {
    const started = deferred();
    const settled = deferred();
    const { app } = build({
      handler: async (_req, res) => {
        started.resolve();
        await new Promise<void>((done) => res.once('close', () => done()));
        // The run observes the disconnect, aborts, and settles afterwards.
        await new Promise((done) => setTimeout(done, 50));
        settled.resolve();
      },
    });
    const server = http.createServer(app).listen(0);
    const address = server.address();
    if (address == null || typeof address === 'string') throw new Error('server not listening');
    const { port } = address;
    const controller = new AbortController();

    const pending = fetch(`http://127.0.0.1:${port}/runs`, {
      method: 'POST',
      signal: controller.signal,
    }).catch(() => undefined);
    await started.promise;
    expect(await held()).toBe(1);
    controller.abort();
    await pending;
    await settled.promise;

    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
    server.close();
  });

  it.each<[string, (res: Response) => void]>([
    [
      'streamed',
      (res) => {
        res.write('data: Hello\n\n');
        res.end('data: [DONE]\n\n');
      },
    ],
    ['JSON', (res) => void res.json({ ok: true })],
  ])('accepts the next run while a finished %s answer still saves files', async (_kind, answer) => {
    const saving = deferred();
    const settled = deferred();
    const release = jest.spyOn(slots, 'release');
    let runs = 0;
    const { app } = build({
      handler: async (_req, res) => {
        answer(res);
        if (++runs > 1) return;
        await saving.promise;
        settled.resolve();
      },
    });

    await request(app).post('/runs').expect(200);
    await waitFor(() => release.mock.calls.length === 1);
    await request(app).post('/runs').expect(200);
    await waitFor(() => release.mock.calls.length === 2);

    saving.resolve();
    await settled.promise;
    await new Promise((done) => setTimeout(done, 20));
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('holds the slot of a client that left early until its run settles', async () => {
    const started = deferred();
    const left = deferred();
    const settle = deferred();
    const release = jest.spyOn(slots, 'release');
    const { app } = build({
      handler: async (_req, res) => {
        res.write('data: Hel');
        started.resolve();
        await new Promise<void>((done) => res.once('close', () => done()));
        // The run still ends its answer, which nobody receives.
        res.end('lo\n\n');
        left.resolve();
        await settle.promise;
      },
    });
    const server = http.createServer(app).listen(0);
    const address = server.address();
    if (address == null || typeof address === 'string') throw new Error('server not listening');
    const client = http.request({ port: address.port, path: '/runs', method: 'POST' });
    client.on('error', () => undefined);
    client.end();
    await started.promise;
    client.destroy();
    await left.promise;
    await new Promise((done) => setTimeout(done, 20));

    expect(release).not.toHaveBeenCalled();
    await request(app).post('/runs').expect(429);

    settle.resolve();
    await waitFor(() => release.mock.calls.length > 0);
    await new Promise((done) => setTimeout(done, 20));
    expect(release).toHaveBeenCalledTimes(1);
    expect(await held()).toBe(0);
    server.close();
  });

  type Step = 'finish' | 'close' | 'error' | 'settle' | 'fail';
  it.each<{ steps: Step[] }>([
    { steps: ['finish', 'close', 'settle'] },
    { steps: ['finish', 'settle', 'close'] },
    { steps: ['settle', 'finish', 'close'] },
    { steps: ['close', 'settle'] },
    { steps: ['error', 'close', 'settle'] },
    { steps: ['finish', 'error', 'close', 'fail'] },
    { steps: ['error', 'close', 'fail'] },
    { steps: ['fail', 'finish', 'close'] },
  ])('frees the slot exactly once for $steps', async ({ steps }) => {
    const started = deferred();
    const ended = deferred();
    const release = jest.spyOn(slots, 'release');
    const { app } = build({
      handler: async () => {
        started.resolve();
        await ended.promise;
        if (steps.includes('fail')) throw new Error('run failed');
      },
    });
    // Without a server behind it, the response emits only what this test makes it emit.
    const req = new http.IncomingMessage(new Socket());
    Object.assign(req, { method: 'POST', url: '/runs' });
    const res = new http.ServerResponse(req);
    res.on('error', () => undefined);
    app(req, res);
    await started.promise;
    expect(release).not.toHaveBeenCalled();

    for (const step of steps) {
      if (step === 'settle' || step === 'fail') ended.resolve();
      else if (step === 'error') res.emit('error', new Error('socket failed'));
      else res.emit(step);
      await new Promise((done) => setTimeout(done, 5));
    }

    expect(release).toHaveBeenCalledTimes(1);
    expect(await held()).toBe(0);
  });

  it('frees the slot when a step before the run answers the request itself', async () => {
    const { app } = build({
      between: (_req, res) => {
        res.status(400).json({ error: 'invalid' });
      },
    });

    await request(app).post('/runs').expect(400);

    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('keeps a background response in its slot after the admitting request ends', async () => {
    const { app, concurrency } = build({
      handler: async (req, res) => {
        await concurrency.transfer(req, 'resp_1');
        res.status(202).json({ id: 'resp_1', status: 'queued' });
      },
    });

    await request(app).post('/runs').expect(202);

    expect(await held()).toBe(1);
    await request(app).post('/runs').expect(429);
  });

  it('does not count a background worker twice and frees the slot when the run settles', async () => {
    const enrolled = deferred();
    const finish = deferred();
    const { app, concurrency } = build({
      handler: async (req, res) => {
        if (!req.get('x-test-worker')) {
          await concurrency.transfer(req, 'resp_1');
          res.status(202).json({ id: 'resp_1', status: 'queued' });
          return;
        }
        // Like the worker transport: acknowledged at enrollment, then executed to the end.
        res.status(202).json({ id: 'resp_1', status: 'in_progress' });
        enrolled.resolve();
        await finish.promise;
      },
    });

    await request(app).post('/runs').expect(202);
    const work = request(app)
      .post('/runs')
      .set('x-test-worker', 'resp_1')
      .then((r) => r);
    await enrolled.promise;
    await new Promise((done) => setTimeout(done, 20));

    expect(await held()).toBe(1);
    await request(app).post('/runs').expect(429);
    finish.resolve();
    await work;
    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('makes a worker resuming a paused run wait while the user is at the limit', async () => {
    const release = deferred();
    const { app } = build({
      handler: async (req, res) => {
        if (!req.get('x-test-worker')) await release.promise;
        res.status(202).json({ ok: true });
      },
    });

    const foreground = request(app)
      .post('/runs')
      .then((r) => r);
    await waitFor(async () => (await held()) === 1);
    const refused = await request(app).post('/runs').set('x-test-worker', 'resp_paused');
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('concurrent_runs_exceeded');
    release.resolve();
    await foreground;
    await waitFor(async () => (await held()) === 0);

    await request(app).post('/runs').set('x-test-worker', 'resp_paused').expect(202);
    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('re-checks the limit for a worker whose queued slot lapsed', async () => {
    let clock = 0;
    slots = createRunSlots({ now: () => clock });
    const finish = deferred();
    const { app, concurrency } = build({
      lease: '60',
      handler: async (req, res) => {
        if (req.get('x-test-queue')) {
          await concurrency.transfer(req, 'resp_1');
          res.status(202).json({ id: 'resp_1', status: 'queued' });
          return;
        }
        await finish.promise;
        res.status(202).json({ ok: true });
      },
    });

    await request(app).post('/runs').set('x-test-queue', '1').expect(202);
    clock = 61_000;
    const running = request(app)
      .post('/runs')
      .then((r) => r);
    await waitFor(async () => (await held()) === 1);

    const refused = await request(app).post('/runs').set('x-test-worker', 'resp_1');
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('concurrent_runs_exceeded');
    finish.resolve();
    await running;
  });

  it('lets a worker keep its own live slot when the user is at the limit', async () => {
    const { app, concurrency } = build({
      handler: async (req, res) => {
        if (req.get('x-test-worker')) return void res.status(202).json({ ok: true });
        await concurrency.transfer(req, 'resp_1');
        res.status(202).json({ id: 'resp_1', status: 'queued' });
      },
    });

    await request(app).post('/runs').expect(202);
    expect(await held()).toBe(1);

    await request(app).post('/runs').set('x-test-worker', 'resp_1').expect(202);
    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('keeps the slot of a running worker when a duplicate worker for its response ends', async () => {
    const enrolled = deferred();
    const finish = deferred();
    const { app, concurrency } = build({
      handler: async (req, res) => {
        if (!req.get('x-test-worker')) {
          await concurrency.transfer(req, 'resp_1');
          return void res.status(202).json({ id: 'resp_1', status: 'queued' });
        }
        if (req.get('x-test-duplicate')) return void res.status(409).json({ ok: false });
        res.status(202).json({ id: 'resp_1', status: 'in_progress' });
        enrolled.resolve();
        await finish.promise;
      },
    });

    await request(app).post('/runs').expect(202);
    const work = request(app)
      .post('/runs')
      .set('x-test-worker', 'resp_1')
      .then((r) => r);
    await enrolled.promise;
    // A redelivery loses the provider-start claim and ends while the first worker still runs.
    await request(app)
      .post('/runs')
      .set('x-test-worker', 'resp_1')
      .set('x-test-duplicate', '1')
      .expect(409);

    expect(await held()).toBe(1);
    await request(app).post('/runs').expect(429);
    finish.resolve();
    await work;
    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('frees the admitting slot when the worker finished before the hand-over', async () => {
    const queued = deferred();
    const handOver = deferred();
    const { app, concurrency } = build({
      handler: async (req, res) => {
        if (req.get('x-test-worker')) return void res.status(202).json({ ok: true });
        queued.resolve();
        await handOver.promise;
        await concurrency.transfer(req, 'resp_1');
        res.status(202).json({ id: 'resp_1', status: 'queued' });
      },
      max: '2',
    });

    const admitting = request(app)
      .post('/runs')
      .then((r) => r);
    await queued.promise;
    // The worker picks the response up and settles before the admitting request hands over.
    await request(app).post('/runs').set('x-test-worker', 'resp_1').expect(202);
    await waitFor(async () => (await held()) === 1);
    handOver.resolve();
    await admitting;

    expect(await held()).toBe(0);
  });

  it('holds a paused response again when its resumed worker takes it after the release mark', async () => {
    const { app } = build({
      handler: async (_req, res) => {
        res.status(202).json({ ok: true });
      },
    });

    await request(app).post('/runs').set('x-test-worker', 'resp_paused').expect(202);
    await waitFor(async () => (await held()) === 0);
    const finish = deferred();
    const resumed = build({
      handler: async (_req, res) => {
        res.status(202).json({ ok: true });
        await finish.promise;
      },
    });
    const work = request(resumed.app)
      .post('/runs')
      .set('x-test-worker', 'resp_paused')
      .then((r) => r);

    await waitFor(async () => (await held()) === 1);
    expect(await held()).toBe(1);
    finish.resolve();
    await work;
    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  });

  it('releases a cancelled background response that never reached a worker', async () => {
    const { app, concurrency } = build({
      handler: async (req, res) => {
        await concurrency.transfer(req, 'resp_1');
        res.status(202).json({ id: 'resp_1' });
      },
    });
    await request(app).post('/runs').expect(202);

    await concurrency.release('user-1', 'resp_1');

    expect(await held()).toBe(0);
  });

  it('renews the slot of a long run so it does not lapse mid-run', async () => {
    const running = deferred();
    const release = deferred();
    const { app } = build({
      lease: '2',
      handler: async (_req, res) => {
        running.resolve();
        await release.promise;
        res.json({ ok: true });
      },
    });

    const long = request(app)
      .post('/runs')
      .then((r) => r);
    await running.promise;
    await new Promise((done) => setTimeout(done, 3500));

    expect(await held()).toBe(1);
    release.resolve();
    await long;
    await waitFor(async () => (await held()) === 0);
    expect(await held()).toBe(0);
  }, 10_000);

  it('lets runs through and reports the error when the slot store fails', async () => {
    slots = {
      acquire: async () => {
        throw new Error('store down');
      },
      adopt: async () => undefined,
      transfer: async () => undefined,
      release: async () => undefined,
      count: async () => 0,
    };
    const { app } = build({});

    await request(app).post('/runs').expect(200);

    expect(errors).toEqual([new Error('store down')]);
  });
});

describe('createAgentRunRateLimiters', () => {
  function build(options: { user?: string; key?: string }) {
    const app = express();
    app.use(authenticate);
    app.post(
      '/runs',
      ...createAgentRunRateLimiters({
        user: { max: options.user ?? '40' },
        key: { max: options.key ?? '40' },
        worker,
      }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    return app;
  }

  const send = async (app: express.Express, headers: Record<string, string>) =>
    (await request(app).post('/runs').set(headers)).status;

  it('defaults to 40 runs per minute per user and per key', async () => {
    const app = express();
    app.use(authenticate);
    app.post('/runs', ...createAgentRunRateLimiters({ user: {}, key: {}, worker }), (_req, res) => {
      res.json({ ok: true });
    });

    const response = await request(app).post('/runs').set('x-test-key', 'key-1').expect(200);

    expect(response.headers['x-ratelimit-limit']).toBe('40');
  });

  it('answers a user over budget with an OpenAI 429 and Retry-After, across keys', async () => {
    const app = build({ user: '2' });
    await send(app, { 'x-test-key': 'key-1' });
    await send(app, { 'x-test-key': 'key-2' });

    const limited = await request(app).post('/runs').set('x-test-key', 'key-3').expect(429);

    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(limited.body).toEqual({
      error: {
        message: 'Agent run rate limit exceeded.',
        type: 'rate_limit_error',
        param: null,
        code: 'rate_limit_exceeded',
      },
    });
    expect(await send(app, { 'x-test-user': 'user-2', 'x-test-key': 'key-9' })).toBe(200);
  });

  it('limits each key on its own and leaves callers without a key to the user bucket', async () => {
    const app = build({ key: '1' });

    const statuses = [
      await send(app, { 'x-test-key': 'key-1' }),
      await send(app, { 'x-test-key': 'key-1' }),
      await send(app, { 'x-test-key': 'key-2' }),
      await send(app, {}),
      await send(app, {}),
    ];

    expect(statuses).toEqual([200, 429, 200, 200, 200]);
  });

  it('does not count a background worker re-entering the route', async () => {
    const app = build({ user: '1', key: '1' });
    await send(app, { 'x-test-key': 'key-1' });

    expect(await send(app, { 'x-test-key': 'key-1', 'x-test-worker': 'resp_1' })).toBe(200);
    expect(await send(app, { 'x-test-key': 'key-1' })).toBe(429);
  });
});
