import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { accountButton } from './ui-scale.helpers';
import { expect, test } from '../fixtures';

/**
 * The GitHub window in Settings > Integrations with both of its parts: the person's own account
 * and the organizations the app is installed on. The mock config has no pull request OAuth app
 * and no suspended install, and its events are off, so what the window reads is answered here.
 */

type Account = { connected: boolean; expired?: boolean; account?: { login: string } };
type Organization = { id: string; name: string; status: 'active' | 'suspended' };

const FLOW = 'pull-request-oauth:e2e:1';
const mona = { login: 'mona-lane' };

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** The PWA service worker serves API GETs itself, which would bypass every `page.route` below. */
test.use({ serviceWorkers: 'block' });

async function mockGitHub(
  page: Page,
  state: { account: Account; organizations: Organization[]; tokens?: boolean },
  manage = true,
) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: { ...config, pullRequestsConnect: 'github', agentEventsEnabled: true },
    });
  });
  /** The server leaves `subscribe` out while its events are off. */
  await page.route('**/api/endpoints', async (route) => {
    const response = await route.fetch();
    const { agents, ...endpoints } = await response.json();
    const capabilities = [...(agents?.capabilities ?? []), 'subscribe'];
    await route.fulfill({ response, json: { ...endpoints, agents: { ...agents, capabilities } } });
  });
  await page.route('**/api/pull-requests/oauth/status', (route) =>
    json(route, { configured: true, provider: 'github', ...state.account }),
  );
  await page.route('**/api/integrations', (route) => json(route, { providers: [], accounts: [] }));
  await page.route('**/api/agents/events/setup/access', (route) =>
    json(route, { read: manage, manage, use: true }),
  );
  await page.route('**/api/agents/events/setup/dead**', (route) =>
    json(route, { letters: [], total: 0 }),
  );
  await page.route('**/api/agents/events/setup/connections**', (route) => {
    const request = route.request();
    if (request.method() === 'PATCH') {
      const id = new URL(request.url()).pathname.split('/').pop();
      const { status } = request.postDataJSON() as Pick<Organization, 'status'>;
      state.organizations = state.organizations.map((one) =>
        one.id === id ? { ...one, status } : one,
      );
      return json(route, {});
    }
    return json(route, {
      configured: true,
      ingress: '',
      tokens: state.tokens === true,
      providers: [{ provider: 'github', configured: true, ingress: '' }],
      connections: state.organizations.map(({ id, name, status }) => ({
        id,
        status,
        provider: 'github',
        installation: '1',
        createdBy: 'e2e',
        account: { id: '1', name },
        ...(status === 'suspended' && { operatorSuspended: true }),
      })),
    });
  });
}

async function openGitHub(page: Page) {
  await page.goto('/c/new', { timeout: 10000 });
  await (await accountButton(page)).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: /Settings/i });
  await settings.getByRole('tab', { name: 'Integrations' }).click();
  const row = settings.getByTestId('integration-github');
  await row.focus();
  await page.keyboard.press('Enter');
  const github = page.getByRole('dialog', { name: 'GitHub', exact: true });
  await expect(github).toBeVisible();
  return { github, settings, row };
}

/** Moves on with Tab until the named button has focus, as someone without a mouse does. */
async function tabTo(page: Page, name: string) {
  const button = page.getByRole('button', { name, exact: true });
  await expect(button).toBeVisible();
  for (let i = 0; i < 12; i++) {
    if (await button.evaluate((node) => node === document.activeElement)) return button;
    await page.keyboard.press('Tab');
  }
  await expect(button).toBeFocused();
  return button;
}

/** Colors are measured once the window has settled, not while a button changes its look. */
const accessible = async (page: Page) => {
  const moving = () =>
    page
      .getByTestId('integration-dialog-github')
      .evaluate(
        (node) =>
          node
            .getAnimations({ subtree: true })
            .filter((one) => one.effect?.getComputedTiming().iterations !== Infinity).length,
      );
  await expect.poll(moving).toBe(0);
  const { violations } = await new AxeBuilder({ page })
    .include('[data-testid="integration-dialog-github"]')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze();
  expect(violations).toEqual([]);
};

test.describe('the GitHub window', () => {
  test('connecting and disconnecting an account with the keyboard alone @scenario:integration-window-connect', async ({
    page,
    context,
    baseURL,
  }) => {
    const state = {
      account: { connected: false } as Account,
      organizations: [{ id: 'c1', name: 'acme-robotics', status: 'active' }] as Organization[],
    };
    await mockGitHub(page, state);
    await page.route('**/api/pull-requests/oauth/connect', (route) =>
      json(route, { url: 'https://github.test/authorize', flowId: FLOW, expiresInSeconds: 600 }),
    );
    await page.route('**/api/pull-requests/oauth', (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      state.account = { connected: false };
      return route.fulfill({ status: 204 });
    });
    /** GitHub's page waits for its reader, then returns to the page a finished sign-in lands on. */
    let approve: () => void = () => undefined;
    const approved = new Promise<void>((resolve) => (approve = resolve));
    await context.route('https://github.test/**', async (route) => {
      await approved;
      const back = new URL('/oauth/success', baseURL);
      back.searchParams.set('serverName', 'GitHub');
      back.searchParams.set('flow', FLOW);
      await route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><script>location.replace(${JSON.stringify(back.href)})</script>`,
      });
    });
    const { github, settings, row } = await openGitHub(page);

    await expect(github.getByText('Connect your account to follow pull requests')).toBeVisible();
    await accessible(page);
    await tabTo(page, 'Connect GitHub');
    await page.keyboard.press('Enter');
    await expect(github.getByText('Finish signing in on GitHub')).toBeVisible();
    await expect(github.getByRole('button', { name: 'Start again' })).toBeVisible();
    await accessible(page);

    state.account = { connected: true, account: mona };
    approve();
    await expect(github.getByText('mona-lane')).toBeVisible();
    await expect(github.getByText('Your chats can follow pull requests')).toBeVisible();
    await accessible(page);
    await page.bringToFront();

    await tabTo(page, 'Disconnect GitHub');
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('dialog', { name: 'Disconnect GitHub?' });
    await expect(confirm).toBeVisible();
    await tabTo(page, 'Disconnect');
    await page.keyboard.press('Enter');
    await expect(confirm).toBeHidden();
    await expect(github.getByRole('button', { name: 'Connect GitHub' })).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(github).toBeHidden();
    await expect(settings.getByText('acme-robotics')).toBeVisible();
    await expect(row).toBeFocused();
  });

  test('a manager resumes a paused organization with the keyboard @scenario:integration-window-resume', async ({
    page,
  }) => {
    await mockGitHub(page, {
      account: { connected: true, account: mona },
      organizations: [{ id: 'c1', name: 'acme-robotics', status: 'suspended' }],
    });
    const { github } = await openGitHub(page);

    await expect(github.getByText('Paused', { exact: true })).toBeVisible();
    await expect(github.getByText('Resume an organization to follow')).toBeVisible();
    await accessible(page);
    await tabTo(page, 'Resume acme-robotics');
    await page.keyboard.press('Enter');
    await expect(github.getByText('Paused', { exact: true })).toBeHidden();
    await expect(github.getByText('Your chats can follow pull requests')).toBeVisible();
    await expect(github.getByRole('button', { name: 'Manage acme-robotics' })).toBeFocused();
  });

  test('a member sees what is there and what is missing, without the buttons of an admin @scenario:integration-window-member', async ({
    page,
  }) => {
    await mockGitHub(
      page,
      { account: { connected: false, expired: true, account: mona }, organizations: [] },
      false,
    );
    const { github } = await openGitHub(page);

    await expect(github.getByRole('group', { name: 'GitHub' }).getByRole('status')).toHaveText(
      'mona-laneSign-in expired',
    );
    await expect(github.getByText('App not installed')).toBeVisible();
    await expect(github.getByRole('button', { name: 'Reconnect mona-lane' })).toBeVisible();
    await expect(github.getByRole('button', { name: /Install|Add|Link|Manage/ })).toHaveCount(0);
    await accessible(page);
  });

  test('a manager can add an organization from the menu @scenario:integration-window-add', async ({
    page,
  }) => {
    await mockGitHub(page, {
      account: { connected: true, account: mona },
      organizations: [{ id: 'c1', name: 'acme-robotics', status: 'active' }],
      tokens: true,
    });
    const { github } = await openGitHub(page);

    const add = await tabTo(page, 'Add Organizations');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem')).toHaveText([
      'Install on another organization',
      'Link an existing install',
      'Use a token',
    ]);

    /** The token form opens over the menu, and closing it leads back to the entry it came from. */
    const token = page.getByRole('menuitem', { name: 'Use a token' });
    await expect(
      page.getByRole('menuitem', { name: 'Install on another organization' }),
    ).toBeFocused();
    await page.keyboard.press('End');
    await expect(token).toBeFocused();
    await page.keyboard.press('Enter');
    const form = page.getByRole('dialog', { name: 'Connect GitHub with a token' });
    await expect(form).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(form).toBeHidden();
    await expect(token).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(github).toBeVisible();
    await expect(add).toBeFocused();
  });
});
