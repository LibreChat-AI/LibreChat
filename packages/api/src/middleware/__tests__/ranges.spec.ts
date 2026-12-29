import { MemoryStore } from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { LimiterDependencies } from '../limiter';
import {
  createLoginLimiter,
  createPasskeyLimiter,
  createRegisterLimiter,
  createLoginRangeLimiter,
  createVerifyEmailLimiter,
  createResetPasswordLimiter,
  createVerifyEmailSubmissionLimiter,
  createResetPasswordSubmissionLimiter,
  createEmailChangeSubmissionIpLimiter,
} from '~/auth/rateLimits';
import { closeApps, createApp, describeRanges, forwarded } from './ranges.helper';
import { createTwoFactorLimiters } from '~/auth/limiter';
import { removePorts } from '~/utils/ports';

describeRanges('in memory', () => () => undefined);

const ADDRESS = '2001:db8:1:2ab::7';
const RANGE = '2001:db8:1:200::/56';

/** Dependencies whose stores write down every count and every take-back, by namespace. */
function createRecorder(env: NodeJS.ProcessEnv = {}) {
  const counts: Record<string, string[]> = {};
  const limiterCache: LimiterDependencies['limiterCache'] = (namespace) => {
    const store = new MemoryStore();
    const list: string[] = (counts[namespace] = []);
    const { increment, decrement } = store;
    store.increment = (key) => {
      list.push(`+${key}`);
      return increment.call(store, key);
    };
    store.decrement = (key) => {
      list.push(`-${key}`);
      return decrement.call(store, key);
    };
    return store;
  };
  const deps = {
    env,
    removePorts,
    limiterCache,
    logViolation: jest.fn(),
    isOAuthNavigation: () => false,
    redirectOAuthFailure: () => undefined,
  };
  return { counts, deps };
}

type Deps = ReturnType<typeof createRecorder>['deps'];

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('one request, one count per limit', () => {
  afterEach(closeApps);

  it.each<[string, string, (deps: Deps) => RequestHandler[]]>([
    ['sign-in', 'login_limiter', (d) => [createLoginLimiter(d), createLoginRangeLimiter(d)]],
    ['registration', 'register_limiter', (d) => [createRegisterLimiter(d)]],
    ['reset request', 'reset_password_limiter', (d) => [createResetPasswordLimiter(d)]],
    [
      'reset',
      'reset_password_submission_limiter',
      (d) => [createResetPasswordSubmissionLimiter(d)],
    ],
    ['verification request', 'verify_email_limiter', (d) => [createVerifyEmailLimiter(d)]],
    [
      'verification',
      'verify_email_submission_limiter',
      (d) => [createVerifyEmailSubmissionLimiter(d)],
    ],
    [
      'email change confirmation',
      'email_change_submission_ip_limiter',
      (d) => [createEmailChangeSubmissionIpLimiter(d)],
    ],
  ])('%s', async (name, namespace, build) => {
    const { counts, deps } = createRecorder({ IPV6_RANGE_ACCOUNT_FACTOR: '10' });
    const app = await createApp(...build(deps));
    await forwarded(app, ADDRESS, 404);
    await forwarded(app, '198.51.100.7', 404);
    await forwarded(app, ADDRESS, 200);
    await settle();
    const success = name === 'sign-in' ? [`+${RANGE}`, `-${RANGE}`] : [`+${RANGE}`];
    expect(counts).toEqual({
      [namespace]: [`+${ADDRESS}`, '+198.51.100.7', `+${ADDRESS}`],
      [`${namespace}_range`]: [`+${RANGE}`, ...success],
    });
  });

  it('two-factor code and setup', async () => {
    const { counts, deps } = createRecorder();
    const { twoFactorTempLimiter, twoFactorSetupLimiter } = createTwoFactorLimiters(deps);
    const identify = (req: Request, _res: Response, next: NextFunction) => {
      Object.assign(req, { user: { id: 'user-1' } });
      next();
    };
    await forwarded(await createApp(identify, twoFactorTempLimiter), ADDRESS, 401);
    await forwarded(await createApp(identify, twoFactorSetupLimiter), ADDRESS, 401);
    await settle();
    expect(counts).toEqual({
      two_factor_temp_limiter: [`+${ADDRESS}`],
      two_factor_temp_user_limiter: ['+user:user-1'],
      two_factor_temp_limiter_range: [`+${RANGE}`],
      two_factor_setup_limiter: [],
      two_factor_setup_user_limiter: ['+user:user-1'],
      two_factor_setup_limiter_range: [],
    });
  });

  it('passkey sign-in counts the address only', async () => {
    const { counts, deps } = createRecorder({ IPV6_RANGE_ACCOUNT_FACTOR: '10' });
    await forwarded(await createApp(createPasskeyLimiter(deps)), ADDRESS, 401);
    expect(counts).toEqual({ passkey_limiter: [`+${ADDRESS}`] });
  });

  it('creates no store for a range that is off', () => {
    const { counts, deps } = createRecorder({ IPV6_RANGE_SIGN_IN_FACTOR: 'false' });
    createLoginRangeLimiter(deps);
    createRegisterLimiter(deps);
    createTwoFactorLimiters(deps);
    expect(Object.keys(counts).filter((namespace) => namespace.endsWith('_range'))).toEqual([]);
  });
});
