import { expect, test } from '@playwright/test';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { getAccessToken, requestJson, MOCK_ENDPOINTS, NEW_CHAT_PATH } from '../helpers';

/** A menu inside a dialog has to stay in it, or the dialog takes the focus back from the rows. */
test('the Tool Library create menu is driven with the keyboard @scenario:tool-library-create-menu-keys', async ({
  page,
}) => {
  const form = await openAgentBuilder(page);
  await form.getByRole('button', { name: 'Add tools', exact: true }).click();
  const library = page.getByRole('dialog').last();
  const create = library.getByRole('button', { name: 'Create new' });
  const servers = page.getByRole('menuitem', { name: 'MCP servers' });
  const actions = page.getByRole('menuitem', { name: 'Actions' });

  await create.focus();
  await page.keyboard.press('Enter');
  await expect(servers).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(actions).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(servers).toBeHidden();
  await expect(create).toBeFocused();
  await expect(library).toBeVisible();

  await page.keyboard.press('ArrowDown');
  await expect(servers).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Add MCP Server' })).toBeVisible();
});

/** With one tool the server dialog is shorter than the approval menu, which must not shrink to it. */
test('a menu in a short dialog keeps the room of the window @scenario:dialog-menu-full-height', async ({
  page,
}) => {
  await page.route('**/api/mcp/tools', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const server = body.servers['e2e-memory'];
    server.tools = server.tools.slice(0, 1);
    await route.fulfill({ response, json: body });
  });
  await page.goto(NEW_CHAT_PATH);
  const token = await getAccessToken(page);
  const name = uniqueAgentName('Short dialog');
  const agent = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    method: 'POST',
    token,
    body: {
      name,
      instructions: 'Keep the tools as they are.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      tools: ['sys__server__sys_mcp_e2e-memory'],
    },
  });

  try {
    const form = await openAgentBuilder(page);
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name }).click();
    await form.getByRole('button', { name: 'Configure', exact: true }).last().click();
    const dialog = page.getByTestId('item-dialog');
    const approval = dialog.getByRole('button', { name: /^Approval mode for all listed tools:/ });
    const menu = page.getByRole('menu');
    const first = menu.getByRole('menuitemcheckbox').first();

    await approval.focus();
    await page.keyboard.press('Enter');
    await expect(first).toBeFocused();
    await expect
      .poll(() => menu.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeLessThanOrEqual(1);

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(approval).toBeFocused();
    await expect(dialog).toBeVisible();

    /* The last row hangs below the dialog, and a click on it is not a click outside. */
    await approval.click();
    await menu.getByRole('menuitemcheckbox').last().click();
    await expect(menu).toBeHidden();
    await expect(approval).toHaveAccessibleName(/then always approve/);
    await expect(dialog).toBeVisible();
  } finally {
    await cleanupAgent(page, agent.id);
  }
});
