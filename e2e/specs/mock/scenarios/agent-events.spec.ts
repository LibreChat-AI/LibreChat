import { expect, test } from '@playwright/test';
import {
  ACCOUNT,
  stage,
  review,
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
    await expect(region.getByText('This agent is not subscribed to any events.')).toBeVisible();

    /** Add: the bound install is offered by its provider and account, one event, instructions. */
    // Added from the agent's Automations section, which starts either kind on this agent.
    await page.getByTestId('agent-automations').getByTestId('automations-new').click();
    await page.getByRole('menuitem', { name: 'GitHub' }).click();
    const adding = page.getByRole('dialog', { name: 'Add event subscription' });
    await adding.getByRole('combobox', { name: 'Connection' }).click();
    await adding.getByRole('option', { name: `GitHub · ${ACCOUNT}` }).click();
    await expect(
      adding.getByRole('checkbox', { name: 'A comment is posted on an issue', exact: true }),
    ).toBeVisible();
    await expect(
      adding.getByRole('checkbox', { name: 'A comment is posted on a pull request', exact: true }),
    ).toBeVisible();
    await adding.getByRole('checkbox', { name: reviews }).check();
    await adding.getByLabel('Instructions').fill('Say what changed on this pull request.');
    await adding.getByRole('button', { name: 'Save' }).click();
    await expect(adding).toBeHidden();

    const card = region.getByTestId('event-card');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(reviews);
    await expect(card).toContainText(`GitHub · ${ACCOUNT}`);
    await expect(card.getByText('Runs without tools')).toBeVisible();
    await expect.poll(async () => (await stored()).length).toBe(1);
    // A new subscription shares one chat per pull request unless the owner picks otherwise.
    expect((await stored())[0]).toMatchObject({
      enabled: true,
      watch: false,
      group: { by: 'item' },
    });
    await expect(card.locator('[data-step="conversation"]')).toContainText(
      'One chat per pull request or issue',
    );

    /**
     * The card's menu stays open behind a dialog it opened and closes a moment after a click
     * elsewhere, so the menu button is pressed only while the menu is closed, and a press that
     * met the menu on its way out is made again.
     */
    const choose = async (item: string) => {
      const entry = page.getByRole('menuitem', { name: item });
      await expect(async () => {
        if (!(await entry.isVisible())) {
          await card
            .getByRole('button', { name: /^Event subscription options/ })
            .click({ timeout: 2_000 });
        }
        await entry.click({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
    };

    /** Allow: the whole agent, in the tool access dialog. The card stops asking for it. */
    await choose('Tool access');
    const access = page.getByRole('dialog', { name: 'Tool access' });
    await access.getByRole('checkbox', { name: 'Run the whole agent' }).check();
    await access.getByRole('button', { name: 'Confirm authorization' }).click();
    await expect(access.getByText('Tool access recorded.')).toBeVisible();
    await access.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(access).toBeHidden();
    await expect(card.getByText('Runs without tools')).toBeHidden();

    /** Edit: gather a burst for six seconds and let the agent follow pull requests. */
    await choose('Edit');
    const editing = page.getByRole('dialog', { name: 'Edit event subscription' });
    await editing.getByLabel('Gather events for').fill('6');
    await editing
      .getByRole('checkbox', {
        name: 'Let the agent follow pull requests it works on from its conversation',
      })
      .check();
    await editing.getByRole('button', { name: 'Save' }).click();
    await expect(editing).toBeHidden();
    await expect
      .poll(async () => (await stored())[0])
      .toMatchObject({ watch: true, window: { ms: 6000 } });
    /** A changed window is a changed subscription: the tools allowed before no longer apply. */
    await expect(card.getByText('Changed: allow tools again')).toBeVisible();

    /** Off, from the card's switch. */
    await card.getByRole('switch', { name: /^Subscription on/ }).click();
    await expect.poll(async () => (await stored())[0]?.enabled).toBe(false);

    /** Remove, after the confirmation. */
    await choose('Delete');
    const removing = page.getByRole('dialog', { name: 'Delete event subscription' });
    await removing.getByRole('button', { name: 'Delete' }).click();
    await expect(card).toHaveCount(0);
    await expect(region.getByText('This agent is not subscribed to any events.')).toBeVisible();
    expect(await stored()).toEqual([]);
  });
});
