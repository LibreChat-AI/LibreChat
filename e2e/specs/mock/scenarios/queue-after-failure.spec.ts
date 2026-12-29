import type { Page } from '@playwright/test';
import { cleanupAgent, createAgent, selectAgent, uniqueAgentName } from '../agents.helpers';
import {
  NEW_CHAT_PATH,
  replyText,
  replyPrompt,
  sendMessage,
  messagesView,
  getAccessToken,
} from '../helpers';
import { expect, test } from '../fixtures';

const WAITING = 'Waiting for the message above';
const queuedRows = (page: Page) => page.getByTestId('queued-message-row');
const userTurns = (page: Page) => messagesView(page).locator('.user-turn');

/**
 * A reply fails while two messages wait behind it. The server keeps the first for its sender to
 * review and holds the second behind it, so the page must show that order and let the sender act.
 */
test.describe('messages queued behind a reply that fails', () => {
  for (const { action, reload, failed } of [
    { action: 'steer', reload: false, failed: 'Interrupted, not sent' },
    { action: 'queue', reload: false, failed: 'Queued message failed' },
    { action: 'queue', reload: true, failed: 'Queued message failed' },
  ]) {
    test(`${action}${reload ? ', after a reload' : ''}: the second starts once the first is sent`, async ({
      page,
    }) => {
      test.setTimeout(150_000);
      await page.addInitScript((value) => {
        localStorage.setItem('duringRunDefaultAction', JSON.stringify(value));
      }, action);
      const label = `queue-failure-${action}-${Date.now()}`;
      const first = replyPrompt(`first-${label}`);
      const second = replyPrompt(`second-${label}`);
      let agentId: string | undefined;

      try {
        await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
        const token = await getAccessToken(page);
        const agent = await createAgent(page, token, uniqueAgentName('E2E Queue Failure Agent'));
        agentId = agent.id;
        await selectAgent(page, agent.name);
        expect((await sendMessage(page, replyPrompt(label))).ok()).toBeTruthy();
        await expect(messagesView(page).getByText(replyText(label))).toBeVisible({
          timeout: 30_000,
        });

        expect((await sendMessage(page, `E2E_LATE_ERROR:${label}`)).ok()).toBeTruthy();
        const input = page.getByRole('textbox', { name: 'Message input' });
        for (const text of [first, second]) {
          await input.fill(text);
          await input.press('Enter');
          await expect(input).toHaveValue('');
        }

        await expect(queuedRows(page)).toHaveCount(2, { timeout: 30_000 });
        await expect(queuedRows(page).nth(0)).toContainText(failed, { timeout: 30_000 });
        if (reload) {
          await page.reload();
        }
        await expect(queuedRows(page)).toHaveCount(2);
        await expect(queuedRows(page).nth(0)).toContainText(first);
        await expect(queuedRows(page).nth(1)).toContainText(second);
        await expect(queuedRows(page).nth(1)).toContainText(WAITING);
        await expect(page.getByTestId('pending-turn')).toHaveCount(0);

        const viewport = page.viewportSize();
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(queuedRows(page).nth(0).getByTitle(first)).toBeVisible();
        if (viewport) {
          await page.setViewportSize(viewport);
        }

        const sendNow = queuedRows(page).nth(0).getByRole('button', { name: 'Send now' });
        await expect(sendNow).toBeEnabled();
        await sendNow.click();

        await expect(messagesView(page).getByText(replyText(`first-${label}`))).toBeVisible({
          timeout: 30_000,
        });
        await expect(messagesView(page).getByText(replyText(`second-${label}`))).toBeVisible({
          timeout: 30_000,
        });
        await expect(queuedRows(page)).toHaveCount(0);
        await expect(userTurns(page).nth(-2)).toContainText(first);
        await expect(userTurns(page).nth(-1)).toContainText(second);
      } finally {
        await cleanupAgent(page, agentId);
      }
    });
  }
});
