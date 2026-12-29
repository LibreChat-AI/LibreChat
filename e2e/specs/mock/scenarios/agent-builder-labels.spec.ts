import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { openAgentBuilder } from '../agents.helpers';
import { expect, test } from '../fixtures';

async function assertSupportContactGroup(page: Page, form: Locator, supportGroup: Locator) {
  await expect(supportGroup).toBeVisible();
  await expect(supportGroup.getByLabel('Name', { exact: true })).toBeVisible();
  await expect(supportGroup.getByLabel('Email', { exact: true })).toBeVisible();

  const axeResults = await new AxeBuilder({ page })
    .include('form[aria-label="Agent configuration form"]')
    .withRules(['label', 'aria-input-field-name', 'aria-valid-attr-value'])
    .analyze();
  expect(axeResults.violations.map((v) => v.id)).toEqual([]);
}

async function assertAgentFormLabels(
  page: Page,
  form: Locator,
  { expectSupportInline }: { expectSupportInline: boolean },
) {
  await expect(form.locator('#provider')).toBeVisible();

  const unassociatedLabels = await form.evaluate((formElement) =>
    Array.from(formElement.querySelectorAll('label'))
      .filter((label) => label.control == null)
      .map((label) => ({
        text: (label.textContent ?? '').trim(),
        htmlFor: label.getAttribute('for'),
      })),
  );
  expect(unassociatedLabels).toEqual([]);

  const modelButton = form.getByRole('button', { name: /^Model\b/ });
  await expect(modelButton).toHaveAttribute('id', 'provider');
  await expect(modelButton).toHaveAccessibleDescription('Required');

  await expect(form.getByRole('textbox', { name: 'Agent name', exact: true })).toHaveAttribute(
    'aria-required',
    'true',
  );

  const categoryTrigger = form.getByRole('combobox', { name: 'Category', exact: true });
  await expect(categoryTrigger).toHaveAttribute('id', 'category-selector');
  await expect(categoryTrigger).toHaveAttribute('aria-required', 'true');

  await expect(form.getByRole('heading', { name: 'Instructions', exact: true })).toBeVisible();
  await expect(form.getByRole('heading', { name: 'Tools', exact: true })).toBeVisible();

  const fileContextHeading = form.getByRole('heading', { name: 'File context', exact: true });
  if ((await fileContextHeading.count()) > 0) {
    await expect(fileContextHeading).toBeVisible();
  }

  if (expectSupportInline) {
    /** The page keeps the contact folded under its own heading. */
    await form.getByRole('button', { name: 'Support contact', exact: true }).click();
    await assertSupportContactGroup(
      page,
      form,
      form.getByRole('region', { name: 'Support contact', exact: true }),
    );
  } else {
    await expect(
      form.getByRole('group', { name: 'Support contact', exact: true }),
    ).not.toBeVisible();
    const axeResults = await new AxeBuilder({ page })
      .include('form[aria-label="Agent configuration form"]')
      .withRules(['label', 'aria-input-field-name', 'aria-valid-attr-value'])
      .analyze();
    expect(axeResults.violations.map((v) => v.id)).toEqual([]);
  }
}

test.describe('Agent Builder label associations and semantic section headings', () => {
  test('associates every form label with a valid control and uses semantic headings/groups @scenario:agent-builder-form-labels', async ({
    page,
  }) => {
    const sidePanelForm = await openAgentBuilder(page);
    await assertAgentFormLabels(page, sidePanelForm, { expectSupportInline: false });

    await sidePanelForm.getByRole('button', { name: 'Advanced', exact: true }).click();
    await assertSupportContactGroup(
      page,
      sidePanelForm,
      sidePanelForm.getByRole('group', { name: 'Support contact', exact: true }),
    );
    await sidePanelForm.getByRole('button', { name: 'Back to builder', exact: true }).click();

    // Verify the chat header model selector search input keeps an explicit associated label.
    const chatModelTrigger = page.getByTestId('model-selector-button');
    if (await chatModelTrigger.isVisible()) {
      await chatModelTrigger.click();
      const searchInput = page.getByRole('combobox', { name: 'Search models...', exact: true });
      await expect(searchInput).toBeVisible();
      const hasAssociatedLabel = await searchInput.evaluate(
        (el) => ((el as HTMLInputElement).labels?.length ?? 0) > 0,
      );
      expect(hasAssociatedLabel).toBe(true);
      await page.keyboard.press('Escape');
    }

    // Verify workspace page mode as well.
    await page.evaluate(() => {
      localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    });
    await page.goto('/workspace/agents?agent=new', { timeout: 10000 });
    const workspaceForm = page.getByRole('form', { name: 'Agent configuration form' });
    await expect(workspaceForm).toBeVisible();
    await assertAgentFormLabels(page, workspaceForm, { expectSupportInline: true });
  });
});
