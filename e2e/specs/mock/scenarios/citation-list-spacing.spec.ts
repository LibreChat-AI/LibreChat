import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import { deleteConversations, seedConversations, seedMessages } from '../db';
import { getE2EUser } from '../../../setup/user';

test('a list item that ends with a citation is as tall as one without @scenario:citation-keeps-list-item-height', async ({
  page,
}) => {
  test.setTimeout(90000);
  const conversationId = randomUUID();
  const messageId = randomUUID();
  const { email } = getE2EUser();
  await seedConversations(email, [
    { conversationId, title: 'Citation list spacing', updatedAt: new Date() },
  ]);
  await seedMessages(email, conversationId, [
    {
      messageId,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      text: '',
      isCreatedByUser: false,
      sender: 'Mock Provider A',
      content: [{ type: 'text', text: '- Paris \\ue202turn0search0\n- Rome' }],
      attachments: [
        {
          type: 'web_search',
          messageId,
          toolCallId: randomUUID(),
          conversationId,
          web_search: {
            turn: 0,
            organic: [{ link: 'https://source.e2e.invalid/', title: 'A source' }],
            topStories: [],
            images: [],
            references: [],
          },
        },
      ],
    },
  ]);
  try {
    await page.goto(`/c/${conversationId}`);
    const items = page.locator('.markdown li');
    await expect(items.first().getByRole('link', { name: 'A source' })).toBeVisible({
      timeout: 20000,
    });
    const [cited, plain] = await items.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().height),
    );
    expect(cited).toBeCloseTo(plain, 0);
  } finally {
    await deleteConversations([conversationId]);
  }
});
