import { randomUUID } from 'node:crypto';
import {
  deleteMessagesByConversation,
  deleteConversations,
  seedConversations,
  seedMessages,
} from '../db';
import { getAccessToken, messagesView, NEW_CHAT_PATH } from '../helpers';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

const COLUMNS = Array.from({ length: 8 }, (_, index) => `Column ${index + 1}`);
const SUMMARY = [
  '## Checkpoint',
  '',
  'The work is **half done**, see [the notes](https://example.com/notes).',
  '',
  '- first item',
  '- עברית מימין לשמאל',
  '',
  `| ${COLUMNS.join(' | ')} |`,
  `| ${COLUMNS.map(() => '---').join(' | ')} |`,
  `| ${COLUMNS.map((_, index) => `unbroken-cell-value-${index}`).join(' | ')} |`,
  '',
  '```python',
  `print("${'a long line of code '.repeat(12)}")`,
  '```',
].join('\n');

test.describe('expanded conversation summary', () => {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test('reads as markdown in the chat and on a shared link, and copies as written @scenario:expanded-summary-renders-markdown', async ({
    page,
  }) => {
    const conversationId = randomUUID();
    const questionId = randomUUID();
    const email = getE2EUser().email;
    await seedConversations(email, [
      { conversationId, title: 'Summary markdown', updatedAt: new Date() },
    ]);
    await seedMessages(email, conversationId, [
      {
        messageId: questionId,
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        text: 'Where are we?',
        isCreatedByUser: true,
        sender: 'User',
      },
      {
        messageId: randomUUID(),
        parentMessageId: questionId,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
        content: [
          { type: 'summary', content: [{ type: 'text', text: SUMMARY }], tokenCount: 120 },
          { type: 'text', text: 'Carrying on.' },
        ],
      },
    ]);

    const expectMarkdown = async () => {
      const toggle = messagesView(page).getByRole('button', { name: 'Conversation summarized' });
      await toggle.click();
      const summary = page.getByRole('region', { name: 'Conversation summarized' });
      await expect(summary.getByRole('heading', { level: 2, name: 'Checkpoint' })).toBeVisible();
      await expect(summary.getByRole('listitem')).toHaveCount(2);
      await expect(summary.getByRole('link', { name: 'the notes' })).toHaveAttribute(
        'target',
        '_blank',
      );
      await expect(summary.getByText('##')).toHaveCount(0);

      /* A wide table and a long code line scroll inside the card instead of widening it. */
      const table = summary.getByRole('table');
      await expect(table).toBeVisible();
      const card = await summary.boundingBox();
      const view = page.viewportSize();
      expect((card?.x ?? 0) + (card?.width ?? 0)).toBeLessThanOrEqual(view?.width ?? 0);
      expect(
        await summary.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return Array.from(node.querySelectorAll('.markdown-table-wrapper, pre')).every(
            (child) => child.getBoundingClientRect().right <= box.right + 1,
          );
        }),
      ).toBe(true);
      return summary;
    };

    try {
      await page.goto(`/c/${conversationId}`);
      await expectMarkdown();
      await page.getByRole('button', { name: 'Copy summary to clipboard' }).first().click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SUMMARY);

      await page.goto(NEW_CHAT_PATH);
      const token = await getAccessToken(page);
      const response = await page.request.post(`/api/share/${conversationId}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: {},
      });
      expect(response.ok()).toBeTruthy();
      const { shareId } = (await response.json()) as { shareId: string };
      await page.goto(`/share/${shareId}`);
      await expectMarkdown();
    } finally {
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }
  });
});
