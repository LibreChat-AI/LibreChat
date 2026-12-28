import { expect, test } from '@playwright/test';
import { openAgentBuilder } from '../agents.helpers';

test('expanded skill instructions survive Escape and Done @scenario:expanded-skill-instructions-survive-escape-and-done', async ({
  page,
}) => {
  const form = await openAgentBuilder(page);
  await form.getByRole('radio', { name: 'Selected', exact: true }).click();
  await form.getByRole('button', { name: /Add skill/ }).click();
  await page.getByRole('button', { name: 'Create skill', exact: true }).click();

  const create = page.getByRole('dialog', { name: 'Create skill', exact: true });
  const instructions = create.getByRole('textbox', { name: 'Instructions' });
  const expand = create.getByRole('button', { name: 'Expand editor' });
  const editor = page.getByRole('dialog', { name: 'Instructions', exact: true });
  const draft = editor.getByRole('textbox');

  await instructions.fill('Summarize the meeting.');
  await expand.click();
  await expect(draft).toHaveValue('Summarize the meeting.');
  await draft.fill('Include decisions.');
  await draft.press('Escape');
  await expect(instructions).toHaveValue('Include decisions.');

  await expand.click();
  await expect(draft).toHaveValue('Include decisions.');
  await draft.fill('Include decisions and next steps.');
  await editor.getByRole('button', { name: 'Done' }).click();
  await expect(instructions).toHaveValue('Include decisions and next steps.');
  await expect(create.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
});
