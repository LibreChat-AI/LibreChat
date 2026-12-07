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

/** Records every CSS animation that starts from now on, so a short exit is not missed between polls. */
const recordStarts = (page: Page) =>
  page.evaluate(() => {
    const names: string[] = [];
    (window as unknown as { __starts: string[] }).__starts = names;
    document.addEventListener('animationstart', (event) => names.push(event.animationName), true);
  });
const started = (page: Page) =>
  page.evaluate(() => (window as unknown as { __starts?: string[] }).__starts ?? []);

/** Records which part of the composer palette button each rotate or transform transition runs
 *  on. `transitionrun` fires as a transition is created, so a turn shorter than the gap between
 *  two polls is still seen. */
const recordTurns = (page: Page) =>
  page.evaluate(() => {
    const turns: string[] = [];
    (window as unknown as { __turns: string[] }).__turns = turns;
    document.addEventListener(
      'transitionrun',
      (event) => {
        const target = event.target;
        if (
          !(target instanceof Element) ||
          !['rotate', 'transform'].includes(event.propertyName) ||
          target.closest('[data-testid="composer-palette-button"]') == null
        ) {
          return;
        }
        turns.push(target instanceof SVGElement ? 'glyph' : 'button');
      },
      true,
    );
  });
const turned = (page: Page) =>
  page.evaluate(() => (window as unknown as { __turns?: string[] }).__turns ?? []);

/** The lowest opacity the open dialog reaches before it leaves the page: an exit that runs but
 *  never changes anything draws no fade, and its `exit` animation name alone cannot tell. */
const lowestOpacity = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let lowest = 1;
        const sample = () => {
          const dialog = document.querySelector('[role="dialog"]');
          if (dialog == null) {
            resolve(lowest);
            return;
          }
          lowest = Math.min(lowest, Number(getComputedStyle(dialog).opacity));
          requestAnimationFrame(sample);
        };
        sample();
      }),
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
    await recordStarts(page);
    const lowest = lowestOpacity(page);
    await page.keyboard.press('Escape');
    await expect.poll(() => started(page)).toContain('exit');
    await expect(page.getByRole('dialog')).toBeHidden();
    expect(await lowest).toBeLessThan(1);
  });

  test('opening the composer palette turns the plus glyph and not the button @scenario:opening-the-composer-palette-turns-the-plus-glyph-and-not-the-button', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await recordTurns(page);
    await page.getByTestId('composer-palette-button').click();
    await expect.poll(() => turned(page)).toEqual(['glyph']);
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
