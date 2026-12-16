import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import cleanupUser from '../../../setup/cleanupUser';
import { inOneProject } from './lint.helpers';
import { withMongo } from '../db';

/**
 * The admin panel signs in through `POST /api/admin/login/local`. When LDAP is configured that
 * route checks the credentials against the directory, as the app's own sign-in does, because a
 * directory user has no local password; otherwise it keeps checking local accounts.
 *
 * LDAP is a process-wide switch that also moves the app's own sign-in, and the mock harness
 * runs one backend with no directory server, so the directory cases live in the route spec
 * (`api/server/routes/admin/auth.ldap.test.js`, Backend Unit Tests). The local cases run against
 * the live backend.
 */

test.describe('admin panel sign-in without a directory', () => {
  test.beforeEach(() => {
    inOneProject();
  });

  test('a local admin signs in to the admin panel and the session works @scenario:admin-login-local-admin-signs-in', async ({
    playwright,
    baseURL,
  }) => {
    const request = await playwright.request.newContext({ baseURL });
    const user = {
      email: `admin-login-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Admin Login',
      password: 'securepassword789',
    };
    try {
      const register = await request.post('/api/auth/register', {
        data: { ...user, confirm_password: user.password },
      });
      expect(register.ok()).toBeTruthy();
      await withMongo((db) =>
        db.collection('users').updateOne({ email: user.email }, { $set: { role: 'ADMIN' } }),
      );

      const login = await request.post('/api/admin/login/local', {
        data: { email: user.email, password: user.password },
      });
      expect(login.status()).toBe(200);
      const { token, user: signedIn } = (await login.json()) as {
        token: string;
        user: { email: string };
      };
      expect(token).toBeTruthy();
      expect(signedIn.email).toBe(user.email);

      const verify = await request.get('/api/admin/verify', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(verify.status()).toBe(200);
    } finally {
      await request.dispose();
      await cleanupUser(user);
    }
  });

  test('a wrong local password is refused without a session @scenario:admin-login-local-wrong-password-refused', async ({
    playwright,
    baseURL,
  }) => {
    const request = await playwright.request.newContext({ baseURL });
    const user = {
      email: `admin-login-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Admin Login Wrong',
      password: 'securepassword789',
    };
    try {
      const register = await request.post('/api/auth/register', {
        data: { ...user, confirm_password: user.password },
      });
      expect(register.ok()).toBeTruthy();
      await withMongo((db) =>
        db.collection('users').updateOne({ email: user.email }, { $set: { role: 'ADMIN' } }),
      );

      const login = await request.post('/api/admin/login/local', {
        data: { email: user.email, password: 'not-the-password' },
      });
      expect(login.status()).toBe(404);
      expect(await login.json()).not.toHaveProperty('token');
    } finally {
      await request.dispose();
      await cleanupUser(user);
    }
  });
});
