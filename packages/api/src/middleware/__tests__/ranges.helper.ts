/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by the spec of each store. */
import express from 'express';
import request from 'supertest';
import { once } from 'node:events';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Server } from 'node:http';
import type { LimiterDependencies } from '../limiter';
import {
  createLoginLimiter,
  createRegisterLimiter,
  createLoginRangeLimiter,
  createVerifyEmailLimiter,
  createResetPasswordLimiter,
  createVerifyEmailSubmissionLimiter,
  createResetPasswordSubmissionLimiter,
  createEmailChangeSubmissionIpLimiter,
} from '~/auth/rateLimits';
import { createTwoFactorLimiters } from '~/auth/limiter';
import { removePorts } from '~/utils/ports';

type Stores = LimiterDependencies['limiterCache'];

/** The nth address of a /56: they differ in the last subnet byte and in the interface part. */
export const inRange = (n: number, range = '2001:db8:1:2'): string =>
  `${range}${(n % 256).toString(16).padStart(2, '0')}::${(n + 1).toString(16)}`;

const hex = (n: number): string => n.toString(16);

const forwarded = (app: Server, ip: string, status: number) =>
  request(app).post('/').set('X-Forwarded-For', ip).send({ status });

/** Sends one request per address, twenty at a time, and returns the statuses in order. */
async function send(app: Server, addresses: string[], status: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let start = 0; start < addresses.length; start += 20) {
    const batch = addresses.slice(start, start + 20);
    const responses = await Promise.all(batch.map((ip) => forwarded(app, ip, status)));
    statuses.push(...responses.map((response) => response.status));
  }
  return statuses;
}

const count = (statuses: number[], status: number): number =>
  statuses.filter((value) => value === status).length;

const addresses = (length: number, address: (n: number) => string = inRange): string[] =>
  Array.from({ length }, (_, n) => address(n));

const servers: Server[] = [];

/** Listens once per app, so a batch of requests shares one server. */
export async function createApp(...limiters: RequestHandler[]): Promise<Server> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.post('/', ...limiters, (req: Request, res: Response) => {
    res.status(req.body.status).json({});
  });
  const server = app.listen(0);
  servers.push(server);
  await once(server, 'listening');
  return server;
}

export const closeApps = (): void => {
  for (const server of servers.splice(0)) {
    server.close();
  }
};

/** The counting rules of the IPv6 range, run against each store the limiters can use. */
export function describeRanges(name: string, stores: () => Stores): void {
  describe(`limits by IPv6 range, ${name}`, () => {
    const logViolation = jest.fn().mockResolvedValue(undefined);

    const createDeps = (env: NodeJS.ProcessEnv = {}) => ({
      env,
      logViolation,
      removePorts,
      limiterCache: stores(),
      isOAuthNavigation: () => false,
      redirectOAuthFailure: () => undefined,
    });

    const createLogin = (env?: NodeJS.ProcessEnv) => {
      const deps = createDeps(env);
      return createApp(createLoginLimiter(deps), createLoginRangeLimiter(deps));
    };

    beforeEach(() => logViolation.mockClear());
    afterEach(closeApps);

    it('lets 200 people of one range sign in', async () => {
      const statuses = await send(await createLogin(), addresses(200), 200);
      expect(count(statuses, 200)).toBe(200);
    });

    it('stops failed sign-ins of one range at ten times the limit, without a violation', async () => {
      const app = await createLogin();
      const statuses = await send(app, addresses(90), 404);
      expect(count(statuses, 404)).toBe(70);
      expect(count(statuses, 429)).toBe(20);

      const refused = await forwarded(app, inRange(200), 200);
      expect(refused.status).toBe(429);
      expect(refused.body).toEqual({
        message: 'Too many login attempts, please try again after 5 minutes.',
      });
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(300);
      expect(logViolation).not.toHaveBeenCalled();

      expect((await forwarded(app, inRange(0, '2001:db8:1:3'), 200)).status).toBe(200);
      expect((await forwarded(app, '198.51.100.4', 200)).status).toBe(200);
    });

    it('keeps the limit of a single address, which adds only its own budget to the range', async () => {
      const app = await createLogin();
      const statuses = await send(
        app,
        addresses(30, () => inRange(0)),
        404,
      );
      expect(count(statuses, 404)).toBe(7);
      expect(logViolation).toHaveBeenCalledTimes(23);

      const others = await send(
        app,
        addresses(70, (n) => inRange(n + 1)),
        404,
      );
      expect(count(others, 404)).toBe(63);
      expect(logViolation).toHaveBeenCalledTimes(23);
    });

    it('describes the limit of the address in the headers', async () => {
      const response = await forwarded(await createLogin(), inRange(0), 200);
      expect(response.headers['x-ratelimit-limit']).toBe('7');
      expect(response.headers['x-ratelimit-remaining']).toBe('6');
    });

    it.each([
      ['plain', (n: number) => `198.51.100.${n}`],
      ['mapped, dotted', (n: number) => `::ffff:198.51.100.${n}`],
      ['mapped, hexadecimal', (n: number) => `::ffff:c633:64${hex(n).padStart(2, '0')}`],
      ['translated', (n: number) => `64:ff9b::c633:64${hex(n).padStart(2, '0')}`],
    ])('gives IPv4 no range (%s)', async (_form, address) => {
      const app = await createLogin();
      const statuses = await send(app, addresses(100, address), 404);
      expect(count(statuses, 404)).toBe(100);

      const single = await send(
        app,
        addresses(8, () => address(0)),
        404,
      );
      expect(count(single, 404)).toBe(6);
    });

    it('does not count server errors as failed tries', async () => {
      const app = await createLogin();
      expect(count(await send(app, addresses(100), 500), 500)).toBe(100);
      expect((await forwarded(app, inRange(100), 200)).status).toBe(200);
    });

    it.each([
      ['registration', createRegisterLimiter, 50],
      ['password reset request', createResetPasswordLimiter, 20],
      ['password reset', createResetPasswordSubmissionLimiter, 20],
      ['verification request', createVerifyEmailLimiter, 20],
      ['verification', createVerifyEmailSubmissionLimiter, 20],
      ['email change confirmation', createEmailChangeSubmissionIpLimiter, 200],
    ])('counts every %s of a range', async (_name, create, max) => {
      const app = await createApp(create(createDeps()));
      const statuses = await send(app, addresses(max + 10), 200);
      expect(count(statuses, 200)).toBe(max);
      expect(count(statuses, 429)).toBe(10);
      expect((await forwarded(app, inRange(0, '2001:db8:1:3'), 200)).status).toBe(200);
      expect(logViolation).not.toHaveBeenCalled();
    });

    it('counts only wrong two-factor codes', async () => {
      const { twoFactorTempLimiter } = createTwoFactorLimiters(createDeps());
      let user = 0;
      const identify = (req: Request, _res: Response, next: NextFunction) => {
        Object.assign(req, { user: { id: `user-${user++}` } });
        next();
      };
      const app = await createApp(identify, twoFactorTempLimiter);
      expect(count(await send(app, addresses(100), 200), 200)).toBe(100);

      const wrong = await send(
        app,
        addresses(80, (n) => inRange(n + 100)),
        401,
      );
      expect(count(wrong, 401)).toBe(70);
      expect(logViolation).not.toHaveBeenCalled();
      const refused = await forwarded(app, inRange(200), 401);
      expect(refused.body).toEqual({
        message: 'Too many verification attempts, please try again after 5 minutes.',
      });
    });

    it.each([
      ['2', 14],
      ['', 70],
      ['0', 70],
      ['many', 70],
    ])('reads the factor %j as a limit of %i', async (factor, max) => {
      const app = await createLogin({ IPV6_RANGE_LIMIT_FACTOR: factor });
      const statuses = await send(app, addresses(max + 5), 404);
      expect(count(statuses, 404)).toBe(max);
    });

    it('follows a factor that is set after the limiter was built', async () => {
      const env: NodeJS.ProcessEnv = {};
      const app = await createLogin(env);
      env.IPV6_RANGE_LIMIT_FACTOR = '2';
      expect(count(await send(app, addresses(20), 404), 404)).toBe(14);
    });
  });
}
