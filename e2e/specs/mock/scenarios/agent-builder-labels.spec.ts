import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '../fixtures';
import { openAgentBuilder } from '../agents.helpers';

test.describe('Agent Builder label associations and semantic section headings', () => {
  test('associates every form label with a valid control and uses semantic headings/groups @scenario:agent-builder-form-labels', async ({
    page,
  }) => {
    const form = await openAgentBuilder(page);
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

    const categoryTrigger = form.getByRole('combobox', { name: 'Category', exact: true });
    await expect(categoryTrigger).toHaveAttribute('id', 'category-selector');
    await expect(categoryTrigger).toHaveAttribute('aria-required', 'true');

    await expect(form.getByRole('heading', { name: 'Instructions', exact: true })).toBeVisible();
    await expect(form.getByRole('heading', { name: 'Tools', exact: true })).toBeVisible();

    const fileContextHeading = form.getByRole('heading', { name: 'File Context', exact: true });
    if ((await fileContextHeading.count()) > 0) {
      await expect(fileContextHeading).toBeVisible();
    }

    const supportGroup = form.getByRole('group', { name: 'Support Contact', exact: true });
    await expect(supportGroup).toBeVisible();
    await expect(supportGroup.getByLabel('Name', { exact: true })).toBeVisible();
    await expect(supportGroup.getByLabel('Email', { exact: true })).toBeVisible();

    const axeResults = await new AxeBuilder({ page })
      .include('form[aria-label="Agent configuration form"]')
      .withRules(['label', 'aria-input-field-name', 'aria-valid-attr-value'])
      .analyze();
    expect(axeResults.violations.map((v) => v.id)).toEqual([]);

    // Verify the chat header model selector search input keeps an explicit associated label.
    const chatModelTrigger = page.getByTestId('model-selector-button');
    if (await chatModelTrigger.isVisible()) {
      await chatModelTrigger.click();
      const searchInput = page.getByLabel('Search models...', { exact: true });
      await expect(searchInput).toBeVisible();
      const hasAssociatedLabel = await searchInput.evaluate(
        (el) => ((el as HTMLInputElement).labels?.length ?? 0) > 0,
      );
      expect(hasAssociatedLabel).toBe(true);
      await page.keyboard.press('Escape');
    }
  });
});
