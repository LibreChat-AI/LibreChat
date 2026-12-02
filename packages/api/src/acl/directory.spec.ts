import http from 'node:http';
import { Client } from '@microsoft/microsoft-graph-client';
import type { Dispatcher } from 'undici';
import {
  createGraphClientOptions,
  createDirectoryTokenRunner,
  runDirectoryOperation,
} from './directory';
import { getOpenIdProxyDispatcher } from '~/utils/proxy';

const PROXY_ENV_KEYS = [
  'PROXY',
  'proxy',
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

describe('directory transport cancellation', () => {
  it('settles abort for an uncooperative dependency and ignores its late result', async () => {
    const controller = new AbortController();
    let complete: (value: string) => void = () => undefined;
    const work = runDirectoryOperation(
      controller.signal,
      () =>
        new Promise<string>((resolve) => {
          complete = resolve;
        }),
    );
    const rejected = work.catch((error) => error);
    await Promise.resolve();
    controller.abort(new Error('Directory cancelled'));
    expect(await rejected).toMatchObject({ message: 'Directory cancelled' });
    complete('late');
    await Promise.resolve();
  });

  it('keeps concurrent token budgets separate and preserves the configured fetch transport', async () => {
    const key = Symbol('customFetch');
    const observed: AbortSignal[] = [];
    const transport = jest.fn(async (_url: string, options: RequestInit) => {
      observed.push(options.signal!);
      return new Response('{}');
    });
    const config = { [key]: transport };
    const run = createDirectoryTokenRunner(key);
    const first = new AbortController();
    const second = new AbortController();
    const sdk = new AbortController();
    await Promise.all([
      run(config, first.signal, () =>
        config[key]('https://issuer.example/token', { signal: sdk.signal, method: 'POST' }),
      ),
      run(config, second.signal, () =>
        config[key]('https://issuer.example/token', { method: 'POST' }),
      ),
    ]);
    first.abort();
    expect(observed[0].aborted).toBe(true);
    expect(observed[1].aborted).toBe(false);
    await config[key]('https://issuer.example/unscoped', {});
    expect(transport).toHaveBeenLastCalledWith('https://issuer.example/unscoped', {});
    second.abort();
    expect(observed[1].aborted).toBe(true);
  });

  it('does not send a token request after a cancelled cache lookup resumes', async () => {
    const key = Symbol('customFetch');
    const transport = jest.fn(async (_url: string, _options: RequestInit) => new Response('{}'));
    const config = { [key]: transport };
    const run = createDirectoryTokenRunner(key);
    const controller = new AbortController();
    let complete: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const work = run(config, controller.signal, async () => {
      await blocked;
      return config[key]('https://issuer.example/token', {});
    });
    const rejected = work.catch((error) => error);
    controller.abort(new Error('cancelled'));
    expect(await rejected).toMatchObject({ message: 'cancelled' });
    complete();
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('createGraphClientOptions', () => {
  const savedEnv: Partial<Record<(typeof PROXY_ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const key of PROXY_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of PROXY_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('omits fetchOptions when no proxy is configured and provides the access token', () => {
    const options = createGraphClientOptions('graph-token');
    const done = jest.fn();

    options.authProvider(done);

    expect(done).toHaveBeenCalledWith(null, 'graph-token');
    expect(options).toEqual({ authProvider: expect.any(Function) });
    expect('fetchOptions' in options).toBe(false);
  });

  it('attaches the shared OpenID proxy dispatcher when PROXY is configured', () => {
    process.env.PROXY = 'http://proxy.internal:8080';

    const options = createGraphClientOptions('graph-token');

    expect(options.fetchOptions).toEqual({ dispatcher: getOpenIdProxyDispatcher() });
  });

  it('accepts an explicit dispatcher override', () => {
    const dispatcher = { dispatch: jest.fn() } as unknown as Dispatcher;

    const options = createGraphClientOptions('graph-token', dispatcher);

    expect(options.fetchOptions).toEqual({ dispatcher });
  });

  it('routes Graph SDK HTTPS requests through PROXY and HTTPS_PROXY and honors NO_PROXY', async () => {
    const connects: string[] = [];
    const proxy = http.createServer((_req, res) => {
      res.writeHead(502);
      res.end();
    });
    proxy.on('connect', (req, socket) => {
      connects.push(req.url ?? '');
      socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyAddress = proxy.address();
    if (!proxyAddress || typeof proxyAddress === 'string') {
      throw new Error('Failed to bind local proxy server');
    }
    const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;

    const target = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') {
      throw new Error('Failed to bind local target server');
    }
    const targetBaseUrl = `http://127.0.0.1:${targetAddress.port}/`;

    const dispatchersToClose = new Set<Dispatcher>();
    try {
      process.env.PROXY = proxyUrl;
      const proxyOptions = createGraphClientOptions('graph-token');
      if (proxyOptions.fetchOptions?.dispatcher) {
        dispatchersToClose.add(proxyOptions.fetchOptions.dispatcher);
      }
      const proxiedClient = Client.init(proxyOptions);
      await expect(proxiedClient.api('/me').get()).rejects.toThrow();
      expect(connects).toContain('graph.microsoft.com:443');

      connects.length = 0;
      delete process.env.PROXY;
      process.env.HTTPS_PROXY = proxyUrl;
      const httpsProxyOptions = createGraphClientOptions('graph-token');
      if (httpsProxyOptions.fetchOptions?.dispatcher) {
        dispatchersToClose.add(httpsProxyOptions.fetchOptions.dispatcher);
      }
      const httpsProxiedClient = Client.init(httpsProxyOptions);
      await expect(httpsProxiedClient.api('/me').get()).rejects.toThrow();
      expect(connects).toContain('graph.microsoft.com:443');

      connects.length = 0;
      delete process.env.HTTPS_PROXY;
      process.env.PROXY = proxyUrl;
      process.env.NO_PROXY = '127.0.0.1';
      const bypassOptions = createGraphClientOptions('graph-token');
      if (bypassOptions.fetchOptions?.dispatcher) {
        dispatchersToClose.add(bypassOptions.fetchOptions.dispatcher);
      }
      const bypassClient = Client.init({
        baseUrl: targetBaseUrl,
        ...bypassOptions,
      });
      await expect(bypassClient.api('/me').get()).resolves.toEqual({ ok: true });
      expect(connects).toEqual([]);
    } finally {
      await Promise.all(Array.from(dispatchersToClose, (dispatcher) => dispatcher.close()));
      await new Promise<void>((resolve) => target.close(() => resolve()));
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
