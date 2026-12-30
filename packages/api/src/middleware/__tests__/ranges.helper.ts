/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by the spec of each store. */
import express from 'express';
import request from 'supertest';
import { once } from 'node:events';
import { logger } from '@librechat/data-schemas';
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

export const forwarded = (app: Server, ip: string, status: number): request.Test =>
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

    /** Hold successful sign-ins until the whole batch has passed the limiters or been refused. */
    async function signInTogether(size: number, retries = 0) {
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let remaining = size;
      const arrive = () => {
        if (--remaining === 0) {
          ready.resolve();
        }
      };
      const hold: RequestHandler = async (_req, _res, next) => {
        if (remaining > 0) {
          arrive();
          await release.promise;
        }
        next();
      };
      const deps = createDeps();
      const app = await createApp(createLoginLimiter(deps), createLoginRangeLimiter(deps), hold);
      const batch = Promise.all(
        addresses(size).map(async (ip) => {
          const { status } = await forwarded(app, ip, 200);
          if (status !== 200) {
            arrive();
          }
          return status;
        }),
      );
      let again: number[];
      try {
        await Promise.race([ready.promise, batch]);
        again = await send(app, addresses(retries), 200);
      } finally {
        release.resolve();
      }
      return { app, statuses: await batch, again };
    }

    let warn: jest.SpyInstance;
    beforeEach(() => {
      logViolation.mockClear();
      warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
    });
    afterEach(() => {
      warn.mockRestore();
      closeApps();
    });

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
      ['translated, dotted', (n: number) => `64:ff9b::198.51.100.${n}`],
      ['translated, local use', (n: number) => `64:ff9b:1::c633:64${hex(n).padStart(2, '0')}`],
      ['translated, local use, subnet', (n: number) => `64:ff9b:1:abcd::198.51.100.${n}`],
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

    it.each([
      ['dotted tail', (n: number) => `2001:db8:1:200::10.0.0.${n}`],
      ['upper case', (n: number) => `2001:DB8:1:2${hex(n).padStart(2, '0').toUpperCase()}::1`],
      ['long', (n: number) => `2001:0db8:0001:0200:0000:0000:0000:${hex(n + 1).padStart(4, '0')}`],
      ['zone', (n: number) => `${inRange(n)}%eth0`],
    ])('counts an address by its value, however it is written (%s)', async (_form, address) => {
      const app = await createLogin();
      expect(count(await send(app, addresses(40), 404), 404)).toBe(40);
      expect(count(await send(app, addresses(40, address), 404), 404)).toBe(30);
    });

    it('counts a sign-in until its password has been checked', async () => {
      const { app, statuses } = await signInTogether(100);
      expect(count(statuses, 200)).toBe(70);
      expect(count(statuses, 429)).toBe(30);
      /** Neither the 70 successful tries nor the 30 refused ones stay counted. */
      expect(count(await send(app, addresses(45), 404), 404)).toBe(45);
    });

    it('keeps nothing of many right passwords at the same moment, refused people included', async () => {
      const { app, statuses, again } = await signInTogether(100, 40);
      expect(count(again, 429)).toBe(40);
      expect(count(statuses, 200)).toBe(70);

      expect((await forwarded(app, inRange(200), 200)).status).toBe(200);
      const failed = await send(
        app,
        addresses(80, (n) => inRange(n + 300)),
        404,
      );
      expect(count(failed, 404)).toBe(70);
      expect(logViolation).not.toHaveBeenCalled();
    });

    it('stays closed after 70 failed tries, however often it is tried', async () => {
      const app = await createLogin();
      await send(app, addresses(70), 404);
      const later = await send(
        app,
        addresses(60, (n) => inRange(n + 100)),
        200,
      );
      expect(count(later, 429)).toBe(60);
      expect((await forwarded(app, inRange(200), 200)).status).toBe(429);
    });

    it('logs a refused range once per window, without an address', async () => {
      const app = await createLogin({ LOGIN_WINDOW: '0.05' });
      const refuse = async () => expect(count(await send(app, addresses(80), 404), 429)).toBe(10);
      await refuse();
      expect(warn).toHaveBeenCalledTimes(1);
      const [line] = warn.mock.calls[0];
      expect(line).toMatch(
        /^\[login_limiter\] IPv6 range 2001:db8:1:200::\/56 went over its limit of 70\. Its requests are refused while it is over the limit, until \S+Z at the latest\.$/,
      );

      await send(
        app,
        addresses(80, (n) => inRange(n, '2001:db8:1:3')),
        404,
      );
      expect(warn).toHaveBeenCalledTimes(2);

      await new Promise((resolve) => setTimeout(resolve, 3200));
      await refuse();
      expect(warn).toHaveBeenCalledTimes(3);
    }, 20000);

    it('logs a range once when it fills up again in the same window', async () => {
      const { app, statuses } = await signInTogether(71);
      expect(count(statuses, 429)).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(count(await send(app, addresses(80), 404), 404)).toBe(70);
      expect(warn).toHaveBeenCalledTimes(1);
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
    ])('counts every %s of a range once a factor is set', async (_name, create, max) => {
      const open = await createApp(create(createDeps()));
      expect(count(await send(open, addresses(max + 10), 200), 200)).toBe(max + 10);

      const app = await createApp(create(createDeps({ IPV6_RANGE_ACCOUNT_FACTOR: '10' })));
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

    it('counts only failed steps of a two-factor setup, while the user is not known', async () => {
      const { twoFactorSetupLimiter } = createTwoFactorLimiters(createDeps());
      const app = await createApp(twoFactorSetupLimiter);
      expect(count(await send(app, addresses(210), 200), 200)).toBe(210);
      const failed = await send(
        app,
        addresses(210, (n) => inRange(n + 300)),
        401,
      );
      expect(count(failed, 401)).toBe(200);
    });

    it.each([
      ['2', 14],
      ['1', 7],
      ['', 70],
      ['0.5', 70],
      ['-1', 70],
      ['many', 70],
      ['0', 80],
      ['false', 80],
    ])('with a sign-in factor of %j lets %i of 80 failed sign-ins through', async (factor, max) => {
      const app = await createLogin({ IPV6_RANGE_SIGN_IN_FACTOR: factor });
      expect(count(await send(app, addresses(80), 404), 404)).toBe(max);
    });

    it('keeps the limit of an address while the range is off', async () => {
      const app = await createLogin({ IPV6_RANGE_SIGN_IN_FACTOR: '0' });
      const statuses = await send(
        app,
        addresses(10, () => inRange(0)),
        404,
      );
      expect(count(statuses, 404)).toBe(7);
      expect(logViolation).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['64', '2001:db8:1:200::', '2001:db8:1:201::'],
      ['60', '2001:db8:1:20f::', '2001:db8:1:210::'],
      ['56', '2001:db8:1:2ff::', '2001:db8:1:300::'],
      ['48', '2001:db8:1:ffff::', '2001:db8:2::'],
      ['', '2001:db8:1:2ff::', '2001:db8:1:300::'],
      ['47', '2001:db8:1:2ff::', '2001:db8:1:300::'],
      ['65', '2001:db8:1:2ff::', '2001:db8:1:300::'],
    ])(
      'with a prefix of %j joins the first and separates the second',
      async (prefix, same, other) => {
        const app = await createLogin({
          IPV6_RANGE_PREFIX: prefix,
          IPV6_RANGE_SIGN_IN_FACTOR: '1',
        });
        await send(
          app,
          addresses(7, (n) => `2001:db8:1:200::${hex(n + 1)}`),
          404,
        );
        expect((await forwarded(app, `${same}ff`, 200)).status).toBe(429);
        expect((await forwarded(app, `${other}ff`, 200)).status).toBe(200);
      },
    );
  });
}
