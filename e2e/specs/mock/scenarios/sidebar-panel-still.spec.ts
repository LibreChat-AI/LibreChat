import { expect, test } from '../fixtures';
import type { Locator, Page } from '@playwright/test';
import {
  cleanupAgent,
  openAgentBuilder,
  selectMockModel,
  uniqueAgentName,
} from '../agents.helpers';

/**
 * The sidebar animates its width. Its panel keeps the width it has when open and is clipped, so
 * a panel full of fields is not laid out again on every frame of the movement.
 */
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });

const contentWidth = (page: Page) =>
  page
    .locator('[data-sidebar-panel-content]')
    .evaluate((element) => Math.round(element.getBoundingClientRect().width));

const asideWidth = (page: Page) =>
  page
    .locator('aside[data-sidebar-shell]')
    .evaluate((element) => Math.round(element.getBoundingClientRect().width));

/** Presses a sidebar button and holds the movement it starts 90 ms in. */
const holdMovement = (page: Page, button: 'open-sidebar-button' | 'close-sidebar-button') =>
  page.evaluate(async (id) => {
    const shell = document.querySelector('aside[data-sidebar-shell]');
    shell?.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.click();
    const deadline = performance.now() + 5_000;
    const width = () =>
      shell
        ?.getAnimations()
        .find((one) => one instanceof CSSTransition && one.transitionProperty === 'width');
    while (width() == null && performance.now() < deadline) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const movement = width();
    if (movement == null) {
      throw new Error('The sidebar did not start to move');
    }
    movement.pause();
    movement.currentTime = 90;
  }, button);

const finishMovement = (page: Page) =>
  page.evaluate(() =>
    document.getAnimations().forEach((one) => one instanceof CSSTransition && one.finish()),
  );

const turning = (button: Locator) =>
  button
    .locator('.spinner')
    .evaluate(
      (spinner) => spinner.getAnimations().filter((one) => one.playState === 'running').length,
    );

async function openBuilder(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('unifiedSidebarExpanded', 'true');
    localStorage.removeItem('side:width');
  });
  const form = await openAgentBuilder(page);
  await expect(page.locator('aside[data-sidebar-shell]')).not.toHaveAttribute(
    'data-sidebar-transition',
    'none',
  );
  return form;
}

test('the panel keeps its width and what was typed while the sidebar folds and opens @scenario:sidebar-panel-keeps-width-while-moving', async ({
  page,
}) => {
  const form = await openBuilder(page);
  await form.getByLabel('Agent name').fill('Not saved yet');
  const open = { aside: await asideWidth(page), content: await contentWidth(page) };

  for (const button of ['close-sidebar-button', 'open-sidebar-button'] as const) {
    await holdMovement(page, button);
    const moving = await asideWidth(page);
    expect(moving).toBeGreaterThan(52);
    expect(moving).toBeLessThan(open.aside);
    expect(await contentWidth(page)).toBe(open.content);
    await finishMovement(page);
  }

  await expect.poll(() => asideWidth(page)).toBe(open.aside);
  expect(await contentWidth(page)).toBe(open.content);
  await expect(form.getByLabel('Agent name')).toHaveValue('Not saved yet');
});

test('the panel follows the pointer while its edge is dragged @scenario:sidebar-panel-follows-drag', async ({
  page,
}) => {
  await openBuilder(page);
  const separator = page.getByRole('separator', { name: 'Resize sidebar' });
  const drag = async (x: number) => {
    await page.mouse.move(x, 300, { steps: 5 });
    await expect.poll(() => asideWidth(page)).toBe(x);
    /* The rail and the panel's border are the rest. */
    expect(await contentWidth(page)).toBe(x - 53);
  };
  const grab = async () => {
    const box = await separator.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, 300);
    await page.mouse.down();
  };

  await grab();
  await drag(480);
  await page.mouse.up();
  await expect.poll(() => contentWidth(page)).toBe(480 - 53);

  /* Narrower than the width it was let go at, which is the one it keeps while it folds. */
  await grab();
  await drag(400);
  await page.mouse.up();
  await expect.poll(() => contentWidth(page)).toBe(400 - 53);
});

test('the Save button turns its spinner only while an agent is saved @scenario:hidden-save-spinner-stands-still', async ({
  page,
}) => {
  const form = await openBuilder(page);
  let agentId: string | undefined;
  try {
    await selectMockModel(page, true);
    await form.getByLabel('Agent name').fill(uniqueAgentName('Spinner'));
    const save = form.locator('button[type="submit"]').filter({ has: page.locator('.spinner') });
    await expect(save).toBeEnabled();
    expect(await turning(save)).toBe(0);

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/agents', async (route) => {
      if (route.request().method() === 'POST') {
        await held;
      }
      await route.continue();
    });
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/agents',
    );
    await save.click();
    await expect.poll(() => turning(save)).toBe(1);

    release();
    agentId = ((await (await created).json()) as { id: string }).id;
    await expect.poll(() => turning(save)).toBe(0);
  } finally {
    await cleanupAgent(page, agentId);
  }
});
