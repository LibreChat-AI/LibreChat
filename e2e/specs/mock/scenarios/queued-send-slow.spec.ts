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

/** Longer than the server leaves between two tries of a waiting message. */
const SLOW_START_MS = 9_000;

/**
 * Two messages wait behind a reply that failed. "Send now" takes the first out of the queue and
 * then starts it. The server tries the second in between, when the failed reply is still the
 * newest, and must not take it for a message that nobody follows up.
 */
test('a queued message waits while the one before it is slow to start @scenario:queued-send-slow-start', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const label = `queue-slow-${Date.now()}`;
  const first = replyPrompt(`first-${label}`);
  const second = replyPrompt(`second-${label}`);
  const rows = page.getByTestId('queued-message-row');
  let agentId: string | undefined;
  await page.addInitScript(() => {
    localStorage.setItem('duringRunDefaultAction', JSON.stringify('queue'));
  });

  try {
    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    const token = await getAccessToken(page);
    const agent = await createAgent(page, token, uniqueAgentName('E2E Slow Queue Agent'));
    agentId = agent.id;
    await selectAgent(page, agent.name);
    expect((await sendMessage(page, replyPrompt(label))).ok()).toBeTruthy();
    await expect(messagesView(page).getByText(replyText(label))).toBeVisible({ timeout: 30_000 });
    expect((await sendMessage(page, `E2E_LATE_ERROR:${label}`)).ok()).toBeTruthy();
    const input = page.getByRole('textbox', { name: 'Message input' });
    for (const text of [first, second]) {
      await input.fill(text);
      await input.press('Enter');
      await expect(input).toHaveValue('');
    }
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    await expect(rows.nth(0)).toContainText('Queued message failed', { timeout: 30_000 });

    await page.route(/\/api\/agents\/chat(\/agents)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        await new Promise((resolve) => setTimeout(resolve, SLOW_START_MS));
      }
      await route.fallback();
    });
    await rows.nth(0).getByRole('button', { name: 'Send now' }).click();

    await expect(messagesView(page).getByText(replyText(`first-${label}`))).toBeVisible({
      timeout: 40_000,
    });
    await expect(messagesView(page).getByText(replyText(`second-${label}`))).toBeVisible({
      timeout: 30_000,
    });
    await expect(rows).toHaveCount(0);
  } finally {
    await cleanupAgent(page, agentId);
  }
});
