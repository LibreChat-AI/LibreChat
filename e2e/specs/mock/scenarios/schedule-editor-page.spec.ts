import AxeBuilder from '@axe-core/playwright';
import type { RunGrantView, TSchedule } from 'librechat-data-provider';
import type { Page, Route } from '@playwright/test';
import type { AgentSummary } from '../agents.helpers';
import { getAccessToken, requestJson, uniqueName } from '../helpers';
import { openAutomations, newAutomation } from '../automations.helpers';
import { cleanupAgent } from '../agents.helpers';
import { expect, test } from '../fixtures';

/** A schedule on its own agent, removed with it, for the editor to open. */
async function seed(page: Page) {
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentSummary>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: { name: uniqueName('Editor agent'), provider: 'Mock Provider A', model: 'mock-model-a' },
  });
  const schedule = await requestJson<TSchedule>(page, {
    path: '/api/schedules',
    token,
    method: 'POST',
    body: {
      name: uniqueName('Editor schedule'),
      prompt: 'Summarize the day',
      agent_id: agent.id,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      clientRequestId: uniqueName('editor-intent'),
    },
  });
  const cleanup = async () => {
    await requestJson(page, {
      path: `/api/schedules/${encodeURIComponent(schedule.id)}`,
      token,
      method: 'DELETE',
    }).catch(() => undefined);
    await cleanupAgent(page, agent.id);
  };
  return { token, agent, schedule, cleanup };
}

/** A grant view as the server sends it: every tool of the agent, for as long as allowed. */
function grantView(overrides: Partial<RunGrantView>): RunGrantView {
  return {
    state: 'active',
    revision: 'grant-1',
    expiresAtMs: Date.now() + 3_600_000,
    targets: [],
    allowed: {},
    changed: {},
    asking: {},
    tools: { offered: [], allowed: [] },
    everything: true,
    approval: false,
    required: false,
    requireAfterMs: null,
    offer: { digest: 'offer-stored', maxLifetimeHours: 168, everything: true },
    ...overrides,
  };
}

const fulfillJson = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

test.describe('schedule editor (panel and full page)', () => {
  test('opens a schedule in the side panel, saves, expands to full page, starts a new schedule, and passes axe @scenario:schedule-editor-opens-from-automations-and-saves', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    try {
      const panel = await openAutomations(page);
      const row = panel.locator(`[data-automation-id="${fixture.schedule.id}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });

      // Clicking the row opens the unified schedule editor inside the side panel.
      await row.getByRole('button', { name: new RegExp(`^${fixture.schedule.name}`) }).click();
      const panelEditor = page.getByTestId('automations-schedule-panel-editor');
      const form = panelEditor.getByRole('form', { name: 'Edit schedule' });
      await expect(form).toBeVisible();
      await expect(form.locator('#schedule-panel-name')).toBeFocused();

      const panelScan = await new AxeBuilder({ page })
        .include('[data-testid="automations-schedule-panel-editor"]')
        .analyze();
      expect(panelScan.violations).toEqual([]);

      const renamed = `${fixture.schedule.name} renamed`;
      await form.locator('#schedule-panel-name').fill(renamed);
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && response.url().includes('/api/schedules/'),
      );
      await panelEditor.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await saved).ok()).toBeTruthy();

      // Expand hands the schedule off to the full-page editor and closes the panel editor.
      await panelEditor.getByRole('button', { name: 'Open in full page' }).click();
      await expect(page).toHaveURL(
        new RegExp(`/workspace/automations/activity\\?schedule=${fixture.schedule.id}(&|$)`),
      );
      await expect(panelEditor).toBeHidden();
      await expect(page.getByTestId('app-pane')).not.toHaveAttribute('inert');
      await expect(page.getByRole('form', { name: 'Edit schedule' })).toBeVisible();

      const pageScan = await new AxeBuilder({ page }).include('[data-page-form]').analyze();
      expect(pageScan.violations).toEqual([]);

      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(page).not.toHaveURL(/[?&]schedule=/);

      // Reopen the panel and confirm the renamed schedule and create flow.
      const listAgain = await openAutomations(page);
      await expect(
        listAgain.locator(`[data-automation-id="${fixture.schedule.id}"]`),
      ).toContainText(renamed, { timeout: 15_000 });

      await newAutomation(page).click();
      await page.getByRole('menuitem', { name: 'Schedule', exact: true }).click();
      await expect(page.getByRole('form', { name: 'New schedule' })).toBeVisible();
      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(page.getByRole('form', { name: 'New schedule' })).toBeHidden();
    } finally {
      await fixture.cleanup();
    }
  });

  test('unsaved edits ask before leaving on the full-page editor, and Save and leave stores them first @scenario:schedule-editor-asks-before-leaving-unsaved-edits', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    try {
      const panel = await openAutomations(page);
      const row = panel.locator(`[data-automation-id="${fixture.schedule.id}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.getByRole('button', { name: new RegExp(`^${fixture.schedule.name}`) }).click();
      const panelEditor = page.getByTestId('automations-schedule-panel-editor');
      await panelEditor.getByRole('button', { name: 'Open in full page' }).click();
      await expect(page).toHaveURL(
        new RegExp(`/workspace/automations/activity\\?schedule=${fixture.schedule.id}(&|$)`),
      );
      await expect(page.getByTestId('app-pane')).not.toHaveAttribute('inert');
      const form = page.getByRole('form', { name: 'Edit schedule' });
      await expect(form).toBeVisible({ timeout: 15_000 });
      const renamed = `${fixture.schedule.name} kept`;
      await form.locator('#schedule-name').fill(renamed);

      const leave = page.getByRole('dialog', { name: 'Leave without saving?' });
      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Keep editing' }).click();
      await expect(leave).toBeHidden();
      await expect(form).toBeVisible();
      await expect(form.locator('#schedule-name')).toHaveValue(renamed);

      await page.goBack();
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Keep editing' }).click();
      await expect(form).toBeVisible();

      await page.getByRole('button', { name: 'Back to automations' }).click();
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && response.url().includes('/api/schedules/'),
      );
      await leave.getByRole('button', { name: 'Save and leave' }).click();
      expect((await saved).ok()).toBeTruthy();
      await expect(form).toBeHidden();

      const panelAfter = await openAutomations(page);
      await expect(
        panelAfter.locator(`[data-automation-id="${fixture.schedule.id}"]`),
      ).toContainText(renamed, { timeout: 15_000 });
    } finally {
      await fixture.cleanup();
    }
  });

  test('the side panel asks to confirm changed workspace roots and saves them with the tool choice @scenario:schedule-panel-confirms-workspace-roots', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    const storedRoots = [{ environmentId: 'worker', workspaceId: 'notes' }];
    /* The deployment here runs without tool consent, so the list, the offers and the save are
       answered as a consent deployment would answer them; the editor under test is real. */
    await page.route(
      (url) => url.pathname === '/api/schedules',
      async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const response = await route.fetch();
        const body = await response.json();
        return fulfillJson(route, {
          ...body,
          limits: { ...body.limits, mcpConsent: true, codeWorkspaces: true },
          schedules: body.schedules.map((item: TSchedule) =>
            item.id === fixture.schedule.id ? { ...item, codeWorkspaces: storedRoots } : item,
          ),
        });
      },
    );
    await page.route(`**/api/schedules/${fixture.schedule.id}/mcp-consent`, (route) =>
      route.request().method() === 'GET'
        ? fulfillJson(route, grantView({ codeWorkspaces: storedRoots }))
        : route.fallback(),
    );
    await page.route('**/api/schedules/mcp-consent/offer', (route) =>
      fulfillJson(
        route,
        grantView({
          state: 'missing',
          revision: null,
          everything: false,
          codeWorkspaces: null,
          offer: {
            digest: 'offer-proposed',
            workspaceDigest: 'roots-proposed',
            maxLifetimeHours: 168,
            everything: true,
          },
        }),
      ),
    );
    const patches: Record<string, unknown>[] = [];
    await page.route(`**/api/schedules/${fixture.schedule.id}`, (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patches.push(route.request().postDataJSON());
      return fulfillJson(route, {
        ...fixture.schedule,
        codeWorkspaces: null,
        configRevision: (fixture.schedule.configRevision ?? 0) + 1,
      });
    });
    try {
      const panel = await openAutomations(page);
      const row = panel.locator(`[data-automation-id="${fixture.schedule.id}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.getByRole('button', { name: new RegExp(`^${fixture.schedule.name}`) }).click();
      const panelEditor = page.getByTestId('automations-schedule-panel-editor');
      const form = panelEditor.getByRole('form', { name: 'Edit schedule' });
      await expect(form).toBeVisible();
      await expect(form.getByText('notes', { exact: true })).toBeVisible();
      await expect(form.getByText('What this schedule may use')).toBeVisible();

      const confirm = form.getByRole('checkbox', {
        name: 'Confirm the tool access and workspace choices shown here',
      });
      await expect(confirm).toBeHidden();
      const save = panelEditor.getByRole('button', { name: 'Save', exact: true });
      await expect(save).toBeDisabled();

      await form.getByRole('button', { name: 'Clear', exact: true }).click();
      await expect(confirm).toBeVisible();
      await expect(save).toBeDisabled();

      const scan = await new AxeBuilder({ page })
        .include('[data-testid="automations-schedule-panel-editor"]')
        .analyze();
      expect(scan.violations).toEqual([]);

      await confirm.check();
      await expect(save).toBeEnabled();
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          response.url().endsWith(`/api/schedules/${fixture.schedule.id}`),
      );
      await save.click();
      expect((await saved).ok()).toBeTruthy();
      expect(patches).toHaveLength(1);
      expect(patches[0]).toMatchObject({
        codeWorkspaces: null,
        authorization: {
          offerDigest: 'offer-proposed',
          workspaceDigest: 'roots-proposed',
          everything: true,
        },
      });
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await fixture.cleanup();
    }
  });
});
