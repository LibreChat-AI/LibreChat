import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';
import { expect, test } from '../fixtures';
import { withMongo } from '../db';

async function openEditPreset(page: Page, title: string) {
  await page.getByTestId('presets-button').first().click();
  const presets = page.getByRole('dialog', { name: 'Presets' });
  await expect(presets).toBeVisible();
  const item = presets.getByRole('button', { name: new RegExp(`^${title}`) });
  await expect(item).toBeVisible();
  await item.hover();
  const row = item.locator('..');
  await row.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog', { name: new RegExp(`Edit preset.*${title}`) });
  await expect(editor).toBeVisible();
  return editor;
}

test.describe('Edit Preset clears emptied fields', () => {
  test('clearing Custom Instructions and Max Output Tokens removes them after reload @scenario:preset-edit-clears-fields', async ({
    page,
  }) => {
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({
          response,
          json: { ...body, interface: { ...body.interface, presets: true, modelSelect: true } },
        });
      },
    );

    const title = `Clear preset ${randomUUID().slice(0, 8)}`;
    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);

      await page.getByTestId('presets-button').first().click();
      const presets = page.getByRole('dialog', { name: 'Presets' });
      await expect(presets).toBeVisible();
      await presets.getByRole('button', { name: 'Save as preset' }).click();

      const saveDialog = page.getByRole('dialog', { name: 'Save as preset' });
      await expect(saveDialog).toBeVisible();
      await saveDialog.getByRole('textbox', { name: 'Preset name' }).fill(title);
      const createRes = page.waitForResponse(
        (res) => res.url().endsWith('/api/presets') && res.request().method() === 'POST',
      );
      await saveDialog.getByRole('button', { name: 'Save' }).click();
      expect((await createRes).status()).toBe(201);
      await expect(saveDialog).toBeHidden();

      const editor = await openEditPreset(page, title);
      const customInstructions = editor.locator('#promptPrefix-dynamic-textarea');
      const maxOutputTokens = editor.locator('#max_tokens-dynamic-input');

      await customInstructions.fill('Always answer in French.');
      await maxOutputTokens.fill('512');
      await maxOutputTokens.blur();

      const setRes = page.waitForResponse(
        (res) => res.url().endsWith('/api/presets') && res.request().method() === 'POST',
      );
      await editor.getByRole('button', { name: 'Save' }).click();
      const savedWithValues = await (await setRes).json();
      expect(savedWithValues.promptPrefix).toBe('Always answer in French.');
      expect(savedWithValues.max_tokens).toBe(512);

      await customInstructions.fill('');
      await maxOutputTokens.fill('');
      await maxOutputTokens.blur();

      const clearRes = page.waitForResponse(
        (res) => res.url().endsWith('/api/presets') && res.request().method() === 'POST',
      );
      await editor.getByRole('button', { name: 'Save' }).click();
      const savedCleared = await (await clearRes).json();
      expect(savedCleared).not.toHaveProperty('promptPrefix');
      expect(savedCleared).not.toHaveProperty('max_tokens');

      await page.reload({ waitUntil: 'domcontentloaded' });
      const reloadedEditor = await openEditPreset(page, title);
      await expect(reloadedEditor.locator('#promptPrefix-dynamic-textarea')).toHaveValue('');
      await expect(reloadedEditor.locator('#max_tokens-dynamic-input')).toHaveValue('');
    } finally {
      await withMongo((db) => db.collection('presets').deleteMany({ title }));
    }
  });
});
