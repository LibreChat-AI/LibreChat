/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by the spec of each store. */
import express from 'express';
import request from 'supertest';
import { once } from 'node:events';
import type { RequestHandler } from 'express';
import type { Server } from 'node:http';
import type { LimiterDependencies } from '../limiter';
import { createAdminRefreshLimiter, createLoginLimiter } from '~/auth/rateLimits';
import { removePorts } from '~/utils/ports';

type Stores = LimiterDependencies['limiterCache'];

const PANEL = '198.51.100.4';
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The renewal limit of the admin panel beside the sign-in limit, over the stores of one spec. */
export function describeRenewals(name: string, createStores: () => Stores): void {
  describe(`admin panel session renewals (${name})`, () => {
    const servers: Server[] = [];
    let tried = 0;

    async function start(env: NodeJS.ProcessEnv = {}): Promise<Server> {
      const deps = {
        env,
        removePorts,
        limiterCache: createStores(),
        logViolation: jest.fn(),
        isOAuthNavigation: () => false,
        redirectOAuthFailure: () => undefined,
      };
      const answer: RequestHandler = (req, res) => {
        tried++;
        setTimeout(() => res.status(req.body.status).json({}), req.body.delay ?? 0);
      };
      const app = express();
      app.set('trust proxy', 1);
      app.use(express.json());
      app.post('/renew', createAdminRefreshLimiter(deps), answer);
      app.post('/login', createLoginLimiter(deps), answer);
      const server = app.listen(0);
      servers.push(server);
      await once(server, 'listening');
      return server;
    }

    const post = async (server: Server, path: string, status: number, ip = PANEL, delay = 0) => {
      const sent = request(server).post(path).set('X-Forwarded-For', ip).send({ status, delay });
      return (await sent).status;
    };
    async function repeat(times: number, send: () => Promise<number>): Promise<number[]> {
      const statuses: number[] = [];
      for (let i = 0; i < times; i++) {
        statuses.push(await send());
      }
      return statuses;
    }
    const all = (status: number, times: number): number[] => Array<number>(times).fill(status);

    beforeEach(() => {
      tried = 0;
    });

    afterEach(() => {
      servers.splice(0).forEach((server) => server.close());
    });

    it('lets any number of successful renewals through', async () => {
      const server = await start();
      expect(await repeat(30, () => post(server, '/renew', 200))).toEqual(all(200, 30));
      expect(await repeat(7, () => post(server, '/renew', 401))).toEqual(all(401, 7));
    });

    it.each([400, 401, 403])('refuses an address after 7 answers of %i', async (status) => {
      const server = await start();
      expect(await repeat(7, () => post(server, '/renew', status))).toEqual(all(status, 7));
      const refused = await request(server)
        .post('/renew')
        .set('X-Forwarded-For', PANEL)
        .send({ status: 200 });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(290);
      expect(refused.body).toEqual({
        message: 'Too many failed session renewals, please try again after 5 minutes.',
      });
      expect(await post(server, '/renew', 200, '198.51.100.5')).toBe(200);
      expect(tried).toBe(8);
    });

    it.each([500, 502, 503])('does not count an answer of %i', async (status) => {
      const server = await start();
      expect(await repeat(10, () => post(server, '/renew', status))).toEqual(all(status, 10));
      expect(await post(server, '/renew', 200)).toBe(200);
    });

    it('lets no more than 7 of many refused renewals at the same moment through', async () => {
      const server = await start();
      const statuses = await Promise.all(
        Array.from({ length: 40 }, () => post(server, '/renew', 401, PANEL, 200)),
      );
      expect(statuses.filter((status) => status === 401)).toHaveLength(7);
      expect(statuses.filter((status) => status === 429)).toHaveLength(33);
      expect(tried).toBe(7);
    });

    it('counts none of many successful renewals at the same moment, whether let through or not', async () => {
      const server = await start();
      const statuses = await Promise.all(
        Array.from({ length: 40 }, () => post(server, '/renew', 200, PANEL, 200)),
      );
      expect(statuses.filter((status) => status === 200)).toHaveLength(7);
      expect(statuses.filter((status) => status === 429)).toHaveLength(33);
      await pause(100);
      expect(await repeat(8, () => post(server, '/renew', 401))).toEqual([...all(401, 7), 429]);
    });

    it('stays closed until the window ends, however often it is tried', async () => {
      const server = await start();
      await repeat(7, () => post(server, '/renew', 401));
      expect(await repeat(20, () => post(server, '/renew', 200))).toEqual(all(429, 20));
      const together = Array.from({ length: 20 }, () => post(server, '/renew', 401));
      expect(await Promise.all(together)).toEqual(all(429, 20));
      expect(await post(server, '/renew', 200)).toBe(429);
      expect(tried).toBe(7);
    });

    it('lets no more than 7 refused renewals through between successful ones', async () => {
      const server = await start();
      const mixed = Array.from({ length: 60 }, (_, n) => (n % 2 ? 401 : 200));
      const statuses: number[] = [];
      for (let from = 0; from < mixed.length; from += 6) {
        const batch = mixed.slice(from, from + 6);
        statuses.push(
          ...(await Promise.all(batch.map((status) => post(server, '/renew', status)))),
        );
        await pause(20);
      }
      const refused = statuses.filter((status) => status === 401).length;
      expect(refused).toBeGreaterThan(0);
      expect(refused).toBeLessThanOrEqual(7);
    });

    it('counts renewals and sign-ins apart', async () => {
      const server = await start();
      expect(await repeat(8, () => post(server, '/renew', 401))).toEqual([...all(401, 7), 429]);
      expect(await repeat(8, () => post(server, '/login', 200))).toEqual([...all(200, 7), 429]);

      const other = '198.51.100.6';
      await repeat(8, () => post(server, '/login', 404, other));
      expect(await repeat(8, () => post(server, '/renew', 401, other))).toEqual([
        ...all(401, 7),
        429,
      ]);
    });

    it('starts again when the window has ended, with the numbers of the sign-in limit', async () => {
      const server = await start({ LOGIN_MAX: '2', LOGIN_WINDOW: '0.05' });
      expect(await repeat(3, () => post(server, '/renew', 401))).toEqual([401, 401, 429]);
      await pause(3_200);
      expect(await repeat(3, () => post(server, '/renew', 401))).toEqual([401, 401, 429]);
    });
  });
}
