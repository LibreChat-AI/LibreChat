import { expect, test } from '@playwright/test';
import type { ConsoleMessage, Page } from '@playwright/test';
import { createAgent, cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { getAccessToken, NEW_CHAT_PATH } from '../helpers';

/**
 * Saving an Agent Action used to `console.log` the whole auth form, which
 * holds the plaintext API key, so the secret reached the browser console where
 * extensions, session-replay and error-monitoring SDKs can read it. This drives
 * the real Action builder with an API key and asserts the save request carries
 * the key while nothing written to the console does.
 */

const API_KEY = 'e2e-action-secret-7f3c91d2';

const OPENAPI_SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'E2E Console Secret API', version: '1.0.0' },
  servers: [{ url: 'https://example.com' }],
  paths: {
    '/widgets': {
      get: { operationId: 'e2eConsoleListWidgets', responses: { '200': { description: 'ok' } } },
    },
  },
});

async function openAction(page: Page, name: string) {
  const form = await openAgentBuilder(page, { navigate: false });
  await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(form.getByLabel('Agent name')).toHaveValue(name);
  await form.getByRole('button', { name: 'Add tools' }).click();
  const library = page.getByRole('dialog', { name: 'Tool Library' });
  await library.getByRole('button', { name: 'Create new…' }).click();
  await page.getByRole('menuitem', { name: 'Actions' }).click();
  const action = page.getByRole('dialog', { name: 'New action' });
  await expect(action).toBeVisible();
  return action;
}

/** Serializes every argument, so an object logged by reference is searched by its contents. */
async function consoleText(message: ConsoleMessage): Promise<string> {
  const args = await Promise.all(message.args().map((arg) => arg.jsonValue().catch(() => '')));
  return `${message.text()} ${JSON.stringify(args)}`;
}

test.describe('action auth console', () => {
  test('saving an Action with an API key writes no secret to the console @scenario:action-auth-no-console-secret', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const pending: Promise<string>[] = [];
    page.on('console', (message) => {
      pending.push(consoleText(message));
    });

    const name = uniqueAgentName('E2E Action Auth');
    await page.goto(NEW_CHAT_PATH);
    const agent = await createAgent(page, await getAccessToken(page), name);
    try {
      const action = await openAction(page, name);
      await action.getByRole('textbox', { name: 'Schema' }).fill(OPENAPI_SPEC);
      await expect(action.getByText('e2eConsoleListWidgets')).toBeVisible();

      await action.getByRole('button', { name: /^None/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Authentication' });
      await dialog.getByRole('radio', { name: 'API Key' }).click();
      await dialog.locator('#auth-api-key').fill(API_KEY);
      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(dialog).toBeHidden();

      const save = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname ===
            `/api/agents/actions/${encodeURIComponent(agent.id)}`,
      );
      await action.getByRole('button', { name: 'Create', exact: true }).click();
      const saved = await save;
      expect(saved.ok()).toBe(true);
      expect(saved.request().postData() ?? '').toContain(API_KEY);

      const logged = await Promise.all(pending);
      expect(logged.filter((line) => line.includes(API_KEY))).toEqual([]);
    } finally {
      await cleanupAgent(page, agent.id);
    }
  });
});
