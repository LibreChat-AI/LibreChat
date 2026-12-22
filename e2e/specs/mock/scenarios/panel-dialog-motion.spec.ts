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

/** Record animation starts and sidebar transitions so short effects cannot fall between polls. */
const recordStarts = (page: Page) =>
  page.evaluate(() => {
    const names: string[] = [];
    (window as unknown as { __starts: string[] }).__starts = names;
    document.addEventListener('animationstart', (event) => names.push(event.animationName), true);
    document.addEventListener('transitionrun', (event) => {
      const panel = document.querySelector('[data-sidebar-panel-fade="closed"]');
      if (panel && (event.target === panel || event.target === panel.firstElementChild)) {
        names.push(event.propertyName);
      }
    });
  });
const started = (page: Page) =>
  page.evaluate(() => (window as unknown as { __starts?: string[] }).__starts ?? []);

type Turns = { started: string[]; settled: string[] };

/** Records which part of the composer palette button each rotate or transform transition runs
 *  on, as it is created and as it ends, so a turn shorter than the gap between two polls is
 *  still seen and the sequence can be read once the turn has finished. */
const recordTurns = (page: Page) =>
  page.evaluate(() => {
    const turns: Turns = { started: [], settled: [] };
    (window as unknown as { __turns: Turns }).__turns = turns;
    const part = (event: TransitionEvent) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !['rotate', 'transform'].includes(event.propertyName) ||
        target.closest('[data-testid="composer-palette-button"]') == null
      ) {
        return null;
      }
      return target instanceof SVGElement ? 'glyph' : 'button';
    };
    const listen = (type: string, into: string[]) =>
      document.addEventListener(
        type,
        (event) => {
          const name = part(event as TransitionEvent);
          if (name != null) {
            into.push(name);
          }
        },
        true,
      );
    listen('transitionrun', turns.started);
    listen('transitionend', turns.settled);
    listen('transitioncancel', turns.settled);
  });
const turns = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __turns?: Turns }).__turns ?? {
        started: [],
        settled: [],
      },
  );

type Exit = { name: string; halfway: number };

/** Records the animation a closed dialog carries as it is put back on the page, and the opacity
 *  halfway through: an exit that never changes anything draws no fade, and its name alone cannot
 *  tell. Both are read right there, since a page that draws no frame within the fade, as a busy
 *  one may, sends no `animationstart` and shows no opacity in between. */
const recordExits = (page: Page) =>
  page.evaluate(() => {
    const exits: Exit[] = [];
    (window as unknown as { __exits: Exit[] }).__exits = exits;
    new MutationObserver((records) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        if (!(node instanceof Element) || !node.matches('[role="dialog"][data-state="closed"]')) {
          continue;
        }
        for (const animation of node.getAnimations()) {
          const time = animation.currentTime;
          const end = Number(animation.effect?.getComputedTiming().endTime);
          animation.currentTime = end / 2;
          exits.push({
            name: (animation as CSSAnimation).animationName,
            halfway: Number(getComputedStyle(node).opacity),
          });
          animation.currentTime = time;
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
const exits = (page: Page) =>
  page.evaluate(() => (window as unknown as { __exits?: Exit[] }).__exits ?? []);

async function openFileLibrary(page: Page) {
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'File library' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

test.describe('panel and dialog motion', () => {
  test('switching to another rail panel is instant while the sidebar still animates open and closed @scenario:switching-to-another-rail-panel-is-instant', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The rail is a desktop control; the mobile drawer has its own slide.');
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openSidebar(page);
    await recordStarts(page);
    await page.getByTestId('nav-panel-prompts').click();
    await expect(page.locator('[data-panel-transition]').first()).toBeVisible();
    await page.getByTestId('nav-panel-bookmarks').click();
    await expect(page.locator('[data-panel-transition]').first()).toBeVisible();
    expect(await running(page, '[data-panel-transition]')).toEqual([]);
    expect(await started(page)).not.toContain('enter');

    await page.locator('aside [data-testid="close-sidebar-button"]').click();
    await expect
      .poll(() => started(page))
      .toEqual(expect.arrayContaining(['clip-path', 'opacity']));
  });

  test('a dialog the parent unmounts while open still plays its exit @scenario:a-dialog-the-parent-unmounts-while-open-still-plays-its-exit', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openFileLibrary(page);
    await recordExits(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    const [exit, ...others] = await exits(page);
    expect(others).toEqual([]);
    expect(exit?.name).toBe('exit');
    expect(exit?.halfway).toBeLessThan(1);
  });

  test('opening the composer palette turns the plus glyph and not the button @scenario:opening-the-composer-palette-turns-the-plus-glyph-and-not-the-button', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const button = page.getByTestId('composer-palette-button');
    await recordTurns(page);
    await button.click();
    await expect.poll(async () => (await turns(page)).settled).toContain('glyph');
    // One more turn length (`.animate-composer-icon`): a close or a second turn started after
    // the first one settles is recorded before the sequence is read.
    await page.waitForTimeout(260);
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    expect((await turns(page)).started).toEqual(['glyph']);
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
