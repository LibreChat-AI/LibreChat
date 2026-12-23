import { expect, test } from '@playwright/test';
import { openPanel } from './panels';

/**
 * The Admin Settings dialog clips its overflow and scrolls only its body. A box that is shorter
 * than its scrollable content can still be scrolled by the browser, which takes the title out of
 * view. Layout is needed to see this, so it is measured here rather than in jest.
 */
test('the Admin Settings box holds nothing to scroll @scenario:admin-dialog-keeps-title', async ({
  page,
}) => {
  await page.goto('/c/new', { timeout: 15000 });
  await openPanel(page, 'prompts', 'Prompts');
  await page.getByRole('button', { name: 'Admin Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Admin Settings - Prompts' });
  await expect(dialog).toBeVisible({ timeout: 15000 });

  /** The collapsed sharing rows are the content that sits below the box. Nothing is saved. */
  const sharing = dialog.getByRole('switch', { name: 'Allow sharing' });
  if ((await sharing.getAttribute('aria-checked')) === 'true') {
    await sharing.click();
  }
  await expect(sharing).toHaveAttribute('aria-checked', 'false');

  await expect
    .poll(() => dialog.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBe(0);
});
