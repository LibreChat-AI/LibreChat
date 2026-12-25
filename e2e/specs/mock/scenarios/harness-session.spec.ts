import { math } from '@librechat/api';
import { expect, test } from '@playwright/test';
import { getBaseE2EEnv } from '../../../setup/env';

const HOUR = 60 * 60 * 1000;

/** The lifetime in milliseconds the harness configures, read the way the server reads it: the
 *  variable accepts arithmetic such as `(1000 * 60 * 60 * 24) * 7`. */
const lifetime = () => math(getBaseE2EEnv().REFRESH_TOKEN_EXPIRY);

/** The lifetime a run that sets no `REFRESH_TOKEN_EXPIRY` of its own gets. */
function defaultLifetime(): number {
  const saved = process.env.REFRESH_TOKEN_EXPIRY;
  delete process.env.REFRESH_TOKEN_EXPIRY;
  try {
    return lifetime();
  } finally {
    if (saved == null) {
      delete process.env.REFRESH_TOKEN_EXPIRY;
    } else {
      process.env.REFRESH_TOKEN_EXPIRY = saved;
    }
  }
}

/** The sign-in a run saves has to outlast the run; see `DEFAULT_REFRESH_TOKEN_EXPIRY` in `setup/env.ts`. */
test.describe('harness sign-in lifetime', () => {
  test('a run that sets no lifetime signs in for longer than a full run takes @scenario:harness-sign-in-outlasts-a-full-run', () => {
    expect(defaultLifetime()).toBeGreaterThanOrEqual(24 * HOUR);
  });

  test('a refresh hands the browser a session that lasts the configured lifetime @scenario:harness-refresh-honors-the-sign-in-lifetime', async ({
    context,
  }) => {
    const response = await context.request.post('/api/auth/refresh');
    expect(response.ok()).toBe(true);

    const cookie = response
      .headersArray()
      .find(
        ({ name, value }) =>
          name.toLowerCase() === 'set-cookie' && value.startsWith('refreshToken='),
      );
    const expires = /;\s*Expires=([^;]+)/i.exec(cookie?.value ?? '')?.[1];
    expect(expires).toBeDefined();

    const remaining = Date.parse(expires ?? '') - Date.now();
    expect(Math.abs(remaining - lifetime())).toBeLessThan(2 * 60 * 1000);
  });
});
