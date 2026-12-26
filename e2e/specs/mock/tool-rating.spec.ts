import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  seedConversations,
  seedMessages,
  deleteConversations,
  deleteMessagesByConversation,
} from './db';
import { getE2EUser } from '../../setup/user';
import { messagesView } from './helpers';

type Rating = { verdict: 'yes' | 'partly' | 'no'; probability: number; reason?: string };

const GOOD: Rating = { verdict: 'yes', probability: 0.97 };
const CUT_OFF: Rating = { verdict: 'no', probability: 0.1, reason: 'cut_off' };
const LABELS = ['Find the last failed build', 'Read the log around the error'];

/** A stored answer with one call for each rating: what is tested is how it is shown and kept. */
async function seedAnswer(ratings: Rating[]): Promise<string> {
  const conversationId = randomUUID();
  const userEmail = getE2EUser().email;
  const ask = `${conversationId}-ask`;
  await seedConversations(userEmail, [
    { conversationId, title: 'Rated calls', updatedAt: new Date() },
  ]);
  await seedMessages(userEmail, conversationId, [
    {
      messageId: ask,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      isCreatedByUser: true,
      sender: 'User',
      text: 'Look into the build',
    },
    {
      messageId: `${conversationId}-answer`,
      parentMessageId: ask,
      isCreatedByUser: false,
      sender: 'Assistant',
      text: '',
      content: [
        ...ratings.map((rating, index) => ({
          type: 'tool_call',
          tool_call: {
            type: 'tool_call',
            id: `call-${index}`,
            stepId: `step-${index}`,
            name: 'lookup',
            args: JSON.stringify({ intent: LABELS[index] }),
            output: 'some lines of a log',
            progress: 1,
            runStepStatus: 'completed',
            rating,
          },
        })),
        { type: 'text', text: 'The build failed while packaging.' },
      ],
    },
  ]);
  return conversationId;
}

test.describe('rated tool calls', () => {
  let conversationId = '';

  test.afterEach(async () => {
    await deleteMessagesByConversation([conversationId]);
    await deleteConversations([conversationId]);
  });

  test('says nothing in an answer whose results look right', async ({ page }) => {
    conversationId = await seedAnswer([GOOD, GOOD]);
    await page.goto(`/c/${conversationId}`);
    const view = messagesView(page);
    const header = view.getByRole('button', { name: /^Ran 2 actions/ });
    await expect(header).toBeVisible();
    await expect(header).not.toHaveAccessibleName(/to look at/);
    await header.click();

    const row = view.getByRole('button', { name: new RegExp(LABELS[0]) });
    await expect(row).toBeVisible();
    await expect(view.getByText('to look at')).toHaveCount(0);
    await expect(view.getByRole('note')).toHaveCount(0);
    await expect(view.getByText('looks right')).toHaveCount(0);

    await expect(row).toBeInViewport({ ratio: 1 });
    await row.click();
    await expect(view.getByText('looks right, over 90% sure')).toBeVisible();
  });

  test('points at a result in doubt until its reader finds it fine', async ({ page }) => {
    conversationId = await seedAnswer([GOOD, CUT_OFF]);
    await page.goto(`/c/${conversationId}`);
    const view = messagesView(page);
    const words = view.getByText('1 to look at', { exact: true });
    const header = view.getByRole('button', { name: /^Ran 2 actions/ });
    await expect(words).toBeVisible();
    await expect(header).toHaveAccessibleName(/Tool results to look at: 1$/);

    await words.click();
    const note = view.getByRole('note', { name: `Automatic check of "${LABELS[1]}"` });
    await expect(note).toContainText(
      'Automatic check: The result was cut off before the part it needed.',
    );
    await expect(note.getByRole('button', { name: 'Look again' })).toBeVisible();
    /** A press while the group still unfolds can miss the button, which moves with it. */
    await expect(note).toBeInViewport({ ratio: 1 });

    const saved = page.waitForResponse(
      (response) => response.request().method() === 'PUT' && response.url().endsWith('/rating'),
    );
    await note.getByRole('button', { name: "It's fine" }).click();
    await expect(note).toHaveCount(0);
    await expect(words).toHaveCount(0);
    expect((await saved).ok()).toBeTruthy();

    await page.reload();
    await expect(header).toBeVisible();
    await expect(words).toHaveCount(0);
  });
});
