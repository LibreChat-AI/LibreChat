import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, getAccessToken, requestJson, uniqueName } from '../helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';

/** An agent holding many File Search files must not turn its dialog into one endless list. */
test('a long File Search list shows its newest files until asked for all @scenario:agent-file-search-folds-a-long-list @scenario:agent-tool-dialog-escape-and-focus', async ({
  page,
}) => {
  test.setTimeout(120000);
  let agentId: string | undefined;
  const run = uniqueName('fold');
  /* The fewest files that fold: more would only spend the shared upload allowance. */
  const names = Array.from({ length: 6 }, (_, position) => `${run}-${position + 1}.txt`);
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });

  try {
    const token = await getAccessToken(page);
    const agent = await requestJson<AgentDetail>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: uniqueAgentName('E2E File List'),
        instructions: 'Search the attached files.',
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
        tools: ['file_search'],
      },
    });
    agentId = agent.id;

    for (const name of names) {
      const upload = await page.request.post('/api/files', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          endpoint: 'agents',
          agent_id: agent.id,
          tool_resource: 'file_search',
          file_id: randomUUID(),
          file: { name, mimeType: 'text/plain', buffer: Buffer.from(`${name}\n`) },
        },
      });
      expect(upload.ok(), await upload.text()).toBeTruthy();
    }

    await page.reload();
    const form = await openAgentBuilder(page, { navigate: false });
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: agent.name ?? '' }).click();
    const configure = form
      .getByRole('listitem')
      .filter({ hasText: 'File search' })
      .getByRole('button', { name: 'Configure' });
    await configure.click();

    const dialog = page.getByTestId('item-dialog');
    const chips = dialog.getByRole('button', { name: new RegExp(`^${run}-`) });
    await expect(chips).toHaveCount(4);
    await expect(dialog.getByRole('button', { name: names[5] })).toBeVisible();
    await expect(dialog.getByRole('button', { name: names[0] })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Show all 6 files' }).click();
    await expect(chips).toHaveCount(6);

    await dialog.getByRole('button', { name: 'Show less' }).click();
    await expect(chips).toHaveCount(4);

    /* The focus stays on the button that unfolded the list, and Escape still belongs to the dialog. */
    await dialog.getByRole('button', { name: 'Show all 6 files' }).press('Enter');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(configure).toBeFocused();
  } finally {
    await cleanupAgent(page, agentId);
  }
});
