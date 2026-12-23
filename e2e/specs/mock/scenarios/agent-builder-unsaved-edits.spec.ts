import { cleanupAgent, createAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { NEW_CHAT_PATH, getAccessToken } from '../helpers';
import { expect, test } from '../fixtures';
import { openPanel } from './panels';

test.describe('agent builder unsaved edits', () => {
  test('survive a visit to another side panel section @scenario:agent-builder-keeps-edits-across-sections', async ({
    page,
  }) => {
    const form = await openAgentBuilder(page);
    const name = form.getByRole('textbox', { name: 'Agent name', exact: true });
    const instructions = form.locator('#instructions');
    await name.fill('Unsaved helper');
    await instructions.fill('Answer in short sentences.');

    await openPanel(page, 'conversations', 'Chats');
    await expect(form).toBeHidden();
    await openPanel(page, 'agents', 'Agent Builder');

    await expect(name).toHaveValue('Unsaved helper');
    await expect(instructions).toHaveValue('Answer in short sentences.');
  });

  test('survive a look at the version history @scenario:agent-builder-keeps-edits-across-history', async ({
    page,
  }) => {
    const agentName = uniqueAgentName('E2E Unsaved Edits');
    let agentId: string | undefined;

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      const created = await createAgent(page, await getAccessToken(page), agentName);
      agentId = created.id;

      const form = await openAgentBuilder(page);
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: agentName, exact: true }).click();
      const name = form.getByRole('textbox', { name: 'Agent name', exact: true });
      await expect(name).toHaveValue(agentName);
      await name.fill(`${agentName} renamed`);

      await form.getByRole('button', { name: 'Version', exact: true }).click();
      await expect(page.getByRole('list', { name: 'Version History' })).toBeVisible();
      await page.getByRole('button', { name: 'Back to builder' }).click();

      await expect(name).toHaveValue(`${agentName} renamed`);
    } finally {
      await cleanupAgent(page, agentId);
    }
  });
});
