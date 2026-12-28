import { NEW_CHAT_PATH } from '../helpers';
import { expect, test } from '../fixtures';

const LOCALIZED_SPECS = [
  {
    name: 'localized-assistant',
    label: {
      en: 'Smart Assistant',
      de: 'Intelligenter Assistent',
      fr: 'Assistant intelligent',
    },
    description: {
      en: 'Best for complex reasoning tasks',
      de: 'Ideal für komplexe Denkaufgaben',
      fr: 'Idéal pour les tâches complexes',
    },
    showOnLanding: true,
    preset: {
      endpoint: 'Mock Provider A',
      model: 'mock-model-a',
    },
  },
  {
    name: 'plain-assistant',
    label: 'Plain Assistant',
    description: 'Always plain text',
    preset: {
      endpoint: 'Mock Provider A',
      model: 'mock-model-a',
    },
  },
];

async function stubLocalizedModelSpecs(page: import('@playwright/test').Page) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    const existing = (config.modelSpecs as Record<string, unknown> | undefined) ?? {};
    const existingList = Array.isArray(existing.list) ? existing.list : [];
    const existingInterface = (config.interface as Record<string, unknown> | undefined) ?? {};
    await route.fulfill({
      response,
      json: {
        ...config,
        interface: {
          ...existingInterface,
          landingHeading: 'entity',
        },
        modelSpecs: {
          ...existing,
          list: [...LOCALIZED_SPECS, ...existingList],
        },
      },
    });
  });
}

test.describe('localized model specs', () => {
  test('renders localized model spec labels and descriptions across selector, search, and landing @scenario:localized-model-spec-renders-per-language', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await stubLocalizedModelSpecs(page);
    await page.addInitScript(() => {
      window.localStorage.setItem('lang', JSON.stringify('de-DE'));
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });

    const trigger = page.getByTestId('model-selector-button').first();
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.click();

    const localizedRow = page.getByRole('treeitem', { name: /Intelligenter Assistent/ });
    await expect(localizedRow).toBeVisible();
    await expect(localizedRow).toContainText('Ideal für komplexe Denkaufgaben');
    await expect(page.getByRole('treeitem', { name: /Plain Assistant/ })).toBeVisible();

    const search = page.locator('#model-search');
    await search.fill('Smart');
    const localizedOption = page.getByRole('option', { name: /Intelligenter Assistent/ });
    await expect(localizedOption).toBeVisible();
    await expect(localizedOption).toContainText('Ideal für komplexe Denkaufgaben');

    await localizedOption.click();
    await expect(trigger).toContainText('Intelligenter Assistent');
    await expect(
      page.getByText('Ideal für komplexe Denkaufgaben', { exact: true }).first(),
    ).toBeVisible();
    await expect(page.locator('#prompt-textarea')).toHaveAttribute(
      'placeholder',
      /Intelligenter Assistent/,
    );

    await page.evaluate(() => {
      window.localStorage.setItem('lang', JSON.stringify('en-US'));
    });
    await page.addInitScript(() => {
      window.localStorage.setItem('lang', JSON.stringify('en-US'));
    });
    await page.reload({ timeout: 15_000 });

    const triggerAfter = page.getByTestId('model-selector-button').first();
    await expect(triggerAfter).toBeVisible({ timeout: 15_000 });
    await triggerAfter.click();
    const englishOption = page.getByRole('treeitem', { name: /Smart Assistant/ });
    await expect(englishOption).toBeVisible();
    await expect(englishOption).toContainText('Best for complex reasoning tasks');
    await englishOption.click();
    await expect(triggerAfter).toContainText('Smart Assistant');
    await expect(
      page.getByText('Best for complex reasoning tasks', { exact: true }).first(),
    ).toBeVisible();
  });
});
