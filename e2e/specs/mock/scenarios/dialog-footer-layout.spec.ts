import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH, getAccessToken, requestJson, uniqueName } from '../helpers';
import { settle } from './style.helpers';
import { openSidebar } from './sidebar';

/**
 * A dialog lays its header and footer out the same way at every width: the title starts at the
 * same edge as the message under it, and the actions sit in one row at the end, with a gap
 * between them. A phone used to get a centered title and a full-width, glued stack with the
 * primary action on top. "Confirm archive" is a plain OGDialogTemplate, so it shows what the
 * shared primitive draws.
 */
test.describe.configure({ timeout: 120_000 });

const VIEWPORTS = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
};

/** Sub-pixel layout rounds differently between engines, so edges compare within a pixel. */
const EDGE_TOLERANCE = 1;
/** The footer's own spacing; touching buttons would sit closer than any rounding. */
const MIN_GAP = 4;

async function confirmArchive(page: Page): Promise<Locator> {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  /** Mobile keeps the account menu in the drawer. */
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible({
    timeout: 15000,
  });
  await settings.getByRole('tab', { name: 'Data controls' }).click();
  await settings.getByRole('button', { name: 'Archive all chats' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm archive' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found).not.toBeNull();
  return found as NonNullable<typeof found>;
}

test('a confirmation dialog on a phone lays out like desktop @scenario:dialog-layout-phone-matches-desktop', async ({
  page,
}) => {
  for (const viewport of Object.values(VIEWPORTS)) {
    await page.setViewportSize(viewport);
    const dialog = await confirmArchive(page);
    await settle(dialog);

    const surface = await box(dialog);
    const title = await box(dialog.getByRole('heading', { name: 'Confirm archive' }));
    const message = await box(dialog.getByText('Are you sure you want to archive').first());
    const cancel = await box(dialog.getByRole('button', { name: 'Cancel' }));
    const archive = await box(dialog.getByRole('button', { name: 'Archive', exact: true }));

    /** The header starts where the message does, rather than centering over it. */
    expect(Math.abs(title.x - message.x)).toBeLessThanOrEqual(EDGE_TOLERANCE);

    /** One row: the actions share a line, in order, with space between them. */
    expect(Math.abs(cancel.y - archive.y)).toBeLessThanOrEqual(EDGE_TOLERANCE);
    expect(archive.x - (cancel.x + cancel.width)).toBeGreaterThanOrEqual(MIN_GAP);

    /** The row ends at the content edge the header starts from, and is not stretched. */
    const startInset = message.x - surface.x;
    const endInset = surface.x + surface.width - (archive.x + archive.width);
    expect(Math.abs(endInset - startInset)).toBeLessThanOrEqual(EDGE_TOLERANCE);
    expect(archive.width).toBeLessThan(surface.width / 2);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
});

const WIDE_VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 600, height: 700 },
];

const LONG_CODE_LINE =
  'curl -sS "https://api.example.com/v1/projects/alpha/deployments/2027-01/status?verbose=true&include=logs,metrics" | jq ".items[].summary"';
const LONG_URL =
  'https://docs.example.com/platform/releases/2027/01/continuous-delivery-verification-checklist-without-spaces-in-the-segment';

test('a skill dialog with wide preview content keeps its width and Save reachable @scenario:dialog-wide-content-stays-inside-viewport', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const token = await getAccessToken(page);
  const created = await requestJson<{ _id: string }>(page, {
    path: '/api/skills',
    token,
    method: 'POST',
    body: {
      name: uniqueName('dialog-width'),
      description: 'Verifies dialog bounds when previewing wide markdown content.',
      body: [
        '---',
        `homepage: ${LONG_URL}`,
        '---',
        '',
        '# Wide Content Check',
        '',
        '```bash',
        LONG_CODE_LINE,
        '```',
        '',
        '| Region | Cluster Hostname | Primary Database | Failover Replica | Max Latency | Status |',
        '| --- | --- | --- | --- | --- | --- |',
        '| us-east-1 | cluster-east-01.example.com | pg-east-primary-01 | pg-east-standby-02 | 120ms | Active |',
        '',
        `Reference: ${LONG_URL}`,
      ].join('\n'),
    },
  });

  try {
    await page.evaluate(() => localStorage.setItem('sidebarPresentation', JSON.stringify('panel')));
    for (const viewport of WIDE_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto(`/skills/${encodeURIComponent(created._id)}`, { timeout: 15000 });
      const dialog = page.getByRole('dialog', { name: 'Edit skill', exact: true });
      await expect(dialog).toBeVisible({ timeout: 15000 });
      await dialog.getByRole('radio', { name: 'Preview', exact: true }).click();
      await expect(dialog.locator('.bg-surface-code-body')).toBeVisible({ timeout: 15000 });
      await settle(dialog);

      const surface = await box(dialog);
      expect(surface.x).toBeGreaterThanOrEqual(-EDGE_TOLERANCE);
      expect(surface.x + surface.width).toBeLessThanOrEqual(viewport.width + EDGE_TOLERANCE);

      const dialogOverflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(dialogOverflow).toBeLessThanOrEqual(EDGE_TOLERANCE);

      const codeBody = dialog.locator('.bg-surface-code-body').first();
      const codeBox = await box(codeBody);
      expect(codeBox.x + codeBox.width).toBeLessThanOrEqual(
        surface.x + surface.width + EDGE_TOLERANCE,
      );
      expect(
        await codeBody.evaluate(
          (el, tol) => el.scrollWidth > el.clientWidth + tol,
          EDGE_TOLERANCE,
        ),
      ).toBe(true);

      const tableWrapper = dialog.locator('.markdown-table-wrapper').first();
      await expect(tableWrapper).toBeVisible();
      const tableBox = await box(tableWrapper);
      expect(tableBox.x + tableBox.width).toBeLessThanOrEqual(
        surface.x + surface.width + EDGE_TOLERANCE,
      );
      expect(
        await tableWrapper.evaluate(
          (el, tol) => el.scrollWidth > el.clientWidth + tol,
          EDGE_TOLERANCE,
        ),
      ).toBe(true);

      const cancel = await box(dialog.getByRole('button', { name: 'Cancel', exact: true }));
      const save = await box(dialog.getByRole('button', { name: 'Save', exact: true }));
      expect(cancel.x + cancel.width).toBeLessThanOrEqual(
        surface.x + surface.width + EDGE_TOLERANCE,
      );
      expect(save.x + save.width).toBeLessThanOrEqual(surface.x + surface.width + EDGE_TOLERANCE);
      expect(save.x + save.width).toBeLessThanOrEqual(viewport.width + EDGE_TOLERANCE);
    }
  } finally {
    await requestJson(page, {
      path: `/api/skills/${encodeURIComponent(created._id)}`,
      token,
      method: 'DELETE',
    });
  }
});
