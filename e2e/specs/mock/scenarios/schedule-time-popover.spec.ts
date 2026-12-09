import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { getAccessToken, requestJson, uniqueName } from '../helpers';
import { startAgentSchedule } from '../automations.helpers';
import { cleanupAgent } from '../agents.helpers';
import type { AgentSummary } from '../agents.helpers';

/**
 * The schedule dialog (in the agent builder) centers itself with the `translate` property, which makes it the containing
 * block of the `position: fixed` picker popovers rendered inside it. A popover placed as if it were
 * relative to the viewport lands the dialog's own offset away from the field that opened it, so each
 * scenario measures the popover against that field.
 */

/** The schedule's full-page editor. */
async function openSchedulePage(page: Page): Promise<Locator> {
  await page.goto('/automations?schedule=new', { timeout: 15_000 });
  const form = page.getByRole('form', { name: 'New schedule' });
  await expect(form).toBeVisible({ timeout: 15_000 });
  return form;
}

/** The popover surface holding a picker column, wherever it is rendered. */
function popoverOf(page: Page, column: string): Locator {
  return page
    .getByRole('radiogroup', { name: column, exact: true })
    .locator('xpath=ancestor::*[@role="dialog"][1]');
}

/**
 * How far an opened popover sits from the field that opened it: `gap` to the edge of the field it
 * faces (Radix offsets it 6px, below the field or above it when the dialog has no room below) and
 * `shift` between their left edges (the popover is start aligned). The box is read once the enter
 * animation has ended, because the surface zooms in from 95%.
 */
async function measure(field: Locator, popover: Locator) {
  await popover.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => null))),
  );
  const anchor = await field.boundingBox();
  const surface = await popover.boundingBox();
  if (anchor == null || surface == null) {
    return { gap: Infinity, shift: Infinity };
  }
  return {
    gap: Math.min(
      Math.abs(surface.y - (anchor.y + anchor.height)),
      Math.abs(anchor.y - (surface.y + surface.height)),
    ),
    shift: Math.abs(surface.x - anchor.x),
  };
}

async function expectBesideField(field: Locator, popover: Locator) {
  await expect(popover).toBeVisible();
  await expect.poll(async () => (await measure(field, popover)).gap).toBeLessThanOrEqual(8);
  await expect.poll(async () => (await measure(field, popover)).shift).toBeLessThanOrEqual(2);
}

test.describe('schedule time pickers', () => {
  test('the Weekly time popover opens against its field @scenario:schedule-time-popover-beside-field', async ({
    page,
  }) => {
    const form = await openSchedulePage(page);
    await form.getByRole('radio', { name: 'Weekly', exact: true }).click();
    const field = form.getByRole('button', { name: /^Time\b/ });
    await field.click();
    await expectBesideField(field, popoverOf(page, 'Hour'));
  });

  test('the Hourly minute popover opens against its field @scenario:schedule-minute-popover-beside-field', async ({
    page,
  }) => {
    const form = await openSchedulePage(page);
    await form.getByRole('radio', { name: 'Hourly', exact: true }).click();
    const field = form.getByRole('button', { name: /^Minutes past the hour/ });
    await field.click();
    await expectBesideField(field, popoverOf(page, 'Minute'));
  });

  test('a panel editor scrolled by its own overflow keeps the time popover against its field @scenario:schedule-time-popover-scrolled-dialog', async ({
    page,
  }) => {
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    const agent = await requestJson<AgentSummary>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: uniqueName('Popover agent'),
        provider: 'Mock Provider A',
        model: 'mock-model-a',
      },
    });
    try {
      const form = await startAgentSchedule(page, agent.name ?? '');
      /** A viewport shorter than the form, so the field sits below the fold of the panel editor. */
      await page.setViewportSize({ width: page.viewportSize()?.width ?? 1280, height: 320 });
      const scroller = form.locator('.overflow-y-auto').first();
      await form.getByRole('radio', { name: 'Weekly', exact: true }).click();
      const field = form.getByRole('button', { name: /^Time\b/ });
      await field.scrollIntoViewIfNeeded();
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await field.click();
      await expectBesideField(field, popoverOf(page, 'Hour'));
    } finally {
      await cleanupAgent(page, agent.id);
    }
  });
});
