import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

/** Names of the CSS animations currently running on the elements a selector matches. */
const running = (page: Page, selector: string) =>
  page.evaluate(
    (match) =>
      document
        .getAnimations()
        .filter((animation) => {
          const target =
            animation.effect && 'target' in animation.effect ? animation.effect.target : null;
          return target instanceof Element && target.matches(match);
        })
        .map((animation) => (animation as CSSAnimation).animationName),
    selector,
  );

async function openFileLibrary(page: Page) {
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'File library' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

test.describe('panel and dialog motion', () => {
  test('switching to another rail panel plays the panel enter @scenario:switching-to-another-rail-panel-plays-the-panel-enter', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The rail is a desktop control; the mobile drawer has its own slide.');
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openSidebar(page);
    await page.getByTestId('nav-panel-prompts').click();
    await expect.poll(() => running(page, '[data-panel-transition]')).toContain('enter');
    await page.getByTestId('nav-panel-bookmarks').click();
    await expect.poll(() => running(page, '[data-panel-transition]')).toContain('enter');
  });

  test('a dialog the parent unmounts while open still plays its exit @scenario:a-dialog-the-parent-unmounts-while-open-still-plays-its-exit', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openFileLibrary(page);
    await page.keyboard.press('Escape');
    await expect
      .poll(() => running(page, '[role="dialog"], [data-state="closed"]'))
      .toContain('exit');
    await expect(page.getByRole('dialog')).toBeHidden();
  });

  test.describe('reduced motion', () => {
    test('panels and dialogs appear without motion when reduced motion is on @scenario:panels-and-dialogs-appear-without-motion-when-reduced-motion-is-on', async ({
      page,
      isMobile,
    }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
      if (!isMobile) {
        await openSidebar(page);
        await page.getByTestId('nav-panel-prompts').click();
        await expect(page.locator('[data-panel-transition]').first()).toBeVisible();
        expect(await running(page, '[data-panel-transition]')).toEqual([]);
      }
      await openFileLibrary(page);
      expect(await running(page, '[role="dialog"]')).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
    });
  });
});
