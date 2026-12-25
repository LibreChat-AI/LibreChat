import type { Page } from '@playwright/test';
import { cleanupAgent, createAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { MOCK_ENDPOINTS, getAccessToken } from '../helpers';
import { expect, test, unroute } from '../fixtures';

async function pickMockModel(page: Page) {
  const form = page.getByRole('form', { name: 'Agent configuration form' });
  await form.locator('label[for="provider"] + button').click();
  await expect(form.getByText('Model parameters', { exact: true })).toBeVisible();

  await form.locator('#provider').click();
  await page.getByRole('treeitem', { name: MOCK_ENDPOINTS[0].label }).click();

  /** On mobile the pin button stays visible inside the option, so its accessible
   *  name is `"<model> Pin"`; match by prefix and click the model text itself. */
  const modelOption = page
    .getByRole('option', {
      name: new RegExp(`^${MOCK_ENDPOINTS[0].model}(?:\\b|$)`),
    })
    .first();
  await modelOption.getByText(MOCK_ENDPOINTS[0].model, { exact: true }).click();
  await expect(form.locator('#provider')).toContainText(MOCK_ENDPOINTS[0].model);

  await form.getByRole('button', { name: 'Back to builder' }).click();
  await expect(form).toBeVisible();
}

/**
 * When saving an agent fails with a validation or content-filter response, the
 * Agent Builder toast must surface the server's explanation (and offending
 * `agent_ids` when present) instead of only the generic HTTP status text.
 */
test.describe('agent save error details', () => {
  test('updating an agent surfaces the server validation detail and agent_ids in the error toast @scenario:agent-update-save-error-surfaces-server-detail', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const name = uniqueAgentName('E2E Save Error Update');
    const serverError = 'One or more agents referenced in subagents do not exist';
    const offendingIds = ['agent_deleted_1', 'agent_deleted_2'];

    await page.goto('/c/new', { timeout: 10000 });
    const token = await getAccessToken(page);
    const agent = await createAgent(page, token, name);
    const agentId = agent.id;

    const patchPattern = new RegExp(`/api/agents/${agentId}$`);
    await page.route(patchPattern, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error: serverError,
          agent_ids: offendingIds,
        }),
      });
    });

    try {
      const form = await openAgentBuilder(page);
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name, exact: true }).click();
      await expect(form.getByLabel('Agent name')).toHaveValue(name);

      await form.getByLabel('Agent name').fill(`${name} Edited`);
      await form.getByRole('button', { name: 'Save', exact: true }).click();

      const toast = page.locator('.toast-root[data-state="open"]');
      await expect(toast).toContainText(serverError);
      await expect(toast).toContainText(`(${offendingIds.join(', ')})`);
      await expect(toast).not.toContainText('Request failed with status code 400');
    } finally {
      if (!page.isClosed()) {
        await unroute(page, patchPattern);
        await cleanupAgent(page, agentId);
      }
    }
  });

  test('creating an agent surfaces the server message instead of a machine error code @scenario:agent-create-save-error-surfaces-server-detail', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const name = uniqueAgentName('E2E Save Error Create');
    const serverMessage =
      'Submitted content contains a restricted phrase. Remove it and try again.';
    const postPattern = /\/api\/agents$/;

    await page.route(postPattern, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'content_filter_block',
          message: serverMessage,
        }),
      });
    });

    try {
      const form = await openAgentBuilder(page);
      const createNew = form.getByRole('button', { name: 'Create new agent' });
      if (await createNew.isVisible().catch(() => false)) {
        await createNew.click();
      }

      await form.getByLabel('Agent name').fill(name);
      await form
        .getByRole('textbox', { name: 'Instructions', exact: true })
        .fill('Answer with the mock model.');
      await pickMockModel(page);

      await form.getByRole('button', { name: 'Create', exact: true }).click();

      const toast = page.locator('.toast-root[data-state="open"]');
      await expect(toast).toContainText(serverMessage);
      await expect(toast).not.toContainText('content_filter_block');
      await expect(toast).not.toContainText('Request failed with status code 400');
    } finally {
      if (!page.isClosed()) {
        await unroute(page, postPattern);
      }
    }
  });
});
