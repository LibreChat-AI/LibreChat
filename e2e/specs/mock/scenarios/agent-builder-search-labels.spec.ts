import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { openAgentBuilder } from '../agents.helpers';

async function assertSearchInputLabeled(
  page: Page,
  scopeSelector: string,
  input: Locator,
  expectedName: string,
) {
  await expect(input).toBeVisible();

  const labelInfo = await input.evaluate((element) => {
    const htmlInput = element as HTMLInputElement;
    const labelTexts = Array.from(htmlInput.labels ?? []).map((label) =>
      (label.textContent ?? '').trim(),
    );
    return {
      labelTexts,
      ariaLabel: htmlInput.getAttribute('aria-label'),
    };
  });

  const hasExplicitLabel =
    labelInfo.labelTexts.includes(expectedName) || labelInfo.ariaLabel === expectedName;
  expect(
    hasExplicitLabel,
    `Expected explicit label "${expectedName}", got labels=${JSON.stringify(labelInfo.labelTexts)} aria-label=${JSON.stringify(labelInfo.ariaLabel)}`,
  ).toBe(true);

  const axeResults = await new AxeBuilder({ page })
    .include(scopeSelector)
    .withRules(['label', 'aria-input-field-name'])
    .analyze();
  expect(axeResults.violations.map((v) => v.id)).toEqual([]);
}

test.describe('Agent Builder search input accessible labels', () => {
  test('agent, category, and model search comboboxes expose associated labels before and after input @scenario:agent-builder-combobox-search-labels', async ({
    page,
  }) => {
    const form = await openAgentBuilder(page);

    // 1. Agent selector ("Search agents by name")
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    const agentDialog = page.getByRole('dialog', { name: 'Agent', exact: true });
    await expect(agentDialog).toBeVisible();
    const agentDialogId = await agentDialog.getAttribute('id');
    expect(agentDialogId).toBeTruthy();

    const agentSearch = agentDialog.getByLabel('Search agents by name', { exact: true });
    await assertSearchInputLabeled(
      page,
      `[id="${agentDialogId}"]`,
      agentSearch,
      'Search agents by name',
    );
    await agentSearch.fill('test');
    await expect(agentSearch).toHaveValue('test');
    await expect(
      agentDialog.getByRole('combobox', { name: 'Search agents by name', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(agentDialog).toBeHidden();

    // 2. Category selector ("Search categories...")
    const categoryTrigger = form.locator('#category-selector');
    await categoryTrigger.scrollIntoViewIfNeeded();
    await categoryTrigger.click();
    const categoryDialog = page.getByRole('dialog', {
      name: "Agent's category selector",
      exact: true,
    });
    await expect(categoryDialog).toBeVisible();
    const categoryDialogId = await categoryDialog.getAttribute('id');
    expect(categoryDialogId).toBeTruthy();

    const categorySearch = categoryDialog.getByLabel('Search categories...', { exact: true });
    await assertSearchInputLabeled(
      page,
      `[id="${categoryDialogId}"]`,
      categorySearch,
      'Search categories...',
    );
    await categorySearch.fill('General');
    await expect(categorySearch).toHaveValue('General');
    await expect(
      categoryDialog.getByRole('combobox', { name: 'Search categories...', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('option', { name: 'General', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(categoryDialog).toBeHidden();

    // 3. Model selector ("Search models..."): in the side panel, clicking Model
    // navigates into Model Parameters where the ModelSelect combobox button lives.
    const modelTrigger = form.locator('#provider');
    await modelTrigger.scrollIntoViewIfNeeded();
    await modelTrigger.click();
    const modelPanelHeading = form.getByRole('heading', { name: 'Model parameters', exact: true });
    if (await modelPanelHeading.isVisible()) {
      await form.locator('#provider').click();
    }
    const modelSearch = page.getByRole('combobox', { name: 'Search models...', exact: true });
    await expect(modelSearch).toBeVisible();
    const modelDialog = modelSearch.locator('xpath=ancestor::*[@role="dialog"][1]');
    const modelDialogId = await modelDialog.getAttribute('id');
    expect(modelDialogId).toBeTruthy();

    await assertSearchInputLabeled(
      page,
      `[id="${modelDialogId}"]`,
      modelSearch,
      'Search models...',
    );
    await modelSearch.fill('mock');
    await expect(modelSearch).toHaveValue('mock');
    await expect(
      page.getByRole('combobox', { name: 'Search models...', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('tools library search input exposes an associated label before and after input @scenario:agent-builder-tools-search-label', async ({
    page,
  }) => {
    const form = await openAgentBuilder(page);
    const addTools = form.getByRole('button', { name: 'Add tools', exact: true });
    await addTools.scrollIntoViewIfNeeded();
    await addTools.click();

    const library = page.getByRole('dialog', { name: 'Tool library', exact: true });
    await expect(library).toBeVisible();

    const toolsSearch = library.getByRole('textbox', { name: 'Search tools…', exact: true });
    await assertSearchInputLabeled(page, '[role="dialog"]', toolsSearch, 'Search tools…');

    await toolsSearch.fill('code');
    await expect(toolsSearch).toHaveValue('code');
    await expect(
      library.getByRole('textbox', { name: 'Search tools…', exact: true }),
    ).toBeVisible();
  });
});
