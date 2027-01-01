import { randomUUID } from 'node:crypto';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import { EDITOR_HOST } from '../../../setup/monaco';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';
import { messagesView } from '../helpers';

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const SOURCE = 'print("served from node_modules")';

/** The browser itself cannot find the public address, whatever the machine's network allows. */
test.use({
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${new URL(EDITOR_HOST).hostname} ~NOTFOUND`],
  },
});

test('the code editor appears while its public address is blocked @scenario:code-editor-opens-without-the-internet', async ({
  browser,
  page,
}) => {
  const bare = await browser.newContext();
  const outside = await bare.newPage();
  await expect(outside.goto(EDITOR_HOST)).rejects.toThrow('ERR_NAME_NOT_RESOLVED');
  await bare.close();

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
