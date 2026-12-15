import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { inOneProject, repoRoot } from './lint.helpers';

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

    const localizedOption = page.getByRole('option', { name: /Intelligenter Assistent/ });
    await expect(localizedOption).toBeVisible();
    await localizedOption.hover();
    await expect(page.getByRole('tooltip')).toContainText('Ideal für komplexe Denkaufgaben');
    await expect(page.getByRole('option', { name: /Plain Assistant/ })).toBeVisible();

    const search = page.locator('#model-search');
    await search.fill('Smart');
    await expect(localizedOption).toBeVisible();
    await localizedOption.hover();
    await expect(page.getByRole('tooltip')).toContainText('Ideal für komplexe Denkaufgaben');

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
    const englishOption = page.getByRole('option', { name: /Smart Assistant/ });
    await expect(englishOption).toBeVisible();
    await englishOption.hover();
    await expect(page.getByRole('tooltip')).toContainText('Best for complex reasoning tasks');
    await englishOption.click();
    await expect(triggerAfter).toContainText('Smart Assistant');
    await expect(
      page.getByText('Best for complex reasoning tasks', { exact: true }).first(),
    ).toBeVisible();
  });

  test('validates localized model spec schemas, handoffs, and senders on server packages @scenario:localized-model-spec-server-schema-and-senders', () => {
    inOneProject();
    test.setTimeout(120_000);
    const jestBin = resolve(repoRoot, 'node_modules/.bin/jest');
    const runs: Array<{ cwd: string; args: string[] }> = [
      {
        cwd: resolve(repoRoot, 'packages/data-provider'),
        args: ['specs/config-schemas.spec.ts', 'specs/parsers.spec.ts', '--maxWorkers=1'],
      },
      {
        cwd: resolve(repoRoot, 'packages/api'),
        args: ['src/agents/sender.spec.ts', 'src/agents/specs.spec.ts', '--maxWorkers=1'],
      },
      {
        cwd: resolve(repoRoot, 'packages/chat'),
        args: ['src/core/__tests__/sender.spec.ts', '--maxWorkers=1'],
      },
    ];

    for (const run of runs) {
      const result = spawnSync(jestBin, run.args, {
        cwd: run.cwd,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout: 90_000,
      });
      if (result.error || result.status !== 0) {
        throw new Error(
          `jest failed in ${run.cwd} (${result.error?.message ?? result.status}):\n${result.stdout ?? ''}${result.stderr ?? ''}`,
        );
      }
    }
  });
});
