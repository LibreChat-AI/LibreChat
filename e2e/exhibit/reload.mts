import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * For something that makes LibreChat load the page anew. It then puts a new frame in place of the
 * old one, and Chrome ends its session for a frame that goes. Playwright does not repeat a read
 * that was in there, so nothing is read before the old frame is gone.
 */
export async function reload(tab: Page, start: () => Promise<void>): Promise<void> {
  const frame = tab.locator('section iframe');
  await frame.evaluate((element) => element.setAttribute('data-old', ''));
  await start();
  await expect(tab.locator('section iframe[data-old]')).toHaveCount(0);
}
