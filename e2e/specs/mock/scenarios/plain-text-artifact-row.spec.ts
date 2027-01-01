import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import type { SeedMessage } from '../db';
import { messagesView } from '../helpers';

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const PLAIN_TEXT =
  ':::artifact{identifier="e2e-plain" type="text/plain" title="notes.txt"}\n' +
  'plain notes body\n' +
  ':::';

/** The mock profile blocks every service worker in the context, and Sandpack's static preview
 *  serves the artifact's files from one inside the preview iframe. */
test.use({ serviceWorkers: 'allow' });

/** Drops the lane's `cdn.jsdelivr.net` mapping: the preview loads its Markdown renderer from there. */
test.use({ launchOptions: {} });

test.describe('plain text artifact row', () => {
  test(
    'announces a rendered preview for plain text artifacts ' +
      '@scenario:plain-text-artifact-row-announces-rendered-preview',
    async ({ page }) => {
      const conversationId = randomUUID();
      const messageId = randomUUID();
      const userEmail = getE2EUser().email;
      const message: SeedMessage = {
        messageId,
        parentMessageId: ROOT_PARENT,
        text: PLAIN_TEXT,
        isCreatedByUser: false,
        sender: 'Assistant',
        model: 'mock-model-a',
      };

      try {
        await seedConversations(userEmail, [
          { conversationId, title: 'Plain text artifact', updatedAt: new Date() },
        ]);
        await seedMessages(userEmail, conversationId, [message]);

        await page.goto(`/c/${conversationId}`, { timeout: 10000 });

        const card = messagesView(page).getByTestId('authored-artifact-card');
        await expect(card.getByText('notes.txt', { exact: true })).toBeVisible();
        await expect(card.getByText('Text', { exact: true })).toBeVisible();
        await card
          .getByRole('button', {
            name: 'Open artifact: notes.txt. Opens as a rendered preview',
            exact: true,
          })
          .click();
        const panel = page.locator('#artifact-viewer');
        await expect(panel).toBeVisible();
        await expect(panel).toHaveAttribute('aria-label', 'notes.txt');
        await expect(
          panel.locator('iframe').contentFrame().getByText('plain notes body'),
        ).toBeVisible({ timeout: 20000 });

        const width = page.viewportSize()?.width ?? 0;
        if (width >= 869) {
          const previewTab = panel.getByRole('radio', { name: 'Preview', exact: true });
          await expect(previewTab).toBeVisible();
          await expect(previewTab).toHaveAttribute('aria-checked', 'true');
          await expect(panel.getByRole('radio', { name: 'Code', exact: true })).toBeVisible();
        }
      } finally {
        await deleteMessagesByConversation([conversationId]);
        await deleteConversations([conversationId]);
      }
    },
  );
});
