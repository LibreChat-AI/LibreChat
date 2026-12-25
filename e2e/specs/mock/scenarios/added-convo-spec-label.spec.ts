import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';

const SPEC_ENDPOINT = MOCK_ENDPOINTS[0].label;
const SPEC_MODEL = MOCK_ENDPOINTS[0].model;

const ADDED_CONVO_SPECS = [
  {
    name: 'everyday-spec',
    label: {
      en: 'Everyday Spec',
      de: 'Alltag-Spezifikation',
    },
    preset: {
      endpoint: SPEC_ENDPOINT,
      model: SPEC_MODEL,
    },
  },
  {
    name: 'fast-spec',
    label: 'Fast Spec',
    preset: {
      endpoint: SPEC_ENDPOINT,
      model: SPEC_MODEL,
    },
  },
];

async function stubAddedConvoSpecs(page: Page) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    const existing = (config.modelSpecs as Record<string, unknown> | undefined) ?? {};
    const existingList = Array.isArray(existing.list) ? existing.list : [];
    await route.fulfill({
      response,
      json: {
        ...config,
        modelSpecs: {
          ...existing,
          list: [...ADDED_CONVO_SPECS, ...existingList],
        },
      },
    });
  });
}

async function addMultiConversation(page: Page, mobileMenuPattern: RegExp) {
  const addButton = page.getByTestId('add-multi-convo-button');
  if (await addButton.isVisible()) {
    await addButton.click();
    return;
  }
  const overflowMenu = page.getByTestId('header-overflow-menu');
  await expect(overflowMenu).toBeVisible();
  await overflowMenu.click();
  const menuItem = page.getByRole('menuitem', { name: mobileMenuPattern });
  await expect(menuItem).toBeVisible();
  await menuItem.click();
}

test.describe('added conversation model spec label', () => {
  test('shows the model spec label on the added-conversation chip and falls back to modelDisplayLabel without a spec @scenario:added-convo-chip-shows-model-spec-label', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await stubAddedConvoSpecs(page);

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });

    const trigger = page.getByTestId('model-selector-button').first();
    await expect(trigger).toBeVisible({ timeout: 15_000 });

    await trigger.click();
    const everydayOption = page.getByRole('treeitem', { name: /Everyday Spec/ }).first();
    await expect(everydayOption).toBeVisible();
    await everydayOption.click();
    await expect(trigger).toContainText('Everyday Spec');

    await addMultiConversation(page, /Add multi-conversation/i);

    await trigger.click();
    const fastOption = page.getByRole('treeitem', { name: /Fast Spec/ }).first();
    await expect(fastOption).toBeVisible();
    await fastOption.click();
    await expect(trigger).toContainText('Fast Spec');

    await expect(page.getByText('+ Everyday Spec', { exact: true })).toBeVisible();
    await expect(page.getByText(`+ ${SPEC_ENDPOINT}`, { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Close added conversation' }).click();
    await expect(page.getByText('+ Everyday Spec', { exact: true })).toHaveCount(0);

    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await addMultiConversation(page, /Add multi-conversation/i);
    await expect(page.getByText(`+ ${SPEC_ENDPOINT}`, { exact: true })).toBeVisible();
  });

  test('renders the localized model spec label on the added-conversation chip @scenario:added-convo-chip-localizes-model-spec-label', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await stubAddedConvoSpecs(page);
    await page.addInitScript(() => {
      window.localStorage.setItem('lang', JSON.stringify('de-DE'));
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });

    const trigger = page.getByTestId('model-selector-button').first();
    await expect(trigger).toBeVisible({ timeout: 15_000 });

    await trigger.click();
    const localizedOption = page.getByRole('treeitem', { name: /Alltag-Spezifikation/ }).first();
    await expect(localizedOption).toBeVisible();
    await localizedOption.click();
    await expect(trigger).toContainText('Alltag-Spezifikation');

    await addMultiConversation(page, /Mehrere Chats hinzufügen|Add multi-conversation/i);

    await expect(page.getByText('+ Alltag-Spezifikation', { exact: true })).toBeVisible();
    await expect(page.getByText(`+ ${SPEC_ENDPOINT}`, { exact: true })).toHaveCount(0);
  });
});
