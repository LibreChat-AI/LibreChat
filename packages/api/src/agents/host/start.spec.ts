import { Router } from 'express';
import { createServer } from 'node:http';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { RunHostDependencies } from './start';
import { __resetShutdownStateForTests } from '~/app/shutdown';
import { RUN_HANDOVER_PATHS } from './handover';
import { RUN_HOST_UNAVAILABLE } from './client';
import { startRunHost } from './start';

const token = 'service-token-'.repeat(4);
const config = { endpoints: {} } as AppConfig;
const target = { url: 'http://127.0.0.1:1', token };
const settings = {
  tokens: [token],
  host: target,
  web: target,
  queueTimeoutMs: 1000,
  tokenTimeoutMs: 1000,
  ticketGraceMs: 1000,
  programPingMs: 15000,
  programIdleMs: 45000,
  chargeAwayMs: 1000,
  chargeFailedMs: 1000,
};

let steps: string[];
let server: Server | undefined;
let origin: string;
let deps: RunHostDependencies;

const get = async (path: string, headers = {}) =>
  (await fetch(`${origin}${path}`, { headers })).status;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

beforeEach(async () => {
  steps = [];
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const step = (name: string) => async () => void steps.push(name);
  deps = {
    connectCache: step('cache'),
    connectDatabase: step('database'),
    loadConfig: async () => config,
    prepare: step('prepare'),
    readSettings: () => settings,
    programs: () => ({
      router: Router().get('/program', (_req, res) => void res.send('listed')),
      stop: step('stop programs'),
    }),
    mount: (app) => {
      steps.push('mount');
      app.get('/run', (_req, res) => void res.send('ran'));
    },
    open: step('open'),
    close: jest.fn(async () => undefined),
    redis: { useRedis: false, ioredis: null, keyv: null },
    pingDatabase: jest.fn(async () => undefined),
    env: { HOST: '127.0.0.1', PORT: String(port) },
  };
});

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
  __resetShutdownStateForTests();
  jest.restoreAllMocks();
});

describe('startRunHost', () => {
  it('does nothing at all with a secret of the web process, and names it without its value', async () => {
    deps.env = { ...deps.env, JWT_SECRET: 'the-value', OPENID_CLIENT_SECRET: ' ' };
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const failure = await startRunHost(deps).catch((error: Error) => error);
    expect(steps).toEqual([]);
    if (failure instanceof Error) {
      expect(failure.message).toContain('JWT_SECRET');
      expect(failure.message).not.toContain('the-value');
      expect(failure.message).not.toContain('OPENID_CLIENT_SECRET');
    } else expect(exit).toHaveBeenCalledWith(1);
  });

  it('does not take runs with the token for workers, whatever the configuration calls it', async () => {
    const pairing = { allowPrincipalWorkers: true, tokenEnv: 'MY_WORKERS' };
    const environments = [{ id: 'own', type: 'attached', pairing }];
    deps.loadConfig = async () =>
      ({ endpoints: { agents: { statefulCodeSessions: { environments } } } }) as never;
    deps.env = { ...deps.env, MY_WORKERS: 'the-value' };
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const failure = await startRunHost(deps).catch((error: Error) => error);
    expect(steps).not.toContain('mount');
    if (failure instanceof Error) {
      expect(failure.message).toContain('MY_WORKERS');
      expect(failure.message).not.toContain('the-value');
    } else expect(exit).toHaveBeenCalledWith(1);
  });

  it('is alive, but not ready, until everything a run uses is connected', async () => {
    const during: number[] = [];
    deps.open = async () => {
      during.push(await get('/livez'), await get('/readyz'));
    };
    server = await startRunHost(deps);
    expect(during).toEqual([200, 503]);
    expect(await get('/readyz')).toBe(200);
    expect(steps).toEqual(['cache', 'database', 'prepare', 'mount']);
  });

  it.each([true, false])(
    'asks the database for `/readyz` when its check is %s',
    async (database) => {
      deps.loadConfig = async () =>
        ({ config: { server: { readiness: { checks: { database } } } } }) as never;
      server = await startRunHost(deps);
      expect(await get('/readyz')).toBe(200);
      expect(deps.pingDatabase).toHaveBeenCalledTimes(database ? 1 : 0);
    },
  );

  it('lists programs before it is ready, and only for the holder of the service token', async () => {
    const during: number[] = [];
    deps.open = async () => {
      during.push(await get('/program'));
      during.push(await get('/program', { authorization: `Bearer ${token}` }));
    };
    server = await startRunHost(deps);
    expect(during).toEqual([401, 200]);
  });

  it.each(Object.values(RUN_HANDOVER_PATHS))(
    'asks for %s to be sent again while it is still starting',
    async (path) => {
      const ran = jest.fn((_req, res) => void res.send('ran'));
      const send = () =>
        fetch(`${origin}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        });
      const early: Response[] = [];
      deps.mount = (app) => void app.post(path, ran);
      deps.open = async () => void early.push(await send());
      server = await startRunHost(deps);
      expect(early[0].status).toBe(503);
      expect(early[0].headers.get('retry-after')).toBe('1');
      expect(await early[0].json()).toMatchObject(
        path === RUN_HANDOVER_PATHS.chat || path === RUN_HANDOVER_PATHS.handoff
          ? { code: 'SERVER_NOT_READY' }
          : { error: { code: RUN_HOST_UNAVAILABLE } },
      );
      expect(ran).not.toHaveBeenCalled();
      expect((await send()).status).toBe(200);
    },
  );

  it('lets only the holder of the service token reach a run', async () => {
    server = await startRunHost(deps);
    expect(await get('/run')).toBe(401);
    expect(await get('/run', { authorization: `Bearer ${token}` })).toBe(200);
  });

  it.each([
    ['is not configured', { readSettings: () => undefined }],
    ['cannot connect', { connectDatabase: () => Promise.reject(new Error('refused')) }],
  ])('closes what is open and ends the process when it %s', async (_name, broken) => {
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('ended');
    });
    await expect(startRunHost({ ...deps, ...broken })).rejects.toThrow('ended');
    expect(exit).toHaveBeenCalledWith(1);
    expect(deps.close).toHaveBeenCalledTimes(1);
    expect(steps).not.toContain('mount');
  });

  it('stops booting and skips listening and open when SIGTERM arrives before listen', async () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const originalSigterm = process.listeners('SIGTERM');
    process.removeAllListeners('SIGTERM');
    let releasePrepare!: () => void;
    const open = jest.fn(async () => undefined);
    const prepare = () =>
      new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
    try {
      const boot = startRunHost({ ...deps, prepare, open });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      for (const listener of process.listeners('SIGTERM')) {
        listener('SIGTERM');
      }
      releasePrepare();
      server = await boot;
      await new Promise((resolve) => setImmediate(resolve));
      expect(server).toBeUndefined();
      expect(open).not.toHaveBeenCalled();
      expect(deps.close).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      __resetShutdownStateForTests();
      process.removeAllListeners('SIGTERM');
      originalSigterm.forEach((listener) => process.on('SIGTERM', listener));
    }
  });
});
