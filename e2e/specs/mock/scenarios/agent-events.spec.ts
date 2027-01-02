import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import {
  REPO,
  ACCOUNT,
  stage,
  review,
  grantOf,
  deliver,
  subscribe,
  openEvents,
  undoAfterEach,
  setRuntimeEvents,
  listSubscriptions,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getAccessToken } from '../helpers';

/**
 * Agent events against the fake GitHub App (`e2e/setup/fake-github-app.js`). The lane runs with
 * events off: each scenario turns them on for itself, and they are turned off again after it
 * whatever happened, so the file runs in the serial project.
 */
test.describe('agent events', () => {
  /** An action that cannot find its target fails by itself, instead of at the test's deadline. */
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('a signed GitHub delivery is routed, a forged one refused and a reader skipped @scenario:event-delivery-verified-and-routed', async ({
    page,
    request,
  }) => {
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events ingress');
    undo.push(staged.cleanup);
    await subscribe(request, token, { connection: staged.connection, agentId: staged.agent.id });

    /** Signed with the app's secret, by an account that may push: one subscription takes it. */
    const routed = await deliver(request, 'pull_request_review', review(42, 4201));
    expect(routed).toEqual({
      status: 202,
      body: { code: 'routed', enqueued: 1, duplicates: 0, skipped: {} },
    });

    /** The same body again is the same event: nothing is queued twice. */
    const again = await deliver(request, 'pull_request_review', review(42, 4201));
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ enqueued: 0, duplicates: 1 });

    /** A signature made with any other secret is refused before the body is read as an event. */
    const forged = await deliver(request, 'pull_request_review', review(42, 4202), 'not-it');
    expect(forged).toEqual({ status: 401, body: { code: 'signature' } });

    /** The subscription lets people with write access start a run; this account only reads. */
    const reader = await deliver(
      request,
      'pull_request_review',
      review(42, 4203, 'example-reader'),
    );
    expect(reader.status).toBe(202);
    expect(reader.body).toMatchObject({ enqueued: 0, skipped: { actor: 1 } });
  });

  test('an owner subscribes an agent, allows it tools, edits and removes the subscription in the builder @scenario:event-subscription-managed-in-builder', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    /** One tool of the lane's stdio MCP server, so there is something to allow. */
    const staged = await stage(request, token, 'Events builder', ['remember_fact_mcp_e2e-memory']);
    undo.push(staged.cleanup);
    const stored = async () =>
      (await listSubscriptions(request, token, staged.agent.id)).subscriptions;
    const reviews = 'A pull request review is submitted';

    const region = await openEvents(page, staged.agent.name);
    await expect(region.getByText('This agent is not subscribed to any events')).toBeVisible();

    /** Add: starts from Agent Builder's Automations section, opening the unified side-panel editor. */
    await page.getByTestId('agent-automations').getByTestId('automations-new').click();
    await page.getByRole('menuitem', { name: 'GitHub' }).click();
    const editor = page.getByTestId('automations-event-panel-editor');
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('form', { name: 'Add event subscription' })).toBeVisible();

    const createScan = await new AxeBuilder({ page })
      .include('[data-testid="automations-event-panel-editor"]')
      .analyze();
    expect(createScan.violations).toEqual([]);

    const connectionCombo = editor.getByRole('combobox', { name: 'Connection' });
    await connectionCombo.click();
    await page.getByRole('option', { name: `GitHub · ${ACCOUNT}` }).click();

    await editor.getByLabel('Repositories').fill(REPO);

    await editor.getByRole('combobox', { name: 'Start a run when' }).click();
    await expect(
      page.getByRole('option', { name: 'A comment is posted on an issue', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('option', { name: 'A comment is posted on a pull request', exact: true }),
    ).toBeVisible();
    await page.getByRole('option', { name: reviews, exact: true }).click();
    await page.keyboard.press('Escape');

    await editor.getByLabel('Instructions').fill('Say what changed on this pull request.');
    /** No tool starts allowed. Left so here, to allow one in the dialog below. */
    const tool = 'remember_fact on e2e-memory';
    await expect(editor.getByRole('checkbox', { name: tool })).not.toBeChecked();
    await editor.getByRole('button', { name: 'Create' }).click();
    await expect(editor).toBeHidden();

    const panel = page.getByTestId('automations-panel');
    await expect(panel).toBeVisible();
    const row = panel.locator('[data-automation-id]', { hasText: reviews }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText(staged.agent.name);
    await expect.poll(async () => (await stored()).length).toBe(1);
    // A new subscription shares one chat per pull request unless the owner picks otherwise.
    expect((await stored())[0]).toMatchObject({
      enabled: true,
      watch: false,
      group: { by: 'item' },
    });

    /** Agent Builder now shows the compact count summary and Manage link back to the panel. */
    const builderSection = await openEvents(page, staged.agent.name);
    await expect(builderSection.getByTestId('agent-automations-summary')).toHaveText(
      '1 event trigger',
    );
    await builderSection.getByTestId('agent-automations-manage').click();
    await expect(panel).toBeVisible();
    await expect(row).toBeVisible();

    /** Open in the side-panel editor: check tool-access warning, default grouping, and a11y. */
    await row
      .getByRole('button', { name: new RegExp(reviews) })
      .first()
      .click();
    await expect(editor).toBeVisible();
    await expect(editor.getByText('Runs without tools')).toBeVisible();

    const editScan = await new AxeBuilder({ page })
      .include('[data-testid="automations-event-panel-editor"]')
      .analyze();
    expect(editScan.violations).toEqual([]);

    /** Allow: the agent's tool by name, in the tool access dialog. The warning clears. */
    await editor.getByRole('button', { name: 'Tool access' }).first().click();
    const access = page.getByRole('dialog', { name: 'Tool access' });
    await expect(access.getByRole('checkbox', { name: tool })).not.toBeChecked();
    await access.getByRole('checkbox', { name: tool }).check();
    await access.getByRole('button', { name: 'Confirm authorization' }).click();
    await expect(access.getByText('Tool access recorded.')).toBeVisible();
    await access.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(access).toBeHidden();
    await expect(editor.getByText('Runs without tools')).toBeHidden();

    /** Edit: expand delivery options, verify grouping, gather a burst for 6s and enable watch. */
    const deliveryToggle = editor.getByRole('button', { name: /Conversation and reply/ });
    await deliveryToggle.click();
    await expect(editor.getByRole('radio', { name: 'Pull request or issue' })).toBeChecked();
    await editor.getByLabel('Gather events for').fill('6');
    await editor
      .getByRole('checkbox', {
        name: 'Let the agent follow pull requests it works on from its conversation',
      })
      .check();
    await expect(editor.getByText(/^Saving allows these tools until/)).toBeVisible();
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect
      .poll(async () => (await stored())[0])
      .toMatchObject({ watch: true, window: { ms: 6000 } });
    /** The owner's save renewed the access the form named, for the subscription as it now is. */
    const [{ id }] = await stored();
    await expect.poll(async () => (await grantOf(request, token, id)).state).toBe('active');
    await expect(editor.getByText('Changed: allow tools again')).toBeHidden();

    /** Off, from the editor's Enabled switch. */
    await editor.getByRole('switch', { name: 'Enabled' }).click();
    await expect.poll(async () => (await stored())[0]?.enabled).toBe(false);

    /** Expand to full-page editor and verify accessibility there too. */
    await editor.getByRole('button', { name: 'Open in full page' }).click();
    await expect(page).toHaveURL(/\/workspace\/automations\/activity\?subscription=/);
    await expect(page.getByTestId('app-pane')).not.toHaveAttribute('inert');
    await expect(page.getByRole('form', { name: 'Edit event subscription' })).toBeVisible();
    const pageScan = await new AxeBuilder({ page }).include('[data-page]').analyze();
    expect(pageScan.violations).toEqual([]);

    /** Remove, after the AlertDialog confirmation. */
    await page.getByRole('button', { name: 'Delete' }).click();
    const removing = page.getByRole('alertdialog');
    await removing.getByRole('button', { name: 'Delete' }).click();
    await expect.poll(async () => (await stored()).length).toBe(0);

    await page.goto('/c/new');
    const afterRemove = await openEvents(page, staged.agent.name);
    await expect(afterRemove.getByText('This agent is not subscribed to any events')).toBeVisible();
    expect(await stored()).toEqual([]);
  });
});
