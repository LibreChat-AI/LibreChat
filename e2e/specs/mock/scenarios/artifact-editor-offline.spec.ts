import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import { getE2EUser } from '../../../setup/user';
import { messagesView } from '../helpers';

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const SOURCE = 'print("served from node_modules")';

test('the code editor appears while its public address is blocked @scenario:code-editor-opens-without-the-internet', async ({
  page,
}) => {
  /** The public address has this file; only the local server refuses it. */
  const other = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.55.0/package.json';
  const refusal = await page.goto(other);
  expect(refusal?.status()).toBe(404);
  expect(await refusal?.text()).toMatch(
    /^https:\/\/cdn\.jsdelivr\.net\/.+ is installed, not 0\.55\.0$/,
  );

  const conversationId = randomUUID();
  const email = getE2EUser().email;
  try {
    await seedConversations(email, [
      { conversationId, title: 'Editor without the internet', updatedAt: new Date() },
    ]);
    await seedMessages(email, conversationId, [
      {
        messageId: randomUUID(),
        parentMessageId: ROOT_PARENT,
        text: [
          ':::artifact{identifier="e2e-offline" type="application/vnd.code" title="offline.py"}',
          '```python',
          SOURCE,
          '```',
          ':::',
        ].join('\n'),
        isCreatedByUser: false,
        sender: 'Assistant',
        model: 'mock-model-a',
      },
    ]);
    await page.goto(`/c/${conversationId}`, { timeout: 10000 });
    await messagesView(page)
      .getByRole('button', { name: 'Open artifact: offline.py. Opens as source', exact: true })
      .click();

    const editor = page.locator('#artifacts-code .monaco-editor').first();
    await expect(editor).toBeVisible({ timeout: 30000 });
    await expect(editor.locator('.view-lines')).toContainText('served');
  } finally {
    await deleteMessagesByConversation([conversationId]);
    await deleteConversations([conversationId]);
  }
});
