import type { TModelSpec, TStartupConfig } from 'librechat-data-provider';
import {
  NEW_CHAT_PATH,
  modelSelectorTrigger,
  selectMockEndpoint,
  selectModelSpec,
} from '../helpers';
import { expect, test } from '../fixtures';

const SPEC_GREETING = 'This greeting belongs to Greeting Spec only.';
const GREETING_SPEC: TModelSpec = {
  name: 'e2e-greeting-spec',
  label: 'Greeting Spec',
  default: true,
  preset: {
    endpoint: 'openAI',
    model: 'gpt-4o',
    greeting: SPEC_GREETING,
  },
};

const CUSTOM_ENDPOINT = { label: 'Mock Provider C', model: 'mock-model-c' };

test.describe('model spec greeting reset', () => {
  test('clears a model spec greeting when switching to a custom endpoint or plain spec @scenario:spec-greeting-clears-on-endpoint-and-spec-switch', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = (await response.json()) as TStartupConfig;
      const list = (config.modelSpecs?.list ?? []).map((spec) => ({
        ...spec,
        default: false,
        softDefault: false,
      }));
      await route.fulfill({
        response,
        json: {
          ...config,
          interface: { ...(config.interface ?? {}), modelSelect: true },
          modelSpecs: {
            ...(config.modelSpecs ?? {}),
            prioritize: true,
            list: [GREETING_SPEC, ...list],
          },
        },
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await page.evaluate(() => localStorage.clear());
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });

    const trigger = modelSelectorTrigger(page);
    await expect(trigger).toContainText('Greeting Spec', { timeout: 15000 });
    await expect(page.getByText(SPEC_GREETING, { exact: true })).toBeVisible({ timeout: 15000 });

    await selectMockEndpoint(page, CUSTOM_ENDPOINT);
    await expect(page.getByText(SPEC_GREETING, { exact: true })).toHaveCount(0);

    await selectModelSpec(page, 'Greeting Spec');
    await expect(page.getByText(SPEC_GREETING, { exact: true })).toBeVisible({ timeout: 15000 });

    await selectModelSpec(page, 'Mock Provider B');
    await expect(page.getByText(SPEC_GREETING, { exact: true })).toHaveCount(0);
  });
});
