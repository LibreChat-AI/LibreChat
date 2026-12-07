import { randomUUID } from 'node:crypto';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';
import { expect, test } from '../fixtures';
import { openPanel } from './panels';
import { withMongo } from '../db';

const EXPECTED_PLACEHOLDER = 'Set a custom name for the preset';

test.describe('Save As Preset placeholder', () => {
  test('Save As Preset shows the localized placeholder when opened from Parameters or Presets @scenario:save-as-preset-placeholder', async ({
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

    const title = `Placeholder preset ${randomUUID().slice(0, 8)}`;
    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
      await openPanel(page, 'parameters', 'Parameters');
      await expect(page.getByRole('region', { name: 'Sampling' })).toBeVisible();

      await page.getByRole('button', { name: 'Save As Preset' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      const input = dialog.getByRole('textbox', { name: 'Preset Name' });
      await input.fill('');
      await expect(input).toHaveAttribute('placeholder', EXPECTED_PLACEHOLDER);

      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();

      if ((page.viewportSize()?.width ?? 1280) < 768) {
        await page.getByTestId('close-sidebar-button').click();
      }

      await page.getByTestId('presets-button').first().click();
      const presets = page.getByRole('dialog', { name: 'Presets' });
      await expect(presets).toBeVisible();
      await presets.getByRole('button', { name: 'Save As Preset' }).click();

      const saveDialog = page.getByRole('dialog', { name: 'Save As Preset' });
      await expect(saveDialog).toBeVisible();
      const saveInput = saveDialog.getByRole('textbox', { name: 'Preset Name' });
      await saveInput.fill('');
      await expect(saveInput).toHaveAttribute('placeholder', EXPECTED_PLACEHOLDER);

      await saveInput.fill(title);
      await saveDialog.getByRole('button', { name: 'Save' }).click();
      await expect(saveDialog).toBeHidden();
    } finally {
      await withMongo((db) => db.collection('presets').deleteMany({ title }));
    }
  });
});
