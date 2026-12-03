import { FileSources } from 'librechat-data-provider';
import type {
  TFile,
  TSchedule,
  TConversationTag,
  TSchedulesResponse,
} from 'librechat-data-provider';
import type { Page, Locator } from '@playwright/test';
import type { AgentSummary } from '../agents.helpers';
import { getAccessToken, requestJson, uniqueName } from '../helpers';
import { expect, test, unroute } from '../fixtures';
import { cleanupAgent } from '../agents.helpers';
import { openPanel } from './panels';
import { newAutomation, openAutomations } from '../automations.helpers';

async function seedSchedules(page: Page, count: number) {
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentSummary>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: { name: uniqueName('Panel agent'), provider: 'Mock Provider A', model: 'mock-model-a' },
  });
  const schedules: TSchedule[] = [];
  try {
    for (let index = 0; index < count; index++) {
      schedules.push(
        await requestJson<TSchedule>(page, {
          path: '/api/schedules',
          token,
          method: 'POST',
          body: {
            name: uniqueName(`Panel schedule ${index}`),
            prompt: 'Summarize the day',
            agent_id: agent.id,
            cadence: { frequency: 'daily', hour: 0, minute: 0 },
            timezone: 'UTC',
            target: 'new',
            enabled: true,
            clientRequestId: uniqueName('panel-intent'),
          },
        }),
      );
    }
  } catch (error) {
    await cleanupSchedules(page, { token, agent, schedules });
    throw error;
  }
  return { token, agent, schedules };
}

async function cleanupSchedules(page: Page, fixture: Awaited<ReturnType<typeof seedSchedules>>) {
  for (const schedule of fixture.schedules) {
    await requestJson(page, {
      path: `/api/schedules/${encodeURIComponent(schedule.id)}`,
      token: fixture.token,
      method: 'DELETE',
    });
  }
  await cleanupAgent(page, fixture.agent.id);
}

/** Whether a focused control's ring (2px plus its 2px offset) is drawn in full, rather
 *  than cut off by an ancestor that clips its overflow. */
async function ringIsUnclipped(control: Locator): Promise<boolean> {
  return control.evaluate((element) => {
    const ring = 4;
    const box = element.getBoundingClientRect();
    if (getComputedStyle(element).boxShadow === 'none') {
      return false;
    }
    for (
      let node = element.parentElement;
      node && node !== document.body;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') {
        continue;
      }
      const clip = node.getBoundingClientRect();
      if (
        box.left - ring < clip.left ||
        box.right + ring > clip.right ||
        box.top - ring < clip.top ||
        box.bottom + ring > clip.bottom
      ) {
        return false;
      }
    }
    return true;
  });
}

const hasRing = (control: Locator) =>
  control.evaluate((element) => getComputedStyle(element).boxShadow !== 'none');

function syntheticSchedule(
  id: string,
  name: string,
  status: 'skipped_balance' | 'skipped_overlap',
): TSchedule {
  return {
    id,
    user: 'schedule-fixture-user',
    name,
    prompt: 'Summarize the day',
    agent_id: 'schedule-fixture-agent',
    cadence: { frequency: 'daily', hour: 0, minute: 0 },
    timezone: 'UTC',
    target: 'new',
    enabled: true,
    nextRunAt: '2099-01-01T00:00:00.000Z',
    lastRun: { status, firedAt: '2026-09-01T00:00:00.000Z' },
    runCount: 3,
    failureCount: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  };
}

test.describe('quieter management panels', () => {
  test('filtering Automations by name keeps the schedule quota and usable row controls @scenario:schedule-filter-keeps-quota-and-actions', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    const initial = await requestJson<TSchedulesResponse>(page, { path: '/api/schedules', token });
    expect(initial.schedules).toHaveLength(0);
    const fixture = await seedSchedules(page, initial.limits.maxPerUser);

    try {
      const panel = await openAutomations(page);
      const count = fixture.schedules.length;
      const quota = panel.getByText(`${count} of ${initial.limits.maxPerUser} schedules used`);
      const filter = panel.getByRole('textbox', { name: 'Filter by name...' });
      const schedule = fixture.schedules[0];
      /** At the limit New automation still opens, but its Schedule entry cannot be chosen. */
      const expectScheduleHeldBack = async () => {
        await newAutomation(page).click();
        await expect(
          page.getByRole('menuitem', { name: 'Schedule (at your schedule limit)', exact: true }),
        ).toHaveAttribute('aria-disabled', 'true');
        await page.keyboard.press('Escape');
      };

      await expect(panel.getByTestId('schedule-card')).toHaveCount(count);
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 1024, height: 320 });
      const main = page.getByRole('main');
      await main.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(quota).toBeInViewport();
      await expect(newAutomation(page)).toBeInViewport();
      if (viewport != null) await page.setViewportSize(viewport);

      await filter.fill(schedule.name);
      await expect(panel.getByTestId('schedule-card')).toHaveCount(1);
      await expect(panel.getByText('1 result found', { exact: true })).toBeAttached();
      await expect(quota).toBeVisible();
      await expectScheduleHeldBack();

      await filter.fill('no matching schedule');
      await expect(panel.getByText('No automation matches these filters.')).toBeVisible();
      await expect(panel.getByText('0 results found', { exact: true })).toBeAttached();
      await expect(quota).toBeVisible();
      await expectScheduleHeldBack();
      await filter.clear();
      await expect(panel.getByTestId('schedule-card')).toHaveCount(count);

      const card = panel.getByTestId('schedule-card').filter({ hasText: schedule.name });
      const toggle = card.getByRole('switch', { name: `Enabled: ${schedule.name}`, exact: true });
      await expect(toggle).toBeChecked();
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      await toggle.press('Tab');
      const menu = card.getByRole('button', {
        name: `Schedule options: ${schedule.name}`,
        exact: true,
      });
      await expect(menu).toBeFocused();
      await menu.press('Enter');
      await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
      // Editing opens the schedule's page, and its back control returns to the list.
      await expect(page.getByRole('form', { name: 'Edit schedule' })).toBeVisible();
      await expect(page).toHaveURL(/[?&]schedule=/);
      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(page.getByRole('form', { name: 'Edit schedule' })).toBeHidden();

      await page.reload();
      await openAutomations(page);
      await expect(toggle).not.toBeChecked();

      // Supply the historical run variant without starting the scheduling engine.
      await page.route('**/api/schedules', async (route) => {
        if (route.request().method() !== 'GET') {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        const data = (await response.json()) as TSchedulesResponse;
        await route.fulfill({
          response,
          json: {
            ...data,
            schedules: data.schedules.map((item) =>
              item.id === schedule.id
                ? {
                    ...item,
                    lastRun: {
                      status: 'success',
                      firedAt: '2026-09-01T00:00:00.000Z',
                      conversationId: 'historical-schedule-run',
                    },
                  }
                : item,
            ),
          },
        });
      });
      await page.reload();
      await openAutomations(page);
      const lastRun = card.getByRole('button', { name: 'Paused: Last run', exact: true });
      await expect(lastRun).toBeVisible();
      await expect(lastRun).toHaveText('Paused');

      await toggle.click();
      await expect(toggle).toBeChecked();
      const historyLink = card.getByRole('link', {
        name: `Last run: ${schedule.name}`,
        exact: true,
      });
      await expect(historyLink).toHaveAttribute('href', '/c/historical-schedule-run');

      // Keep the panel visible while removing schedule-writing controls.
      await page.route('**/api/roles/*', async (route) => {
        const response = await route.fetch();
        const role = await response.json();
        await route.fulfill({
          response,
          json: {
            ...role,
            permissions: {
              ...role.permissions,
              SCHEDULES: { ...role.permissions.SCHEDULES, USE: true, CREATE: false },
            },
          },
        });
      });
      await page.reload();
      await openAutomations(page);
      await expect(card.getByRole('switch')).toHaveCount(0);
      await expect(historyLink).toBeVisible();
      await expect(historyLink).toHaveAttribute('href', '/c/historical-schedule-run');
    } finally {
      await unroute(page, '**/api/schedules');
      await unroute(page, '**/api/roles/*');
      await cleanupSchedules(page, fixture);
    }
  });

  test('Automations says it is loading, and a failed schedule list offers retry @scenario:schedule-loading-and-error-preserve-panel-usability', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seedSchedules(page, 5);
    let holdLoading = true;
    let releaseLoading = () => {};
    const loading = new Promise<void>((resolve) => {
      releaseLoading = () => {
        holdLoading = false;
        resolve();
      };
    });
    let failRequests = false;
    // Keep the sidebar conversation list loading alongside schedules so both status indicators overlap.
    await page.route('**/api/convos*', async (route) => {
      if (
        !holdLoading ||
        route.request().method() !== 'GET' ||
        new URL(route.request().url()).pathname !== '/api/convos'
      ) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      await loading;
      await route.fulfill({ response });
    });
    await page.route('**/api/schedules', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      if (failRequests) {
        await route.fulfill({ status: 503, json: { message: 'Schedule service unavailable' } });
        return;
      }
      const response = await route.fetch();
      await loading;
      await route.fulfill({ response });
    });

    try {
      await page.goto('/automations?trigger=schedule', { timeout: 15_000 });
      const panel = page.getByRole('tabpanel', { name: 'Automations' });
      await expect(panel.getByRole('status').filter({ hasText: 'Loading...' })).toBeVisible();
      // New automation stays usable while the list loads, and while it fails to.
      await expect(newAutomation(page)).toBeVisible();
      releaseLoading();

      const rows = panel.getByTestId('schedule-card');
      await expect(rows).toHaveCount(5);
      await expect(newAutomation(page)).toBeEnabled();

      failRequests = true;
      await page.reload();
      // React Query holds a failed query's retries until the document has focus, as a person's has.
      await page.getByRole('heading', { level: 1, name: 'Automations' }).click();
      await expect(panel.getByText('This could not be loaded.')).toBeVisible({ timeout: 20_000 });
      await expect(rows).toHaveCount(0);
      await expect(newAutomation(page)).toBeVisible();
      failRequests = false;
      await panel.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(rows).toHaveCount(5);
    } finally {
      releaseLoading();
      await unroute(page, '**/api/convos*');
      await unroute(page, '**/api/schedules');
      await cleanupSchedules(page, fixture);
    }
  });

  test('skill files expand and collapse from the keyboard @scenario:skill-files-disclosure-opens-by-keyboard', async ({
    page,
  }) => {
    await page.goto('/c/new');
    await openPanel(page, 'skills', 'Skills');
    const disclosure = page.getByRole('button', {
      name: 'Toggle files for e2e-deployment-skill',
      exact: true,
    });
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await disclosure.focus();
    await disclosure.press('Enter');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    const file = page.getByRole('button', { name: 'guide.txt', exact: true });
    await expect(file).toBeVisible();
    await disclosure.press('Space');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(file).toHaveCount(0);
    await disclosure.press('Enter');
    await file.click();
    await expect(page).toHaveURL(/[?&]skill=[^&]+&file=guide\.txt$/);
    await expect(page.getByText('deployment skill file fixture', { exact: true })).toBeVisible();
  });

  test('file table headers stay opaque over scrolling rows @scenario:file-picker-sticky-header-stays-opaque', async ({
    page,
  }) => {
    await page.setViewportSize({ width: page.viewportSize()?.width ?? 1280, height: 600 });
    const files: TFile[] = Array.from({ length: 10 }, (_, index) => ({
      file_id: `header-file-${index}`,
      filename: `Header fixture ${index}.txt`,
      filepath: `/files/header-file-${index}.txt`,
      user: 'header-fixture-user',
      bytes: 100,
      object: 'file',
      source: FileSources.local,
      type: 'text/plain',
      usage: 0,
      embedded: false,
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    }));
    await page.route('**/api/files*', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/files') return route.fallback();
      if (url.searchParams.get('paged') === 'true') {
        return route.fulfill({ json: { files, nextCursor: null, total: files.length } });
      }
      return route.fulfill({ json: files });
    });
    await page.goto('/c/new');
    await page.getByTestId('nav-user').click();
    await page
      .getByRole('menu')
      .getByRole('menuitem', { name: 'File library', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'File library' });
    const header = dialog.locator('thead');
    await expect(header).toBeVisible();
    // Actionability waits for the dialog's opening animation before measuring.
    await header.click({ trial: true });
    const metrics = await header.evaluate(async (element) => {
      let scroller = element.parentElement;
      while (
        scroller &&
        (!['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY) ||
          scroller.scrollHeight <= scroller.clientHeight)
      ) {
        scroller = scroller.parentElement;
      }
      if (!scroller) throw new Error('The fixture must overflow the file table');
      const before = element.getBoundingClientRect().top;
      scroller.scrollTop = 100;
      await new Promise(requestAnimationFrame);
      const context = document.createElement('canvas').getContext('2d')!;
      const isOpaque = (node: Element) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = getComputedStyle(node).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3] === 255;
      };
      return {
        scrollTop: scroller.scrollTop,
        topShift: Math.abs(element.getBoundingClientRect().top - before),
        opaque: isOpaque(element) || [...element.querySelectorAll('th')].every(isOpaque),
      };
    });
    expect(metrics.scrollTop).toBeGreaterThan(0);
    expect(metrics.topShift).toBeLessThanOrEqual(1);
    expect(metrics.opaque).toBe(true);
    await test.info().attach('file-table-header', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  });
  test('a run skipped for balance warns its owner while an overlap skip does not @scenario:balance-skipped-schedule-warns-owner', async ({
    page,
  }) => {
    const balance = syntheticSchedule(
      'balance-fixture',
      uniqueName('Balance skipped'),
      'skipped_balance',
    );
    const overlap = syntheticSchedule(
      'overlap-fixture',
      uniqueName('Overlap skipped'),
      'skipped_overlap',
    );
    await page.route('**/api/schedules', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const data = (await response.json()) as TSchedulesResponse;
      await route.fulfill({ response, json: { ...data, schedules: [balance, overlap] } });
    });

    try {
      await page.goto('/c/new');
      const panel = await openAutomations(page);
      const balanceCard = panel.getByTestId('schedule-card').filter({ hasText: balance.name });
      const overlapCard = panel.getByTestId('schedule-card').filter({ hasText: overlap.name });
      await expect(balanceCard).toBeVisible();
      await expect(overlapCard).toBeVisible();

      await expect(balanceCard.getByText('Skipped', { exact: true })).toBeVisible();
      await expect(overlapCard.getByText('Skipped', { exact: true })).toHaveCount(0);
      await expect(balanceCard.locator('svg.text-status-warning')).toHaveCount(1);
      await expect(overlapCard.locator('svg.text-status-warning')).toHaveCount(0);
    } finally {
      await unroute(page, '**/api/schedules');
    }
  });

  test('a focused row action draws its whole focus ring @scenario:row-actions-keep-focus-ring-visible', async ({
    page,
  }) => {
    const bookmark: TConversationTag = {
      _id: 'focus-ring-fixture',
      user: 'focus-ring-fixture-user',
      tag: uniqueName('Focus ring bookmark'),
      description: '',
      count: 0,
      position: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    };
    await page.route('**/api/tags', (route) =>
      route.request().method() === 'GET' ? route.fulfill({ json: [bookmark] }) : route.continue(),
    );

    try {
      await page.goto('/c/new');
      await openPanel(page, 'bookmarks', 'Bookmarks');
      const edit = page.getByRole('button', { name: 'Edit Bookmark', exact: true });
      const remove = page.getByRole('button', { name: 'Delete Bookmark', exact: true });
      await expect(page.getByText(bookmark.tag, { exact: true })).toBeVisible();

      await edit.focus();
      await page.keyboard.press('Tab');
      await expect(remove).toBeFocused();
      expect(await ringIsUnclipped(remove)).toBe(true);

      await page.keyboard.press('Shift+Tab');
      await expect(edit).toBeFocused();
      expect(await ringIsUnclipped(edit)).toBe(true);
      expect(await hasRing(remove)).toBe(false);
    } finally {
      await unroute(page, '**/api/tags');
    }
  });

  test('each control in a skill row shows its own keyboard focus @scenario:skill-row-controls-show-own-focus', async ({
    page,
  }) => {
    await page.goto('/c/new');
    await openPanel(page, 'skills', 'Skills');
    const disclosure = page.getByRole('button', {
      name: 'Toggle files for e2e-deployment-skill',
      exact: true,
    });
    const row = disclosure.locator('..');
    const open = row.getByRole('button', { name: /^e2e-deployment-skill/ });
    await expect(disclosure).toBeVisible();

    await disclosure.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(open).toBeFocused();
    expect(await hasRing(open)).toBe(true);
    expect(await hasRing(disclosure)).toBe(false);
    expect(await hasRing(row)).toBe(false);

    await page.keyboard.press('Tab');
    await expect(disclosure).toBeFocused();
    expect(await hasRing(disclosure)).toBe(true);
    expect(await hasRing(open)).toBe(false);
    expect(await hasRing(row)).toBe(false);
  });
});
