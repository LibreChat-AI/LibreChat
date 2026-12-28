import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH, fetchJson, getAccessToken, requestJson } from './helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from './agents.helpers';

type SavedAgent = { id: string; tools?: string[]; memory_access?: string | null };

const readAgent = async (page: Page, id: string) =>
  fetchJson<SavedAgent>(page, `/api/agents/${id}/expanded`, await getAccessToken(page));

/** Opens the memory choice from the agent's tools and returns its dialog. */
async function openMemory(page: Page, form: Locator) {
  const row = form.getByRole('listitem').filter({ hasText: 'Memory' });
  await row.hover();
  await row.getByRole('button', { name: 'Configure' }).click();
  const dialog = page.getByRole('dialog', { name: 'Memory' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openAgent(page: Page, name: string) {
  const form = await openAgentBuilder(page);
  await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(form.getByLabel('Agent name')).toHaveValue(name);
  return form;
}

test.describe('agent memory choice', () => {
  test('keeps what the owner chooses, and chooses nothing by itself', async ({ page }) => {
    const name = uniqueAgentName('E2E Memory Agent');
    let id: string | undefined;

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      ({ id } = await requestJson<SavedAgent>(page, {
        path: '/api/agents',
        token: await getAccessToken(page),
        method: 'POST',
        body: {
          name,
          description: 'Agent whose owner has not chosen yet.',
          instructions: 'Answer briefly.',
          provider: 'Mock Provider A',
          model: 'mock-model-a',
          model_parameters: {},
        },
      }));
      const agentId = id;

      const form = await openAgent(page, name);
      const row = form.getByRole('listitem').filter({ hasText: 'Memory' });
      await expect(row).toContainText('Not chosen yet');

      const save = async () => {
        const saved = page.waitForResponse(
          (response) =>
            response.request().method() === 'PATCH' &&
            response.url().endsWith(`/api/agents/${agentId}`),
        );
        await form.getByRole('button', { name: 'Save', exact: true }).click();
        expect((await saved).ok()).toBe(true);
      };

      await form.getByLabel('Agent name').fill(`${name} renamed`);
      await save();
      expect((await readAgent(page, agentId)).memory_access ?? null).toBeNull();

      let dialog = await openMemory(page, form);
      await expect(dialog.getByRole('radio', { name: 'Read only' })).not.toBeChecked();
      await expect(
        dialog.getByText('API calls and events sent with an API key get none until you choose.'),
      ).toBeVisible();
      await dialog.getByText('Never', { exact: true }).click();
      await expect(dialog.getByText('Where memories are kept')).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(row).toContainText('Never');
      await save();
      expect(await readAgent(page, agentId)).toMatchObject({ memory_access: 'none', tools: [] });

      await page.reload();
      const reopened = await openAgent(page, `${name} renamed`);
      dialog = await openMemory(page, reopened);
      await expect(dialog.getByRole('radio', { name: 'Never' })).toBeChecked();
    } finally {
      await cleanupAgent(page, id);
    }
  });
});
