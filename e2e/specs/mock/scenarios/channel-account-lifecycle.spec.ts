import type { ChannelLinkView } from 'librechat-data-provider';
import { appURL } from '../../../setup/authenticate';
import { openAgentBuilder } from '../agents.helpers';
import { expect, test } from '../fixtures';
import { openSidebar } from './sidebar';

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

const SCENARIO = {
  light: '@scenario:channel-confirmation-and-personal-withdrawal-light',
  dark: '@scenario:channel-confirmation-and-personal-withdrawal-dark',
} as const;

for (const mode of ['light', 'dark'] as const) {
  test(`channel confirmation and personal withdrawal use current state (${mode}) ${SCENARIO[mode]}`, async ({
    page,
    baseURL,
  }) => {
    if (!baseURL) throw new Error('Channel lifecycle requires a configured app URL');
    const ticket = 'Ab_-09'.repeat(8).slice(0, 43);
    let state: ChannelLinkView['state'] = 'pending';
    let accepts = 0;
    let revokes = 0;
    const view = () => ({
      identity: {
        tenantId: '_',
        channelId: 'channel-browser',
        channelRevision: 'channel-revision',
        teamId: 'Workspace T1',
        externalUserId: 'U1',
        agentId: 'Agent browser',
      },
      linkId: 'link-browser',
      revision: 'revision-browser',
      state,
      expiresAtMs: Date.now() + 600_000,
    });
    await page.addInitScript((theme) => localStorage.setItem('color-theme', theme), mode);
    await page.route('**/api/auth/refresh', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue();
    });
    /** The provider-grouped row for this link, in the shape the Settings dialog reads. */
    const item = () => ({
      linkId: 'link-browser',
      revision: state === 'revoked' ? 'revision-revoked' : 'revision-browser',
      scopeType: 'agent',
      agentId: 'Agent browser',
      actorHandle: 'U1',
      state,
      ...(state === 'unavailable' && { reason: 'unknown' }),
      expiresAtMs: Date.now() + 600_000,
    });
    await page.route('**/api/channels/links**', async (route) => {
      const url = new URL(route.request().url());
      const parts = url.pathname.split('/links')[1].split('/').filter(Boolean);
      const method = route.request().method();
      if (url.pathname.endsWith('/accept')) {
        expect(route.request().postDataJSON()).toEqual({ ticket, revision: 'revision-browser' });
        accepts++;
        state = 'accepted';
      }
      if (method === 'GET' && parts[0] === 'summary') {
        const attention = state === 'unavailable' ? 1 : 0;
        const active = state === 'revoked' ? 0 : 1;
        let status = 'inactive';
        if (attention) status = 'attention';
        else if (active) status = 'active';
        return route.fulfill({
          json: {
            providers: [
              {
                provider: 'slack',
                activeCount: active,
                attentionCount: attention,
                totalCount: 1,
                status,
              },
            ],
          },
        });
      }
      if (method === 'GET' && parts[0] === 'slack')
        return route.fulfill({ json: { provider: 'slack', items: [item()], nextCursor: null } });
      if (method === 'DELETE' && parts[0] === 'slack') {
        expect(route.request().postDataJSON()).toEqual({ revision: 'revision-browser' });
        revokes++;
        state = 'revoked';
        return route.fulfill({
          json: { provider: 'slack', linkId: parts[1], state, revision: 'revision-revoked' },
        });
      }
      await route.fulfill({ json: { ok: true, value: view() } });
    });
    await page.goto(`${appURL(baseURL, 'channels/link')}#${ticket}`);
    await page.waitForTimeout(400);
    expect(new URL(page.url()).pathname).toBe(new URL(appURL(baseURL, 'channels/link')).pathname);
    expect(page.url()).not.toContain(ticket);
    await page.getByRole('button', { name: 'Link account', exact: true }).click();
    await expect(page.locator('main img').first()).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator('main img')
          .first()
          .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
      )
      .toBe(true);
    await expect(page.getByRole('status')).toContainText('Back in Slack, confirm this account');
    state = 'active';
    // A real focus transition refetches the active query without remounting the route.
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('status')).toHaveText(
      'Return to Slack and mention the agent to start a conversation.',
    );
    expect(accepts).toBe(1);
    if (process.env.E2E_CHANNEL_VISUAL_PREFIX) {
      await page.screenshot({ path: `${process.env.E2E_CHANNEL_VISUAL_PREFIX}-link-${mode}.png` });
    }
    state = 'unavailable';
    await page.route('**/api/channels/workspaces', (route) =>
      route.fulfill({ json: { configured: false, workspaces: [] } }),
    );
    await page.goto(appURL(baseURL, 'c/new'));
    await openSidebar(page);
    await page.getByTestId('nav-user').filter({ visible: true }).first().click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Integrations', exact: true }).click();
    const section = settings.getByTestId('channel-provider-links');
    await expect(section.getByText('1 connection needs attention', { exact: true })).toBeVisible();
    await section.getByRole('button', { name: 'Manage Slack connections' }).click();
    const manage = page.getByRole('dialog', { name: 'Slack', exact: true });
    const row = manage.getByRole('listitem');
    await expect(row).toContainText('Unavailable');
    await expect(manage.getByRole('button', { name: 'Link account' })).toHaveCount(0);
    if (process.env.E2E_CHANNEL_VISUAL_PREFIX) {
      await page.screenshot({
        path: `${process.env.E2E_CHANNEL_VISUAL_PREFIX}-settings-${mode}.png`,
      });
    }
    await row.getByRole('button', { name: /^Unlink Slack agent/ }).click();
    expect(revokes).toBe(0);
    const confirm = page.getByRole('alertdialog').getByRole('button', { name: 'Unlink' });
    await expect(confirm).toBeVisible();
    await confirm.click();
    await expect(row.getByText('Revoked', { exact: true })).toBeVisible();
    expect(revokes).toBe(1);
    await page.keyboard.press('Escape');
    await expect(manage).not.toBeVisible();
    await expect(section.getByText('Inactive', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.route('**/api/endpoints', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.agents = { ...config.agents, channels: { enabled: true } };
      await route.fulfill({ response, json: config });
    });
    await page.reload();
    const form = await openAgentBuilder(page, { navigate: false });
    await expect(form.getByRole('heading', { name: 'Channels', exact: true })).toBeVisible();
    await expect(form.getByText('Save this agent to set up channels.')).not.toBeVisible();
    await expect(form.getByRole('button', { name: 'Add channel' })).toBeDisabled();
    await form.getByRole('heading', { name: 'Channels', exact: true }).scrollIntoViewIfNeeded();
    if (process.env.E2E_CHANNEL_VISUAL_PREFIX) {
      await page.screenshot({
        path: `${process.env.E2E_CHANNEL_VISUAL_PREFIX}-builder-${mode}.png`,
      });
    }
  });
}
