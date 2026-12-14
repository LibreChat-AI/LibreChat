import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

/**
 * A dialog lays its header and footer out the same way at every width: the title starts at the
 * same edge as the message under it, and the actions sit in one row at the end, with a gap
 * between them. A phone used to get a centered title and a full-width, glued stack with the
 * primary action on top. "Confirm Archive" is a plain OGDialogTemplate, so it shows what the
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
  await settings.getByRole('tab', { name: 'Data & Privacy' }).click();
  await settings.getByRole('button', { name: 'Archive all chats' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm Archive' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** The dialog zooms and slides in, and every rect moves with it until the animation ends. */
async function settle(dialog: Locator) {
  await dialog.evaluate(async (node) => {
    await Promise.allSettled(node.getAnimations({ subtree: true }).map((entry) => entry.finished));
  });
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
    const title = await box(dialog.getByRole('heading', { name: 'Confirm Archive' }));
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
