import express from 'express';
import request from 'supertest';
import type { Store } from 'express-rate-limit';
import type { RequestHandler } from 'express';
import type { DiscordManagementLimitSettings } from './limits';
import { createDiscordManagementLimiters } from './limits';

const settings = (
  readsPerMinute: number,
  writesPerMinute = 30,
  enabled = true,
): DiscordManagementLimitSettings => ({
  enabled,
  management: { readsPerMinute, writesPerMinute },
});

function appFor(limiter: RequestHandler, user?: { id: string; tenantId?: string }) {
  const app = express();
  app.set('trust proxy', true);
  app.use((req, _res, next) => {
    if (user) Object.assign(req, { user });
    next();
  });
  app.all('/route', limiter, (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

const hit = (app: express.Express, path = '/route') =>
  request(app).get(path).set('X-Forwarded-For', '203.0.113.7');

describe('createDiscordManagementLimiters', () => {
  it('counts each user separately even from the same address', async () => {
    const { reads } = createDiscordManagementLimiters({ readSettings: async () => settings(1) });
    const first = await hit(appFor(reads, { id: 'user-a' }));
    const second = await hit(appFor(reads, { id: 'user-b' }));
    const again = await hit(appFor(reads, { id: 'user-a' }));
    expect([first.status, second.status, again.status]).toEqual([200, 200, 429]);
  });

  it('names the bucket within the tenant', async () => {
    const { writes } = createDiscordManagementLimiters({
      readSettings: async () => settings(15, 1),
    });
    const statuses = [];
    for (const tenantId of ['tenant-a', 'tenant-b', undefined, 'tenant-a']) {
      statuses.push((await hit(appFor(writes, { id: 'same', tenantId }))).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('answers a limited request with a stable code and no caching', async () => {
    const { reads } = createDiscordManagementLimiters({ readSettings: async () => settings(1) });
    const app = appFor(reads, { id: 'user-a' });
    await hit(app);
    const limited = await hit(app);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: { code: 'rate_limited' } });
    expect(limited.headers['cache-control']).toBe('no-store');
    expect(limited.headers['retry-after']).toBeDefined();
  });

  it('skips limiting when the ceiling is 0', async () => {
    const { reads } = createDiscordManagementLimiters({ readSettings: async () => settings(0) });
    const app = appFor(reads, { id: 'user-a' });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await hit(app)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
  });

  it('applies a changed ceiling on the next request', async () => {
    let current = 1;
    const { reads } = createDiscordManagementLimiters({
      readSettings: async () => settings(current),
    });
    const app = appFor(reads, { id: 'user-a' });
    expect((await hit(app)).status).toBe(200);
    expect((await hit(app)).status).toBe(429);
    current = 5;
    expect((await hit(app)).status).toBe(200);
  });

  it('fails open when settings cannot be read', async () => {
    const { writes } = createDiscordManagementLimiters({
      readSettings: async () => {
        throw new Error('config outage');
      },
    });
    const app = appFor(writes, { id: 'user-a' });
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await request(app).post('/route')).status);
    expect(statuses).toEqual([200, 200, 200]);
  });

  it('lets a request without a user through to the handler', async () => {
    const readSettings = jest.fn(async () => settings(1));
    const { reads } = createDiscordManagementLimiters({ readSettings });
    const app = appFor(reads);
    expect([(await hit(app)).status, (await hit(app)).status]).toEqual([200, 200]);
    expect(readSettings).not.toHaveBeenCalled();
  });

  it('limits binding reads only when they inspect Discord, sharing the read budget', async () => {
    const { inspect, reads } = createDiscordManagementLimiters({
      readSettings: async () => settings(1),
    });
    const user = { id: 'user-a' };
    const plain = appFor(inspect, user);
    expect([(await hit(plain)).status, (await hit(plain)).status]).toEqual([200, 200]);
    expect((await hit(plain, '/route?inspect=true')).status).toBe(200);
    expect((await hit(plain, '/route?inspect=true')).status).toBe(429);
    expect((await hit(appFor(reads, user))).status).toBe(429);
  });

  it('never limits while Discord is disabled', async () => {
    const { reads, writes, inspect } = createDiscordManagementLimiters({
      readSettings: async () => settings(1, 1, false),
    });
    const user = { id: 'user-a' };
    for (const [limiter, path] of [
      [reads, '/route'],
      [writes, '/route'],
      [inspect, '/route?inspect=true'],
    ] as const) {
      const app = appFor(limiter, user);
      expect([(await hit(app, path)).status, (await hit(app, path)).status]).toEqual([200, 200]);
    }
  });

  it('limits provider link pages only for Discord, sharing the read budget', async () => {
    const { page, reads } = createDiscordManagementLimiters({
      readSettings: async () => settings(1),
    });
    const user = { id: 'user-a' };
    const links = express();
    links.use((req, _res, next) => {
      Object.assign(req, { user });
      next();
    });
    links.get('/links/:provider', page, (_req, res) => {
      res.json({ ok: true });
    });
    expect((await hit(links, '/links/discord')).status).toBe(200);
    expect((await hit(links, '/links/discord')).status).toBe(429);
    expect([
      (await hit(links, '/links/slack')).status,
      (await hit(links, '/links/slack')).status,
    ]).toEqual([200, 200]);
    expect((await hit(appFor(reads, user))).status).toBe(429);
  });

  it('lets requests through when the counter store fails', async () => {
    const failing: Store = {
      increment: async () => {
        throw new Error('store unavailable');
      },
      decrement: async () => undefined,
      resetKey: async () => undefined,
    };
    const { reads } = createDiscordManagementLimiters({
      readSettings: async () => settings(1),
      store: () => failing,
    });
    const app = appFor(reads, { id: 'user-a' });
    expect([(await hit(app)).status, (await hit(app)).status]).toEqual([200, 200]);
  });

  it('keeps reads and writes in separate budgets and stores', async () => {
    const store = jest.fn(() => undefined);
    const { reads, writes } = createDiscordManagementLimiters({
      readSettings: async () => settings(1, 1),
      store,
    });
    const user = { id: 'user-a' };
    expect((await hit(appFor(reads, user))).status).toBe(200);
    expect((await request(appFor(writes, user)).post('/route')).status).toBe(200);
    expect(store.mock.calls).toEqual([['reads'], ['writes']]);
  });
});
