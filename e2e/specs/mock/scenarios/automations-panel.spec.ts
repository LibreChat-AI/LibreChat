import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Page } from '@playwright/test';
import {
  stage,
  subscribe,
  allowTools,
  undoAfterEach,
  setRuntimeEvents,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getAccessToken } from '../helpers';
import { openPanel } from './panels';

type Schedule = { id: string; name: string };

async function api<T>(
  request: APIRequestContext,
  token: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await request.fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(body !== undefined && { data: body }),
  });
  expect(response.ok(), `${method} ${path}: ${response.status()}`).toBe(true);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

async function preferWorkspace(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
}

test.describe('automations side panel and workspace list', () => {
  test.use({ viewport: { width: 1280, height: 800 }, actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('opens as a side panel, groups items, keeps row layout stable on hover, toggles and deletes cleanly, and passes axe @scenario:automations-side-panel', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((client) => restoreRuntimeEvents(client, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'PanelAuto');
    undo.push(staged.cleanup);

    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
    });
    await allowTools(request, token, subscription.id);

    const scheduleName = `Morning briefing ${Date.now()}`;
    const schedule = await api<Schedule>(request, token, 'POST', '/api/schedules', {
      name: scheduleName,
      prompt: 'Summarize what happened overnight',
      agent_id: staged.agent.id,
      cadence: { frequency: 'weekdays', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      clientRequestId: `panel-auto-${Date.now()}`,
    });
    undo.push(async (client) => {
      await client
        .fetch(`/api/schedules/${encodeURIComponent(schedule.id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        })
        .catch(() => undefined);
    });

    await page.goto('/c/new');
    await openPanel(page, 'automations', 'Automations');

    // Rail opens the Automations side panel in place without navigating away from chat.
    await expect(page).toHaveURL(/\/c\/new/);
    const panel = page.getByTestId('automations-panel');
    await expect(panel).toBeVisible();

    const schedulesGroup = panel.getByRole('region', { name: 'Schedules' });
    const eventsGroup = panel.getByRole('region', { name: 'Event triggers' });
    const scheduleRow = schedulesGroup.locator(`[data-automation-id="${schedule.id}"]`);
    const subRow = eventsGroup.locator(`[data-automation-id="${subscription.id}"]`);
    await expect(scheduleRow).toBeVisible();
    await expect(subRow).toBeVisible();

    // No inline switch per row: turning on/off lives in the row menu and editor.
    await expect(panel.getByRole('switch')).toHaveCount(0);

    // The panel slides in; measure the row once that enter has finished.
    await expect
      .poll(() =>
        panel.evaluate(
          (el) => (el.closest('[data-panel-transition]') ?? el).getAnimations().length,
        ),
      )
      .toBe(0);

    // Hovering reveals More options without shifting the row title geometry.
    const titleText = scheduleRow.getByText(scheduleName);
    const beforeBox = await titleText.boundingBox();
    expect(beforeBox).not.toBeNull();
    await scheduleRow.hover();
    const moreBtn = scheduleRow.getByRole('button', { name: `More options: ${scheduleName}` });
    await expect(moreBtn).toBeVisible();
    const afterBox = await titleText.boundingBox();
    expect(afterBox).toEqual(beforeBox);

    // Accessibility check on the open side panel.
    const panelScan = await new AxeBuilder({ page })
      .include('[data-testid="automations-panel"]')
      .analyze();
    expect(panelScan.violations).toEqual([]);

    // Search filters both schedules and event triggers, and clearing the query restores them.
    const filter = panel.getByRole('textbox', { name: 'Search automations' });
    await filter.fill(scheduleName);
    await expect(scheduleRow).toBeVisible();
    await expect(subRow).toHaveCount(0);

    await filter.fill('no-such-automation-xyz');
    await expect(panel.getByText('No automation matches these filters')).toBeVisible();
    await filter.clear();
    await expect(scheduleRow).toBeVisible();
    await expect(subRow).toBeVisible();

    // Turn off and back on via the row More menu.
    await scheduleRow.hover();
    await moreBtn.click();
    await page.getByRole('menuitem', { name: 'Turn off' }).click();
    await expect(scheduleRow).toContainText('Off');

    await scheduleRow.hover();
    await moreBtn.click();
    await page.getByRole('menuitem', { name: 'Turn on' }).click();
    await expect(scheduleRow).not.toContainText('Off');

    // Create menu offers Schedule and GitHub.
    await panel.getByTestId('automations-create-menu').click();
    await expect(page.getByRole('menuitem', { name: 'Schedule' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Delete via AlertDialog: Cancel keeps the menu open and returns focus to Delete; confirming removes the row.
    await scheduleRow.hover();
    await moreBtn.click();
    const deleteMenuItem = page.getByRole('menuitem', { name: 'Delete' });
    await deleteMenuItem.click();
    const alertDialog = page.getByRole('alertdialog');
    await expect(alertDialog).toBeVisible();
    await alertDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(alertDialog).toBeHidden();
    await expect(deleteMenuItem).toBeFocused();
    await expect(scheduleRow).toBeVisible();

    await deleteMenuItem.click();
    await expect(alertDialog).toBeVisible();
    await alertDialog.getByRole('button', { name: 'Delete' }).click();
    await expect(alertDialog).toBeHidden();
    await expect(scheduleRow).toHaveCount(0);

    // Focus stays inside the Automations panel after deleting a row rather than dropping to body.
    const focusInsidePanel = await panel.evaluate((node) => node.contains(document.activeElement));
    expect(focusInsidePanel).toBe(true);
  });

  test('renders Automations as a TileGrid in workspace mode and passes axe @scenario:automations-workspace-list', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    const agent = await api<{ id: string }>(request, token, 'POST', '/api/agents', {
      name: `WsAuto agent ${Date.now()}`,
      provider: 'Mock Provider A',
      model: 'mock-model-a',
    });
    undo.push(async (client) => {
      await client
        .fetch(`/api/agents/${encodeURIComponent(agent.id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        })
        .catch(() => undefined);
    });

    const scheduleName = `Workspace digest ${Date.now()}`;
    const schedule = await api<Schedule>(request, token, 'POST', '/api/schedules', {
      name: scheduleName,
      prompt: 'Summarize workspace activity',
      agent_id: agent.id,
      cadence: { frequency: 'daily', hour: 9, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      clientRequestId: `ws-auto-${Date.now()}`,
    });
    undo.push(async (client) => {
      await client
        .fetch(`/api/schedules/${encodeURIComponent(schedule.id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        })
        .catch(() => undefined);
    });

    await preferWorkspace(page);
    await page.goto('/workspace/automations');

    const panel = page.getByTestId('automations-panel');
    await expect(panel).toBeVisible();
    const list = panel.getByRole('list', { name: 'Automations', exact: true });
    await expect(list.getByText(scheduleName)).toBeVisible();
    // In workspace presentation, PanelHeader portals its actions into the page header bar.
    await expect(page.getByRole('link', { name: 'Activity' })).toBeVisible();

    const wsScan = await new AxeBuilder({ page })
      .include('[data-testid="automations-panel"]')
      .analyze();
    expect(wsScan.violations).toEqual([]);

    // The card has the row's menu, reached from the keyboard, and using it does not open the card.
    const card = panel.locator(`[data-automation-id="${schedule.id}"]`);
    const more = card.getByRole('button', { name: `More options: ${scheduleName}` });
    await card.getByRole('button', { name: scheduleName }).first().focus();
    await page.keyboard.press('Tab');
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem')).toHaveText(['Edit', 'Turn off', 'Run now', 'Delete']);
    await page.getByRole('menuitem', { name: 'Turn off' }).click();
    await expect(card).toContainText('Off');
    await expect(page).toHaveURL(/\/workspace\/automations$/);

    await more.click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(card).toHaveCount(0);
  });
});
