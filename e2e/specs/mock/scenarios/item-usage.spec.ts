import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPrimaryE2EUser } from '../../../setup/users.mock';
import cleanupUser from '../../../setup/cleanupUser';
import { login } from './projects.helpers';
import { withMongo } from '../db';

test('a prompt application becomes limited usage for its owner and disappears on deletion @scenario:usage-prompt-privacy', async ({
  request,
}) => {
  const admin = await login(request, getPrimaryE2EUser());
  const user = {
    name: 'Prompt Owner',
    email: 'prompt-' + randomUUID() + '@example.com',
    password: 'Pw-' + randomUUID(),
  };
  const registration = await request.post('/api/auth/register', {
    data: { ...user, confirm_password: user.password },
  });
  expect(registration.ok()).toBe(true);
  const headers = await login(request, user);
  const id = await withMongo(async (db) =>
    (await db.collection('users').findOne({ email: user.email }))?._id.toString(),
  );
  expect(id).toBeTruthy();
  const path = '/api/admin/config/user/' + id;
  try {
    const created = await request.post('/api/prompts', {
      headers,
      data: {
        prompt: { prompt: 'Describe the document', type: 'text' },
        group: { name: 'Outline' },
      },
    });
    expect(created.ok()).toBe(true);
    const { group } = await created.json();
    const detail = '/api/insights/usage/item?kind=prompt&days=7&itemId=' + group._id;
    expect((await request.get(detail, { headers })).status()).toBe(404);
    const enabled = await request.put(path, {
      headers: admin,
      data: { overrides: { interface: { usageStats: true } } },
    });
    expect(enabled.ok()).toBe(true);
    const url = '/api/prompts/groups/' + group._id;
    expect((await request.post(url + '/use', { headers })).ok()).toBe(true);
    await expect
      .poll(async () => (await request.get(detail, { headers })).json())
      .toEqual({
        itemId: group._id,
        kind: 'prompt',
        name: 'Outline',
        uses: 1,
        users: 1,
        limited: true,
      });
    expect((await request.delete(url, { headers })).ok()).toBe(true);
    expect((await request.get(detail, { headers })).status()).toBe(404);
    expect(
      await withMongo((db) => db.collection('itemusages').countDocuments({ itemId: group._id })),
    ).toBe(0);
  } finally {
    await request.delete(path, { headers: admin });
    await cleanupUser(user);
  }
});
