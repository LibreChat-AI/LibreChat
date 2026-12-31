import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** The first candidate that is actually painted, since the rail and the drawer publish the
 *  same controls and the off-canvas copy answers a plain locator first. */
async function firstVisible(candidates: Locator): Promise<Locator | null> {
  const count = await candidates.count();
  for (let index = 0; index < count; index++) {
    const candidate = candidates.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Mobile keeps the conversation list in a drawer; desktop has it expanded already.
 *
 * Settled on the close control being painted, by its accessible name rather than a test id.
 * The mobile drawer stays mounted and slides, so a test id read reports the off-canvas copy as
 * present before the expanded state commits, and both earlier readings sent this helper back
 * with the list still hidden behind the pane.
 *
 * A closing drawer keeps that control painted until its slide ends, so after an action that
 * closes it (choosing a chat, starting a new one) wait for `#mobile-drawer` to be hidden before
 * calling this again, or it returns at once with the drawer still on its way out.
 */
export async function openSidebar(page: Page) {
  const isOpen = async () =>
    (await firstVisible(page.getByRole('button', { name: 'Close sidebar' }))) !== null;
  const settles = async (budgetMs: number) => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      if (await isOpen()) {
        return true;
      }
      await page.waitForTimeout(100);
    }
    return isOpen();
  };

  /* One click is one toggle, and the opener sits in the pane the drawer marks inert for the
     whole of its travel: clicking again before that travel finishes either lands on an inert
     pane and is swallowed, or closes the drawer that was just opening. So each attempt gets the
     transition to itself, and a second one exists only because the very first click of a run
     can arrive while the shell is still settling. */
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await isOpen()) {
      return;
    }
    const opener = await firstVisible(page.getByRole('button', { name: 'Open sidebar' }));
    await opener?.click({ timeout: 2_000 }).catch(() => undefined);
    if (await settles(5_000)) {
      return;
    }
  }
  await expect.poll(isOpen, { timeout: 5_000 }).toBe(true);
}

/** At or below the app's own \`(max-width: 768px)\` the sidebar is a drawer whose panels sit
 *  behind a switcher menu; above it they are buttons on the rail. */
const NARROW_MAX_WIDTH = 768;

/**
 * Shows the conversation list on either layout: the rail's Chats panel on desktop, and
 * on mobile the opened drawer switched to Chats, which a previous panel (the agent
 * builder, say) may have replaced.
 */
export async function openChatHistory(page: Page) {
  await openSidebar(page);
  const narrow = (page.viewportSize()?.width ?? Infinity) <= NARROW_MAX_WIDTH;
  if (!narrow) {
    /* The rail button of the panel already showing collapses the sidebar, so it is pressed
       only to switch panels. On a Projects page the rail marks Projects, so there the list
       itself tells that it is showing. */
    const trigger = page.getByTestId('nav-panel-conversations');
    const list = page
      .getByLabel('Control panel')
      .getByRole('region', { name: 'Chats', exact: true });
    if ((await trigger.getAttribute('aria-pressed')) !== 'true' && !(await list.isVisible())) {
      await trigger.click();
    }
    return;
  }
  const switcher = page.getByTestId('panel-switcher-button');
  if (!(await switcher.textContent())?.includes('Chats')) {
    await switcher.click();
    await page.getByRole('menuitemcheckbox', { name: 'Chats', exact: true }).click();
  }
  await expect(switcher).toContainText('Chats');
}

/** The row mounts its real menu on the first mouse enter (`Convo.tsx`). Hovering is what a
 * pointer device does, but the mobile drawer cannot always offer a hoverable row, and a real
 * `hover()` then waits out the whole budget. The fallback dispatches `mouseover`, which is the
 * native event React derives `onMouseEnter` from, and needs the row only to be attached. */
export async function openConversationMenu(row: Locator) {
  const menu = row.getByRole('button', { name: 'Conversation menu options' });
  if (!(await menu.isVisible().catch(() => false))) {
    await row.hover({ timeout: 5_000 }).catch(() => undefined);
  }
  if (!(await menu.isVisible().catch(() => false))) {
    await row.dispatchEvent('mouseover');
  }
  await expect(menu).toBeAttached();
  await menu.dispatchEvent('click');
}

const nextFrames = (page: Page, count = 3) =>
  page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        let remaining = frames;
        const step = () => {
          remaining -= 1;
          if (remaining <= 0) {
            resolve();
          } else {
            requestAnimationFrame(step);
          }
        };
        requestAnimationFrame(step);
      }),
    count,
  );

const sidebarLoading = (page: Page): Locator =>
  page.getByRole('region', { name: 'Chats' }).getByRole('status').filter({ hasText: 'Loading...' });

/**
 * Waits for the sidebar list around `row` to settle, then hovers `row` in place.
 *
 * Scrolling a conversation row into view can trigger a next-page fetch (`ListLoading`) whose
 * unread chats join `Finished` above `Today`, and late `Projects` data shifts rows below it.
 * `Convo` gates its action slot's `pointer-events` on `:hover`, so a row that moves out from
 * under the pointer leaves Playwright's subsequent `click()` hit-testing the row itself until
 * timeout.
 */
export async function hoverSidebarRow(row: Locator): Promise<void> {
  const page = row.page();
  const loading = sidebarLoading(page);

  await expect(row).toBeVisible();
  await expect(loading).toHaveCount(0);
  await row.scrollIntoViewIfNeeded();
  const before = await row.boundingBox();
  /* `useOuterScrollWindow` measures on the next animation frame and `Conversations` commits
   * `ListLoading` on the render after that; three frames let any scroll-triggered page fetch
   * announce itself before we wait for it to finish. */
  await nextFrames(page, 3);
  await expect(loading).toHaveCount(0);
  /* `Conversations` runs `recomputeRowHeights` in a `requestAnimationFrame` after items change. */
  await nextFrames(page, 2);
  const after = await row.boundingBox();
  if (before && after && Math.abs(after.y - before.y) > 1) {
    await row.scrollIntoViewIfNeeded();
    await nextFrames(page, 3);
    await expect(loading).toHaveCount(0);
    await nextFrames(page, 2);
  }
  await row.hover();
}

/**
 * Reveals a sidebar row's menu trigger by pointer hover and clicks it with a real pointer click.
 *
 * The list can move at any moment, for instance when the page learns that a chat stopped working
 * and drops its `Running` heading. A `click()` that is already waiting then never ends: the row is
 * no longer under the pointer, so its trigger takes no clicks, and Playwright moves the pointer
 * only once the trigger would take one. Each try therefore hovers the row where it is now.
 */
export async function clickRowMenu(
  row: Locator,
  label = 'Conversation menu options',
): Promise<void> {
  const button = row.getByRole('button', { name: label, exact: true });
  await expect(async () => {
    await hoverSidebarRow(row);
    await button.click({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}
