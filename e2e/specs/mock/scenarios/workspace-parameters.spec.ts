import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { openPanel } from './panels';

/**
 * The Parameters section as a full page: it scrolls on its own, takes the width the window gives
 * it, draws no empty bar above its sections, and fills Custom Instructions like the other fields.
 * Beside the chat the same section keeps the panel's stacked layout.
 */

test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

const ENDPOINT = 'Mock Provider C';
const NEW_CHAT = `/c/new?endpoint=${encodeURIComponent(ENDPOINT)}`;

/** Makes `/workspace/<section>` render the page instead of redirecting back to the chat. */
async function preferWorkspace(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
}

/** The section's link exists once a chat holds a conversation on a parameter endpoint, so the
 *  page opens from the chat through the rail, the way a person reaches it. The app is still
 *  applying the query to the new conversation while the rail is on screen, and a click that lands
 *  in the middle of that is sent back to the chat, so it clicks again until the page is there. */
async function openParametersPage(page: Page) {
  await preferWorkspace(page);
  await page.goto(NEW_CHAT, { timeout: 15000 });
  await expect(async () => {
    await page.getByRole('button', { name: 'Parameters', exact: true }).click({ timeout: 5000 });
    await expect(page.locator('[data-workspace="parameters"]')).toBeVisible({ timeout: 4000 });
  }).toPass({ timeout: 20000 });
  await expect(page.getByRole('region', { name: /^Sampling/ })).toBeVisible({ timeout: 30000 });
}

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (rect == null) {
    throw new Error('The element is not rendered');
  }
  return rect;
}

const fillOf = (field: Locator) => field.evaluate((node) => getComputedStyle(node).backgroundColor);

test.describe('parameters page', () => {
  test('a window too short for the page scrolls to Reset and Save as preset @scenario:parameters-page-scrolls-to-actions', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 480 });
    await openParametersPage(page);

    const save = page.getByRole('button', { name: 'Save As Preset', exact: true });
    const reset = page.getByRole('button', { name: /^Reset /i });
    await expect(save).not.toBeInViewport();

    await page.mouse.move(700, 300);
    await page.mouse.wheel(0, 3000);
    await expect(save).toBeInViewport();
    await expect(reset).toBeInViewport();
  });

  test('Tab reaches Reset and Save as preset and brings them into view @scenario:parameters-page-keyboard-reaches-actions', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 480 });
    await openParametersPage(page);

    const save = page.getByRole('button', { name: 'Save As Preset', exact: true });
    await expect(save).not.toBeInViewport();

    await page.getByRole('textbox', { name: 'Custom Name' }).focus();
    for (let press = 0; press < 120; press++) {
      if (await save.evaluate((node) => node === document.activeElement)) {
        break;
      }
      await page.keyboard.press('Tab');
    }
    await expect(save).toBeFocused();
    await expect(save).toBeInViewport();
  });

  test('a wide window seats the sections side by side across the page @scenario:parameters-page-fills-wide-window', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await openParametersPage(page);

    const sections = await page
      .locator('[data-workspace="parameters"] section')
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const { left, right } = node.getBoundingClientRect();
          return { left: Math.round(left), right: Math.round(right) };
        }),
      );
    expect(new Set(sections.map((section) => section.left)).size).toBeGreaterThanOrEqual(3);
    const spread =
      Math.max(...sections.map((section) => section.right)) -
      Math.min(...sections.map((section) => section.left));
    /** The centered column stopped at 1280px. */
    expect(spread).toBeGreaterThan(1500);
  });

  test('there is no empty header bar above the sections @scenario:parameters-page-draws-no-empty-bar', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openParametersPage(page);

    const workspace = page.locator('[data-workspace="parameters"]');
    await expect(workspace.locator('header')).toHaveCount(0);
    const first = await box(workspace.locator('section').first());
    expect(first.y - (await box(workspace)).y).toBeLessThan(40);
    /** The title stays for screen readers. */
    await expect(page.getByRole('heading', { level: 1, name: 'Parameters' })).toBeAttached();
  });

  test('Custom Instructions takes the same fill as Custom Name @scenario:parameters-textarea-fills-like-inputs', async ({
    page,
  }) => {
    await openParametersPage(page);

    const instructions = page.getByRole('textbox', { name: 'Custom Instructions' });
    await expect(instructions).toBeVisible();
    const name = page.getByRole('textbox', { name: 'Custom Name' });
    expect(await fillOf(instructions)).toBe(await fillOf(name));
    expect(await fillOf(instructions)).not.toBe('rgba(0, 0, 0, 0)');
  });

  test('beside the chat the panel keeps its stacked sections @scenario:parameters-panel-keeps-stacked-layout', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(NEW_CHAT, { timeout: 15000 });

    const identity = page.getByRole('region', { name: /^Identity/ });
    const sampling = page.getByRole('region', { name: /^Sampling/ });
    await expect(async () => {
      await openPanel(page, 'parameters', 'Parameters');
      await expect(sampling).toBeVisible({ timeout: 4000 });
    }).toPass({ timeout: 20000 });
    await expect(page.locator('[data-workspace-wide]')).toHaveCount(0);

    /** The rail panel slides in from the inline start when it mounts (`PanelTransition`), and
     *  two separate `boundingBox` reads can land on different frames of that slide, a pixel or
     *  two apart. So the layout is read once the enter has finished, with both sections taken
     *  from the same frame. */
    const panel = sampling.locator('xpath=ancestor::*[@data-panel-transition]');
    await expect.poll(() => panel.evaluate((node) => node.getAnimations().length)).toBe(0);
    const [above, below] = await sampling.evaluate(
      (node, other) =>
        [other.getBoundingClientRect(), node.getBoundingClientRect()].map(
          ({ x, y, width, height }) => ({ x, y, width, height }),
        ),
      await identity.elementHandle(),
    );
    expect(below.y).toBeGreaterThanOrEqual(above.y + above.height - 1);
    expect(Math.round(below.x)).toBe(Math.round(above.x));
    expect(Math.round(below.width)).toBe(Math.round(above.width));
  });
});
