import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { openAccount, routeLinks, seedLinks } from './channel-provider-links.helpers';

test.use({ serviceWorkers: 'block' });

const viewports = [
  ['desktop', { width: 1280, height: 860 }],
  ['mobile', { width: 390, height: 844 }],
] as const;

/** Set to a directory to keep the PR screenshots there as well as on the report. */
const evidence = process.env.E2E_LINKS_EVIDENCE_DIR;

async function shot(page: Page, testInfo: TestInfo, name: string) {
  const body = await page.screenshot();
  await testInfo.attach(name, { body, contentType: 'image/png' });
  if (evidence) await page.screenshot({ path: `${evidence}/${name}.png` });
}

async function axe(page: Page, selector: string) {
  const result = await new AxeBuilder({ page })
    .include(selector)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(result.violations).toEqual([]);
}

const SECTION = '[data-testid="channel-provider-links"]';
const DIALOG = '[data-testid="channel-provider-links-manage"]';

async function start(page: Page, size: { width: number; height: number }) {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.setViewportSize(size);
  const calls = await routeLinks(page, seedLinks());
  const settings = await openAccount(page);
  const section = settings.locator(SECTION);
  await section.scrollIntoViewIfNeeded();
  return { calls, settings, section };
}

test('groups Slack and Discord links into one row per provider @scenario:provider-links-summary', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  for (const [name, size] of viewports) {
    const { section } = await start(page, size);
    const rows = section.getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).getByRole('heading')).toHaveText('Slack');
    await expect(rows.nth(0)).toContainText('2 connections');
    await expect(rows.nth(0)).not.toContainText('attention');
    await expect(rows.nth(0).getByText('Active', { exact: true })).toBeVisible();
    await expect(rows.nth(1).getByRole('heading')).toHaveText('Discord');
    await expect(rows.nth(1)).toContainText('3 connections');
    await expect(rows.nth(1)).toContainText('1 connection needs attention');
    await expect(
      rows.nth(1).getByText('1 connection needs attention', { exact: true }),
    ).toBeVisible();
    await expect(
      rows.nth(1).getByRole('button', { name: 'Manage Discord connections' }),
    ).toBeVisible();
    await expect(section.getByText('Example Guild')).toHaveCount(0);
    await axe(page, SECTION);
    await shot(page, testInfo, `after-summary-${name}`);
  }
});

test('manages Discord links: pages, disconnects one inline by keyboard, and the count drops @scenario:provider-links-manage-disconnect', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  for (const [name, size] of viewports) {
    const { calls, section } = await start(page, size);
    const discord = section.getByRole('listitem').filter({ hasText: 'Discord' });
    const manage = discord.getByRole('button', { name: 'Manage Discord connections' });
    await manage.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Discord connections' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('listitem')).toHaveCount(4);
    await expect(dialog.getByPlaceholder('Filter connections')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Load more' }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('listitem')).toHaveCount(7);
    await expect(dialog.getByRole('button', { name: 'Load more' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Filter connections' }).click();
    const search = dialog.getByPlaceholder('Filter connections');
    await expect(search).toBeFocused();
    await search.fill('no matching channel');
    await expect(dialog.getByRole('button', { name: /^Disconnect all active links/ })).toHaveCount(
      0,
    );
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(search).toBeFocused();
    await expect(dialog.getByText('Discord channel', { exact: true })).toBeVisible();
    await expect(dialog.getByText('#support', { exact: true })).toBeVisible();
    await axe(page, DIALOG);
    await shot(page, testInfo, `after-manage-${name}`);
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, testInfo, `after-manage-${name}-dark`);
    await axe(page, DIALOG);
    await page.emulateMedia({ colorScheme: 'light' });

    const ask = dialog.getByRole('button', { name: /^Disconnect #support, Example Guild/ });
    await ask.focus();
    await page.keyboard.press('Enter');
    const confirm = dialog.getByRole('button', {
      name: /^Confirm disconnecting #support, Example Guild/,
    });
    await expect(confirm).toBeFocused();
    if (name === 'desktop') await shot(page, testInfo, 'after-confirm-desktop');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(ask).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirm).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(
      dialog.getByRole('button', { name: /^Disconnect #general, Design Guild/ }),
    ).toBeFocused();
    expect(calls.revoke).toEqual([{ provider: 'discord', linkId: 'd1', revision: 'd1-r1' }]);
    await expect(dialog.getByRole('listitem').first()).toContainText('Revoked');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(manage).toBeFocused();
    await expect(discord).toContainText('2 connections');
  }
});

test('disconnects every active Discord link after an explicit confirmation @scenario:provider-links-disconnect-all', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  for (const [name, size] of viewports) {
    const { calls, section } = await start(page, size);
    const discord = section.getByRole('listitem').filter({ hasText: 'Discord' });
    await discord.getByRole('button', { name: 'Manage Discord connections' }).click();
    const dialog = page.getByRole('dialog', { name: 'Discord connections' });
    await dialog.getByRole('button', { name: 'Disconnect all active links (3)' }).click();
    const group = dialog.getByRole('group', { name: 'Disconnect all 3 Discord connections?' });
    await expect(group).toBeVisible();
    await expect(group.getByRole('button', { name: 'Disconnect', exact: true })).toBeFocused();
    expect(calls.revokeAll).toEqual([]);
    await axe(page, DIALOG);
    await shot(page, testInfo, `disconnect-all-confirm-${name}`);
    await group.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Discord connections' })).toBeFocused();
    expect(calls.revokeAll).toEqual([{ provider: 'discord', expectedActiveCount: 3 }]);
    await expect(
      dialog.getByRole('button', { name: 'Disconnect all active links (3)' }),
    ).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /^Disconnect / })).toHaveCount(1);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    await expect(discord).toContainText('0 connections');
    await expect(discord.getByText('Inactive', { exact: true })).toBeVisible();
    await expect(section.getByRole('listitem').filter({ hasText: 'Slack' })).toContainText(
      '2 connections',
    );
    await axe(page, SECTION);
  }
});
