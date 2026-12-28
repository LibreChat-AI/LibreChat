import { expect, test } from '@playwright/test';
import type { RunGrantView, TSchedule } from 'librechat-data-provider';
import type { APIRequestContext, Page } from '@playwright/test';
import {
  stage,
  grantOf,
  subscribe,
  SUBSCRIPTIONS,
  undoAfterEach,
  setRuntimeEvents,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getPrimaryE2EUser } from '../../../setup/users.mock';
import { openAutomations } from '../automations.helpers';
import { loginAdmin } from '../content-filters.helpers';
import { uniqueName } from '../helpers';
import { withMongo } from '../db';

const HOUR = 3_600_000;
const LIFETIME = 168;

async function signIn(page: Page): Promise<void> {
  const { email, password } = getPrimaryE2EUser();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByTestId('login-button').click();
  await expect(page.getByTestId('nav-user')).toBeVisible({ timeout: 30_000 });
}

/** Moves a stored grant back in time, as if its owner had made it that long ago. */
async function age(collection: string, field: string, id: string, hours: number): Promise<void> {
  const ms = -hours * HOUR;
  await withMongo(async (db) => {
    const { modifiedCount } = await db.collection(collection).updateOne({ id }, [
      {
        $set: {
          [`${field}.grantedAtMs`]: { $add: [`$${field}.grantedAtMs`, ms] },
          [`${field}.absoluteExpiresAtMs`]: { $add: [`$${field}.absoluteExpiresAtMs`, ms] },
          [`${field}.consents`]: {
            $map: {
              input: { $ifNull: [`$${field}.consents`, []] },
              in: {
                $mergeObjects: [
                  '$$this',
                  {
                    grantedAtMs: { $add: ['$$this.grantedAtMs', ms] },
                    absoluteExpiresAtMs: { $add: ['$$this.absoluteExpiresAtMs', ms] },
                  },
                ],
              },
            },
          },
        },
      },
    ]);
    expect(modifiedCount).toBe(1);
  });
}

/**
 * The owner's own sign-out and sign-in, in the browser, against the running server. Only time is
 * simulated: the stored grants are moved back. Events are turned on for the whole server, so the
 * file runs in the serial project.
 */
test.describe('signing in renews what automations may use', () => {
  const undo = undoAfterEach();

  test('a schedule and a subscription whose tool access ran out have it again after signing out and in, and a withdrawn one does not @scenario:sign-in-renews-automation-access', async ({
    request,
    browser,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const token = await loginAdmin(request);
    const headers = { Authorization: `Bearer ${token}` };
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Sign-in renewal', ['calculator']);
    undo.push(staged.cleanup);

    const override = `/api/admin/config/user/${staged.userId}`;
    undo.push(async (api) => {
      await api.delete(override, { headers });
    });
    const configured = await request.put(override, {
      headers,
      data: { overrides: { interface: { schedules: { mcpConsent: { enabled: true } } } } },
    });
    expect(configured.ok(), await configured.text()).toBe(true);

    const consentPath = (id: string) => `/api/schedules/${encodeURIComponent(id)}/mcp-consent`;
    const read = async (api: APIRequestContext, path: string): Promise<RunGrantView> => {
      const answer = await api.get(path, { headers });
      expect(answer.status(), await answer.text()).toBe(200);
      return answer.json();
    };
    /** The whole agent, as a schedule starts, or the tools named, as an event has to. */
    const allow = async (path: string, tools?: string[]): Promise<RunGrantView> => {
      const view = await read(request, path);
      expect(view.offer?.renewsFromHours).toBe(LIFETIME);
      const confirmed = await request.post(path, {
        headers,
        data: {
          offerDigest: view.offer?.digest,
          expectedRevision: view.revision,
          lifetimeHours: LIFETIME,
          allow: {},
          ...(tools ? { tools } : { everything: true }),
        },
      });
      expect(confirmed.status(), await confirmed.text()).toBe(200);
      return confirmed.json();
    };
    const schedule = async (label: string): Promise<TSchedule> => {
      const created = await request.post('/api/schedules', {
        headers,
        data: {
          name: uniqueName(label),
          prompt: 'Add the numbers up',
          agent_id: staged.agent.id,
          cadence: { frequency: 'daily', hour: 8, minute: 0 },
          timezone: 'UTC',
          target: 'new',
          enabled: true,
          clientRequestId: uniqueName('renewal'),
        },
      });
      expect(created.ok(), await created.text()).toBe(true);
      const made: TSchedule = await created.json();
      undo.push(async (api) => {
        await api.delete(`/api/schedules/${encodeURIComponent(made.id)}`, { headers });
      });
      return made;
    };

    const [ending, stopped, withdrawn] = [
      await schedule('Ends soon'),
      await schedule('Stopped'),
      await schedule('Withdrawn'),
    ];
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
    });
    const grantPath = `${SUBSCRIPTIONS}/${encodeURIComponent(subscription.id)}/grant`;
    for (const { id } of [ending, stopped]) await allow(consentPath(id));
    const { tools: chosen } = await allow(grantPath, ['calculator']);
    expect(chosen.allowed).toEqual(['calculator']);
    const { revision } = await allow(consentPath(withdrawn.id));
    const revoked = await request.delete(consentPath(withdrawn.id), {
      headers,
      data: { expectedRevision: revision },
    });
    expect(revoked.ok(), await revoked.text()).toBe(true);

    await age('schedules', 'mcpConsent', ending.id, LIFETIME - 5);
    await age('schedules', 'mcpConsent', stopped.id, LIFETIME + 48);
    await age('agenteventsubscriptions', 'grant', subscription.id, LIFETIME + 1);
    // What the server records when a run finds its schedule's access has run out.
    await withMongo((db) =>
      db.collection('schedules').updateOne(
        { id: stopped.id },
        {
          $set: {
            enabled: false,
            disabledReason: 'mcp_reauth_required',
            lastRun: {
              status: 'error',
              firedAt: new Date(Date.now() - 24 * HOUR),
              mcp: [
                {
                  server: 'warehouse',
                  status: 'mcp_reauth_required',
                  reason: 'consent_expired',
                },
              ],
            },
          },
          $unset: { nextRunAt: '' },
        },
      ),
    );

    const context = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    undo.push(() => context.close());
    const page = await context.newPage();
    const row = (id: string) => page.locator(`[data-automation-id="${id}"]`);

    // Signed in without the sign-in being seen as one, so the panel shows what had run out.
    const session = await request.storageState();
    await context.addCookies(session.cookies);
    await page.goto('/c/new');
    await openAutomations(page);
    await expect(row(ending.id)).toContainText('Tool access ends soon');
    await expect(row(subscription.id)).toContainText('Tool access expired');
    await expect(row(stopped.id)).toContainText('Failed');
    expect((await grantOf(request, token, subscription.id)).state).toBe('expired');

    await page.getByTestId('nav-user').click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
    await page.waitForURL(/\/login/);
    const signedInAt = Date.now();
    await signIn(page);

    for (const path of [consentPath(ending.id), consentPath(stopped.id), grantPath]) {
      await expect
        .poll(async () => (await read(request, path)).state, { timeout: 30_000 })
        .toBe('active');
      await expect
        .poll(async () => (await read(request, path)).expiresAtMs, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(signedInAt + LIFETIME * HOUR);
    }
    expect((await read(request, grantPath)).tools.allowed).toEqual(['calculator']);
    expect((await read(request, consentPath(withdrawn.id))).state).toBe('revoked');

    await page.reload();
    await openAutomations(page);
    await expect(row(ending.id)).toBeVisible();
    await expect(row(ending.id)).not.toContainText('Tool access');
    await expect(row(subscription.id)).not.toContainText('Tool access');
    const resumed = await request.get(`/api/schedules/${stopped.id}`, { headers });
    expect(await resumed.json()).toMatchObject({ enabled: true });
    await expect(row(stopped.id)).not.toContainText('Failed');
  });
});
