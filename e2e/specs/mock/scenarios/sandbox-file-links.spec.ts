import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import { getE2EUser } from '../../../setup/user';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';

test('sandbox file links download matched attachments, respect ancestry, and leave unmatched paths as plain text @scenario:sandbox-file-links-resolve', async ({
  page,
}) => {
  const conversationId = randomUUID();
  const u1 = randomUUID();
  const a1 = randomUUID();
  const u2 = randomUUID();
  const a2Branch = randomUUID();
  const a2 = randomUUID();
  const u3 = randomUUID();
  const a3 = randomUUID();
  const { email } = getE2EUser();

  const v1Path = '/api/files/code/download/sess/deck-v1/deck.pptx';
  const v2Path = '/api/files/code/download/sess/deck-v2/deck.pptx';
  const branchPath = '/api/files/code/download/sess/deck-branch/deck.pptx';
  const siblingOnlyPath = '/api/files/code/download/sess/sib/sibling.csv';

  await seedConversations(email, [
    { conversationId, title: 'Sandbox file links', updatedAt: new Date() },
  ]);
  await seedMessages(email, conversationId, [
    {
      messageId: u1,
      parentMessageId: NO_PARENT,
      text: 'Generate deck.pptx',
      isCreatedByUser: true,
      sender: 'User',
    },
    {
      messageId: a1,
      parentMessageId: u1,
      text: '',
      content: [
        {
          type: 'text',
          text: 'Created [Turn Deck](/mnt/data/deck.pptx), [Sandbox Deck](sandbox:/mnt/data/deck.pptx), and [Missing Deck](/mnt/data/missing.pptx).',
        },
      ],
      isCreatedByUser: false,
      sender: 'Assistant',
      attachments: [
        {
          file_id: 'file-deck-v1',
          filename: 'deck.pptx',
          filepath: v1Path,
          conversationId,
          messageId: a1,
        },
      ],
    },
    {
      messageId: u2,
      parentMessageId: a1,
      text: 'Link it again',
      isCreatedByUser: true,
      sender: 'User',
    },
    {
      messageId: a2Branch,
      parentMessageId: u2,
      text: '',
      content: [{ type: 'text', text: 'Inactive branch.' }],
      isCreatedByUser: false,
      sender: 'Assistant',
      attachments: [
        {
          file_id: 'file-deck-branch',
          filename: 'deck.pptx',
          filepath: branchPath,
          conversationId,
          messageId: a2Branch,
        },
        {
          file_id: 'file-sibling-only',
          filename: 'sibling.csv',
          filepath: siblingOnlyPath,
          conversationId,
          messageId: a2Branch,
        },
      ],
    },
    {
      messageId: a2,
      parentMessageId: u2,
      text: '',
      content: [
        {
          type: 'text',
          text: 'Re-sharing [Earlier Deck](/mnt/data/deck.pptx) and [Sibling Only](/mnt/data/sibling.csv).',
        },
      ],
      isCreatedByUser: false,
      sender: 'Assistant',
    },
    {
      messageId: u3,
      parentMessageId: a2,
      text: 'Generate a new version',
      isCreatedByUser: true,
      sender: 'User',
    },
    {
      messageId: a3,
      parentMessageId: u3,
      text: '',
      content: [{ type: 'text', text: 'Updated [Newer Deck](/mnt/data/deck.pptx).' }],
      isCreatedByUser: false,
      sender: 'Assistant',
      attachments: [
        {
          file_id: 'file-deck-v2',
          filename: 'deck.pptx',
          filepath: v2Path,
          conversationId,
          messageId: a3,
        },
      ],
    },
  ]);

  const downloadedUrls: string[] = [];
  await page.route('**/api/files/code/download/sess/**', (route) => {
    downloadedUrls.push(route.request().url());
    return route.fulfill({
      status: 200,
      contentType: 'application/octet-stream',
      body: 'DECK-BYTES',
    });
  });

  try {
    await page.goto(`/c/${conversationId}`);

    const turnOne = page.locator(`[id="${a1}"]`);
    const turnDeck = turnOne.getByRole('link', { name: 'Turn Deck' });
    const sandboxDeck = turnOne.getByRole('link', { name: 'Sandbox Deck' });
    await expect(turnDeck).toHaveAttribute('href', v1Path);
    await expect(sandboxDeck).toHaveAttribute('href', v1Path);
    await expect(turnOne).toContainText('Missing Deck');
    await expect(turnOne.getByRole('link', { name: 'Missing Deck' })).toHaveCount(0);

    await turnDeck.click();
    await expect.poll(() => downloadedUrls.some((url) => url.endsWith(v1Path))).toBe(true);
    await expect(page).toHaveURL(new RegExp(`/c/${conversationId}$`));

    const turnTwo = page.locator(`[id="${a2}"]`);
    await expect(turnTwo.getByRole('link', { name: 'Earlier Deck' })).toHaveAttribute(
      'href',
      v1Path,
    );
    await expect(turnTwo).toContainText('Sibling Only');
    await expect(turnTwo.getByRole('link', { name: 'Sibling Only' })).toHaveCount(0);

    const turnThree = page.locator(`[id="${a3}"]`);
    await expect(turnThree.getByRole('link', { name: 'Newer Deck' })).toHaveAttribute(
      'href',
      v2Path,
    );
  } finally {
    await deleteMessagesByConversation([conversationId]);
    await deleteConversations([conversationId]);
  }
});
