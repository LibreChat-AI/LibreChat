import { randomUUID } from 'crypto';
import type { Browser, Locator, Page } from '@playwright/test';
import { createAgent, cleanupAgent, uniqueAgentName, openAgentBuilder } from '../agents.helpers';
import { closeContext, expect, test } from '../fixtures';
import { NEW_CHAT_PATH, getAccessToken } from '../helpers';
import cleanupUser from '../../../setup/cleanupUser';
import { withMongo } from '../db';
import latvian from '../../../../client/src/locales/lv/translation.json';

/** The default sidebar, the narrowest one (40% of a viewport just past the drawer
 *  breakpoint) and a phone. */
const VIEWPORTS = [
  { width: 1280, height: 860 },
  { width: 769, height: 860 },
  { width: 320, height: 700 },
];

/** Only an admin is offered every footer action, so the footer at its widest needs one. */
async function signInAdmin(browser: Browser, baseURL: string) {
  const user = {
    name: 'Footer Admin',
    email: `footer-admin-${randomUUID().slice(0, 8)}@example.com`,
    password: `Pw-${randomUUID()}`,
  };
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const registered = await context.request.post('/api/auth/register', {
    data: { ...user, confirm_password: user.password },
  });
  expect(registered.ok()).toBeTruthy();
  await withMongo((db) =>
    db.collection('users').updateOne({ email: user.email }, { $set: { role: 'ADMIN' } }),
  );
  const signedIn = await context.request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(signedIn.ok()).toBeTruthy();
  return { user, context, page: await context.newPage() };
}

/** Marketplace v2 adds the publish action, which makes the footer its widest. */
async function enablePublishing(page: Page) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), marketplaceV2: true } });
  });
}

/** How far the button reaches past the panel on either side; the panel clips what does. */
async function overflow(button: Locator, panel: Locator) {
  await button.scrollIntoViewIfNeeded();
  const inner = await button.boundingBox();
  const outer = await panel.boundingBox();
  if (!inner || !outer) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(outer.x - inner.x, inner.x + inner.width - (outer.x + outer.width), 0);
}

test.describe('Agent Builder footer', () => {
  /** Each test signs in its own admin and loads the app once per layout. */
  test.describe.configure({ timeout: 90_000 });

  test('keeps every action inside the side panel @scenario:agent-builder-footer-fits', async ({
    browser,
    baseURL,
  }) => {
    const { user, context, page } = await signInAdmin(browser, baseURL!);
    let agentId: string | undefined;

    try {
      await enablePublishing(page);
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      const name = uniqueAgentName('E2E Footer');
      agentId = (await createAgent(page, await getAccessToken(page), name)).id;

      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
        const form = await openAgentBuilder(page, { navigate: false });
        await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
        await page.getByRole('option', { name }).click();

        const actions = form.getByRole('group', { name: 'Agent actions' });
        for (const action of ['Delete Agent', 'Publish to marketplace', 'Duplicate Agent']) {
          await expect(actions.getByRole('button', { name: action })).toBeVisible();
        }

        const buttons = [
          ...(await actions.getByRole('button').all()),
          form.getByRole('button', { name: 'Save', exact: true }),
        ];
        for (const button of buttons) {
          await expect
            .poll(() => overflow(button, form), { message: `${viewport.width}px: ${button}` })
            .toBeLessThan(1);
        }
      }
    } finally {
      await cleanupAgent(page, agentId);
      await closeContext(context);
      await cleanupUser(user);
    }
  });

  test('keeps long translated labels inside their buttons @scenario:agent-builder-footer-long-labels', async ({
    browser,
    baseURL,
  }) => {
    const { user, context, page } = await signInAdmin(browser, baseURL!);
    let agentId: string | undefined;

    try {
      await context.addCookies([{ name: 'lang', value: 'lv-LV', url: baseURL! }]);
      /** The default panel width, whichever device profile runs this. */
      await page.setViewportSize(VIEWPORTS[0]);
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      const name = uniqueAgentName('E2E Footer');
      agentId = (await createAgent(page, await getAccessToken(page), name)).id;
      await page.reload();

      await page
        .getByRole('button', { name: latvian.com_sidepanel_agent_builder, exact: true })
        .click();
      const form = page.getByRole('form', { name: 'Agent configuration form' });
      await form.getByRole('combobox').first().click();
      await page.getByRole('option', { name }).click();

      for (const label of [latvian.com_ui_advanced, latvian.com_ui_agent_version]) {
        const button = form.getByRole('button', { name: label, exact: true });
        await expect(button).toBeVisible();
        await expect
          .poll(() => button.evaluate((element) => element.scrollWidth - element.clientWidth))
          .toBeLessThan(1);
        await expect.poll(() => overflow(button, form)).toBeLessThan(1);
      }
    } finally {
      await cleanupAgent(page, agentId);
      await closeContext(context);
      await cleanupUser(user);
    }
  });
});
